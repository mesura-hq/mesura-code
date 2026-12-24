import { ProviderSessionId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  isDeliveredProviderTurn,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2TurnItem,
  type OrchestrationV2AppThread,
} from "@t3tools/contracts/orchestrationV2";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

import { latestRestartContinuation } from "../orchestration-v2/RestartBackgroundNote.ts";
import { CUT_HELD_EFFECT_TYPES } from "./admission.ts";

const ProcessIdentitySchema = Schema.Struct({
  pid: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })),
  startTime: Schema.String,
});
export type ProcessIdentity = typeof ProcessIdentitySchema.Type;

const PreviousProviderProcessSchema = Schema.Struct({
  owner: ProcessIdentitySchema,
  process: ProcessIdentitySchema,
  sessionIds: Schema.Array(ProviderSessionId),
});
export type PreviousProviderProcess = typeof PreviousProviderProcessSchema.Type;

const SessionRosterEntrySchema = Schema.Struct({
  sessionId: ProviderSessionId,
  threadIds: Schema.Array(ThreadId),
});
export type SessionRosterEntry = typeof SessionRosterEntrySchema.Type;

export type ObserveProcess = (pid: number) => Effect.Effect<ProcessIdentity | "exited" | "unknown">;

export interface StableUpdateAttemptKey {
  readonly environmentId: string;
  readonly updateId: string;
}

const StableUpdateBlockerKind = Schema.Literals([
  "approval",
  "secret",
  "uncertain-operation",
  "unrecoverable-session",
]);

const StableUpdateBlockerSchema = Schema.Struct({
  kind: StableUpdateBlockerKind,
  threadId: ThreadId,
});
export type StableUpdateBlocker = typeof StableUpdateBlockerSchema.Type;

const StableUpdateTurnOutcome = Schema.Literals([
  "pending",
  "resumed",
  "completed",
  "stopped",
  "skipped",
]);
type StableUpdateTurnOutcome = typeof StableUpdateTurnOutcome.Type;

interface StableUpdateInventoryEntry {
  readonly threadId: ThreadId;
  readonly originalRunId: RunId;
  readonly continuationRunId?: RunId;
  readonly outcome: StableUpdateTurnOutcome;
}

const StableUpdateAttemptStatus = Schema.Literals([
  "draining",
  "deferred",
  "cancelled",
  "cut",
  "recovering",
]);
export type StableUpdateAttemptStatus = typeof StableUpdateAttemptStatus.Type;

export interface StableUpdateInventory {
  readonly environmentId: string;
  readonly updateId: string;
  readonly packageId: string;
  readonly status: StableUpdateAttemptStatus;
  readonly blockers: ReadonlyArray<StableUpdateBlocker>;
  readonly turns: ReadonlyArray<StableUpdateInventoryEntry>;
}

