import type {
  StableUpdateAttempt,
  StableUpdateHostHistory,
  StableUpdateHostLiveStatus,
  StableUpdateHostPendingReason,
  StableUpdateHostPhase,
  StableUpdateHostRoleContract,
  StableUpdateInstallerReceiptContract,
  StableUpdateLiveBlocker,
  StableUpdateStatusSnapshot,
  StableUpdateSupervisorReport,
} from "@t3tools/contracts/stableUpdates";

const REVISION_RE = /^[0-9a-f]{40}$/u;

export function isValidStableRevision(revision: string | undefined): revision is string {
  return typeof revision === "string" && REVISION_RE.test(revision) && revision !== "0".repeat(40);
}

export function shortStableRevision(revision: string | undefined): string {
  if (typeof revision !== "string") return "";
  const trimmed = revision.trim();
  return trimmed.length >= 7 ? trimmed.slice(0, 7) : trimmed;
}

export interface StableUpdatePersistedOperation {
  readonly coordinatorEnvironmentId: string;
  readonly revision: string;
  readonly idempotencyKey: string;
  readonly updateId?: string;
  readonly uncertain?: boolean;
  readonly createdAtMs: number;
}

export const STABLE_UPDATE_OPERATION_STORAGE_KEY = "mesura:stable-update:operation:v1";

export function parsePersistedStableUpdateOperation(
  raw: string | null | undefined,
): StableUpdatePersistedOperation | null {
  if (typeof raw !== "string" || raw.trim() === "") return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    const record = parsed as Record<string, unknown>;
    if (
      typeof record.coordinatorEnvironmentId !== "string" ||
      record.coordinatorEnvironmentId.trim() === "" ||
      typeof record.revision !== "string" ||
      !isValidStableRevision(record.revision) ||
      typeof record.idempotencyKey !== "string" ||
      record.idempotencyKey.trim() === "" ||
      typeof record.createdAtMs !== "number" ||
      !Number.isFinite(record.createdAtMs)
    ) {
      return null;
    }
    return {
      coordinatorEnvironmentId: record.coordinatorEnvironmentId,
      revision: record.revision,
      idempotencyKey: record.idempotencyKey,
      ...(typeof record.updateId === "string" && record.updateId.trim() !== ""
        ? { updateId: record.updateId }
        : {}),
      ...(record.uncertain === true ? { uncertain: true } : {}),
      createdAtMs: record.createdAtMs,
    };
  } catch {
    return null;
  }
}

export function serializePersistedStableUpdateOperation(
  operation: StableUpdatePersistedOperation,
): string {
  return JSON.stringify(operation);
}

/**
 * Distinguishes confirmed server-side refusals (authorization denied or coordinator rule rejection)
 * from uncertain transport or disconnect outcomes where the server may have accepted the request.
 */
export function isConfirmedStableUpdateRefusal(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const candidate = error as { readonly _tag?: unknown };
  return (
    candidate._tag === "EnvironmentAuthorizationError" ||
    candidate._tag === "StableUpdateCoordinatorError"
  );
}

export interface StableUpdateTurnCounts {
  readonly resumed: number;
  readonly completed: number;
  readonly pending: number;
  readonly stopped: number;
  readonly skipped: number;
}

/**
 * Counts per-turn recovery outcomes only when an installer receipt and inventory exist.
 * Returns `null` when missing so callers never fabricate zeros for an unreported host.
 */
export function countStableUpdateTurns(
  receipt: StableUpdateInstallerReceiptContract | undefined,
): StableUpdateTurnCounts | null {
  if (receipt === undefined) return null;
  let resumed = 0;
  let completed = 0;
  let pending = 0;
  let stopped = 0;
  let skipped = 0;
  for (const turn of receipt.inventory.turns) {
    switch (turn.outcome) {
      case "resumed":
        resumed += 1;
        break;
      case "completed":
        completed += 1;
        break;
      case "pending":
        pending += 1;
        break;
      case "stopped":
        stopped += 1;
        break;
      case "skipped":
        skipped += 1;
        break;
    }
  }
  return { resumed, completed, pending, stopped, skipped };
}

