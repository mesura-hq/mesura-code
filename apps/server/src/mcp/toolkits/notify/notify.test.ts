/**
 * Entry point: `McpServer.callTool` on `McpHttpServer.layerNotifyToolkit` with real
 * `PushSubscriptions`, `PushSender`, `VapidKeys`, `ClientPresence`, and an in-process
 * RFC 8291 fake push service.
 */
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  IsoDateTime,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { PushNotificationPayload } from "@t3tools/contracts/pushNotifications";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";

import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
import { makeRun, runEvent, threadCreatedEvent } from "../../../../testkit/PersistenceFixtures.ts";
import * as ServerSecretStore from "../../../auth/ServerSecretStore.ts";
import * as EventSink from "../../../orchestration-v2/EventSink.ts";
import * as ProjectStore from "../../../orchestration-v2/ProjectStore.ts";
import * as ClientPresence from "../../../push/ClientPresence.ts";
import {
  fakePushService,
  makeBrowserSubscription,
  type CapturedPush,
  type FakeBrowserSubscription,
} from "../../../push/fakePushService.testFixtures.ts";
import * as PushSender from "../../../push/PushSender.ts";
import * as PushSubscriptions from "../../../push/PushSubscriptions.ts";
import * as VapidKeys from "../../../push/vapidKeys.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import * as McpToolExposure from "../../McpToolExposure.ts";

const environmentId = EnvironmentId.make("env-notify-test");
const threadId = ThreadId.make("thread-notify-1");
const projectId = ProjectId.make("proj-vigilia");
const FCM = "https://fcm.googleapis.com/fcm/send";
const decodePayload = Schema.decodeUnknownSync(PushNotificationPayload);
const decryptPayload = (phone: FakeBrowserSubscription, req: CapturedPush) =>
  decodePayload(JSON.parse(new TextDecoder().decode(phone.decrypt(req.body))));

const makeThreadScope = (id: ThreadId): McpInvocationContext.McpInvocationScope => ({
  environmentId,
  requestNamespace: `notify-session:${id}`,
  thread: {
    threadId: id,
    providerSessionId: `notify-session:${id}`,
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  issuedAt: 0,
  capabilities: new Set(["orchestration"]),
});

const threadScope = makeThreadScope(threadId);

const outsideClientScope: McpInvocationContext.McpInvocationScope = {
  environmentId,
  requestNamespace: "client:outside",
  thread: undefined,
  client: { sessionId: "outside", label: "External MCP", access: "full-access" },
  issuedAt: 0,
  capabilities: new Set(["orchestration"]),
};

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "notify-test", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "notify-test", version: "1" },
  },
  getClient: Effect.die("unused"),
});

const parseToolJson = (result: McpSchema.CallToolResult): unknown => {
  const first = result.content[0];
  assert.strictEqual(first?.type, "text");
  return JSON.parse((first as { readonly text: string }).text);
};