export class StableUpdatePersistenceError extends Schema.TaggedError<StableUpdatePersistenceError>()(
  "StableUpdatePersistenceError",
  {
    operation: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Stable update persistence failed during ${this.operation}.`;
  }
}

export class StableUpdateNotFoundError extends Schema.TaggedError<StableUpdateNotFoundError>()(
  "StableUpdateNotFoundError",
  {
    environmentId: Schema.String,
    updateId: Schema.String,
  },
) {
  override get message(): string {
    return `No stable update attempt exists for ${this.environmentId}/${this.updateId}.`;
  }
}

export class StableUpdateBlockedError extends Schema.TaggedError<StableUpdateBlockedError>()(
  "StableUpdateBlockedError",
  {
    environmentId: Schema.String,
    updateId: Schema.String,
    blockerCount: Schema.Int,
  },
) {
  override get message(): string {
    return `Stable update ${this.environmentId}/${this.updateId} cannot cut while ${this.blockerCount} blocker(s) remain unresolved.`;
  }
}

export class StableUpdateInvalidStateError extends Schema.TaggedError<StableUpdateInvalidStateError>()(
  "StableUpdateInvalidStateError",
  {
    environmentId: Schema.String,
    updateId: Schema.String,
    status: StableUpdateAttemptStatus,
    operation: Schema.String,
    reason: Schema.optional(Schema.String),
  },
) {
  override get message(): string {
    const suffix = this.reason === undefined ? "" : ` (${this.reason})`;
    return `Stable update ${this.environmentId}/${this.updateId} cannot run ${this.operation} while in status ${this.status}${suffix}.`;
  }
}

export class StableUpdateRetryRefusedError extends Schema.TaggedError<StableUpdateRetryRefusedError>()(
  "StableUpdateRetryRefusedError",
  {
    environmentId: Schema.String,
    updateId: Schema.String,
    threadId: ThreadId,
    originalRunId: RunId,
    reason: Schema.String,
  },
) {
  override get message(): string {
    return `Stable update retry refused for thread ${this.threadId} run ${this.originalRunId}: ${this.reason}.`;
  }
}

const StableUpdateErrorSchema = Schema.Union([
  StableUpdatePersistenceError,
  StableUpdateNotFoundError,
  StableUpdateBlockedError,
  StableUpdateInvalidStateError,
  StableUpdateRetryRefusedError,
]);
export type StableUpdateError = typeof StableUpdateErrorSchema.Type;
export const isStableUpdatePersistenceError = Schema.is(StableUpdatePersistenceError);
export const isStableUpdateError = Schema.is(StableUpdateErrorSchema);

export interface StableUpdateLifecycle {
  readonly begin: (
    input: StableUpdateAttemptKey & { readonly packageId: string },
  ) => Effect.Effect<void, StableUpdateError>;
  readonly read: (
    key: StableUpdateAttemptKey,
  ) => Effect.Effect<StableUpdateInventory, StableUpdateError>;
  readonly cancel: (key: StableUpdateAttemptKey) => Effect.Effect<void, StableUpdateError>;
  readonly sealCut: (
    key: StableUpdateAttemptKey,
    processes?: ReadonlyArray<PreviousProviderProcess>,
  ) => Effect.Effect<void, StableUpdateError>;
  readonly recover: (
    key: StableUpdateAttemptKey,
    observe?: ObserveProcess,
  ) => Effect.Effect<void, StableUpdateError>;
  readonly retryTurn: (
    key: StableUpdateAttemptKey,
    entry: Pick<StableUpdateInventoryEntry, "threadId" | "originalRunId">,
  ) => Effect.Effect<void, StableUpdateError>;
}

const BlockersJson = Schema.fromJsonString(Schema.Array(StableUpdateBlockerSchema));
const ProcessesJson = Schema.fromJsonString(Schema.Array(PreviousProviderProcessSchema));
const SessionRosterJson = Schema.fromJsonString(Schema.Array(SessionRosterEntrySchema));
const decodeBlockersJson = Schema.decodeUnknownEffect(BlockersJson);
const encodeBlockersJson = Schema.encodeSync(BlockersJson);
const decodeProcessesJson = Schema.decodeUnknownEffect(ProcessesJson);
const encodeProcessesJson = Schema.encodeSync(ProcessesJson);
const decodeSessionRosterJson = Schema.decodeUnknownEffect(SessionRosterJson);
const encodeSessionRosterJson = Schema.encodeSync(SessionRosterJson);
const decodeStatus = Schema.decodeUnknownEffect(StableUpdateAttemptStatus);
const decodeOutcome = Schema.decodeUnknownEffect(StableUpdateTurnOutcome);

interface AttemptRow {
  readonly environment_id: string;
  readonly update_id: string;
  readonly package_id: string;
  readonly status: string;
  readonly started_at: string;
  readonly deadline_at: string;
  readonly updated_at: string;
  readonly blockers_json: string;
  readonly processes_json: string;
  readonly session_roster_json: string;
}

interface TurnRow {
  readonly environment_id: string;
  readonly update_id: string;
  readonly thread_id: string;
  readonly original_run_id: string;
  readonly provider_session_id: string | null;
  readonly continuation_run_id: string | null;
  readonly outcome: string;
  readonly blocked_reason: string | null;
  readonly intervention_reason: string | null;
  readonly originally_unstarted: number;
  readonly auto_deliver_original: number;
  readonly updated_at: string;
}

export interface StoredAttempt {
  readonly environmentId: string;
  readonly updateId: string;
  readonly packageId: string;
  readonly status: StableUpdateAttemptStatus;
  readonly startedAt: string;
  readonly deadlineAt: string;
  readonly updatedAt: string;
  readonly blockers: ReadonlyArray<StableUpdateBlocker>;
  readonly processes: ReadonlyArray<PreviousProviderProcess>;
  readonly sessionRoster: ReadonlyArray<SessionRosterEntry>;
}

export interface StoredTurn {
  readonly threadId: ThreadId;
  readonly originalRunId: RunId;
  readonly providerSessionId: ProviderSessionId | null;
  readonly continuationRunId: RunId | null;
  readonly outcome: StableUpdateTurnOutcome;
  readonly blockedReason: string | null;
  readonly interventionReason: string | null;
  readonly originallyUnstarted: boolean;
  readonly autoDeliverOriginal: boolean;
}

export interface InventoryThreadSnapshot {
  readonly thread: OrchestrationV2AppThread;
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly attempts: ReadonlyArray<OrchestrationV2RunAttempt>;
  readonly nodes: ReadonlyArray<OrchestrationV2ExecutionNode>;
  readonly providerThreads: ReadonlyArray<OrchestrationV2ProviderThread>;
  readonly providerSessions: ReadonlyArray<OrchestrationV2ProviderSession>;
  readonly providerTurns: ReadonlyArray<OrchestrationV2ProviderTurn>;
  readonly runtimeRequests: ReadonlyArray<OrchestrationV2RuntimeRequest>;
  readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
}

const mapSqlError = (operation: string) => (cause: unknown) =>
  new StableUpdatePersistenceError({ operation, cause });

export function canonicalizeBlockers(
  blockers: ReadonlyArray<StableUpdateBlocker>,
): ReadonlyArray<StableUpdateBlocker> {
  const seen = new Map<string, StableUpdateBlocker>();
  for (const blocker of blockers) {
    seen.set(`${blocker.threadId}\0${blocker.kind}`, {
      kind: blocker.kind,
      threadId: blocker.threadId,
    });
  }
  return [...seen.values()].toSorted(
    (left, right) =>
      left.threadId.localeCompare(right.threadId) || left.kind.localeCompare(right.kind),
  );
}

// Runs per row inside traced inventory read operations.
const decodeAttemptRow = Effect.fnUntraced(function* (row: AttemptRow) {
  const status = yield* decodeStatus(row.status);
  const blockers = yield* decodeBlockersJson(row.blockers_json);
  const processes = yield* decodeProcessesJson(row.processes_json);
  const sessionRoster = yield* decodeSessionRosterJson(row.session_roster_json);
  return {
    environmentId: row.environment_id,
    updateId: row.update_id,
    packageId: row.package_id,
    status,
    startedAt: row.started_at,
    deadlineAt: row.deadline_at,
    updatedAt: row.updated_at,
    blockers,
    processes,
    sessionRoster,
  } satisfies StoredAttempt;
});

// Runs per row inside traced inventory read operations.
const decodeTurnRow = Effect.fnUntraced(function* (row: TurnRow) {
  const outcome = yield* decodeOutcome(row.outcome);
  return {
    threadId: ThreadId.make(row.thread_id),
    originalRunId: RunId.make(row.original_run_id),
    providerSessionId:
      row.provider_session_id === null ? null : ProviderSessionId.make(row.provider_session_id),
    continuationRunId:
      row.continuation_run_id === null ? null : RunId.make(row.continuation_run_id),
    outcome,
    blockedReason: row.blocked_reason,
    interventionReason: row.intervention_reason,
    originallyUnstarted: row.originally_unstarted === 1,
    autoDeliverOriginal: row.auto_deliver_original === 1,
  } satisfies StoredTurn;
});

export const readAttempt = Effect.fn("StableUpdates.readAttempt")(function* (
  sql: SqlClient.SqlClient,
  key: StableUpdateAttemptKey,
) {
  const rows = yield* sql<AttemptRow>`
    SELECT
      environment_id,
      update_id,
      package_id,
      status,
      started_at,
      deadline_at,
      updated_at,
      blockers_json,
      processes_json,
      session_roster_json
    FROM mesura_stable_update_attempts
    WHERE environment_id = ${key.environmentId} AND update_id = ${key.updateId}
  `.pipe(NodeSqliteClient.readOnly, Effect.mapError(mapSqlError("read-attempt")));
  const row = rows[0];
  if (row === undefined) return undefined;
  return yield* decodeAttemptRow(row).pipe(Effect.mapError(mapSqlError("decode-attempt")));
});

/** Transaction-bound read on the writer connection (no readOnly routing). */
export const readAttemptInTx = Effect.fn("StableUpdates.readAttemptInTx")(function* (
  sql: SqlClient.SqlClient,
  key: StableUpdateAttemptKey,
) {
  const rows = yield* sql<AttemptRow>`
    SELECT
      environment_id,
      update_id,
      package_id,
      status,
      started_at,
      deadline_at,
      updated_at,
      blockers_json,
      processes_json,
      session_roster_json
    FROM mesura_stable_update_attempts
    WHERE environment_id = ${key.environmentId} AND update_id = ${key.updateId}
  `.pipe(Effect.mapError(mapSqlError("read-attempt-tx")));
  const row = rows[0];
  if (row === undefined) return undefined;
  return yield* decodeAttemptRow(row).pipe(Effect.mapError(mapSqlError("decode-attempt")));
});

/** Transaction-bound lookup for any other active cut (`draining` or `cut`). */
export const findOtherActiveAttemptInTx = Effect.fn("StableUpdates.findOtherActiveAttemptInTx")(
  function* (sql: SqlClient.SqlClient, key: StableUpdateAttemptKey) {
    const rows = yield* sql<AttemptRow>`
      SELECT
        environment_id,
        update_id,
        package_id,
        status,
        started_at,
        deadline_at,
        updated_at,
        blockers_json,
        processes_json,
        session_roster_json
      FROM mesura_stable_update_attempts
      WHERE status IN ('draining', 'cut')
        AND NOT (environment_id = ${key.environmentId} AND update_id = ${key.updateId})
      LIMIT 1
    `.pipe(Effect.mapError(mapSqlError("find-other-active-attempt")));
    const row = rows[0];
    if (row === undefined) return undefined;
    return yield* decodeAttemptRow(row).pipe(Effect.mapError(mapSqlError("decode-attempt")));
  },
);

export const listExpiredDrainingAttempts = Effect.fn("StableUpdates.listExpiredDrainingAttempts")(
  function* (sql: SqlClient.SqlClient, nowIso: string) {
    const rows = yield* sql<AttemptRow>`
      SELECT
        environment_id,
        update_id,
        package_id,
        status,
        started_at,
        deadline_at,
        updated_at,
        blockers_json,
        processes_json,
        session_roster_json
      FROM mesura_stable_update_attempts
      WHERE status = 'draining'
        AND deadline_at <= ${nowIso}
    `.pipe(NodeSqliteClient.readOnly, Effect.mapError(mapSqlError("list-expired-draining")));
    return yield* Effect.forEach(rows, decodeAttemptRow, { concurrency: 1 }).pipe(
      Effect.mapError(mapSqlError("decode-attempt")),
    );
  },
);

export const deferExpiredDrainingAttemptsInTx = Effect.fn(
  "StableUpdates.deferExpiredDrainingAttemptsInTx",
)(function* (sql: SqlClient.SqlClient, nowIso: string) {
  yield* sql`
    UPDATE mesura_stable_update_attempts
    SET status = 'deferred', updated_at = ${nowIso}
    WHERE status = 'draining'
      AND deadline_at <= ${nowIso}
  `.pipe(Effect.mapError(mapSqlError("defer-expired-draining")));
});

export const updateDrainingBlockersInTx = Effect.fn("StableUpdates.updateDrainingBlockersInTx")(
  function* (
    sql: SqlClient.SqlClient,
    key: StableUpdateAttemptKey,
    deadlineAtIso: string,
    blockers: ReadonlyArray<StableUpdateBlocker>,
    nowIso: string,
  ) {
    const blockersJson = encodeBlockersJson(canonicalizeBlockers(blockers));
    const updated = yield* sql<{ readonly update_id: string }>`
      UPDATE mesura_stable_update_attempts
      SET blockers_json = ${blockersJson}, updated_at = ${nowIso}
      WHERE environment_id = ${key.environmentId}
        AND update_id = ${key.updateId}
        AND status = 'draining'
        AND deadline_at = ${deadlineAtIso}
      RETURNING update_id
    `.pipe(Effect.mapError(mapSqlError("update-draining-blockers")));
    return updated.length > 0;
  },
);

export const sealDrainingAttemptInTx = Effect.fn("StableUpdates.sealDrainingAttemptInTx")(
  function* (
    sql: SqlClient.SqlClient,
    key: StableUpdateAttemptKey,
    deadlineAtIso: string,
    processes: ReadonlyArray<PreviousProviderProcess>,
    sessionRoster: ReadonlyArray<SessionRosterEntry>,
    nowIso: string,
  ) {
    const processesJson = encodeProcessesJson(processes);
    const sessionRosterJson = encodeSessionRosterJson(sessionRoster);
    const updated = yield* sql<{ readonly update_id: string }>`
      UPDATE mesura_stable_update_attempts
      SET
        status = 'cut',
        blockers_json = '[]',
        processes_json = ${processesJson},
        session_roster_json = ${sessionRosterJson},
        updated_at = ${nowIso}
      WHERE environment_id = ${key.environmentId}
        AND update_id = ${key.updateId}
        AND status = 'draining'
        AND deadline_at = ${deadlineAtIso}
      RETURNING update_id
    `.pipe(Effect.mapError(mapSqlError("seal-draining-attempt")));
    return updated.length > 0;
  },
);

export const transitionCutToRecoveringInTx = Effect.fn(
  "StableUpdates.transitionCutToRecoveringInTx",
)(function* (sql: SqlClient.SqlClient, key: StableUpdateAttemptKey, nowIso: string) {
  const updated = yield* sql<{ readonly update_id: string }>`
    UPDATE mesura_stable_update_attempts
    SET status = 'recovering', updated_at = ${nowIso}
    WHERE environment_id = ${key.environmentId}
      AND update_id = ${key.updateId}
      AND status = 'cut'
    RETURNING update_id
  `.pipe(Effect.mapError(mapSqlError("transition-cut-to-recovering")));
  return updated.length > 0;
});

export const cancelAttemptInTx = Effect.fn("StableUpdates.cancelAttemptInTx")(function* (
  sql: SqlClient.SqlClient,
  key: StableUpdateAttemptKey,
  blockers: ReadonlyArray<StableUpdateBlocker>,
  nowIso: string,
) {
  const blockersJson = encodeBlockersJson(canonicalizeBlockers(blockers));
  const updated = yield* sql<{ readonly update_id: string }>`
    UPDATE mesura_stable_update_attempts
    SET status = 'cancelled', blockers_json = ${blockersJson}, updated_at = ${nowIso}
    WHERE environment_id = ${key.environmentId}
      AND update_id = ${key.updateId}
      AND status IN ('draining', 'deferred', 'cancelled')
    RETURNING update_id
  `.pipe(Effect.mapError(mapSqlError("cancel-attempt")));
  return updated.length > 0;
});

export const findActiveCutAttempt = Effect.fn("StableUpdates.findActiveCutAttempt")(function* (
  sql: SqlClient.SqlClient,
) {
  const rows = yield* sql<AttemptRow>`
    SELECT
      environment_id,
      update_id,
      package_id,
      status,
      started_at,
      deadline_at,
      updated_at,
      blockers_json,
      processes_json,
      session_roster_json
    FROM mesura_stable_update_attempts
    WHERE status = 'cut'
    ORDER BY updated_at DESC
    LIMIT 1
  `.pipe(NodeSqliteClient.readOnly, Effect.mapError(mapSqlError("find-active-cut")));
  const row = rows[0];
  if (row === undefined) return undefined;
  return yield* decodeAttemptRow(row).pipe(Effect.mapError(mapSqlError("decode-attempt")));
});

export const findLatestActiveHostAttempt = Effect.fn("StableUpdates.findLatestActiveHostAttempt")(
  function* (sql: SqlClient.SqlClient, environmentId: string) {
    const rows = yield* sql<AttemptRow>`
      SELECT
        environment_id,
        update_id,
        package_id,
        status,
        started_at,
        deadline_at,
        updated_at,
        blockers_json,
        processes_json,
        session_roster_json
      FROM mesura_stable_update_attempts
      WHERE environment_id = ${environmentId}
        AND status IN ('draining', 'cut', 'recovering')
      ORDER BY updated_at DESC
      LIMIT 1
    `.pipe(NodeSqliteClient.readOnly, Effect.mapError(mapSqlError("find-latest-active-host")));
    const row = rows[0];
    if (row === undefined) return undefined;
    return yield* decodeAttemptRow(row).pipe(Effect.mapError(mapSqlError("decode-attempt")));
  },
);

export const findLatestRecoveringAttempt = Effect.fn("StableUpdates.findLatestRecoveringAttempt")(
  function* (sql: SqlClient.SqlClient) {
    const rows = yield* sql<AttemptRow>`
      SELECT
        environment_id,
        update_id,
        package_id,
        status,
        started_at,
        deadline_at,
        updated_at,
        blockers_json,
        processes_json,
        session_roster_json
      FROM mesura_stable_update_attempts
      WHERE status = 'recovering'
      ORDER BY updated_at DESC
      LIMIT 1
    `.pipe(NodeSqliteClient.readOnly, Effect.mapError(mapSqlError("find-recovering-attempt")));
    const row = rows[0];
    if (row === undefined) return undefined;
    return yield* decodeAttemptRow(row).pipe(Effect.mapError(mapSqlError("decode-attempt")));
  },
);

export const listBlockedThreadIds = Effect.fn("StableUpdates.listBlockedThreadIds")(function* (
  sql: SqlClient.SqlClient,
) {
  const rows = yield* sql<{ readonly thread_id: string }>`
    SELECT thread_id
    FROM mesura_stable_update_blocked_threads
  `.pipe(NodeSqliteClient.readOnly, Effect.mapError(mapSqlError("list-blocked-threads")));
  return rows.map((row) => ThreadId.make(row.thread_id));
});

export const deferAbandonedDrainingAttempts = Effect.fn(
  "StableUpdates.deferAbandonedDrainingAttempts",
)(function* (sql: SqlClient.SqlClient, nowIso: string) {
  yield* sql`
    UPDATE mesura_stable_update_attempts
    SET status = 'deferred', updated_at = ${nowIso}
    WHERE status = 'draining'
  `.pipe(Effect.mapError(mapSqlError("defer-abandoned-draining")));
});

export const upsertAttempt = Effect.fn("StableUpdates.upsertAttempt")(function* (
  sql: SqlClient.SqlClient,
  attempt: StoredAttempt,
) {
  const blockersJson = encodeBlockersJson(canonicalizeBlockers(attempt.blockers));
  const processesJson = encodeProcessesJson(attempt.processes);
  const sessionRosterJson = encodeSessionRosterJson(attempt.sessionRoster);
  yield* sql`
    INSERT INTO mesura_stable_update_attempts (
      environment_id,
      update_id,
      package_id,
      status,
      started_at,
      deadline_at,
      updated_at,
      blockers_json,
      processes_json,
      session_roster_json
    )
    VALUES (
      ${attempt.environmentId},
      ${attempt.updateId},
      ${attempt.packageId},
      ${attempt.status},
      ${attempt.startedAt},
      ${attempt.deadlineAt},
      ${attempt.updatedAt},
      ${blockersJson},
      ${processesJson},
      ${sessionRosterJson}
    )
    ON CONFLICT (environment_id, update_id) DO UPDATE SET
      package_id = excluded.package_id,
      status = excluded.status,
      started_at = excluded.started_at,
      deadline_at = excluded.deadline_at,
      updated_at = excluded.updated_at,
      blockers_json = excluded.blockers_json,
      processes_json = excluded.processes_json,
      session_roster_json = excluded.session_roster_json
  `.pipe(Effect.mapError(mapSqlError("upsert-attempt")));
});

export const deferDrainingAttemptIfMatchesDeadline = Effect.fn(
  "StableUpdates.deferDrainingAttemptIfMatchesDeadline",
)(function* (
  sql: SqlClient.SqlClient,
  key: StableUpdateAttemptKey,
  deadlineAtIso: string,
  blockers: ReadonlyArray<StableUpdateBlocker>,
  nowIso: string,
) {
  const blockersJson = encodeBlockersJson(canonicalizeBlockers(blockers));
  const updated = yield* sql<{ readonly update_id: string }>`
    UPDATE mesura_stable_update_attempts
    SET status = 'deferred', blockers_json = ${blockersJson}, updated_at = ${nowIso}
    WHERE environment_id = ${key.environmentId}
      AND update_id = ${key.updateId}
      AND status = 'draining'
      AND deadline_at = ${deadlineAtIso}
    RETURNING update_id
  `.pipe(Effect.mapError(mapSqlError("defer-attempt")));
  return updated.length > 0;
});

export const listRunningExecutionStartThreads = Effect.fn(
  "StableUpdates.listRunningExecutionStartThreads",
)(function* (sql: SqlClient.SqlClient, inTx = false) {
  const query = sql<{ readonly thread_id: string }>`
    SELECT DISTINCT thread_id
    FROM orchestration_v2_effect_outbox
    WHERE status = 'running'
      AND effect_type IN ${sql.in(CUT_HELD_EFFECT_TYPES)}
  `;
  const rows = yield* (inTx ? query : query.pipe(NodeSqliteClient.readOnly)).pipe(
    Effect.mapError(mapSqlError("list-running-execution-starts")),
  );
  return rows.map((row) => ThreadId.make(row.thread_id));
});

export const listStoredTurns = Effect.fn("StableUpdates.listStoredTurns")(function* (
  sql: SqlClient.SqlClient,
  key: StableUpdateAttemptKey,
) {
  const rows = yield* sql<TurnRow>`
    SELECT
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
    FROM mesura_stable_update_turns
    WHERE environment_id = ${key.environmentId} AND update_id = ${key.updateId}
    ORDER BY thread_id ASC, original_run_id ASC
  `.pipe(NodeSqliteClient.readOnly, Effect.mapError(mapSqlError("list-turns")));
  return yield* Effect.forEach(rows, decodeTurnRow, { concurrency: 1 }).pipe(
    Effect.mapError(mapSqlError("decode-turns")),
  );
});

export const readStoredTurn = Effect.fn("StableUpdates.readStoredTurn")(function* (
  sql: SqlClient.SqlClient,
  key: StableUpdateAttemptKey,
  threadId: ThreadId,
  originalRunId: RunId,
) {
  const rows = yield* sql<TurnRow>`
    SELECT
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
    FROM mesura_stable_update_turns
    WHERE environment_id = ${key.environmentId}
      AND update_id = ${key.updateId}
      AND thread_id = ${threadId}
      AND original_run_id = ${originalRunId}
  `.pipe(NodeSqliteClient.readOnly, Effect.mapError(mapSqlError("read-turn")));
  const row = rows[0];
  if (row === undefined) return undefined;
  return yield* decodeTurnRow(row).pipe(Effect.mapError(mapSqlError("decode-turn")));
});

export const upsertStoredTurns = Effect.fn("StableUpdates.upsertStoredTurns")(function* (
  sql: SqlClient.SqlClient,
  key: StableUpdateAttemptKey,
  turns: ReadonlyArray<StoredTurn>,
  nowIso: string,
) {
  for (const turn of turns) {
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
      VALUES (
        ${key.environmentId},
        ${key.updateId},
        ${turn.threadId},
        ${turn.originalRunId},
        ${turn.providerSessionId},
        ${turn.continuationRunId},
        ${turn.outcome},
        ${turn.blockedReason},
        ${turn.interventionReason},
        ${turn.originallyUnstarted ? 1 : 0},
        ${turn.autoDeliverOriginal ? 1 : 0},
        ${nowIso}
      )
      ON CONFLICT (environment_id, update_id, thread_id, original_run_id) DO UPDATE SET
        provider_session_id = COALESCE(excluded.provider_session_id, mesura_stable_update_turns.provider_session_id),
        continuation_run_id = COALESCE(excluded.continuation_run_id, mesura_stable_update_turns.continuation_run_id),
        outcome = excluded.outcome,
        blocked_reason = excluded.blocked_reason,
        intervention_reason = COALESCE(excluded.intervention_reason, mesura_stable_update_turns.intervention_reason),
        originally_unstarted = excluded.originally_unstarted,
        auto_deliver_original = excluded.auto_deliver_original,
        updated_at = excluded.updated_at
    `.pipe(Effect.mapError(mapSqlError("upsert-turns")));
  }
});

