import { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2InternalCommand,
  OrchestrationV2ServerCommand,
} from "@t3tools/contracts/orchestrationV2";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

type AdmissionCommand = OrchestrationV2ServerCommand | OrchestrationV2InternalCommand;

const EXECUTION_START_COMMAND_TYPES: ReadonlySet<AdmissionCommand["type"]> = new Set([
  "message.dispatch",
  "delegated_task.request",
  "delegated_task.remote.request",
  "queue.resume",
  "queued-run.start",
  "queued-message.promote-to-steer",
  "prepared-run.retry",
  "thread.guest-message.submit",
  "provider.switch",
]);

export const CUT_HELD_EFFECT_TYPES = [
  "provider-turn.start",
  "provider-turn.restart",
  "provider-runtime.continue",
] as const;

export function isExecutionStartCommand(command: AdmissionCommand): boolean {
  if (EXECUTION_START_COMMAND_TYPES.has(command.type)) return true;
  if (command.type === "thread.create") return command.initialMessage !== undefined;
  if (command.type === "thread.metadata.update") return command.continuation !== undefined;
  if (command.type === "thread.pull-request-watch.sync") return command.wake !== undefined;
  return false;
}

/**
 * SQL predicate identifying an outbox effect currently held by an active stable-update cut
 * (`cut`, or `draining` before its deadline) or a blocked thread.
 */
export function outboxEffectHeldByStableUpdate(
  sql: SqlClient.SqlClient,
  alias: "candidate" | "active",
  nowIso: string,
) {
  const effectType = alias === "candidate" ? sql`candidate.effect_type` : sql`active.effect_type`;
  const threadId = alias === "candidate" ? sql`candidate.thread_id` : sql`active.thread_id`;
  return sql`(
    ${effectType} IN ${sql.in(CUT_HELD_EFFECT_TYPES)}
    AND (
      EXISTS (
        SELECT 1
        FROM mesura_stable_update_attempts AS cut
        WHERE cut.status = 'cut'
           OR (cut.status = 'draining' AND cut.deadline_at > ${nowIso})
      )
      OR EXISTS (
        SELECT 1
        FROM mesura_stable_update_blocked_threads AS blocked
        WHERE blocked.thread_id = ${threadId}
      )
    )
  )`;
}

export interface OutboxHoldState {
  readonly hasCut: boolean;
  readonly drainingDeadlineAt: string | null;
  readonly hasBlockedThreads: boolean;
}

/**
 * Single indexed lookup summarizing whether any stable-update cut, active drain deadline, or
 * thread block currently affects `EffectOutbox.nextClaimableAt`. When none are active,
 * `nextClaimableAt` runs the unmodified indexed `MIN(candidate.available_at)` query.
 */
export const readOutboxHoldState = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  nowIso: string,
) {
  const rows = yield* sql<{
    readonly has_cut: number;
    readonly draining_deadline_at: string | null;
    readonly has_blocked: number;
  }>`
    SELECT
      EXISTS (
        SELECT 1
        FROM mesura_stable_update_attempts
        WHERE status = 'cut'
      ) AS has_cut,
      (
        SELECT MIN(deadline_at)
        FROM mesura_stable_update_attempts
        WHERE status = 'draining' AND deadline_at > ${nowIso}
      ) AS draining_deadline_at,
      EXISTS (
        SELECT 1
        FROM mesura_stable_update_blocked_threads
      ) AS has_blocked
  `.pipe(NodeSqliteClient.readOnly, Effect.withTracerEnabled(false));
  const row = rows[0];
  return {
    hasCut: row?.has_cut === 1,
    drainingDeadlineAt: row?.draining_deadline_at ?? null,
    hasBlockedThreads: row?.has_blocked === 1,
  } satisfies OutboxHoldState;
});

export interface StableUpdateAttemptRef {
  readonly environmentId: string;
  readonly updateId: string;
}

export interface ExecutionAdmissionRefusal {
  readonly reason: string;
  readonly attempt?: StableUpdateAttemptRef;
}

/**
 * Returns the active cut attempt currently closing new work admission, if any.
 * Pure read: does not mutate draining attempts past their deadline, so deadline reconciliation
 * still observes `status = 'draining'` and persists the live blockers that caused deferral.
 */
const readActiveCutAttemptQuery = (
  sql: SqlClient.SqlClient,
  now: DateTime.DateTime,
  inTx: boolean,
) => {
  const nowIso = DateTime.formatIso(DateTime.toUtc(now));
  const query = sql<{ readonly environment_id: string; readonly update_id: string }>`
    SELECT environment_id, update_id
    FROM mesura_stable_update_attempts
    WHERE status = 'cut'
       OR (status = 'draining' AND deadline_at > ${nowIso})
    LIMIT 1
  `;
  return (inTx ? query : query.pipe(NodeSqliteClient.readOnly)).pipe(
    Effect.map((rows): StableUpdateAttemptRef | undefined => {
      const row = rows[0];
      return row === undefined
        ? undefined
        : { environmentId: row.environment_id, updateId: row.update_id };
    }),
  );
};

