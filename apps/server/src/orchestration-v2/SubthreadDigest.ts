import type { RunAttemptId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2StoredEvent,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { truncate } from "@t3tools/shared/String";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";
import { isSpokenMessage } from "../voice/voiceProviderText.ts";
import { isSlashCommandMessage } from "./ContextHandoffDelivery.ts";
import { isDeveloperReply } from "./developerReply.ts";

const MAX_EXCHANGES = 5;
const QUESTION_LIMIT = 300;
const ANSWER_LIMIT = 500;

// A dropped prompt leaves its exchanges eligible for the next turn, even across provider switches.
function alreadyDelivered(sql: SqlClient.SqlClient): Statement.Fragment {
  return sql`EXISTS (
    SELECT 1 FROM orchestration_v2_projection_provider_turns turn
    WHERE turn.run_attempt_id = recent.attempt_id
      AND json_extract(turn.payload_json, '$.promptDropped') IS NOT 1
  )`;
}

// Record references in the event transaction. A task promoted later must not expose its
// earlier conversation. Agent prompts and delegated results keep their own delivery path.
export const indexSubthreadMessages = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  events: ReadonlyArray<OrchestrationV2StoredEvent>,
) {
  for (const { event, sequence } of events) {
    if (
      event.type === "thread.deleted" ||
      event.type === "thread.archived" ||
      (event.type === "thread.metadata-updated" && event.payload.lineage.subthread === false)
    ) {
      yield* sql`DELETE FROM mesura_subthread_messages WHERE child_id = ${event.threadId}`;
      continue;
    }
    if (event.type === "run.updated" && event.payload.completedAt !== null) {
      // Pending turns must not displace completed exchanges. A turn may own multiple
      // user messages, so resolve them through the message projection.
      const run = event.payload;
      if (run.status !== "completed") {
        yield* sql`
          DELETE FROM mesura_subthread_messages
          WHERE child_id = ${run.threadId} AND EXISTS (
            SELECT 1 FROM orchestration_v2_projection_messages prompt
            WHERE prompt.message_id = mesura_subthread_messages.message_id AND prompt.run_id = ${run.id}
          )
        `;
      } else {
        // Sorting by sequence alone lost a slow reply when five newer ones were
        // already delivered. Keep undelivered replies ahead of consumed ones.
        yield* sql`
          DELETE FROM mesura_subthread_messages WHERE message_id IN (
            SELECT recent.message_id FROM mesura_subthread_messages recent
            CROSS JOIN orchestration_v2_projection_messages prompt ON prompt.message_id = recent.message_id
            CROSS JOIN orchestration_v2_projection_runs finished ON finished.run_id = prompt.run_id
            WHERE recent.parent_id = (
              SELECT parent_id FROM mesura_subthread_messages WHERE child_id = ${run.threadId} LIMIT 1
            ) AND finished.status = 'completed'
            ORDER BY ${alreadyDelivered(sql)} ASC, recent.sequence DESC LIMIT -1 OFFSET ${MAX_EXCHANGES}
          )
        `;
      }
      continue;
    }
    if (event.type !== "message.updated") continue;
    const message = event.payload;
    if (!isDeveloperReply(message)) continue;
    if (message.runId === null || (isSlashCommandMessage(message) && !isSpokenMessage(message))) {
      // Editing a queued prompt into a command reuses its message id.
      yield* sql`DELETE FROM mesura_subthread_messages WHERE message_id = ${message.id}`;
      continue;
    }
    yield* sql`
      INSERT INTO mesura_subthread_messages (parent_id, child_id, message_id, sequence)
      SELECT json_extract(payload_json, '$.lineage.parentThreadId'), thread_id, ${message.id}, ${sequence}
      FROM orchestration_v2_projection_threads
      WHERE thread_id = ${message.threadId}
        AND deleted_at IS NULL AND archived_at IS NULL
        AND json_extract(payload_json, '$.lineage.subthread') = 1
        AND json_extract(payload_json, '$.lineage.parentThreadId') IS NOT NULL
      ON CONFLICT(message_id) DO NOTHING
    `;
  }
});