export const replaceBlockedThreadsForAttempt = Effect.fn(
  "StableUpdates.replaceBlockedThreadsForAttempt",
)(function* (
  sql: SqlClient.SqlClient,
  key: StableUpdateAttemptKey,
  blocked: ReadonlyArray<{
    readonly threadId: ThreadId;
    readonly providerSessionId: ProviderSessionId | null;
    readonly reason: string;
  }>,
  nowIso: string,
) {
  yield* sql
    .withTransaction(
      Effect.gen(function* () {
        yield* sql`
          DELETE FROM mesura_stable_update_blocked_threads
          WHERE environment_id = ${key.environmentId} AND update_id = ${key.updateId}
        `;
        for (const entry of blocked) {
          yield* sql`
            INSERT INTO mesura_stable_update_blocked_threads (
              thread_id,
              environment_id,
              update_id,
              provider_session_id,
              reason,
              blocked_at
            )
            VALUES (
              ${entry.threadId},
              ${key.environmentId},
              ${key.updateId},
              ${entry.providerSessionId},
              ${entry.reason},
              ${nowIso}
            )
            ON CONFLICT (thread_id) DO UPDATE SET
              environment_id = excluded.environment_id,
              update_id = excluded.update_id,
              provider_session_id = excluded.provider_session_id,
              reason = excluded.reason,
              blocked_at = excluded.blocked_at
          `;
        }
      }),
    )
    .pipe(Effect.mapError(mapSqlError("replace-blocked-threads")));
});

