/** Resident, per-provider-instance account-limit authority. */
import {
  ACCOUNT_LIMITS_CONTRACT_VERSION,
  ACCOUNT_LIMITS_PAUSED_NAMESPACES,
  accountLimitsNamespaceOf,
  accountLimitsWindowKey,
  AccountLimitsSnapshot,
  type AccountLimitsFailureReason,
  type AccountLimitsNamespace,
  unfoldableInstanceSubscription,
  type AccountLimitsAccount,
  type AccountLimitsSummary,
  type AccountLimitsWindow,
} from "@t3tools/contracts/accountLimits";
import type { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { ServerConfig } from "../config.ts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import { ProviderInstanceRegistry } from "../provider/ProviderInstanceRegistry.ts";
import * as HttpClient from "effect/http/HttpClient";

import { makeRecordLimitReadings } from "../usageAllocation/limitReadings.ts";
import * as SubscriptionRegistry from "./SubscriptionRegistry.ts";
import {
  makeSubscriptionHttpGet,
  readOpenCodeGoUsage,
  readZaiUsage,
  type SubscriptionReadError,
} from "./subscriptionReaders.ts";
import {
  normalizeClaudeAccountLimits,
  normalizeClaudeRateLimitEvent,
  normalizeCodexAccountLimits,
  type NormalizedAccountLimits,
} from "./accountLimitsNormalize.ts";
import { normalizeAntigravityAccountLimits } from "./antigravityAccountLimits.ts";

const DEFAULT_REFRESH_INTERVAL = Duration.minutes(1);
const DEFAULT_FRESHNESS_TTL = Duration.minutes(5);
/**
 * The service's own bound on a subscription read.
 *
 * Deliberately longer than the vendor readers' own timeout: this is the
 * backstop for a reader that does not honour one, not the primary limit.
 */
const DEFAULT_SUBSCRIPTION_READ_TIMEOUT = Duration.seconds(30);
const ACCOUNT_LIMITS_CACHE_VERSION = 2 as const;
/** How long a rejected credential must have gone without a good reading before it is retired. */
const ROTATED_CREDENTIAL_SILENCE_MS = Duration.toMillis(Duration.days(7));
/** How long this process must have seen the rejection without a break before it is retired. */
const ROTATED_CREDENTIAL_REJECTED_MS = Duration.toMillis(Duration.hours(1));

/** What one subscription read in one refresh pass produced. */
type PassOutcome = "succeeded" | AccountLimitsFailureReason;

const LimitsCacheFile = Schema.Struct({
  version: Schema.Literal(ACCOUNT_LIMITS_CACHE_VERSION),
  snapshots: Schema.Array(AccountLimitsSnapshot),
});
/**
 * Version 1 files read as empty rather than migrated: their keys are provider instance ids, and
 * a subscription cannot be recovered from one. The decode fails, the caller's `catchCause`
 * yields an empty cache, and the next poll repopulates it from the providers.
 */
const decodeLimitsCache = Schema.decodeUnknownEffect(
  Schema.fromJsonString(LimitsCacheFile as unknown as Schema.Codec<typeof LimitsCacheFile.Type>),
);
const encodeLimitsCache = Schema.encodeEffect(
  Schema.fromJsonString(LimitsCacheFile as unknown as Schema.Codec<typeof LimitsCacheFile.Type>),
);

export interface AccountLimitsIngestInput {
  readonly providerInstanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly payload: unknown;
  readonly createdAt: string;
}

/**
 * A subscription this environment polls itself, with no agent involved.
 *
 * `read` is already bound to its credential by the caller, so the credential
 * never reaches this service — it authenticates a request and nothing more.
 */
export interface PolledSubscription {
  readonly key: string;
  readonly subscription: AccountLimitsAccount;
  readonly read: (nowMs: number) => Effect.Effect<NormalizedAccountLimits, SubscriptionReadError>;
  /** Forgets the subscription and its credential once a rotated credential has replaced it. */
  readonly retire?: Effect.Effect<void>;
}

export interface AccountLimitsServiceShape {
  readonly readSummary: () => Effect.Effect<AccountLimitsSummary>;
  readonly ingest: (input: AccountLimitsIngestInput) => Effect.Effect<void>;
  readonly refreshStale: Effect.Effect<void>;
  readonly run: Effect.Effect<never>;
}

export class AccountLimitsService extends Context.Service<
  AccountLimitsService,
  AccountLimitsServiceShape
>()("t3/usage/AccountLimitsService") {}

export const layerTest = Layer.succeed(
  AccountLimitsService,
  AccountLimitsService.of({
    readSummary: Effect.fn("AccountLimitsService.readSummary")(function () {
      return Effect.succeed({
        contractVersion: ACCOUNT_LIMITS_CONTRACT_VERSION,
        readAt: "1970-01-01T00:00:00.000Z",
        snapshots: [],
      });
    }),
    ingest: Effect.fn("AccountLimitsService.ingest")(function () {
      return Effect.void;
    }),
    refreshStale: Effect.void,
    run: Effect.never,
  }),
);

/**
 * The subscription of a reading whose provider named no account. The contract requires a
 * subscription, and the instance is the only identity available, so such readings keep one row
 * per instance and fold nothing.
 */
function instanceSubscription(instance: ProviderInstance, ordinal = 0): AccountLimitsAccount {
  return unfoldableInstanceSubscription({
    instanceId: String(instance.instanceId),
    label: instance.displayName,
    ordinal,
  });
}

function lastAttemptMillis(snapshot: AccountLimitsSnapshot): number | null {
  const millis = Date.parse(snapshot.lastAttempt.attemptedAt);
  return Number.isFinite(millis) ? millis : null;
}

function boundedFailure(): string {
  return "Account-limit refresh failed.";
}

function hasNewerAttempt(snapshot: AccountLimitsSnapshot, attemptedAt: string): boolean {
  return Date.parse(snapshot.lastAttempt.attemptedAt) >= Date.parse(attemptedAt);
}

function normalizePoll(
  driver: ProviderDriverKind,
  payload: unknown,
): NormalizedAccountLimits | null {
  if (driver === "claudeAgent") return normalizeClaudeAccountLimits(payload);
  if (driver === "codex") return normalizeCodexAccountLimits(payload);
  if (driver === "antigravity") return normalizeAntigravityAccountLimits(payload);
  return null;
}

/**
 * Replace a window in place rather than moving it to the end. A provider event
 * names one window, and appending it would reorder the panel's bars on every
 * event and order them back on the next full poll.
 */
function mergeWindow(
  previous: readonly AccountLimitsWindow[],
  next: AccountLimitsWindow,
): readonly AccountLimitsWindow[] {
  const nextKey = accountLimitsWindowKey(next);
  return previous.some((window) => accountLimitsWindowKey(window) === nextKey)
    ? previous.map((window) => (accountLimitsWindowKey(window) === nextKey ? next : window))
    : [...previous, next];
}

function mergeWindows(
  previous: readonly AccountLimitsWindow[],
  next: readonly AccountLimitsWindow[],
): readonly AccountLimitsWindow[] {
  return next.reduce<readonly AccountLimitsWindow[]>(mergeWindow, previous);
}

/**
 * A merge keeps windows the provider did not report this time, so each window carries the date of
 * its own reading; otherwise two environments on one subscription disagree while both look current.
 * The date is when the reading was asked for, so it runs early by the provider's answer time.
 * Readings of one subscription sit minutes apart, so that bias never picks the wrong environment.
 */
function stampWindows(
  windows: readonly AccountLimitsWindow[],
  observedAt: string,
): readonly AccountLimitsWindow[] {
  return windows.map((window) => ({ ...window, observedAt }));
}

/**
 * One reading built from a provider event.
 *
 * Two payload shapes arrive on this path. A full usage payload normalizes like
 * a poll does. A Claude rate-limit event names one window instead, and that one
 * is merged into the windows already held so the rest keep their own dates.
 */
function eventReading(
  event: AccountLimitsIngestInput,
  previous: AccountLimitsSnapshot | undefined,
): { readonly plan: string | null; readonly windows: readonly AccountLimitsWindow[] } | null {
  const held = previous?.observation?.windows ?? [];
  const polled = normalizePoll(event.driver, event.payload);
  if (polled !== null) {
    return { plan: polled.plan, windows: stampWindows(polled.windows, event.createdAt) };
  }
  if (event.driver !== "claudeAgent") return null;
  const window = normalizeClaudeRateLimitEvent(event.payload);
  if (window === null) return null;
  return {
    plan: previous?.observation?.plan ?? null,
    windows: mergeWindow(held, { ...window, observedAt: event.createdAt }),
  };
}

export const makeAccountLimitsService = Effect.fn(function* (input: {
  readonly cachePath: string;
  readonly listInstances: Effect.Effect<ReadonlyArray<ProviderInstance>>;
  readonly listSubscriptions?: Effect.Effect<ReadonlyArray<PolledSubscription>>;
  readonly refreshInterval?: Duration.Input;
  readonly freshnessTtl?: Duration.Input;
  readonly registryChanges?: PubSub.Subscription<void>;
  readonly subscriptionChanges?: PubSub.Subscription<void>;
  readonly subscriptionReadTimeout?: Duration.Input;
  /** Keeps the history of the readings, of which the cache file holds only the last. */
  readonly recordReadings?: (snapshots: Iterable<AccountLimitsSnapshot>) => Effect.Effect<void>;
}): Effect.fn.Return<AccountLimitsServiceShape, never, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const snapshots = new Map<string, AccountLimitsSnapshot>();
  const inFlight = new Set<ProviderInstance>();
  /** When this process first saw each key's current unbroken run of rejections. */
  const rejectedSince = new Map<string, number>();

  const knownInstances = new Map<string, ProviderInstance>();
  /**
   * Subscriptions each instance last reported; a set, because one OpenCode instance reads every
   * plan it is logged into. A failed read names no subscription, so these claims attribute it.
   * Pruning drops snapshots no live instance claims, and a failed read leaves the claims
   * standing so that one blip cannot delete a row.
   */
  const claimedSubscriptions = new Map<string, ReadonlySet<string>>();
  const stateLock = yield* Semaphore.make(1);
  const refreshLock = yield* Semaphore.make(1);
  const refreshInterval = Duration.fromInputUnsafe(
    input.refreshInterval ?? DEFAULT_REFRESH_INTERVAL,
  );
  const subscriptionReadTimeout = Duration.fromInputUnsafe(
    input.subscriptionReadTimeout ?? DEFAULT_SUBSCRIPTION_READ_TIMEOUT,
  );
  const freshnessTtlMs = Duration.toMillis(
    Duration.fromInputUnsafe(input.freshnessTtl ?? DEFAULT_FRESHNESS_TTL),
  );
  const listEligibleInstances = input.listInstances.pipe(
    Effect.flatMap(
      Effect.filter((instance) =>
        instance.enabled && instance.readAccountLimits !== undefined
          ? (instance.accountLimitsAllowed ?? Effect.succeed(true))
          : Effect.succeed(false),
      ),
    ),
  );

  const ensureLoaded = yield* Effect.cached(
    fileSystem.readFileString(input.cachePath).pipe(
      Effect.flatMap(decodeLimitsCache),
      Effect.catchCause(() =>
        Effect.succeed({ version: ACCOUNT_LIMITS_CACHE_VERSION, snapshots: [] }),
      ),
      Effect.tap((stored) =>
        Effect.sync(() => {
          for (const snapshot of stored.snapshots) {
            snapshots.set(snapshot.subscription.key, snapshot);
            const reader = snapshot.reader;
            if (reader !== undefined) {
              const instanceId = String(reader.providerInstanceId);
              claimedSubscriptions.set(
                instanceId,
                new Set([
                  ...(claimedSubscriptions.get(instanceId) ?? []),
                  snapshot.subscription.key,
                ]),
              );
            }
          }
        }),
      ),
      Effect.asVoid,
    ),
  );

  const persist = Effect.fn("AccountLimitsService.persist")(function* () {
    if (input.recordReadings !== undefined) yield* input.recordReadings(snapshots.values());
    const serialized = yield* encodeLimitsCache({
      version: ACCOUNT_LIMITS_CACHE_VERSION,
      snapshots: [...snapshots.values()].sort((left, right) =>
        left.subscription.key.localeCompare(right.subscription.key),
      ),
    }).pipe(Effect.orDie);
    yield* writeFileStringAtomically({ filePath: input.cachePath, contents: serialized }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );
  });

  const reconcileInstances = Effect.fn("AccountLimitsService.reconcileInstances")(function* (
    eligible: ReadonlyArray<ProviderInstance>,
  ) {
    yield* stateLock.withPermits(1)(
      Effect.gen(function* () {
        const activeIds = new Set(eligible.map((instance) => String(instance.instanceId)));
        let changed = false;

        for (const key of knownInstances.keys()) {
          if (!activeIds.has(key)) knownInstances.delete(key);
        }
        for (const key of claimedSubscriptions.keys()) {
          if (!activeIds.has(key)) claimedSubscriptions.delete(key);
        }

        for (const instance of eligible) {
          const key = String(instance.instanceId);
          const previousInstance = knownInstances.get(key);
          // A replaced instance may have been reconfigured onto another
          // account, so its old claim is not evidence about the new one.
          if (previousInstance !== undefined && previousInstance !== instance) {
            claimedSubscriptions.delete(key);
            changed = true;
          }
          knownInstances.set(key, instance);
        }

        // A snapshot no live instance claims is orphaned. A directly polled
        // subscription has no instance to claim it and is never orphaned this
        // way — its own source decides whether it still exists.
        for (const [key, snapshot] of snapshots) {
          if (snapshot.reader === undefined || isClaimed(key)) continue;
          snapshots.delete(key);
          changed = true;
        }

        if (changed) yield* persist().pipe(Effect.ignoreCause);
      }),
    );
  });

  /** Whether any instance still reads this subscription. */
  const isClaimed = (subscriptionKey: string) => {
    for (const claimed of claimedSubscriptions.values()) {
      if (claimed.has(subscriptionKey)) return true;
    }
    return false;
  };

  const isCurrentInstance = (instance: ProviderInstance) =>
    listEligibleInstances.pipe(
      Effect.map((eligible) =>
        eligible.some(
          (current) => current.instanceId === instance.instanceId && current === instance,
        ),
      ),
    );

  /**
   * Commit every reading one instance produced, plus the claim bookkeeping.
   *
   * `readings` is null when the read itself failed, which names no
   * subscription at all — the failure is then attributed to whichever
   * subscriptions this instance last reported.
   */
  const commitRefresh = Effect.fn("AccountLimitsService.commitRefresh")(function* (
    instance: ProviderInstance,
    attemptedAt: string,
    readings: ReadonlyArray<{
      readonly subscription: AccountLimitsAccount;
      readonly normalized: NormalizedAccountLimits | null;
    }> | null,
  ) {
    if (!(yield* isCurrentInstance(instance))) return;
    yield* stateLock.withPermits(1)(
      Effect.gen(function* () {
        const instanceId = String(instance.instanceId);
        if (knownInstances.get(instanceId) !== instance) return;
        const previousClaims = claimedSubscriptions.get(instanceId) ?? new Set<string>();

        const effective =
          readings ??
          // A failed read: mark every subscription this instance was reading,
          // or its own unfoldable one when it has never reported any.
          (previousClaims.size === 0
            ? [{ subscription: instanceSubscription(instance), normalized: null }]
            : [...previousClaims].map((key) => ({
                subscription: snapshots.get(key)?.subscription ?? {
                  key,
                  label: key,
                },
                normalized: null,
              })));

        for (const reading of effective) {
          const key = reading.subscription.key;
          const previous = snapshots.get(key);
          if (previous && hasNewerAttempt(previous, attemptedAt)) continue;
          const stamped =
            reading.normalized === null
              ? []
              : stampWindows(reading.normalized.windows, attemptedAt);
          snapshots.set(
            key,
            reading.normalized === null
              ? {
                  subscription: previous?.subscription ?? reading.subscription,
                  reader: {
                    providerInstanceId: instance.instanceId,
                    driver: instance.driverKind,
                  },
                  observation: previous?.observation ?? null,
                  lastAttempt: {
                    attemptedAt,
                    status: "failed",
                    error: boundedFailure(),
                    reason: "unknown",
                  },
                }
              : {
                  subscription: reading.subscription,
                  reader: {
                    providerInstanceId: instance.instanceId,
                    driver: instance.driverKind,
                  },
                  observation: {
                    plan: reading.normalized.plan ?? previous?.observation?.plan ?? null,
                    windows:
                      instance.driverKind === "codex"
                        ? mergeWindows(previous?.observation?.windows ?? [], stamped)
                        : stamped,
                    observedAt: attemptedAt,
                    source: "poll",
                  },
                  lastAttempt: { attemptedAt, status: "succeeded", error: null },
                },
          );
        }

        // Only a successful read moves the claims. A failed one leaves them
        // standing, which is what stops one blip pruning a subscription.
        if (readings !== null) {
          const nextClaims = new Set(readings.map((reading) => reading.subscription.key));
          claimedSubscriptions.set(instanceId, nextClaims);
          // Drop a subscription this instance stopped reporting, but only
          // when no other instance still reads it — a shared subscription
          // belongs to every reader, and this one's omission is not theirs.
          for (const key of previousClaims) {
            if (!nextClaims.has(key) && !isClaimed(key)) snapshots.delete(key);
          }
        }
        yield* persist().pipe(Effect.ignoreCause);
      }),
    );
  });

  const refreshInstance = Effect.fn("AccountLimitsService.refreshInstance")(function* (
    instance: ProviderInstance,
    nowMs: number,
  ) {
    const claimed = yield* stateLock.withPermits(1)(
      Effect.sync(() => {
        if (inFlight.has(instance)) return false;
        inFlight.add(instance);
        return true;
      }),
    );
    if (!claimed || !instance.readAccountLimits) return;

    const attemptedAt = DateTime.formatIso(DateTime.makeUnsafe(nowMs));
    yield* instance.readAccountLimits().pipe(
      Effect.matchEffect({
        onFailure: () => commitRefresh(instance, attemptedAt, null),
        onSuccess: (reads) =>
          commitRefresh(
            instance,
            attemptedAt,
            reads.map((read, ordinal) => ({
              // The ordinal only matters for a reader that reports several
              // subscriptions and names none of them; without it they would
              // all key alike and each would overwrite the last.
              subscription: read.account ?? instanceSubscription(instance, ordinal),
              normalized: normalizePoll(instance.driverKind, read.payload),
            })),
          ),
      }),
      Effect.ensuring(stateLock.withPermits(1)(Effect.sync(() => void inFlight.delete(instance)))),
    );
  });

  /**
   * Drop a snapshot for a subscription the registry no longer holds.
   *
   * Only a reader-less snapshot is considered here: one that came through an
   * agent is the instance reconciler's to prune, and treating it as orphaned
   * would delete a live row.
   */
  const reconcileSubscriptions = Effect.fn("AccountLimitsService.reconcileSubscriptions")(
    function* (subscriptions: ReadonlyArray<PolledSubscription>) {
      yield* stateLock.withPermits(1)(
        Effect.gen(function* () {
          const configured = new Set(subscriptions.map((subscription) => subscription.key));
          let changed = false;
          for (const [key, snapshot] of snapshots) {
            if (snapshot.reader !== undefined || configured.has(key)) continue;
            snapshots.delete(key);
            changed = true;
          }
          if (changed) yield* persist().pipe(Effect.ignoreCause);
        }),
      );
    },
  );

  const listPolledSubscriptions =
    input.listSubscriptions ?? Effect.succeed([] as ReadonlyArray<PolledSubscription>);

  /**
   * Commit one directly polled subscription's reading.
   *
   * The snapshot carries no reader: nothing read it through an agent, and
   * inventing one would make it prunable by an instance that never existed.
   */
  const commitSubscription = Effect.fn("AccountLimitsService.commitSubscription")(function* (
    subscription: PolledSubscription,
    attemptedAt: string,
    result: NormalizedAccountLimits | { readonly reason: AccountLimitsFailureReason },
  ) {
    yield* stateLock.withPermits(1)(
      Effect.gen(function* () {
        const key = subscription.key;
        const previous = snapshots.get(key);
        if (previous && hasNewerAttempt(previous, attemptedAt)) return;
        const failed = "reason" in result;
        snapshots.set(
          key,
          failed
            ? {
                subscription: previous?.subscription ?? subscription.subscription,
                // A failed read keeps the numbers the last good one gave.
                observation: previous?.observation ?? null,
                lastAttempt: {
                  attemptedAt,
                  status: "failed",
                  error: boundedFailure(),
                  reason: result.reason,
                },
              }
            : {
                subscription: subscription.subscription,
                observation: {
                  plan: result.plan ?? previous?.observation?.plan ?? null,
                  windows: stampWindows(result.windows, attemptedAt),
                  observedAt: attemptedAt,
                  source: "poll",
                },
                lastAttempt: { attemptedAt, status: "succeeded", error: null },
              },
        );
        yield* persist().pipe(Effect.ignoreCause);
      }),
    );
  });

  const refreshSubscription = Effect.fn("AccountLimitsService.refreshSubscription")(function* (
    subscription: PolledSubscription,
    nowMs: number,
  ) {
    // No in-flight guard, deliberately: `refreshLock` makes `refreshStale` single-flight and the
    // registry lists each subscription once, so no poll starts twice. A new caller, or a repeated
    // key from `listSubscriptions`, needs a guard: these reads hit real vendor endpoints.
    const attemptedAt = DateTime.formatIso(DateTime.makeUnsafe(nowMs));
    // A second bound over the readers' own timeout, not a duplicate: a reader that ignores its
    // timeout holds `refreshLock` forever and stops every later tick, so one subscription wedges
    // the whole loop. That happened in practice.
    return yield* subscription.read(nowMs).pipe(
      Effect.timeout(subscriptionReadTimeout),
      Effect.matchEffect({
        onFailure: (error) => {
          // Narrow on the tag, not on a field that TimeoutException happens
          // to lack: a later member of this union would otherwise be
          // misclassified silently instead of failing to compile.
          const failure =
            error._tag === "SubscriptionReadError" ? error : { reason: "unreachable" as const };
          return commitSubscription(subscription, attemptedAt, failure).pipe(
            Effect.as<PassOutcome>(failure.reason),
          );
        },
        onSuccess: (normalized) =>
          commitSubscription(subscription, attemptedAt, normalized).pipe(
            Effect.as<PassOutcome>("succeeded"),
          ),
      }),
    );
  });

  /**
   * Retires a key the vendor rejects while a sibling key reads: OpenCode rotated it. The registry
   * keeps unused keys on purpose, so the key must also have gone a week without a good reading;
   * a 403 on a key that read recently is an outage, not a revocation.
   */
  const retireRotatedSubscriptions = Effect.fn("AccountLimitsService.retireRotatedSubscriptions")(
    function* (
      subscriptions: ReadonlyArray<PolledSubscription>,
      passOutcomes: ReadonlyMap<string, PassOutcome>,
      nowMs: number,
    ) {
      const retired = yield* stateLock.withPermits(1)(
        Effect.sync(() => {
          for (const [key, outcome] of passOutcomes) {
            if (outcome !== "unauthorized") rejectedSince.delete(key);
            else if (!rejectedSince.has(key)) rejectedSince.set(key, nowMs);
          }
          const readsNow = (subscription: PolledSubscription) => {
            const outcome = passOutcomes.get(subscription.key);
            if (outcome !== undefined) return outcome === "succeeded";
            const snapshot = snapshots.get(subscription.key);
            const attemptedAtMs = snapshot ? lastAttemptMillis(snapshot) : null;
            return (
              snapshot?.lastAttempt.status === "succeeded" &&
              attemptedAtMs !== null &&
              nowMs - attemptedAtMs >= 0 &&
              nowMs - attemptedAtMs < freshnessTtlMs
            );
          };
          const readingNamespaces = new Set(
            subscriptions
              .filter(readsNow)
              .map((subscription) => accountLimitsNamespaceOf(subscription.key)),
          );
          return subscriptions.filter((subscription) => {
            const namespace = accountLimitsNamespaceOf(subscription.key);
            const lastGoodMs = Date.parse(
              snapshots.get(subscription.key)?.observation?.observedAt ?? "",
            );
            return (
              // This pass's own read, not the cached attempt, which a clock step can shadow.
              passOutcomes.get(subscription.key) === "unauthorized" &&
              // One 403 can be an outage even after a long absence; a rejection that held
              // for an hour under this process is a revocation.
              nowMs - (rejectedSince.get(subscription.key) ?? nowMs) >=
                ROTATED_CREDENTIAL_REJECTED_MS &&
              Number.isFinite(lastGoodMs) &&
              nowMs - lastGoodMs >= ROTATED_CREDENTIAL_SILENCE_MS &&
              namespace !== null &&
              readingNamespaces.has(namespace)
            );
          });
        }),
      );
      for (const subscription of retired) {
        if (subscription.retire) yield* subscription.retire;
        rejectedSince.delete(subscription.key);
      }
    },
  );

  const refreshStale = refreshLock.withPermits(1)(
    Effect.gen(function* () {
      yield* ensureLoaded;
      const nowMs = yield* Clock.currentTimeMillis;
      const eligible = yield* listEligibleInstances;
      const subscriptions = yield* listPolledSubscriptions;
      yield* reconcileInstances(eligible);
      yield* reconcileSubscriptions(subscriptions);

      const instancePass = Effect.forEach(
        eligible,
        (instance) => {
          // An instance is due when its oldest reading is due. Reading one
          // subscription and not another would leave half a reader stale.
          const claims = claimedSubscriptions.get(String(instance.instanceId));
          let oldestAttemptMs: number | null = null;
          let anyUndated = claims === undefined || claims.size === 0;
          for (const key of claims ?? []) {
            const attemptedAtMs = lastAttemptMillis(snapshots.get(key)!);
            // An unreadable date is maximally stale, not absent. Skipping it
            // would let a sibling's recent reading mask it forever.
            if (attemptedAtMs === null) {
              anyUndated = true;
              continue;
            }
            if (oldestAttemptMs === null || attemptedAtMs < oldestAttemptMs) {
              oldestAttemptMs = attemptedAtMs;
            }
          }
          const elapsed =
            anyUndated || oldestAttemptMs === null
              ? Number.POSITIVE_INFINITY
              : nowMs - oldestAttemptMs;
          if (elapsed >= 0 && elapsed < freshnessTtlMs) return Effect.void;
          return refreshInstance(instance, nowMs);
        },
        { concurrency: 2 },
      );

      const passOutcomes = new Map<string, PassOutcome>();
      const subscriptionPass = Effect.forEach(
        subscriptions,
        (subscription) => {
          const previous = snapshots.get(subscription.key);
          const attemptedAtMs = previous ? lastAttemptMillis(previous) : null;
          const elapsed = attemptedAtMs === null ? Number.POSITIVE_INFINITY : nowMs - attemptedAtMs;
          if (elapsed >= 0 && elapsed < freshnessTtlMs) return Effect.void;
          return refreshSubscription(subscription, nowMs).pipe(
            Effect.tap((outcome) => Effect.sync(() => passOutcomes.set(subscription.key, outcome))),
          );
        },
        { concurrency: 2 },
      );

      // Run both passes together. A network reader must not sit in front of a
      // local one: they answer on completely different timescales.
      yield* Effect.all([instancePass, subscriptionPass], { concurrency: 2 }).pipe(Effect.asVoid);
      yield* retireRotatedSubscriptions(subscriptions, passOutcomes, nowMs);
    }),
  );

  const ingest = Effect.fn("AccountLimitsService.ingest")(function* (
    event: AccountLimitsIngestInput,
  ) {
    yield* ensureLoaded;
    yield* stateLock.withPermits(1)(
      Effect.gen(function* () {
        const instanceId = String(event.providerInstanceId);
        const claims = claimedSubscriptions.get(instanceId);
        const fallbackSubscription = unfoldableInstanceSubscription({
          instanceId,
          label: knownInstances.get(instanceId)?.displayName,
        });
        // An event names an instance, not a subscription, so it applies only where the instance
        // reads exactly one. A multi-subscription reader (OpenCode) falls back to its unfoldable key:
        // wrong but visible, not misfiled. Its events must name the subscription before `ingest`.
        const claimedKey = claims?.size === 1 ? [...claims][0] : undefined;
        const key = claimedKey ?? fallbackSubscription.key;
        const previous = snapshots.get(key);
        if (
          previous?.observation &&
          Date.parse(previous.observation.observedAt) > Date.parse(event.createdAt)
        ) {
          return;
        }

        const reading = eventReading(event, previous);
        if (reading === null) return;

        snapshots.set(key, {
          subscription: previous?.subscription ?? fallbackSubscription,
          reader: { providerInstanceId: event.providerInstanceId, driver: event.driver },
          observation: {
            plan: reading.plan ?? previous?.observation?.plan ?? null,
            windows:
              event.driver === "codex"
                ? mergeWindows(previous?.observation?.windows ?? [], reading.windows)
                : reading.windows,
            observedAt: event.createdAt,
            source: "event",
          },
          lastAttempt: { attemptedAt: event.createdAt, status: "succeeded", error: null },
        });
        claimedSubscriptions.set(instanceId, new Set([...(claims ?? []), key]));
        yield* persist().pipe(Effect.ignoreCause);
      }),
    );
  });

  const readSummary = Effect.fn("AccountLimitsService.readSummary")(function* () {
    yield* ensureLoaded;
    const nowMs = yield* Clock.currentTimeMillis;
    const eligible = yield* listEligibleInstances;
    const activeInstances = new Map(
      eligible.map((instance) => [String(instance.instanceId), instance]),
    );
    return {
      contractVersion: ACCOUNT_LIMITS_CONTRACT_VERSION,
      readAt: DateTime.formatIso(DateTime.makeUnsafe(nowMs)),
      snapshots: [...snapshots.values()]
        .filter((snapshot) => {
          // A directly polled subscription has no instance behind it.
          if (snapshot.reader === undefined) return true;
          const liveInstance = (instanceId: string) => {
            const current = activeInstances.get(instanceId);
            if (current === undefined) return false;
            const known = knownInstances.get(instanceId);
            return known === undefined || known === current;
          };
          // Two kinds of evidence, and both are needed. `reader` is the only
          // one an instance whose every read failed ever produces, since a
          // claim is moved by success alone. The claims are the only one that
          // survives the last writer of a shared subscription being removed.
          if (
            liveInstance(String(snapshot.reader.providerInstanceId)) &&
            activeInstances.get(String(snapshot.reader.providerInstanceId))?.driverKind ===
              snapshot.reader.driver
          ) {
            return true;
          }
          for (const [instanceId, claimedKeys] of claimedSubscriptions) {
            if (claimedKeys.has(snapshot.subscription.key) && liveInstance(instanceId)) {
              return true;
            }
          }
          return false;
        })
        .sort((left, right) => left.subscription.key.localeCompare(right.subscription.key)),
    } satisfies AccountLimitsSummary;
  });

  const scheduledRefresh = Effect.forever(
    refreshStale.pipe(Effect.andThen(Effect.sleep(refreshInterval))),
  );
  const registryRefresh = input.registryChanges
    ? Effect.forever(PubSub.take(input.registryChanges).pipe(Effect.andThen(refreshStale)))
    : Effect.never;
  // Adding or removing a subscription refreshes at once rather than waiting
  // out the tick, the same way a provider instance change does.
  const subscriptionRefresh = input.subscriptionChanges
    ? Effect.forever(PubSub.take(input.subscriptionChanges).pipe(Effect.andThen(refreshStale)))
    : Effect.never;
  const run = Effect.raceFirst(
    scheduledRefresh,
    Effect.raceFirst(registryRefresh, subscriptionRefresh),
  );
  return { readSummary, ingest, refreshStale, run } satisfies AccountLimitsServiceShape;
});

