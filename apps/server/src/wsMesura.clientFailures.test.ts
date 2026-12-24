// Mesura: client failure reports over a real WebSocket. `makeWsRoute` serves only the fork's
// handlers, identified by `provideMesuraRpcSession` as `ws.ts` does for every connection.
import * as NodeHttp from "node:http";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { WebSocket } from "@effect/platform-node/NodeWS";
import { expect, it } from "@effect/vitest";
import { AuthDiagnosticsReadScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { AuthSessionId, EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  ORCHESTRATION_PROTOCOL_QUERY_PARAM,
  ORCHESTRATION_PROTOCOL_VERSION,
} from "@t3tools/contracts/environment";
import { WS_METHODS, WsRpcGroupMesura } from "@t3tools/contracts/rpc";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as Layer from "effect/Layer";
import type * as RpcMessage from "effect/rpc/RpcMessage";
import * as RpcServer from "effect/rpc/RpcServer";
import * as SqlClient from "effect/sql/SqlClient";

import { layerTestAnalytics } from "../testkit/AnalyticsFixtures.ts";
import { makeMcpTestBaseLayer } from "../testkit/McpToolkitSupport.ts";
import * as EnvironmentAuth from "./auth/EnvironmentAuth.ts";
import * as PairingGrantStore from "./auth/PairingGrantStore.ts";
import * as SessionStore from "./auth/SessionStore.ts";
import * as ServerEnvironment from "./environment/ServerEnvironment.ts";
import * as RpcInstrumentation from "./observability/RpcInstrumentation.ts";
import * as Ws from "./ws.ts";
import { layerWsRpcMesura } from "./wsMesura.ts";
import { makeMesuraServerScope } from "./wsMesura.testkit.ts";

const failureSessionId = AuthSessionId.make("client-failures-authenticated");
const failureReportTime = "2026-12-06T12:00:00.000Z";
const failureReport = {
  kind: "asset-url",
  reasonCode: "http-404",
  message: "Image unavailable",
  surface: "chat-image",
  environmentId: EnvironmentId.make("client-failures-ws-owner"),
  firstSeenAt: failureReportTime,
  lastSeenAt: failureReportTime,
  count: 1,
} as const;

const layerAuth = EnvironmentAuth.layer.pipe(
  Layer.provideMerge(Layer.mergeAll(SessionStore.layer, PairingGrantStore.layer)),
  Layer.provide(
    ServerEnvironment.layerIdentity.pipe(
      Layer.provideMerge(makeMcpTestBaseLayer({ prefix: "t3-ws-mesura-" })),
    ),
  ),
);

/** Accepts every upgrade as `failureSessionId`, whose stored row the test writes itself. */
const layerAcceptedSession = Layer.mergeAll(
  Layer.effect(
    EnvironmentAuth.EnvironmentAuth,
    Effect.map(EnvironmentAuth.EnvironmentAuth, (base) =>
      EnvironmentAuth.EnvironmentAuth.of({
        ...base,
        authenticateWebSocketUpgrade: () =>
          Effect.succeed({
            sessionId: failureSessionId,
            subject: "client-failures-pairing",
            method: "bearer-access-token",
            scopes: [AuthOrchestrationReadScope, AuthDiagnosticsReadScope],
          }),
      }),
    ),
  ),
  Layer.effect(
    SessionStore.SessionStore,
    Effect.map(SessionStore.SessionStore, (base) =>
      SessionStore.SessionStore.of({
        ...base,
        markConnected: () => Effect.void,
        markDisconnected: () => Effect.void,
        awaitInvalidation: () => Effect.never,
      }),
    ),
  ),
  layerTestAnalytics,
).pipe(Layer.provide(layerAuth));

const openMesuraSocket = Effect.fn("WsMesuraTest.openSocket")(function* (query: string) {
  const serverScope = yield* makeMesuraServerScope();
  const route = Ws.makeWsRoute((connection) =>
    RpcServer.make(
      WsRpcGroupMesura.middleware(RpcInstrumentation.RpcInstrumentation),
      Ws.WS_RPC_SERVER_OPTIONS,
    ).pipe(
      Effect.provide(
        Layer.merge(
          connection.middleware,
          layerWsRpcMesura.pipe(
            Ws.provideMesuraRpcSession(connection),
            Layer.provide(Layer.succeedContext(serverScope.context)),
          ),
        ),
      ),
    ),
  );
  const context = yield* Layer.build(
    HttpRouter.serve(route, { disableListenLog: true }).pipe(
      Layer.provideMerge(
        NodeHttpServer.layer(NodeHttp.createServer, { host: "127.0.0.1", port: 0 }),
      ),
      Layer.provide(Layer.merge(layerAcceptedSession, NodeCrypto.layer)),
    ),
  );
  const server = Context.get(context, HttpServer.HttpServer);
  const origin = HttpServer.formatAddress(server.address).replace(/^http/, "ws");
  const socket = yield* Effect.acquireRelease(
    Effect.sync(
      () =>
        new WebSocket(
          `${origin}/ws?${ORCHESTRATION_PROTOCOL_QUERY_PARAM}=${ORCHESTRATION_PROTOCOL_VERSION}${query}`,
          { origin: "t3code://app" },
        ),
    ),
    (socket) => Effect.sync(() => socket.terminate()),
  );
  yield* Effect.promise(
    () =>
      new Promise<void>((resolve, reject) => {
        socket.once("open", resolve);
        socket.once("error", reject);
      }),
  );
  return { socket, sql: Context.get(serverScope.context, SqlClient.SqlClient) };
});

const openClientFailuresSocket = Effect.fn("WsMesuraTest.openClientFailuresSocket")(function* (
  query = "",
) {
  const fixture = yield* openMesuraSocket(query);
  yield* fixture.sql`
    INSERT INTO auth_sessions
      (session_id, subject, scopes, method, client_label, client_surface, issued_at, expires_at)
    VALUES
      (${failureSessionId}, 'paired-device', '[]', 'bearer-access-token', 'Paired desktop',
        'desktop', ${failureReportTime}, '2099-01-01T00:00:00.000Z'),
      ('forged-session', 'different-device', '[]', 'bearer-access-token', 'Other device',
        'web', ${failureReportTime}, '2099-01-01T00:00:00.000Z')
  `;
  return fixture;
});

const requestWsFixture = (socket: WebSocket, tag: string, payload: unknown) =>
  Effect.promise(
    () =>
      new Promise<RpcMessage.FromServerEncoded>((resolve, reject) => {
        const cleanup = () => {
          socket.off("message", onMessage);
          socket.off("error", onError);
          socket.off("close", onClose);
        };
        const onError = (error: Error) => {
          cleanup();
          reject(error);
        };
        const onClose = (code: number) =>
          onError(new Error(`WebSocket closed before reply: ${code}`));
        const onMessage = (raw: { toString(): string }) => {
          cleanup();
          try {
            resolve(JSON.parse(raw.toString()) as RpcMessage.FromServerEncoded);
          } catch (error) {
            reject(error);
          }
        };
        socket.once("message", onMessage);
        socket.once("error", onError);
        socket.once("close", onClose);
        socket.send(
          JSON.stringify({
            _tag: "Request",
            id: "ws-fixture-request",
            tag,
            payload,
            headers: [],
          } satisfies RpcMessage.RequestEncoded),
        );
      }),
  );

it.live("client failures fence AC1: the WebSocket report stores authenticated identity", () =>
  Effect.gen(function* () {
    expect([...WsRpcGroupMesura.requests.keys()]).toContain("clientFailures.report");
    const { socket, sql } = yield* openClientFailuresSocket();
    const response = yield* requestWsFixture(socket, WS_METHODS.clientFailuresReport, {
      sessionId: "forged-session",
      clientLabel: "Forged top-level label",
      clientSurface: "web",
      reports: [
        {
          ...failureReport,
          resource: "one.png",
          sessionId: "forged-session",
          clientLabel: "Forged label",
          clientSurface: "mobile",
        },
        { ...failureReport, resource: "two.png" },
      ],
    });
    expect(response).toMatchObject({ _tag: "Exit", exit: { _tag: "Success" } });
    expect(
      yield* sql`
      SELECT resource, session_id, client_label, client_surface
      FROM mesura_client_failures ORDER BY resource
    `,
    ).toEqual(
      ["one.png", "two.png"].map((resource) => ({
        resource,
        session_id: failureSessionId,
        client_label: "Paired desktop",
        client_surface: "desktop",
      })),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeCrypto.layer)),
);

it.live(
  "client failures fence AC2: oversized WebSocket reports fail atomically with a typed error",
  () =>
    Effect.gen(function* () {
      expect([...WsRpcGroupMesura.requests.keys()]).toContain("clientFailures.report");
      const { socket, sql } = yield* openClientFailuresSocket();
      const batches = [
        Array.from({ length: 51 }, () => failureReport),
        [failureReport, { ...failureReport, reasonCode: "x".repeat(121) }],
        [failureReport, { ...failureReport, message: "x".repeat(2001) }],
        [failureReport, { ...failureReport, surface: "x".repeat(201) }],
        [failureReport, { ...failureReport, resource: "x".repeat(4001) }],
        [failureReport, { ...failureReport, detail: { context: "x".repeat(8000) } }],
      ];
      for (const batch of batches) {
        const response = yield* requestWsFixture(socket, WS_METHODS.clientFailuresReport, {
          reports: batch,
        });
        expect(response).toMatchObject({
          _tag: "Exit",
          exit: {
            _tag: "Failure",
            cause: [{ _tag: "Fail", error: { _tag: "ClientFailureReportInvalidError" } }],
          },
        });
        expect(yield* sql`SELECT count(*) AS total FROM mesura_client_failures`).toEqual([
          { total: 0 },
        ]);
      }
      const atLimit = yield* requestWsFixture(socket, WS_METHODS.clientFailuresReport, {
        reports: Array.from({ length: 50 }, () => failureReport),
      });
      expect(atLimit).toMatchObject({ _tag: "Exit", exit: { _tag: "Success" } });
      expect(yield* sql`SELECT count(*) AS total FROM mesura_client_failures`).toEqual([
        { total: 50 },
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeCrypto.layer)),
);

it.live("client failures review P1-3: a report records the surface its connection presented", () =>
  Effect.gen(function* () {
    const { socket, sql } = yield* openClientFailuresSocket("&clientSurface=web");
    // A normally issued session row carries no surface; the connection's is the one it reported.
    yield* sql`UPDATE auth_sessions SET client_surface = NULL WHERE session_id = ${failureSessionId}`;
    const response = yield* requestWsFixture(socket, WS_METHODS.clientFailuresReport, {
      reports: [{ ...failureReport, resource: "phone.png" }],
    });
    expect(response).toMatchObject({ _tag: "Exit", exit: { _tag: "Success" } });
    expect(yield* sql`SELECT client_label, client_surface FROM mesura_client_failures`).toEqual([
      { client_label: "Paired desktop", client_surface: "web" },
    ]);
  }).pipe(Effect.scoped, Effect.provide(NodeCrypto.layer)),
);
