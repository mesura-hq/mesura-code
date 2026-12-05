import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../test/render";
import { runRegisteredCommand } from "~/commands/commandRegistry";
import { BackgroundThreadContext } from "~/components/chat/backgroundThread";
import { toastManager } from "~/components/ui/toast";
import { ScratchpadHost } from "./ScratchpadHost";
import { useScratchpadStore } from "./scratchpadStore";

vi.mock("~/components/ui/toast", () => ({ toastManager: { add: vi.fn() } }));
vi.mock("./ScratchpadOverlay", () => ({ ScratchpadOverlay: () => null }));
vi.mock("~/state/server", () => ({
  primaryServerKeybindingsAtom: Atom.make(DEFAULT_RESOLVED_KEYBINDINGS),
}));
vi.mock("~/state/entities", () => ({
  useServerConfigs: () => new Map([["studio", { environment: { label: "Studio" } }]]),
}));

function host(background: boolean) {
  const environmentId = EnvironmentId.make("studio");
  const threadId = ThreadId.make("thread-a");
  return (
    <BackgroundThreadContext.Provider value={background}>
      <ScratchpadHost
        environmentId={environmentId}
        owner={{ projectId: null, threadId }}
        composerDraftTarget={{ environmentId, threadId }}
      />
    </BackgroundThreadContext.Provider>
  );
}

function pressChord(repeat = false) {
  const event = new KeyboardEvent("keydown", {
    key: "N",
    code: "KeyN",
    altKey: true,
    shiftKey: true,
    bubbles: true,
    cancelable: true,
    repeat,
  });
  window.dispatchEvent(event);
  return event;
}

it("handles the unsupported host chord and command only in the foreground", async () => {
  vi.mocked(toastManager.add).mockClear();
  await using screen = await render(host(false));
  expect(pressChord().defaultPrevented).toBe(true);
  expect(pressChord(true).defaultPrevented).toBe(true);
  expect(toastManager.add).toHaveBeenCalledExactlyOnceWith({
    type: "info",
    title: "Scratchpad isn't available on Studio",
    description: "Update Mesura Code on that machine to use the scratchpad.",
  });
  expect(runRegisteredCommand("scratchpad.toggle")).toBe(true);
  expect(toastManager.add).toHaveBeenCalledTimes(2);
  expect(useScratchpadStore.getState()).toMatchObject({
    phase: "closed",
    owner: null,
    reopen: null,
  });

  await screen.rerender(host(true));
  expect(pressChord().defaultPrevented).toBe(false);
  expect(runRegisteredCommand("scratchpad.toggle")).toBe(false);
  expect(toastManager.add).toHaveBeenCalledTimes(2);
});
