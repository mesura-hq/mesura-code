// Every spec dispatches a real `KeyboardEvent` from a focused element and reads
// what the app sees: whether it was prevented, whether a window listener
// registered after the engine still received it, and the engine's snapshot.
import { describe, expect, it, vi } from "vite-plus/test";
import type { KeyMode } from "@mesura/keys/keymap";

import { registerCommandHandlers } from "~/commands/commandRegistry";
import { mountKeyCommandPalette } from "~/test/keyCommandPalette";
import { fakeTimers } from "../../test/render";
import { createWindowListenerFixture, mountKeyDom } from "~/test/keyBrowserFixtures";
import {
  chatBufferHoldsKeys,
  configureKeyEngine,
  installKeyEngine,
  registerKeySurface,
  type KeySurface,
} from "./keyEngine";
import { readKeyEngineSnapshot, type EngineModeLabel } from "./keyEngineStore";
import { isPaneModeActive } from "./paneMode";
import { startFlash, isFlashActive, handleFlashKey } from "./flashSession";
import { chatSurface, setChatThreadKey } from "./chat/chatSurface";

const LAYOUT = `
  <div data-slot="sidebar" data-state="expanded">
    <div data-app-sidebar>
      <button data-testid="sidebar-row">row</button>
      <input data-testid="sidebar-search" type="search" />
    </div>
  </div>
  <div data-chat-column-maximized-away="false">
    <div data-testid="chat-focus" tabindex="0">chat</div>
    <div data-testid="composer-editor" contenteditable="true"></div>
    <div data-terminal-owner="drawer"><textarea data-testid="terminal-input"></textarea></div>
  </div>
  <div data-preview-panel-mode="inline">
    <button data-testid="panel-button">refresh</button>
    <div class="monaco-editor"><textarea data-testid="monaco-input"></textarea></div>
    <div role="tree" tabindex="0" data-testid="file-tree"></div>
  </div>`;

