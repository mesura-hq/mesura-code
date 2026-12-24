import {
  CommandId,
  MessageId,
  type ProviderSessionId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  isDeliveredProviderTurn,
  type OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import type * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import type * as SqlClient from "effect/sql/SqlClient";

import type * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import type * as EventSink from "../orchestration-v2/EventSink.ts";
import type * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import type * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import {
  continuationFailedBeforePrompt,
  isRestartContinuationSource,
  latestRestartContinuation,
} from "../orchestration-v2/RestartBackgroundNote.ts";
import {
  restartContinuationBlocked,
  restartStopRequested,
} from "../orchestration-v2/RestartContinuation.ts";
import type * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import type { ProviderProcessesShape } from "../process/providerProcesses.ts";
import type * as ServerSettings from "../serverSettings.ts";
import * as Admission from "./admission.ts";
import * as Audit from "./audit.ts";
import * as DeliveryIntent from "./deliveryIntent.ts";
import * as Inventory from "./inventory.ts";
import * as OriginalRunDelivery from "./originalRunDelivery.ts";

const CUT_DRAIN_DEADLINE = Duration.minutes(5);
const UNCERTAIN_OPERATION_ITEM_TYPES = new Set([
  "command_execution",
  "dynamic_tool",
  "file_change",
]);

function attemptMapKey(key: Inventory.StableUpdateAttemptKey): string {
  return `${key.environmentId}\0${key.updateId}`;
}

function isNonterminalItemStatus(status: string): boolean {
  return status === "pending" || status === "running" || status === "waiting";
}

function activeStartedRuns(snapshot: Inventory.InventoryThreadSnapshot) {
  return snapshot.runs.filter(
    (run) =>
      run.status === "running" ||
      run.status === "waiting" ||
      (run.status === "starting" &&
        (run.startedAt !== null || OriginalRunDelivery.hasProviderActivityEvidence(run, snapshot))),
  );
}

function activeUnstartedRuns(snapshot: Inventory.InventoryThreadSnapshot) {
  return snapshot.runs.filter(
    (run) =>
      run.status === "starting" &&
      run.startedAt === null &&
      run.restartContinuationOfRunId === undefined &&
      !OriginalRunDelivery.hasCompletedRunInterrupt(snapshot, run.id) &&
      !OriginalRunDelivery.hasIncompleteWorkspacePreparation(run, snapshot) &&
      !snapshot.attempts.some(
        (attempt) =>
          attempt.runId === run.id && (attempt.startedAt !== null || attempt.status !== "pending"),
      ) &&
      !OriginalRunDelivery.hasProviderActivityEvidence(run, snapshot),
  );
}

function detectInterventionReason(
  snapshot: Inventory.InventoryThreadSnapshot,
  runId: RunId,
): "approval" | "secret" | "uncertain-operation" | null {
  const run = snapshot.runs.find((candidate) => candidate.id === runId);
  const runAttemptIds = new Set<string>(
    snapshot.attempts.filter((attempt) => attempt.runId === runId).map((attempt) => attempt.id),
  );
  if (run?.activeAttemptId != null) runAttemptIds.add(run.activeAttemptId);
  const runProviderTurnIds = new Set<string>(
    snapshot.providerTurns
      .filter((turn) => turn.runAttemptId !== null && runAttemptIds.has(turn.runAttemptId))
      .map((turn) => turn.id),
  );

  const hasApproval =
    snapshot.runtimeRequests.some(
      (request) =>
        request.kind !== "dynamic_tool_call" &&
        request.kind !== "auth_refresh" &&
        request.responseCapability.type !== "message" &&
        (request.status === "pending" ||
          ((request.status === "expired" || request.status === "cancelled") &&
            request.responseCapability.type === "not_resumable" &&
            request.providerTurnId !== null &&
            runProviderTurnIds.has(request.providerTurnId))),
    ) ||
    snapshot.turnItems.some(
      (item) =>
        item.runId === runId &&
        item.type === "approval_request" &&
        isNonterminalItemStatus(item.status),
    );
  if (hasApproval) return "approval";

  const hasSecret = snapshot.turnItems.some(
    (item) =>
      item.type === "secret_request" &&
      item.runId === runId &&
      (item.secretStatus === "pending" ||
        isNonterminalItemStatus(item.status) ||
        (item.secretStatus === "cancelled" &&
          item.completedAt !== null &&
          run?.completedAt != null &&
          DateTime.Equivalence(item.completedAt, run.completedAt))),
  );
  if (hasSecret) return "secret";

  const hasUncertainOperation = snapshot.turnItems.some(
    (item) =>
      item.runId === runId &&
      UNCERTAIN_OPERATION_ITEM_TYPES.has(item.type) &&
      (isNonterminalItemStatus(item.status) ||
        (item.status === "cancelled" &&
          item.completedAt !== null &&
          run?.completedAt != null &&
          DateTime.Equivalence(item.completedAt, run.completedAt))),
  );
  if (hasUncertainOperation) return "uncertain-operation";

  return null;
}

function isProcessProvenExited(
  expected: Inventory.ProcessIdentity,
  observed: Inventory.ProcessIdentity | "exited" | "unknown",
): boolean {
  if (observed === "exited") return true;
  if (observed === "unknown") return false;
  return observed.startTime !== expected.startTime;
}

export interface StableUpdateRecoveryDeps<ReconcileSummary, ReconcileError> {
  readonly sql: SqlClient.SqlClient;
  readonly settings: ServerSettings.ServerSettingsService["Service"];
  readonly projections: ProjectionStore.ProjectionStoreV2["Service"];
  readonly eventSink: EventSink.EventSinkV2["Service"];
  readonly ids: IdAllocator.IdAllocatorV2["Service"];
  readonly outbox: EffectOutbox.EffectOutboxV2["Service"];
  readonly sessionManager: Option.Option<
    ProviderSessionManager.ProviderSessionManagerV2["Service"]
  >;
  readonly threadCommandExecutor: Option.Option<
    ThreadCommandExecutor.ThreadCommandExecutor["Service"]
  >;
  readonly wakeDeferredQueuedRun?:
    | ((
        threadId: ThreadId,
        options?: {
          readonly failedRunId?: RunId;
          readonly endedRunId?: RunId;
          readonly recoveringAttempt?: Admission.StableUpdateAttemptRef;
        },
      ) => Effect.Effect<boolean>)
    | undefined;
  readonly providerProcesses: ProviderProcessesShape;
  readonly scope: Option.Option<Scope.Scope>;
  readonly emptyReconcileSummary: ReconcileSummary;
  readonly reconcileStartup: (
    excludeContinuationThreadIds: ReadonlySet<ThreadId>,
  ) => Effect.Effect<ReconcileSummary, ReconcileError>;
}

export interface StableUpdateController<ReconcileSummary, ReconcileError> {
  readonly lifecycle: Inventory.StableUpdateLifecycle;
  readonly reconcileActiveCutOnShutdown: Effect.Effect<void, Inventory.StableUpdateError>;
  readonly recoverActiveCutOnStartup: Effect.Effect<
    ReconcileSummary,
    Inventory.StableUpdateError | ReconcileError
  >;
}

export const makeStableUpdateController = Effect.fn("StableUpdates.makeController")(function* <
  ReconcileSummary,
  ReconcileError,
>(deps: StableUpdateRecoveryDeps<ReconcileSummary, ReconcileError>) {
  const {
    sql,
    settings,
    projections,
    eventSink,
    ids,
    outbox,
    sessionManager,
    threadCommandExecutor,
    wakeDeferredQueuedRun,
    providerProcesses,
    scope,
    emptyReconcileSummary,
    reconcileStartup,
  } = deps;

  const sameAttemptKey = (
    left: Inventory.StableUpdateAttemptKey | undefined,
    right: Inventory.StableUpdateAttemptKey | undefined,
  ): boolean =>
    left !== undefined &&
    right !== undefined &&
    left.environmentId === right.environmentId &&
    left.updateId === right.updateId;

  const wakeDeferredQueues = Effect.fn("StableUpdates.wakeDeferredQueues")(function* (
    recoveringAttempt?: Inventory.StableUpdateAttemptKey,
  ) {
    if (wakeDeferredQueuedRun === undefined) return;
    // Read without deleting first, and acknowledge each row only after normal queue selection runs
    // so an interruption or still-blocked thread never drops remaining wakes.
    const wakes = yield* Admission.listDeferredQueueWakes(sql).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("Failed to read deferred stable-update queue wakes", { cause }).pipe(
              Effect.as([] as ReadonlyArray<Admission.DeferredQueueWakeEntry>),
            ),
      ),
    );
    for (const wake of wakes) {
      // Attribute a wake promotion to `mesura_stable_update_turns` only when its originating
      // attempt matches the proven recovering attempt — never an older recovering row.
      const matchedAttempt = sameAttemptKey(wake.attempt, recoveringAttempt)
        ? recoveringAttempt
        : undefined;
      const handled = yield* wakeDeferredQueuedRun(wake.threadId, {
        ...(wake.failedRunId === undefined ? {} : { failedRunId: wake.failedRunId }),
        ...(wake.endedRunId === undefined ? {} : { endedRunId: wake.endedRunId }),
        ...(matchedAttempt === undefined ? {} : { recoveringAttempt: matchedAttempt }),
      });
      if (!handled) continue;
      yield* Admission.acknowledgeDeferredQueueWake(sql, wake).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("Failed to acknowledge deferred stable-update queue wake", {
                threadId: wake.threadId,
                cause,
              }),
        ),
      );
    }
  });

  const recoveryLock = yield* Semaphore.make(1);
  const deferralLock = yield* Semaphore.make(1);
  const originalDeliveryDeps: OriginalRunDelivery.OriginalRunDeliveryDeps = {
    sql,
    projections,
    eventSink,
    ids,
    threadCommandExecutor,
  };

  const deadlineFibers = yield* Ref.make(
    new Map<string, { readonly deadlineAtIso: string; readonly fiber: Fiber.Fiber<void, never> }>(),
  );

  const cancelDeadlineTimer = Effect.fn("StableUpdates.cancelDeadlineTimer")(function* (
    key: Inventory.StableUpdateAttemptKey,
  ) {
    const mapKey = attemptMapKey(key);
    const existing = yield* Ref.modify(deadlineFibers, (current) => {
      const entry = current.get(mapKey);
      if (entry === undefined) return [undefined, current] as const;
      const next = new Map(current);
      next.delete(mapKey);
      return [entry.fiber, next] as const;
    });
    if (existing !== undefined) {
      yield* Fiber.interrupt(existing).pipe(Effect.ignore);
    }
  });

  const loadThreadSnapshot = Effect.fn("StableUpdates.loadThreadSnapshot")(function* (
    threadId: ThreadId,
  ) {
    return yield* projections
      .getThreadRecords(threadId, [
        "runs",
        "attempts",
        "nodes",
        "providerThreads",
        "providerSessions",
        "providerTurns",
        "runtimeRequests",
        "turnItems",
      ])
      .pipe(
        Effect.map((records): Inventory.InventoryThreadSnapshot | undefined => records),
        Effect.catchTags({
          ProjectionStoreThreadNotFoundError: () => Effect.undefined,
        }),
        Effect.mapError(
          (cause) =>
            new Inventory.StableUpdatePersistenceError({ operation: "read-thread", cause }),
        ),
      );
  });

  const inspectLiveBlockersAndActiveTurns = Effect.fn(
    "StableUpdates.inspectLiveBlockersAndActiveTurns",
  )(function* (now: DateTime.Utc, extraThreadIds: ReadonlyArray<ThreadId> = []) {
    const serverSettings = yield* settings.getSettings.pipe(Effect.orElseSucceed(() => null));
    const runtimeThreadIds = yield* projections.getRecoveryThreadIds("runtime").pipe(
      Effect.mapError(
        (cause) =>
          new Inventory.StableUpdatePersistenceError({
            operation: "list-runtime-threads",
            cause,
          }),
      ),
    );
    const runningExecutionThreads = yield* Inventory.listRunningExecutionStartThreads(sql);
    const runningGateBlockers = yield* Admission.listRunningScheduledGateBlockers(sql).pipe(
      Effect.mapError(
        (cause) =>
          new Inventory.StableUpdatePersistenceError({
            operation: "list-running-scheduled-gates",
            cause,
          }),
      ),
    );
    const supervisorAuditThreads = yield* Audit.listSupervisorAuditThreadIds(sql);
    const threadIds = [
      ...new Set([...runtimeThreadIds, ...runningExecutionThreads, ...extraThreadIds]),
    ].filter((threadId) => !Audit.isSupervisorExcludedThread(threadId, supervisorAuditThreads));
    const blockers: Array<Inventory.StableUpdateBlocker> = [
      ...runningExecutionThreads
        .filter((threadId) => !Audit.isSupervisorExcludedThread(threadId, supervisorAuditThreads))
        .map((threadId) => ({
          kind: "uncertain-operation" as const,
          threadId,
        })),
      ...runningGateBlockers.filter(
        (blocker) => !Audit.isSupervisorExcludedThread(blocker.threadId, supervisorAuditThreads),
      ),
    ];
    const activeTurns: Array<{
      readonly threadId: ThreadId;
      readonly originalRunId: RunId;
      readonly providerSessionId: ProviderSessionId | null;
      readonly originallyUnstarted: boolean;
      readonly autoDeliverOriginal: boolean;
    }> = [];
    const snapshots = new Map<ThreadId, Inventory.InventoryThreadSnapshot>();

    for (const threadId of threadIds) {
      const snapshot = yield* loadThreadSnapshot(threadId);
      if (snapshot === undefined) continue;
      snapshots.set(threadId, snapshot);
      const excluded = OriginalRunDelivery.isThreadExcludedAt(snapshot.thread, now);

      const active = activeStartedRuns(snapshot);
      const startedRunIds = new Set(active.map((run) => run.id));
      const preparing = snapshot.runs.filter((run) => run.status === "preparing");
      const unstarted = activeUnstartedRuns(snapshot).filter((run) => !startedRunIds.has(run.id));

      if (snapshot.thread.deletedAt === null) {
        for (const run of active) {
          activeTurns.push({
            threadId,
            originalRunId: run.id,
            providerSessionId: Inventory.resolveProviderSessionIdForRun(run, snapshot),
            originallyUnstarted: false,
            autoDeliverOriginal: false,
          });
        }
        for (const run of unstarted) {
          activeTurns.push({
            threadId,
            originalRunId: run.id,
            providerSessionId: Inventory.resolveLiveProviderSessionIdForRun(run, snapshot),
            originallyUnstarted: true,
            autoDeliverOriginal: !excluded,
          });
        }
      }

      // Live cut blockers must be detected even if the thread is snoozed, archived, or settled.
      const hasPendingApproval =
        snapshot.runtimeRequests.some(
          (request) =>
            request.status === "pending" &&
            request.kind !== "dynamic_tool_call" &&
            request.kind !== "auth_refresh" &&
            request.responseCapability.type === "live",
        ) ||
        snapshot.turnItems.some(
          (item) => item.type === "approval_request" && isNonterminalItemStatus(item.status),
        );
      if (hasPendingApproval) {
        blockers.push({ kind: "approval", threadId });
      }

      const hasPendingSecret = snapshot.turnItems.some(
        (item) =>
          item.type === "secret_request" &&
          (item.secretStatus === "pending" || isNonterminalItemStatus(item.status)),
      );
      if (hasPendingSecret) {
        blockers.push({ kind: "secret", threadId });
      }

      const activeRunIds = new Set([
        ...active.map((run) => run.id),
        ...unstarted.map((run) => run.id),
        ...preparing.map((run) => run.id),
      ]);
      const hasUncertainOperation =
        preparing.length > 0 ||
        snapshot.turnItems.some(
          (item) =>
            UNCERTAIN_OPERATION_ITEM_TYPES.has(item.type) &&
            isNonterminalItemStatus(item.status) &&
            (item.runId === null || activeRunIds.has(item.runId)),
        );
      if (hasUncertainOperation) {
        blockers.push({ kind: "uncertain-operation", threadId });
      }

      if (excluded) continue;

      const continueEnabled =
        serverSettings !== null &&
        resolveProjectSettings(serverSettings, snapshot.thread.projectId).settings
          .continueThreadsAfterServerUpdate;
      for (const run of active) {
        if (OriginalRunDelivery.hasCompletedRunInterrupt(snapshot, run.id)) continue;
        const providerThread = snapshot.providerThreads.find(
          (candidate) => candidate.id === run.providerThreadId,
        );
        const session =
          providerThread?.providerSessionId == null
            ? undefined
            : snapshot.providerSessions.find(
                (candidate) => candidate.id === providerThread.providerSessionId,
              );
        let liveCanResume = true;
        if (Option.isSome(sessionManager) && session !== undefined) {
          const live = yield* sessionManager.value
            .get(session.id)
            .pipe(Effect.orElseSucceed(() => Option.none()));
          if (Option.isSome(live)) {
            liveCanResume =
              live.value.canResumeAfterRestart ??
              live.value.providerSession.capabilities.turns.supportsNativeResume === true;
          }
        }
        const nativeResumable =
          providerThread !== undefined &&
          providerThread.appThreadId === snapshot.thread.id &&
          providerThread.ownerNodeId === null &&
          providerThread.providerInstanceId === run.providerInstanceId &&
          providerThread.nativeThreadRef?.nativeId != null &&
          providerThread.nativeThreadRef.strength === "strong" &&
          providerThread.nativeThreadRef.driver === providerThread.driver &&
          providerThread.status !== "closed" &&
          providerThread.status !== "archived";
        const sessionResumable =
          session !== undefined &&
          session.providerInstanceId === run.providerInstanceId &&
          session.status !== "stopped" &&
          session.status !== "error" &&
          liveCanResume;
        if (!continueEnabled || !nativeResumable || !sessionResumable) {
          blockers.push({ kind: "unrecoverable-session", threadId });
          break;
        }
      }
    }

    return {
      blockers: Inventory.canonicalizeBlockers(blockers),
      activeTurns,
      snapshots,
    };
  });

  const finalizeExpiredDrainingAttempt = Effect.fn("StableUpdates.finalizeExpiredDrainingAttempt")(
    function* (
      key: Inventory.StableUpdateAttemptKey,
      deadlineAtIso: string,
      fallbackBlockers: ReadonlyArray<Inventory.StableUpdateBlocker> = [],
      fromTimer = false,
    ) {
      return yield* deferralLock.withPermit(
        Effect.gen(function* () {
          const now = yield* DateTime.now;
          const nowIso = DateTime.formatIso(now);
          const { blockers: liveBlockers } = yield* inspectLiveBlockersAndActiveTurns(now);
          const blockers = liveBlockers.length > 0 ? liveBlockers : fallbackBlockers;
          const deferred = yield* Inventory.deferDrainingAttemptIfMatchesDeadline(
            sql,
            key,
            deadlineAtIso,
            blockers,
            nowIso,
          );
          if (deferred) {
            if (!fromTimer) {
              yield* cancelDeadlineTimer(key);
            }
            yield* outbox.notifyAvailable();
            yield* wakeDeferredQueues();
          }
          return { deferred, blockers } as const;
        }),
      );
    },
  );

  const deferIfStillDraining = Effect.fn("StableUpdates.deferIfStillDraining")(function* (
    key: Inventory.StableUpdateAttemptKey,
    deadlineAtIso: string,
  ) {
    yield* finalizeExpiredDrainingAttempt(key, deadlineAtIso, [], true);
  });

  const scheduleDeadlineTimer = Effect.fn("StableUpdates.scheduleDeadlineTimer")(function* (
    key: Inventory.StableUpdateAttemptKey,
    deadlineAtIso: string,
    delay: Duration.Duration = CUT_DRAIN_DEADLINE,
  ) {
    const mapKey = attemptMapKey(key);
    const active = (yield* Ref.get(deadlineFibers)).get(mapKey);
    if (active !== undefined && active.deadlineAtIso === deadlineAtIso) return;
    yield* cancelDeadlineTimer(key);
    const program = Effect.sleep(delay).pipe(
      Effect.andThen(deferIfStillDraining(key, deadlineAtIso)),
      Effect.ignoreCause,
      Effect.ensuring(
        Ref.update(deadlineFibers, (current) => {
          if (current.get(mapKey)?.deadlineAtIso !== deadlineAtIso) return current;
          const next = new Map(current);
          next.delete(mapKey);
          return next;
        }),
      ),
    );
    const fiber = Option.isSome(scope)
      ? yield* Effect.forkIn(program, scope.value)
      : yield* Effect.forkDetach(program);
    yield* Ref.update(deadlineFibers, (current) =>
      new Map(current).set(mapKey, { deadlineAtIso, fiber }),
    );
  });

  const reconcileStoredTurns = Effect.fn("StableUpdates.reconcileStoredTurns")(function* (
    key: Inventory.StableUpdateAttemptKey,
    now: DateTime.Utc,
    attemptStatus: Inventory.StableUpdateAttemptStatus,
    preloaded?: ReadonlyMap<ThreadId, Inventory.InventoryThreadSnapshot>,
  ) {
    const stored = yield* Inventory.listStoredTurns(sql, key);
    const reconciled: Array<Inventory.StoredTurn> = [];
    for (const entry of stored) {
      const snapshot =
        preloaded?.get(entry.threadId) ?? (yield* loadThreadSnapshot(entry.threadId));
      const derived = Inventory.deriveTurnOutcome(entry, snapshot, now, attemptStatus);
      const originalRun = snapshot?.runs.find((run) => run.id === entry.originalRunId);
      const providerSessionId =
        entry.providerSessionId ??
        (originalRun !== undefined && snapshot !== undefined && !entry.originallyUnstarted
          ? Inventory.resolveProviderSessionIdForRun(originalRun, snapshot)
          : null);
      reconciled.push({
        ...entry,
        providerSessionId,
        continuationRunId: derived.continuationRunId ?? null,
        outcome: derived.outcome,
      });
    }
    return reconciled;
  });

  const begin: Inventory.StableUpdateLifecycle["begin"] = Effect.fn("StableUpdates.begin")(
    function* (input) {
      const key: Inventory.StableUpdateAttemptKey = {
        environmentId: input.environmentId,
        updateId: input.updateId,
      };
      const now = yield* DateTime.now;
      const expiredBeforeBegin = yield* Inventory.listExpiredDrainingAttempts(
        sql,
        DateTime.formatIso(now),
      );
      for (const expired of expiredBeforeBegin) {
        if (expired.environmentId === key.environmentId && expired.updateId === key.updateId) {
          continue;
        }
        yield* finalizeExpiredDrainingAttempt(
          { environmentId: expired.environmentId, updateId: expired.updateId },
          expired.deadlineAt,
          expired.blockers,
        );
      }
      const priorTurns = yield* Inventory.listStoredTurns(sql, key);
      const priorByKey = new Map<string, Inventory.StoredTurn>(
        priorTurns.map((turn) => [`${turn.threadId}\0${turn.originalRunId}`, turn]),
      );
      const { blockers, activeTurns, snapshots } = yield* inspectLiveBlockersAndActiveTurns(
        now,
        priorTurns.map((turn) => turn.threadId),
      );

      for (const active of activeTurns) {
        const turnKey = `${active.threadId}\0${active.originalRunId}`;
        const prior = priorByKey.get(turnKey);
        if (prior === undefined) {
          priorByKey.set(turnKey, {
            threadId: active.threadId,
            originalRunId: active.originalRunId,
            providerSessionId: active.providerSessionId,
            continuationRunId: null,
            outcome: "pending",
            blockedReason: null,
            interventionReason: null,
            originallyUnstarted: active.originallyUnstarted,
            autoDeliverOriginal: active.autoDeliverOriginal,
          });
        } else {
          priorByKey.set(turnKey, {
            ...prior,
            providerSessionId: active.providerSessionId ?? prior.providerSessionId,
            originallyUnstarted: active.originallyUnstarted,
            autoDeliverOriginal: active.autoDeliverOriginal,
          });
        }
      }

      const mergedTurns: Array<Inventory.StoredTurn> = [];
      for (const entry of priorByKey.values()) {
        const snapshot = snapshots.get(entry.threadId);
        const derived = Inventory.deriveTurnOutcome(entry, snapshot, now, "draining");
        mergedTurns.push({
          ...entry,
          continuationRunId: derived.continuationRunId ?? null,
          outcome: derived.outcome,
        });
      }

      const outcome = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const commitNow = yield* DateTime.now;
            const commitNowIso = DateTime.formatIso(commitNow);
            yield* Inventory.deferExpiredDrainingAttemptsInTx(sql, commitNowIso);

            const otherActive = yield* Inventory.findOtherActiveAttemptInTx(sql, key);
            if (otherActive !== undefined) {
              return {
                _tag: "error" as const,
                error: new Inventory.StableUpdateInvalidStateError({
                  environmentId: key.environmentId,
                  updateId: key.updateId,
                  status: otherActive.status,
                  operation: "begin",
                  reason: "another-attempt-active",
                }),
              };
            }

            const existing = yield* Inventory.readAttemptInTx(sql, key);
            if (existing !== undefined) {
              if (existing.packageId !== input.packageId) {
                return {
                  _tag: "error" as const,
                  error: new Inventory.StableUpdateInvalidStateError({
                    environmentId: key.environmentId,
                    updateId: key.updateId,
                    status: existing.status,
                    operation: "begin",
                    reason: "package-mismatch",
                  }),
                };
              }
              if (existing.status === "cut" || existing.status === "recovering") {
                return {
                  _tag: "error" as const,
                  error: new Inventory.StableUpdateInvalidStateError({
                    environmentId: key.environmentId,
                    updateId: key.updateId,
                    status: existing.status,
                    operation: "begin",
                  }),
                };
              }
              if (existing.status === "draining") {
                // Duplicate begin while actively draining keeps the original start and deadline.
                yield* Inventory.updateDrainingBlockersInTx(
                  sql,
                  key,
                  existing.deadlineAt,
                  blockers,
                  commitNowIso,
                );
                yield* Inventory.upsertStoredTurns(sql, key, mergedTurns, commitNowIso);
                return {
                  _tag: "ok" as const,
                  startedNewWindow: false,
                  deadlineAtIso: existing.deadlineAt,
                  commitNow,
                };
              }
            }

            const deadlineAtIso = DateTime.formatIso(
              DateTime.addDuration(commitNow, CUT_DRAIN_DEADLINE),
            );
            yield* Inventory.upsertAttempt(sql, {
              environmentId: key.environmentId,
              updateId: key.updateId,
              packageId: existing?.packageId ?? input.packageId,
              status: "draining",
              startedAt: commitNowIso,
              deadlineAt: deadlineAtIso,
              updatedAt: commitNowIso,
              blockers,
              processes: [],
              sessionRoster: [],
            });
            yield* Inventory.upsertStoredTurns(sql, key, mergedTurns, commitNowIso);
            return {
              _tag: "ok" as const,
              startedNewWindow: true,
              deadlineAtIso,
              commitNow,
            };
          }),
        )
        .pipe(
          Effect.mapError((cause) =>
            Inventory.isStableUpdateError(cause)
              ? cause
              : new Inventory.StableUpdatePersistenceError({ operation: "begin", cause }),
          ),
        );

      if (outcome._tag === "error") {
        return yield* outcome.error;
      }

      if (outcome.startedNewWindow) {
        yield* scheduleDeadlineTimer(key, outcome.deadlineAtIso, CUT_DRAIN_DEADLINE);
      } else {
        const parsedDeadline = DateTime.make(outcome.deadlineAtIso);
        const remainingMs = Option.isSome(parsedDeadline)
          ? Math.max(
              0,
              DateTime.toEpochMillis(parsedDeadline.value) -
                DateTime.toEpochMillis(outcome.commitNow),
            )
          : 0;
        yield* scheduleDeadlineTimer(key, outcome.deadlineAtIso, Duration.millis(remainingMs));
      }
    },
  );

  const read: Inventory.StableUpdateLifecycle["read"] = Effect.fn("StableUpdates.read")(
    function* (key) {
      let attempt = yield* Inventory.readAttempt(sql, key);
      if (attempt === undefined) {
        return yield* new Inventory.StableUpdateNotFoundError({
          environmentId: key.environmentId,
          updateId: key.updateId,
        });
      }
      const now = yield* DateTime.now;

      let blockers = attempt.blockers;
      if (attempt.status === "deferred") {
        // Wait for any in-flight deadline deferral (including its deferred queue wakes) to settle.
        yield* deferralLock.withPermit(Effect.void);
        attempt = (yield* Inventory.readAttempt(sql, key)) ?? attempt;
        blockers = attempt.blockers;
      } else if (attempt.status === "draining") {
        if (Inventory.isDeadlineExpired(attempt.deadlineAt, now)) {
          const { blockers: deferredBlockers } = yield* finalizeExpiredDrainingAttempt(
            key,
            attempt.deadlineAt,
            attempt.blockers,
          );
          attempt = (yield* Inventory.readAttempt(sql, key)) ?? {
            ...attempt,
            status: "deferred",
            blockers: deferredBlockers,
          };
          blockers = attempt.blockers;
        } else {
          const live = yield* inspectLiveBlockersAndActiveTurns(now);
          blockers = live.blockers;
        }
      }

      const reconciled = yield* reconcileStoredTurns(key, now, attempt.status);
      return {
        environmentId: attempt.environmentId,
        updateId: attempt.updateId,
        packageId: attempt.packageId,
        status: attempt.status,
        blockers,
        turns: reconciled.map((entry) => ({
          threadId: entry.threadId,
          originalRunId: entry.originalRunId,
          ...(entry.continuationRunId === null
            ? {}
            : { continuationRunId: entry.continuationRunId }),
          outcome: entry.outcome,
        })),
      } satisfies Inventory.StableUpdateInventory;
    },
  );

  const cancel: Inventory.StableUpdateLifecycle["cancel"] = Effect.fn("StableUpdates.cancel")(
    function* (key) {
      const attempt = yield* Inventory.readAttempt(sql, key);
      if (attempt === undefined) {
        return yield* new Inventory.StableUpdateNotFoundError({
          environmentId: key.environmentId,
          updateId: key.updateId,
        });
      }
      if (attempt.status === "cut" || attempt.status === "recovering") {
        return yield* new Inventory.StableUpdateInvalidStateError({
          environmentId: key.environmentId,
          updateId: key.updateId,
          status: attempt.status,
          operation: "cancel",
        });
      }
      const now = yield* DateTime.now;
      const liveBlockers =
        attempt.status === "draining"
          ? (yield* inspectLiveBlockersAndActiveTurns(now)).blockers
          : attempt.blockers;

      const cancelResult = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const commitNow = yield* DateTime.now;
            const commitNowIso = DateTime.formatIso(commitNow);
            const current = yield* Inventory.readAttemptInTx(sql, key);
            if (current === undefined) {
              return {
                _tag: "error" as const,
                error: new Inventory.StableUpdateNotFoundError({
                  environmentId: key.environmentId,
                  updateId: key.updateId,
                }),
              };
            }
            if (current.status === "cut" || current.status === "recovering") {
              return {
                _tag: "error" as const,
                error: new Inventory.StableUpdateInvalidStateError({
                  environmentId: key.environmentId,
                  updateId: key.updateId,
                  status: current.status,
                  operation: "cancel",
                }),
              };
            }
            const blockers = current.status === "draining" ? liveBlockers : current.blockers;
            yield* Inventory.cancelAttemptInTx(sql, key, blockers, commitNowIso);
            return { _tag: "ok" as const };
          }),
        )
        .pipe(
          Effect.mapError((cause) =>
            Inventory.isStableUpdateError(cause)
              ? cause
              : new Inventory.StableUpdatePersistenceError({ operation: "cancel", cause }),
          ),
        );

      if (cancelResult._tag === "error") {
        return yield* cancelResult.error;
      }
      yield* cancelDeadlineTimer(key);
      yield* outbox.notifyAvailable();
      yield* wakeDeferredQueues();
    },
  );

  // Attribute each process only to the sessions registered on that process; never map all-to-all.
  const captureDefaultProcesses = (): ReadonlyArray<Inventory.PreviousProviderProcess> => {
    const snapshot = providerProcesses.snapshot?.();
    if (snapshot === undefined) return [];
    return snapshot.processes.flatMap((entry) => {
      const sessionIds = [...new Set(entry.sessionIds)];
      return sessionIds.length === 0
        ? []
        : [
            {
              owner: snapshot.owner,
              process: entry.process,
              sessionIds,
            },
          ];
    });
  };

  const sealCut: Inventory.StableUpdateLifecycle["sealCut"] = Effect.fn("StableUpdates.sealCut")(
    function* (key, processes) {
      const attempt = yield* Inventory.readAttempt(sql, key);
      if (attempt === undefined) {
        return yield* new Inventory.StableUpdateNotFoundError({
          environmentId: key.environmentId,
          updateId: key.updateId,
        });
      }
      if (attempt.status !== "draining") {
        return yield* new Inventory.StableUpdateInvalidStateError({
          environmentId: key.environmentId,
          updateId: key.updateId,
          status: attempt.status,
          operation: "sealCut",
        });
      }
      const now = yield* DateTime.now;
      if (Inventory.isDeadlineExpired(attempt.deadlineAt, now)) {
        yield* finalizeExpiredDrainingAttempt(key, attempt.deadlineAt, attempt.blockers);
        return yield* new Inventory.StableUpdateInvalidStateError({
          environmentId: key.environmentId,
          updateId: key.updateId,
          status: "deferred",
          operation: "sealCut",
        });
      }

      const storedTurns = yield* Inventory.listStoredTurns(sql, key);
      const { blockers, activeTurns, snapshots } = yield* inspectLiveBlockersAndActiveTurns(
        now,
        storedTurns.map((turn) => turn.threadId),
      );
      if (blockers.length > 0) {
        const blockedOutcome = yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const commitNow = yield* DateTime.now;
              const commitNowIso = DateTime.formatIso(commitNow);
              const current = yield* Inventory.readAttemptInTx(sql, key);
              if (current === undefined) {
                return {
                  _tag: "error" as const,
                  error: new Inventory.StableUpdateNotFoundError({
                    environmentId: key.environmentId,
                    updateId: key.updateId,
                  }),
                };
              }
              if (current.status !== "draining" || current.deadlineAt !== attempt.deadlineAt) {
                return {
                  _tag: "error" as const,
                  error: new Inventory.StableUpdateInvalidStateError({
                    environmentId: key.environmentId,
                    updateId: key.updateId,
                    status: current.status,
                    operation: "sealCut",
                  }),
                };
              }
              if (Inventory.isDeadlineExpired(current.deadlineAt, commitNow)) {
                yield* Inventory.deferDrainingAttemptIfMatchesDeadline(
                  sql,
                  key,
                  current.deadlineAt,
                  blockers,
                  commitNowIso,
                );
                return { _tag: "deferred" as const };
              }
              yield* Inventory.updateDrainingBlockersInTx(
                sql,
                key,
                current.deadlineAt,
                blockers,
                commitNowIso,
              );
              return { _tag: "blocked" as const };
            }),
          )
          .pipe(
            Effect.mapError((cause) =>
              Inventory.isStableUpdateError(cause)
                ? cause
                : new Inventory.StableUpdatePersistenceError({ operation: "sealCut", cause }),
            ),
          );
        if (blockedOutcome._tag === "error") {
          return yield* blockedOutcome.error;
        }
        if (blockedOutcome._tag === "deferred") {
          yield* cancelDeadlineTimer(key);
          yield* outbox.notifyAvailable();
          yield* wakeDeferredQueues();
          return yield* new Inventory.StableUpdateInvalidStateError({
            environmentId: key.environmentId,
            updateId: key.updateId,
            status: "deferred",
            operation: "sealCut",
          });
        }
        return yield* new Inventory.StableUpdateBlockedError({
          environmentId: key.environmentId,
          updateId: key.updateId,
          blockerCount: blockers.length,
        });
      }

      const turnsByKey = new Map<string, Inventory.StoredTurn>(
        storedTurns.map((turn) => [`${turn.threadId}\0${turn.originalRunId}`, turn]),
      );
      for (const active of activeTurns) {
        const turnKey = `${active.threadId}\0${active.originalRunId}`;
        const prior = turnsByKey.get(turnKey);
        if (prior === undefined) {
          turnsByKey.set(turnKey, {
            threadId: active.threadId,
            originalRunId: active.originalRunId,
            providerSessionId: active.providerSessionId,
            continuationRunId: null,
            outcome: "pending",
            blockedReason: null,
            interventionReason: null,
            originallyUnstarted: active.originallyUnstarted,
            autoDeliverOriginal: active.autoDeliverOriginal,
          });
        } else {
          turnsByKey.set(turnKey, {
            ...prior,
            providerSessionId: active.providerSessionId ?? prior.providerSessionId,
            originallyUnstarted: active.originallyUnstarted,
            autoDeliverOriginal: active.autoDeliverOriginal,
          });
        }
      }

      const reconciledTurns: Array<Inventory.StoredTurn> = [];
      for (const entry of turnsByKey.values()) {
        const snapshot =
          snapshots.get(entry.threadId) ?? (yield* loadThreadSnapshot(entry.threadId));
        const derived = Inventory.deriveTurnOutcome(entry, snapshot, now, "cut");
        const originalRun = snapshot?.runs.find((run) => run.id === entry.originalRunId);
        const providerSessionId =
          entry.providerSessionId ??
          (originalRun !== undefined && snapshot !== undefined && !entry.originallyUnstarted
            ? Inventory.resolveProviderSessionIdForRun(originalRun, snapshot)
            : null);
        const excluded =
          snapshot === undefined || OriginalRunDelivery.isThreadExcludedAt(snapshot.thread, now);
        reconciledTurns.push({
          ...entry,
          providerSessionId,
          continuationRunId: derived.continuationRunId ?? null,
          outcome: derived.outcome,
          autoDeliverOriginal:
            entry.autoDeliverOriginal && !excluded && derived.outcome === "pending",
        });
      }

      const recordedProcesses = processes ?? captureDefaultProcesses();
      const extraSessionIds: Array<ProviderSessionId> = [
        ...recordedProcesses.flatMap((record) => record.sessionIds),
        ...reconciledTurns.flatMap((turn) =>
          turn.providerSessionId === null ? [] : [turn.providerSessionId],
        ),
      ];
      const sessionRoster = yield* Inventory.captureSessionRoster(sql, extraSessionIds);

      const sealOutcome = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const commitNow = yield* DateTime.now;
            const commitNowIso = DateTime.formatIso(commitNow);
            const current = yield* Inventory.readAttemptInTx(sql, key);
            if (current === undefined) {
              return {
                _tag: "error" as const,
                error: new Inventory.StableUpdateNotFoundError({
                  environmentId: key.environmentId,
                  updateId: key.updateId,
                }),
              };
            }
            if (current.status !== "draining" || current.deadlineAt !== attempt.deadlineAt) {
              return {
                _tag: "error" as const,
                error: new Inventory.StableUpdateInvalidStateError({
                  environmentId: key.environmentId,
                  updateId: key.updateId,
                  status: current.status,
                  operation: "sealCut",
                }),
              };
            }
            if (Inventory.isDeadlineExpired(current.deadlineAt, commitNow)) {
              const deferredBlockers = blockers.length > 0 ? blockers : current.blockers;
              yield* Inventory.deferDrainingAttemptIfMatchesDeadline(
                sql,
                key,
                current.deadlineAt,
                deferredBlockers,
                commitNowIso,
              );
              return { _tag: "deferred" as const };
            }
            const otherActive = yield* Inventory.findOtherActiveAttemptInTx(sql, key);
            if (otherActive !== undefined) {
              return {
                _tag: "error" as const,
                error: new Inventory.StableUpdateInvalidStateError({
                  environmentId: key.environmentId,
                  updateId: key.updateId,
                  status: otherActive.status,
                  operation: "sealCut",
                  reason: "another-attempt-active",
                }),
              };
            }
            // Refuse to seal while an already-claimed provider start or gate script is still executing.
            const runningInTx = yield* Inventory.listRunningExecutionStartThreads(sql, true);
            const runningGatesInTx = yield* Admission.listRunningScheduledGateBlockers(
              sql,
              true,
            ).pipe(
              Effect.mapError(
                (cause) =>
                  new Inventory.StableUpdatePersistenceError({
                    operation: "list-running-scheduled-gates-tx",
                    cause,
                  }),
              ),
            );
            if (runningInTx.length > 0 || runningGatesInTx.length > 0) {
              const runningBlockers = Inventory.canonicalizeBlockers([
                ...runningInTx.map((threadId) => ({
                  kind: "uncertain-operation" as const,
                  threadId,
                })),
                ...runningGatesInTx,
              ]);
              yield* Inventory.updateDrainingBlockersInTx(
                sql,
                key,
                current.deadlineAt,
                runningBlockers,
                commitNowIso,
              );
              return { _tag: "blocked" as const, blockerCount: runningBlockers.length };
            }
            const sealed = yield* Inventory.sealDrainingAttemptInTx(
              sql,
              key,
              current.deadlineAt,
              recordedProcesses,
              sessionRoster,
              commitNowIso,
            );
            if (!sealed) {
              return {
                _tag: "error" as const,
                error: new Inventory.StableUpdateInvalidStateError({
                  environmentId: key.environmentId,
                  updateId: key.updateId,
                  status: current.status,
                  operation: "sealCut",
                }),
              };
            }
            yield* Inventory.upsertStoredTurns(sql, key, reconciledTurns, commitNowIso);
            return { _tag: "sealed" as const };
          }),
        )
        .pipe(
          Effect.mapError((cause) =>
            Inventory.isStableUpdateError(cause)
              ? cause
              : new Inventory.StableUpdatePersistenceError({ operation: "sealCut", cause }),
          ),
        );

      if (sealOutcome._tag === "error") {
        return yield* sealOutcome.error;
      }
      if (sealOutcome._tag === "blocked") {
        return yield* new Inventory.StableUpdateBlockedError({
          environmentId: key.environmentId,
          updateId: key.updateId,
          blockerCount: sealOutcome.blockerCount,
        });
      }
      yield* cancelDeadlineTimer(key);
      if (sealOutcome._tag === "deferred") {
        yield* outbox.notifyAvailable();
        yield* wakeDeferredQueues();
        return yield* new Inventory.StableUpdateInvalidStateError({
          environmentId: key.environmentId,
          updateId: key.updateId,
          status: "deferred",
          operation: "sealCut",
        });
      }
    },
  );

  const evaluateRecordedProcesses = Effect.fn("StableUpdates.evaluateRecordedProcesses")(function* (
    processes: ReadonlyArray<Inventory.PreviousProviderProcess>,
    observe: Inventory.ObserveProcess,
    requireConfirmedHostSlice: boolean,
  ) {
    const cache = new Map<number, Inventory.ProcessIdentity | "exited" | "unknown">();
    const observeOnce = (pid: number) =>
      Effect.suspend(() => {
        const cached = cache.get(pid);
        if (cached !== undefined) return Effect.succeed(cached);
        return observe(pid).pipe(
          Effect.tap((observed) =>
            Effect.sync(() => {
              cache.set(pid, observed);
            }),
          ),
        );
      });

    const blockedSessionReasons = new Map<ProviderSessionId, string>();
    const provenExitedSessions = new Set<ProviderSessionId>();

    for (const record of processes) {
      const observedOwner = yield* observeOnce(record.owner.pid);
      const observedProcess = yield* observeOnce(record.process.pid);
      const ownerExited = isProcessProvenExited(record.owner, observedOwner);
      const processExited = isProcessProvenExited(record.process, observedProcess);
      if (!ownerExited) {
        for (const sessionId of record.sessionIds) {
          blockedSessionReasons.set(sessionId, "owner-not-exited");
        }
      } else if (!processExited) {
        for (const sessionId of record.sessionIds) {
          if (!blockedSessionReasons.has(sessionId)) {
            blockedSessionReasons.set(sessionId, "process-exit-unknown");
          }
        }
      } else {
        for (const sessionId of record.sessionIds) {
          provenExitedSessions.add(sessionId);
        }
      }
    }

    for (const sessionId of blockedSessionReasons.keys()) {
      provenExitedSessions.delete(sessionId);
    }

    const hostSliceUnconfirmed =
      requireConfirmedHostSlice &&
      (providerProcesses.hasOtherLiveOwner || providerProcesses.sliceCleanupUnconfirmed === true);

    return { blockedSessionReasons, provenExitedSessions, hostSliceUnconfirmed };
  });

  const recoverInternal = Effect.fn("StableUpdates.recoverInternal")(function* (
    key: Inventory.StableUpdateAttemptKey,
    observe?: Inventory.ObserveProcess,
  ) {
    return yield* recoveryLock.withPermit(
      Effect.gen(function* () {
        yield* cancelDeadlineTimer(key);
        const attempt = yield* Inventory.readAttempt(sql, key);
        if (attempt === undefined) {
          return yield* new Inventory.StableUpdateNotFoundError({
            environmentId: key.environmentId,
            updateId: key.updateId,
          });
        }
        // Duplicate recovery requests after cut -> recovering must not re-run global startup
        // reconciliation against unrelated live work accepted after admission reopened.
        if (attempt.status === "recovering") {
          yield* wakeDeferredQueues(key);
          yield* outbox.notifyAvailable();
          return emptyReconcileSummary;
        }
        if (attempt.status !== "cut") {
          return yield* new Inventory.StableUpdateInvalidStateError({
            environmentId: key.environmentId,
            updateId: key.updateId,
            status: attempt.status,
            operation: "recover",
          });
        }

        const now = yield* DateTime.now;
        const nowIso = DateTime.formatIso(now);
        const storedTurns = yield* Inventory.listStoredTurns(sql, key);
        const observer: Inventory.ObserveProcess =
          observe ?? providerProcesses.observeProcess ?? (() => Effect.succeed("unknown" as const));

        const { blockedSessionReasons, provenExitedSessions, hostSliceUnconfirmed } =
          yield* evaluateRecordedProcesses(attempt.processes, observer, observe === undefined);

        const attemptedDeliveryRunIds = yield* DeliveryIntent.listAttemptedDeliveryRunIds(
          sql,
          storedTurns.map((entry) => entry.originalRunId),
        ).pipe(
          Effect.mapError(
            (cause) =>
              new Inventory.StableUpdatePersistenceError({
                operation: "list-attempted-deliveries",
                cause,
              }),
          ),
        );

        // Preload snapshots and classify every session needing exit confirmation BEFORE expanding
        // session blocks to all associated threads (including idle threads sharing a session).
        const snapshotsByThread = new Map<ThreadId, Inventory.InventoryThreadSnapshot>();
        const sessionsRequiringConfirmation = new Set<ProviderSessionId>(
          attempt.sessionRoster.map((entry) => entry.sessionId),
        );
        const rosterThreadsBySession = new Map<ProviderSessionId, ReadonlyArray<ThreadId>>(
          attempt.sessionRoster.map((entry) => [entry.sessionId, entry.threadIds]),
        );

        interface TurnAnalysis {
          readonly entry: Inventory.StoredTurn;
          readonly turnKey: string;
          readonly snapshot: Inventory.InventoryThreadSnapshot | undefined;
          readonly originalRun: OrchestrationV2Run | undefined;
          readonly genuinelyUnstarted: boolean;
          readonly uncertainDelivery: boolean;
          readonly sessionId: ProviderSessionId | null;
          readonly alreadyTerminal: boolean;
        }

        const analyses: Array<TurnAnalysis> = [];
        for (const entry of storedTurns) {
          const turnKey = `${entry.threadId}\0${entry.originalRunId}`;
          const snapshot =
            snapshotsByThread.get(entry.threadId) ?? (yield* loadThreadSnapshot(entry.threadId));
          if (snapshot !== undefined) snapshotsByThread.set(entry.threadId, snapshot);
          const originalRun = snapshot?.runs.find((run) => run.id === entry.originalRunId);
          const recordedProviderTurn =
            originalRun !== undefined &&
            snapshot !== undefined &&
            Inventory.hasRecordedProviderTurn(
              originalRun,
              snapshot.attempts,
              snapshot.providerTurns,
            );
          const uncertainDelivery =
            attemptedDeliveryRunIds.has(entry.originalRunId) && !recordedProviderTurn;
          const genuinelyUnstarted =
            entry.originallyUnstarted &&
            !uncertainDelivery &&
            snapshot !== undefined &&
            originalRun !== undefined &&
            OriginalRunDelivery.isStillUnstartedAtRecovery(originalRun, snapshot);
          const sessionId =
            entry.providerSessionId ??
            (originalRun !== undefined && snapshot !== undefined && !genuinelyUnstarted
              ? Inventory.resolveProviderSessionIdForRun(originalRun, snapshot)
              : null);
          const alreadyTerminal =
            snapshot === undefined ||
            originalRun === undefined ||
            originalRun.status === "completed" ||
            originalRun.status === "interrupted" ||
            originalRun.status === "failed" ||
            originalRun.status === "rolled_back" ||
            OriginalRunDelivery.hasCompletedRunInterrupt(snapshot, originalRun.id) ||
            OriginalRunDelivery.isThreadExcludedAt(snapshot.thread, now);

          if (!alreadyTerminal && sessionId !== null) {
            sessionsRequiringConfirmation.add(sessionId);
          }

          analyses.push({
            entry,
            turnKey,
            snapshot,
            originalRun,
            genuinelyUnstarted,
            uncertainDelivery,
            sessionId,
            alreadyTerminal,
          });
        }

        for (const sessionId of sessionsRequiringConfirmation) {
          if (blockedSessionReasons.has(sessionId)) continue;
          if (hostSliceUnconfirmed) {
            blockedSessionReasons.set(sessionId, "slice-cleanup-unconfirmed");
          } else if (!provenExitedSessions.has(sessionId)) {
            blockedSessionReasons.set(sessionId, "process-ownership-missing");
          }
        }

        const blockedThreadEntries = new Map<
          ThreadId,
          {
            readonly threadId: ThreadId;
            readonly providerSessionId: ProviderSessionId | null;
            readonly reason: string;
          }
        >();

        // Expand every blocked session to ALL associated threads (active and idle) using both
        // current projection bindings and the session roster captured at sealCut.
        const sessionThreadMap = yield* Inventory.listThreadIdsForProviderSessions(sql, [
          ...blockedSessionReasons.keys(),
        ]);
        for (const [threadId, sessionId] of sessionThreadMap) {
          const reason = blockedSessionReasons.get(sessionId) ?? "process-exit-unknown";
          blockedThreadEntries.set(threadId, { threadId, providerSessionId: sessionId, reason });
        }
        for (const [sessionId, reason] of blockedSessionReasons) {
          for (const threadId of rosterThreadsBySession.get(sessionId) ?? []) {
            if (!blockedThreadEntries.has(threadId)) {
              blockedThreadEntries.set(threadId, {
                threadId,
                providerSessionId: sessionId,
                reason,
              });
            }
          }
        }

        const excludeContinuationThreadIds = new Set<ThreadId>(blockedThreadEntries.keys());
        const unstartedTurnKeys = new Set<string>();
        const interventionByTurn = new Map<string, string>();
        const serverSettings = yield* settings.getSettings.pipe(Effect.orElseSucceed(() => null));

        for (const analysis of analyses) {
          const {
            entry,
            turnKey,
            snapshot,
            originalRun,
            genuinelyUnstarted,
            uncertainDelivery,
            sessionId,
            alreadyTerminal,
          } = analysis;

          if (sessionId !== null && blockedSessionReasons.has(sessionId)) {
            const reason = blockedSessionReasons.get(sessionId)!;
            blockedThreadEntries.set(entry.threadId, {
              threadId: entry.threadId,
              providerSessionId: sessionId,
              reason,
            });
            excludeContinuationThreadIds.add(entry.threadId);
          } else if (!alreadyTerminal) {
            if (hostSliceUnconfirmed) {
              blockedThreadEntries.set(entry.threadId, {
                threadId: entry.threadId,
                providerSessionId: sessionId,
                reason: "slice-cleanup-unconfirmed",
              });
              excludeContinuationThreadIds.add(entry.threadId);
            } else if (genuinelyUnstarted && sessionId === null) {
              // A genuinely unstarted run with no live provider session needs no prior provider process.
            } else if (sessionId === null || !provenExitedSessions.has(sessionId)) {
              blockedThreadEntries.set(entry.threadId, {
                threadId: entry.threadId,
                providerSessionId: sessionId,
                reason: "process-ownership-missing",
              });
              excludeContinuationThreadIds.add(entry.threadId);
            }
          }

          if (snapshot === undefined || originalRun === undefined || alreadyTerminal) {
            excludeContinuationThreadIds.add(entry.threadId);
            continue;
          }

          if (uncertainDelivery) {
            interventionByTurn.set(turnKey, "uncertain-operation");
            excludeContinuationThreadIds.add(entry.threadId);
            continue;
          }

          const stopRequested = yield* restartStopRequested(
            projections.getThreadRecords,
            snapshot.thread,
            originalRun,
          ).pipe(Effect.orElseSucceed(() => false));
          if (stopRequested) {
            excludeContinuationThreadIds.add(entry.threadId);
            continue;
          }

          if (!genuinelyUnstarted) {
            const continueEnabled =
              serverSettings !== null &&
              resolveProjectSettings(serverSettings, snapshot.thread.projectId).settings
                .continueThreadsAfterServerUpdate;
            if (!continueEnabled) {
              excludeContinuationThreadIds.add(entry.threadId);
              continue;
            }
          }

          const intervention =
            entry.interventionReason ?? detectInterventionReason(snapshot, originalRun.id);
          if (intervention !== null) {
            interventionByTurn.set(turnKey, intervention);
            excludeContinuationThreadIds.add(entry.threadId);
            continue;
          }

          if (genuinelyUnstarted) {
            unstartedTurnKeys.add(turnKey);
          }
        }

        yield* Inventory.replaceBlockedThreadsForAttempt(
          sql,
          key,
          [...blockedThreadEntries.values()],
          nowIso,
        );

        const summary = yield* reconcileStartup(excludeContinuationThreadIds);

        // Retire any continuation or turn-start intent prepared before shutdown for blocked/excluded threads.
        for (const threadId of excludeContinuationThreadIds) {
          const cancelledIds = yield* outbox
            .cancelUnsettled({
              threadId,
              effectTypes: [
                "provider-runtime.continue",
                "provider-turn.start",
                "provider-turn.restart",
              ],
              reason: "Cancelled by stable update recovery guard.",
            })
            .pipe(
              Effect.mapError(
                (cause) =>
                  new Inventory.StableUpdatePersistenceError({
                    operation: "cancel-excluded-continuations",
                    cause,
                  }),
              ),
            );
          if (cancelledIds.length > 0) {
            yield* outbox.signalCancellations(cancelledIds);
          }
        }

        // Deliver accepted-but-undispatched original runs directly via provider-turn.start (never a continuation prompt).
        const eligibleAutoDeliverKeys = new Set<string>();
        for (const entry of storedTurns) {
          const turnKey = `${entry.threadId}\0${entry.originalRunId}`;
          if (!unstartedTurnKeys.has(turnKey) || excludeContinuationThreadIds.has(entry.threadId)) {
            continue;
          }
          const delivered = yield* OriginalRunDelivery.deliverUnstartedOriginalRun(
            originalDeliveryDeps,
            {
              threadId: entry.threadId,
              originalRunId: entry.originalRunId,
              resetFailed: false,
            },
          );
          if (delivered._tag === "committed" || delivered._tag === "already_enqueued") {
            eligibleAutoDeliverKeys.add(turnKey);
          }
        }

        // If sessions closed after sealCut without prepareForShutdown, startup reconciliation alone
        // sees stopped sessions; ensure every eligible cut turn still has its durable continuation intent.
        for (const entry of storedTurns) {
          const turnKey = `${entry.threadId}\0${entry.originalRunId}`;
          if (unstartedTurnKeys.has(turnKey) || excludeContinuationThreadIds.has(entry.threadId)) {
            continue;
          }
          const snapshot = yield* loadThreadSnapshot(entry.threadId);
          if (
            snapshot === undefined ||
            OriginalRunDelivery.isThreadExcludedAt(snapshot.thread, now)
          )
            continue;
          const originalRun = snapshot.runs.find((run) => run.id === entry.originalRunId);
          if (originalRun === undefined) continue;
          const latest = latestRestartContinuation(snapshot.runs, originalRun);
          if (latest.id !== originalRun.id) continue;
          if (
            !isRestartContinuationSource(originalRun, snapshot.providerTurns) ||
            restartContinuationBlocked(snapshot, originalRun, now, false)
          ) {
            continue;
          }
          const effectId = `effect:restart-continuation:${originalRun.id}`;
          const existingEffect = yield* outbox.get(effectId).pipe(
            Effect.mapError(
              (cause) =>
                new Inventory.StableUpdatePersistenceError({
                  operation: "check-continuation-effect",
                  cause,
                }),
            ),
          );
          if (Option.isSome(existingEffect)) continue;
          const commandId = CommandId.make(`command:restart-prepare:${originalRun.id}`);
          yield* eventSink
            .writeWithEffects({
              commandId,
              events: [],
              effects: [
                {
                  id: effectId,
                  commandId,
                  threadId: entry.threadId,
                  request: {
                    type: "provider-runtime.continue",
                    sourceRunId: originalRun.id,
                    processLossCount: 0,
                  },
                },
              ],
            })
            .pipe(
              Effect.mapError(
                (cause) =>
                  new Inventory.StableUpdatePersistenceError({
                    operation: "enqueue-cut-continuation",
                    cause,
                  }),
              ),
            );
        }

        const updatedTurns: Array<Inventory.StoredTurn> = [];
        for (const entry of storedTurns) {
          const turnKey = `${entry.threadId}\0${entry.originalRunId}`;
          const snapshot = yield* loadThreadSnapshot(entry.threadId);
          const derived = Inventory.deriveTurnOutcome(entry, snapshot, now, "recovering");
          const block = blockedThreadEntries.get(entry.threadId);
          const intervention = interventionByTurn.get(turnKey) ?? entry.interventionReason;
          updatedTurns.push({
            ...entry,
            continuationRunId: derived.continuationRunId ?? null,
            outcome: derived.outcome,
            blockedReason: block?.reason ?? null,
            interventionReason: intervention,
            // Close automatic original delivery eligibility for every turn that recovery skipped,
            // blocked, stopped, marked uncertain, or already completed.
            autoDeliverOriginal: eligibleAutoDeliverKeys.has(turnKey),
          });
        }

        yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const transitioned = yield* Inventory.transitionCutToRecoveringInTx(sql, key, nowIso);
              if (transitioned) {
                yield* Inventory.upsertStoredTurns(sql, key, updatedTurns, nowIso);
              }
            }),
          )
          .pipe(
            Effect.mapError((cause) =>
              Inventory.isStableUpdatePersistenceError(cause)
                ? cause
                : new Inventory.StableUpdatePersistenceError({
                    operation: "recover-commit",
                    cause,
                  }),
            ),
          );

        yield* wakeDeferredQueues(key);
        yield* outbox.notifyAvailable(undefined, Math.max(1, storedTurns.length));
        return summary;
      }),
    );
  });

  const recover: Inventory.StableUpdateLifecycle["recover"] = Effect.fn("StableUpdates.recover")(
    function* (key, observe) {
      yield* recoverInternal(key, observe).pipe(
        Effect.mapError((cause) =>
          Inventory.isStableUpdateError(cause)
            ? cause
            : new Inventory.StableUpdatePersistenceError({ operation: "recover", cause }),
        ),
      );
    },
  );

  const retryTurn: Inventory.StableUpdateLifecycle["retryTurn"] = Effect.fn(
    "StableUpdates.retryTurn",
  )(function* (key, entry) {
    const runRetry = Effect.gen(function* () {
      const attempt = yield* Inventory.readAttempt(sql, key);
      if (attempt === undefined) {
        return yield* new Inventory.StableUpdateNotFoundError({
          environmentId: key.environmentId,
          updateId: key.updateId,
        });
      }
      if (attempt.status !== "recovering") {
        return yield* new Inventory.StableUpdateInvalidStateError({
          environmentId: key.environmentId,
          updateId: key.updateId,
          status: attempt.status,
          operation: "retryTurn",
        });
      }

      const stored = yield* Inventory.readStoredTurn(sql, key, entry.threadId, entry.originalRunId);
      if (stored === undefined) {
        return yield* new Inventory.StableUpdateRetryRefusedError({
          environmentId: key.environmentId,
          updateId: key.updateId,
          threadId: entry.threadId,
          originalRunId: entry.originalRunId,
          reason: "turn-not-in-inventory",
        });
      }

      const refuse = (reason: string) =>
        Effect.fail(
          new Inventory.StableUpdateRetryRefusedError({
            environmentId: key.environmentId,
            updateId: key.updateId,
            threadId: entry.threadId,
            originalRunId: entry.originalRunId,
            reason,
          }),
        );

      const blockReason = yield* Admission.readThreadBlockReason(sql, entry.threadId).pipe(
        Effect.mapError(
          (cause) =>
            new Inventory.StableUpdatePersistenceError({ operation: "check-thread-block", cause }),
        ),
      );
      if (blockReason !== undefined) return yield* refuse(`session-blocked:${blockReason}`);
      if (stored.interventionReason !== null) {
        return yield* refuse(`intervention-required:${stored.interventionReason}`);
      }

      const now = yield* DateTime.now;
      const nowIso = DateTime.formatIso(now);
      const snapshot = yield* loadThreadSnapshot(entry.threadId);
      if (snapshot === undefined || OriginalRunDelivery.isThreadExcludedAt(snapshot.thread, now)) {
        return yield* refuse("thread-excluded");
      }

      const original = snapshot.runs.find((run) => run.id === entry.originalRunId);
      if (original === undefined) return yield* refuse("original-run-missing");

      const derived = Inventory.deriveTurnOutcome(stored, snapshot, now, attempt.status);
      if (derived.outcome !== "pending") return yield* refuse(`outcome-${derived.outcome}`);

      const intervention = detectInterventionReason(snapshot, original.id);
      if (intervention !== null) return yield* refuse(`intervention-required:${intervention}`);

      const target = latestRestartContinuation(snapshot.runs, original);
      if (OriginalRunDelivery.hasIncompleteWorkspacePreparation(target, snapshot)) {
        return yield* refuse("workspace-preparation-incomplete");
      }

      const targetRecordedProviderTurn = Inventory.hasRecordedProviderTurn(
        target,
        snapshot.attempts,
        snapshot.providerTurns,
      );
      const targetAttemptedDelivery = yield* DeliveryIntent.hasAttemptedDelivery(
        sql,
        target.id,
      ).pipe(
        Effect.mapError(
          (cause) =>
            new Inventory.StableUpdatePersistenceError({
              operation: "check-retry-delivery-intent",
              cause,
            }),
        ),
      );
      if (targetAttemptedDelivery && !targetRecordedProviderTurn) {
        return yield* refuse("uncertain-delivery");
      }

      const retryingOriginalUnstarted =
        stored.originallyUnstarted &&
        target.id === original.id &&
        !snapshot.providerTurns.some(
          (turn) => turn.runAttemptId === target.activeAttemptId && isDeliveredProviderTurn(turn),
        );

      if (!retryingOriginalUnstarted) {
        const serverSettings = yield* settings.getSettings.pipe(Effect.orElseSucceed(() => null));
        if (
          serverSettings === null ||
          !resolveProjectSettings(serverSettings, snapshot.thread.projectId).settings
            .continueThreadsAfterServerUpdate
        ) {
          return yield* refuse("continuation-disabled");
        }
      }

      if (
        target.status === "starting" ||
        target.status === "running" ||
        target.status === "waiting" ||
        target.status === "preparing"
      ) {
        // A failed start attempt may still own a backoff-delayed provider-turn.start effect.
        // Expediting that existing durable intent retries once without creating a second run.
        const pendingStarts = yield* sql<{
          readonly effect_id: string;
          readonly status: string;
          readonly available_at: string;
        }>`
        SELECT effect_id, status, available_at
        FROM orchestration_v2_effect_outbox
        WHERE thread_id = ${entry.threadId}
          AND effect_type = 'provider-turn.start'
          AND status IN ('pending', 'running')
          AND json_valid(payload_json)
          AND json_extract(payload_json, '$.runId') = ${target.id}
      `.pipe(
          Effect.mapError(
            (cause) =>
              new Inventory.StableUpdatePersistenceError({
                operation: "find-pending-turn-start",
                cause,
              }),
          ),
        );
        if (pendingStarts.some((row) => row.status === "running")) return;
        const delayed = pendingStarts.filter(
          (row) => row.status === "pending" && row.available_at > nowIso,
        );
        if (delayed.length > 0) {
          yield* sql`
          UPDATE orchestration_v2_effect_outbox
          SET available_at = ${nowIso}, updated_at = ${nowIso}
          WHERE effect_id IN ${sql.in(delayed.map((row) => row.effect_id))}
            AND status = 'pending'
        `.pipe(
            Effect.mapError(
              (cause) =>
                new Inventory.StableUpdatePersistenceError({
                  operation: "expedite-turn-start",
                  cause,
                }),
            ),
          );
          yield* outbox.notifyAvailable(undefined, delayed.length);
        }
        return;
      }

      if (
        restartContinuationBlocked(snapshot, target, now, false) ||
        (yield* restartStopRequested(projections.getThreadRecords, snapshot.thread, target).pipe(
          Effect.orElseSucceed(() => true),
        ))
      ) {
        return yield* refuse("continuation-blocked");
      }

      if (retryingOriginalUnstarted && (target.status === "failed" || target.status === "queued")) {
        const delivered = yield* OriginalRunDelivery.deliverUnstartedOriginalRun(
          originalDeliveryDeps,
          {
            threadId: entry.threadId,
            originalRunId: target.id,
            resetFailed: target.status === "failed",
            alreadyLocked: true,
          },
        );
        if (delivered._tag === "refused") {
          return yield* refuse(delivered.reason);
        }
        return;
      }

      if (!(
        isRestartContinuationSource(target, snapshot.providerTurns) ||
        continuationFailedBeforePrompt(target, snapshot.providerTurns)
      )) {
        return yield* refuse("run-not-retryable");
      }

      const effectId = `effect:restart-continuation:${target.id}`;
      const existingEffect = yield* outbox.get(effectId).pipe(
        Effect.mapError(
          (cause) =>
            new Inventory.StableUpdatePersistenceError({
              operation: "read-outbox-effect",
              cause,
            }),
        ),
      );

      if (Option.isSome(existingEffect)) {
        const current = existingEffect.value;
        if (current.status === "running") return;
        if (current.status === "pending") {
          if (current.availableAt > nowIso) {
            yield* sql`
            UPDATE orchestration_v2_effect_outbox
            SET available_at = ${nowIso}, updated_at = ${nowIso}
            WHERE effect_id = ${effectId} AND status = 'pending'
          `.pipe(
              Effect.mapError(
                (cause) =>
                  new Inventory.StableUpdatePersistenceError({
                    operation: "expedite-outbox-effect",
                    cause,
                  }),
              ),
            );
            yield* outbox.notifyAvailable(undefined, 1);
          }
          return;
        }
        if (current.status === "cancelled" || current.status === "failed") {
          yield* sql`
          UPDATE orchestration_v2_effect_outbox
          SET
            status = 'pending',
            available_at = ${nowIso},
            lease_owner = NULL,
            lease_expires_at = NULL,
            completed_at = NULL,
            last_error = NULL,
            updated_at = ${nowIso}
          WHERE effect_id = ${effectId} AND status IN ('cancelled', 'failed')
        `.pipe(
            Effect.mapError(
              (cause) =>
                new Inventory.StableUpdatePersistenceError({
                  operation: "requeue-outbox-effect",
                  cause,
                }),
            ),
          );
          yield* outbox.notifyAvailable(undefined, 1);
          return;
        }
        // Succeeded previously: check whether its deterministic continuation message was already written.
        const existingMessages = yield* projections
          .getMessagesById(entry.threadId, [
            MessageId.make(`message:restart-continuation:${target.id}`),
          ])
          .pipe(
            Effect.mapError(
              (cause) =>
                new Inventory.StableUpdatePersistenceError({
                  operation: "check-continuation-message",
                  cause,
                }),
            ),
          );
        if (existingMessages.size > 0) return;
      }

      const commandId = CommandId.make(`command:stable-update-retry:${target.id}`);
      yield* eventSink
        .writeWithEffects({
          commandId,
          events: [],
          effects: [
            {
              id: Option.isSome(existingEffect) ? `${effectId}:retry` : effectId,
              commandId,
              threadId: entry.threadId,
              request: {
                type: "provider-runtime.continue",
                sourceRunId: target.id,
                processLossCount: 0,
              },
            },
          ],
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new Inventory.StableUpdatePersistenceError({
                operation: "enqueue-retry-continuation",
                cause,
              }),
          ),
        );
    });

    return Option.isSome(threadCommandExecutor)
      ? yield* threadCommandExecutor.value.withLock(entry.threadId, runRetry)
      : yield* runRetry;
  });

  const reconcileActiveCutOnShutdown = Effect.gen(function* () {
    const activeCut = yield* Inventory.findActiveCutAttempt(sql);
    if (activeCut === undefined) return;
    const key: Inventory.StableUpdateAttemptKey = {
      environmentId: activeCut.environmentId,
      updateId: activeCut.updateId,
    };
    const now = yield* DateTime.now;
    const nowIso = DateTime.formatIso(now);
    const reconciled = yield* reconcileStoredTurns(key, now, activeCut.status);
    yield* Inventory.upsertStoredTurns(sql, key, reconciled, nowIso);
  }).pipe(Effect.withSpan("StableUpdates.reconcileActiveCutOnShutdown"));

  const recoverActiveCutOnStartup = Effect.gen(function* () {
    const now = yield* DateTime.now;
    const nowIso = DateTime.formatIso(now);
    yield* Inventory.deferAbandonedDrainingAttempts(sql, nowIso);
    const activeCut = yield* Inventory.findActiveCutAttempt(sql);
    if (activeCut !== undefined) {
      return yield* recoverInternal(
        { environmentId: activeCut.environmentId, updateId: activeCut.updateId },
        undefined,
      );
    }

    // If a second restart happened after recovery committed 'recovering' and before a worker
    // claimed an eligible originally-unstarted turn, ordinary startup reconciliation would move
    // that run to the held queue. Resume only durably-eligible, unclaimed starts; never resend
    // turns skipped during recovery or turns with an attempted/uncertain delivery.
    const recovering = yield* Inventory.findLatestRecoveringAttempt(sql);
    if (recovering !== undefined) {
      const key: Inventory.StableUpdateAttemptKey = {
        environmentId: recovering.environmentId,
        updateId: recovering.updateId,
      };
      const storedTurns = yield* Inventory.listStoredTurns(sql, key);
      const pendingUnstarted = storedTurns.filter((entry) => entry.autoDeliverOriginal);
      if (pendingUnstarted.length > 0) {
        const blockedThreadIds = new Set(yield* Inventory.listBlockedThreadIds(sql));
        const attemptedDeliveryRunIds = yield* DeliveryIntent.listAttemptedDeliveryRunIds(
          sql,
          pendingUnstarted.map((entry) => entry.originalRunId),
        ).pipe(
          Effect.mapError(
            (cause) =>
              new Inventory.StableUpdatePersistenceError({
                operation: "list-second-restart-deliveries",
                cause,
              }),
          ),
        );
        const summary = yield* reconcileStartup(blockedThreadIds);
        const closedAutoDeliverKeys = new Set<string>();
        const uncertainDeliveryKeys = new Set<string>();

        for (const entry of pendingUnstarted) {
          const turnKey = `${entry.threadId}\0${entry.originalRunId}`;
          if (blockedThreadIds.has(entry.threadId) || entry.interventionReason !== null) {
            closedAutoDeliverKeys.add(turnKey);
            continue;
          }
          const snapshot = yield* loadThreadSnapshot(entry.threadId);
          if (
            snapshot === undefined ||
            OriginalRunDelivery.isThreadExcludedAt(snapshot.thread, now)
          ) {
            closedAutoDeliverKeys.add(turnKey);
            continue;
          }
          const originalRun = snapshot.runs.find((run) => run.id === entry.originalRunId);
          if (originalRun === undefined) {
            closedAutoDeliverKeys.add(turnKey);
            continue;
          }
          const recordedProviderTurn = Inventory.hasRecordedProviderTurn(
            originalRun,
            snapshot.attempts,
            snapshot.providerTurns,
          );
          if (attemptedDeliveryRunIds.has(entry.originalRunId)) {
            closedAutoDeliverKeys.add(turnKey);
            if (!recordedProviderTurn) {
              uncertainDeliveryKeys.add(turnKey);
            }
            continue;
          }
          if (
            OriginalRunDelivery.hasCompletedRunInterrupt(snapshot, originalRun.id) ||
            !OriginalRunDelivery.isStillUnstartedAtRecovery(originalRun, snapshot) ||
            (originalRun.status !== "queued" && originalRun.status !== "starting")
          ) {
            closedAutoDeliverKeys.add(turnKey);
            continue;
          }
          const stopRequested = yield* restartStopRequested(
            projections.getThreadRecords,
            snapshot.thread,
            originalRun,
          ).pipe(Effect.orElseSucceed(() => true));
          if (stopRequested || detectInterventionReason(snapshot, originalRun.id) !== null) {
            closedAutoDeliverKeys.add(turnKey);
            continue;
          }
          const delivered = yield* OriginalRunDelivery.deliverUnstartedOriginalRun(
            originalDeliveryDeps,
            {
              threadId: entry.threadId,
              originalRunId: originalRun.id,
              resetFailed: false,
            },
          );
          if (delivered._tag === "refused") {
            closedAutoDeliverKeys.add(turnKey);
          }
        }
        const reconciled = yield* reconcileStoredTurns(key, now, "recovering");
        const persistedTurns = reconciled.map((entry) => {
          const turnKey = `${entry.threadId}\0${entry.originalRunId}`;
          return {
            ...entry,
            autoDeliverOriginal: entry.autoDeliverOriginal && !closedAutoDeliverKeys.has(turnKey),
            interventionReason: uncertainDeliveryKeys.has(turnKey)
              ? "uncertain-operation"
              : entry.interventionReason,
          };
        });
        yield* Inventory.upsertStoredTurns(sql, key, persistedTurns, nowIso);
        yield* wakeDeferredQueues(key);
        yield* outbox.notifyAvailable(undefined, Math.max(1, pendingUnstarted.length));
        return summary;
      }
    }

    // Reconcile before flushing wakes: flushing first let startup reconciliation treat newly
    // started runs as pre-restart unstarted runs, rewind them to held queued runs, and lose wakes.
    const blockedThreadIds = new Set(yield* Inventory.listBlockedThreadIds(sql));
    const summary = yield* reconcileStartup(blockedThreadIds);
    const recoveringKey =
      recovering === undefined
        ? undefined
        : ({
            environmentId: recovering.environmentId,
            updateId: recovering.updateId,
          } satisfies Inventory.StableUpdateAttemptKey);
    yield* wakeDeferredQueues(recoveringKey);
    yield* outbox.notifyAvailable();
    return summary;
  }).pipe(Effect.withSpan("StableUpdates.recoverActiveCutOnStartup"));

  return {
    lifecycle: {
      begin,
      read,
      cancel,
      sealCut,
      recover,
      retryTurn,
    } satisfies Inventory.StableUpdateLifecycle,
    reconcileActiveCutOnShutdown,
    recoverActiveCutOnStartup,
  } satisfies StableUpdateController<ReconcileSummary, ReconcileError>;
});
