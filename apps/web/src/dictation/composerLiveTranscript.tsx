import { type Editor, Extension } from "@tiptap/core";
import { type EditorState, Plugin } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import { useLayoutEffect, useState } from "react";
import { createPortal } from "react-dom";

import { cn } from "~/lib/utils";
import { attachLiveDraftEditor, isRecordingLiveWords } from "./liveDraft";
import { useLiveTranscriptInDraft } from "./liveTranscriptStore";
import { LiveDoubtHint } from "./LiveDoubtHint";
import { LiveTranscriptInline } from "./LiveTranscriptText";
import { hasTouchedDraft, liveWordsKey, liveWordsPlugin } from "./liveWords";

interface LiveTranscriptHost {
  readonly element: HTMLElement;
  /** Whether the marker would go in at the caret rather than at the draft's end. */
  readonly hasCaret: () => boolean;
}

const hosts = new WeakMap<Editor, LiveTranscriptHost>();

/**
 * Greys the words that may still change and marks where the next one lands. The words themselves
 * are draft text (`liveWords.ts`).
 */
export const ComposerLiveTranscriptExtension = Extension.create({
  name: "mesura-live-transcript",
  addProseMirrorPlugins() {
    const { editor } = this;
    return [
      new Plugin({
        props: {
          decorations: (state) => {
            const host = hosts.get(editor);
            return liveWordsDecorations(state, host);
          },
        },
      }),
      liveWordsPlugin(),
    ];
  },
});

function liveWordsDecorations(state: EditorState, host: LiveTranscriptHost | undefined) {
  const live = liveWordsKey.getState(state);
  const regions = Object.entries(live?.regions ?? {});
  const doubts = live?.doubts ?? [];
  if (regions.length === 0 && doubts.length === 0) return null;
  const decorations = doubts.map((doubt) =>
    Decoration.inline(doubt.from, doubt.to, {
      class: cn(
        "underline decoration-wavy decoration-from-font underline-offset-4",
        doubt.likely === null ? "decoration-(--mesura-dictation-name)" : "decoration-destructive",
      ),
      "data-dictation-doubt": doubt.likely ?? "",
    }),
  );
  for (const [id, region] of regions) {
    for (const word of region.words.slice(region.confirmedCount)) {
      if (word.owned || word.to <= word.from) continue;
      decorations.push(
        Decoration.inline(word.from, word.to, {
          class: "text-muted-foreground italic",
          "data-dictation-provisional": "",
        }),
      );
    }
    if (!host || !isRecordingLiveWords(id)) continue;
    if (region.end > region.start) {
      decorations.push(
        Decoration.inline(region.start, region.end, {
          class: "bg-primary/10",
          "data-dictation-place": "",
        }),
      );
    }
    const { parent, parentOffset } = state.doc.resolve(region.end);
    const before = parent.textBetween(0, parentOffset, undefined, "\uFFFC");
    host.element.toggleAttribute("data-space-before", /\S$/.test(before));
    decorations.push(
      Decoration.widget(region.end, host.element, { key: "mesura-live-transcript", side: -1 }),
    );
  }
  return DecorationSet.create(state.doc, decorations);
}

export function ComposerLiveTranscript(props: {
  readonly editor: Editor | null;
  readonly draftKey: string | undefined;
  readonly hasCaret: () => boolean;
}) {
  const shown = useLiveTranscriptInDraft(props.draftKey);
  const { editor, draftKey, hasCaret } = props;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fork: hands the draft's editor to the recording that writes into it, and takes it back
  useLayoutEffect(() => {
    if (!editor || draftKey === undefined) return;
    let detach: (() => void) | null = null;
    let left = false;
    // The composer puts the draft into the editor in this same commit, after this effect.
    queueMicrotask(() => {
      if (!left && !editor.isDestroyed) detach = attachLiveDraftEditor(draftKey, editor, hasCaret);
    });
    return () => {
      left = true;
      detach?.();
    };
  }, [editor, draftKey, hasCaret]);
  if (!editor) return null;
  return (
    <>
      {shown ? <PlacedLiveTranscript editor={editor} hasCaret={hasCaret} /> : null}
      <LiveDoubtHint editor={editor} />
    </>
  );
}

function PlacedLiveTranscript(props: {
  readonly editor: Editor;
  readonly hasCaret: () => boolean;
}) {
  const { editor, hasCaret } = props;
  const [element] = useState(() => {
    const created = document.createElement("span");
    created.className = "data-space-before:before:content-['_']";
    return created;
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fork: lends the words' element to the ProseMirror view, which owns the editor's DOM
  useLayoutEffect(() => {
    const redraw = () => {
      if (!editor.isDestroyed) editor.view.dispatch(editor.state.tr);
    };
    hosts.set(editor, { element, hasCaret });
    redraw();
    const stopFollowing = keepNewestWordsInView(editor, element);
    return () => {
      stopFollowing();
      hosts.delete(editor);
      redraw();
    };
  }, [editor, element, hasCaret]);

  return createPortal(<LiveTranscriptInline />, element);
}

/** Scrolls the text box as words arrive, unless the user scrolled up to read. */
function keepNewestWordsInView(editor: Editor, words: HTMLElement): () => void {
  const scroller = editor.view.dom;
  /** How far below the visible text the newest word sits. */
  const hiddenHeight = () => {
    const bottom = [...words.getClientRects()].at(-1)?.bottom;
    if (bottom === undefined) return 0;
    const paddingBottom = Number.parseFloat(getComputedStyle(scroller).paddingBottom);
    return bottom - (scroller.getBoundingClientRect().bottom - paddingBottom);
  };
  // Asked where a scroll ended, not which way it went: shorter text moves the box up by itself.
  let following = true;
  const onScroll = () => {
    following = hiddenHeight() <= 4;
  };
  const follow = () => {
    let hidden = following ? hiddenHeight() : 0;
    if (hidden > 0 && editor.view.hasFocus() && hasTouchedDraft(editor.state)) {
      // The user is writing further up: the newest words must not take the view from them.
      const caret = editor.view.coordsAtPos(editor.state.selection.head);
      hidden = Math.min(hidden, caret.top - scroller.getBoundingClientRect().top - 4);
    }
    if (hidden > 0) scroller.scrollTop += Math.ceil(hidden);
  };
  // Returning to the recording's thread mounts the words already said.
  follow();
  const observer = new MutationObserver(follow);
  scroller.addEventListener("scroll", onScroll, { passive: true });
  observer.observe(scroller, { childList: true, characterData: true, subtree: true });
  return () => {
    scroller.removeEventListener("scroll", onScroll);
    observer.disconnect();
  };
}
