import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { KOSMOS_AGENT_TITLE, KOSMOS_THREAD_PREFIX } from "@t3tools/contracts/kosmosThread";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import * as ServerSettings from "../serverSettings.ts";
import { projectUserMessageForProvider } from "../voice/voiceProviderText.ts";
import * as KosmosThread from "./KosmosThread.ts";
import type { ThreadLaunchInput } from "./ThreadLaunchService.ts";

function provider(driver: string, slug: string): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(driver),
    driver: ProviderDriverKind.make(driver),
    enabled: true,
    installed: true,
    status: "ready",
    version: "test",
    auth: { status: "authenticated" },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models: [{ slug, name: slug, isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
  };
}

it.effect("two clients open one Kosmos Agent, independent of its title, until archived", () =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("scratch");
    const launches: ThreadLaunchInput[] = [];
    const other = {
      ...liveThreadShell(ThreadId.make("ordinary")),
      projectId,
      title: KOSMOS_AGENT_TITLE,
    };
    const active = [other];
    const launching = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const projects: Array<{ id: ProjectId; title: string }> = [];
    const kosmos = yield* KosmosThread.make(
      { ensureScratchProject: Effect.succeed({ projectId }) },
      {
        listProjectThreads: ({ projectId: filter }) =>
          Effect.succeed(
            active.filter((thread) => filter === undefined || thread.projectId === filter),
          ),
      },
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
      Effect.succeed(projects),
      Effect.succeed([provider("codex", "test-sol")]),
    ).pipe(Effect.provide(Layer.merge(NodeCrypto.layer, ServerSettings.layerTest())));
    const open = kosmos.open(other.modelSelection);
    const first = yield* Effect.forkChild(open);
    yield* Deferred.await(launching);
    const second = yield* open.pipe(Effect.forkChild({ startImmediately: true }));
    yield* Deferred.succeed(release, undefined);
    const a = yield* Fiber.join(first);
    const b = yield* Fiber.join(second);
    assert.equal(a.threadId, b.threadId);
    assert.notEqual(a.threadId, other.id);
    assert.isTrue(a.threadId.startsWith(KOSMOS_THREAD_PREFIX));
    assert.lengthOf(launches, 1);
    assert.equal((yield* kosmos.open(null)).threadId, a.threadId);
    // Without a Kosmos project, the conversation lives in the scratch project.
    assert.equal(launches[0]?.projectId, projectId);
    assert.equal(launches[0]?.modelSelection.model, "test-sol");
    assert.isUndefined(launches[0]?.initialMessage);

    const opened = active.find((thread) => thread.id === a.threadId);
    assert.isDefined(opened);
    opened.projectId = ProjectId.make("another-project");
    assert.deepEqual(yield* open, a);

    active.pop();
    projects.push({ id: ProjectId.make("vault"), title: "Kosmos" });
    const next = yield* open;
    assert.notEqual(next.threadId, a.threadId);
    assert.equal(launches[1]?.projectId, "vault");
    assert.lengthOf(launches, 2);
  }),
);

it.effect.each([
  { inherited: true, source: "an inherited default", alternative: true },
  { inherited: false, source: "only a suggestion", alternative: true },
  { inherited: true, source: "no allowed alternative", alternative: false },
  {
    inherited: true,
    source: "only a signed-out alternative",
    alternative: false,
    signedOutOnly: true,
  },
])("respects project-disabled Codex with $source", ({ inherited, alternative, signedOutOnly }) =>
  Effect.gen(function* () {
    const projectId = ProjectId.make("vault");
    const codex = provider("codex", "test-sol");
    const claude = provider("claudeAgent", "test-claude");
    const signedOut: ServerProvider = {
      ...provider("antigravity", "antigravity-default"),
      status: "warning",
      auth: { status: "unauthenticated" },
      models: [],
    };
    const suggestion = { instanceId: codex.instanceId, model: "test-sol" };
    const launches: ThreadLaunchInput[] = [];
    const service = yield* KosmosThread.make(
      { ensureScratchProject: Effect.die("Unexpected scratch project") },
      { listProjectThreads: () => Effect.succeed([]) },
      (input) => Effect.sync(() => launches.push(input)),
      Effect.succeed([{ id: projectId, title: "kosmos" }]),
      Effect.succeed([
        codex,
        ...(signedOutOnly ? [signedOut] : []),
        ...(alternative ? [claude] : []),
      ]),
    ).pipe(
      Effect.provide(
        Layer.merge(
          NodeCrypto.layer,
          ServerSettings.layerTest({
            defaultModelSelection: inherited ? suggestion : null,
            projectSettingsOverrides: {
              [projectId]: {
                providerInstances: {
                  [codex.instanceId]: { enabled: false },
                  [signedOut.instanceId]: { enabled: true },
                },
              },
            },
          }),
        ),
      ),
    );
    if (!alternative) {
      const error = yield* Effect.flip(service.open(suggestion));
      assert.equal(error._tag, "OpenKosmosThreadError");
      assert.isEmpty(launches);
      return;
    }
    yield* service.open(suggestion);
    assert.deepEqual(launches[0]?.modelSelection, {
      instanceId: claude.instanceId,
      model: "test-claude",
    });
  }),
);

it("keeps Kosmos instructions out of normal chats and native commands", () => {
  const project = (id: string, text: string) =>
    projectUserMessageForProvider({ threadId: ThreadId.make(id), text });
  const kosmos = KOSMOS_THREAD_PREFIX + "a";
  assert.equal(project("ordinary", "help"), "help");
  // A thread the retired General assistant left behind is an ordinary thread.
  assert.equal(project("mesura-general-a", "help"), "help");
  assert.equal(project(kosmos, "/compact"), "/compact");
  assert.equal(project(kosmos, "$deploy app"), "$deploy app");
  assert.equal(project(kosmos, "$2fa test"), "$2fa test");
  for (const text of [
    "/home/dev/log para el hilo de pagos",
    "$40 de reembolso para pagos",
    "$12k for billing",
  ]) {
    assert.include(project(kosmos, text), "<mesura_kosmos>");
  }
  // One assistant answers and dispatches, so both sets of rules reach every message.
  const message = project(kosmos, "Al de pagos, revisá el IVA");
  assert.include(message, "t3_thread_send");
  assert.include(message, "t3_thread_launch");
  assert.include(message, "KOSMOS_MEMORY.md");
  assert.isTrue(message.endsWith("Al de pagos, revisá el IVA"));
});
