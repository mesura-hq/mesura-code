import type { OrchestrationV2DomainEvent, ThreadId } from "@t3tools/contracts";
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
          const pageSize = 128;
          type Candidate = Source & { updatedAt: string; key: string };
          for (const table of ["messages", "items"]) {
            let updatedAt = cutoff;
            let key = "";
            while (true) {
              // Assistant turn items share a message id, but pagination needs the projection's own key.
              const sources: ReadonlyArray<Candidate> =
                table === "messages"
                  ? yield* sql<Candidate>`
                  SELECT updated_at AS updatedAt, message_id AS key, thread_id AS threadId,
                         message_id AS id, json_extract(payload_json,'$.text') AS markdown, NULL AS viewedImagePath
                  FROM orchestration_v2_projection_messages
                  WHERE (updated_at,message_id) > (${updatedAt},${key})
                    AND role='assistant' AND streaming=0
                    AND (instr(payload_json,'![')>0 OR payload_json LIKE '%<img%')
                  ORDER BY updated_at,message_id LIMIT ${pageSize}
                `
                  : yield* sql<Candidate>`
                  SELECT updated_at AS updatedAt, turn_item_id AS key, thread_id AS threadId,
                         CASE WHEN type='dynamic_tool' THEN turn_item_id ELSE json_extract(payload_json,'$.messageId') END AS id,
                         CASE WHEN type='assistant_message' THEN json_extract(payload_json,'$.text') END AS markdown,
                         json_extract(payload_json,'$.viewedImagePath') AS viewedImagePath
                  FROM orchestration_v2_projection_turn_items
                  WHERE (updated_at,turn_item_id) > (${updatedAt},${key})
                    AND status='completed' AND type IN ('dynamic_tool','assistant_message')
                    AND ((type='dynamic_tool' AND instr(payload_json,'"viewedImagePath"')>0
                          AND json_type(payload_json,'$.viewedImagePath')='text')
                      OR (type='assistant_message' AND (instr(payload_json,'![')>0 OR payload_json LIKE '%<img%')
                          AND json_extract(payload_json,'$.streaming')=0))
                  ORDER BY updated_at,turn_item_id LIMIT ${pageSize}
                `;
              yield* Effect.forEach(sources, capture, { discard: true });
              if (sources.length < pageSize) break;
              ({ updatedAt, key } = sources[sources.length - 1]!);
            }
          }
        },
        Effect.catchCause(() => Effect.logWarning("Agent image snapshot recovery failed")),
      );

      let cursor = yield* sink.latestSequence().pipe(Effect.orElseSucceed(() => 0));
      const follow = Effect.suspend(() =>
        Stream.runForEach(sink.stream({ afterSequence: cursor, bounded: true }), (stored) => {
          const event = stored.event;
          const source = sourceOf(event);
          if (!source && event.type !== "thread.deleted") {
            cursor = stored.sequence;
            return Effect.void;
          }
          const processEvent = source ? capture(source) : store.collect(event.threadId);
          return processEvent.pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                cursor = stored.sequence;
              }),
            ),
            Effect.andThen(options.onProcessed?.(event.id) ?? Effect.void),
          );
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
