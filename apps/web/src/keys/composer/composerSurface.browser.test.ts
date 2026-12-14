import { freshTestId } from "~/test/freshTestId";
// Drives `composerSurface` the way the key engine does (`handleKey`, `reset`)
// and the composer does (`registerComposerVimAdapter`), and reads the
// attribute `mesura.css` draws the composer's Vim ring from.
import { describe, expect, it } from "vite-plus/test";

import { mountPlainComposer, registerTestComposerAdapter } from "~/test/keyBrowserFixtures";

import { composerSurface } from "./composerSurface";

function mountComposer() {
  using stack = new DisposableStack();
  const composer = stack.use(mountPlainComposer("hello world"));
  const draftKey = freshTestId("composer-draft");
  const adapter = stack.use(registerTestComposerAdapter(composer.adapter(() => draftKey)));
  composer.setCursor(5);
  const lifetime = stack.move();
  return {
    [Symbol.dispose]: () => lifetime.dispose(),
    disposeAdapter: () => adapter.dispose(),
    surface: composer.surface,
    editor: composer.element,
  };
}

/** Hands the surface a token as the key engine does, with its keydown event. */
function press(token: string): boolean {
  const key = token === "<Esc>" ? "Escape" : token;
  return composerSurface.handleKey(token, new KeyboardEvent("keydown", { key }));
}

const ringOf = (surface: HTMLElement) => surface.getAttribute("data-mesura-composer-vim");

describe("composer Vim ring", () => {
  it("rings the composer surface in normal and visual mode and clears it in insert", () => {
    using fixture = mountComposer();
    const { surface, editor } = fixture;
    expect(ringOf(surface)).toBeNull();

    expect(press("<Esc>")).toBe(true);
    expect(ringOf(surface)).toBe("normal");
    expect(editor.getAttribute("data-mesura-vim")).toBe("normal");

    press("v");
    expect(ringOf(surface)).toBe("visual");
    expect(editor.getAttribute("data-mesura-vim")).toBe("visual");

    press("<Esc>");
    expect(ringOf(surface)).toBe("normal");

    press("i");
    expect(composerSurface.mode()).toBe("insert");
    expect(ringOf(surface)).toBeNull();
    expect(editor.hasAttribute("data-mesura-vim")).toBe(false);
  });

  it("clears the composer ring when focus leaves the editor", () => {
    using fixture = mountComposer();
    const { surface, editor } = fixture;
    press("<Esc>");
    expect(ringOf(surface)).toBe("normal");

    editor.dispatchEvent(new FocusEvent("focusout", { bubbles: true, relatedTarget: null }));
    expect(ringOf(surface)).toBeNull();
    expect(editor.hasAttribute("data-mesura-vim")).toBe(false);
  });

  it("clears the composer ring when Vim mode turns off", () => {
    using fixture = mountComposer();
    const { surface } = fixture;
    press("<Esc>");
    press("v");
    expect(ringOf(surface)).toBe("visual");

    // `configureKeyEngine({ enabled: false })` resets every registered surface.
    composerSurface.reset();
    expect(ringOf(surface)).toBeNull();
  });

  it("clears the composer ring when the editor unmounts before its surface", () => {
    using fixture = mountComposer();
    const { surface, editor } = fixture;
    press("<Esc>");
    expect(ringOf(surface)).toBe("normal");

    editor.remove();
    fixture.disposeAdapter();
    expect(ringOf(surface)).toBeNull();
    expect(composerSurface.mode()).toBe("insert");
  });
});

describe("composer colon keymap handoff", () => {
  it("yields ':' to the keymap in normal mode without leaving normal mode", () => {
    using fixture = mountComposer();
    press("<Esc>");
    expect(composerSurface.label()).toBe("NORMAL");

    expect(press(":")).toBe(false);
    expect(composerSurface.label()).toBe("NORMAL");
    expect(fixture.editor.textContent).toBe("hello world");
  });

  it("keeps ':' inside pending char motions and edits such as r:", () => {
    using fixture = mountComposer();
    press("<Esc>");
    expect(press("r")).toBe(true);
    expect(composerSurface.isPending()).toBe(true);
    expect(press(":")).toBe(true);
    expect(composerSurface.label()).toBe("NORMAL");
    // Leaving insert mode at offset 5 lands the block cursor on index 4 ("o").
    expect(fixture.editor.textContent).toBe("hell: world");
  });

  it("consumes ':' in visual mode so it never types into the editor", () => {
    using fixture = mountComposer();
    press("<Esc>");
    press("v");
    expect(composerSurface.label()).toBe("VISUAL");

    expect(press(":")).toBe(true);
    expect(composerSurface.label()).toBe("VISUAL");
    expect(fixture.editor.textContent).toBe("hello world");
  });

  it("keeps ':' inside a '/' search instead of yielding it to the keymap", () => {
    using _fixture = mountComposer();
    press("<Esc>");
    expect(press("/")).toBe(true);
    expect(press(":")).toBe(true);
    expect(press("<CR>")).toBe(true);
    expect(composerSurface.label()).toBe("NORMAL");
    // Once search ends, normal mode yields ':' to the keymap again.
    expect(press(":")).toBe(false);
  });

  it("clears a pending count on ':' without wedging normal mode", () => {
    using fixture = mountComposer();
    press("<Esc>");
    expect(press("2")).toBe(true);
    expect(composerSurface.isPending()).toBe(true);
    expect(press(":")).toBe(true);
    expect(composerSurface.isPending()).toBe(false);
    expect(composerSurface.label()).toBe("NORMAL");
    // Normal mode edits still work after the cancelled count.
    expect(press("x")).toBe(true);
    expect(fixture.editor.textContent).toBe("hell world");
  });

  it("leaves ':' to insert mode typing", () => {
    using _fixture = mountComposer();
    expect(composerSurface.mode()).toBe("insert");
    expect(press(":")).toBe(false);
  });
});
