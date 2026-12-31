import { CommandId, type RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import type * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as SqlClient from "effect/sql/SqlClient";

import type * as EventSink from "../orchestration-v2/EventSink.ts";
import type * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { restartStopRequested } from "../orchestration-v2/RestartContinuation.ts";
import type * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import * as DeliveryIntent from "./deliveryIntent.ts";
import * as Inventory from "./inventory.ts";

const WORKSPACE_PREPARATION_INPUT = "workspace.prepare";

export function isThreadExcludedAt(
  thread: Inventory.InventoryThreadSnapshot["thread"],
  now: DateTime.Utc,
): boolean {
  return (
    thread.archivedAt !== null ||
    thread.deletedAt !== null ||
    thread.settledOverride === "settled" ||
    (thread.snoozedUntil != null && DateTime.isGreaterThan(thread.snoozedUntil, now))
  );
}

export function hasCompletedRunInterrupt(
  snapshot: Pick<Inventory.InventoryThreadSnapshot, "turnItems">,
  runId: RunId,
): boolean {
  return snapshot.turnItems.some(
    (item) =>
      item.runId === runId && item.type === "run_interrupt_request" && item.status === "completed",
  );
}

/**
 * True when a run still requires workspace preparation or `prepared-run.release` before any
 * provider turn may start. Recovery and targeted retry must never bypass `prepared-run.release`.
 */
export function hasIncompleteWorkspacePreparation(
  run: OrchestrationV2Run,
  snapshot: Pick<Inventory.InventoryThreadSnapshot, "nodes" | "turnItems">,
): boolean {
  if (run.status === "preparing") return true;
  const preparationItem = snapshot.turnItems.find(
    (item) =>
      item.runId === run.id &&
      item.type === "command_execution" &&
      item.input === WORKSPACE_PREPARATION_INPUT,
  );
  if (preparationItem !== undefined && preparationItem.status !== "completed") {
    return true;
  }
  if (run.workspacePreparation !== undefined) {
    const rootNode = snapshot.nodes.find((node) => node.id === run.rootNodeId);
    if (rootNode === undefined || rootNode.checkpointScopeId === null) {
      return true;
    }
  }
  return false;
}

export function hasProviderActivityEvidence(
  run: OrchestrationV2Run,
  snapshot: Pick<Inventory.InventoryThreadSnapshot, "attempts" | "providerTurns" | "turnItems">,
): boolean {
  if (
    Inventory.hasConfirmedProviderActivity(
      run,
      snapshot.attempts,
      snapshot.providerTurns,
      snapshot.turnItems,
    )
  ) {
    return true;
  }
  const attemptIds = new Set<string>(
    snapshot.attempts.filter((attempt) => attempt.runId === run.id).map((attempt) => attempt.id),
  );
  if (run.activeAttemptId !== null) attemptIds.add(run.activeAttemptId);
  if (snapshot.attempts.some((attempt) => attempt.runId === run.id && attempt.startedAt !== null)) {
    return true;
  }
  return snapshot.providerTurns.some(
    (turn) => turn.runAttemptId !== null && attemptIds.has(turn.runAttemptId),
  );
}

export function isStillUnstartedAtRecovery(
  run: OrchestrationV2Run,
  snapshot: Inventory.InventoryThreadSnapshot,
): boolean {
  return (
    (run.status === "starting" || (run.status === "queued" && run.queueHeld === true)) &&
    run.startedAt === null &&
    run.restartContinuationOfRunId === undefined &&
    !hasIncompleteWorkspacePreparation(run, snapshot) &&
    !hasProviderActivityEvidence(run, snapshot)
  );
}

export interface OriginalRunDeliveryDeps {
  readonly sql: SqlClient.SqlClient;
  readonly projections: ProjectionStore.ProjectionStoreV2["Service"];
  readonly eventSink: EventSink.EventSinkV2["Service"];
  readonly ids: IdAllocator.IdAllocatorV2["Service"];
  readonly threadCommandExecutor: Option.Option<
    ThreadCommandExecutor.ThreadCommandExecutor["Service"]
  >;
}

export type OriginalRunDeliveryResult =
  | { readonly _tag: "committed" }
  | { readonly _tag: "already_enqueued" }
  | { readonly _tag: "refused"; readonly reason: string };

/**
 * Serializes delivery of an originally-unstarted run with normal thread commands, checks Stop,
 * workspace preparation, uncertain delivery intent, exclusions, and existing outbox effects
 * inside the committing transaction on the writer connection, and uses a deterministic effect ID.
 */
export const deliverUnstartedOriginalRun = Effect.fn("StableUpdates.deliverUnstartedOriginalRun")(
  function* (
    deps: OriginalRunDeliveryDeps,
    input: {
      readonly threadId: ThreadId;
      readonly originalRunId: RunId;
      readonly resetFailed: boolean;
      readonly alreadyLocked?: boolean;
    },
  ): Effect.fn.Return<OriginalRunDeliveryResult, Inventory.StableUpdateError> {
    const { sql, projections, eventSink, ids, threadCommandExecutor } = deps;
    const { threadId, originalRunId, resetFailed, alreadyLocked = false } = input;

    const runUnderLock = Effect.gen(function* (): Effect.fn.Return<
      OriginalRunDeliveryResult,
      Inventory.StableUpdateError
    > {
      const now = yield* DateTime.now;
      const nowIso = DateTime.formatIso(now);

      const snapshot = yield* projections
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
              new Inventory.StableUpdatePersistenceError({
                operation: "read-unstarted-delivery-snapshot",
                cause,
              }),
          ),
        );
      if (snapshot === undefined) return { _tag: "refused", reason: "thread-missing" };
      if (isThreadExcludedAt(snapshot.thread, now)) {
        return { _tag: "refused", reason: "thread-excluded" };
      }

      const originalRun = snapshot.runs.find((run) => run.id === originalRunId);
      if (originalRun === undefined) return { _tag: "refused", reason: "original-run-missing" };
      if (hasIncompleteWorkspacePreparation(originalRun, snapshot)) {
        return { _tag: "refused", reason: "workspace-preparation-incomplete" };
      }
      if (
        hasCompletedRunInterrupt(snapshot, originalRun.id) ||
        originalRun.status === "interrupted" ||
        originalRun.status === "cancelled" ||
        originalRun.status === "completed" ||
        originalRun.status === "rolled_back"
      ) {
        return { _tag: "refused", reason: "run-stopped-or-terminal" };
      }
      const stopRequested = yield* restartStopRequested(
        projections.getThreadRecords,
        snapshot.thread,
        originalRun,
      ).pipe(Effect.orElseSucceed(() => true));
      if (stopRequested) {
        return { _tag: "refused", reason: "stop-requested" };
      }

      const allowedStatus =
        originalRun.status === "queued" ||
        originalRun.status === "starting" ||
        (resetFailed && originalRun.status === "failed");
      if (!allowedStatus) {
        return { _tag: "refused", reason: `run-status-${originalRun.status}` };
      }

      const attemptedDelivery = yield* DeliveryIntent.hasAttemptedDelivery(
        sql,
        originalRun.id,
      ).pipe(
        Effect.mapError(
          (cause) =>
            new Inventory.StableUpdatePersistenceError({
              operation: "check-delivery-intent",
              cause,
            }),
        ),
      );
      if (attemptedDelivery) {
        return { _tag: "refused", reason: "uncertain-delivery" };
      }

      const otherActive = snapshot.runs.some(
        (candidate) =>
          candidate.id !== originalRun.id &&
          (candidate.status === "preparing" ||
            candidate.status === "starting" ||
            candidate.status === "running" ||
            candidate.status === "waiting"),
      );
      if (otherActive) {
        return { _tag: "refused", reason: "another-run-active" };
      }

      const existingEffects = yield* sql<{ readonly effect_id: string; readonly status: string }>`
        SELECT effect_id, status
        FROM orchestration_v2_effect_outbox
        WHERE thread_id = ${threadId}
          AND effect_type = 'provider-turn.start'
          AND json_valid(payload_json)
          AND json_extract(payload_json, '$.runId') = ${originalRun.id}
      `.pipe(
        Effect.mapError(
          (cause) =>
            new Inventory.StableUpdatePersistenceError({
              operation: "list-run-turn-start-effects",
              cause,
            }),
        ),
      );
      if (existingEffects.some((row) => row.status === "pending" || row.status === "running")) {
        return { _tag: "already_enqueued" };
      }

      const deliveryOrdinal = existingEffects.length + 1;
      const commandId = CommandId.make(
        `command:stable-update-deliver:${originalRun.id}:${deliveryOrdinal}`,
      );
      const effectId = `effect:stable-update-deliver:${originalRun.id}:${deliveryOrdinal}`;

      const allocateEventId = () =>
        ids.allocate.event({ threadId, commandId }).pipe(
          Effect.mapError(
            (cause) =>
              new Inventory.StableUpdatePersistenceError({
                operation: "allocate-unstarted-delivery-event",
                cause,
              }),
          ),
        );

      const events: Array<OrchestrationV2DomainEvent> = [];
      if (originalRun.status !== "starting") {
        events.push({
          id: yield* allocateEventId(),
          type: "run.updated",
          threadId,
          runId: originalRun.id,
          ...(originalRun.rootNodeId === null ? {} : { nodeId: originalRun.rootNodeId }),
          providerInstanceId: originalRun.providerInstanceId,
          occurredAt: now,
          payload: {
            ...originalRun,
            status: "starting",
            queueHeld: false,
            queuePosition: null,
            completedAt: null,
          },
        });
      }

      if (resetFailed) {
        for (const attempt of snapshot.attempts.filter(
          (candidate) =>
            candidate.id === originalRun.activeAttemptId && candidate.status === "failed",
        )) {
          events.push({
            id: yield* allocateEventId(),
            type: "run-attempt.updated",
            threadId,
            runId: originalRun.id,
            nodeId: attempt.rootNodeId,
            providerInstanceId: originalRun.providerInstanceId,
            occurredAt: now,
            payload: { ...attempt, status: "pending", startedAt: null, completedAt: null },
          });
        }
        const rootNode = snapshot.nodes.find(
          (candidate) => candidate.id === originalRun.rootNodeId && candidate.status === "failed",
        );
        if (rootNode !== undefined) {
          events.push({
            id: yield* allocateEventId(),
            type: "node.updated",
            threadId,
            runId: originalRun.id,
            nodeId: rootNode.id,
            providerInstanceId: originalRun.providerInstanceId,
            occurredAt: now,
            payload: { ...rootNode, status: "pending", startedAt: null, completedAt: null },
          });
        }
      }

      for (const item of snapshot.turnItems) {
        if (
          item.type !== "user_message" ||
          item.runId !== originalRun.id ||
          item.messageId !== originalRun.userMessageId ||
          item.inputIntent !== "queued_turn"
        ) {
          continue;
        }
        events.push({
          id: yield* allocateEventId(),
          type: "turn-item.updated",
          threadId,
          runId: originalRun.id,
          ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
          providerInstanceId: originalRun.providerInstanceId,
          occurredAt: now,
          payload: {
            ...item,
            inputIntent: "turn_start",
            status: "completed",
            startedAt: item.startedAt ?? now,
            completedAt: now,
            updatedAt: now,
          },
        });
      }

      let txOutcome: OriginalRunDeliveryResult = { _tag: "committed" };

      // Conditional commit on the writer connection inside EventSink's transaction: rechecks run
      // state, Stop markers, uncertain delivery intent, thread exclusion/block, and outbox effects.
      const onlyIf = Effect.gen(function* () {
        const blocked = yield* sql<{ readonly thread_id: string }>`
          SELECT thread_id
          FROM mesura_stable_update_blocked_threads
          WHERE thread_id = ${threadId}
          LIMIT 1
        `;
        if (blocked.length > 0) {
          txOutcome = { _tag: "refused", reason: "session-blocked" };
          return false;
        }

        const threadRows = yield* sql<{
          readonly archived_at: string | null;
          readonly deleted_at: string | null;
          readonly settled_override: string | null;
          readonly snoozed_until: string | null;
        }>`
          SELECT
            archived_at,
            deleted_at,
            json_extract(payload_json, '$.settledOverride') AS settled_override,
            json_extract(payload_json, '$.snoozedUntil') AS snoozed_until
          FROM orchestration_v2_projection_threads
          WHERE thread_id = ${threadId}
          LIMIT 1
        `;
        const currentThread = threadRows[0];
        if (
          currentThread === undefined ||
          currentThread.archived_at !== null ||
          currentThread.deleted_at !== null ||
          currentThread.settled_override === "settled" ||
          (currentThread.snoozed_until !== null && currentThread.snoozed_until > nowIso)
        ) {
          txOutcome = { _tag: "refused", reason: "thread-excluded" };
          return false;
        }

        const runRows = yield* sql<{
          readonly status: string;
          readonly active_attempt_id: string | null;
        }>`
          SELECT
            status,
            json_extract(payload_json, '$.activeAttemptId') AS active_attempt_id
          FROM orchestration_v2_projection_runs
          WHERE run_id = ${originalRun.id}
            AND thread_id = ${threadId}
          LIMIT 1
        `;
        const currentRun = runRows[0];
        if (
          currentRun === undefined ||
          currentRun.status !== originalRun.status ||
          currentRun.active_attempt_id !== originalRun.activeAttemptId
        ) {
          txOutcome = { _tag: "refused", reason: "run-changed" };
          return false;
        }

        const stopItems = yield* sql<{ readonly present: number }>`
          SELECT 1 AS present
          FROM orchestration_v2_projection_turn_items
          WHERE thread_id = ${threadId}
            AND run_id = ${originalRun.id}
            AND type = 'run_interrupt_request'
          LIMIT 1
        `;
        if (stopItems.length > 0) {
          txOutcome = { _tag: "refused", reason: "stop-requested" };
          return false;
        }

        const activeOtherRuns = yield* sql<{ readonly present: number }>`
          SELECT 1 AS present
          FROM orchestration_v2_projection_runs
          WHERE thread_id = ${threadId}
            AND run_id != ${originalRun.id}
            AND status IN ('preparing', 'starting', 'running', 'waiting')
          LIMIT 1
        `;
        if (activeOtherRuns.length > 0) {
          txOutcome = { _tag: "refused", reason: "another-run-active" };
          return false;
        }

        if (yield* DeliveryIntent.hasAttemptedDelivery(sql, originalRun.id, true)) {
          txOutcome = { _tag: "refused", reason: "uncertain-delivery" };
          return false;
        }

        const liveStarts = yield* sql<{ readonly present: number }>`
          SELECT 1 AS present
          FROM orchestration_v2_effect_outbox
          WHERE thread_id = ${threadId}
            AND effect_type = 'provider-turn.start'
            AND status IN ('pending', 'running')
            AND json_valid(payload_json)
            AND json_extract(payload_json, '$.runId') = ${originalRun.id}
          LIMIT 1
        `;
        if (liveStarts.length > 0) {
          txOutcome = { _tag: "already_enqueued" };
          return false;
        }

        const existingEffect = yield* sql<{ readonly present: number }>`
          SELECT 1 AS present
          FROM orchestration_v2_effect_outbox
          WHERE effect_id = ${effectId}
          LIMIT 1
        `;
        if (existingEffect.length > 0) {
          txOutcome = { _tag: "already_enqueued" };
          return false;
        }

        return true;
      }).pipe(
        Effect.catchCause(() => {
          txOutcome = { _tag: "refused", reason: "check-failed" };
          return Effect.succeed(false);
        }),
      );

      yield* eventSink
        .writeWithEffects({
          commandId,
          onlyIf,
          events,
          effects: [
            {
              id: effectId,
              commandId,
              threadId,
              request: { type: "provider-turn.start", runId: originalRun.id },
            },
          ],
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new Inventory.StableUpdatePersistenceError({
                operation: "enqueue-unstarted-delivery",
                cause,
              }),
          ),
        );

      return txOutcome;
    });

    return !alreadyLocked && Option.isSome(threadCommandExecutor)
      ? yield* threadCommandExecutor.value.withLock(threadId, runUnderLock)
      : yield* runUnderLock;
  },
);
