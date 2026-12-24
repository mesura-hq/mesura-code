/** Multi-environment projection for provider subscription limits. */
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import {
  ACCOUNT_LIMITS_CONTRACT_VERSION,
  ACCOUNT_LIMITS_NAMESPACE_ORDER,
  ACCOUNT_LIMITS_PAUSED_NAMESPACES,
  ACCOUNT_LIMITS_VENDOR_NAME,
  accountLimitsNamespaceOf,
  accountLimitsWindowKey,
  isFoldableSubscriptionKey,
  type AccountLimitsNamespace,
  type AccountLimitsSnapshot,
  type AccountLimitsSummary,
  type AccountLimitsWindow,
} from "@t3tools/contracts/accountLimits";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { ServerProviderResetCredits } from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import { elapsedShare } from "@t3tools/shared/usageLimits";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { appAtomRegistry } from "../rpc/atomRegistry";
import {
  deriveProviderInstanceEntries,
  isProviderInstancePickerReady,
  type ProviderInstanceEntry,
} from "../providerInstances";
import { environmentPresentations } from "./presentation";
import { serverEnvironment } from "./server";

const ACCOUNT_LIMITS_STALE_AFTER_MS = 5 * 60 * 1000;
const SPARK_METER_IDS = new Set(["codex_bengalfox", "codex_spark"]);
const SPARK_METER_LABEL = "GPT-5.3-Codex-Spark";
const HIDDEN_CLAUDE_PLACEHOLDER_METER_IDS = new Set(["nimbus_quill"]);

export interface EnvironmentAccountLimitsInput {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly connectionPhase: EnvironmentConnectionPhase;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly isPending: boolean;
  readonly error: string | null;
  readonly summary: AccountLimitsSummary | null;
  readonly receivedAtMs: number | null;
}

export type EnvironmentAccountLimitsState =
  | "pending"
  | "disconnected"
  | "error"
  | "unsupported-contract"
  | "ready";

export interface EnvironmentAccountLimitsStatus extends EnvironmentAccountLimitsInput {
  readonly state: EnvironmentAccountLimitsState;
}

export type AccountLimitsRowState =
  | "missing"
  | "current"
  | "stale"
  | "refresh-failed"
  | "stale-refresh-failed"
  /** The reading arrived and this version could not parse it — our bug. */
  | "not-understood";

/** One window as it will be rendered, dated by the environment that reported it. */
export interface AccountLimitsRowWindow {
  readonly window: AccountLimitsWindow;
  /** The reporting environment's current time, for the reset countdown. */
  readonly environmentNowMs: number | null;
  /** How old this number is on the environment that reported it. */
  readonly ageMs: number | null;
}

/** Banked resets, which the reading agent's provider reports apart from the windows. */
export interface AccountLimitsRowResetCredits {
  readonly credits: ServerProviderResetCredits;
  /** The reporting environment's current time, for the expiry countdowns. */
  readonly environmentNowMs: number | null;
}

export interface AccountLimitsRowEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}

/**
 * One subscription, as one row, whatever number of environments report it.
 */
export interface AccountLimitsRow {
  /** Group identity: the account key when the provider named one. */
  readonly key: string;
  /** The agent that read it, when one did. Absent on a directly polled plan. */
  readonly driver?: ProviderDriverKind | undefined;
  /** The vendor this subscription is metered by, when its key names one. */
  readonly namespace?: AccountLimitsNamespace | undefined;
  /** The subscription's own name, e.g. "OpenCode Go" — not the agent's. */
  readonly providerLabel: string;
  readonly accentColor?: string | undefined;
  readonly plan: string | null;
  /**
   * What tells this row apart from the other rows of the same provider: the
   * account the provider named, or the environment when it named none. Null
   * when the provider has one row and nothing needs telling apart.
   */
  readonly subtitle: string | null;
  readonly environments: ReadonlyArray<AccountLimitsRowEnvironment>;
  readonly windows: ReadonlyArray<AccountLimitsRowWindow>;
  /** Null when no agent reading this subscription reports banked resets. */
  readonly resetCredits: AccountLimitsRowResetCredits | null;
  readonly state: AccountLimitsRowState;
  /** Age of the freshest number in this row. */
  readonly readingAgeMs: number | null;
}

