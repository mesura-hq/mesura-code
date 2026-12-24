import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  CommandId,
  RunId,
  EventId,
  MessageId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2DomainEvent,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as Digest from "effect/crypto/Digest";
import * as Fiber from "effect/Fiber";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Latch from "effect/Latch";
import * as Logger from "effect/Logger";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import * as TestClock from "effect/testing/TestClock";

import { ASSET_ROUTE_PREFIX, issueAssetUrl, resolveAsset } from "../assets/AssetAccess.ts";
import * as AssetSigner from "../assets/AssetSigner.ts";
import * as NativeAppIconResolver from "../assets/NativeAppIconResolver.ts";
import * as WorkspacePreviewRevisions from "../assets/WorkspacePreviewRevisions.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import { layerAssetRoute } from "../http.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import {
  makeCapturingCodexAdapter,
  type CapturedTurn,
} from "../../testkit/CapturingCodexAdapter.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { applyFixtureThread, FIXTURE_EPOCH } from "../../testkit/factoryCardFixtures.ts";
import { ensureMesuraSchema } from "../persistence/mesuraSchema.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as T3ProjectFileLoader from "../project/T3ProjectFileLoader.ts";
import * as BuiltInDrivers from "../sourceControl/builtInDrivers.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import {
  LIVE_STREAM_MAX_ITEMS,
  LiveStreamBufferError,
} from "../orchestration-v2/LiveStreamBudget.ts";
import { makeSnapshotStore } from "./snapshotStore.ts";
import * as Snapshots from "./AgentImageSnapshots.ts";

const replayRuntime = (turns: Ref.Ref<ReadonlyArray<CapturedTurn>>) =>
  ProviderReplayHarness.layerWithRegistry(
    { name: "agent-image-snapshots" },
    ProviderAdapterRegistry.layerSingle(
      makeCapturingCodexAdapter(turns, {
        response: "Done",
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
      }),
    ),
    { databaseLayer: Sqlite.layerMemory, runEffectWorker: false },
  );

const infrastructure = Layer.mergeAll(
  Sqlite.layerMemory,
  ServerConfig.layerTest(process.cwd(), { prefix: "image-snapshots-" }),
  ProjectionStore.layer.pipe(Layer.provide(Sqlite.layerMemory)),
).pipe(Layer.provideMerge(Layer.merge(NodeCrypto.layer, NodeServices.layer)));
const base = Layer.mergeAll(
  EventSink.layer.pipe(Layer.provide(EventStore.layer)),
  WorkspacePaths.layer,
  NodeHttpPlatform.layer,
  Layer.succeed(BuiltInDrivers.SourceControlDrivers, BuiltInDrivers.fromInstances([])),
  RepositoryIdentityResolver.layer,
  WorkspacePreviewRevisions.layer,
  NativeAppIconResolver.layer,
  ProjectFaviconResolver.layer.pipe(
    Layer.provide(WorkspacePaths.layer),
    Layer.provide(T3ProjectFileLoader.layer),
  ),
  AssetSigner.layer.pipe(Layer.provideMerge(ServerSecretStore.layer)),
).pipe(
  Layer.provideMerge(
    Layer.unwrap(Effect.map(Ref.make<ReadonlyArray<CapturedTurn>>([]), replayRuntime)),
  ),
  Layer.provideMerge(infrastructure),
);

const png = new Uint8Array(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
  ),
);
const mint = (threadId: ThreadId, path: string) =>
  issueAssetUrl({ resource: { _tag: "media-file", threadId, path } });
const fetchAsset = (url: string) => {
  const [token, name] = url.slice(ASSET_ROUTE_PREFIX.length + 1).split("/");
  return resolveAsset(token!, name!);
};