export const isCutAdmissionClosed = Effect.fn("StableUpdateAdmission.isCutAdmissionClosed")(
  function* (sql: SqlClient.SqlClient, now: DateTime.DateTime) {
    return (yield* readActiveCutAttemptQuery(sql, now, false)) !== undefined;
  },
);

/** Writer-connection check for use inside an active committing transaction. */
export const isCutAdmissionClosedInTx = Effect.fn("StableUpdateAdmission.isCutAdmissionClosedInTx")(
  function* (sql: SqlClient.SqlClient, now: DateTime.DateTime) {
    return (yield* readActiveCutAttemptQuery(sql, now, true)) !== undefined;
  },
);

const readThreadBlockQuery = (sql: SqlClient.SqlClient, threadId: ThreadId, inTx: boolean) => {
  const query = sql<{
    readonly environment_id: string;
    readonly update_id: string;
    readonly reason: string;
  }>`
    SELECT environment_id, update_id, reason
    FROM mesura_stable_update_blocked_threads
    WHERE thread_id = ${threadId}
    LIMIT 1
  `;
  return (inTx ? query : query.pipe(NodeSqliteClient.readOnly)).pipe(
    Effect.map((rows) => {
      const row = rows[0];
      return row === undefined
        ? undefined
        : {
            reason: row.reason,
            attempt: {
              environmentId: row.environment_id,
              updateId: row.update_id,
            } satisfies StableUpdateAttemptRef,
          };
    }),
  );
};

export const readThreadBlockReason = Effect.fn("StableUpdateAdmission.readThreadBlockReason")(
  function* (sql: SqlClient.SqlClient, threadId: ThreadId) {
    return (yield* readThreadBlockQuery(sql, threadId, false))?.reason;
  },
);

/** Writer-connection thread block check for use inside an active committing transaction. */
export const readThreadBlockReasonInTx = Effect.fn(
  "StableUpdateAdmission.readThreadBlockReasonInTx",
)(function* (sql: SqlClient.SqlClient, threadId: ThreadId) {
  return (yield* readThreadBlockQuery(sql, threadId, true))?.reason;
});

/**
 * Checks whether a command or queued run for `threadId` must be refused due to either an
 * active stable-update cut or an unconfirmed previous provider process exit, returning both
 * the human-readable refusal reason and the exact originating attempt key.
 */
export const checkExecutionAdmissionDetailed = Effect.fn(
  "StableUpdateAdmission.checkExecutionAdmissionDetailed",
)(function* (sql: SqlClient.SqlClient, threadId: ThreadId, now: DateTime.DateTime) {
  const block = yield* readThreadBlockQuery(sql, threadId, false);
  if (block !== undefined) {
    return {
      reason: `Session is blocked because the previous provider process exit is unconfirmed (${block.reason}).`,
      attempt: block.attempt,
    } satisfies ExecutionAdmissionRefusal;
  }
  const activeCut = yield* readActiveCutAttemptQuery(sql, now, false);
  if (activeCut !== undefined) {
    return {
      reason: "A stable update cut is in progress; new executions are temporarily paused.",
      attempt: activeCut,
    } satisfies ExecutionAdmissionRefusal;
  }
  return undefined;
});

/** Writer-connection detailed admission check for use inside a committing transaction. */
export const checkExecutionAdmissionDetailedInTx = Effect.fn(
  "StableUpdateAdmission.checkExecutionAdmissionDetailedInTx",
)(function* (sql: SqlClient.SqlClient, threadId: ThreadId, now: DateTime.DateTime) {
  const block = yield* readThreadBlockQuery(sql, threadId, true);
  if (block !== undefined) {
    return {
      reason: `Session is blocked because the previous provider process exit is unconfirmed (${block.reason}).`,
      attempt: block.attempt,
    } satisfies ExecutionAdmissionRefusal;
  }
  const activeCut = yield* readActiveCutAttemptQuery(sql, now, true);
  if (activeCut !== undefined) {
    return {
      reason: "A stable update cut is in progress; new executions are temporarily paused.",
      attempt: activeCut,
    } satisfies ExecutionAdmissionRefusal;
  }
  return undefined;
});

/**
 * Checks whether a command or queued run for `threadId` must be refused due to either an
 * active stable-update cut or an unconfirmed previous provider process exit.
 * Returns a human-readable refusal reason or undefined when admitted.
 */
export const checkExecutionAdmission = Effect.fn("StableUpdateAdmission.checkExecutionAdmission")(
  function* (sql: SqlClient.SqlClient, threadId: ThreadId, now: DateTime.DateTime) {
    return (yield* checkExecutionAdmissionDetailed(sql, threadId, now))?.reason;
  },
);

