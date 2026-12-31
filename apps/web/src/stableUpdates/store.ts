import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  deriveStableUpdateLiveSummary,
  isAttemptFullyTerminal,
  isConfirmedStableUpdateRefusal,
  parsePersistedStableUpdateOperation,
  serializePersistedStableUpdateOperation,
  STABLE_UPDATE_OPERATION_STORAGE_KEY,
  stableUpdateStatusFingerprint,
  type StableUpdateLiveSummary,
  type StableUpdatePersistedOperation,
} from "@t3tools/client-runtime/stable-updates";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { AuthEnvironmentMaintainScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  StableUpdateAttempt,
  StableUpdateStatusSnapshot,
  StableUpdateSupervisorReport,
} from "@t3tools/contracts/stableUpdates";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-react";

import { randomUUID } from "../lib/utils";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readEnvironment, useEnvironments } from "../state/environments";
import { localEnvironmentIdAtom } from "../state/primaryEnvironment";
import { readEnvironmentScope, useEnvironmentScope } from "../state/session";
import {
  stableUpdatesAuthorizeCommand,
  stableUpdatesCancelCommand,
  stableUpdatesHistoryCommand,
  stableUpdatesRetryCommand,
  stableUpdatesRetryLocalTurnCommand,
  stableUpdatesStatusCommand,
  stableUpdatesStopSupervisorCommand,
} from "./rpc";

export interface StableUpdateClientState {
  readonly coordinatorEnvironmentId: EnvironmentId | null;
  readonly status: StableUpdateStatusSnapshot | null;
  readonly statusFingerprint: string;
  readonly history: ReadonlyArray<StableUpdateAttempt>;
  readonly historyLoaded: boolean;
  readonly historyLoading: boolean;
  readonly historyError: string | null;
  readonly inFlightAuthorize: boolean;
  readonly inFlightCancel: boolean;
  readonly inFlightRetries: ReadonlySet<string>;
  readonly inFlightStopSupervisors: ReadonlySet<string>;
  readonly lastError: string | null;
  readonly dismissedUpdateId: string | null;
  readonly persistedOperation: StableUpdatePersistedOperation | null;
  readonly historyViewMountedCount: number;
}

export function stableUpdateHostRetryKey(
  coordinatorId: string,
  updateId: string,
  environmentId: string,
): string {
  return `${coordinatorId}:host:${updateId}:${environmentId}`;
}

export function stableUpdateTurnRetryKey(
  coordinatorId: string,
  updateId: string,
  environmentId: string,
  threadId: string,
  originalRunId: string,
): string {
  return `${coordinatorId}:turn:${updateId}:${environmentId}:${threadId}:${originalRunId}`;
}

export function stableUpdateStopSupervisorKey(coordinatorId: string, updateId: string): string {
  return `${coordinatorId}:stop:${updateId}`;
}

function readPersistedOperation(): StableUpdatePersistedOperation | null {
  if (typeof window === "undefined") return null;
  try {
    return parsePersistedStableUpdateOperation(
      window.sessionStorage.getItem(STABLE_UPDATE_OPERATION_STORAGE_KEY),
    );
  } catch {
    return null;
  }
}

function writePersistedOperation(operation: StableUpdatePersistedOperation | null): void {
  if (typeof window === "undefined") return;
  try {
    if (operation === null) {
      window.sessionStorage.removeItem(STABLE_UPDATE_OPERATION_STORAGE_KEY);
    } else {
      window.sessionStorage.setItem(
        STABLE_UPDATE_OPERATION_STORAGE_KEY,
        serializePersistedStableUpdateOperation(operation),
      );
    }
  } catch {
    // Storage may be unavailable in restricted contexts; in-memory state still tracks the operation.
  }
}