export interface AccountLimitsProjection {
  readonly environments: ReadonlyArray<EnvironmentAccountLimitsStatus>;
  readonly rows: ReadonlyArray<AccountLimitsRow>;
  readonly isPending: boolean;
  readonly isPartial: boolean;
}

function environmentState(input: EnvironmentAccountLimitsInput): EnvironmentAccountLimitsState {
  if (input.summary !== null && input.summary.contractVersion !== ACCOUNT_LIMITS_CONTRACT_VERSION) {
    return "unsupported-contract";
  }
  if (input.connectionPhase !== "connected") return "disconnected";
  if (input.error !== null) return "error";
  if (input.summary !== null) return "ready";
  return input.isPending ? "pending" : "error";
}

function timestampMillis(value: string): number {
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? timestamp : Number.NEGATIVE_INFINITY;
}

/**
 * Keyed by the subscription, never by the instance that read it: one OpenCode instance
 * drives several plans, and keying by instance let the second replace the first.
 */
function newestSnapshotsBySubscription(
  snapshots: ReadonlyArray<AccountLimitsSnapshot>,
): ReadonlyMap<string, AccountLimitsSnapshot> {
  const newest = new Map<string, AccountLimitsSnapshot>();
  for (const snapshot of snapshots) {
    const key = snapshot.subscription.key;
    const previous = newest.get(key);
    if (
      previous === undefined ||
      timestampMillis(snapshot.lastAttempt.attemptedAt) >=
        timestampMillis(previous.lastAttempt.attemptedAt)
    ) {
      newest.set(key, snapshot);
    }
  }
  return newest;
}

function rowState(snapshot: AccountLimitsSnapshot | null, nowMs: number): AccountLimitsRowState {
  // "We could not understand it" is our bug and reads differently from an
  // outage, so it outranks the generic failed state rather than hiding inside it.
  if (snapshot?.lastAttempt.status === "failed" && snapshot.lastAttempt.reason === "unrecognized") {
    return "not-understood";
  }
  if (snapshot === null || snapshot.observation === null) {
    return snapshot?.lastAttempt.status === "failed" ? "refresh-failed" : "missing";
  }
  const observedAt = timestampMillis(snapshot.observation.observedAt);
  const isStale =
    observedAt === Number.NEGATIVE_INFINITY || nowMs - observedAt >= ACCOUNT_LIMITS_STALE_AFTER_MS;
  if (snapshot.lastAttempt.status === "failed") {
    return isStale ? "stale-refresh-failed" : "refresh-failed";
  }
  return isStale ? "stale" : "current";
}

/**
 * Best first. A subscription read from two environments is only as broken as
 * its healthiest reading: one machine failing to refresh says nothing about the
 * numbers another machine just read from the same account.
 */
const ROW_STATE_ORDER: ReadonlyArray<AccountLimitsRowState> = [
  "current",
  "stale",
  "refresh-failed",
  // Above the stale failure on purpose: "we could not parse it" names a bug
  // somebody can act on, while a stale failure only says the last try missed.
  // It carries no staleness of its own, so age never demotes it.
  "not-understood",
  "stale-refresh-failed",
  "missing",
];

function bestRowState(
  left: AccountLimitsRowState,
  right: AccountLimitsRowState,
): AccountLimitsRowState {
  return ROW_STATE_ORDER.indexOf(left) <= ROW_STATE_ORDER.indexOf(right) ? left : right;
}