/**
 * Resolves measured interruption duration in milliseconds for one host strictly from verified
 * installer cut (`receipt.startedAt`) and readiness (`receipt.readyAt` / legacy `receipt.finishedAt`)
 * timestamps. Never falls back to coordinator dispatch timestamps (`host.startedAt`), and keeps
 * missing measurements `null` even when older stored records contain unverified values.
 */
export function resolveHostInterruptionMs(host: StableUpdateHostHistory): number | null {
  if (host.receipt !== undefined) {
    const readyAt =
      host.receipt.readyAt === null ? undefined : (host.receipt.readyAt ?? host.receipt.finishedAt);
    if (host.receipt.startedAt === undefined || readyAt === undefined) {
      return null;
    }
    const startMs = Date.parse(host.receipt.startedAt);
    const finishMs = Date.parse(readyAt);
    if (!Number.isFinite(startMs) || !Number.isFinite(finishMs) || finishMs < startMs) {
      return null;
    }
    return finishMs - startMs;
  }
  if (
    typeof host.interruptionMs === "number" &&
    Number.isFinite(host.interruptionMs) &&
    host.interruptionMs >= 0
  ) {
    return host.interruptionMs;
  }
  return null;
}

export function formatStableUpdateDuration(durationMs: number): string {
  const totalSeconds = Math.max(0, Math.round(durationMs / 1000));
  if (totalSeconds < 60) {
    return `${totalSeconds}s`;
  }
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return seconds === 0 ? `${minutes}m` : `${minutes}m ${seconds}s`;
}

export function resolveRemainingWaitMs(
  expiresAt: string | undefined,
  nowMs: number,
): number | null {
  if (expiresAt === undefined) return null;
  const deadlineMs = Date.parse(expiresAt);
  if (!Number.isFinite(deadlineMs)) return null;
  return Math.max(0, deadlineMs - nowMs);
}

export function isHostAttemptTerminal(status: StableUpdateHostHistory["status"]): boolean {
  return status === "committed" || status === "rolled-back" || status === "cancelled";
}

export function isAttemptFullyTerminal(attempt: StableUpdateAttempt | undefined): boolean {
  if (attempt === undefined) return true;
  return attempt.hosts.every((host) => isHostAttemptTerminal(host.status));
}

export type StableUpdateLiveStateKind =
  | "idle"
  | "preparing"
  | "waiting"
  | "cut"
  | "reconnecting"
  | "deferred"
  | "rolled-back"
  | "cancelled"
  | "committed";

export type StableUpdateRetryAction =
  | { readonly kind: "none" }
  | {
      readonly kind: "coordinator-retry";
      readonly updateId: string;
      readonly environmentId: string;
    };

export interface StableUpdatePendingHostSummary {
  readonly environmentId: string;
  readonly role: StableUpdateHostRoleContract;
  readonly pendingReason?: StableUpdateHostPendingReason;
}

export interface StableUpdateDeferredHostSummary {
  readonly environmentId: string;
  readonly role: StableUpdateHostRoleContract;
  readonly pendingReason?: StableUpdateHostPendingReason;
  readonly deferredAt?: string;
}

export interface StableUpdateUnresolvedAuthorization {
  readonly coordinatorEnvironmentId: string;
  readonly revision: string;
  readonly idempotencyKey: string;
}

export interface StableUpdateLiveSummary {
  readonly kind: StableUpdateLiveStateKind;
  readonly isLatestTerminalResult: boolean;
  readonly updateId: string | null;
  readonly pinnedRevision: string | null;
  readonly unresolvedAuthorization: StableUpdateUnresolvedAuthorization | null;
  readonly canAuthorizeNew: boolean;
  readonly authorizeRevision: string | null;
  readonly suggestNewAuthorization: boolean;
  readonly canCancel: boolean;
  readonly cancelUpdateId: string | null;
  readonly cancellableHostIds: ReadonlyArray<string>;
  readonly retryAction: StableUpdateRetryAction;
  readonly waitingBlocker: StableUpdateLiveBlocker | null;
  readonly waitingExpiresAt: string | null;
  readonly waitingReason: StableUpdateHostPendingReason | null;
  readonly pendingHosts: ReadonlyArray<StableUpdatePendingHostSummary>;
  readonly deferredHosts: ReadonlyArray<StableUpdateDeferredHostSummary>;
  readonly committedHostIds: ReadonlyArray<string>;
  readonly cancelledHostIds: ReadonlyArray<string>;
  readonly deferredHostIds: ReadonlyArray<string>;
  readonly rolledBackHostIds: ReadonlyArray<string>;
  readonly offlineHostIds: ReadonlyArray<string>;
  readonly pendingTurnCount: number;
  readonly supervisorStatus: StableUpdateSupervisorReport["status"] | "unavailable" | null;
}