function createInitialStableUpdateClientState(): StableUpdateClientState {
  return {
    coordinatorEnvironmentId: null,
    status: null,
    statusFingerprint: "none",
    history: [],
    historyLoaded: false,
    historyLoading: false,
    historyError: null,
    inFlightAuthorize: false,
    inFlightCancel: false,
    inFlightRetries: new Set(),
    inFlightStopSupervisors: new Set(),
    lastError: null,
    dismissedUpdateId: null,
    persistedOperation: readPersistedOperation(),
    historyViewMountedCount: 0,
  };
}

export const stableUpdateStateAtom = Atom.make<StableUpdateClientState>(
  createInitialStableUpdateClientState(),
).pipe(Atom.withLabel("mesura:stable-update-state"));

export function readStableUpdateState(): StableUpdateClientState {
  return appAtomRegistry.get(stableUpdateStateAtom);
}

export function updateStableUpdateState(
  updater: (current: StableUpdateClientState) => StableUpdateClientState,
): StableUpdateClientState {
  const next = updater(appAtomRegistry.get(stableUpdateStateAtom));
  appAtomRegistry.set(stableUpdateStateAtom, next);
  return next;
}

export function useStableUpdateState(): StableUpdateClientState {
  return useAtomValue(stableUpdateStateAtom);
}

export function useHasStableUpdateCoordinator(): boolean {
  return useAtomValue(stableUpdateStateAtom, (state) => state.coordinatorEnvironmentId !== null);
}

/**
 * True only when a discovered Vigilia coordinator manages the local host environment, so
 * unrelated desktop channels or unmanaged hosts are never suppressed.
 */
export function useStableCoordinatorManagesLocalHost(): boolean {
  const localEnvironmentId = useAtomValue(localEnvironmentIdAtom);
  return useAtomValue(stableUpdateStateAtom, (state) => {
    if (state.coordinatorEnvironmentId === null || localEnvironmentId === null) {
      return false;
    }
    if (state.coordinatorEnvironmentId === localEnvironmentId) {
      return true;
    }
    return state.status?.hosts.some((host) => host.environmentId === localEnvironmentId) ?? false;
  });
}

/**
 * Hydrates a saved stable-update operation from sessionStorage when a fresh store mounts
 * (e.g. reload on laptop while Vigilia is restarting and has not answered status yet).
 */
export function rehydratePersistedStableUpdateOperation(): void {
  const persisted = readPersistedOperation();
  if (persisted === null) return;
  updateStableUpdateState((current) => {
    if (
      current.persistedOperation !== null ||
      current.coordinatorEnvironmentId !== null ||
      current.status !== null
    ) {
      return current;
    }
    return {
      ...current,
      persistedOperation: persisted,
    };
  });
}

export function useStableUpdateLiveSummary(): {
  readonly state: StableUpdateClientState;
  readonly summary: StableUpdateLiveSummary;
  readonly coordinatorConnected: boolean;
  readonly canMaintain: boolean;
} {
  const state = useStableUpdateState();
  const { environments } = useEnvironments();
  const canMaintain = useEnvironmentScope(
    state.coordinatorEnvironmentId,
    AuthEnvironmentMaintainScope,
  );
  const coordinatorConnected =
    state.coordinatorEnvironmentId !== null &&
    environments.some(
      (env) =>
        env.environmentId === state.coordinatorEnvironmentId &&
        env.connection.phase === "connected",
    );
  const summary = deriveStableUpdateLiveSummary({
    status: state.status,
    coordinatorEnvironmentId: state.coordinatorEnvironmentId,
    coordinatorConnected,
    canMaintain,
    persistedOperation: state.persistedOperation,
    dismissedUpdateId: state.dismissedUpdateId,
  });
  return { state, summary, coordinatorConnected, canMaintain };
}

export function dismissStableUpdateOutcome(updateId: string | null): void {
  updateStableUpdateState((current) => ({
    ...current,
    dismissedUpdateId: updateId ?? current.dismissedUpdateId,
    lastError: null,
  }));
}

export function clearStableUpdateError(): void {
  updateStableUpdateState((current) => ({
    ...current,
    lastError: null,
  }));
}

