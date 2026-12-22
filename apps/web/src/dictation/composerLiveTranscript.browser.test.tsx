import { createRef, useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";
import {
  ComposerPromptEditorTiptap,
  type ComposerPromptEditorHandle,
} from "~/components/ComposerPromptEditorTiptap";
import { act, render } from "../../test/render";
import { type LiveTranscript, useLiveTranscriptStore } from "./liveTranscriptStore";

const DRAFT_KEY = "draft-with-dictation";

function hear(change: Partial<LiveTranscript>, draftKey: string | null = DRAFT_KEY) {
  useLiveTranscriptStore.setState({
    transcript: { confirmed: "", provisional: "", phase: "listening", reason: null, ...change },
    draftKey,
  });
}

function setup() {
  useLiveTranscriptStore.setState({ transcript: null, stopped: {}, draftKey: null });
  const drafts: string[] = [];
  const editorRef = createRef<ComposerPromptEditorHandle>();
  function Composer({ initial }: { readonly initial: string }) {
    const [prompt, setPrompt] = useState({ value: initial, cursor: initial.length });
    return (
      <ComposerPromptEditorTiptap
        editorRef={editorRef}
        draftKey={DRAFT_KEY}
        value={prompt.value}
        cursor={prompt.cursor}
        richTextEnabled
        contextRecords={new Map()}
        skills={[]}
        disabled={false}
        placeholder="Ask anything"
        onChange={(value, cursor) => {
          drafts.push(value);
          setPrompt({ value, cursor });
        }}
        onPaste={() => {}}
        onCommandKeyDown={() => false}
      />
    );
  }
  return { Composer, drafts, editorRef };
}

describe("live words in the composer", () => {
  it("shows them after the draft without making them part of it", async () => {
    const { Composer, drafts, editorRef } = setup();
    await using screen = await render(<Composer initial="Hola equipo" />);
    await act(async () => hear({ confirmed: "revisen la agenda", provisional: "de mañana" }));

    await expect
      .element(screen.getByRole("textbox"))
      .toHaveTextContent("Hola equiporevisen la agenda de mañana");
    expect(editorRef.current!.readSnapshot().value).toBe("Hola equipo");
    expect(drafts).toEqual([]);

    await act(async () => useLiveTranscriptStore.setState({ transcript: null }));
    expect(screen.getByRole("textbox").element().textContent).toBe("Hola equipo");
  });

  it("keeps typed text out of the words, which move along with the caret", async () => {
    const { Composer, drafts } = setup();
    await using screen = await render(<Composer initial="uno dos" />);
    const textbox = screen.getByRole("textbox");
    await userEvent.click(textbox);
    await userEvent.keyboard("{Home}");
    await act(async () => hear({ confirmed: "dictado" }));
    await vi.waitFor(() => expect(textbox.element().textContent).toBe("dictadouno dos"));

    await userEvent.keyboard("cero ");
    await vi.waitFor(() => expect(drafts.at(-1)).toBe("cero uno dos"));
    expect(textbox.element().textContent).toBe("cero dictadouno dos");
  });

  it("leaves a draft that is not the recording's alone", async () => {
    const { Composer } = setup();
    await using screen = await render(<Composer initial="" />);
    await act(async () => hear({ confirmed: "para otro hilo" }, "another-draft"));

    await expect.element(screen.getByText("Ask anything")).toBeVisible();
    expect(screen.getByRole("textbox").element().textContent).toBe("");
  });

  it("keeps following the newest words after a correction shortens them", async () => {
    const { Composer } = setup();
    await using screen = await render(<Composer initial="" />);
    const box = screen.getByRole("textbox").element();
    // A new editor scrolls to its caret one frame after mounting; a click waits for a still page.
    await userEvent.click(screen.getByRole("textbox"));
    const words = (count: number) => Array.from({ length: count }, () => "palabra").join(" ");
    const hiddenBelow = () => box.scrollHeight - box.clientHeight - box.scrollTop;
    await act(async () => hear({ provisional: words(400) }));
    await vi.waitFor(() => expect(box.scrollTop).toBeGreaterThan(300));
    await act(async () => hear({ provisional: words(200) }));
    await vi.waitFor(() => expect(hiddenBelow()).toBeLessThan(8));
    await act(async () => hear({ provisional: words(600) }));
    await vi.waitFor(() => expect(hiddenBelow()).toBeLessThan(8));

    const scrolled = new Promise((resolve) => {
      box.addEventListener("scroll", resolve, { once: true });
    });
    box.scrollTop = 0;
    await scrolled;
    await act(async () => hear({ provisional: words(620) }));
    expect(box.scrollTop).toBe(0);
  });
});