const BLOCKING_WAIT_REASONS: ReadonlySet<StableUpdateHostPendingReason> = new Set([
  "verification-failed",
  "incompatible",
  "uncertain-handoff",
  "draft",
  "terminal",
  "active-use",
  "cancelling",
]);

const NETWORK_WAIT_REASONS: ReadonlySet<StableUpdateHostPendingReason> = new Set([
  "offline",
  "metered",
  "unknown-network",
]);

const WAITING_REASON_PRIORITY: ReadonlyArray<StableUpdateHostPendingReason> = [
  "blocker-timeout",
  "verification-failed",
  "incompatible",
  "uncertain-handoff",
  "draft",
  "terminal",
  "active-use",
  "cancelling",
  "metered",
  "unknown-network",
  "offline",
];

function isCutLikeHost(
  host: StableUpdateHostHistory,
  live: StableUpdateHostLiveStatus | undefined,
): boolean {
  if (isHostAttemptTerminal(host.status)) return false;
  // Verified pre-cut drain or blocker evidence always outranks dispatch pendingReason.
  if (live?.phase === "waiting" || live?.phase === "preparing" || live?.blocker !== undefined) {
    return false;
  }
  if (live?.phase === "cut" || live?.phase === "reconnecting") return true;
  if (host.status === "pending" && host.pendingReason === "awaiting-receipt") {
    return true;
  }
  return (
    host.status === "pending" &&
    !host.canCancel &&
    host.startedAt !== undefined &&
    host.pendingReason !== "handoff-in-flight" &&
    host.pendingReason !== "uncertain-handoff" &&
    host.pendingReason !== "cancelling"
  );
}

function selectWaitingReason(
  hosts: ReadonlyArray<StableUpdateHostHistory>,
): StableUpdateHostPendingReason | null {
  const activeReasons = new Set<StableUpdateHostPendingReason>();
  for (const host of hosts) {
    if (!isHostAttemptTerminal(host.status) && host.pendingReason !== undefined) {
      activeReasons.add(host.pendingReason);
    }
  }
  for (const candidate of WAITING_REASON_PRIORITY) {
    if (activeReasons.has(candidate)) {
      return candidate;
    }
  }
  return null;
}

