import type { MessageId, OrchestrationV2DomainEvent, ThreadId } from "@t3tools/contracts";
import type { ImageDimensions } from "@t3tools/shared/imageDimensions";
import {
  classifyMarkdownImageSource,
  viewedImageMarkdownSource,
} from "@t3tools/shared/markdownLinks";
import { chatMarkdownImageSources } from "@t3tools/shared/markdownPipeline";
import { isNetworkPath } from "@t3tools/shared/path";
import * as DateTime from "effect/DateTime";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import { guestHostImageType } from "../guest/guestAttachments.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import { forkParked } from "../serverActivation.ts";
import { toHostDrivePath } from "../workspace/hostDrivePath.ts";
import { makeSnapshotStore } from "./snapshotStore.ts";

interface Source {
  readonly threadId: string;
  readonly id: string;
  readonly markdown: string | null;
  readonly viewedImagePath: string | null;
}

function sourceOf(event: OrchestrationV2DomainEvent): Source | null {
  if (
    event.type === "message.updated" &&
    event.payload.role === "assistant" &&
    !event.payload.streaming
  ) {
    return {
      threadId: event.threadId,
      id: event.payload.id,
      markdown: event.payload.text,
      viewedImagePath: null,
    };
  }
  // Some providers supply the timeline item alone. Both forms share the same message id.
  if (
    event.type === "turn-item.updated" &&
    event.payload.type === "assistant_message" &&
    event.payload.status === "completed" &&
    !event.payload.streaming
  ) {
    return {
      threadId: event.threadId,
      id: event.payload.messageId,
      markdown: event.payload.text,
      viewedImagePath: null,
    };
  }
  if (
    event.type === "turn-item.updated" &&
    event.payload.type === "dynamic_tool" &&
    event.payload.status === "completed" &&
    event.payload.viewedImagePath
  ) {
    return {
      threadId: event.threadId,
      id: event.payload.id,
      markdown: null,
      viewedImagePath: event.payload.viewedImagePath,
    };
  }
  return null;
}

export class AgentImageSnapshots extends Context.Service<
  AgentImageSnapshots,
  {
    readonly lookup: (
      threadId: ThreadId,
      sourcePath: string,
    ) => Effect.Effect<{ digest: string; dimensions: ImageDimensions | null } | null>;
    readonly read: (
      threadId: ThreadId,
      sourcePath: string,
      digest: string,
    ) => Effect.Effect<{ bytes: Uint8Array; mimeType: string } | null>;
    /** The copies kept of the images assistant message `messageId` shows, in order. */
    readonly readShown: (
      message: {
        readonly threadId: ThreadId;
        readonly messageId: MessageId;
        readonly text: string;
      },
      limit: number,
    ) => Effect.Effect<ReadonlyArray<{ bytes: Uint8Array; mimeType: string }>>;
  }
>()("t3/agentImageSnapshots/AgentImageSnapshots") {}