function createIdempotencyKey(revision: string): string {
  return `su-${revision.slice(0, 8)}-${randomUUID()}`;
}

/** The fallback is a `msg()` string: the views resolve what this returns with `useMessages()`. */
function extractFailureMessage(error: unknown): string {
  if (
    typeof error === "object" &&
    error !== null &&
    "message" in error &&
    typeof (error as { message?: unknown }).message === "string"
  ) {
    return (error as { message: string }).message;
  }
  return thrownErrorMessage(error) ?? msg("Stable update action failed.");
}

function isCoordinatorUnavailableError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const candidate = error as { _tag?: unknown; reason?: unknown };
  return (
    candidate._tag === "StableUpdateCoordinatorError" &&
    candidate.reason === "coordinator-unavailable"
  );
}

function applyAttemptToStatus(
  status: StableUpdateStatusSnapshot | null,
  attempt: StableUpdateAttempt,
): StableUpdateStatusSnapshot | null {
  if (status === null) return null;
  if (isAttemptFullyTerminal(attempt)) {
    const { activeAttempt: _removed, ...rest } = status;
    return {
      ...rest,
      latestAttempt: attempt,
    };
  }
  return {
    ...status,
    activeAttempt: attempt,
  };
}

function applySupervisorReportToAttempt(
  attempt: StableUpdateAttempt | undefined,
  report: StableUpdateSupervisorReport,
): StableUpdateAttempt | undefined {
  if (attempt === undefined || attempt.updateId !== report.updateId) {
    return attempt;
  }
  return {
    ...attempt,
    supervisor: report,
  };
}

function applySupervisorReportToStatus(
  status: StableUpdateStatusSnapshot | null,
  report: StableUpdateSupervisorReport,
): StableUpdateStatusSnapshot | null {
  if (status === null) return null;
  const nextActive = applySupervisorReportToAttempt(status.activeAttempt, report);
  const nextLatest = applySupervisorReportToAttempt(status.latestAttempt, report);
  return {
    ...status,
    ...(nextActive === undefined ? {} : { activeAttempt: nextActive }),
    ...(nextLatest === undefined ? {} : { latestAttempt: nextLatest }),
  };
}

let mutationEpoch = 0;
const inFlightStatusByEnv = new Map<
  EnvironmentId,
  {
    readonly epoch: number;
    readonly refreshPeer: boolean;
    readonly promise: Promise<"coordinator" | "unsupported" | "error">;
  }
>();
let globalHistorySeq = 0;
const latestHistorySeqByEnv = new Map<EnvironmentId, number>();
const inFlightHistoryByEnv = new Map<EnvironmentId, Promise<void>>();

/**
 * Probes or refreshes `stableUpdates.status` on one environment with strict in-flight deduplication
 * and mutation-epoch staleness guards.
 * Returns `"coordinator"` when the host serves stable updates, `"unsupported"` when no coordinator
 * is active, or `"error"` on transient failures.
 */
