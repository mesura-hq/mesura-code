import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { act, render } from "../../test/render";
import { runRegisteredCommand } from "~/commands/commandRegistry";
import { BackgroundThreadContext } from "~/components/chat/backgroundThread";
import { useAgentSearchPopupStore } from "~/components/searches/agentSearchPopupStore";
import { ConversationLayerContext } from "~/components/searches/conversationShortcutOwner";
import { toastManager } from "~/components/ui/toast";
import { ScratchpadHost } from "./ScratchpadHost";
import { useScratchpadStore } from "./scratchpadStore";

vi.mock("~/components/ui/toast", () => ({ toastManager: { add: vi.fn() } }));
vi.mock("./ScratchpadOverlay", () => ({
  ScratchpadOverlay: () => <input aria-label="Scratchpad note" />,
}));
vi.mock("~/state/server", () => ({
  primaryServerKeybindingsAtom: Atom.make(DEFAULT_RESOLVED_KEYBINDINGS),
}));
vi.mock("~/state/entities", () => ({
  useServerConfigs: () =>
    new Map([
      ["studio", { environment: { label: "Studio" } }],
      ["popup-host", { environment: { label: "Search" }, scratchpadRoot: "/notes" }],
      ["supported", { environment: { label: "Supported" }, scratchpadRoot: "/notes" }],
      ["remote", { environment: { label: "Remote" } }],
    ]),
}));

function host(background: boolean, id = "studio") {
  const environmentId = EnvironmentId.make(id);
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
    description:
      "That machine runs an older Mesura Code, or it could not create its scratchpad folder.",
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

it("routes the chord and command to the same host as popup ownership changes", async () => {
  useAgentSearchPopupStore.setState({ open: false });
  const addToast = vi.mocked(toastManager.add);
  await using _screen = await render(
    <>
      <ConversationLayerContext value="main">{host(false)}</ConversationLayerContext>
      <ConversationLayerContext value="agent-search">
        {host(false, "remote")}
      </ConversationLayerContext>
    </>,
  );

  function expectOwner(label: string) {
    addToast.mockClear();
    expect(pressChord().defaultPrevented).toBe(true);
    expect(addToast).toHaveBeenCalledTimes(1);
    expect(runRegisteredCommand("scratchpad.toggle")).toBe(true);
    expect(addToast.mock.calls.map(([toast]) => toast.title)).toEqual([
      `Scratchpad isn't available on ${label}`,
      `Scratchpad isn't available on ${label}`,
    ]);
  }

  expectOwner("Studio");
  try {
    await act(() => useAgentSearchPopupStore.setState({ open: true }));
    expectOwner("Remote");
  } finally {
    await act(() => useAgentSearchPopupStore.setState({ open: false }));
  }
  expectOwner("Studio");
});

it("starts settling the main scratchpad when the search popup takes shortcuts", async () => {
  useAgentSearchPopupStore.setState({ open: false });
  vi.mocked(toastManager.add).mockClear();
  await using _screen = await render(
    <>
      {host(false, "supported")}
      <ConversationLayerContext value="agent-search">
        {host(false, "remote")}
      </ConversationLayerContext>
    </>,
  );
  await act(() => {
    pressChord();
  });
  expect(useScratchpadStore.getState().phase).toBe("open");
  try {
    await act(() => useAgentSearchPopupStore.setState({ open: true }));
    expect(useScratchpadStore.getState()).toMatchObject({
      phase: "closing",
    });
    expect(runRegisteredCommand("scratchpad.toggle")).toBe(true);
    expect(toastManager.add).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        title: "Scratchpad isn't available on Remote",
      }),
    );
    // The mock overlay leaves the save pending until the test settles it.
    await act(() => useScratchpadStore.getState().finishClosing());
    expect(useScratchpadStore.getState().phase).toBe("closed");
  } finally {
    await act(() => useAgentSearchPopupStore.setState({ open: false }));
  }
});

function pairedHosts(popup: string) {
  return (
    <>
      <section aria-label="Main">{host(false, "supported")}</section>
      <section aria-label="Search">
        <ConversationLayerContext value="agent-search">
          {host(false, popup)}
        </ConversationLayerContext>
      </section>
    </>
  );
}

const setPopupOpen = (open: boolean) => act(() => useAgentSearchPopupStore.setState({ open }));
const toggle = () =>
  act(() => {
    pressChord();
  });
const settle = () => act(() => useScratchpadStore.getState().finishClosing());

it("keeps the popup's scratchpad in its view when both show the same thread", async () => {
  await setPopupOpen(true);
  await using screen = await render(pairedHosts("supported"));
  try {
    await toggle();
    const main = screen.getByRole("region", { name: "Main" });
    const search = screen.getByRole("region", { name: "Search" });
    expect(useScratchpadStore.getState().phase).toBe("open");
    await expect.element(main.getByRole("textbox")).not.toBeInTheDocument();
    await expect.element(search.getByRole("textbox")).toBeInTheDocument();
    await setPopupOpen(false);
    expect(useScratchpadStore.getState().phase).toBe("closing");
    await expect.element(main.getByRole("textbox")).not.toBeInTheDocument();
    await expect.element(search.getByRole("textbox")).toBeInTheDocument();
    await settle();
    await expect.element(search.getByRole("textbox")).not.toBeInTheDocument();
  } finally {
    await setPopupOpen(false);
  }
});

it("opens the popup's queued scratchpad after the main note settles", async () => {
  await setPopupOpen(false);
  await using screen = await render(pairedHosts("popup-host"));
  try {
    await toggle();
    await setPopupOpen(true);
    await toggle();
    expect(useScratchpadStore.getState().phase).toBe("closing");
    await settle();
    expect(useScratchpadStore.getState().phase).toBe("open");
    await expect
      .element(screen.getByRole("region", { name: "Search" }).getByRole("textbox"))
      .toBeInTheDocument();
    await expect
      .element(screen.getByRole("region", { name: "Main" }).getByRole("textbox"))
      .not.toBeInTheDocument();
  } finally {
    await setPopupOpen(false);
    await settle();
  }
});
