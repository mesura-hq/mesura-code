import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  GENERAL_THREAD_PREFIX,
  KOSMOS_THREAD_PREFIX,
  ProjectId,
  ProviderDriverKind,
  ThreadId,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import * as ServerSettings from "../serverSettings.ts";
import { projectUserMessageForProvider } from "../voice/voiceProviderText.ts";
import * as GeneralThread from "./GeneralThread.ts";
import type { ThreadLaunchInput } from "./ThreadLaunchService.ts";

it.effect("two clients open one General, independent of its title, until archived", () =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("scratch");
    const launches: ThreadLaunchInput[] = [];
    const other = { ...liveThreadShell(ThreadId.make("ordinary")), projectId, title: "General" };
    const active = [other];
    const launching = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const general = yield* GeneralThread.make(
      { ensureScratchProject: Effect.succeed({ projectId }) },
      { listProjectThreads: () => Effect.succeed([...active]) },
      (input) =>
        Effect.gen(function* () {
          launches.push(input);
          yield* Deferred.succeed(launching, undefined);
          yield* Deferred.await(release);
          if (input.threadId)
            active.push({
              ...liveThreadShell(input.threadId),
              projectId: input.projectId,
              title: "Renamed",
            });
        }),
      Effect.succeed([{ id: ProjectId.make("vault"), title: "Kosmos" }]),
      Effect.succeed([
        {
          instanceId: other.modelSelection.instanceId,
          driver: ProviderDriverKind.make("codex"),
          enabled: true,
          installed: true,
          status: "ready",
          version: "test",
          auth: { status: "authenticated" },
          checkedAt: "2026-01-01T00:00:00.000Z",
          models: [{ slug: "test-sol", name: "Sol", isCustom: false, capabilities: null }],
          slashCommands: [],
          skills: [],
        },
      ]),
    ).pipe(Effect.provide(Layer.merge(NodeCrypto.layer, ServerSettings.layerTest())));
    const open = general.open(other.modelSelection, "general");
    const first = yield* Effect.forkChild(open);
    yield* Deferred.await(launching);
    const second = yield* open.pipe(Effect.forkChild({ startImmediately: true }));
    yield* Deferred.succeed(release, undefined);
    const a = yield* Fiber.join(first);
    const b = yield* Fiber.join(second);
    assert.equal(a.threadId, b.threadId);
    assert.notEqual(a.threadId, other.id);
    assert.lengthOf(launches, 1);
    assert.equal((yield* general.open(null, "general")).threadId, a.threadId);
    assert.equal(launches[0]?.projectId, projectId);
    assert.isUndefined(launches[0]?.initialMessage);
    active.pop();
    const next = yield* open;
    assert.notEqual(next.threadId, a.threadId);

    const kosmos = yield* general.open(other.modelSelection, "kosmos");
    assert.isTrue(kosmos.threadId.startsWith(KOSMOS_THREAD_PREFIX));
    assert.equal(launches[2]?.projectId, "vault");
    assert.equal(launches[2]?.modelSelection.model, "test-sol");
    assert.isUndefined(launches[2]?.initialMessage);
    assert.deepEqual(yield* general.open(null, "kosmos"), kosmos);
    assert.deepEqual(yield* open, next);
    assert.lengthOf(launches, 3);
  }),
);

it("keeps routing instructions out of normal chats and native commands", () => {
  const project = (id: string, text: string) =>
    projectUserMessageForProvider({ threadId: ThreadId.make(id), text });
  const general = GENERAL_THREAD_PREFIX + "a";
  assert.equal(project("ordinary", "help"), "help");
  assert.equal(project(general, "/compact"), "/compact");
  assert.equal(project(general, "$deploy app"), "$deploy app");
  assert.include(project(general, "/home/dev/log para el hilo de pagos"), "t3_thread_send");
  assert.include(project(general, "$40 de reembolso para pagos"), "t3_thread_send");
  assert.equal(project(general, "$2fa test"), "$2fa test");
  assert.include(project(general, "$12k for billing"), "t3_thread_send");
  const message = project(general, "Al de pagos, revisá el IVA");
  const kosmos = KOSMOS_THREAD_PREFIX + "a";
  const inquiry = project(kosmos, "Qué había decidido?");
  assert.include(inquiry, "<mesura_kosmos>");
  assert.notInclude(inquiry, "<mesura_general>");
  assert.notInclude(message, "<mesura_kosmos>");
  assert.equal(project(kosmos, "/compact"), "/compact");
  assert.equal(project(kosmos, "$deploy app"), "$deploy app");
  assert.include(message, "t3_thread_send");
  assert.isTrue(message.endsWith("Al de pagos, revisá el IVA"));
});