export async function refreshStableUpdateStatus(
  environmentId: EnvironmentId,
  options?: { readonly isProbe?: boolean; readonly refreshPeer?: boolean },
): Promise<"coordinator" | "unsupported" | "error"> {
  const wantsPeerRefresh = options?.refreshPeer === true;
  const capturedEpoch = mutationEpoch;
  const existing = inFlightStatusByEnv.get(environmentId);
  if (
    existing !== undefined &&
    existing.epoch === capturedEpoch &&
    (!wantsPeerRefresh || existing.refreshPeer)
  ) {
    return existing.promise;
  }
  const run = (async (): Promise<"coordinator" | "unsupported" | "error"> => {
    const result = await runAtomCommand(
      appAtomRegistry,
      stableUpdatesStatusCommand,
      {
        environmentId,
        input: wantsPeerRefresh ? { refreshPeer: true } : {},
      },
      { reportFailure: false, reportDefect: false },
    );
    if (result._tag === "Failure") {
      const failure = squashAtomCommandFailure(result);
      if (isCoordinatorUnavailableError(failure)) {
        return "unsupported";
      }
      if (options?.isProbe === true) {
        const message = extractFailureMessage(failure);
        if (/coordinator-unavailable|not found|unknown rpc|not implemented/i.test(message)) {
          return "unsupported";
        }
      }
      return "error";
    }

    // Discard stale status replies captured before a confirmed mutation.
    if (mutationEpoch !== capturedEpoch) {
      return "coordinator";
    }

    const snapshot = result.value;
    const nextFingerprint = stableUpdateStatusFingerprint(snapshot);
    let shouldRefreshHistory = false;
    updateStableUpdateState((current) => {
      const coordinatorChanged =
        current.coordinatorEnvironmentId !== null &&
        current.coordinatorEnvironmentId !== environmentId;
      const fingerprintChanged =
        coordinatorChanged || current.statusFingerprint !== nextFingerprint;
      if (fingerprintChanged && current.historyViewMountedCount > 0) {
        shouldRefreshHistory = true;
      }

      let nextPersisted = coordinatorChanged ? null : current.persistedOperation;
      if (coordinatorChanged) {
        writePersistedOperation(null);
      }

      let resolvedUncertainOp = false;
      if (nextPersisted !== null && nextPersisted.coordinatorEnvironmentId === environmentId) {
        const active = snapshot.activeAttempt;
        const latest = snapshot.latestAttempt;
        if (active !== undefined) {
          const matchedActiveByUpdateId =
            nextPersisted.updateId !== undefined && active.updateId === nextPersisted.updateId;
          const matchedActiveByKey =
            active.idempotencyKey !== undefined &&
            active.idempotencyKey === nextPersisted.idempotencyKey;
          if (matchedActiveByUpdateId || matchedActiveByKey) {
            if (nextPersisted.uncertain === true) {
              resolvedUncertainOp = true;
            }
            const { uncertain: _cleared, ...baseOp } = nextPersisted;
            nextPersisted = {
              ...baseOp,
              updateId: active.updateId,
            };
            writePersistedOperation(nextPersisted);
          }
        } else {
          // Only clear a persisted operation when its EXACT updateId or idempotencyKey is confirmed
          // terminal — never by matching revision alone or on an empty/delayed activeAttempt.
          const matchedTerminalByUpdateId =
            nextPersisted.updateId !== undefined && latest?.updateId === nextPersisted.updateId;
          const matchedTerminalByKey =
            latest?.idempotencyKey !== undefined &&
            latest.idempotencyKey === nextPersisted.idempotencyKey;
          if (matchedTerminalByUpdateId || matchedTerminalByKey) {
            if (nextPersisted.uncertain === true) {
              resolvedUncertainOp = true;
            }
            nextPersisted = null;
            writePersistedOperation(null);
          }
        }
      }

      const nextDismissedUpdateId = coordinatorChanged ? null : current.dismissedUpdateId;
      const nextLastError = coordinatorChanged || resolvedUncertainOp ? null : current.lastError;

      return {
        ...current,
        coordinatorEnvironmentId: environmentId,
        status: snapshot,
        statusFingerprint: nextFingerprint,
        ...(coordinatorChanged
          ? {
              history: [],
              historyLoaded: false,
              historyLoading: false,
              historyError: null,
              inFlightRetries: new Set<string>(),
              inFlightStopSupervisors: new Set<string>(),
            }
          : {}),
        persistedOperation: nextPersisted,
        dismissedUpdateId: nextDismissedUpdateId,
        lastError: nextLastError,
      };
    });
    if (shouldRefreshHistory) {
      void refreshStableUpdateHistory();
    }
    return "coordinator";
  })().finally(() => {
    const currentEntry = inFlightStatusByEnv.get(environmentId);
    if (currentEntry?.promise === run) {
      inFlightStatusByEnv.delete(environmentId);
    }
  });

  inFlightStatusByEnv.set(environmentId, {
    epoch: capturedEpoch,
    refreshPeer: wantsPeerRefresh,
    promise: run,
  });
  return run;
}