export function deriveStableUpdateLiveSummary(input: {
  readonly status: StableUpdateStatusSnapshot | null;
  readonly coordinatorEnvironmentId: string | null;
  readonly coordinatorConnected: boolean;
  readonly canMaintain: boolean;
  readonly persistedOperation?: StableUpdatePersistedOperation | null;
  readonly dismissedUpdateId?: string | null;
}): StableUpdateLiveSummary {
  const {
    status,
    coordinatorEnvironmentId,
    coordinatorConnected,
    canMaintain,
    persistedOperation,
    dismissedUpdateId,
  } = input;
  if (status === null || coordinatorEnvironmentId === null) {
    const startupOp =
      persistedOperation !== null &&
      persistedOperation !== undefined &&
      (persistedOperation.updateId === undefined ||
        persistedOperation.updateId !== dismissedUpdateId)
        ? persistedOperation
        : null;
    if (startupOp !== null) {
      return {
        kind: "reconnecting",
        isLatestTerminalResult: false,
        updateId: startupOp.updateId ?? null,
        pinnedRevision: startupOp.revision,
        unresolvedAuthorization:
          startupOp.uncertain === true
            ? {
                coordinatorEnvironmentId: startupOp.coordinatorEnvironmentId,
                revision: startupOp.revision,
                idempotencyKey: startupOp.idempotencyKey,
              }
            : null,
        canAuthorizeNew: false,
        authorizeRevision: null,
        suggestNewAuthorization: false,
        canCancel: false,
        cancelUpdateId: null,
        cancellableHostIds: [],
        retryAction: { kind: "none" },
        waitingBlocker: null,
        waitingExpiresAt: null,
        waitingReason: startupOp.uncertain === true ? "uncertain-handoff" : null,
        pendingHosts: [],
        deferredHosts: [],
        committedHostIds: [],
        cancelledHostIds: [],
        deferredHostIds: [],
        rolledBackHostIds: [],
        offlineHostIds: [],
        pendingTurnCount: 0,
        supervisorStatus: null,
      };
    }
    return {
      kind: "idle",
      isLatestTerminalResult: false,
      updateId: null,
      pinnedRevision: null,
      unresolvedAuthorization: null,
      canAuthorizeNew: false,
      authorizeRevision: null,
      suggestNewAuthorization: false,
      canCancel: false,
      cancelUpdateId: null,
      cancellableHostIds: [],
      retryAction: { kind: "none" },
      waitingBlocker: null,
      waitingExpiresAt: null,
      waitingReason: null,
      pendingHosts: [],
      deferredHosts: [],
      committedHostIds: [],
      cancelledHostIds: [],
      deferredHostIds: [],
      rolledBackHostIds: [],
      offlineHostIds: [],
      pendingTurnCount: 0,
      supervisorStatus: null,
    };
  }

  const rawActive = status.activeAttempt;
  const active =
    rawActive !== undefined && !isAttemptFullyTerminal(rawActive) ? rawActive : undefined;
  const terminalCandidate =
    active !== undefined
      ? undefined
      : rawActive !== undefined && isAttemptFullyTerminal(rawActive)
        ? rawActive
        : status.latestAttempt;
  const latestVisible =
    terminalCandidate !== undefined && terminalCandidate.updateId !== dismissedUpdateId
      ? terminalCandidate
      : undefined;
  const displayed = active ?? latestVisible;
  const isLatestTerminalResult = active === undefined && latestVisible !== undefined;

  const liveByEnv = new Map(status.hosts.map((host) => [host.environmentId, host]));
  const offlineHostIds = status.hosts
    .filter((host) => host.connection === "offline" || host.pendingReason === "offline")
    .map((host) => host.environmentId);

  const displayedHosts = displayed?.hosts ?? [];
  const deferredHosts = displayedHosts.filter((host) => host.status === "deferred");
  const rolledBackHosts = displayedHosts.filter((host) => host.status === "rolled-back");
  const committedHosts = displayedHosts.filter((host) => host.status === "committed");
  const cancelledHosts = displayedHosts.filter((host) => host.status === "cancelled");
  const pendingHostRecords = displayedHosts.filter((host) => host.status === "pending");

  const pendingHosts: ReadonlyArray<StableUpdatePendingHostSummary> = pendingHostRecords.map(
    (host) => ({
      environmentId: host.environmentId,
      role: host.role,
      ...(host.pendingReason === undefined ? {} : { pendingReason: host.pendingReason }),
    }),
  );
  const deferredHostSummaries: ReadonlyArray<StableUpdateDeferredHostSummary> = deferredHosts.map(
    (host) => ({
      environmentId: host.environmentId,
      role: host.role,
      ...(host.pendingReason === undefined ? {} : { pendingReason: host.pendingReason }),
      ...(host.deferredAt === undefined ? {} : { deferredAt: host.deferredAt }),
    }),
  );

  let pendingTurnCount = 0;
  for (const host of displayedHosts) {
    const counts = countStableUpdateTurns(host.receipt);
    if (counts !== null) pendingTurnCount += counts.pending;
  }

  const supervisorStatus: StableUpdateLiveSummary["supervisorStatus"] =
    displayed === undefined ? null : (displayed.supervisor?.status ?? "unavailable");

  const activeHostLive = (host: StableUpdateHostHistory) =>
    !isHostAttemptTerminal(host.status) ? liveByEnv.get(host.environmentId) : undefined;

  const reconnectingLive =
    active === undefined
      ? undefined
      : active.hosts
          .map(activeHostLive)
          .find((live): live is StableUpdateHostLiveStatus => live?.phase === "reconnecting");
  const cutLive =
    active === undefined
      ? undefined
      : active.hosts
          .map(activeHostLive)
          .find((live): live is StableUpdateHostLiveStatus => live?.phase === "cut");
  const waitingLive =
    active === undefined
      ? undefined
      : active.hosts
          .map(activeHostLive)
          .find(
            (live): live is StableUpdateHostLiveStatus =>
              live !== undefined &&
              (live.blocker !== undefined ||
                live.waitExpiresAt !== undefined ||
                live.phase === "waiting"),
          );
  const preparingLive =
    active === undefined
      ? undefined
      : active.hosts
          .map(activeHostLive)
          .find((live): live is StableUpdateHostLiveStatus => live?.phase === "preparing");

  const anyCutLike =
    active?.hosts.some((host) => isCutLikeHost(host, liveByEnv.get(host.environmentId))) === true;

  const matchingPersistedOp =
    persistedOperation !== null &&
    persistedOperation !== undefined &&
    persistedOperation.coordinatorEnvironmentId === coordinatorEnvironmentId
      ? persistedOperation
      : null;
  const unresolvedAuthorization: StableUpdateUnresolvedAuthorization | null =
    active === undefined && matchingPersistedOp !== null && matchingPersistedOp.uncertain === true
      ? {
          coordinatorEnvironmentId: matchingPersistedOp.coordinatorEnvironmentId,
          revision: matchingPersistedOp.revision,
          idempotencyKey: matchingPersistedOp.idempotencyKey,
        }
      : null;

  const hasActiveBlockingWait =
    active !== undefined &&
    active.hosts.some((host) => {
      if (isHostAttemptTerminal(host.status)) return false;
      const live = liveByEnv.get(host.environmentId);
      if (live?.blocker !== undefined) return true;
      return host.pendingReason !== undefined && BLOCKING_WAIT_REASONS.has(host.pendingReason);
    });
  const hasActivePreparing =
    active !== undefined &&
    (preparingLive !== undefined ||
      active.hosts.some(
        (host) =>
          host.status === "pending" &&
          host.pendingReason === undefined &&
          !status.preparedRevisions.includes(active.revision),
      ));
  const hasActiveNetworkWait =
    active !== undefined &&
    active.hosts.some(
      (host) =>
        host.status === "pending" &&
        host.pendingReason !== undefined &&
        NETWORK_WAIT_REASONS.has(host.pendingReason),
    );

  let kind: StableUpdateLiveStateKind = "idle";
  if (
    !coordinatorConnected &&
    (anyCutLike ||
      unresolvedAuthorization !== null ||
      (matchingPersistedOp !== null && matchingPersistedOp.updateId !== undefined))
  ) {
    kind = "reconnecting";
  } else if (active !== undefined) {
    if (reconnectingLive !== undefined) {
      kind = "reconnecting";
    } else if (cutLive !== undefined || anyCutLike) {
      kind = "cut";
    } else if (rolledBackHosts.length > 0) {
      kind = "rolled-back";
    } else if (deferredHosts.length > 0) {
      kind = "deferred";
    } else if (hasActiveBlockingWait) {
      kind = "waiting";
    } else if (hasActivePreparing) {
      kind = "preparing";
    } else if (hasActiveNetworkWait || waitingLive !== undefined) {
      kind = "waiting";
    } else {
      kind = "preparing";
    }
  } else if (unresolvedAuthorization !== null) {
    kind = "waiting";
  } else if (latestVisible !== undefined) {
    if (rolledBackHosts.length > 0) {
      kind = "rolled-back";
    } else if (cancelledHosts.length > 0) {
      kind = "cancelled";
    } else if (committedHosts.length === latestVisible.hosts.length && committedHosts.length > 0) {
      kind = "committed";
    }
  }

  const waitingBlocker = waitingLive?.blocker ?? null;
  const waitingExpiresAt = waitingBlocker?.expiresAt ?? waitingLive?.waitExpiresAt ?? null;
  const waitingReason =
    active !== undefined
      ? selectWaitingReason(active.hosts)
      : unresolvedAuthorization !== null
        ? "uncertain-handoff"
        : null;

  // Each host's `canCancel` flag is authoritative per host so a safe sibling stays cancellable
  // even while the other host is draining or cutting.
  const cancellableHostIds =
    canMaintain && coordinatorConnected && active !== undefined
      ? active.hosts
          .filter((host) => host.canCancel && !isHostAttemptTerminal(host.status))
          .map((host) => host.environmentId)
      : [];
  const canCancel = cancellableHostIds.length > 0;

  let retryAction: StableUpdateRetryAction = { kind: "none" };
  if (canMaintain && coordinatorConnected && active !== undefined) {
    const coordinatorRetryHost = active.hosts.find(
      (host) => host.status === "deferred" || (host.status === "pending" && host.retryAvailable),
    );
    if (coordinatorRetryHost !== undefined) {
      retryAction = {
        kind: "coordinator-retry",
        updateId: active.updateId,
        environmentId: coordinatorRetryHost.environmentId,
      };
    }
  }

  const eligibleMainRevision = isValidStableRevision(status.currentMainRevision)
    ? status.currentMainRevision
    : null;
  const attemptBlocksAuthorization = active !== undefined || unresolvedAuthorization !== null;
  const authorizeRevision = attemptBlocksAuthorization ? null : eligibleMainRevision;
  const canAuthorizeNew = canMaintain && coordinatorConnected && authorizeRevision !== null;
  const suggestNewAuthorization =
    isLatestTerminalResult && rolledBackHosts.length > 0 && canAuthorizeNew;

  const pinnedRevision =
    unresolvedAuthorization?.revision ??
    displayed?.revision ??
    matchingPersistedOp?.revision ??
    eligibleMainRevision;

  return {
    kind,
    isLatestTerminalResult: unresolvedAuthorization !== null ? false : isLatestTerminalResult,
    updateId:
      unresolvedAuthorization !== null
        ? null
        : (displayed?.updateId ?? matchingPersistedOp?.updateId ?? null),
    pinnedRevision,
    unresolvedAuthorization,
    canAuthorizeNew,
    authorizeRevision,
    suggestNewAuthorization,
    canCancel,
    cancelUpdateId: canCancel && active !== undefined ? active.updateId : null,
    cancellableHostIds,
    retryAction,
    waitingBlocker,
    waitingExpiresAt,
    waitingReason,
    pendingHosts,
    deferredHosts: deferredHostSummaries,
    committedHostIds: committedHosts.map((host) => host.environmentId),
    cancelledHostIds: cancelledHosts.map((host) => host.environmentId),
    deferredHostIds: deferredHosts.map((host) => host.environmentId),
    rolledBackHostIds: rolledBackHosts.map((host) => host.environmentId),
    offlineHostIds,
    pendingTurnCount,
    supervisorStatus,
  };
}