const setup = Effect.fn("AgentImageSnapshotsTest.setup")(function* () {
  yield* TestClock.setTime(DateTime.toEpochMillis(FIXTURE_EPOCH));
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const sink = yield* EventSink.EventSinkV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const sql = yield* SqlClient.SqlClient;
  const threadId = yield* applyFixtureThread("images");
  const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
  const file = path.join(root, "shot.png");
  yield* fs.writeFile(file, png);
  const thread = { ...(yield* projections.getThread(threadId)), worktreePath: root };
  yield* sink.write({
    events: [
      {
        id: EventId.make("workspace"),
        type: "thread.metadata-updated",
        threadId,
        occurredAt: FIXTURE_EPOCH,
        payload: thread,
      },
    ],
  });
  const completed = yield* Queue.unbounded<string>();
  const service = (budgetBytes?: number) =>
    Snapshots.layerWithOptions({
      ...(budgetBytes === undefined ? {} : { budgetBytes }),
      onProcessed: (id) => Queue.offer(completed, id).pipe(Effect.asVoid),
    });
  const wait = (id: string) =>
    Queue.take(completed).pipe(Effect.map((actual) => expect(actual).toBe(id)));
  const commit = (event: OrchestrationV2DomainEvent) => sink.write({ events: [event] });
  const messageEvent = (
    id: string,
    text: string,
    fields: Partial<OrchestrationV2ConversationMessage> = {},
  ): OrchestrationV2DomainEvent => ({
    type: "message.updated",
    id: EventId.make(id),
    threadId,
    occurredAt: FIXTURE_EPOCH,
    payload: {
      id: MessageId.make(id),
      threadId,
      runId: null,
      nodeId: null,
      role: "assistant",
      text,
      attachments: [],
      streaming: false,
      createdBy: "agent",
      creationSource: "provider",
      createdAt: FIXTURE_EPOCH,
      updatedAt: FIXTURE_EPOCH,
      ...fields,
    },
  });
  const message = (...args: Parameters<typeof messageEvent>) => commit(messageEvent(...args));
  const tool = (
    status: "completed" | "failed",
    viewedImagePath = file,
    id: string = status,
    runId: RunId | null = null,
  ) =>
    commit({
      type: "turn-item.updated",
      id: EventId.make(id),
      threadId,
      occurredAt: FIXTURE_EPOCH,
      payload: {
        id: TurnItemId.make(id),
        type: "dynamic_tool",
        toolName: "Read",
        input: { file_path: viewedImagePath },
        viewedImagePath,
        threadId,
        runId,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status,
        title: null,
        startedAt: FIXTURE_EPOCH,
        completedAt: FIXTURE_EPOCH,
        updatedAt: FIXTURE_EPOCH,
      },
    });
  const rows = sql<{
    source_path: string;
    digest: string;
  }>`SELECT source_path,digest FROM mesura_agent_image_snapshots`;
  const directory = path.join(config.stateDir, "agent-image-snapshots");
  return {
    service,
    wait,
    threadId,
    thread,
    root,
    file,
    fs,
    path,
    message,
    messageEvent,
    tool,
    commit,
    rows,
    sourceIds: sql`SELECT source_id FROM mesura_agent_image_snapshots ORDER BY source_id`,
    directory,
  };
});

it.effect(
  "captures committed Markdown before any client, prefers live bytes and survives restart",
  () =>
    Effect.gen(function* () {
      const h = yield* setup();
      yield* Effect.gen(function* () {
        yield* h.wait("startup");
        yield* h.message("image", `![shot](${h.file})`);
        yield* h.wait("image");
        yield* h.fs.writeFile(h.file, new Uint8Array([...png, 1]));
        const live = yield* mint(h.threadId, h.file);
        expect(live.fileRevision).toMatch(/^\d+:/);
        expect((yield* fetchAsset(live.relativeUrl))?.kind).toBe("file");
        yield* h.fs.remove(h.file);
        expect(yield* fetchAsset(live.relativeUrl)).toBeNull();
      }).pipe(Effect.scoped, Effect.provide(h.service()));
      yield* Effect.gen(function* () {
        yield* h.wait("startup");
        const grant = yield* mint(h.threadId, h.file);
        expect(grant.fileRevision).toMatch(/^snapshot:[0-9a-f]{64}$/);
        expect(grant.imageDimensions).toEqual({ width: 1, height: 1 });
        expect((yield* mint(h.threadId, h.file)).fileRevision).toBe(grant.fileRevision);
        const route = yield* HttpRouter.toHttpEffect(layerAssetRoute);
        const request = (url: string, init?: RequestInit) =>
          route.pipe(
            Effect.provideService(
              HttpServerRequest.HttpServerRequest,
              HttpServerRequest.fromWeb(new Request(new URL(url, "https://server.test"), init)),
            ),
            Effect.map((response) => HttpServerResponse.toWeb(response)),
          );
        const response = yield* request(grant.relativeUrl);
        expect(response.status).toBe(200);
        expect(response.headers.get("content-type")).toBe("image/png");
        expect(new Uint8Array(yield* Effect.promise(() => response.arrayBuffer()))).toEqual(png);
        const download = yield* issueAssetUrl({
          resource: {
            _tag: "media-file",
            threadId: h.threadId,
            path: h.file,
            disposition: "attachment",
          },
        });
        const head = yield* request(download.relativeUrl, { method: "HEAD" });
        expect(head.headers.get("content-disposition")).toBe('attachment; filename="shot.png"');
        expect(head.headers.get("content-length")).toBe(String(png.byteLength));
        const etag = head.headers.get("etag");
        expect(etag).toBeTruthy();
        const unchanged = yield* request(download.relativeUrl, {
          headers: { "if-none-match": etag! },
        });
        expect(unchanged.status).toBe(304);
        expect((yield* request(download.relativeUrl)).headers.get("content-disposition")).toBe(
          'attachment; filename="shot.png"',
        );
        expect(yield* fetchAsset(grant.relativeUrl.replace("shot.png", "other.png"))).toBeNull();
        yield* TestClock.adjust("2 days");
        expect(yield* fetchAsset(grant.relativeUrl)).toBeNull();
      }).pipe(Effect.provide(h.service()));
    }).pipe(Effect.provide(base)),
);

