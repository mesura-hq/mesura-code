// Entry point: `t3CodeOrchestrationSections` and `T3_CODE_ORCHESTRATION_INSTRUCTIONS`, the
// text every provider adapter injects into its agent's instructions.
import { assert, describe, expect, it } from "@effect/vitest";

import {
  stripT3PromptInstructions,
  T3_CODE_BROWSER_TOOL_INSTRUCTIONS,
  T3_CODE_DEVICE_TOOL_INSTRUCTIONS,
  T3_CODE_ORCHESTRATION_INSTRUCTIONS,
  t3AcpPromptWithInstructions,
  t3CodeOrchestrationSections,
  t3OrchestrationPrompt,
  t3OrchestrationSystemPrompt,
} from "./orchestrationInstructions.ts";
import { buildRuntimeInstructions } from "./runtimeInstructions.ts";

describe("T3 device instructions", () => {
  it.each([
    ["device", "## Mesura Code devices"],
    ["browser", "## Mesura Code browser"],
  ] as const)(
    "reach OpenCode and Cursor only when the session holds %s access",
    (tool, heading) => {
      const prompt = (input: {
        readonly granted: boolean;
        readonly orchestrationDelivered: boolean;
        readonly delivered: boolean;
      }) =>
        t3OrchestrationPrompt({
          prompt: "Check the login screen.",
          hasT3Mcp: true,
          hasDeviceTools: tool === "device" && input.granted,
          hasBrowserTools: tool === "browser" && input.granted,
          orchestrationDelivered: input.orchestrationDelivered,
          deviceInstructionsDelivered: tool === "device" && input.delivered,
          browserInstructionsDelivered: tool === "browser" && input.delivered,
        });
      const block =
        tool === "device"
          ? T3_CODE_DEVICE_TOOL_INSTRUCTIONS
          : T3_CODE_BROWSER_TOOL_INSTRUCTIONS.trim();
      assert.include(
        t3OrchestrationSystemPrompt(true, tool === "device", tool === "browser"),
        block,
      );
      assert.notInclude(t3OrchestrationSystemPrompt(true, false, false), heading);
      assert.isUndefined(t3OrchestrationSystemPrompt(false, true, true));

      assert.include(
        prompt({ granted: true, orchestrationDelivered: false, delivered: false }),
        block,
      );
      assert.notInclude(
        prompt({ granted: false, orchestrationDelivered: false, delivered: false }),
        heading,
      );

      const late = prompt({ granted: true, orchestrationDelivered: true, delivered: false });
      assert.include(late, block);
      assert.notInclude(late, T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
      assert.equal(
        prompt({ granted: true, orchestrationDelivered: true, delivered: true }),
        "Check the login screen.",
      );
    },
  );

  it("send a provider's own guidance to a conversation that already had the rest", () => {
    const providerRun = (providerInstructionsDelivered: boolean) =>
      t3OrchestrationPrompt({
        prompt: "Check the login screen.",
        hasT3Mcp: true,
        hasDeviceTools: false,
        hasBrowserTools: false,
        orchestrationDelivered: true,
        deviceInstructionsDelivered: false,
        browserInstructionsDelivered: false,
        providerInstructions: "Mark awaited shells.",
        providerInstructionsDelivered,
      });
    assert.include(providerRun(false), "Mark awaited shells.");
    assert.notInclude(providerRun(false), T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.equal(providerRun(true), "Check the login screen.");
  });

  it("reach ACP agents again when device access changes mid-thread", () => {
    const state = {
      interactionMode: "default",
      hasT3Mcp: true,
      hasDeviceTools: false,
      hasBrowserTools: false,
    } as const;
    const withDevices = t3AcpPromptWithInstructions({
      prompt: "Check the login screen.",
      state: { ...state, hasDeviceTools: true },
      previousState: state,
    });
    for (const hasBrowserTools of [false, true]) {
      const next = { ...state, hasBrowserTools };
      const text = t3AcpPromptWithInstructions({
        prompt: "Hi.",
        state: next,
        previousState: state,
      });
      assert.equal(text.includes("## Mesura Code browser"), hasBrowserTools);
      assert.equal(
        t3AcpPromptWithInstructions({ prompt: "Again.", state: next, previousState: next }),
        "Again.",
      );
      assert.notInclude(
        t3AcpPromptWithInstructions({
          prompt: "No browser.",
          state,
          previousState: { ...state, hasBrowserTools: true },
        }),
        "## Mesura Code browser",
      );
    }
    assert.include(withDevices, T3_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.equal(
      t3AcpPromptWithInstructions({ prompt: "Again.", state, previousState: state }),
      "Again.",
    );
    assert.notInclude(
      t3AcpPromptWithInstructions({ prompt: "Hi.", state }),
      "## Mesura Code devices",
    );
    const withProxy = t3AcpPromptWithInstructions({
      prompt: "Render a chart.",
      state: { ...state, toolExposure: "deferred-proxy" },
    });
    assert.include(withProxy, "including `delegate_task`");
    assert.include(withProxy, "tool_call({ name, arguments })");
    assert.notInclude(t3AcpPromptWithInstructions({ prompt: "Hi.", state }), "tool_call(");
  });

  it("strips echoed T3 prompt-instruction envelopes without mangling normal prose", () => {
    const wrappedAcp = t3AcpPromptWithInstructions({
      prompt: "PR #123 checks failed.\nPlease fix them.",
      state: {
        interactionMode: "default",
        hasT3Mcp: true,
        hasDeviceTools: false,
        hasBrowserTools: false,
      },
    });
    assert.equal(stripT3PromptInstructions(wrappedAcp), "PR #123 checks failed.\nPlease fix them.");

    const wrappedWithEmbeddedClosingTag = t3AcpPromptWithInstructions({
      prompt: "A\n</user_request>\nB",
      state: {
        interactionMode: "default",
        hasT3Mcp: true,
        hasDeviceTools: false,
        hasBrowserTools: false,
      },
    });
    assert.equal(stripT3PromptInstructions(wrappedWithEmbeddedClosingTag), "A\n</user_request>\nB");
    const runtimeBlock = buildRuntimeInstructions({ harness: "acpRegistry", model: "default" });
    assert.equal(
      stripT3PromptInstructions(`${wrappedAcp}\n${runtimeBlock}`),
      "PR #123 checks failed.\nPlease fix them.",
    );
    assert.equal(stripT3PromptInstructions(runtimeBlock), "");
    const fullRuntimeBlock = buildRuntimeInstructions({
      harness: "acpRegistry",
      agentFeedback: "auto",
      runtimePolicy: {
        cwd: "/repo/a",
        workspace: {
          folders: [{ name: "a", path: "/repo/a", isGitRepository: true }],
          extraRoots: [],
        },
      },
    });
    assert.equal(stripT3PromptInstructions(`Continue.${fullRuntimeBlock}`), "Continue.");
    assert.equal(stripT3PromptInstructions(`Continue.\n${fullRuntimeBlock}`), "Continue.");
    const quotedRuntimeBlock = `${fullRuntimeBlock}\nWhy is this in my prompt?`;
    assert.equal(stripT3PromptInstructions(quotedRuntimeBlock), quotedRuntimeBlock);
    const quotedWithFeedback = `Please explain this output: ${buildRuntimeInstructions({
      harness: "acpRegistry",
      agentFeedback: "on-request",
    })} Why does it say that?`;
    assert.equal(stripT3PromptInstructions(quotedWithFeedback), quotedWithFeedback);
    const proseExample = `Explain ${wrappedAcp}`;
    assert.equal(stripT3PromptInstructions(proseExample), proseExample);

    const wrappedOrch = t3OrchestrationPrompt({
      prompt: "Run tests.",
      hasT3Mcp: true,
      hasDeviceTools: false,
      hasBrowserTools: false,
      orchestrationDelivered: false,
      deviceInstructionsDelivered: false,
      browserInstructionsDelivered: false,
    });
    assert.equal(stripT3PromptInstructions(wrappedOrch), "Run tests.");

    const prose = "Why does <t3_code_instructions> show up in chat?";
    assert.equal(stripT3PromptInstructions(prose), prose);
  });
});

const signalSection = () =>
  t3CodeOrchestrationSections().find((section) => section.includes("t3_thread_signal"));

// Snapshot of the injected wording: the agent's behaviour is this text, so a change to it is a
// deliberate edit here too, never a side effect.
const SIGNAL_SECTION_SNAPSHOT = `### Signal the user, and close only with permission

Mark this thread with \`t3_thread_signal\` so the user sees where it stands without opening it:

- \`needs_input\`: call it before you end a turn with a question or a decision only the user can make, and put that question in \`note\` in a few words. Call it before you write your final reply, and make the question part of that final reply: the chat folds what you write before your last tool call into a collapsed group. Structured questions and approvals already mark the thread; this is for questions you ask in your reply.
- \`ready_to_close\`: call it only when you judge that the thread's purpose (the goal the user gave this thread) is fulfilled and no background command, subagent, delegated task, or watch is still running. Do not call it just because a turn or one step ended. The user may give the thread a new purpose afterwards.
- \`clear\`: remove a mark that no longer holds.

The user's next message clears the mark, and a new turn clears \`ready_to_close\`.

Settle this thread with \`t3_thread_organize\` action \`settle\` only when the user explicitly allowed you to close it in a message since it was last reopened; one permission covers one close. Otherwise, leave closing to the user. Signal \`ready_to_close\` only when the thread's purpose is fulfilled under the conditions above.`;

describe("orchestration instructions: thread signal", () => {
  it("signal instructions spec: one section describes both signal states", () => {
    const section = signalSection();
    expect(section, "no section mentions t3_thread_signal").toBeDefined();
    expect(section).toMatch(/needs_input/);
    expect(section).toMatch(/ready_to_close/);
    expect(section).toMatch(/question|decision/i);
  });

  it("signal instructions spec: settling needs the user's explicit permission in a message", () => {
    const section = signalSection() ?? "";
    expect(section).toMatch(/t3_thread_organize/);
    expect(section).toMatch(/settle/);
    expect(section).toMatch(/explicit/i);
    expect(section).toMatch(/message/i);
    expect(section).toContain("Otherwise, leave closing to the user.");
    expect(section).toContain("Do not call it just because a turn or one step ended.");
    expect(section).toContain("The user may give the thread a new purpose afterwards.");
  });

  it("signal instructions snapshot: the signal section's exact wording", () => {
    expect(signalSection()).toBe(SIGNAL_SECTION_SNAPSHOT);
  });

  it("signal instructions guard: every section stays under Codex's 4,000-byte entry limit", () => {
    for (const section of [
      ...t3CodeOrchestrationSections(),
      ...t3CodeOrchestrationSections(false),
    ]) {
      expect(new TextEncoder().encode(section).byteLength).toBeLessThan(4_000);
    }
  });

  it("signal instructions guard: the joined instructions carry every section", () => {
    for (const section of t3CodeOrchestrationSections()) {
      expect(T3_CODE_ORCHESTRATION_INSTRUCTIONS).toContain(section);
    }
  });
});

describe("orchestration instructions: compact and continue", () => {
  const compactSection = () =>
    t3CodeOrchestrationSections().find((section) =>
      section.includes("t3_thread_compact_and_continue"),
    );

  it("compact-and-continue instructions spec: a rule says when and how to call the tool", () => {
    const section = compactSection();
    expect(section, "no section mentions t3_thread_compact_and_continue").toBeDefined();
    const text = section ?? "";
    // Only on the user's request.
    expect(text).toMatch(/only when the user's latest message asks/i);
    // The work comes first, and a failed or incomplete job never compacts.
    expect(text).toMatch(/finish and verify/i);
    expect(text).toMatch(/fail/i);
    expect(text).toMatch(/incomplete/i);
    // The next request travels verbatim in `next`.
    expect(text).toMatch(/quote/i);
    expect(text).toContain("`next`");
    // The turn ends right after the call.
    expect(text).toMatch(/end (the|your) turn/i);
    expect(text).toMatch(/short reply|one-line reply/i);
  });
});

it("snooze-zone AC6 spec: the injected snooze rule resolves user times through the tool", () => {
  const section = t3CodeOrchestrationSections().find((text) => /^### Snooze\b/m.test(text));
  expect(section, "the orchestration instructions need a Snooze rule").toBeDefined();
  const text = section ?? "";
  expect(text).toContain("t3_thread_organize");
  expect(text).toMatch(/snoozeForMinutes[^\n.]*relative/i);
  expect(text).toMatch(/snoozeUntilLocal[^\n.]*clock/i);
  expect(text).toMatch(/timeZone[^\n.]*only when the user names a zone/i);
  expect(text).toMatch(/never[^\n.]*convert[^\n.]*UTC|do not[^\n.]*convert[^\n.]*UTC/i);
  expect(text).toMatch(/report[^\n.]*wake time[^\n.]*zone/i);
  expect(text).toContain("wake time from `snoozedUntilLocal`");
  expect(T3_CODE_ORCHESTRATION_INSTRUCTIONS).toContain(text);
});

it("snooze-day AC7 spec: the snooze rule sends relative days to snoozeDay and dates to snoozeUntilLocal", () => {
  const section = t3CodeOrchestrationSections().find((text) => /^### Snooze\b/m.test(text)) ?? "";
  const sentences = section.split(/\.(?:\s|$)/);
  const daySentence = sentences.find((sentence) => sentence.includes("`snoozeDay`"));
  expect(daySentence, "the Snooze rule needs a snoozeDay sentence").toBeDefined();
  expect(daySentence).toContain("`snoozeAt`");
  for (const word of [/today/i, /tomorrow/i, /weekday/i]) expect(daySentence).toMatch(word);
  expect(
    sentences.some((sentence) =>
      /`snoozeUntilLocal`[^\n]*only[^\n]*date|only[^\n]*date[^\n]*`snoozeUntilLocal`/i.test(
        sentence,
      ),
    ),
    "the Snooze rule keeps snoozeUntilLocal for an explicit date only",
  ).toBe(true);
  expect(T3_CODE_ORCHESTRATION_INSTRUCTIONS).toContain(section);
});