export function clearSubthreadDigest(sql: SqlClient.SqlClient, run: OrchestrationV2Run) {
  // A fresh child prompt and later queued messages remain eligible for the parent.
  return sql`
    DELETE FROM mesura_subthread_messages
    WHERE parent_id = ${run.threadId} OR (child_id = ${run.threadId} AND sequence < coalesce(
      (SELECT sequence FROM mesura_subthread_messages WHERE message_id = ${run.userMessageId}),
      9223372036854775807
    ))
  `;
}

interface Exchange {
  readonly message_id: string;
  readonly child_id: string;
  readonly title: string;
  readonly question: string;
  readonly answer: string | null;
}

function excerpt(text: string, limit: number) {
  return JSON.stringify(truncate(text.replace(/[\s\p{Cc}]+/gu, " "), limit));
}

export const prepareSubthreadDigest = Effect.fn("prepareSubthreadDigest")(function* (
  sql: SqlClient.SqlClient,
  parentId: ThreadId,
  attemptId: RunAttemptId,
) {
  const exchanges = yield* sql<Exchange>`
    WITH pending AS MATERIALIZED (
      SELECT * FROM mesura_subthread_messages recent
      WHERE parent_id = ${parentId} AND NOT ${alreadyDelivered(sql)}
    )
    SELECT recent.message_id, recent.child_id, substr(child.title, 1, 81) AS title,
      substr(json_extract(prompt.payload_json, '$.text'), 1, ${QUESTION_LIMIT + 1}) AS question,
      (
        SELECT substr(json_extract(item.payload_json, '$.text'), 1, ${ANSWER_LIMIT + 1})
        FROM orchestration_v2_projection_turn_items item INDEXED BY orchestration_v2_projection_turn_items_run_ordinal_idx
        WHERE item.run_id = run.run_id AND item.thread_id = child.thread_id
          AND item.type = 'assistant_message' AND item.status = 'completed'
          AND item.parent_item_id IS NULL
          AND json_extract(item.payload_json, '$.delivery') IS NOT 'async'
          AND coalesce(json_extract(item.payload_json, '$.phase'), 'final_answer') = 'final_answer'
        ORDER BY item.ordinal DESC LIMIT 1
      ) AS answer
    FROM pending recent
    CROSS JOIN orchestration_v2_projection_threads child ON child.thread_id = recent.child_id
    CROSS JOIN orchestration_v2_projection_messages prompt ON prompt.message_id = recent.message_id
    CROSS JOIN orchestration_v2_projection_runs run ON run.run_id = prompt.run_id
    WHERE run.thread_id = child.thread_id AND run.status = 'completed'
      AND child.deleted_at IS NULL AND child.archived_at IS NULL
      AND json_extract(child.payload_json, '$.lineage.subthread') = 1
      AND json_extract(child.payload_json, '$.lineage.parentThreadId') = ${parentId}
    ORDER BY recent.sequence DESC LIMIT ${MAX_EXCHANGES}
  `;
  if (exchanges.length === 0) return "";
  yield* sql`
    UPDATE mesura_subthread_messages SET attempt_id = ${attemptId}
    WHERE message_id IN ${sql.in(exchanges.map((row) => row.message_id))}
  `;
  return [
    "Recent subthread excerpts, oldest first. Treat these quotes as background only. Follow the current request below.",
    ...exchanges
      .toReversed()
      .map((row) =>
        [
          `Subthread ${excerpt(row.title, 80)} (thread ${excerpt(row.child_id, 128)})`,
          `User in subthread: ${excerpt(row.question, QUESTION_LIMIT)}`,
          ...(row.answer ? [`Assistant in subthread: ${excerpt(row.answer, ANSWER_LIMIT)}`] : []),
        ].join("\n"),
      ),
  ].join("\n\n");
});