it.effect(
  "ignores unfinished and user content, examples, remote paths, failed tools, oversized and disguised files",
  () =>
    Effect.gen(function* () {
      const h = yield* setup();
      yield* Effect.gen(function* () {
        yield* h.wait("startup");
        const image = `![shot](${h.file})`;
        yield* h.message("draft", image, { streaming: true });
        yield* h.message("user", image, { role: "user", createdBy: "user" });
        yield* h.tool("failed");
        yield* h.fs.writeFileString(h.path.join(h.root, "bad.png"), "<html>");
        const oversized = new Uint8Array(10 * 1024 * 1024 + 1);
        oversized.set(png);
        yield* h.fs.writeFile(h.path.join(h.root, "big.png"), oversized);
        yield* h.fs.writeFile(h.path.join(h.root, "shot.svg"), png);
        yield* h.message(
          "examples",
          [
            "```",
            image,
            "```",
            "![remote](https://example.org/shot.png) ![](big.png) ![](bad.png) ![](shot.svg)",
          ].join("\n"),
        );
        yield* h.wait("examples");
        expect(yield* h.rows).toHaveLength(0);
      }).pipe(Effect.provide(h.service()));
    }).pipe(Effect.provide(base)),
);

it.effect.skipIf(!symlinksSupported)(
  "scopes viewed images to the thread, denies substitutions and rechecks the blob",
  () =>
    Effect.gen(function* () {
      const h = yield* setup();
      yield* Effect.gen(function* () {
        yield* h.wait("startup");
        yield* h.tool("completed");
        yield* h.wait("completed");
        yield* h.fs.remove(h.file);
        const grant = yield* mint(h.threadId, h.file);
        expect(yield* fetchAsset(grant.relativeUrl)).toMatchObject({ kind: "bytes", bytes: png });
        yield* Effect.flip(mint(ThreadId.make("other"), h.file));
        const blob = h.path.join(h.directory, (yield* h.rows)[0]!.digest);
        yield* Effect.flip(
          issueAssetUrl({
            resource: {
              _tag: "media-file",
              threadId: h.threadId,
              path: blob,
              disposition: "attachment",
            },
          }),
        );
        yield* h.fs.symlink(blob, h.file);
        yield* Effect.flip(mint(h.threadId, h.file));
        yield* h.fs.remove(h.file);
        yield* h.fs.symlink(h.path.join(h.root, "missing"), h.file);
        yield* Effect.flip(mint(h.threadId, h.file));
        yield* h.fs.remove(h.file);
        yield* h.fs.makeDirectory(h.file);
        yield* Effect.flip(mint(h.threadId, h.file));
        yield* h.fs.writeFile(blob, new Uint8Array([...png, 3]));
        expect(yield* fetchAsset(grant.relativeUrl)).toBeNull();
      }).pipe(Effect.provide(h.service()));
    }).pipe(Effect.provide(base)),
);