/**
 * Captures every session that is currently live (or explicitly named) together with ALL threads
 * associated with each session across bindings, sessions, and provider threads, independently of
 * process registration.
 */
export const captureSessionRoster = Effect.fn("StableUpdates.captureSessionRoster")(function* (
  sql: SqlClient.SqlClient,
  extraSessionIds: ReadonlyArray<ProviderSessionId> = [],
) {
  const liveRows = yield* sql<{ readonly provider_session_id: string }>`
    SELECT provider_session_id
    FROM orchestration_v2_projection_provider_sessions
    WHERE status NOT IN ('stopped', 'error')
  `.pipe(NodeSqliteClient.readOnly, Effect.mapError(mapSqlError("list-live-sessions")));
  const sessionIds = [
    ...new Set([
      ...liveRows.map((row) => ProviderSessionId.make(row.provider_session_id)),
      ...extraSessionIds,
    ]),
  ];
  if (sessionIds.length === 0) return [] as ReadonlyArray<SessionRosterEntry>;
  const bindingRows = yield* sql<{
    readonly thread_id: string;
    readonly provider_session_id: string;
  }>`
    SELECT thread_id, provider_session_id
    FROM orchestration_v2_projection_provider_session_bindings
    WHERE provider_session_id IN ${sql.in(sessionIds)}
    UNION
    SELECT thread_id, provider_session_id
    FROM orchestration_v2_projection_provider_sessions
    WHERE provider_session_id IN ${sql.in(sessionIds)} AND thread_id IS NOT NULL
    UNION
    SELECT thread_id, json_extract(payload_json, '$.providerSessionId') AS provider_session_id
    FROM orchestration_v2_projection_provider_threads
    WHERE json_valid(payload_json)
      AND json_extract(payload_json, '$.providerSessionId') IN ${sql.in(sessionIds)}
  `.pipe(NodeSqliteClient.readOnly, Effect.mapError(mapSqlError("capture-session-roster")));
  const bySession = new Map<ProviderSessionId, Set<ThreadId>>();
  for (const sessionId of sessionIds) {
    bySession.set(sessionId, new Set());
  }
  for (const row of bindingRows) {
    const sid = ProviderSessionId.make(row.provider_session_id);
    const set = bySession.get(sid) ?? new Set<ThreadId>();
    set.add(ThreadId.make(row.thread_id));
    bySession.set(sid, set);
  }
  return [...bySession.entries()]
    .map(([sessionId, threads]) => ({
      sessionId,
      threadIds: [...threads].toSorted((a, b) => a.localeCompare(b)),
    }))
    .toSorted((a, b) => a.sessionId.localeCompare(b.sessionId));
});

