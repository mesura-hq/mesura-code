import type { Editor } from "@tiptap/core";
import { closeHistory } from "@tiptap/pm/history";
import { useGT } from "gt-react";
import { BookPlusIcon, CheckIcon, XIcon } from "lucide-react";
import { useLayoutEffect, useState } from "react";
import { createPortal } from "react-dom";

import { teachWord } from "../keys/composer/composerSurface";
import { acceptLiveDoubt, dismissLiveDoubt, doubtAtCaret, type LiveDoubt } from "./liveWords";

interface ShownDoubt {
  readonly doubt: LiveDoubt;
  readonly left: number;
  readonly top: number;
}

/** The doubt the user's caret is on. */
function doubtInUse(editor: Editor): ShownDoubt | null {
  if (editor.isDestroyed || !editor.view.hasFocus()) return null;
  const { state, view } = editor;
  const doubt = doubtAtCaret(state);
  if (!doubt) return null;
  const { left, top } = view.coordsAtPos(doubt.from);
  return { doubt, left, top };
}

/** What was probably said, above a doubted word: one press writes it. */
export function LiveDoubtHint({ editor }: { readonly editor: Editor }) {
  const gt = useGT();
  const [shown, setShown] = useState<ShownDoubt | null>(null);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fork: follows the ProseMirror caret and the text box's scroll, which React does not own
  useLayoutEffect(() => {
    let queued = false;
    const update = () => {
      if (queued) return;
      queued = true;
      // The editor is mid-dispatch: its DOM is measured once it settles.
      queueMicrotask(() => {
        queued = false;
        const next = doubtInUse(editor);
        setShown((current) =>
          current?.doubt === next?.doubt &&
          current?.left === next?.left &&
          current?.top === next?.top
            ? current
            : next,
        );
      });
    };
    const events = ["transaction", "focus", "blur"] as const;
    for (const event of events) editor.on(event, update);
    window.addEventListener("scroll", update, { capture: true, passive: true });
    window.addEventListener("resize", update);
    return () => {
      for (const event of events) editor.off(event, update);
      window.removeEventListener("scroll", update, true);
      window.removeEventListener("resize", update);
    };
  }, [editor]);

  if (!shown) return null;
  const { doubt } = shown;
  return createPortal(
    <span
      data-dictation-doubt-hint
      // Keeps focus in the editor: on a phone, a composer that loses focus collapses.
      onPointerDown={(event) => event.preventDefault()}
      className="fixed z-50 inline-flex -translate-y-full items-center rounded-md border border-border bg-popover text-sm shadow-sm"
      style={{ left: `min(${shown.left}px, 100vw - 11rem)`, top: shown.top - 4 }}
    >
      <button
        type="button"
        aria-label={
          doubt.likely === null ? gt`This word is right` : gt`Replace with ${doubt.likely}`
        }
        className="inline-flex min-h-8 items-center gap-1.5 rounded-md px-2 hover:bg-muted pointer-coarse:min-h-11"
        onClick={() => editor.view.dispatch(closeHistory(acceptLiveDoubt(editor.state, doubt)))}
      >
        <CheckIcon className="size-3.5 shrink-0 text-success" />
        <span className="max-w-28 truncate">{doubt.likely ?? gt`Right`}</span>
      </button>
      {doubt.likely === null ? (
        <button
          type="button"
          aria-label={gt`Add to dictation`}
          className="inline-flex min-h-8 items-center rounded-r-md border-l border-border px-2 text-muted-foreground hover:bg-muted pointer-coarse:min-h-11 pointer-coarse:px-3"
          onClick={() => teachWord(editor)}
        >
          <BookPlusIcon className="size-3.5" />
        </button>
      ) : (
        <button
          type="button"
          aria-label={gt`Keep the word`}
          className="inline-flex min-h-8 items-center rounded-r-md border-l border-border px-2 text-muted-foreground hover:bg-muted pointer-coarse:min-h-11"
          onClick={() => editor.view.dispatch(dismissLiveDoubt(editor.state, doubt))}
        >
          <XIcon className="size-3.5" />
        </button>
      )}
    </span>,
    document.body,
  );
}