it.effect(
  "recovers relative references, caps each message, shares blobs within budget and collects on deletion",
  () =>
    Effect.gen(function* () {
      const h = yield* setup();
      const images = [];
      for (let i = 0; i < 17; i++) {
        yield* h.fs.writeFile(h.path.join(h.root, i + ".png"), png);
        images.push(`![](${i}.png)`);
      }
      yield* h.message("recover", images.join(" "));
      yield* Effect.gen(function* () {
        yield* h.wait("startup");
        expect(yield* h.rows).toHaveLength(16);
        expect(yield* h.fs.readDirectory(h.directory)).toHaveLength(1);
        yield* h.fs.writeFile(h.file, new Uint8Array([...png, 2]));
        yield* h.message("full", "![](shot.png)");
        yield* h.wait("full");
        expect(yield* h.rows).toHaveLength(16);
        yield* h.commit({
          id: EventId.make("delete"),
          type: "thread.deleted",
          threadId: h.threadId,
          occurredAt: FIXTURE_EPOCH,
          payload: { ...h.thread, deletedAt: FIXTURE_EPOCH },
        });
        yield* h.wait("delete");
        expect(yield* h.rows).toHaveLength(0);
        expect(yield* h.fs.readDirectory(h.directory)).toHaveLength(0);
      }).pipe(Effect.provide(h.service(png.length)));
    }).pipe(Effect.provide(base)),
);

it.effect("reads the images each reply showed after their files were replaced or removed", () =>
  Effect.gen(function* () {
    const h = yield* setup();
    yield* Effect.gen(function* () {
      yield* h.wait("startup");
      const text = `![](page.png) ![never kept](missing.png) ![shot](${h.file})`;
      const page = h.path.join(h.root, "page.png");
      const first = new Uint8Array([...png, 1]);
      const second = new Uint8Array([...png, 2]);
      yield* h.fs.writeFile(page, first);
      yield* h.message("first", text);
      yield* h.wait("first");
      // A later reply shows a new image at the same path.
      yield* h.fs.writeFile(page, second);
      yield* h.message("second", text);
      yield* h.wait("second");
      yield* h.fs.remove(page);
      yield* h.fs.remove(h.file);

      const { readShown } = yield* Snapshots.AgentImageSnapshots;
      const shownBy = (messageId: string, threadId = h.threadId) => ({
        threadId,
        messageId: MessageId.make(messageId),
        runId: RunId.make("run"),
        text,
      });
      const shot = { bytes: png, mimeType: "image/png" };
      expect(yield* readShown(shownBy("first"), 4)).toEqual([{ ...shot, bytes: first }, shot]);
      expect(yield* readShown(shownBy("second"), 4)).toEqual([{ ...shot, bytes: second }, shot]);
      expect(yield* readShown(shownBy("first"), 1)).toHaveLength(1);
      // The agent viewed this file in the run and removed it before it replied.
      const viewed = h.path.join(h.root, "viewed.png");
      yield* h.fs.writeFile(viewed, second);
      yield* h.tool("completed", viewed, "viewed", RunId.make("run"));
      yield* h.wait("viewed");
      yield* h.fs.remove(viewed);
      const late = { ...shownBy("late"), text: `![](${viewed})` };
      expect(yield* readShown(late, 4)).toEqual([{ ...shot, bytes: second }]);
      expect(yield* readShown({ ...late, runId: RunId.make("other") }, 4)).toEqual([]);
      expect(yield* readShown(shownBy("first", ThreadId.make("other")), 4)).toEqual([]);
    }).pipe(Effect.provide(h.service()));
  }).pipe(Effect.provide(base)),
);

it.effect("captures theme variants and binds each grant to the bytes at mint time", () =>
  Effect.gen(function* () {
    const h = yield* setup();
    yield* Effect.gen(function* () {
      yield* h.wait("startup");
      const variants = [
        ["dark.jpg", [0xff, 0xd8, 0xff, 0xe0]],
        ["light.gif", [...Buffer.from("GIF89a")]],
        ["fallback.webp", [...Buffer.from("RIFF1234WEBP")]],
      ] as const;
      for (const [name, bytes] of variants) {
        yield* h.fs.writeFile(h.path.join(h.root, name), new Uint8Array(bytes));
      }
      yield* h.message(
        "picture",
        '<picture><source media="(prefers-color-scheme: dark)" srcset="dark.jpg"><source media="(prefers-color-scheme: light)" srcset="light.gif"><img src="fallback.webp"></picture>',
      );
      yield* h.wait("picture");
      expect(yield* h.rows).toHaveLength(3);
      const file = h.path.join(h.root, "dark.jpg");
      yield* h.fs.remove(file);
      const first = yield* mint(h.threadId, file);
      const replacement = new Uint8Array([...variants[0][1], 1]);
      yield* h.fs.writeFile(file, replacement);
      yield* h.message("replacement", "![](dark.jpg)");
      yield* h.wait("replacement");
      yield* h.fs.remove(file);
      const second = yield* mint(h.threadId, file);
      expect(second.fileRevision).not.toBe(first.fileRevision);
      expect(yield* fetchAsset(first.relativeUrl)).toMatchObject({
        bytes: new Uint8Array(variants[0][1]),
      });
      expect(yield* fetchAsset(second.relativeUrl)).toMatchObject({ bytes: replacement });
    }).pipe(Effect.provide(h.service()));
  }).pipe(Effect.provide(base)),
);