export const STABLE_UPDATE_FAST_POLL_MS = 1_000;
export const STABLE_UPDATE_EVIDENCE_POLL_MS = 5_000;
export const STABLE_UPDATE_IDLE_POLL_MS = 15_000;

function hasUnsettledLateEvidence(attempt: StableUpdateAttempt): boolean {
  if (
    attempt.supervisor === undefined ||
    attempt.supervisor.status === "active" ||
    attempt.supervisor.status === "pending"
  ) {
    return true;
  }
  return attempt.hosts.some(
    (host) =>
      !host.pullRequests.complete ||
      host.receipt?.inventory.turns.some((turn) => turn.outcome === "pending") === true,
  );
}

/**
 * Selects the coordinator status polling cadence so fast transitions stay responsive while
 * offline peers, 5-minute deferrals, verification failures, uncertain errors, and terminal
 * states never tight-poll the coordinator.
 */
export function resolveStableUpdateStatusPollIntervalMs(input: {
  readonly status: StableUpdateStatusSnapshot | null;
  readonly coordinatorEnvironmentId: string | null;
  readonly coordinatorConnected: boolean;
  readonly persistedOperation?: StableUpdatePersistedOperation | null;
  readonly inFlightMutation?: boolean;
  readonly historyViewMounted?: boolean;
}): number | null {
  if (!input.coordinatorConnected || input.coordinatorEnvironmentId === null) {
    return null;
  }
  if (input.inFlightMutation === true) {
    return STABLE_UPDATE_FAST_POLL_MS;
  }
  const active =
    input.status?.activeAttempt !== undefined && !isAttemptFullyTerminal(input.status.activeAttempt)
      ? input.status.activeAttempt
      : undefined;
  if (active !== undefined) {
    const liveByEnv = new Map(
      (input.status?.hosts ?? []).map((host) => [host.environmentId, host]),
    );
    const needsFastPoll = active.hosts.some((host) => {
      if (isHostAttemptTerminal(host.status) || host.status === "deferred") return false;
      const live = liveByEnv.get(host.environmentId);
      if (
        live?.phase === "preparing" ||
        live?.phase === "cut" ||
        live?.phase === "reconnecting" ||
        live?.blocker !== undefined ||
        live?.waitExpiresAt !== undefined
      ) {
        return true;
      }
      if (
        host.pendingReason === "handoff-in-flight" ||
        host.pendingReason === "awaiting-receipt" ||
        host.pendingReason === "cancelling" ||
        host.pendingReason === undefined
      ) {
        return true;
      }
      return false;
    });
    return needsFastPoll ? STABLE_UPDATE_FAST_POLL_MS : STABLE_UPDATE_IDLE_POLL_MS;
  }

  const matchingOp =
    input.persistedOperation !== null &&
    input.persistedOperation !== undefined &&
    input.persistedOperation.coordinatorEnvironmentId === input.coordinatorEnvironmentId
      ? input.persistedOperation
      : null;
  if (matchingOp !== null && matchingOp.updateId !== undefined && matchingOp.uncertain !== true) {
    return STABLE_UPDATE_FAST_POLL_MS;
  }

  const latest = input.status?.latestAttempt;
  if (
    input.historyViewMounted === true &&
    latest !== undefined &&
    hasUnsettledLateEvidence(latest)
  ) {
    return STABLE_UPDATE_EVIDENCE_POLL_MS;
  }

  return STABLE_UPDATE_IDLE_POLL_MS;
}