function environmentNowMs(environment: EnvironmentAccountLimitsInput, clientNowMs: number): number {
  if (environment.summary === null || environment.receivedAtMs === null) {
    return Number.POSITIVE_INFINITY;
  }
  const readAt = timestampMillis(environment.summary.readAt);
  if (readAt === Number.NEGATIVE_INFINITY) return Number.POSITIVE_INFINITY;
  return readAt + Math.max(0, clientNowMs - environment.receivedAtMs);
}

function ageMillis(observedAt: string | undefined, currentEnvironmentTime: number): number | null {
  if (observedAt === undefined) return null;
  const observed = timestampMillis(observedAt);
  if (!Number.isFinite(currentEnvironmentTime) || observed === Number.NEGATIVE_INFINITY) {
    return null;
  }
  return Math.max(0, currentEnvironmentTime - observed);
}

/**
 * The vendor titles the row ("Claude", not the account address). The address is only a
 * disambiguator, shown as the subtitle when two rows of one vendor would read alike.
 * A subscription the vendor named itself, like a plan, keeps its label as the title.
 */
function subscriptionPresentation(subscription: { readonly key: string; readonly label: string }): {
  readonly title: string;
  readonly accountName: string | null;
  readonly namespace: AccountLimitsNamespace | null;
} {
  const namespace = accountLimitsNamespaceOf(subscription.key);
  if (namespace === null) return { title: subscription.label, accountName: null, namespace };
  const title = ACCOUNT_LIMITS_VENDOR_NAME[namespace];
  // The label repeats the title for a plan the vendor named, and only differs
  // when it is an account address — which is exactly when it is worth showing.
  return {
    title,
    // Both sides now name a vendor from one map, so a label that still differs
    // is a real account address rather than a wording drift.
    accountName: subscription.label === title ? null : subscription.label,
    namespace,
  };
}

/**
 * WORKAROUND: a client-side driver list, because the capability belongs on `ServerProvider`
 * and adding it touches every driver's snapshot. Remove once `ServerProvider` carries it.
 * It gates ONLY the "no reading yet" placeholder; a reading that arrived is always shown.
 */
function reportsAccountLimits(driver: ProviderDriverKind): boolean {
  return driver === "claudeAgent" || driver === "codex";
}

/**
 * Hides an instance whose CLI is missing, which would show "Refresh failed" forever. A
 * reading already held keeps its row whatever the probe says: an instance at `warning`
 * can still be the one metering the account.
 */
function canReportAccountLimits(
  entry: ProviderInstanceEntry | undefined,
  snapshot: AccountLimitsSnapshot | null,
): boolean {
  // The reader named an instance this environment no longer lists.
  if (entry === undefined) return false;
  return isProviderInstancePickerReady(entry) || snapshot?.observation != null;
}

interface AccountLimitsCandidate {
  readonly groupKey: string;
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly environmentNowMs: number | null;
  readonly driver?: ProviderDriverKind | undefined;
  readonly namespace?: AccountLimitsNamespace | undefined;
  /** The subscription's name, which is what the row is titled by. */
  readonly displayName: string;
  readonly accentColor?: string | undefined;
  readonly snapshot: AccountLimitsSnapshot | null;
  readonly resetCredits?: ServerProviderResetCredits | undefined;
  /** Age of the `resetCredits` reading, which the dock's window reading does not date. */
  readonly resetCreditsAgeMs?: number | null;
  readonly state: AccountLimitsRowState;
  /** The account the provider named, when it named one. */
  readonly accountName: string | null;
  readonly windows: ReadonlyArray<AccountLimitsRowWindow>;
  /** Age of this candidate's freshest window, for choosing what the row shows. */
  readonly readingAgeMs: number | null;
}

function candidateWindows(
  candidate: Omit<AccountLimitsCandidate, "windows" | "readingAgeMs">,
  currentEnvironmentTime: number,
): ReadonlyArray<AccountLimitsRowWindow> {
  const observation = candidate.snapshot?.observation ?? null;
  if (observation === null) return [];
  return selectVisibleAccountLimitWindows(observation.windows).map((window) => ({
    window,
    environmentNowMs: Number.isFinite(currentEnvironmentTime) ? currentEnvironmentTime : null,
    // A window carries its own date once the environment reports one. Older
    // environments date the whole observation, so fall back to that.
    ageMs: ageMillis(window.observedAt ?? observation.observedAt, currentEnvironmentTime),
  }));
}