export const listThreadIdsForProviderSessions = Effect.fn(
  "StableUpdates.listThreadIdsForProviderSessions",
)(function* (sql: SqlClient.SqlClient, sessionIds: ReadonlyArray<ProviderSessionId>) {
  if (sessionIds.length === 0) return new Map<ThreadId, ProviderSessionId>();
  const rows = yield* sql<{
    readonly thread_id: string;
    readonly provider_session_id: string;
  }>`
    SELECT thread_id, provider_session_id
    FROM orchestration_v2_projection_provider_session_bindings
    WHERE provider_session_id IN ${sql.in(sessionIds)}
    UNION
    SELECT thread_id, provider_session_id
    FROM orchestration_v2_projection_provider_sessions
    WHERE provider_session_id IN ${sql.in(sessionIds)} AND thread_id IS NOT NULL
    UNION
    SELECT thread_id, json_extract(payload_json, '$.providerSessionId') AS provider_session_id
    FROM orchestration_v2_projection_provider_threads
    WHERE json_valid(payload_json)
      AND json_extract(payload_json, '$.providerSessionId') IN ${sql.in(sessionIds)}
  `.pipe(NodeSqliteClient.readOnly, Effect.mapError(mapSqlError("list-session-threads")));
  const result = new Map<ThreadId, ProviderSessionId>();
  for (const row of rows) {
    result.set(ThreadId.make(row.thread_id), ProviderSessionId.make(row.provider_session_id));
  }
  return result;
});