it.effect.skipIf(!symlinksSupported)(
  "recovers a recent tool image but skips old messages and symlink sources",
  () =>
    Effect.gen(function* () {
      const h = yield* setup();
      yield* h.fs.writeFile(h.path.join(h.root, "old.png"), png);
      yield* h.message("old", "![](old.png)", {
        updatedAt: DateTime.subtract(FIXTURE_EPOCH, { days: 15 }),
      });
      yield* h.fs.symlink(h.file, h.path.join(h.root, "link.png"));
      yield* h.message("link", "![](link.png)");
      yield* h.tool("completed");
      yield* Effect.gen(function* () {
        yield* h.wait("startup");
        expect((yield* h.rows).map((row) => row.source_path)).toEqual([h.file]);
      }).pipe(Effect.provide(h.service()));
    }).pipe(Effect.provide(base)),
);

const blockCopy = Effect.fn("AgentImageSnapshotsTest.blockCopy")(function* (
  fs: FileSystem.FileSystem,
) {
  const started = yield* Deferred.make<void>();
  const resume = yield* Deferred.make<void>();
  const slow = {
    ...fs,
    writeFile: (...args: Parameters<typeof fs.writeFile>) =>
      Deferred.succeed(started, undefined).pipe(
        Effect.andThen(Deferred.await(resume)),
        Effect.andThen(fs.writeFile(...args)),
      ),
  };
  return { started, resume, slow };
});

const observeFollower = Effect.fn("AgentImageSnapshotsTest.observeFollower")(function* () {
  const sink = yield* EventSink.EventSinkV2;
  const failure = yield* Deferred.make<unknown>();
  const cursors = yield* Queue.unbounded<number | undefined>();
  const observed = EventSink.EventSinkV2.of({
    ...sink,
    stream: (input) =>
      sink.stream(input).pipe(
        Stream.onStart(Queue.offer(cursors, input?.afterSequence)),
        Stream.tapError((error) => Deferred.succeed(failure, error.cause)),
      ),
  });
  const waitForRetry = Effect.gen(function* () {
    yield* Queue.take(cursors);
    expect(yield* Deferred.await(failure)).toBeInstanceOf(LiveStreamBufferError);
    const latest = yield* sink.latestSequence();
    yield* TestClock.adjust("1 second");
    expect(yield* Queue.size(cursors)).toBe(0);
    yield* TestClock.adjust("1 second");
    expect(yield* Queue.take(cursors)).toBe(latest);
  });
  return { observed, waitForRetry };
});

it.effect("recovers an image after an oversized event and continues live capture", () =>
  Effect.gen(function* () {
    const h = yield* setup();
    const { observed, waitForRetry } = yield* observeFollower();
    yield* Effect.gen(function* () {
      yield* h.wait("startup");
      yield* h.message("oversized", "x".repeat(8 * 1024 * 1024));
      yield* h.message("gap", "![](shot.png)");
      yield* waitForRetry;
      yield* h.wait("recovery");
      expect(yield* h.rows).toHaveLength(1);
      yield* h.message("live", "![](shot.png)");
      yield* h.wait("live");
      expect(yield* h.rows).toHaveLength(2);
    }).pipe(Effect.provide(h.service()), Effect.provideService(EventSink.EventSinkV2, observed));
  }).pipe(Effect.provide(base)),
);