/** Unknown age loses to any known age, so a dated reading always wins. */
function isFresher(candidate: AccountLimitsRowWindow, incumbent: AccountLimitsRowWindow): boolean {
  if (candidate.ageMs === null) return false;
  if (incumbent.ageMs === null) return true;
  return candidate.ageMs < incumbent.ageMs;
}

function freshestWindows(
  candidates: ReadonlyArray<AccountLimitsCandidate>,
): ReadonlyArray<AccountLimitsRowWindow> {
  const chosen = new Map<string, AccountLimitsRowWindow>();
  for (const candidate of candidates) {
    for (const rowWindow of candidate.windows) {
      const key = accountLimitsWindowKey(rowWindow.window);
      const incumbent = chosen.get(key);
      if (incumbent === undefined || isFresher(rowWindow, incumbent)) chosen.set(key, rowWindow);
    }
  }
  return [...chosen.values()];
}

/**
 * Credits are read apart from the dock's windows, so a fresh window says nothing about the count
 * beside it: the freshest credit reading wins. An explicit zero is a reading too.
 */
function freshestResetCredits(
  candidates: ReadonlyArray<AccountLimitsCandidate>,
): AccountLimitsCandidate | undefined {
  let freshest: AccountLimitsCandidate | undefined;
  for (const candidate of candidates) {
    if (candidate.resetCredits === undefined) continue;
    const age = candidate.resetCreditsAgeMs ?? null;
    const incumbentAge = freshest?.resetCreditsAgeMs ?? null;
    if (freshest === undefined || (age !== null && (incumbentAge === null || age < incumbentAge))) {
      freshest = candidate;
    }
  }
  return freshest;
}

function smallestAge(ages: ReadonlyArray<number | null>): number | null {
  let smallest: number | null = null;
  for (const age of ages) {
    if (age === null) continue;
    if (smallest === null || age < smallest) smallest = age;
  }
  return smallest;
}

/**
 * The candidate whose numbers the row presents as its own — plan, provider
 * name, accent. The freshest reading wins so the row never labels itself from
 * a machine that has not talked to the provider in an hour.
 */
function leadCandidate(candidates: ReadonlyArray<AccountLimitsCandidate>): AccountLimitsCandidate {
  // A group only exists because a candidate was pushed into it, so the sort
  // always has something to return.
  return [...candidates].sort((left, right) => {
    const leftAge = left.readingAgeMs ?? Number.POSITIVE_INFINITY;
    const rightAge = right.readingAgeMs ?? Number.POSITIVE_INFINITY;
    return leftAge - rightAge;
  })[0]!;
}

/**
 * Readings with the same account key from several environments fold into one row, each
 * window showing the freshest. A reading with no account key is never folded: it keeps
 * its own row, labelled by environment.
 */