function hasRunInterruptRequest(
  turnItems: ReadonlyArray<OrchestrationV2TurnItem>,
  runId: RunId,
): boolean {
  return turnItems.some(
    (item) =>
      item.runId === runId && item.type === "run_interrupt_request" && item.status === "completed",
  );
}

const NON_PROVIDER_ACTIVITY_ITEM_TYPES = new Set([
  "error",
  "user_message",
  "run_interrupt_request",
  "run_interrupt_result",
]);

/**
 * True once the provider durably recorded any delivered provider turn for `run` (including one
 * later cancelled by shutdown). Distinguishes a known started turn from an uncertain delivery
 * where `startTurn` ran and the server died before any provider turn event was stored.
 */
export function hasRecordedProviderTurn(
  run: OrchestrationV2Run,
  attempts: ReadonlyArray<OrchestrationV2RunAttempt>,
  providerTurns: ReadonlyArray<OrchestrationV2ProviderTurn>,
): boolean {
  const attemptIds = new Set<string>(
    attempts.filter((attempt) => attempt.runId === run.id).map((attempt) => attempt.id),
  );
  if (run.activeAttemptId !== null) attemptIds.add(run.activeAttemptId);
  return providerTurns.some(
    (turn) =>
      turn.runAttemptId !== null &&
      attemptIds.has(turn.runAttemptId) &&
      isDeliveredProviderTurn(turn),
  );
}