const makeTestLayer = (options: {
  readonly httpClient: Layer.Layer<import("effect/http/HttpClient").HttpClient>;
  readonly projectTitle?: string | null;
  readonly threadIds?: ReadonlyArray<ThreadId>;
  readonly linkOriginByThread?: Readonly<
    Record<string, import("@t3tools/contracts/orchestrationV2").OrchestrationV2LinkOrigin>
  >;
}) => {
  const layerBase = McpToolkitSupport.makeMcpTestBaseLayer({
    prefix: "t3-mcp-notify-",
    name: "mcp-notify",
    environmentDescriptor: {
      environmentId,
      label: "Notify Test",
      platform: { os: "linux", arch: "x64" },
      serverVersion: "0.0.0",
      capabilities: { repositoryIdentity: false },
    },
  });

  const seededThreadIds = options.threadIds ?? [threadId];
  const projectTitle = options.projectTitle === undefined ? "Vigilia" : options.projectTitle;
  const seedThread = Layer.effectDiscard(
    Effect.gen(function* () {
      const eventSink = yield* EventSink.EventSinkV2;
      const projectStore = yield* ProjectStore.ProjectStoreV2;
      if (projectTitle !== null) {
        const now = IsoDateTime.make("2026-12-27T00:00:00.000Z");
        yield* projectStore.apply({
          sequence: 1,
          aggregateKind: "project",
          aggregateId: projectId,
          eventId: EventId.make("seed:notify:project"),
          type: "project.created",
          occurredAt: now,
          commandId: null,
          causationEventId: null,
          correlationId: null,
          metadata: {},
          payload: {
            projectId,
            title: projectTitle,
            workspaceRoot: "/tmp/vigilia",
            defaultModelSelection: null,
            scripts: [],
            createdAt: now,
            updatedAt: now,
          },
        });
      }
      const events = seededThreadIds.flatMap((id, index) => {
        const linkOrigin = options.linkOriginByThread?.[id];
        const liveShell = {
          ...McpToolAccessTestkit.liveThreadShell(id, {
            activeRunId: RunId.make(`run:notify:${index}`),
          }),
          projectId,
          ...(linkOrigin === undefined ? {} : { linkOrigin }),
        };
        const created = threadCreatedEvent(
          `seed:notify:thread:${index}`,
          McpToolAccessTestkit.idleThreadProjection(liveShell).thread,
        );
        const run = makeRun(liveShell.id, liveShell.activeRunId!, liveShell.createdAt, {
          providerInstanceId: liveShell.providerInstanceId,
          modelSelection: liveShell.modelSelection,
          userMessageId: MessageId.make(`msg:notify:${index}`),
          status: "running",
          startedAt: null,
        });
        return [created, runEvent(`seed:notify:run:${index}`, "run.created", run)];
      });
      yield* eventSink.write({ events });
    }),
  ).pipe(Layer.provideMerge(layerBase));

  const layerPush = PushSubscriptions.layer.pipe(
    Layer.provideMerge(PushSender.layer),
    Layer.provideMerge(VapidKeys.layer),
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(options.httpClient),
  );

  const layerPresence = ClientPresence.layer;

  return McpHttpServer.layerNotifyToolkit.pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provideMerge(McpProviderSessions.layer),
    Layer.provideMerge(layerPush),
    Layer.provideMerge(layerPresence),
    Layer.provideMerge(seedThread),
  );
};

