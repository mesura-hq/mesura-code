import { assert, describe, it } from "@effect/vitest";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";

import { Provider, Story, Thread } from "../testkit/story/Story.ts";

describe("Spec: Persistent subthreads", () => {
  const story = Story.make({
    name: "subthreads",
    defaultModel: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    providers: { codex: { driver: "codex" }, claude: { driver: "claudeAgent" } },
  });
  const parent = Thread.ref("parent");
  const child = Thread.ref("child");
  const fork = (target: ThreadId) =>
    Story.when(Thread.fork(parent, target, { sideChat: true, subthread: true, title: "Palette" }));
  const start = [Story.when(Thread.create(parent)), fork(child)];
  const exchange = (target: ThreadId, question: string, answer = "Use violet.") => [
    Story.when(Thread.send(target, question)),
    ...Story.turnStarts(target),
    Story.emit(Provider.assistantMessage(target, answer)),
    Story.emit(Provider.turnCompleted(target)),
  ];

  it.effect("inherits access, keeps its chat when demoted and refuses Supervised", () =>
    story(
      Story.when(Thread.create(parent, { runtimeMode: "auto" })),
      fork(child),
      Story.projection(child, ({ thread }) => {
        assert.equal(thread.runtimeMode, "auto");
        assert.isTrue(thread.lineage.subthread);
        assert.equal(thread.lineage.parentThreadId, parent);
      }),
      Story.when(Thread.updateMetadata(child, { subthread: false })),
      Story.when(Thread.delete(child, { onlyIfUnused: true })),
      Story.projection(child, ({ thread }) => {
        assert.isNull(thread.deletedAt);
        assert.isFalse(thread.lineage.subthread);
      }),
      Story.when(Thread.updateMetadata(child, { subthread: true })),
      Story.when(Thread.setRuntimeMode(child, "approval-required")),
      Story.rejected("OrchestratorDispatchError", /Supervised/),
      Story.when(Thread.updateMetadata(parent, { subthread: true })),
      Story.rejected("OrchestratorDispatchError", /Only a delegated task/),
      Story.when(Thread.setRuntimeMode(parent, "approval-required")),
      fork(Thread.ref("forbidden")),
      Story.rejected("OrchestratorDispatchError", /Supervised/),
    ),
  );

  for (const runtimeMode of ["auto", "approval-required"] as const) {
    it.effect(`rejects full-access delegation under a ${runtimeMode} parent`, () =>
      story(
        Story.when(Thread.create(parent, { runtimeMode })),
        Story.when(Thread.send(parent, "Delegate")),
        Story.turnStarts(parent, "Delegate"),
        Story.when(Thread.delegate(parent, "Research", { subthread: true })),
        Story.rejected(
          "OrchestratorDispatchError",
          runtimeMode === "auto" ? /above/ : /Supervised/,
        ),
        Story.emit(Provider.turnCompleted(parent)),
      ),
    );
  }

  it.effect("a direct conversation on a promoted task does not wake its parent", () =>
    story(
      Story.runningTurn(parent, "Prepare design"),
      Story.when(
        Thread.delegate(parent, "Find colors", { as: child, completionWake: "settled_only" }),
      ),
      Story.turnStarts(child, /Find colors/),
      Story.emit(Provider.turnCompleted(child)),
      Story.emit(Provider.turnCompleted(parent)),
      Story.when(Thread.updateMetadata(child, { subthread: true })),
      exchange(child, "Which color?"),
      Story.runs(parent, ["completed"]),
      Story.projection(child, (p) => assert.isUndefined(p.runs.at(-1)?.delegatedTaskId)),
      Story.when(Thread.send(parent, "Summarize")),
      Story.turnStarts(parent, /Which color\?.*Use violet.*Summarize/s),
      Story.emit(Provider.turnCompleted(parent)),
      Story.when(Thread.send(parent, "Next")),
      Story.turnStarts(parent, "Next"),
      Story.emit(Provider.turnCompleted(parent)),
    ),
  );

  it.effect(
    "delivers only direct exchanges across providers and retries a dropped prompt once",
    () => {
      const model = { instanceId: ProviderInstanceId.make("claude"), model: "claude-sonnet-4-6" };
      const digest =
        /^(?!.*(?:Agent request|Private output)).*thread:child.*Which color\?.*Use violet/s;
      return story(
        start,
        Story.when(
          Thread.send(child, "Agent request", { createdBy: "agent", creationSource: "mcp" }),
        ),
        Story.turnStarts(child),
        Story.emit(Provider.assistantMessage(child, "Private output")),
        Story.emit(Provider.turnCompleted(child)),
        exchange(child, "Which color?"),
        Story.when(Thread.switchProvider(parent, model)),
        Story.when(Thread.send(parent, "Summarize")),
        Story.turnStarts(parent, digest, { provider: story.providers.claude }),
        Story.emit(Provider.turnInterrupted(parent, { promptDropped: true })),
        Story.when(Thread.send(parent, "Retry")),
        Story.turnStarts(parent, digest),
        Story.emit(Provider.turnCompleted(parent)),
        Story.when(Thread.send(parent, "Next")),
        Story.turnStarts(parent, "Next"),
        Story.emit(Provider.turnCompleted(parent)),
      );
    },
  );

  it.effect("does not share disabled or reset exchanges", () =>
    story(
      start,
      exchange(child, "Which color?"),
      Story.when(Thread.updateMetadata(child, { subthread: false })),
      exchange(child, "Disabled"),
      Story.when(Thread.updateMetadata(child, { subthread: true })),
      Story.when(Thread.send(parent, "After toggle")),
      Story.turnStarts(parent, "After toggle"),
      Story.emit(Provider.turnCompleted(parent)),
      exchange(child, "Before reset"),
      Story.when(Thread.send(parent, "Reset", { freshContext: true })),
      Story.turnStarts(parent, /^(?!.*Before reset).*Reset/s),
      Story.emit(Provider.turnCompleted(parent)),
      Story.when(Thread.send(parent, "Next")),
      Story.turnStarts(parent, "Next"),
      Story.emit(Provider.turnCompleted(parent)),
    ),
  );

  it.effect("excludes a queued message edited into a slash command", () =>
    story(
      start,
      Story.when(Thread.send(child, "Start")),
      Story.turnStarts(child),
      Story.when(Thread.queue(child, "Edit me")),
      Story.when(Thread.editQueued(child, 0, { text: "/status" })),
      Story.emit(Provider.turnCompleted(child)),
      Story.turnStarts(child, /\/status/),
      Story.emit(Provider.assistantMessage(child, "Private status")),
      Story.emit(Provider.turnCompleted(child)),
      Story.when(Thread.send(parent, "Next")),
      Story.turnStarts(parent, /^(?!.*(?:status|Edit me)).*Start.*Next/s),
      Story.emit(Provider.turnCompleted(parent)),
    ),
  );

  it.effect("failed turns cannot displace a completed exchange", () =>
    story(
      start,
      exchange(child, "Which color?"),
      ...Array.from({ length: 5 }, (_, index) => [
        Story.when(Thread.send(child, `Failed question ${index}`)),
        ...Story.turnStarts(child),
        Story.emit(Provider.turnFailed(child, { message: "Failed" })),
      ]),
      Story.when(Thread.send(parent, "Next")),
      Story.turnStarts(parent, /^(?!.*Failed question).*Which color\?.*Next/s),
      Story.emit(Provider.turnCompleted(parent)),
    ),
  );

  it.effect("bounds the excerpts and keeps the last five complete exchanges", () =>
    story(
      start,
      exchange(child, "Oldest"),
      ...Array.from({ length: 5 }, (_, index) =>
        exchange(child, `Question ${index + 1} ${"🌱".repeat(350)}tail`),
      ),
      Story.when(Thread.send(parent, "Next")),
      Story.turnStarts(
        parent,
        /^(?!.*(?:Oldest|tail|[\uD800-\uDFFF])).*Question 1.*Question 5.*Next/su,
      ),
      Story.emit(Provider.turnCompleted(parent)),
    ),
  );

  it.effect("delivered sibling exchanges cannot evict a late response", () => {
    const sibling = Thread.ref("sibling");
    return story(
      start,
      fork(sibling),
      Story.when(Thread.send(child, "Slow question")),
      Story.turnStarts(child),
      ...Array.from({ length: 5 }, (_, index) => exchange(sibling, `Quick question ${index + 1}`)),
      Story.when(Thread.send(parent, "First batch")),
      Story.turnStarts(
        parent,
        /^(?!.*Slow question).*Quick question 1.*Quick question 5.*First batch/s,
      ),
      Story.emit(Provider.turnCompleted(parent)),
      Story.emit(Provider.turnCompleted(child)),
      Story.when(Thread.send(parent, "Second batch")),
      Story.turnStarts(parent, /^(?!.*Quick question).*Slow question.*Second batch/s),
      Story.emit(Provider.turnCompleted(parent)),
    );
  });
});