/** Writer-connection admission check for use inside a committing transaction. */
export const checkExecutionAdmissionInTx = Effect.fn(
  "StableUpdateAdmission.checkExecutionAdmissionInTx",
)(function* (sql: SqlClient.SqlClient, threadId: ThreadId, now: DateTime.DateTime) {
  return (yield* checkExecutionAdmissionDetailedInTx(sql, threadId, now))?.reason;
});

export interface DeferredQueueWake {
  readonly threadId: ThreadId;
  readonly failedRunId?: RunId;
  readonly endedRunId?: RunId;
  readonly attempt?: StableUpdateAttemptRef;
}

export interface DeferredQueueWakeEntry extends DeferredQueueWake {
  readonly createdAt: string;
}

/**
 * Persists a deferred run-end queue wakeup tied to the exact originating attempt so cancelling,
 * expiring, or recovering a cut runs normal queue selection with accurate attempt attribution.
 */
export const recordDeferredQueueWake = Effect.fn("StableUpdateAdmission.recordDeferredQueueWake")(
  function* (sql: SqlClient.SqlClient, wake: DeferredQueueWake, now: DateTime.DateTime) {
    const nowIso = DateTime.formatIso(DateTime.toUtc(now));
    yield* sql`
      INSERT INTO mesura_stable_update_deferred_queue_wakes (
        thread_id,
        failed_run_id,
        ended_run_id,
        environment_id,
        update_id,
        created_at
      )
      VALUES (
        ${wake.threadId},
        ${wake.failedRunId ?? null},
        ${wake.endedRunId ?? null},
        ${wake.attempt?.environmentId ?? null},
        ${wake.attempt?.updateId ?? null},
        ${nowIso}
      )
      ON CONFLICT (thread_id) DO UPDATE SET
        failed_run_id = COALESCE(excluded.failed_run_id, mesura_stable_update_deferred_queue_wakes.failed_run_id),
        ended_run_id = COALESCE(excluded.ended_run_id, mesura_stable_update_deferred_queue_wakes.ended_run_id),
        environment_id = CASE
          WHEN excluded.environment_id IS NOT NULL AND excluded.update_id IS NOT NULL
            THEN excluded.environment_id
          ELSE mesura_stable_update_deferred_queue_wakes.environment_id
        END,
        update_id = CASE
          WHEN excluded.environment_id IS NOT NULL AND excluded.update_id IS NOT NULL
            THEN excluded.update_id
          ELSE mesura_stable_update_deferred_queue_wakes.update_id
        END,
        created_at = excluded.created_at
    `;
  },
);

/** Lists pending deferred queue wakes without deleting them so an interruption cannot lose entries. */
export const listDeferredQueueWakes = Effect.fn("StableUpdateAdmission.listDeferredQueueWakes")(
  function* (sql: SqlClient.SqlClient) {
    const rows = yield* sql<{
      readonly thread_id: string;
      readonly failed_run_id: string | null;
      readonly ended_run_id: string | null;
      readonly environment_id: string | null;
      readonly update_id: string | null;
      readonly created_at: string;
    }>`
      SELECT thread_id, failed_run_id, ended_run_id, environment_id, update_id, created_at
      FROM mesura_stable_update_deferred_queue_wakes
      ORDER BY created_at ASC, thread_id ASC
    `.pipe(NodeSqliteClient.readOnly);
    return rows.map((row) => ({
      threadId: ThreadId.make(row.thread_id),
      ...(row.failed_run_id === null ? {} : { failedRunId: RunId.make(row.failed_run_id) }),
      ...(row.ended_run_id === null ? {} : { endedRunId: RunId.make(row.ended_run_id) }),
      ...(row.environment_id !== null && row.update_id !== null
        ? {
            attempt: {
              environmentId: row.environment_id,
              updateId: row.update_id,
            } satisfies StableUpdateAttemptRef,
          }
        : {}),
      createdAt: row.created_at,
    }));
  },
);

/** Removes one deferred queue wake after normal queue selection ran, only if the row is unchanged. */
export const acknowledgeDeferredQueueWake = Effect.fn(
  "StableUpdateAdmission.acknowledgeDeferredQueueWake",
)(function* (sql: SqlClient.SqlClient, entry: DeferredQueueWakeEntry) {
  yield* sql`
    DELETE FROM mesura_stable_update_deferred_queue_wakes
    WHERE thread_id = ${entry.threadId}
      AND created_at = ${entry.createdAt}
      AND failed_run_id IS ${entry.failedRunId ?? null}
      AND ended_run_id IS ${entry.endedRunId ?? null}
      AND environment_id IS ${entry.attempt?.environmentId ?? null}
      AND update_id IS ${entry.attempt?.updateId ?? null}
  `;
});