const byTestId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`)!;

/** Keys that the engine would act on in the chat: leader, motions, an operator, insert, flash, Escape. */
const KEYS: ReadonlyArray<{ readonly key: string; readonly code: string }> = [
  { key: " ", code: "Space" },
  { key: "j", code: "KeyJ" },
  { key: "x", code: "KeyX" },
  { key: "i", code: "KeyI" },
  { key: "s", code: "KeyS" },
  { key: "Escape", code: "Escape" },
];

function fakeSurface(scope: KeySurface["scope"], mode: KeyMode = "normal") {
  const commands: Array<readonly [string, number | null]> = [];
  const label: EngineModeLabel = mode === "visual" ? "VISUAL" : "NORMAL";
  const surface: KeySurface = {
    scope,
    mode: () => mode,
    label: () => label,
    isPending: () => false,
    handleKey: () => false,
    runCommand: (command, count) => {
      commands.push([command, count]);
      return true;
    },
    reset: () => {},
  };
  const dispose = registerKeySurface(surface);
  return { commands, [Symbol.dispose]: dispose };
}

const keyEngineListeners = createWindowListenerFixture(installKeyEngine);

function setup() {
  using stack = new DisposableStack();
  stack.use(keyEngineListeners());
  const dom = stack.use(mountKeyDom(LAYOUT));
  const reachedLaterListener: KeyboardEvent[] = [];
  const laterWindowListener = (event: KeyboardEvent) => reachedLaterListener.push(event);

  /** Dispatches a keydown from the focused element, as the browser does. */
  function press(
    key: string,
    code = key.length === 1 ? `Key${key.toUpperCase()}` : key,
    modifiers: { readonly shiftKey?: boolean; readonly repeat?: boolean } = {},
  ) {
    const target = document.activeElement ?? document.body;
    const event = new KeyboardEvent("keydown", {
      key,
      code,
      shiftKey: modifiers.shiftKey ?? false,
      repeat: modifiers.repeat ?? false,
      bubbles: true,
      cancelable: true,
    });
    const before = reachedLaterListener.length;
    target.dispatchEvent(event);
    return {
      prevented: event.defaultPrevented,
      reachedLater: reachedLaterListener.length > before,
    };
  }

  // The later capture listener models pane navigation in the app.
  window.addEventListener("keydown", laterWindowListener, true);
  stack.defer(() => window.removeEventListener("keydown", laterWindowListener, true));
  configureKeyEngine({ enabled: true });
  stack.defer(() => configureKeyEngine({ enabled: false }));
  const lifetime = stack.move();
  return {
    container: dom.container,
    reachedLaterListener,
    press,
    [Symbol.dispose]: () => lifetime.dispose(),
  };
}

describe("key engine leader in the chat", () => {
  it("consumes the leader in the chat and opens which-key only after 200 ms", () => {
    using fixture = setup();
    const { press } = fixture;
    using _timers = fakeTimers();
    using _surface = fakeSurface("chat");
    byTestId("chat-focus").focus();

    const leader = press(" ", "Space");
    expect(leader).toEqual({ prevented: true, reachedLater: false });
    expect(readKeyEngineSnapshot().pending).toEqual(["<Space>"]);
    expect(readKeyEngineSnapshot().whichKey).toBeNull();

    vi.advanceTimersByTime(199);
    expect(readKeyEngineSnapshot().whichKey).toBeNull();

    vi.advanceTimersByTime(1);
    const whichKey = readKeyEngineSnapshot().whichKey;
    expect(whichKey).not.toBeNull();
    expect(whichKey!.rows).toContainEqual(
      expect.objectContaining({ token: "w", label: "Resize panes", isGroup: false }),
    );
    expect(whichKey!.rows).toContainEqual(
      expect.objectContaining({ token: "t", label: "thread", isGroup: true }),
    );
  });

  it("runs the leader command a sequence reaches and closes which-key", () => {
    using fixture = setup();
    const { press } = fixture;
    using _timers = fakeTimers();
    using _surface = fakeSurface("chat");
    byTestId("chat-focus").focus();

    press(" ", "Space");
    vi.advanceTimersByTime(200);
    expect(readKeyEngineSnapshot().whichKey).not.toBeNull();

    expect(press("w")).toEqual({ prevented: true, reachedLater: false });
    expect(isPaneModeActive()).toBe(true);
    expect(readKeyEngineSnapshot().mode).toBe("PANE");
    expect(readKeyEngineSnapshot().whichKey).toBeNull();
    expect(readKeyEngineSnapshot().pending).toEqual([]);

    press("Escape");
    expect(isPaneModeActive()).toBe(false);
  });

  it("hands a scoped leader command to the chat surface that owns it", () => {
    using fixture = setup();
    const { press } = fixture;
    using chat = fakeSurface("chat", "visual");
    byTestId("chat-focus").focus();

    press(" ", "Space");
    press("c");
    expect(chat.commands).toEqual([["chat.cite", null]]);
  });

  it("reports a leader command whose owner is not mounted as not available, and does nothing else", () => {
    using fixture = setup();
    const { press, reachedLaterListener } = fixture;
    using _surface = fakeSurface("chat");
    byTestId("chat-focus").focus();

    expect(press(" ", "Space")).toEqual({ prevented: true, reachedLater: false });
    expect(press("t")).toEqual({ prevented: true, reachedLater: false });
    expect(press("p")).toEqual({ prevented: true, reachedLater: false });

    expect(readKeyEngineSnapshot().notice).toContain("is not available here");
    expect(reachedLaterListener.map((event) => event.key)).toEqual([]);
    expect(readKeyEngineSnapshot().pending).toEqual([]);
    expect(readKeyEngineSnapshot().whichKey).toBeNull();
    expect(readKeyEngineSnapshot().mode).toBe("NORMAL");
    expect(document.activeElement).toBe(byTestId("chat-focus"));
  });

  it("reports a leader sequence that leaves the keymap as not mapped", () => {
    using fixture = setup();
    const { press } = fixture;
    using _surface = fakeSurface("chat");
    byTestId("chat-focus").focus();

    press(" ", "Space");
    expect(press("q")).toEqual({ prevented: true, reachedLater: false });
    expect(readKeyEngineSnapshot().notice).toBe("<Space>q is not mapped");
    expect(readKeyEngineSnapshot().pending).toEqual([]);
  });
});

describe("key engine passthrough scopes", () => {
  const cases: ReadonlyArray<{
    name: string;
    focusIt: (container: HTMLElement) => void;
    mountLayer?: typeof mountKeyCommandPalette;
  }> = [
    { name: "the terminal", focusIt: () => byTestId("terminal-input").focus() },
    { name: "the Monaco editor", focusIt: () => byTestId("monaco-input").focus() },
    {
      name: "an open dialog holding focus",
      focusIt: (container) => {
        container.insertAdjacentHTML(
          "beforeend",
          '<div role="dialog"><button data-testid="dialog-button">ok</button></div>',
        );
        byTestId("dialog-button").focus();
      },
    },
    {
      name: "an open modal dialog with focus left behind it",
      focusIt: (container) => {
        container.insertAdjacentHTML("beforeend", '<div role="dialog" aria-modal="true"></div>');
        byTestId("chat-focus").focus();
      },
    },
    {
      name: "the command palette",
      focusIt: () => byTestId("chat-focus").focus(),
      mountLayer: mountKeyCommandPalette,
    },
  ];

  it.each(cases)(
    "passes every key through unconsumed in $name",
    async ({ focusIt, mountLayer }) => {
      using fixture = setup();
      const { press } = fixture;
      using _surface = fakeSurface("chat");
      await using _layer = await mountLayer?.();
      focusIt(fixture.container);
      for (const { key, code } of KEYS) {
        expect({ key, ...press(key, code) }).toEqual({
          key,
          prevented: false,
          reachedLater: true,
        });
      }
      expect(readKeyEngineSnapshot().scope).toBe("passthrough");
      expect(readKeyEngineSnapshot().pending).toEqual([]);
    },
  );
});

describe("key engine in a tree", () => {
  it("leaves the tree its own keys and takes the leader", () => {
    using fixture = setup();
    const { press } = fixture;
    byTestId("file-tree").focus();
    for (const { key, code } of KEYS.filter(({ key }) => key !== " ")) {
      expect({ key, ...press(key, code) }).toEqual({ key, prevented: false, reachedLater: true });
    }
    expect(press(" ", "Space")).toEqual({ prevented: true, reachedLater: false });
    expect(readKeyEngineSnapshot().scope).toBe("tree");
    expect(readKeyEngineSnapshot().pending).toEqual(["<Space>"]);
    // The key after the leader is the sequence's, even one the tree would take.
    expect(press("j")).toEqual({ prevented: true, reachedLater: false });
  });
});

describe("key engine in the chat without a binding", () => {
  it("swallows a printable chat key so no later window listener types it", () => {
    using fixture = setup();
    const { press } = fixture;
    using _surface = fakeSurface("chat");
    byTestId("chat-focus").focus();

    for (const key of ["x", "q", "Z", "/"]) {
      expect({ key, ...press(key) }).toEqual({ key, prevented: true, reachedLater: false });
    }
    expect(document.activeElement).toBe(byTestId("chat-focus"));
  });

  it("lets a named chat key the keymap does not bind reach later listeners", () => {
    using fixture = setup();
    const { press } = fixture;
    using _surface = fakeSurface("chat");
    byTestId("chat-focus").focus();

    expect(press("F5", "F5")).toEqual({ prevented: false, reachedLater: true });
  });

  it("leaves every key alone while Vim mode is off", () => {
    using fixture = setup();
    const { press } = fixture;
    using _surface = fakeSurface("chat");
    configureKeyEngine({ enabled: false });
    byTestId("chat-focus").focus();

    for (const { key, code } of KEYS) {
      expect({ key, ...press(key, code) }).toEqual({ key, prevented: false, reachedLater: true });
    }
  });
});

describe("key engine chat pane mark", () => {
  const chatKeysMarked = () => "mesuraChatKeys" in document.documentElement.dataset;
  /** The engine refreshes in a microtask after focus and pointer events. */
  const settle = () => Promise.resolve();

  /** Plain message text: a press there focuses nothing. */
  function chatText(): HTMLElement {
    const text = document.createElement("p");
    text.textContent = "an assistant message";
    document.querySelector("[data-chat-column-maximized-away]")!.append(text);
    return text;
  }

  function pressPointerOn(element: HTMLElement) {
    element.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
  }

  it("marks the chat while the chat buffer holds the keys with focus on <body>", async () => {
    using _fixture = setup();
    byTestId("chat-focus").focus();
    (document.activeElement as HTMLElement).blur();
    await settle();
    expect(document.activeElement).toBe(document.body);
    expect(readKeyEngineSnapshot().scope).toBe("chat");
    expect(chatKeysMarked()).toBe(true);

    byTestId("sidebar-row").focus();
    await settle();
    expect(chatKeysMarked()).toBe(false);
  });

  it("reports the chat buffer holding the keys only while it does, so window focus leaves them there", async () => {
    using _fixture = setup();
    byTestId("chat-focus").focus();
    (document.activeElement as HTMLElement).blur();
    await settle();
    expect(chatBufferHoldsKeys()).toBe(true);

    byTestId("composer-editor").focus();
    await settle();
    expect(chatBufferHoldsKeys()).toBe(false);

    configureKeyEngine({ enabled: false });
    (document.activeElement as HTMLElement).blur();
    expect(chatBufferHoldsKeys(), "with Vim mode off, <body> is no place the keys live").toBe(
      false,
    );
  });

  it("hands the keys and the mark to the chat on a press on its text, from the sidebar", async () => {
    using _fixture = setup();
    const text = chatText();
    byTestId("sidebar-row").focus();
    await settle();
    expect(readKeyEngineSnapshot().scope).toBe("sidebar");

    // The browser's order: pointerdown, its microtasks, then the blur of the
    // focused row to <body>.
    pressPointerOn(text);
    await settle();
    (document.activeElement as HTMLElement).blur();
    await settle();

    expect(readKeyEngineSnapshot().scope).toBe("chat");
    expect(chatKeysMarked()).toBe(true);
  });

  it("hands the keys to the chat on a press on its text when <body> already has focus", async () => {
    using _fixture = setup();
    const text = chatText();
    byTestId("sidebar-row").focus();
    await settle();
    (document.activeElement as HTMLElement).blur();
    await settle();
    expect(document.activeElement).toBe(document.body);
    expect(readKeyEngineSnapshot().scope).toBe("sidebar");

    pressPointerOn(text);
    await settle();

    expect(readKeyEngineSnapshot().scope).toBe("chat");
    expect(chatKeysMarked()).toBe(true);
  });

  it("drops the mark when Vim mode turns off", async () => {
    using _fixture = setup();
    byTestId("chat-focus").focus();
    (document.activeElement as HTMLElement).blur();
    await settle();
    expect(chatKeysMarked()).toBe(true);

    configureKeyEngine({ enabled: false });
    expect(chatKeysMarked()).toBe(false);
  });
});

function startTestFlash(scope: "chat" | "composer" = "chat") {
  startFlash({ scope, backdrop: () => [], collect: () => [], jump: () => {} });
}

describe("flash ownership", () => {
  it("keeps no-match search keys inside the session with the real engine", () => {
    using fixture = setup();
    byTestId("chat-focus").focus();
    startTestFlash();
    for (const key of ["Q", "i", "x", " "]) {
      expect(fixture.press(key)).toEqual({ prevented: true, reachedLater: false });
      expect(isFlashActive("chat")).toBe(true);
    }
    fixture.press("Escape");
    expect(isFlashActive()).toBe(false);
  });

  it("cancels chat flash on composer focus, before the composer can consume it", () => {
    using _fixture = setup();
    byTestId("chat-focus").focus();
    startTestFlash();
    byTestId("composer-editor").focus();
    expect(isFlashActive()).toBe(false);
  });

  it("cancels on a pointer press outside the owner even without a focus change", () => {
    using _fixture = setup();
    byTestId("chat-focus").focus();
    startTestFlash();
    byTestId("sidebar-row").dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    expect(isFlashActive()).toBe(false);
  });

  it("preserves flash for focus and pointer presses inside its owner", () => {
    using _fixture = setup();
    byTestId("chat-focus").focus();
    startTestFlash();
    byTestId("chat-focus").dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    byTestId("chat-focus").focus();
    expect(isFlashActive("chat")).toBe(true);
    expect(isFlashActive("composer")).toBe(false);
  });

  it("cancels when an iframe gains focus", () => {
    using _fixture = setup();
    const frame = document.createElement("iframe");
    byTestId("chat-focus").append(frame);
    byTestId("chat-focus").focus();
    startTestFlash();
    frame.focus();
    expect(isFlashActive()).toBe(false);
  });

  it.each([
    'role="dialog"',
    'role="menu"',
    'data-slot="menu-popup"',
    "data-composer-command-drawer",
  ])("cancels when a layer opens with focus left behind: %s", async (attributes) => {
    using fixture = setup();
    byTestId("chat-focus").focus();
    startTestFlash();
    fixture.container.insertAdjacentHTML("beforeend", `<div ${attributes}></div>`);
    await vi.waitFor(() => expect(isFlashActive()).toBe(false));
  });

  it("cancels when the command palette opens with focus left behind", async () => {
    using _fixture = setup();
    byTestId("chat-focus").focus();
    startTestFlash();
    await using _palette = await mountKeyCommandPalette();
    await vi.waitFor(() => expect(isFlashActive()).toBe(false));
  });

  it("cancels on thread change and when the engine turns off", () => {
    using _fixture = setup();
    byTestId("chat-focus").focus();
    startTestFlash();
    setChatThreadKey("flash-owner-next-thread");
    expect(isFlashActive()).toBe(false);
    startTestFlash();
    configureKeyEngine({ enabled: false });
    expect(isFlashActive()).toBe(false);
  });

  it("never lets the chat consume a composer flash", () => {
    using _fixture = setup();
    byTestId("composer-editor").focus();
    startTestFlash("composer");
    expect(chatSurface.handleKey("q", new KeyboardEvent("keydown"))).toBe(false);
    expect(isFlashActive("composer")).toBe(true);
    expect(handleFlashKey("<Esc>")).toBe(true);
  });

  it("preserves a pending leader when focus stays in its owner", () => {
    using fixture = setup();
    byTestId("chat-focus").focus();
    fixture.press(" ", "Space");
    const button = document.createElement("button");
    byTestId("chat-focus").append(button);
    button.focus();
    expect(readKeyEngineSnapshot().pending).toEqual(["<Space>"]);
  });

  it("clears pending leader state when focus changes owner", () => {
    using fixture = setup();
    byTestId("chat-focus").focus();
    fixture.press(" ", "Space");
    byTestId("composer-editor").focus();
    expect(readKeyEngineSnapshot().pending).toEqual([]);
  });
});

describe("colon opens the command palette in normal mode", () => {
  it.each([
    { name: "US Shift+Semicolon", code: "Semicolon", shiftKey: true },
    { name: "Spanish/LatAm Shift+Period", code: "Period", shiftKey: true },
    { name: "bare colon", code: "Period", shiftKey: false },
  ])("runs commandPalette.toggle on ':' in chat normal mode ($name)", ({ code, shiftKey }) => {
    using fixture = setup();
    using _surface = fakeSurface("chat", "normal");
    const toggle = vi.fn();
    using _command = {
      [Symbol.dispose]: registerCommandHandlers({ "commandPalette.toggle": toggle }),
    };
    byTestId("chat-focus").focus();

    expect(fixture.press(":", code, { shiftKey })).toEqual({
      prevented: true,
      reachedLater: false,
    });
    expect(toggle).toHaveBeenCalledTimes(1);
  });

  it.each(["sidebar-row", "panel-button"] as const)(
    "runs commandPalette.toggle on ':' in normal mode from %s",
    (targetId) => {
      using fixture = setup();
      const toggle = vi.fn();
      using _command = {
        [Symbol.dispose]: registerCommandHandlers({ "commandPalette.toggle": toggle }),
      };
      byTestId(targetId).focus();

      expect(fixture.press(":", "Semicolon", { shiftKey: true })).toEqual({
        prevented: true,
        reachedLater: false,
      });
      expect(toggle).toHaveBeenCalledTimes(1);
    },
  );

  it("does not open the command palette on ':' in chat visual mode", () => {
    using fixture = setup();
    using _surface = fakeSurface("chat", "visual");
    const toggle = vi.fn();
    using _command = {
      [Symbol.dispose]: registerCommandHandlers({ "commandPalette.toggle": toggle }),
    };
    byTestId("chat-focus").focus();

    expect(fixture.press(":", "Semicolon", { shiftKey: true })).toEqual({
      prevented: true,
      reachedLater: false,
    });
    expect(toggle).not.toHaveBeenCalled();
  });

  it.each(["sidebar-search", "terminal-input", "monaco-input", "file-tree"] as const)(
    "passes ':' through unconsumed in %s",
    (targetId) => {
      using fixture = setup();
      const toggle = vi.fn();
      using _command = {
        [Symbol.dispose]: registerCommandHandlers({ "commandPalette.toggle": toggle }),
      };
      byTestId(targetId).focus();

      expect(fixture.press(":", "Semicolon", { shiftKey: true })).toEqual({
        prevented: false,
        reachedLater: true,
      });
      expect(toggle).not.toHaveBeenCalled();
    },
  );

  it("keeps ':' inside flash instead of opening the command palette", () => {
    using fixture = setup();
    using _surface = fakeSurface("chat", "normal");
    const toggle = vi.fn();
    using _command = {
      [Symbol.dispose]: registerCommandHandlers({ "commandPalette.toggle": toggle }),
    };
    byTestId("chat-focus").focus();
    startTestFlash();

    expect(fixture.press(":", "Semicolon", { shiftKey: true })).toEqual({
      prevented: true,
      reachedLater: false,
    });
    expect(toggle).not.toHaveBeenCalled();
    expect(isFlashActive("chat")).toBe(true);
    fixture.press("Escape");
  });

  it("consumes repeated ':' without opening the command palette", () => {
    using fixture = setup();
    using _surface = fakeSurface("chat", "normal");
    const toggle = vi.fn();
    using _command = {
      [Symbol.dispose]: registerCommandHandlers({ "commandPalette.toggle": toggle }),
    };
    byTestId("chat-focus").focus();

    expect(fixture.press(":", "Semicolon", { shiftKey: true, repeat: true })).toEqual({
      prevented: true,
      reachedLater: false,
    });
    expect(toggle).not.toHaveBeenCalled();
  });
});