it.effect("recovers after a bounded stream overflows during a blocked copy", () =>
  Effect.gen(function* () {
    const h = yield* setup();
    const sink = yield* EventSink.EventSinkV2;
    const { started, resume, slow } = yield* blockCopy(h.fs);
    const full = Latch.makeUnsafe();
    const logger = Logger.make(({ message }) => {
      if (Array.isArray(message) && message.includes("orchestration live event buffer is full"))
        full.openUnsafe();
    });
    const { observed, waitForRetry } = yield* observeFollower();
    yield* Effect.gen(function* () {
      yield* h.wait("startup");
      yield* h.message("held", "![](shot.png)");
      yield* Deferred.await(started);
      yield* sink.write({
        events: Array.from({ length: LIVE_STREAM_MAX_ITEMS + 1 }, (_, i) =>
          h.messageEvent("draft-" + i, "", { streaming: true }),
        ),
      });
      yield* full.await;
      const beforeHeld = DateTime.subtract(FIXTURE_EPOCH, { days: 1 });
      yield* h.message("before-held", "![](shot.png)", {
        createdAt: beforeHeld,
        updatedAt: beforeHeld,
      });
      yield* h.message("tail", "![](shot.png)");
      yield* Deferred.succeed(resume, undefined);
      yield* h.wait("held");
      yield* waitForRetry;
      yield* h.wait("recovery");
      // `before-held` is older than the last processed event: a gap recovery must not trust it.
      expect(yield* h.sourceIds).toEqual([
        { source_id: "before-held" },
        { source_id: "held" },
        { source_id: "tail" },
      ]);
    }).pipe(
      Effect.provide(h.service()),
      Effect.provideService(EventSink.EventSinkV2, observed),
      Effect.provide(Logger.layer([logger])),
      Effect.provideService(FileSystem.FileSystem, slow),
    );
  }).pipe(Effect.provide(base)),
);

it.effect("retries a recovery whose query fails instead of dropping its window", () =>
  Effect.gen(function* () {
    const h = yield* setup();
    const sql = yield* SqlClient.SqlClient;
    yield* h.message("missed", "![](shot.png)");
    const failed = Latch.makeUnsafe();
    const logger = Logger.make(({ message }) => {
      if (
        Array.isArray(message) &&
        message.includes("Agent image snapshot recovery failed; retrying")
      )
        failed.openUnsafe();
    });
    yield* sql`ALTER TABLE orchestration_v2_projection_threads RENAME TO hidden_threads`;
    yield* Effect.gen(function* () {
      yield* failed.await;
      yield* sql`ALTER TABLE hidden_threads RENAME TO orchestration_v2_projection_threads`;
      expect(yield* h.rows).toHaveLength(0);
      yield* TestClock.adjust("30 seconds");
      yield* h.wait("startup");
      expect(yield* h.sourceIds).toEqual([{ source_id: "missed" }]);
    }).pipe(Effect.provide(Layer.provideMerge(h.service(), Logger.layer([logger]))));
  }).pipe(Effect.provide(base)),
);

it.effect.each(["live", "recovery"])(
  "normalizes tool URLs and preserves literal paths during %s",
  (mode) =>
    Effect.gen(function* () {
      const h = yield* setup();
      const spaced = h.path.join(h.root, "my shot.png");
      const literal = h.path.join(
        h.root,
        (yield* HostProcess.Platform) === "win32" ? "a%20#.png" : "a%20#?.png",
      );
      yield* h.fs.writeFile(spaced, png);
      yield* h.fs.writeFile(literal, png);
      const tools = Effect.gen(function* () {
        yield* h.tool("completed", (yield* h.path.toFileUrl(spaced)).href, "url");
        yield* h.tool("completed", literal, "literal");
      });
      if (mode === "recovery") yield* tools;
      yield* Effect.gen(function* () {
        yield* h.wait("startup");
        if (mode === "live") {
          yield* tools;
          yield* h.wait("url");
          yield* h.wait("literal");
        }
        expect((yield* h.rows).map((row) => row.source_path).sort()).toEqual(
          [literal, spaced].sort(),
        );
      }).pipe(Effect.provide(h.service()));
    }).pipe(Effect.provide(base)),
);

it.effect("drops obsolete recovery indexes even when the rest of the schema is current", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const indexes = sql`SELECT name FROM sqlite_master WHERE name IN ('idx_mesura_image_messages','idx_mesura_image_items')`;
    expect(yield* indexes).toEqual([]);
    yield* sql`CREATE INDEX idx_mesura_image_messages ON orchestration_v2_projection_messages(updated_at,message_id)`;
    yield* sql`CREATE INDEX idx_mesura_image_items ON orchestration_v2_projection_turn_items(updated_at,turn_item_id)`;
    yield* ensureMesuraSchema();
    expect(yield* indexes).toEqual([]);
  }).pipe(Effect.provide(base)),
);