export async function refreshStableUpdateHistory(): Promise<void> {
  const coordinatorId = readStableUpdateState().coordinatorEnvironmentId;
  if (coordinatorId === null) return;
  globalHistorySeq += 1;
  latestHistorySeqByEnv.set(coordinatorId, globalHistorySeq);
  const existing = inFlightHistoryByEnv.get(coordinatorId);
  if (existing !== undefined) {
    return existing;
  }
  const run = (async () => {
    for (;;) {
      if (readStableUpdateState().coordinatorEnvironmentId !== coordinatorId) {
        return;
      }
      const startedSeq = latestHistorySeqByEnv.get(coordinatorId) ?? globalHistorySeq;
      updateStableUpdateState((current) =>
        current.coordinatorEnvironmentId === coordinatorId
          ? {
              ...current,
              historyLoading: true,
              historyError: null,
            }
          : current,
      );
      const result = await runAtomCommand(
        appAtomRegistry,
        stableUpdatesHistoryCommand,
        {
          environmentId: coordinatorId,
          input: {},
        },
        { reportFailure: false, reportDefect: false },
      );
      if (readStableUpdateState().coordinatorEnvironmentId !== coordinatorId) {
        return;
      }
      const newestSeq = latestHistorySeqByEnv.get(coordinatorId) ?? startedSeq;
      if (result._tag === "Failure") {
        const message = extractFailureMessage(squashAtomCommandFailure(result));
        updateStableUpdateState((current) =>
          current.coordinatorEnvironmentId === coordinatorId
            ? {
                ...current,
                historyLoading: false,
                historyError: message,
              }
            : current,
        );
        if (newestSeq > startedSeq) {
          continue;
        }
        return;
      }
      updateStableUpdateState((current) =>
        current.coordinatorEnvironmentId === coordinatorId
          ? {
              ...current,
              history: result.value,
              historyLoaded: true,
              historyLoading: newestSeq > startedSeq,
              historyError: null,
            }
          : current,
      );
      if (newestSeq > startedSeq) {
        continue;
      }
      return;
    }
  })().finally(() => {
    if (inFlightHistoryByEnv.get(coordinatorId) === run) {
      inFlightHistoryByEnv.delete(coordinatorId);
    }
  });
  inFlightHistoryByEnv.set(coordinatorId, run);
  return run;
}

export function registerStableUpdateHistoryView(): () => void {
  updateStableUpdateState((current) => ({
    ...current,
    historyViewMountedCount: current.historyViewMountedCount + 1,
  }));
  void refreshStableUpdateHistory();
  return () => {
    updateStableUpdateState((current) => ({
      ...current,
      historyViewMountedCount: Math.max(0, current.historyViewMountedCount - 1),
    }));
  };
}

/**
 * Authorizes the exact pinned revision on Vigilia with strict in-flight deduplication,
 * permission verification, and durable idempotency key preservation across uncertain outcomes.
 */