export function projectAccountLimits(
  inputs: ReadonlyArray<EnvironmentAccountLimitsInput>,
  nowMs: number,
  pausedNamespaces: ReadonlySet<AccountLimitsNamespace> = ACCOUNT_LIMITS_PAUSED_NAMESPACES,
): AccountLimitsProjection {
  const environments = inputs.map((input) => ({ ...input, state: environmentState(input) }));
  const groups = new Map<string, AccountLimitsCandidate[]>();

  for (const environment of environments) {
    if (environment.state !== "ready" || environment.summary === null) continue;
    const snapshots = newestSnapshotsBySubscription(environment.summary.snapshots);
    const currentEnvironmentTime = environmentNowMs(environment, nowMs);
    // Walk the subscriptions the environment reported, not the agents it has
    // configured. An agent is one way a subscription gets read, and some are
    // read by none — so iterating agents would drop exactly the new rows.
    const entriesByInstance = new Map(
      deriveProviderInstanceEntries(environment.providers).map((entry) => [
        String(entry.instanceId),
        entry,
      ]),
    );
    // Every instance that reported anything, taken before the dedup: one whose
    // reading lost to a fresher one for the same subscription still reported,
    // and giving it a second "no reading yet" row would double the account.
    const providersByInstance = new Map(
      environment.providers.map((provider) => [String(provider.instanceId), provider]),
    );
    const readInstances = new Set(
      environment.summary.snapshots.flatMap((snapshot) =>
        snapshot.reader === undefined ? [] : [String(snapshot.reader.providerInstanceId)],
      ),
    );
    for (const snapshot of snapshots.values()) {
      const reader = snapshot.reader;
      const entry =
        reader === undefined ? undefined : entriesByInstance.get(String(reader.providerInstanceId));
      // A reader this environment no longer lists costs the row its icon, not
      // its existence: the numbers are still a real subscription's, and
      // dropping it would blink a row out on a reconnect race.
      if (entry !== undefined && !canReportAccountLimits(entry, snapshot)) continue;
      // An unfoldable reading keys on environment plus its own key, never the instance:
      // the key's ordinal tells one instance's unnamed plans apart. `#env:` cannot
      // collide with real keys, which start with a vendor namespace.
      const foldable = isFoldableSubscriptionKey(snapshot.subscription.key)
        ? snapshot.subscription
        : null;
      const presentation = subscriptionPresentation(snapshot.subscription);
      // An environment on an older build still reports a paused vendor.
      if (presentation.namespace !== null && pausedNamespaces.has(presentation.namespace)) continue;
      const readerLimits =
        reader === undefined
          ? undefined
          : providersByInstance.get(String(reader.providerInstanceId))?.usageLimits;
      const resetCredits = readerLimits?.resetCredits;
      const partial = {
        groupKey: foldable?.key ?? `#env:${environment.environmentId}:${snapshot.subscription.key}`,
        environmentId: environment.environmentId,
        environmentLabel: environment.label,
        environmentNowMs: Number.isFinite(currentEnvironmentTime) ? currentEnvironmentTime : null,
        ...(reader && entry ? { driver: reader.driver } : {}),
        ...(presentation.namespace ? { namespace: presentation.namespace } : {}),
        displayName: presentation.title,
        ...(entry?.accentColor ? { accentColor: entry.accentColor } : {}),
        snapshot,
        ...(resetCredits
          ? {
              resetCredits,
              // An environment that predates `readAt` dates them by the probe, which window
              // events advance; it can overstate how fresh the count is.
              resetCreditsAgeMs: ageMillis(
                resetCredits.readAt ?? readerLimits?.checkedAt,
                currentEnvironmentTime,
              ),
            }
          : {}),
        state: rowState(snapshot, currentEnvironmentTime),
        accountName: presentation.accountName,
      } satisfies Omit<AccountLimitsCandidate, "windows" | "readingAgeMs">;
      const windows = candidateWindows(partial, currentEnvironmentTime);
      const candidate: AccountLimitsCandidate = {
        ...partial,
        windows,
        readingAgeMs: smallestAge(windows.map((rowWindow) => rowWindow.ageMs)),
      };
      const group = groups.get(candidate.groupKey);
      if (group) group.push(candidate);
      else groups.set(candidate.groupKey, [candidate]);
    }

    // A configured agent with no reading yet still gets a row, or a fresh Claude would
    // vanish from the panel. Only agents that report limits: Cursor or Grok would hold
    // "No reading yet" forever, since only a reading clears it.
    for (const entry of deriveProviderInstanceEntries(environment.providers)) {
      if (!reportsAccountLimits(entry.driverKind)) continue;
      if (readInstances.has(String(entry.instanceId))) continue;
      if (!canReportAccountLimits(entry, null)) continue;
      const partial = {
        groupKey: `#env:${environment.environmentId}:${entry.instanceId}`,
        environmentId: environment.environmentId,
        environmentLabel: environment.label,
        environmentNowMs: Number.isFinite(currentEnvironmentTime) ? currentEnvironmentTime : null,
        driver: entry.driverKind,
        displayName: entry.displayName,
        ...(entry.accentColor ? { accentColor: entry.accentColor } : {}),
        snapshot: null,
        state: rowState(null, currentEnvironmentTime),
        accountName: null,
      } satisfies Omit<AccountLimitsCandidate, "windows" | "readingAgeMs">;
      const candidate: AccountLimitsCandidate = {
        ...partial,
        windows: [],
        readingAgeMs: null,
      };
      const group = groups.get(candidate.groupKey);
      if (group) group.push(candidate);
      else groups.set(candidate.groupKey, [candidate]);
    }
  }

  const rows = [...groups].map(([key, candidates]) => {
    const lead = leadCandidate(candidates);
    const windows = freshestWindows(candidates);
    const creditsSource = freshestResetCredits(candidates);
    return {
      key,
      driver: lead.driver,
      ...(lead.namespace ? { namespace: lead.namespace } : {}),
      providerLabel: lead.displayName,
      accentColor: lead.accentColor,
      plan: lead.snapshot?.observation?.plan ?? null,
      subtitle: null,
      environments: candidates.map((candidate) => ({
        environmentId: candidate.environmentId,
        label: candidate.environmentLabel,
      })),
      windows,
      resetCredits: creditsSource?.resetCredits
        ? {
            credits: creditsSource.resetCredits,
            environmentNowMs: creditsSource.environmentNowMs,
          }
        : null,
      state: candidates.map((candidate) => candidate.state).reduce(bestRowState),
      readingAgeMs: smallestAge(windows.map((rowWindow) => rowWindow.ageMs)),
      accountName: lead.accountName,
    };
  });

  const orderedRows = rows.toSorted((left, right) => vendorRank(left) - vendorRank(right));
  const readyCount = environments.filter((environment) => environment.state === "ready").length;
  const pendingCount = environments.filter((environment) => environment.state === "pending").length;
  return {
    environments,
    rows: withSubtitles(orderedRows),
    isPending: readyCount === 0 && pendingCount > 0,
    isPartial: readyCount > 0 && environments.some((environment) => environment.state !== "ready"),
  };
}

