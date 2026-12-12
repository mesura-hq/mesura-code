import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  CommandId,
  ProviderInstanceId,
  EventId,
  MessageId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as SqlClient from "effect/sql/SqlClient";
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
} from "../orchestration-v2/testkit/CapturingCodexAdapter.ts";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import {
  applyFixtureThread,
  FIXTURE_EPOCH,
} from "../orchestration-v2/testkit/factoryCardFixtures.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as T3ProjectFileLoader from "../project/T3ProjectFileLoader.ts";
import * as BuiltInDrivers from "../sourceControl/builtInDrivers.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as Snapshots from "./AgentImageSnapshots.ts";

const infrastructure = Layer.mergeAll(
  Sqlite.layerMemory,
  ServerConfig.layerTest(process.cwd(), { prefix: "image-snapshots-" }),
  ProjectionStore.layer.pipe(Layer.provide(Sqlite.layerMemory)),
).pipe(Layer.provideMerge(Layer.merge(NodeCrypto.layer, NodeServices.layer)));
const base = Layer.mergeAll(
  EventSink.layer.pipe(Layer.provide(EventStore.layer)),
  Layer.mock(Orchestrator.OrchestratorV2)({}),
  WorkspacePaths.layer,
  NodeHttpPlatform.layer,
  Layer.succeed(BuiltInDrivers.SourceControlDrivers, []),
  Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({}),
  WorkspacePreviewRevisions.layer,
  NativeAppIconResolver.layer,
  ProjectFaviconResolver.layer.pipe(
    Layer.provide(WorkspacePaths.layer),
    Layer.provide(T3ProjectFileLoader.layer),
  ),
  AssetSigner.layer.pipe(Layer.provideMerge(ServerSecretStore.layer)),
).pipe(Layer.provideMerge(infrastructure));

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
  const message = (
    id: string,
    text: string,
    fields: Partial<OrchestrationV2ConversationMessage> = {},
  ) =>
    commit({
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
  const tool = (status: "completed" | "failed") =>
    commit({
      type: "turn-item.updated",
      id: EventId.make(status),
      threadId,
      occurredAt: FIXTURE_EPOCH,
      payload: {
        id: TurnItemId.make(status),
        type: "dynamic_tool",
        toolName: "Read",
        input: { file_path: file },
        viewedImagePath: file,
        threadId,
        runId: null,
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
    tool,
    commit,
    rows,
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
        const request = (url: string) =>
          route.pipe(
            Effect.provideService(
              HttpServerRequest.HttpServerRequest,
              HttpServerRequest.fromWeb(new Request(new URL(url, "https://server.test"))),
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

it.effect("starts a provider turn while the previous image copy waits", () =>
  Effect.gen(function* () {
    const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
    const runtime = ProviderReplayHarness.layerWithRegistry(
      { name: "agent-image-snapshots" },
      ProviderAdapterRegistry.layerSingle(
        makeCapturingCodexAdapter(turns, {
          response: "Done",
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
        }),
      ),
      { databaseLayer: Sqlite.layerMemory, runEffectWorker: false },
    );
    yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const h = yield* setup();
      const started = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      const slow = {
        ...h.fs,
        writeFile: (...args: Parameters<typeof h.fs.writeFile>) =>
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Deferred.await(resume)),
            Effect.andThen(h.fs.writeFile(...args)),
          ),
      };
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