export const layerWithOptions = (
  options: {
    readonly budgetBytes?: number;
    readonly onProcessed?: (id: string) => Effect.Effect<void>;
  } = {},
) =>
  Layer.effect(
    AgentImageSnapshots,
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const sql = yield* SqlClient.SqlClient;
      const path = yield* Path.Path;
      const store = yield* makeSnapshotStore(options.budgetBytes ?? 2 * 1024 ** 3);
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

      const referencedFiles = Effect.fn("AgentImageSnapshots.referencedFiles")(function* (
        source: Omit<Source, "id">,
      ) {
        const paths = new Set<string>();
        if (
          source.markdown !== null &&
          !source.markdown.includes("![") &&
          !/<img/i.test(source.markdown)
        )
          return paths;
        const [thread] = yield* sql<{
          root: string | null;
        }>`
            SELECT COALESCE(json_extract(t.payload_json,'$.worktreePath'),p.workspace_root) AS root
            FROM orchestration_v2_projection_threads t LEFT JOIN projection_projects p USING(project_id)
            WHERE t.thread_id=${source.threadId} AND t.deleted_at IS NULL
          `;
        if (!thread) return paths;
        const sources =
          source.markdown === null
            ? [viewedImageMarkdownSource(source.viewedImagePath!)]
            : chatMarkdownImageSources(source.markdown);
        for (const raw of sources) {
          const image = classifyMarkdownImageSource(raw, thread.root);
          if (image._tag !== "WorkspaceFile" || isNetworkPath(image.path)) continue;
          const host = yield* toHostDrivePath(image.path);
          if (!thread.root && !path.isAbsolute(host)) continue;
          if (thread.root && isNetworkPath(thread.root) && !path.isAbsolute(host)) continue;
          const normalized = path.resolve(thread.root ?? "", host);
          if (guestHostImageType(normalized)) paths.add(normalized);
          if (paths.size === 16) break;
        }
        return paths;
      });

      const capture = Effect.fn("AgentImageSnapshots.captureReferences")(
        function* (source: Source) {
          yield* Effect.forEach(
            yield* referencedFiles(source),
            (file) => store.capture(source.threadId, source.id, file),
            { discard: true },
          );
        },
        Effect.catchCause(() => Effect.logWarning("Could not inspect agent image references")),
      );

      const readShown = Effect.fn("AgentImageSnapshots.readShown")(
        function* (
          { threadId, messageId, text }: Parameters<AgentImageSnapshots["Service"]["readShown"]>[0],
          limit: number,
        ) {
          const files = yield* referencedFiles({ threadId, markdown: text, viewedImagePath: null });
          const images: Array<{ bytes: Uint8Array; mimeType: string }> = [];
          for (const file of files) {
            if (images.length === limit) break;
            const image = yield* store.readKept(threadId, messageId, file);
            if (image) images.push(image);
          }
          return images;
        },
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.catchCause(() =>
          Effect.logWarning("Could not read the images a response shows").pipe(
            Effect.as<ReadonlyArray<{ bytes: Uint8Array; mimeType: string }>>([]),
          ),
        ),
      );

      const recover = Effect.fn("AgentImageSnapshots.recover")(function* () {
        yield* store.collect(undefined);
        // Always the full window: projection timestamps come from providers and can predate
        // the event that delivered them, so a gap's own time is not a safe lower bound.
        const cutoff = DateTime.formatIso(DateTime.subtract(yield* DateTime.now, { days: 14 }));
        const pageSize = 128;
        const threads = yield* sql<{ threadId: string }>`
            SELECT thread_id AS threadId FROM orchestration_v2_projection_threads
            WHERE updated_at >= ${cutoff} AND deleted_at IS NULL
          `;
        for (const { threadId } of threads) {
          // A message can start before the window and finish inside it.
          let afterMessage = sql``;
          while (true) {
            const messages = yield* sql<Source & { createdAt: string }>`
                SELECT created_at AS createdAt, thread_id AS threadId, message_id AS id,
                       json_extract(payload_json,'$.text') AS markdown, NULL AS viewedImagePath
                FROM orchestration_v2_projection_messages
                WHERE thread_id=${threadId} ${afterMessage}
                  AND updated_at >= ${cutoff} AND role='assistant' AND streaming=0
                  AND (instr(payload_json,'![')>0 OR payload_json LIKE '%<img%')
                ORDER BY created_at,message_id LIMIT ${pageSize}
              `;
            yield* Effect.forEach(messages, capture, { discard: true });
            if (messages.length < pageSize) break;
            const last = messages[messages.length - 1]!;
            afterMessage = sql`AND (created_at,message_id) > (${last.createdAt},${last.id})`;
          }

          // SQLite can seek by rowid only when all preceding index columns have equality constraints.
          for (const itemType of ["assistant_message", "dynamic_tool"]) {
            let rowId = 0;
            while (true) {
              const items = yield* sql<Source & { rowId: number }>`
                  SELECT rowid AS rowId, thread_id AS threadId,
                         CASE WHEN type='dynamic_tool' THEN turn_item_id ELSE json_extract(payload_json,'$.messageId') END AS id,
                         CASE WHEN type='assistant_message' THEN json_extract(payload_json,'$.text') END AS markdown,
                         json_extract(payload_json,'$.viewedImagePath') AS viewedImagePath
                  FROM orchestration_v2_projection_turn_items
                  WHERE thread_id=${threadId} AND type=${itemType} AND status='completed' AND rowid > ${rowId}
                    AND updated_at >= ${cutoff}
                    AND ((type='dynamic_tool' AND instr(payload_json,'"viewedImagePath"')>0
                          AND json_type(payload_json,'$.viewedImagePath')='text')
                      OR (type='assistant_message' AND (instr(payload_json,'![')>0 OR payload_json LIKE '%<img%')
                          AND json_extract(payload_json,'$.streaming')=0))
                  ORDER BY rowid LIMIT ${pageSize}
                `;
              yield* Effect.forEach(items, capture, { discard: true });
              if (items.length < pageSize) break;
              rowId = items[items.length - 1]!.rowId;
            }
          }
          yield* Effect.yieldNow;
        }
      });

      // A pending request already covers the whole window, so later requests coalesce into it.
      const recoveries = yield* Queue.sliding<void>(1);
      yield* forkParked(
        Effect.gen(function* () {
          let phase = "startup";
          while (true) {
            yield* Queue.take(recoveries);
            yield* recover().pipe(
              Effect.tapCause(() =>
                Effect.logWarning("Agent image snapshot recovery failed; retrying"),
              ),
              // oxlint-disable-next-line t3code/no-unbounded-retry -- Keep the pending window until storage recovers or the server interrupts this worker.
              Effect.retry(Schedule.spaced("30 seconds")),
            );
            yield* options.onProcessed?.(phase) ?? Effect.void;
            phase = "recovery";
          }
        }),
      );

      const follow = Effect.gen(function* () {
        // Replay enforces the same byte limit as live delivery. Recover the gap from projections.
        const afterSequence = yield* sink.latestSequence();
        yield* Queue.offer(recoveries, undefined);
        yield* Stream.runForEach(sink.stream({ afterSequence, bounded: true }), (stored) => {
          const event = stored.event;
          const source = sourceOf(event);
          if (!source && event.type !== "thread.deleted") return Effect.void;
          const processEvent = source ? capture(source) : store.collect(event.threadId);
          return processEvent.pipe(Effect.andThen(options.onProcessed?.(event.id) ?? Effect.void));
        });
      }).pipe(
        Effect.tapError(() => Effect.logWarning("Agent image stream interrupted")),
        // oxlint-disable-next-line t3code/no-unbounded-retry -- The server owns this subscription. Reconnect after stream gaps until the server closes.
        Effect.retry(Schedule.spaced("2 seconds")),
      );
      yield* forkParked(follow);
      return AgentImageSnapshots.of({ lookup: store.lookup, read: store.read, readShown });
    }),
  );
export const layer = layerWithOptions();