/** The vendor an agent's subscription belongs to, for a row that has no reading to name one. */
const NAMESPACE_BY_DRIVER: Readonly<Record<string, AccountLimitsNamespace>> = {
  claudeAgent: "anthropic",
  codex: "openai",
  antigravity: "antigravity",
};

function vendorRank(row: {
  readonly namespace?: AccountLimitsNamespace | undefined;
  readonly driver?: ProviderDriverKind | undefined;
}): number {
  const namespace =
    row.namespace ?? (row.driver === undefined ? undefined : NAMESPACE_BY_DRIVER[row.driver]);
  const rank = namespace === undefined ? -1 : ACCOUNT_LIMITS_NAMESPACE_ORDER.indexOf(namespace);
  return rank === -1 ? ACCOUNT_LIMITS_NAMESPACE_ORDER.length : rank;
}

interface RowDraft extends Omit<AccountLimitsRow, "subtitle"> {
  readonly subtitle: null;
  /** The account the provider named, before we know whether it distinguishes. */
  readonly accountName: string | null;
}

/**
 * A row only needs a subtitle when another row would read the same. Two Codex
 * instances the user already named apart tell themselves apart, so counting per
 * driver rather than per rendered title would put an address under both of them
 * for nothing.
 */
function withSubtitles(rows: ReadonlyArray<RowDraft>): ReadonlyArray<AccountLimitsRow> {
  const titleOf = (row: { readonly driver?: string | undefined; readonly providerLabel: string }) =>
    `${row.driver ?? "-"}:${row.providerLabel}`;
  const titles = new Map<string, number>();
  for (const row of rows) {
    titles.set(titleOf(row), (titles.get(titleOf(row)) ?? 0) + 1);
  }
  return rows.map(({ accountName, ...row }) => {
    if ((titles.get(titleOf(row)) ?? 0) < 2) return { ...row, subtitle: null };
    const environmentLabels = [...new Set(row.environments.map((entry) => entry.label))];
    return {
      ...row,
      subtitle: accountName ?? environmentLabels.join(", "),
    };
  });
}