function fingerprintAttempt(attempt: StableUpdateAttempt | undefined): string {
  if (attempt === undefined) return "";
  const supervisor = attempt.supervisor;
  const supervisorPart =
    supervisor === undefined
      ? ""
      : `${supervisor.status}:${supervisor.activeRunId ?? ""}:${supervisor.actions
          .map((action) => `${action.actionId}=${action.outcome}:${action.updatedAt}`)
          .join(",")}:${supervisor.findings.join("\u001f")}:${supervisor.hosts
          .map(
            (host) =>
              `${host.environmentId}=${host.review}:${host.installation ?? ""}:${host.revision ?? ""}`,
          )
          .join(",")}`;
  const hostsPart = attempt.hosts
    .map(
      (host) =>
        `${host.environmentId}:${host.status}:${host.previousRevision}:${host.installedRevision}:${host.pendingReason ?? ""}:${host.canCancel}:${host.retryAvailable}:${host.startedAt ?? ""}:${host.finishedAt ?? ""}:${host.deferredAt ?? ""}:${host.interruptionMs ?? ""}:${host.pullRequests.complete}:${host.pullRequests.entries
          .map((pr) => `${pr.number}:${pr.title}:${pr.url}`)
          .join(",")}:${
          host.receipt?.inventory.turns
            .map((turn) => `${turn.threadId}=${turn.outcome}:${turn.continuationRunId ?? ""}`)
            .join(",") ?? ""
        }`,
    )
    .join(";");
  return `${attempt.updateId}:${attempt.revision}:${attempt.idempotencyKey ?? ""}:${supervisorPart}:${hostsPart}`;
}

/**
 * Compact change fingerprint for `StableUpdateStatusSnapshot` so Settings About refreshes full
 * history whenever active OR older/terminal evidence (historyRevision, supervisor action outcomes
 * or findings, PR metadata, or turn settlement) changes, without polling history directly.
 */
export function stableUpdateStatusFingerprint(status: StableUpdateStatusSnapshot | null): string {
  if (status === null) return "none";
  const hostSummary = status.hosts
    .map(
      (host) =>
        `${host.environmentId}:${host.installedRevision ?? ""}:${host.connection}:${host.phase ?? ""}:${host.pendingReason ?? ""}:${host.blocker?.kind ?? ""}:${host.blocker?.expiresAt ?? ""}:${host.waitExpiresAt ?? ""}`,
    )
    .join("|");
  return `${status.historyRevision ?? ""}#${status.currentMainRevision ?? ""}#${status.preparedRevisions.join(",")}#${hostSummary}#${fingerprintAttempt(status.activeAttempt)}#${fingerprintAttempt(status.latestAttempt)}`;
}

export function resolveHostPhaseLabelKey(
  phase: StableUpdateHostPhase | undefined,
): StableUpdateHostPhase | null {
  return phase ?? null;
}