/**
 * Bind each configured subscription to the reader that meters it.
 *
 * The credential is fetched here and closed over, so it reaches the request and
 * nothing else — the service never holds one, and a subscription whose
 * credential has gone is simply not polled rather than polled with nothing.
 */
export const listSubscriptionsFrom = Effect.fn(function* (
  subscriptions: SubscriptionRegistry.SubscriptionRegistryShape,
  httpClient: HttpClient.HttpClient,
  pausedNamespaces: ReadonlySet<AccountLimitsNamespace> = ACCOUNT_LIMITS_PAUSED_NAMESPACES,
) {
  const get = makeSubscriptionHttpGet(httpClient);
  const records = yield* subscriptions.list;
  const polled: PolledSubscription[] = [];
  for (const record of records) {
    // A paused vendor keeps its record and credential; dropping it here lets the
    // reconciler clear only its cached reading.
    if (pausedNamespaces.has(record.namespace)) continue;
    const credential = yield* subscriptions.credential(record);
    if (credential === null) continue;
    const read =
      record.namespace === "opencode-go"
        ? (nowMs: number) => readOpenCodeGoUsage({ credential, get, nowMs })
        : record.namespace === "zai"
          ? (nowMs: number) => readZaiUsage({ credential, get, nowMs })
          : null;
    if (read === null) continue;
    polled.push({
      key: record.key,
      subscription: { key: record.key, label: record.label },
      read,
      retire: subscriptions.remove(record.key),
    });
  }
  return polled as ReadonlyArray<PolledSubscription>;
});

export const make = Effect.gen(function* () {
  const config = yield* ServerConfig;
  const registry = yield* ProviderInstanceRegistry;
  const subscriptions = yield* SubscriptionRegistry.SubscriptionRegistry;
  const httpClient = yield* HttpClient.HttpClient;
  const path = yield* Path.Path;
  const registryChanges = yield* registry.subscribeChanges;
  const subscriptionChanges = yield* subscriptions.subscribeChanges;
  return yield* makeAccountLimitsService({
    cachePath: path.join(config.stateDir, "account-limits.json"),
    listInstances: registry.listInstances,
    listSubscriptions: listSubscriptionsFrom(subscriptions, httpClient),
    registryChanges,
    subscriptionChanges,
    recordReadings: yield* makeRecordLimitReadings,
  });
});

export const layer = Layer.effect(
  AccountLimitsService,
  Effect.gen(function* () {
    const service = yield* make;
    yield* service.run.pipe(Effect.ignoreCause({ log: true }), Effect.forkScoped);
    return service;
  }),
);