/**
 * Links a deferred follow-up to its exact `recovering` attempt in the promotion writer transaction.
 * Without this atomic link, a second crash before worker claim rewinds and strands it in a held queue.
 */
export const recordRecoveringDeferredFollowUpInTx = Effect.fn(
  "StableUpdateAdmission.recordRecoveringDeferredFollowUpInTx",
)(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly attempt: StableUpdateAttemptRef;
    readonly threadId: ThreadId;
    readonly runId: RunId;
    readonly now: DateTime.DateTime;
  },
) {
  const nowIso = DateTime.formatIso(DateTime.toUtc(input.now));
  yield* sql`
    INSERT INTO mesura_stable_update_turns (
      environment_id,
      update_id,
      thread_id,
      original_run_id,
      provider_session_id,
      continuation_run_id,
      outcome,
      blocked_reason,
      intervention_reason,
      originally_unstarted,
      auto_deliver_original,
      updated_at
    )
    SELECT
      environment_id,
      update_id,
      ${input.threadId},
      ${input.runId},
      NULL,
      NULL,
      'pending',
      NULL,
      NULL,
      1,
      1,
      ${nowIso}
    FROM mesura_stable_update_attempts
    WHERE environment_id = ${input.attempt.environmentId}
      AND update_id = ${input.attempt.updateId}
      AND status = 'recovering'
    ON CONFLICT (environment_id, update_id, thread_id, original_run_id) DO NOTHING
  `;
});

export const isScheduledGatePassed = Effect.fn("StableUpdateAdmission.isScheduledGatePassed")(
  function* (sql: SqlClient.SqlClient, taskId: string, slotAtIso: string) {
    const rows = yield* sql<{ readonly present: number }>`
      SELECT 1 AS present
      FROM mesura_stable_update_scheduled_gates
      WHERE task_id = ${taskId}
        AND slot_at = ${slotAtIso}
        AND state = 'gate_passed'
      LIMIT 1
    `.pipe(NodeSqliteClient.readOnly);
    return rows.length > 0;
  },
);

export const markScheduledGateRunning = Effect.fn("StableUpdateAdmission.markScheduledGateRunning")(
  function* (
    sql: SqlClient.SqlClient,
    input: {
      readonly taskId: string;
      readonly slotAtIso: string;
      readonly threadId: string | null;
      readonly now: DateTime.DateTime;
    },
  ) {
    const nowIso = DateTime.formatIso(DateTime.toUtc(input.now));
    yield* sql`
      INSERT INTO mesura_stable_update_scheduled_gates (
        task_id,
        slot_at,
        thread_id,
        state,
        updated_at
      )
      VALUES (
        ${input.taskId},
        ${input.slotAtIso},
        ${input.threadId},
        'running_gate',
        ${nowIso}
      )
      ON CONFLICT (task_id, slot_at) DO UPDATE SET
        thread_id = excluded.thread_id,
        state = 'running_gate',
        updated_at = excluded.updated_at
    `;
  },
);

export const markScheduledGatePassed = Effect.fn("StableUpdateAdmission.markScheduledGatePassed")(
  function* (
    sql: SqlClient.SqlClient,
    input: {
      readonly taskId: string;
      readonly slotAtIso: string;
      readonly now: DateTime.DateTime;
    },
  ) {
    const nowIso = DateTime.formatIso(DateTime.toUtc(input.now));
    yield* sql`
      UPDATE mesura_stable_update_scheduled_gates
      SET state = 'gate_passed', updated_at = ${nowIso}
      WHERE task_id = ${input.taskId}
        AND slot_at = ${input.slotAtIso}
    `;
  },
);

export const clearScheduledGate = Effect.fn("StableUpdateAdmission.clearScheduledGate")(function* (
  sql: SqlClient.SqlClient,
  taskId: string,
  slotAtIso: string,
) {
  yield* sql`
    DELETE FROM mesura_stable_update_scheduled_gates
    WHERE task_id = ${taskId}
      AND slot_at = ${slotAtIso}
  `;
});

export const listRunningScheduledGateBlockers = Effect.fn(
  "StableUpdateAdmission.listRunningScheduledGateBlockers",
)(function* (sql: SqlClient.SqlClient, inTx = false) {
  const query = sql<{ readonly task_id: string; readonly thread_id: string | null }>`
    SELECT task_id, thread_id
    FROM mesura_stable_update_scheduled_gates
    WHERE state = 'running_gate'
  `;
  const rows = yield* inTx ? query : query.pipe(NodeSqliteClient.readOnly);
  return rows.map((row) => ({
    kind: "uncertain-operation" as const,
    threadId: ThreadId.make(row.thread_id ?? `scheduled-task:${row.task_id}`),
  }));
});