export async function authorizeStableUpdate(revision: string): Promise<boolean> {
  const state = readStableUpdateState();
  const coordinatorId = state.coordinatorEnvironmentId;
  if (coordinatorId === null || state.inFlightAuthorize) {
    return false;
  }
  if (!readEnvironmentScope(coordinatorId, AuthEnvironmentMaintainScope)) {
    return false;
  }
  if (
    state.persistedOperation !== null &&
    state.persistedOperation.coordinatorEnvironmentId === coordinatorId &&
    state.persistedOperation.uncertain === true &&
    state.persistedOperation.revision !== revision
  ) {
    // Never silently replace an unresolved authorization with a different revision.
    return false;
  }
  const reusableKey =
    state.persistedOperation !== null &&
    state.persistedOperation.coordinatorEnvironmentId === coordinatorId &&
    state.persistedOperation.revision === revision
      ? state.persistedOperation.idempotencyKey
      : createIdempotencyKey(revision);

  // Persist as unresolved BEFORE dispatch so reloads mid-flight retain the exact pinned revision
  // and idempotency key without guessing whether Vigilia received the request.
  const persisted: StableUpdatePersistedOperation = {
    coordinatorEnvironmentId: coordinatorId,
    revision,
    idempotencyKey: reusableKey,
    uncertain: true,
    createdAtMs: Date.now(),
  };
  writePersistedOperation(persisted);
  updateStableUpdateState((current) => ({
    ...current,
    inFlightAuthorize: true,
    lastError: null,
    dismissedUpdateId: null,
    persistedOperation: persisted,
  }));

  const result = await runAtomCommand(
    appAtomRegistry,
    stableUpdatesAuthorizeCommand,
    {
      environmentId: coordinatorId,
      input: { revision, idempotencyKey: reusableKey },
    },
    { reportFailure: false, reportDefect: false },
  );

  if (result._tag === "Failure") {
    const failure = squashAtomCommandFailure(result);
    const message = extractFailureMessage(failure);
    const confirmedRefusal = isConfirmedStableUpdateRefusal(failure);
    const nextPersisted = confirmedRefusal ? null : persisted;
    writePersistedOperation(nextPersisted);
    updateStableUpdateState((current) => ({
      ...current,
      inFlightAuthorize: false,
      persistedOperation: nextPersisted,
      lastError: message,
    }));
    return false;
  }

  mutationEpoch += 1;
  const attempt = result.value;
  const terminal = isAttemptFullyTerminal(attempt);
  const { uncertain: _resolved, ...basePersisted } = persisted;
  const confirmedOp: StableUpdatePersistedOperation | null = terminal
    ? null
    : { ...basePersisted, updateId: attempt.updateId };
  writePersistedOperation(confirmedOp);
  updateStableUpdateState((current) => {
    const nextStatus = applyAttemptToStatus(current.status, attempt);
    return {
      ...current,
      inFlightAuthorize: false,
      lastError: null,
      dismissedUpdateId: null,
      persistedOperation: confirmedOp,
      status: nextStatus,
      statusFingerprint: stableUpdateStatusFingerprint(nextStatus),
    };
  });
  void refreshStableUpdateStatus(coordinatorId);
  if (readStableUpdateState().historyViewMountedCount > 0) {
    void refreshStableUpdateHistory();
  }
  return true;
}

export async function cancelStableUpdate(
  updateId: string,
  environmentId?: EnvironmentId,
): Promise<boolean> {
  const state = readStableUpdateState();
  const coordinatorId = state.coordinatorEnvironmentId;
  if (coordinatorId === null || state.inFlightCancel) {
    return false;
  }
  if (!readEnvironmentScope(coordinatorId, AuthEnvironmentMaintainScope)) {
    return false;
  }
  updateStableUpdateState((current) => ({
    ...current,
    inFlightCancel: true,
    lastError: null,
  }));

  const result = await runAtomCommand(
    appAtomRegistry,
    stableUpdatesCancelCommand,
    {
      environmentId: coordinatorId,
      input: {
        updateId,
        ...(environmentId === undefined ? {} : { environmentId }),
      },
    },
    { reportFailure: false, reportDefect: false },
  );

  if (result._tag === "Failure") {
    const message = extractFailureMessage(squashAtomCommandFailure(result));
    updateStableUpdateState((current) => ({
      ...current,
      inFlightCancel: false,
      lastError: message,
    }));
    return false;
  }

  mutationEpoch += 1;
  const attempt = result.value;
  const terminal = isAttemptFullyTerminal(attempt);
  if (terminal) {
    writePersistedOperation(null);
  }
  updateStableUpdateState((current) => {
    const nextStatus = applyAttemptToStatus(current.status, attempt);
    return {
      ...current,
      inFlightCancel: false,
      lastError: null,
      dismissedUpdateId:
        current.dismissedUpdateId === attempt.updateId ? null : current.dismissedUpdateId,
      persistedOperation: terminal ? null : current.persistedOperation,
      status: nextStatus,
      statusFingerprint: stableUpdateStatusFingerprint(nextStatus),
    };
  });
  void refreshStableUpdateStatus(coordinatorId);
  if (readStableUpdateState().historyViewMountedCount > 0) {
    void refreshStableUpdateHistory();
  }
  return true;
}

