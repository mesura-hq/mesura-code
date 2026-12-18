import { useLayoutEffect, useRef, useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { act, render } from "../../test/render";
import { ComposerHandleContext } from "~/composerHandleContext";
import type { ChatComposerHandle } from "~/components/chat/ChatComposer";
import { AgentSearchPopup } from "~/components/searches/AgentSearchPopup";
import { useAgentSearchPopupStore } from "~/components/searches/agentSearchPopupStore";
import { registerScratchpadFocus } from "./scratchpadFocus";

function Note() {
  const [previous] = useState(() => document.activeElement);
  const editor = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    const focus = () => editor.current?.focus();
    focus();
    return registerScratchpadFocus(focus, previous);
  }, [previous]);
  return <input data-scratchpad-overlay ref={editor} aria-label="Note" />;
}

function workspace(note: boolean, origin: boolean) {
  return (
    <>
      <input aria-label="Main composer" />
      {origin && <button>Open scratchpad</button>}
      {note && <Note />}
      <ComposerHandleContext
        value={{
          current: {
            focusAtEnd: () =>
              document.querySelector<HTMLInputElement>('[aria-label="Main composer"]')?.focus(),
          } as ChatComposerHandle,
        }}
      >
        <AgentSearchPopup />
      </ComposerHandleContext>
    </>
  );
}

it.each([true, false])(
  "returns focus from search after the scratchpad unmounts (origin connected: %s)",
  async (keepOrigin) => {
    useAgentSearchPopupStore.setState({ open: false });
    await using screen = await render(workspace(false, true));
    const origin = screen.getByRole("button", { name: "Open scratchpad" });
    await origin.click();
    await screen.rerender(workspace(true, true));
    await expect.element(screen.getByRole("textbox", { name: "Note" })).toHaveFocus();
    try {
      await act(() => useAgentSearchPopupStore.setState({ open: true }));
      const dialog = page.getByRole("dialog", { name: "Agent search" });
      await vi.waitFor(() => expect(dialog.element().contains(document.activeElement)).toBe(true));
      await screen.rerender(workspace(false, keepOrigin));
      await act(() => useAgentSearchPopupStore.setState({ open: false }));
      await expect
        .element(keepOrigin ? origin : screen.getByRole("textbox", { name: "Main composer" }))
        .toHaveFocus();
    } finally {
      await act(() => useAgentSearchPopupStore.setState({ open: false }));
    }
  },
);