/** Exported for its unit test; `candidateWindows` above is the only caller. */
export function selectVisibleAccountLimitWindows(
  windows: ReadonlyArray<AccountLimitsWindow>,
): ReadonlyArray<AccountLimitsWindow> {
  return windows.filter(
    (window) =>
      !SPARK_METER_IDS.has(window.meter?.id ?? "") &&
      !HIDDEN_CLAUDE_PLACEHOLDER_METER_IDS.has(window.meter?.id ?? "") &&
      window.meter?.label !== SPARK_METER_LABEL,
  );
}

/**
 * How much of the window would be used by now at an even pace, as a percent. Null when the
 * window has no reset time or length. Reuses the Usage page's elapsed share so the dock's
 * pace mark and the page's agree.
 */
export function accountLimitsWindowPacePercent(
  window: AccountLimitsWindow,
  environmentNowMs: number | null,
): number | null {
  if (window.resetsAt === null || window.windowMinutes === null || environmentNowMs === null) {
    return null;
  }
  const share = elapsedShare(
    {
      id: window.id,
      kind: "other",
      label: window.label,
      usedPercent: window.usedPercent,
      resetsAt: window.resetsAt,
      windowDurationMins: window.windowMinutes,
    },
    environmentNowMs,
  );
  return share === null ? null : share * 100;
}

const accountLimitsReceiptTimes = new WeakMap<AccountLimitsSummary, number>();

function accountLimitsReceiptTime(summary: AccountLimitsSummary): number {
  const existing = accountLimitsReceiptTimes.get(summary);
  if (existing !== undefined) return existing;
  const receivedAt = Date.now();
  accountLimitsReceiptTimes.set(summary, receivedAt);
  return receivedAt;
}

const environmentAccountLimitsAtom = Atom.make(
  (get): ReadonlyArray<EnvironmentAccountLimitsInput> => {
    const inputs: EnvironmentAccountLimitsInput[] = [];
    for (const [environmentId, presentation] of get(environmentPresentations.presentationsAtom)) {
      const result = get(serverEnvironment.accountLimits({ environmentId, input: {} }));
      const summary = Option.getOrNull(AsyncResult.value(result));
      inputs.push({
        environmentId,
        label: presentation.entry.target.label,
        connectionPhase: presentation.connection.phase,
        providers: get(serverEnvironment.providersValueAtom(environmentId)) ?? [],
        isPending: result.waiting,
        error:
          result._tag === "Failure" ? "This environment could not report account limits." : null,
        summary,
        receivedAtMs: summary === null ? null : accountLimitsReceiptTime(summary),
      });
    }
    return inputs;
  },
).pipe(Atom.withLabel("web-account-limits:environments"));

// Ages are measured when the readings change; no timer re-projects them.
const accountLimitsProjectionAtom = Atom.make((get): AccountLimitsProjection =>
  projectAccountLimits(get(environmentAccountLimitsAtom), Date.now()),
).pipe(Atom.withLabel("web-account-limits:projection"));

export interface AccountLimitsView extends AccountLimitsProjection {
  readonly refresh: () => void;
}

export function useAccountLimits(): AccountLimitsView {
  const projection = useAtomValue(accountLimitsProjectionAtom);
  const refresh = () => {
    for (const environment of projection.environments) {
      appAtomRegistry.refresh(
        serverEnvironment.accountLimits({ environmentId: environment.environmentId, input: {} }),
      );
    }
  };
  return { ...projection, refresh };
}