export async function retryStableUpdateHost(input: {
  readonly updateId: string;
  readonly environmentId: string;
}): Promise<boolean> {
  const state = readStableUpdateState();
  const coordinatorId = state.coordinatorEnvironmentId;
  if (coordinatorId === null) return false;
  if (!readEnvironmentScope(coordinatorId, AuthEnvironmentMaintainScope)) {
    return false;
  }
  const key = stableUpdateHostRetryKey(coordinatorId, input.updateId, input.environmentId);
  if (state.inFlightRetries.has(key)) {
    return false;
  }
  updateStableUpdateState((current) => {
    const next = new Set(current.inFlightRetries);
    next.add(key);
    return { ...current, inFlightRetries: next, lastError: null };
  });

  const result = await runAtomCommand(
    appAtomRegistry,
    stableUpdatesRetryCommand,
    {
      environmentId: coordinatorId,
      input: {
        updateId: input.updateId,
        environmentId: input.environmentId,
      },
    },
    { reportFailure: false, reportDefect: false },
  );

  if (result._tag === "Failure") {
    const message = extractFailureMessage(squashAtomCommandFailure(result));
    updateStableUpdateState((current) => {
      const next = new Set(current.inFlightRetries);
      next.delete(key);
      return { ...current, inFlightRetries: next, lastError: message };
    });
    return false;
  }

  mutationEpoch += 1;
  const attempt = result.value;
  updateStableUpdateState((current) => {
    const next = new Set(current.inFlightRetries);
    next.delete(key);
    const nextStatus = applyAttemptToStatus(current.status, attempt);
    return {
      ...current,
      inFlightRetries: next,
      lastError: null,
      status: nextStatus,
      statusFingerprint: stableUpdateStatusFingerprint(nextStatus),
    };
  });
  void refreshStableUpdateStatus(coordinatorId);
  if (readStableUpdateState().historyViewMountedCount > 0) {
    void refreshStableUpdateHistory();
  }
  return true;
}

/**
 * Retries one pending turn without duplicate in-flight calls: uses `stableUpdates.retry` on
 * Vigilia and `stableUpdates.retryLocalTurn` directly on the target remote host's session.
 */
