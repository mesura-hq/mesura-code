// oxlint-disable effecttsgo/node-builtin-import -- Durable JSON state persistence shares atomic file IO with the standalone update launchers.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import {
  STABLE_UPDATE_BLOCKER_WAIT_MS,
  STABLE_UPDATE_QUIET_PERIOD_MS,
  type StableUpdateAttempt,
  type StableUpdateBuildPriority,
  type StableUpdateConnectionKind,
  type StableUpdateHostAttemptStatus,
  type StableUpdateHostHistory,
  type StableUpdateHostLiveStatus,
  type StableUpdateHostPendingReason,
  type StableUpdateHostPhase,
  type StableUpdateInstallerReceiptContract,
  type StableUpdateLiveBlocker,
  type StableUpdatePullRequestInterval,
  type StableUpdateStatusSnapshot,
  type StableUpdateSupervisorReport,
} from "@t3tools/contracts/stableUpdates";
import type { StableUpdateHostRole } from "@t3tools/shared/stableUpdateInstaller";
import { replaceFileDurably } from "@t3tools/shared/stableUpdateSnapshot";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { SupervisorPeerHostEvidence } from "./supervisorTypes.ts";

export const COORDINATOR_STATE_FILE_NAME = "stable-update-coordinator.json";

const decodeUnknownJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const encodeUnknownJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

export interface StoredPreparedPackage {
  readonly packageDirectory: string;
  readonly packageId: string;
  readonly sha256: string;
  readonly manifestSha256?: string;
  readonly supportedProtocolVersions?: ReadonlyArray<number>;
  readonly version?: string;
}

export interface StoredPreparedRevision {
  readonly revision: string;
  readonly source: string;
  readonly priority: StableUpdateBuildPriority;
  readonly preparedAt: string;
  readonly packages: Readonly<Record<string, StoredPreparedPackage>>;
}

export interface StoredHostDownload {
  readonly environmentId: string;
  readonly revision: string;
  readonly packageDirectory: string;
  readonly packageId: string;
  readonly sha256: string;
  readonly manifestSha256?: string;
  readonly downloadedAt: string;
}

export type StoredHostHandoffState = "not-started" | "dispatching" | "handed-off";

export interface StoredHostAttemptRecord {
  readonly environmentId: string;
  readonly role: StableUpdateHostRole;
  readonly previousRevision: string;
  /** Exact baseline revision confirmed on the host immediately before claiming the cut. */
  readonly cutPreviousRevision?: string;
  readonly installedRevision: string;
  readonly status: StableUpdateHostAttemptStatus;
  readonly pendingReason?: StableUpdateHostPendingReason;
  readonly handoffState: StoredHostHandoffState;
  readonly cancelPending?: boolean;
  readonly expectedPackageId?: string;
  readonly expectedSha256?: string;
  readonly expectedManifestSha256?: string;
  readonly handedOffPackageId?: string;
  readonly handedOffPackageDirectory?: string;
  readonly blockerWaitStartedAtMs?: number;
  readonly explicitRetryPending?: boolean;
  readonly deferredAt?: string;
  readonly startedAt?: string;
  readonly finishedAt?: string;
  readonly pullRequests: StableUpdatePullRequestInterval;
  readonly peerEvidence?: SupervisorPeerHostEvidence;
  readonly receipt?: StableUpdateInstallerReceiptContract;
  readonly interruptionMs?: number;
}

export interface StoredStableUpdateAttempt {
  readonly updateId: string;
  readonly revision: string;
  readonly idempotencyKey?: string;
  readonly source: string;
  readonly checksVerifiedForRevision: string;
  readonly authorizedAt: string;
  readonly authorizedBySessionId: string;
  readonly authorizedBySurface: string;
  readonly hosts: ReadonlyArray<StoredHostAttemptRecord>;
}

export interface StoredMainObservation {
  readonly revision: string;
  readonly changedAtMs: number;
}