const callNotify = (
  argumentsPayload: Record<string, unknown>,
  scope: McpInvocationContext.McpInvocationScope = threadScope,
) =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    return yield* server
      .callTool({ name: "t3_notify", arguments: argumentsPayload })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
        Effect.provideService(McpSchema.McpServerClient, mcpClient),
      );
  });

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))(
  "NotifyToolkit (t3_notify)",
  (it) => {
    it.effect(
      "delivers encrypted push to subscribed devices with server-derived url and namespaced tag",
      () =>
        Effect.gen(function* () {
          const push = yield* fakePushService();
          const phone = makeBrowserSubscription(`${FCM}/notify-ok`);

          const result = yield* Effect.gen(function* () {
            const subs = yield* PushSubscriptions.PushSubscriptions;
            // Routine notification preferences all OFF; explicit t3_notify still delivers.
            yield* subs.subscribe({
              endpoint: phone.endpoint,
              keys: phone.keys,
              label: "Pixel",
              preferences: { approval: false, input: false, failed: false, completed: false },
            });
            return yield* callNotify({
              title: "Vigilia · Alerta",
              body: "Conversa no responde en Pallás y Vita.",
              tag: "conversa-outage",
            });
          }).pipe(Effect.provide(makeTestLayer({ httpClient: push.httpClient })));

          assert.isFalse(Boolean(result.isError));
          expect(parseToolJson(result)).toEqual({
            outcome: "delivered",
            attempted: 1,
            delivered: 1,
            gone: 0,
            failed: 0,
            tag: `agent-notify:${environmentId}:${threadId}:conversa-outage`,
          });

          assert.strictEqual(push.requests.length, 1);
          expect(decryptPayload(phone, push.requests[0]!)).toEqual({
            title: "Vigilia · Alerta",
            body: "Conversa no responde en Pallás y Vita.",
            tag: `agent-notify:${environmentId}:${threadId}:conversa-outage`,
            url: `/${encodeURIComponent(environmentId)}/${encodeURIComponent(threadId)}`,
          });
        }).pipe(Effect.scoped),
    );

    it.effect("defaults title to project title and falls back to Mesura Code when absent", () =>
      Effect.gen(function* () {
        const push = yield* fakePushService();
        const phone = makeBrowserSubscription(`${FCM}/notify-title`);

        yield* Effect.gen(function* () {
          const subs = yield* PushSubscriptions.PushSubscriptions;
          yield* subs.subscribe({
            endpoint: phone.endpoint,
            keys: phone.keys,
            label: "Pixel",
            preferences: { approval: true, input: true, failed: true, completed: false },
          });
          yield* callNotify({ body: "Revisión lista." });
        }).pipe(
          Effect.provide(makeTestLayer({ httpClient: push.httpClient, projectTitle: "Vigilia" })),
        );

        expect(decryptPayload(phone, push.requests[0]!).title).toBe("Vigilia");

        const push2 = yield* fakePushService();
        const phone2 = makeBrowserSubscription(`${FCM}/notify-fallback`);
        yield* Effect.gen(function* () {
          const subs = yield* PushSubscriptions.PushSubscriptions;
          yield* subs.subscribe({
            endpoint: phone2.endpoint,
            keys: phone2.keys,
            label: "Pixel",
            preferences: { approval: true, input: true, failed: true, completed: false },
          });
          yield* callNotify({ body: "Fallback title test." });
        }).pipe(
          Effect.provide(makeTestLayer({ httpClient: push2.httpClient, projectTitle: null })),
        );

        expect(decryptPayload(phone2, push2.requests[0]!).title).toBe("Mesura Code");
      }).pipe(Effect.scoped),
    );

    it.effect("respectPresence suppresses when desktop is active and sends when false", () =>
      Effect.gen(function* () {
        const push = yield* fakePushService();
        const phone = makeBrowserSubscription(`${FCM}/notify-presence`);

        const { suppressed, forced } = yield* Effect.gen(function* () {
          const subs = yield* PushSubscriptions.PushSubscriptions;
          const presence = yield* ClientPresence.ClientPresence;
          yield* subs.subscribe({
            endpoint: phone.endpoint,
            keys: phone.keys,
            label: "Pixel",
            preferences: { approval: true, input: true, failed: true, completed: false },
          });
          yield* presence.report("desktop-conn-1", true);

          const suppressed = yield* callNotify({ body: "Aviso normal" });
          const forced = yield* callNotify({ body: "Alerta urgente", respectPresence: false });
          return { suppressed, forced };
        }).pipe(Effect.provide(makeTestLayer({ httpClient: push.httpClient })));

        expect(parseToolJson(suppressed)).toEqual({
          outcome: "suppressed_active_client",
          attempted: 0,
          delivered: 0,
          gone: 0,
          failed: 0,
          tag: `agent-notify:${environmentId}:${threadId}`,
        });
        expect(parseToolJson(forced)).toEqual({
          outcome: "delivered",
          attempted: 1,
          delivered: 1,
          gone: 0,
          failed: 0,
          tag: `agent-notify:${environmentId}:${threadId}`,
        });
        assert.strictEqual(push.requests.length, 1);
        expect(decryptPayload(phone, push.requests[0]!).body).toBe("Alerta urgente");
      }).pipe(Effect.scoped),
    );

    it.effect("returns no_subscriptions cleanly when zero devices are subscribed", () =>
      Effect.gen(function* () {
        const push = yield* fakePushService();
        const result = yield* callNotify({ body: "Sin dispositivos" }).pipe(
          Effect.provide(makeTestLayer({ httpClient: push.httpClient })),
        );
        assert.isFalse(Boolean(result.isError));
        expect(parseToolJson(result)).toEqual({
          outcome: "no_subscriptions",
          attempted: 0,
          delivered: 0,
          gone: 0,
          failed: 0,
          tag: `agent-notify:${environmentId}:${threadId}`,
        });
        assert.strictEqual(push.requests.length, 0);
      }).pipe(Effect.scoped),
    );

    it.effect("returns failed when all subscribed devices fail or expire", () =>
      Effect.gen(function* () {
        const expired = makeBrowserSubscription(`${FCM}/notify-410`);
        const broken = makeBrowserSubscription(`${FCM}/notify-500`);
        const push = yield* fakePushService((path) =>
          path.endsWith("/notify-410") ? 410 : path.endsWith("/notify-500") ? 500 : 201,
        );

        const result = yield* Effect.gen(function* () {
          const subs = yield* PushSubscriptions.PushSubscriptions;
          const prefs = { approval: true, input: true, failed: true, completed: false };
          yield* subs.subscribe({
            endpoint: expired.endpoint,
            keys: expired.keys,
            label: "Old",
            preferences: prefs,
          });
          yield* subs.subscribe({
            endpoint: broken.endpoint,
            keys: broken.keys,
            label: "Err",
            preferences: prefs,
          });
          return yield* callNotify({ body: "Fallo total" });
        }).pipe(Effect.provide(makeTestLayer({ httpClient: push.httpClient })));

        assert.isFalse(Boolean(result.isError));
        expect(parseToolJson(result)).toEqual({
          outcome: "failed",
          attempted: 2,
          delivered: 0,
          gone: 1,
          failed: 1,
          tag: `agent-notify:${environmentId}:${threadId}`,
        });
      }).pipe(Effect.scoped),
    );

    it.effect("rejects outside clients, invalid tags, empty bodies, and unknown arguments", () =>
      Effect.gen(function* () {
        const push = yield* fakePushService();
        const layer = makeTestLayer({ httpClient: push.httpClient });

        const outsideRes = yield* callNotify({ body: "No debe pasar" }, outsideClientScope).pipe(
          Effect.provide(layer),
          Effect.flip,
        );
        expect(outsideRes).toMatchObject({ _tag: "InvalidParams" });

        const controlBody = yield* callNotify({
          body: "\u0000\u0007\u001b\u007f",
        }).pipe(Effect.provide(layer));
        assert.isTrue(Boolean(controlBody.isError));

        const controlTitle = yield* callNotify({
          title: "\u0000\u001f",
          body: "Visible",
        }).pipe(Effect.provide(layer));
        assert.isTrue(Boolean(controlTitle.isError));

        const badTag = yield* callNotify({ body: "Hola", tag: "../other/thread" }).pipe(
          Effect.provide(layer),
          Effect.flip,
        );
        expect(badTag).toMatchObject({ _tag: "InvalidParams" });

        const emptyBody = yield* callNotify({ body: "   " }).pipe(
          Effect.provide(layer),
          Effect.flip,
        );
        expect(emptyBody).toMatchObject({ _tag: "InvalidParams" });

        const spoofUrl = yield* callNotify({
          body: "Hola",
          url: "https://evil.example",
        }).pipe(Effect.provide(layer), Effect.flip);
        expect(spoofUrl).toMatchObject({ _tag: "InvalidParams" });

        assert.strictEqual(push.requests.length, 0);
      }).pipe(Effect.scoped),
    );

    it.effect(
      "tool_search discovers t3_notify for notify, push, notification, and alert queries",
      () =>
        Effect.gen(function* () {
          const push = yield* fakePushService();
          const names = yield* Effect.gen(function* () {
            const server = yield* McpServer.McpServer;
            const exposure = McpToolExposure.make(
              () =>
                server.tools.map(({ tool }) => ({
                  name: tool.name,
                  description: tool.description ?? "",
                  inputSchema: tool.inputSchema,
                })),
              () => Effect.void,
            );
            const found: Record<string, ReadonlyArray<string>> = {};
            for (const query of ["notify", "push", "notification", "alert"]) {
              const res = yield* exposure.search("session-1", query, { mode: "deferred-proxy" });
              found[query] = res.tools.map((t) => t.name);
            }
            return found;
          }).pipe(Effect.provide(makeTestLayer({ httpClient: push.httpClient })));

          for (const query of ["notify", "push", "notification", "alert"]) {
            expect(names[query]).toContain("t3_notify");
          }
        }).pipe(Effect.scoped),
    );

    it.effect("encodes thread identifiers in tags so distinct threads never collide", () =>
      Effect.gen(function* () {
        const push = yield* fakePushService();
        const phone = makeBrowserSubscription(`${FCM}/notify-tag-collision`);
        const firstThread = ThreadId.make("monitor");
        const colonThread = ThreadId.make("monitor:daily");

        yield* Effect.gen(function* () {
          const subs = yield* PushSubscriptions.PushSubscriptions;
          yield* subs.subscribe({
            endpoint: phone.endpoint,
            keys: phone.keys,
            label: "Pixel",
            preferences: { approval: true, input: true, failed: true, completed: false },
          });
          const resA = yield* callNotify(
            { body: "From monitor with tag daily", tag: "daily" },
            makeThreadScope(firstThread),
          );
          const resB = yield* callNotify(
            { body: "From monitor:daily without tag" },
            makeThreadScope(colonThread),
          );
          assert.isFalse(Boolean(resA.isError));
          assert.isFalse(Boolean(resB.isError));
        }).pipe(
          Effect.provide(
            makeTestLayer({
              httpClient: push.httpClient,
              threadIds: [firstThread, colonThread],
            }),
          ),
        );

        assert.strictEqual(push.requests.length, 2);
        const tagA = decryptPayload(phone, push.requests[0]!).tag;
        const tagB = decryptPayload(phone, push.requests[1]!).tag;
        expect(tagA).toBe(`agent-notify:${environmentId}:monitor:daily`);
        expect(tagB).toBe(`agent-notify:${environmentId}:monitor%3Adaily`);
        expect(tagA).not.toBe(tagB);
      }).pipe(Effect.scoped),
    );

    it.effect(
      "truncates long Unicode project titles on code point boundaries without lone surrogates",
      () =>
        Effect.gen(function* () {
          const push = yield* fakePushService();
          const phone = makeBrowserSubscription(`${FCM}/notify-unicode-title`);
          const emojiTitle = `${"a".repeat(119)}🎉extra`;

          yield* Effect.gen(function* () {
            const subs = yield* PushSubscriptions.PushSubscriptions;
            yield* subs.subscribe({
              endpoint: phone.endpoint,
              keys: phone.keys,
              label: "Pixel",
              preferences: { approval: true, input: true, failed: true, completed: false },
            });
            const res = yield* callNotify({ body: "Unicode project title test." });
            assert.isFalse(Boolean(res.isError));
          }).pipe(
            Effect.provide(
              makeTestLayer({ httpClient: push.httpClient, projectTitle: emojiTitle }),
            ),
          );

          const deliveredTitle = decryptPayload(phone, push.requests[0]!).title;
          expect(deliveredTitle).toBe(`${"a".repeat(119)}🎉`);
          expect(deliveredTitle.isWellFormed()).toBe(true);
        }).pipe(Effect.scoped),
    );

    it.effect(
      "rejects assembled payloads exceeding the Web Push size limit before broadcasting",
      () =>
        Effect.gen(function* () {
          const push = yield* fakePushService();
          const phone = makeBrowserSubscription(`${FCM}/notify-oversized`);
          const hugeThreadId = ThreadId.make("🚨".repeat(190));

          const res = yield* Effect.gen(function* () {
            const subs = yield* PushSubscriptions.PushSubscriptions;
            yield* subs.subscribe({
              endpoint: phone.endpoint,
              keys: phone.keys,
              label: "Pixel",
              preferences: { approval: true, input: true, failed: true, completed: false },
            });
            return yield* callNotify(
              {
                title: "🔥".repeat(60),
                body: "⚠️".repeat(150),
                tag: "a".repeat(80),
              },
              makeThreadScope(hugeThreadId),
            );
          }).pipe(
            Effect.provide(
              makeTestLayer({
                httpClient: push.httpClient,
                threadIds: [hugeThreadId],
              }),
            ),
          );

          assert.isTrue(Boolean(res.isError));
          assert.strictEqual(push.requests.length, 0);
        }).pipe(Effect.scoped),
    );

    it.effect("denies fenced peer-linked threads with capability_denied and sends no push", () =>
      Effect.gen(function* () {
        const push = yield* fakePushService();
        const phone = makeBrowserSubscription(`${FCM}/notify-fenced-peer`);
        const linkedThread = ThreadId.make("thread-from-peer");

        const res = yield* Effect.gen(function* () {
          const subs = yield* PushSubscriptions.PushSubscriptions;
          yield* subs.subscribe({
            endpoint: phone.endpoint,
            keys: phone.keys,
            label: "Pixel",
            preferences: { approval: true, input: true, failed: true, completed: false },
          });
          return yield* callNotify(
            { body: "Should be denied", respectPresence: false },
            makeThreadScope(linkedThread),
          );
        }).pipe(
          Effect.provide(
            makeTestLayer({
              httpClient: push.httpClient,
              threadIds: [linkedThread],
              linkOriginByThread: {
                [linkedThread]: {
                  sessionId: "peer-session-1",
                  label: "Remote Laptop",
                  access: "auto",
                },
              },
            }),
          ),
        );

        assert.isTrue(Boolean(res.isError));
        expect(parseToolJson(res)).toMatchObject({ code: "capability_denied" });
        assert.strictEqual(push.requests.length, 0);
      }).pipe(Effect.scoped),
    );

    it.effect("rejects dot-segment thread IDs that would resolve to the wrong route", () =>
      Effect.gen(function* () {
        const push = yield* fakePushService();
        const phone = makeBrowserSubscription(`${FCM}/notify-dot-thread`);
        const dotThread = ThreadId.make(".");
        const dotDotThread = ThreadId.make("..");

        const { resDot, resDotDot } = yield* Effect.gen(function* () {
          const subs = yield* PushSubscriptions.PushSubscriptions;
          yield* subs.subscribe({
            endpoint: phone.endpoint,
            keys: phone.keys,
            label: "Pixel",
            preferences: { approval: true, input: true, failed: true, completed: false },
          });
          const resDot = yield* callNotify({ body: "Dot" }, makeThreadScope(dotThread));
          const resDotDot = yield* callNotify({ body: "DotDot" }, makeThreadScope(dotDotThread));
          return { resDot, resDotDot };
        }).pipe(
          Effect.provide(
            makeTestLayer({
              httpClient: push.httpClient,
              threadIds: [dotThread, dotDotThread],
            }),
          ),
        );

        assert.isTrue(Boolean(resDot.isError));
        assert.isTrue(Boolean(resDotDot.isError));
        expect(parseToolJson(resDot)).toMatchObject({
          _tag: "PushNotificationError",
          detail: "Calling thread identifier cannot be represented as a notification route.",
        });
        expect(parseToolJson(resDotDot)).toMatchObject({
          _tag: "PushNotificationError",
          detail: "Calling thread identifier cannot be represented as a notification route.",
        });
        assert.strictEqual(push.requests.length, 0);
      }).pipe(Effect.scoped),
    );

    it.effect(
      "counts Unicode code points for explicit title/body limits and strips C0/C1 control characters",
      () =>
        Effect.gen(function* () {
          const push = yield* fakePushService();
          const phone = makeBrowserSubscription(`${FCM}/notify-codepoints`);
          const title120 = "🔥".repeat(120);
          const body300 = "🔥".repeat(300);

          const layer = makeTestLayer({ httpClient: push.httpClient });
          const { okResult, tooLongTitle, tooLongBody } = yield* Effect.gen(function* () {
            const subs = yield* PushSubscriptions.PushSubscriptions;
            yield* subs.subscribe({
              endpoint: phone.endpoint,
              keys: phone.keys,
              label: "Pixel",
              preferences: { approval: true, input: true, failed: true, completed: false },
            });
            const okResult = yield* callNotify({ title: title120, body: body300 });
            const stripResult = yield* callNotify({
              title: "Alerta\t\u0085Vigilia",
              body: "Linea 1\r\nLinea 2\u0007\u009bFin",
            });
            assert.isFalse(Boolean(stripResult.isError));
            const tooLongTitle = yield* callNotify({
              title: "🔥".repeat(121),
              body: "Ok",
            }).pipe(Effect.flip);
            const tooLongBody = yield* callNotify({
              body: "🔥".repeat(301),
            }).pipe(Effect.flip);
            return { okResult, tooLongTitle, tooLongBody };
          }).pipe(Effect.provide(layer));

          assert.isFalse(Boolean(okResult.isError));
          expect(tooLongTitle).toMatchObject({ _tag: "InvalidParams" });
          expect(tooLongBody).toMatchObject({ _tag: "InvalidParams" });
          assert.strictEqual(push.requests.length, 2);
          const first = decryptPayload(phone, push.requests[0]!);
          expect(first.title).toBe(title120);
          expect(first.body).toBe(body300);
          const second = decryptPayload(phone, push.requests[1]!);
          expect(second.title).toBe("Alerta Vigilia");
          expect(second.body).toBe("Linea 1 Linea 2 Fin");
        }).pipe(Effect.scoped),
    );
  },
);