export async function retryStableUpdateTurn(input: {
  readonly updateId: string;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly originalRunId: RunId;
}): Promise<boolean> {
  const state = readStableUpdateState();
  const coordinatorId = state.coordinatorEnvironmentId;
  if (coordinatorId === null) return false;
  const key = stableUpdateTurnRetryKey(
    coordinatorId,
    input.updateId,
    input.environmentId,
    input.threadId,
    input.originalRunId,
  );
  if (state.inFlightRetries.has(key)) {
    return false;
  }
  const isCoordinatorHost = input.environmentId === coordinatorId;
  if (!readEnvironmentScope(input.environmentId, AuthEnvironmentMaintainScope)) {
    return false;
  }
  if (!isCoordinatorHost) {
    const targetEnv = readEnvironment(input.environmentId);
    if (targetEnv === null || targetEnv.connection.phase !== "connected") {
      return false;
    }
  }

  updateStableUpdateState((current) => {
    const next = new Set(current.inFlightRetries);
    next.add(key);
    return { ...current, inFlightRetries: next, lastError: null };
  });

  const result = isCoordinatorHost
    ? await runAtomCommand(
        appAtomRegistry,
        stableUpdatesRetryCommand,
        {
          environmentId: coordinatorId,
          input: {
            updateId: input.updateId,
            environmentId: input.environmentId,
            threadId: input.threadId,
            originalRunId: input.originalRunId,
          },
        },
        { reportFailure: false, reportDefect: false },
      )
    : await runAtomCommand(
        appAtomRegistry,
        stableUpdatesRetryLocalTurnCommand,
        {
          environmentId: input.environmentId,
          input: {
            updateId: input.updateId,
            environmentId: input.environmentId,
            threadId: input.threadId,
            originalRunId: input.originalRunId,
          },
        },
        { reportFailure: false, reportDefect: false },
      );

  if (result._tag === "Failure") {
    const message = extractFailureMessage(squashAtomCommandFailure(result));
    updateStableUpdateState((current) => {
      const next = new Set(current.inFlightRetries);
      next.delete(key);
      return { ...current, inFlightRetries: next, lastError: message };
    });
    return false;
  }

  mutationEpoch += 1;
  updateStableUpdateState((current) => {
    const next = new Set(current.inFlightRetries);
    next.delete(key);
    return { ...current, inFlightRetries: next, lastError: null };
  });
  void refreshStableUpdateStatus(coordinatorId);
  if (readStableUpdateState().historyViewMountedCount > 0) {
    void refreshStableUpdateHistory();
  }
  return true;
}

/**
 * Stops an active or pending Vigilia supervisor audit through the dedicated coordinator RPC
 * (`stableUpdates.stopSupervisor`) so Vigilia resolves the exact audit and run atomically without
 * inventing a synthetic run ID.
 */
export async function stopStableUpdateSupervisor(input: {
  readonly updateId: string;
}): Promise<boolean> {
  const state = readStableUpdateState();
  const coordinatorId = state.coordinatorEnvironmentId;
  if (coordinatorId === null) {
    return false;
  }
  const key = stableUpdateStopSupervisorKey(coordinatorId, input.updateId);
  if (state.inFlightStopSupervisors.has(key)) {
    return false;
  }
  if (!readEnvironmentScope(coordinatorId, AuthEnvironmentMaintainScope)) {
    return false;
  }
  updateStableUpdateState((current) => {
    const next = new Set(current.inFlightStopSupervisors);
    next.add(key);
    return { ...current, inFlightStopSupervisors: next, lastError: null };
  });

  const result = await runAtomCommand(
    appAtomRegistry,
    stableUpdatesStopSupervisorCommand,
    {
      environmentId: coordinatorId,
      input: {
        updateId: input.updateId,
      },
    },
    { reportFailure: false, reportDefect: false },
  );

  if (result._tag === "Failure") {
    const message = extractFailureMessage(squashAtomCommandFailure(result));
    updateStableUpdateState((current) => {
      const next = new Set(current.inFlightStopSupervisors);
      next.delete(key);
      return { ...current, inFlightStopSupervisors: next, lastError: message };
    });
    return false;
  }

  mutationEpoch += 1;
  const stoppedReport = result.value;
  updateStableUpdateState((current) => {
    const next = new Set(current.inFlightStopSupervisors);
    next.delete(key);
    const nextStatus = applySupervisorReportToStatus(current.status, stoppedReport);
    const nextHistory = current.history.map((attempt) =>
      attempt.updateId === stoppedReport.updateId
        ? { ...attempt, supervisor: stoppedReport }
        : attempt,
    );
    return {
      ...current,
      inFlightStopSupervisors: next,
      lastError: null,
      status: nextStatus,
      statusFingerprint: stableUpdateStatusFingerprint(nextStatus),
      history: nextHistory,
    };
  });
  void refreshStableUpdateStatus(coordinatorId);
  if (readStableUpdateState().historyViewMountedCount > 0) {
    void refreshStableUpdateHistory();
  }
  return true;
}