export interface StoredCoordinatorState {
  readonly version: 1;
  readonly observedMain?: StoredMainObservation;
  readonly knownHostRevisions: Readonly<Record<string, string>>;
  readonly knownHostProtocolVersions?: Readonly<Record<string, number>>;
  readonly preparedRevisions: Readonly<Record<string, StoredPreparedRevision>>;
  readonly downloads: Readonly<Record<string, Readonly<Record<string, StoredHostDownload>>>>;
  readonly attempts: ReadonlyArray<StoredStableUpdateAttempt>;
}

export class StableUpdateHistoryError extends Schema.TaggedError<StableUpdateHistoryError>()(
  "StableUpdateHistoryError",
  {
    operation: Schema.Literals(["load", "save"]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Stable update coordinator state ${this.operation} failed.`;
  }
}

export function emptyCoordinatorState(): StoredCoordinatorState {
  return {
    version: 1,
    knownHostRevisions: {},
    preparedRevisions: {},
    downloads: {},
    attempts: [],
  };
}

export function coordinatorStatePath(stateDirectory: string): string {
  return NodePath.join(stateDirectory, COORDINATOR_STATE_FILE_NAME);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeKnownHostRevisions(raw: unknown): Readonly<Record<string, string>> {
  if (!isRecord(raw)) return {};
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value === "string" && /^[0-9a-f]{40}$/u.test(value) && value !== "0".repeat(40)) {
      result[key] = value;
    }
  }
  return result;
}

function normalizeLoadedState(raw: unknown): StoredCoordinatorState {
  if (!isRecord(raw) || raw.version !== 1) {
    return emptyCoordinatorState();
  }
  const observedMain =
    isRecord(raw.observedMain) &&
    typeof raw.observedMain.revision === "string" &&
    typeof raw.observedMain.changedAtMs === "number" &&
    Number.isFinite(raw.observedMain.changedAtMs)
      ? { revision: raw.observedMain.revision, changedAtMs: raw.observedMain.changedAtMs }
      : undefined;
  const knownHostRevisions = normalizeKnownHostRevisions(raw.knownHostRevisions);
  const knownHostProtocolVersions: Record<string, number> = {};
  if (isRecord(raw.knownHostProtocolVersions)) {
    for (const [key, value] of Object.entries(raw.knownHostProtocolVersions)) {
      if (typeof value === "number" && Number.isInteger(value) && value >= 1) {
        knownHostProtocolVersions[key] = value;
      }
    }
  }
  const preparedRevisions = isRecord(raw.preparedRevisions)
    ? (raw.preparedRevisions as Readonly<Record<string, StoredPreparedRevision>>)
    : {};
  const downloads = isRecord(raw.downloads)
    ? (raw.downloads as Readonly<Record<string, Readonly<Record<string, StoredHostDownload>>>>)
    : {};
  const attempts = Array.isArray(raw.attempts)
    ? (raw.attempts as ReadonlyArray<StoredStableUpdateAttempt>)
    : [];
  return {
    version: 1,
    ...(observedMain === undefined ? {} : { observedMain }),
    knownHostRevisions,
    ...(Object.keys(knownHostProtocolVersions).length === 0 ? {} : { knownHostProtocolVersions }),
    preparedRevisions,
    downloads,
    attempts,
  };
}

export const loadCoordinatorState = Effect.fn("StableUpdates.history.load")(function* (
  stateDirectory: string,
) {
  const filePath = coordinatorStatePath(stateDirectory);
  const text = yield* Effect.tryPromise({
    try: async () => {
      try {
        return await NodeFSP.readFile(filePath, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
          return undefined;
        }
        throw error;
      }
    },
    catch: (cause) => new StableUpdateHistoryError({ operation: "load", cause }),
  });
  if (text === undefined) {
    return emptyCoordinatorState();
  }
  const parsed = yield* decodeUnknownJson(text).pipe(
    Effect.mapError((cause) => new StableUpdateHistoryError({ operation: "load", cause })),
  );
  return normalizeLoadedState(parsed);
});

export const saveCoordinatorState = Effect.fn("StableUpdates.history.save")(function* (
  stateDirectory: string,
  state: StoredCoordinatorState,
) {
  const filePath = coordinatorStatePath(stateDirectory);
  const encoded = yield* encodeUnknownJson(state).pipe(
    Effect.mapError((cause) => new StableUpdateHistoryError({ operation: "save", cause })),
  );
  yield* Effect.tryPromise({
    try: () => replaceFileDurably(filePath, `${encoded}\n`),
    catch: (cause) => new StableUpdateHistoryError({ operation: "save", cause }),
  });
});

export function isHostTerminal(status: StableUpdateHostAttemptStatus): boolean {
  return status === "committed" || status === "rolled-back" || status === "cancelled";
}

export function isAttemptActive(attempt: StoredStableUpdateAttempt): boolean {
  return attempt.hosts.some((host) => !isHostTerminal(host.status));
}

export function findActiveAttempt(
  state: StoredCoordinatorState,
): StoredStableUpdateAttempt | undefined {
  for (let index = state.attempts.length - 1; index >= 0; index -= 1) {
    const attempt = state.attempts[index];
    if (attempt !== undefined && isAttemptActive(attempt)) {
      return attempt;
    }
  }
  return undefined;
}

export function findLatestAttempt(
  state: StoredCoordinatorState,
): StoredStableUpdateAttempt | undefined {
  return state.attempts.length > 0 ? state.attempts[state.attempts.length - 1] : undefined;
}

export function collectRetainedRevisions(state: StoredCoordinatorState): ReadonlySet<string> {
  const retained = new Set<string>();
  for (const attempt of state.attempts) {
    if (isAttemptActive(attempt)) {
      retained.add(attempt.revision);
    }
  }
  if (state.observedMain !== undefined) {
    retained.add(state.observedMain.revision);
  }
  return retained;
}

export function computeInterruptionMs(
  startedAt: string | undefined,
  finishedAt: string | undefined,
): number | undefined {
  if (startedAt === undefined || finishedAt === undefined) return undefined;
  const startMs = Date.parse(startedAt);
  const finishMs = Date.parse(finishedAt);
  if (!Number.isFinite(startMs) || !Number.isFinite(finishMs) || finishMs < startMs) {
    return undefined;
  }
  return finishMs - startMs;
}

/**
 * Computes host interruption strictly from verified installer cut (`startedAt`) and readiness
 * (`readyAt`, or `finishedAt` for legacy receipts without an explicit `readyAt: null` marker).
 * Never infers downtime from coordinator dispatch timestamps (`host.startedAt`).
 */
export function computeVerifiedReceiptInterruptionMs(
  receipt: StableUpdateInstallerReceiptContract | undefined,
): number | undefined {
  if (receipt === undefined) return undefined;
  const readyAt = receipt.readyAt === null ? undefined : (receipt.readyAt ?? receipt.finishedAt);
  return computeInterruptionMs(receipt.startedAt, readyAt);
}

export interface HostProjectionOverrides {
  readonly receipt?: StableUpdateInstallerReceiptContract;
  readonly interruptionMs?: number;
  readonly canCancel?: boolean;
}

export interface AttemptProjectionOverrides {
  readonly supervisor?: StableUpdateSupervisorReport;
  readonly hostOverrides?: ReadonlyMap<string, HostProjectionOverrides>;
}

export function toPublicHostHistory(
  host: StoredHostAttemptRecord,
  overrides?: HostProjectionOverrides,
): StableUpdateHostHistory {
  const retryAvailable =
    host.cancelPending !== true &&
    (host.status === "deferred" ||
      (host.status === "pending" &&
        (host.pendingReason === "uncertain-handoff" ||
          host.pendingReason === "active-use" ||
          host.pendingReason === "draft" ||
          host.pendingReason === "terminal")));
  const canCancel =
    overrides?.canCancel ??
    (host.cancelPending !== true &&
      ((host.status === "pending" && host.handoffState === "not-started") ||
        host.status === "deferred"));
  const receipt = overrides?.receipt ?? host.receipt;
  const verifiedReceiptInterruptionMs = computeVerifiedReceiptInterruptionMs(receipt);
  const interruptionMs =
    overrides?.interruptionMs ??
    (receipt !== undefined ? verifiedReceiptInterruptionMs : host.interruptionMs);
  return {
    environmentId: host.environmentId,
    role: host.role,
    previousRevision: host.previousRevision,
    installedRevision: host.installedRevision,
    status: host.status,
    ...(host.pendingReason === undefined ? {} : { pendingReason: host.pendingReason }),
    retryAvailable,
    canCancel,
    ...(host.startedAt === undefined ? {} : { startedAt: host.startedAt }),
    ...(host.finishedAt === undefined ? {} : { finishedAt: host.finishedAt }),
    ...(host.deferredAt === undefined ? {} : { deferredAt: host.deferredAt }),
    pullRequests: {
      complete: host.pullRequests.complete,
      entries: [...host.pullRequests.entries],
    },
    ...(receipt === undefined ? {} : { receipt }),
    ...(interruptionMs === undefined ? {} : { interruptionMs }),
  };
}

export function toPublicAttempt(
  attempt: StoredStableUpdateAttempt,
  overrides?: AttemptProjectionOverrides,
): StableUpdateAttempt {
  return {
    updateId: attempt.updateId,
    revision: attempt.revision,
    ...(attempt.idempotencyKey === undefined ? {} : { idempotencyKey: attempt.idempotencyKey }),
    authorizedAt: attempt.authorizedAt,
    authorizedBySessionId: attempt.authorizedBySessionId,
    authorizedBySurface: attempt.authorizedBySurface,
    hosts: attempt.hosts.map((host) =>
      toPublicHostHistory(host, overrides?.hostOverrides?.get(host.environmentId)),
    ),
    ...(overrides?.supervisor === undefined ? {} : { supervisor: overrides.supervisor }),
  };
}

export function toPublicHistory(
  state: StoredCoordinatorState,
  attemptOverrides?: ReadonlyMap<string, AttemptProjectionOverrides>,
): ReadonlyArray<StableUpdateAttempt> {
  return [...state.attempts]
    .reverse()
    .map((attempt) => toPublicAttempt(attempt, attemptOverrides?.get(attempt.updateId)));
}

export function buildStatusSnapshot(input: {
  readonly state: StoredCoordinatorState;
  readonly quietPeriodMs?: number;
  readonly blockerWaitTimeoutMs?: number;
  readonly preparingRevision?: string;
  readonly historyRevision?: string;
  readonly allowCancelDraining?: boolean;
  readonly activeAttemptOverrides?: AttemptProjectionOverrides;
  readonly latestAttemptOverrides?: AttemptProjectionOverrides;
  readonly hostObservations: ReadonlyArray<{
    readonly environmentId: string;
    readonly role: StableUpdateHostRole;
    readonly installedRevision?: string;
    readonly connection: StableUpdateConnectionKind;
    readonly phase?: StableUpdateHostPhase;
    readonly blocker?: StableUpdateLiveBlocker;
    readonly waitExpiresAt?: string;
  }>;
}): StableUpdateStatusSnapshot {
  const active = findActiveAttempt(input.state);
  const latest = findLatestAttempt(input.state);
  const blockerWaitTimeoutMs = input.blockerWaitTimeoutMs ?? STABLE_UPDATE_BLOCKER_WAIT_MS;
  const activeHostOverrides = new Map<string, HostProjectionOverrides>(
    input.activeAttemptOverrides?.hostOverrides ?? [],
  );
  const hosts: Array<StableUpdateHostLiveStatus> = input.hostObservations.map((observed) => {
    const preloaded = Object.keys(input.state.downloads[observed.environmentId] ?? {});
    const activeHost = active?.hosts.find(
      (entry) => entry.environmentId === observed.environmentId,
    );
    const pendingReason =
      activeHost?.pendingReason ??
      (observed.connection === "offline"
        ? "offline"
        : observed.connection === "metered"
          ? "metered"
          : observed.connection === "unknown"
            ? "unknown-network"
            : undefined);
    const isActiveNonTerminal =
      active !== undefined && activeHost !== undefined && !isHostTerminal(activeHost.status);
    const waitExpiresAt = !isActiveNonTerminal
      ? undefined
      : (observed.waitExpiresAt ??
        observed.blocker?.expiresAt ??
        (activeHost.blockerWaitStartedAtMs !== undefined
          ? DateTime.formatIso(
              DateTime.makeUnsafe(activeHost.blockerWaitStartedAtMs + blockerWaitTimeoutMs),
            )
          : undefined));
    let phase = isActiveNonTerminal ? observed.phase : undefined;
    if (phase === undefined && isActiveNonTerminal) {
      if (activeHost.handoffState === "handed-off") {
        phase = observed.connection === "offline" ? "reconnecting" : "cut";
      } else if (activeHost.handoffState === "dispatching") {
        phase =
          activeHost.pendingReason === "uncertain-handoff"
            ? "waiting"
            : observed.connection === "offline"
              ? "reconnecting"
              : "waiting";
      } else if (
        activeHost.status === "pending" &&
        (activeHost.blockerWaitStartedAtMs !== undefined ||
          activeHost.pendingReason === "verification-failed" ||
          activeHost.pendingReason === "incompatible" ||
          activeHost.pendingReason === "offline" ||
          activeHost.pendingReason === "metered" ||
          activeHost.pendingReason === "unknown-network" ||
          activeHost.pendingReason === "uncertain-handoff" ||
          activeHost.pendingReason === "cancelling" ||
          activeHost.pendingReason === "draft" ||
          activeHost.pendingReason === "terminal" ||
          activeHost.pendingReason === "active-use")
      ) {
        phase = "waiting";
      } else if (
        activeHost.status === "pending" &&
        activeHost.handoffState === "not-started" &&
        (input.preparingRevision === active.revision ||
          input.state.preparedRevisions[active.revision] === undefined)
      ) {
        phase = "preparing";
      }
    }
    if (
      isActiveNonTerminal &&
      input.allowCancelDraining === true &&
      activeHost.status === "pending" &&
      activeHost.handoffState === "dispatching" &&
      activeHost.pendingReason === "handoff-in-flight" &&
      activeHost.cancelPending !== true &&
      observed.phase === "waiting"
    ) {
      const priorOverride = activeHostOverrides.get(observed.environmentId);
      activeHostOverrides.set(observed.environmentId, {
        ...priorOverride,
        canCancel: true,
      });
    }
    const blocker = isActiveNonTerminal ? observed.blocker : undefined;
    return {
      environmentId: observed.environmentId,
      role: observed.role,
      ...(observed.installedRevision === undefined
        ? {}
        : { installedRevision: observed.installedRevision }),
      connection: observed.connection,
      preloadedRevisions: preloaded,
      ...(pendingReason === undefined ? {} : { pendingReason }),
      ...(phase === undefined ? {} : { phase }),
      ...(blocker === undefined ? {} : { blocker }),
      ...(waitExpiresAt === undefined ? {} : { waitExpiresAt }),
    };
  });

  const latestDistinct =
    latest !== undefined && (active === undefined || latest.updateId !== active.updateId)
      ? latest
      : undefined;
  const mergedActiveOverrides: AttemptProjectionOverrides | undefined =
    input.activeAttemptOverrides === undefined && activeHostOverrides.size === 0
      ? undefined
      : {
          ...input.activeAttemptOverrides,
          ...(activeHostOverrides.size === 0 ? {} : { hostOverrides: activeHostOverrides }),
        };

  return {
    ...(input.state.observedMain === undefined
      ? {}
      : {
          currentMainRevision: input.state.observedMain.revision,
          quietSince: DateTime.formatIso(DateTime.makeUnsafe(input.state.observedMain.changedAtMs)),
        }),
    quietPeriodMs: input.quietPeriodMs ?? STABLE_UPDATE_QUIET_PERIOD_MS,
    preparedRevisions: Object.keys(input.state.preparedRevisions),
    ...(active === undefined
      ? {}
      : { activeAttempt: toPublicAttempt(active, mergedActiveOverrides) }),
    ...(latestDistinct === undefined
      ? {}
      : { latestAttempt: toPublicAttempt(latestDistinct, input.latestAttemptOverrides) }),
    ...(input.historyRevision === undefined ? {} : { historyRevision: input.historyRevision }),
    hosts,
  };
}