export function hasConfirmedProviderActivity(
  run: OrchestrationV2Run,
  attempts: ReadonlyArray<OrchestrationV2RunAttempt>,
  providerTurns: ReadonlyArray<OrchestrationV2ProviderTurn>,
  turnItems: ReadonlyArray<OrchestrationV2TurnItem>,
): boolean {
  const attemptIds = new Set<string>(
    attempts.filter((attempt) => attempt.runId === run.id).map((attempt) => attempt.id),
  );
  if (run.activeAttemptId !== null) attemptIds.add(run.activeAttemptId);
  const hasActiveOrFinishedTurn = providerTurns.some(
    (turn) =>
      turn.runAttemptId !== null &&
      attemptIds.has(turn.runAttemptId) &&
      (turn.status === "running" || turn.status === "completed" || turn.status === "interrupted"),
  );
  if (hasActiveOrFinishedTurn) return true;
  return turnItems.some(
    (item) =>
      item.runId === run.id &&
      item.providerTurnId !== null &&
      !NON_PROVIDER_ACTIVITY_ITEM_TYPES.has(item.type),
  );
}

/**
 * Derives a single traceable outcome for one inventory turn from the thread's latest durable
 * projection. Enqueuing or returning from startTurn alone stays pending until provider activity
 * or a terminal result is recorded.
 */
