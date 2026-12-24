// Entry points: production MCP toolkit registration and the fork WebSocket RPC handler layer.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { AuthDiagnosticsReadScope } from "@t3tools/contracts/auth";
import { AuthSessionId, EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ClientFailureReport } from "@t3tools/contracts/clientFailures";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { WS_METHODS, WsRpcGroupMesura } from "@t3tools/contracts/rpc";
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as RpcTest from "effect/rpc/RpcTest";
import * as TestClock from "effect/testing/TestClock";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";

import * as RpcAuthorization from "../../../auth/RpcAuthorization.ts";
import { makeRpcInstrumentationLayer } from "../../../observability/RpcInstrumentation.ts";
import { layerWsRpcMesura } from "../../../wsMesura.ts";
import { makeMesuraServerScope } from "../../../wsMesura.testkit.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";

const threadId = ThreadId.make("client-failures-calling-thread");
const environmentId = EnvironmentId.make("client-failures-mcp-owner");
const minuteMs = 60 * 1000;
const now = Date.parse("2026-12-06T12:00:00.000Z");
const isoAt = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

const clientInfo = { name: "client-failures-test", version: "1.0.0" };
const clientCapabilities = {};
const protocolVersion = "2025-06-18";
const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  clientCapabilities,
  clientInfo,
  protocolVersion,
  initializePayload: { protocolVersion, capabilities: clientCapabilities, clientInfo },
  getClient: Effect.die("unused"),
});

const invocation: McpInvocationContext.McpInvocationScope = {
  environmentId,
  requestNamespace: "client-failures-provider-session",
  thread: {
    threadId,
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerSessionId: "client-failures-provider-session",
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};

const report = {
  kind: "asset-url",
  reasonCode: "http-404",
  message: "Image unavailable",
  surface: "chat-image",
  environmentId,
  threadId,
  firstSeenAt: isoAt(now - 61 * minuteMs),
  lastSeenAt: isoAt(now - 61 * minuteMs),
  count: 1,
} satisfies ClientFailureReport;

const identity = {
  sessionId: AuthSessionId.make("client-failures-mcp-device"),
  clientLabel: "Paired desktop",
  clientSurface: "desktop",
} as const;

const resultRows = (result: unknown): unknown =>
  typeof result === "object" && result !== null && "records" in result ? result.records : result;

it.effect("client failures fence AC6: an agent sees the same rows as the RPC for its thread", () =>
  Effect.gen(function* () {
    expect(McpHttpServer.layerClientFailuresToolkit).toBeDefined();
    const { ClientFailureLog } = yield* Effect.promise(
      () => import("../../../clientFailures/ClientFailureLog.ts"),
    );
    const { context } = yield* makeMesuraServerScope();
    const services = Layer.succeedContext(context);
    const log = yield* ClientFailureLog.pipe(Effect.provide(context));

    yield* TestClock.setTime(now - 61 * minuteMs);
    yield* log.record([{ ...report, resource: "too-early.png" }], identity);
    yield* TestClock.setTime(now - 2 * minuteMs);
    yield* log.record(
      [
        { ...report, resource: "own-image.png" },
        { ...report, kind: "media-load", resource: "different-kind.png" },
        {
          ...report,
          threadId: ThreadId.make("client-failures-other-thread"),
          resource: "other.png",
        },
      ],
      identity,
    );
    yield* TestClock.setTime(now);
    const registration = McpHttpServer.layerClientFailuresToolkit.pipe(
      Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
      Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
      Layer.provide(services),
    );
    const server = yield* McpServer.McpServer.pipe(Effect.provide(registration));
    const tool = server.tools.find(({ tool }) => tool.name === "t3_client_failures");
    expect(tool?.tool.annotations).toMatchObject({ readOnlyHint: true, idempotentHint: true });

    const rpc = yield* RpcTest.makeClient(WsRpcGroupMesura).pipe(
      Effect.provide(
        Layer.mergeAll(
          layerWsRpcMesura.pipe(Layer.provide(services)),
          RpcAuthorization.layer([AuthDiagnosticsReadScope]),
          makeRpcInstrumentationLayer({ userAgent: undefined, surface: undefined }),
        ),
      ),
    );
    const kind = report.kind;
    const limit = 10;
    const called = yield* server
      .callTool({ name: "t3_client_failures", arguments: { kind, limit } })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
        Effect.provideService(McpSchema.McpServerClient, mcpClient),
      );
    expect(called.isError).not.toBe(true);
    const since = isoAt(now - 60 * minuteMs);
    const listed = yield* rpc[WS_METHODS.clientFailuresList]({ threadId, kind, since, limit });
    expect(resultRows(listed)).toMatchObject([
      { threadId, kind, resource: "own-image.png", clientLabel: identity.clientLabel },
    ]);
    expect(resultRows(called.structuredContent)).toEqual(resultRows(listed));
  }).pipe(Effect.scoped, Effect.provide(NodeCrypto.layer)),
);

