import { type Editor, Extension } from "@tiptap/core";
import { type EditorState, Plugin, Selection } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import { useLayoutEffect, useState } from "react";
import { createPortal } from "react-dom";

import { useLiveTranscriptInDraft } from "./liveTranscriptStore";
import { LiveTranscriptInline } from "./LiveTranscriptText";

interface LiveTranscriptHost {
  readonly element: HTMLElement;
  /** Whether the marker would go in at the caret rather than at the draft's end. */
  readonly hasCaret: () => boolean;
}

const hosts = new WeakMap<Editor, LiveTranscriptHost>();

/**
 * Draws the recording's words where the marker would go in now. They are a decoration, never
 * document text: nothing is saved, sent or undone until the job fills the marker.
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
            return host ? liveTranscriptDecoration(state, host) : null;
          },
        },
      }),
    ];
  },
});

function liveTranscriptDecoration(state: EditorState, host: LiveTranscriptHost): DecorationSet {
  const position = host.hasCaret() ? state.selection.from : Selection.atEnd(state.doc).from;
  const $position = state.doc.resolve(position);
  const before = $position.parent.textBetween(0, $position.parentOffset, undefined, "\uFFFC");
  const after = $position.parent.textBetween(
    $position.parentOffset,
    $position.parent.content.size,
    undefined,
    "\uFFFC",
  );
  host.element.toggleAttribute("data-space-before", /\S$/.test(before));
  host.element.toggleAttribute("data-space-after", /^\S/.test(after));
  // A negative side leaves the caret after the words, as if they were typed.
  return DecorationSet.create(state.doc, [
    Decoration.widget(position, host.element, { key: "mesura-live-transcript", side: -1 }),
  ]);
}

export function ComposerLiveTranscript(props: {
  readonly editor: Editor | null;
  readonly draftKey: string | undefined;
  readonly hasCaret: () => boolean;
}) {
  const shown = useLiveTranscriptInDraft(props.draftKey);
  return shown && props.editor ? (
    <PlacedLiveTranscript editor={props.editor} hasCaret={props.hasCaret} />
  ) : null;
}

function PlacedLiveTranscript(props: {
  readonly editor: Editor;
  readonly hasCaret: () => boolean;
}) {
  const { editor, hasCaret } = props;
  const [element] = useState(() => {
    const created = document.createElement("span");
    created.className =
      "data-space-before:before:content-['_'] data-space-after:after:content-['_']";
    return created;
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fork: lends the words' element to the ProseMirror view, which owns the editor's DOM
  useLayoutEffect(() => {
    const redraw = () => {
      if (!editor.isDestroyed) editor.view.dispatch(editor.state.tr);
    };
    hosts.set(editor, { element, hasCaret });
    redraw();
    const stopFollowing = keepNewestWordsInView(editor.view.dom, element);
    return () => {
      stopFollowing();
      hosts.delete(editor);
      redraw();
    };
  }, [editor, element, hasCaret]);

  return createPortal(<LiveTranscriptInline />, element);
}

/** Scrolls the text box as words arrive, unless the user scrolled up to read. */
function keepNewestWordsInView(scroller: HTMLElement, words: HTMLElement): () => void {
  let followedScrollTop = 0;
  const observer = new MutationObserver(() => {
    if (scroller.scrollTop < followedScrollTop - 4) return;
    const bottom = [...words.getClientRects()].at(-1)?.bottom;
    if (bottom === undefined) return;
    const visibleBottom =
      scroller.getBoundingClientRect().bottom -
      Number.parseFloat(getComputedStyle(scroller).paddingBottom);
    if (bottom > visibleBottom) scroller.scrollTop += Math.ceil(bottom - visibleBottom);
    followedScrollTop = scroller.scrollTop;
  });
  observer.observe(words, { childList: true, characterData: true, subtree: true });
  return () => observer.disconnect();
}