it.effect("uses thread indexes for every recovery page", () =>
  Effect.gen(function* () {
    const h = yield* setup();
    const sql = yield* SqlClient.SqlClient;
    const statements: Array<ReturnType<Statement.Statement<unknown>["compile"]>> = [];
    const observe: Statement.Transformer = (statement) => {
      const compiled = statement.compile();
      if (/FROM orchestration_v2_projection_(messages|turn_items)\b/.test(compiled[0]))
        statements.push(compiled);
      return Effect.succeed(statement);
    };
    yield* h
      .wait("startup")
      .pipe(
        Effect.provide(h.service()),
        Effect.provideService(Statement.CurrentTransformer, observe),
      );
    const plans = [];
    for (const [query, params] of statements) {
      const rows = yield* sql.unsafe<{ detail: string }>(`EXPLAIN QUERY PLAN ${query}`, params);
      plans.push(...rows.map((row) => row.detail));
    }
    const plan = plans.join("\n");
    expect(plan).toContain("orchestration_v2_projection_messages_thread_created_idx");
    const itemPlans = plans.filter((detail) =>
      detail.includes("SEARCH orchestration_v2_projection_turn_items "),
    );
    expect(itemPlans.length).toBeGreaterThanOrEqual(2);
    for (const detail of itemPlans) {
      expect(detail).toContain(
        "orchestration_v2_projection_turn_items_thread_type_idx (thread_id=? AND type=? AND status=? AND rowid>?)",
      );
    }
    expect(plan).not.toMatch(/SCAN orchestration_v2_projection_(messages|turn_items)\b/);
  }).pipe(Effect.provide(base)),
);

it.effect("recovers messages updated in the last 14 days regardless of creation time", () =>
  Effect.gen(function* () {
    const h = yield* setup();
    const cutoff = DateTime.subtract(FIXTURE_EPOCH, { days: 14 });
    const createdAt = DateTime.subtract(FIXTURE_EPOCH, { days: 15 });
    yield* h.message("boundary", "![](shot.png)", { createdAt, updatedAt: cutoff });
    yield* h.message("late", "![](shot.png)", { createdAt });
    yield* h.message("old", "![](shot.png)", { createdAt, updatedAt: createdAt });
    yield* h.wait("startup").pipe(Effect.provide(h.service()));
    expect(yield* h.sourceIds).toEqual([{ source_id: "boundary" }, { source_id: "late" }]);
  }).pipe(Effect.provide(base)),
);

it.effect("recovers tied timestamps across pages and a recently updated low rowid", () =>
  Effect.gen(function* () {
    const h = yield* setup();
    const sql = yield* SqlClient.SqlClient;
    yield* h.message("first", "![](shot.png)");
    yield* sql`
      WITH RECURSIVE ids(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM ids WHERE i<16385)
      INSERT INTO orchestration_v2_projection_messages
        (message_id,thread_id,role,streaming,created_at,updated_at,payload_json)
      SELECT 'extra-'||i,thread_id,role,streaming,created_at,updated_at,
        CASE WHEN i>16255 THEN payload_json ELSE '{}' END
      FROM orchestration_v2_projection_messages, ids WHERE message_id='first'
    `;
    yield* h.tool("completed");
    yield* sql`
      WITH RECURSIVE ids(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM ids WHERE i<130)
      INSERT INTO orchestration_v2_projection_turn_items
        (turn_item_id,thread_id,ordinal,type,status,updated_at,payload_json)
      SELECT 'item-'||i,thread_id,i+1,'assistant_message',status,updated_at,
        json_object('messageId','assistant-'||i,'text','![](shot.png)','streaming',0)
      FROM orchestration_v2_projection_turn_items, ids WHERE turn_item_id='completed'
    `;
    yield* h.wait("startup").pipe(Effect.provide(h.service()));
    expect(yield* h.rows).toHaveLength(131 + 130 + 1);
  }).pipe(Effect.provide(base)),
);

it.effect("keeps only the winning blob when two captures read different versions", () =>
  Effect.gen(function* () {
    const h = yield* setup();
    const digests = yield* Digest.Digest;
    const started = yield* Deferred.make<void>();
    const resume = yield* Deferred.make<void>();
    const store = yield* makeSnapshotStore(1024).pipe(
      Effect.provideService(Digest.Digest, {
        ...digests,
        digest: (algorithm, bytes) =>
          digests
            .digest(algorithm, bytes)
            .pipe(
              Effect.tap(() =>
                bytes.length === png.length
                  ? Deferred.succeed(started, undefined).pipe(
                      Effect.andThen(Deferred.await(resume)),
                    )
                  : Effect.void,
              ),
            ),
      }),
    );
    const capture = store.capture(h.threadId, "same", h.file);
    const first = yield* capture.pipe(Effect.forkChild);
    yield* Deferred.await(started);
    yield* h.fs.writeFile(h.file, new Uint8Array([...png, 1]));
    yield* capture;
    yield* Deferred.succeed(resume, undefined);
    yield* Fiber.join(first);
    expect(yield* h.fs.readDirectory(h.directory)).toEqual(
      (yield* h.rows).map((row) => row.digest),
    );
    expect(yield* h.rows).toHaveLength(1);
  }).pipe(Effect.provide(base)),
);