const openToolServer = Effect.fn("ClientFailuresToolTest.openToolServer")(function* () {
  const { ClientFailureLog } = yield* Effect.promise(
    () => import("../../../clientFailures/ClientFailureLog.ts"),
  );
  const { context } = yield* makeMesuraServerScope();
  const log = yield* ClientFailureLog.pipe(Effect.provide(context));
  const server = yield* McpServer.McpServer.pipe(
    Effect.provide(
      McpHttpServer.layerClientFailuresToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
        Layer.provide(Layer.succeedContext(context)),
      ),
    ),
  );
  const call = (scope: McpInvocationContext.McpInvocationScope, args: Record<string, unknown>) =>
    server
      .callTool({ name: "t3_client_failures", arguments: args })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, mcpClient),
      );
  return { log, server, call };
});

const outsideClient: McpInvocationContext.McpInvocationScope = {
  ...invocation,
  thread: undefined,
  client: { sessionId: "client-failures-outside", label: "Outside client", access: "read-only" },
};

it.effect("client failures review P1-2: outside MCP clients neither see nor call the tool", () =>
  Effect.gen(function* () {
    const { log, server, call } = yield* openToolServer();
    yield* TestClock.setTime(now);
    yield* log.record([{ ...report, resource: "private-path.png" }], identity);

    const registered = server.tools.find(({ tool }) => tool.name === "t3_client_failures");
    const enabledWhen = Context.getOrUndefined(
      registered?.annotations ?? Context.empty(),
      McpSchema.EnabledWhen,
    );
    const profile = { protocolVersion, capabilities: clientCapabilities, clientInfo };
    const visibleTo = (scope: McpInvocationContext.McpInvocationScope) =>
      Effect.sync(() => enabledWhen?.(profile) ?? true).pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
      );
    expect(yield* visibleTo(outsideClient)).toBe(false);
    expect(yield* visibleTo(invocation)).toBe(true);

    // The server refuses a hidden tool as unknown; `readsAsCaller` refuses it behind that too.
    const refused = yield* call(outsideClient, {}).pipe(Effect.exit);
    expect(refused).toMatchObject({ _tag: "Failure" });
    expect(JSON.stringify(refused)).not.toContain("private-path.png");
  }).pipe(Effect.scoped, Effect.provide(NodeCrypto.layer)),
);

it.effect(
  "client failures review P1-5: a thread agent reaches failures that belong to no thread",
  () =>
    Effect.gen(function* () {
      const { log, call } = yield* openToolServer();
      yield* TestClock.setTime(now);
      const { threadId: _thread, ...environmentLevel } = report;
      yield* log.record(
        [
          { ...environmentLevel, kind: "connection", reasonCode: "socket-closed", resource: "ws" },
          { ...report, resource: "own-image.png" },
        ],
        identity,
      );
      const rows = (result: { readonly structuredContent?: unknown }) =>
        (resultRows(result.structuredContent) as ReadonlyArray<{ resource?: string }>).map(
          ({ resource }) => resource,
        );
      expect(rows(yield* call(invocation, {}))).toEqual(["own-image.png"]);
      expect(rows(yield* call(invocation, { allThreads: true }))).toEqual(["own-image.png", "ws"]);
      expect(rows(yield* call(invocation, { allThreads: true, kind: "connection" }))).toEqual([
        "ws",
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeCrypto.layer)),
);
