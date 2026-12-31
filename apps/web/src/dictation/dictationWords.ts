import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { addDictationWord, type DictationWord } from "@t3tools/shared/dictationVocabulary";
import type { Editor } from "@tiptap/core";
import { create } from "zustand";

import {
  dismissLiveDoubt,
  doubtAtCaret,
  type LiveDoubt,
  markWordToCheck,
  readLiveDoubts,
} from "./liveWords";

/** The open "Add word to dictation" dialog, asked for from the palette or a draft. */
export interface AddWordRequest {
  /** `null`: the server that dictation writes into, else the first one. */
  readonly environmentId: EnvironmentId | null;
  readonly term: string;
  /** Gets the word as it was saved. */
  readonly onAdded?: (term: string) => void;
  readonly onClose?: () => void;
}

export const useAddWordRequest = create<{ readonly request: AddWordRequest | null }>(() => ({
  request: null,
}));

/** Words on their way to the server: its settings may not include them yet when the next one comes. */
let wordsBeingSaved: ReadonlyArray<{
  readonly environmentId: EnvironmentId;
  readonly word: DictationWord;
}> = [];

/** How long the server's settings may take to arrive here after it answered a save. */
const SETTINGS_ECHO_MS = 5_000;

/** The list to save: what the server has, the words still on their way, and this one. */
export function saveDictationWord(
  environmentId: EnvironmentId,
  stored: ReadonlyArray<string>,
  word: DictationWord,
): {
  readonly lines: string[];
  readonly onSaved: () => void;
  readonly onFailed: () => void;
} {
  const saving = { environmentId, word };
  wordsBeingSaved = [...wordsBeingSaved, saving];
  const forget = () => {
    wordsBeingSaved = wordsBeingSaved.filter((other) => other !== saving);
  };
  return {
    lines: wordsBeingSaved
      .filter((other) => other.environmentId === environmentId)
      .reduce((lines, other) => addDictationWord(lines, other.word), [...stored]),
    onSaved: () => void setTimeout(forget, SETTINGS_ECHO_MS),
    onFailed: forget,
  };
}

export const openAddDictationWord = (request: AddWordRequest) =>
  useAddWordRequest.setState({ request });
export const isAddDictationWordOpen = () => useAddWordRequest.getState().request !== null;
export function closeAddDictationWord(): void {
  const { request } = useAddWordRequest.getState();
  useAddWordRequest.setState({ request: null });
  request?.onClose?.();
}

/**
 * Teaches dictation a word of the draft: `range`, or the marked word at the caret. The mark follows
 * the word while the dialog is open and more words arrive, so the new spelling lands on it.
 */
export function teachWordInDraft(
  editor: Editor,
  range: { readonly from: number; readonly to: number } | undefined,
  onClose: () => void,
): void {
  let word: LiveDoubt | null = range ? null : doubtAtCaret(editor.state);
  if (range) {
    const marked = readLiveDoubts(editor.state).find(
      (doubt) => doubt.from < range.to && range.from < doubt.to,
    );
    if (!marked) editor.view.dispatch(markWordToCheck(editor.state, range));
    word =
      marked ?? readLiveDoubts(editor.state).find((doubt) => doubt.from === range.from) ?? null;
  }
  const taught = word;
  openAddDictationWord({
    environmentId: null,
    onClose,
    term: taught?.likely ?? taught?.word ?? "",
    onAdded: (term) => {
      if (!taught || editor.isDestroyed) return;
      const current = readLiveDoubts(editor.state).filter(({ word }) => word === taught.word);
      for (const doubt of current.toReversed()) {
        editor.view.dispatch(
          term === doubt.word
            ? dismissLiveDoubt(editor.state, doubt)
            : editor.state.tr.insertText(term, doubt.from, doubt.to),
        );
        if (term === doubt.word) break;
      }
    },
  });
}