it.effect("removes a new blob when the reference insert is ignored", () =>
  Effect.gen(function* () {
    const h = yield* setup();
    const sql = yield* SqlClient.SqlClient;
    yield* sql`CREATE TRIGGER reject_snapshot BEFORE INSERT ON mesura_agent_image_snapshots BEGIN SELECT RAISE(IGNORE); END`;
    const store = yield* makeSnapshotStore(1024);
    yield* store.capture(h.threadId, "ignored", h.file);
    expect(yield* h.fs.readDirectory(h.directory)).toEqual([]);
  }).pipe(Effect.provide(base)),
);

it.effect.skipIf(!symlinksSupported)(
  "accepts a symlinked state directory but rejects a symlink at the blob directory",
  () =>
    Effect.gen(function* () {
      const h = yield* setup();
      const config = yield* ServerConfig.ServerConfig;
      const stateDir = h.path.join(h.root, "state");
      yield* h.fs.symlink(config.stateDir, stateDir);
      const store = yield* makeSnapshotStore(1024).pipe(
        Effect.provideService(ServerConfig.ServerConfig, { ...config, stateDir }),
      );
      yield* store.capture(h.threadId, "link", h.file);
      yield* h.fs.remove(h.file);
      const digest = (yield* h.rows)[0]!.digest;
      expect((yield* store.read(h.threadId, h.file, digest))?.bytes).toEqual(png);
      const moved = h.path.join(h.root, "moved");
      yield* h.fs.rename(h.directory, moved);
      yield* h.fs.symlink(moved, h.directory);
      expect(yield* store.read(h.threadId, h.file, digest)).toBeNull();
      expect(yield* store.lookup(h.threadId, h.file)).toBeNull();
    }).pipe(Effect.provide(base)),
);

it.effect("returns only dimensions and digest without hashing the blob until delivery", () =>
  Effect.gen(function* () {
    const h = yield* setup();
    const digests = yield* Digest.Digest;
    let hashes = 0;
    const store = yield* makeSnapshotStore(1024).pipe(
      Effect.provideService(Digest.Digest, {
        ...digests,
        digest: (algorithm, bytes) =>
          digests.digest(algorithm, bytes).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                hashes++;
              }),
            ),
          ),
      }),
    );
    yield* store.capture(h.threadId, "header", h.file);
    yield* h.fs.remove(h.file);
    const digest = (yield* h.rows)[0]!.digest;
    const lookup = yield* store.lookup(h.threadId, h.file);
    expect(hashes).toBe(1);
    expect(lookup).toEqual({ digest, dimensions: { width: 1, height: 1 } });
    expect((yield* store.read(h.threadId, h.file, digest))?.bytes).toEqual(png);
    expect(hashes).toBe(2);
  }).pipe(Effect.provide(base)),
);

it.effect("starts a provider turn while the previous image copy waits", () =>
  Effect.gen(function* () {
    const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
    const runtime = replayRuntime(turns);
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const h = yield* setup();
      const { started, resume, slow } = yield* blockCopy(h.fs);
      yield* Effect.gen(function* () {
        yield* h.wait("startup");
        yield* h.message("held", "![](shot.png)");
        yield* Deferred.await(started);
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("next"),
          threadId: h.threadId,
          messageId: MessageId.make("next"),
          text: "Next turn",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
          dispatchMode: { type: "start_immediately" },
        });
        yield* worker.drain();
        expect((yield* Ref.get(turns)).map((turn) => turn.text)).toEqual(["Next turn"]);
        yield* Deferred.succeed(resume, undefined);
        yield* h.wait("held");
      }).pipe(Effect.provide(h.service()), Effect.provideService(FileSystem.FileSystem, slow));
    }).pipe(Effect.provide(Layer.merge(runtime, infrastructure)));
  }),
);