export function deriveTurnOutcome(
  stored: StoredTurn,
  projection: InventoryThreadSnapshot | undefined,
  now: DateTime.Utc,
  attemptStatus?: StableUpdateAttemptStatus,
): {
  readonly continuationRunId?: RunId;
  readonly outcome: StableUpdateTurnOutcome;
} {
  if (projection === undefined || projection.thread.deletedAt !== null) {
    return { outcome: "skipped" };
  }
  const original = projection.runs.find((run) => run.id === stored.originalRunId);
  if (original === undefined) {
    return { outcome: "skipped" };
  }
  const latest = latestRestartContinuation(projection.runs, original);
  if (latest.id !== original.id) {
    if (
      latest.status === "interrupted" ||
      (latest.status === "cancelled" && hasRunInterruptRequest(projection.turnItems, latest.id))
    ) {
      return { continuationRunId: latest.id, outcome: "stopped" };
    }
    const confirmed = hasConfirmedProviderActivity(
      latest,
      projection.attempts,
      projection.providerTurns,
      projection.turnItems,
    );
    if (latest.status === "completed" && confirmed) {
      return { continuationRunId: latest.id, outcome: "completed" };
    }
    if ((latest.status === "running" || latest.status === "waiting") && confirmed) {
      return { continuationRunId: latest.id, outcome: "resumed" };
    }
    return { outcome: "pending" };
  }

  if (
    original.status === "interrupted" ||
    hasRunInterruptRequest(projection.turnItems, original.id)
  ) {
    return { outcome: "stopped" };
  }
  if (original.status === "completed") {
    return { outcome: "completed" };
  }
  if (stored.originallyUnstarted && attemptStatus === "recovering") {
    const confirmed = hasConfirmedProviderActivity(
      original,
      projection.attempts,
      projection.providerTurns,
      projection.turnItems,
    );
    if ((original.status === "running" || original.status === "waiting") && confirmed) {
      return { outcome: "resumed" };
    }
    if (original.status === "failed" && !confirmed) {
      return { outcome: "pending" };
    }
  }
  const { thread } = projection;
  if (
    thread.archivedAt !== null ||
    thread.settledOverride === "settled" ||
    (thread.snoozedUntil != null && DateTime.isGreaterThan(thread.snoozedUntil, now))
  ) {
    return { outcome: "skipped" };
  }
  if (original.status === "failed" || original.status === "rolled_back") {
    return { outcome: "skipped" };
  }
  return { outcome: "pending" };
}

export function resolveProviderSessionIdForRun(
  run: OrchestrationV2Run,
  projection: Pick<InventoryThreadSnapshot, "providerThreads" | "providerSessions">,
): ProviderSessionId | null {
  const providerThread = projection.providerThreads.find(
    (candidate) => candidate.id === run.providerThreadId,
  );
  if (providerThread?.providerSessionId != null) return providerThread.providerSessionId;
  const matching = projection.providerSessions.find(
    (session) => session.providerInstanceId === run.providerInstanceId,
  );
  return matching?.id ?? null;
}

export function resolveLiveProviderSessionIdForRun(
  run: OrchestrationV2Run,
  projection: Pick<InventoryThreadSnapshot, "providerThreads" | "providerSessions">,
): ProviderSessionId | null {
  const sessionId = resolveProviderSessionIdForRun(run, projection);
  if (sessionId === null) return null;
  const session = projection.providerSessions.find((candidate) => candidate.id === sessionId);
  if (session === undefined || session.status === "stopped" || session.status === "error") {
    return null;
  }
  return session.id;
}

export function isDeadlineExpired(deadlineAtIso: string, now: DateTime.Utc): boolean {
  const parsed = DateTime.make(deadlineAtIso);
  if (Option.isNone(parsed)) return false;
  return DateTime.toEpochMillis(now) >= DateTime.toEpochMillis(parsed.value);
}
