import { RunId, type RunAttemptId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

/**
 * Durable prompt-delivery intent recorded immediately before invoking a provider start/resume
 * call. Distinguishes an unclaimed start (no row), a confirmed refusal before the provider read
 * the prompt (`confirmed_refused`), and an attempted delivery whose outcome is unknown if the
 * server died before recording provider turn activity (`sending` or `accepted`).
 */
export const recordDeliverySending = Effect.fn("StableUpdates.recordDeliverySending")(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly runId: RunId;
    readonly attemptId: RunAttemptId;
    readonly threadId: ThreadId;
  },
) {
  const nowIso = DateTime.formatIso(yield* DateTime.now);
  yield* sql`
    INSERT INTO mesura_stable_update_delivery_intents (
      run_id,
      attempt_id,
      thread_id,
      status,
      updated_at
    )
    VALUES (
      ${input.runId},
      ${input.attemptId},
      ${input.threadId},
      'sending',
      ${nowIso}
    )
    ON CONFLICT (run_id, attempt_id) DO UPDATE SET
      status = 'sending',
      updated_at = excluded.updated_at
  `;
});

export const recordDeliveryConfirmedRefused = Effect.fn(
  "StableUpdates.recordDeliveryConfirmedRefused",
)(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly runId: RunId;
    readonly attemptId: RunAttemptId;
  },
) {
  const nowIso = DateTime.formatIso(yield* DateTime.now);
  yield* sql`
    UPDATE mesura_stable_update_delivery_intents
    SET status = 'confirmed_refused', updated_at = ${nowIso}
    WHERE run_id = ${input.runId}
      AND attempt_id = ${input.attemptId}
      AND status = 'sending'
  `;
});

export const recordDeliveryAccepted = Effect.fn("StableUpdates.recordDeliveryAccepted")(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly runId: RunId;
    readonly attemptId: RunAttemptId;
  },
) {
  const nowIso = DateTime.formatIso(yield* DateTime.now);
  yield* sql`
    UPDATE mesura_stable_update_delivery_intents
    SET status = 'accepted', updated_at = ${nowIso}
    WHERE run_id = ${input.runId}
      AND attempt_id = ${input.attemptId}
      AND status = 'sending'
  `;
});

/**
 * True when any attempt of `runId` reached the provider send boundary without a confirmed
 * pre-prompt refusal. Caller must combine this with absence of confirmed provider turn activity
 * to decide whether delivery is uncertain.
 */
export const hasAttemptedDelivery = Effect.fn("StableUpdates.hasAttemptedDelivery")(function* (
  sql: SqlClient.SqlClient,
  runId: RunId,
  inTx = false,
) {
  const query = sql<{ readonly present: number }>`
    SELECT 1 AS present
    FROM mesura_stable_update_delivery_intents
    WHERE run_id = ${runId}
      AND status IN ('sending', 'accepted')
    LIMIT 1
  `;
  const rows = yield* inTx ? query : query.pipe(NodeSqliteClient.readOnly);
  return rows.length > 0;
});

export const listAttemptedDeliveryRunIds = Effect.fn("StableUpdates.listAttemptedDeliveryRunIds")(
  function* (sql: SqlClient.SqlClient, runIds: ReadonlyArray<RunId>, inTx = false) {
    if (runIds.length === 0) return new Set<RunId>();
    const query = sql<{ readonly run_id: string }>`
      SELECT DISTINCT run_id
      FROM mesura_stable_update_delivery_intents
      WHERE run_id IN ${sql.in(runIds)}
        AND status IN ('sending', 'accepted')
    `;
    const rows = yield* inTx ? query : query.pipe(NodeSqliteClient.readOnly);
    return new Set(rows.map((row) => RunId.make(row.run_id)));
  },
);
