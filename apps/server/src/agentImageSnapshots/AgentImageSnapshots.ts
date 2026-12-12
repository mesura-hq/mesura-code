import type { OrchestrationV2DomainEvent, ThreadId } from "@t3tools/contracts";
import { classifyMarkdownImageSource } from "@t3tools/shared/markdownLinks";
import { chatMarkdownImageSources } from "@t3tools/shared/markdownPipeline";
import { isNetworkPath } from "@t3tools/shared/path";
import * as DateTime from "effect/DateTime";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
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
    ) => Effect.Effect<{ digest: string; bytes: Uint8Array } | null>;
    readonly read: (
      threadId: ThreadId,
      sourcePath: string,
      digest: string,
    ) => Effect.Effect<{ bytes: Uint8Array; mimeType: string } | null>;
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

      const capture = Effect.fn("AgentImageSnapshots.captureReferences")(
        function* (source: Source) {
          if (
            source.markdown !== null &&
            !source.markdown.includes("![") &&
            !/<img/i.test(source.markdown)
          )
            return;
          const [thread] = yield* sql<{
            root: string | null;
          }>`
            SELECT COALESCE(json_extract(t.payload_json,'$.worktreePath'),p.workspace_root) AS root
            FROM orchestration_v2_projection_threads t LEFT JOIN projection_projects p USING(project_id)
            WHERE t.thread_id=${source.threadId} AND t.deleted_at IS NULL
          `;
          if (!thread) return;
          const paths = new Set<string>();
          const sources =
            source.markdown === null
              ? [source.viewedImagePath!]
              : chatMarkdownImageSources(source.markdown);
          for (const raw of sources) {
            const image =
              source.markdown === null
                ? { _tag: "WorkspaceFile", path: raw }
                : classifyMarkdownImageSource(raw, thread.root);
            if (image._tag !== "WorkspaceFile" || isNetworkPath(image.path)) continue;
            const host = yield* toHostDrivePath(image.path);
            if (!thread.root && !path.isAbsolute(host)) continue;
            if (thread.root && isNetworkPath(thread.root) && !path.isAbsolute(host)) continue;
            const normalized = path.resolve(thread.root ?? "", host);
            if (guestHostImageType(normalized)) paths.add(normalized);
            if (paths.size === 16) break;
          }
          yield* Effect.forEach(paths, (file) => store.capture(source.threadId, source.id, file), {
            discard: true,
          });
        },
        Effect.catchCause(() => Effect.logWarning("Could not inspect agent image references")),
      );

      const recover = Effect.fn("AgentImageSnapshots.recover")(
        function* () {
          yield* store.collect(undefined);
          const cutoff = DateTime.formatIso(DateTime.subtract(yield* DateTime.now, { days: 14 }));
          // LIMIT alone can scan years of tool payloads. Bound each read by the rowid index.
          const [heads] = yield* sql<{ messages: number; items: number }>`
            SELECT COALESCE((SELECT MAX(rowid) FROM orchestration_v2_projection_messages),0) AS messages,
                   COALESCE((SELECT MAX(rowid) FROM orchestration_v2_projection_turn_items),0) AS items
          `;
          if (!heads) return;
          const pageSize = 128;
          for (
            let offset = 0;
            offset < 16384 && offset < Math.max(heads.messages, heads.items);
            offset += pageSize
          ) {
            const messages = heads.messages - offset;
            const items = heads.items - offset;
            const sources = yield* sql<Source>`
              SELECT thread_id AS threadId, message_id AS id,
                     json_extract(payload_json,'$.text') AS markdown, NULL AS viewedImagePath
              FROM orchestration_v2_projection_messages
              WHERE rowid BETWEEN ${messages - pageSize + 1} AND ${messages}
                AND updated_at >= ${cutoff} AND role='assistant' AND streaming=0
                AND (instr(payload_json,'![')>0 OR payload_json LIKE '%<img%')
              UNION ALL
              SELECT thread_id, turn_item_id, NULL, json_extract(payload_json,'$.viewedImagePath')
              FROM orchestration_v2_projection_turn_items
              WHERE rowid BETWEEN ${items - pageSize + 1} AND ${items}
                AND updated_at >= ${cutoff} AND type='dynamic_tool' AND status='completed'
                AND instr(payload_json,'"viewedImagePath"')>0 AND json_type(payload_json,'$.viewedImagePath')='text'
              UNION ALL
              SELECT thread_id, json_extract(payload_json,'$.messageId'), json_extract(payload_json,'$.text'), NULL
              FROM orchestration_v2_projection_turn_items
              WHERE rowid BETWEEN ${items - pageSize + 1} AND ${items}
                AND updated_at >= ${cutoff} AND type='assistant_message' AND status='completed'
                AND (instr(payload_json,'![')>0 OR payload_json LIKE '%<img%')
                AND json_extract(payload_json,'$.streaming')=0
            `;
            yield* Effect.forEach(sources, capture, { discard: true });
          }
        },
        Effect.catchCause(() => Effect.logWarning("Agent image snapshot recovery failed")),
      );

      let cursor = yield* sink.latestSequence().pipe(Effect.orElseSucceed(() => 0));
      const follow = Effect.suspend(() =>
        Stream.runForEach(sink.stream({ afterSequence: cursor }), (stored) => {
          cursor = stored.sequence;
          const event = stored.event;
          const source = sourceOf(event);
          if (!source && event.type !== "thread.deleted") return Effect.void;
          const processEvent = source ? capture(source) : store.collect(event.threadId);
          return Effect.andThen(processEvent, options.onProcessed?.(event.id) ?? Effect.void);
        }),
      ).pipe(Effect.retry(Schedule.spaced("2 seconds")));
      yield* forkParked(follow);
      yield* forkParked(
        recover().pipe(Effect.andThen(options.onProcessed?.("startup") ?? Effect.void)),
      );
      return AgentImageSnapshots.of({ lookup: store.lookup, read: store.read });
    }),
  );
export const layer = layerWithOptions();
