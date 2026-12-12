import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import { GENERAL_THREAD_PREFIX, ProjectId, ThreadId } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import { ManagedProjectFolders } from "../project/ManagedProjectFolders.ts";
import * as ServerSettings from "../serverSettings.ts";
import { projectUserMessageForProvider } from "../voice/voiceProviderText.ts";
import * as GeneralThread from "./GeneralThread.ts";
import { ThreadLaunchService, type ThreadLaunchInput } from "./ThreadLaunchService.ts";
import { ThreadManagementService } from "./ThreadManagementService.ts";

it.effect("two clients open one General, independent of its title, until archived", () =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("scratch");
    const launches: ThreadLaunchInput[] = [];
    const other = { ...liveThreadShell(ThreadId.make("ordinary")), projectId, title: "General" };
    const active = [other];
    const launching = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const dependencies = Layer.mergeAll(
      NodeCrypto.layer,
      ServerSettings.layerTest(),
      Layer.mock(ManagedProjectFolders)({
        namedProjectsRoot: "/unused",
        ensureScratchProject: Effect.succeed({ projectId }),
      }),
      Layer.mock(ThreadManagementService)({
        listProjectThreads: () => Effect.succeed([...active]),
      }),
      Layer.mock(ThreadLaunchService)({
        launch: (input) =>
          Effect.gen(function* () {
            launches.push(input);
            yield* Deferred.succeed(launching, undefined);
            yield* Deferred.await(release);
            if (input.threadId)
              active.push({ ...liveThreadShell(input.threadId), projectId, title: "Renamed" });
            return {} as never;
          }),
      }),
    );
    yield* Effect.gen(function* () {
      const general = yield* GeneralThread.GeneralThread;
      const open = general.open(other.modelSelection);
      const first = yield* Effect.forkChild(open);
      yield* Deferred.await(launching);
      const second = yield* open.pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.succeed(release, undefined);
      const a = yield* Fiber.join(first);
      const b = yield* Fiber.join(second);
      assert.equal(a.threadId, b.threadId);
      assert.notEqual(a.threadId, other.id);
      assert.lengthOf(launches, 1);
      assert.equal((yield* general.open(null)).threadId, a.threadId);
      assert.equal(launches[0]?.projectId, projectId);
      assert.isUndefined(launches[0]?.initialMessage);
      active.pop();
      const next = yield* open;
      assert.notEqual(next.threadId, a.threadId);
    }).pipe(Effect.provide(GeneralThread.layer.pipe(Layer.provide(dependencies))));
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
  assert.include(message, "t3_thread_send");
  assert.isTrue(message.endsWith("Al de pagos, revisá el IVA"));
});
