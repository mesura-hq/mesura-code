import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import {
  type EditorState,
  Plugin,
  PluginKey,
  Selection,
  TextSelection,
  type Transaction,
} from "@tiptap/pm/state";
import type { Mappable } from "@tiptap/pm/transform";

import { splitWords, wordChanges } from "./wordChanges";

/**
 * The dictated words as text of the draft. Each word remembers what was heard and where it is, so
 * later transcripts change only words the user did not touch: the user's edit always wins.
 */

export interface LiveWord {
  /** What the transcription wrote. */
  readonly heard: string;
  readonly from: number;
  readonly to: number;
  /** The user changed or deleted it; no transcript writes it again. */
  readonly owned: boolean;
}

export interface LiveWords {
  readonly words: ReadonlyArray<LiveWord>;
  /** Where the next word goes. */
  readonly end: number;
  readonly confirmedCount: number;
}

/** A word that was probably misheard, until the user settles it or it changes. */
export interface LiveDoubt {
  readonly word: string;
  readonly likely: string;
  readonly from: number;
  readonly to: number;
}

type LiveWordsById = Readonly<Record<string, LiveWords>>;

interface LiveWordsPluginState {
  readonly regions: LiveWordsById;
  /** The user typed at the caret last, so new words must not push it along. */
  readonly typing: boolean;
  /** Words landed in this document: `u` must use the editor's history, which steps over them. */
  readonly landed: boolean;
  /** In document order. They outlive the recording. */
  readonly doubts: ReadonlyArray<LiveDoubt>;
}

export const liveWordsKey = new PluginKey<LiveWordsPluginState>("mesura-live-words");

const DOUBTS = "mesura-dictation-doubts";
const SPOKEN_CORRECTION = "mesura-spoken-correction";

const NONE: LiveWordsPluginState = { regions: {}, typing: false, landed: false, doubts: [] };

export function liveWordsPlugin(): Plugin<LiveWordsPluginState> {
  return new Plugin<LiveWordsPluginState>({
    key: liveWordsKey,
    state: {
      init: () => NONE,
      apply: (tr, previous) => {
        const doubts =
          (tr.getMeta(DOUBTS) as ReadonlyArray<LiveDoubt> | undefined) ??
          (tr.docChanged && previous.doubts.length > 0
            ? carryDoubts(previous.doubts, tr.mapping, tr.doc)
            : previous.doubts);
        const written = tr.getMeta(liveWordsKey) as LiveWordsById | undefined;
        if (written) return { regions: written, typing: previous.typing, landed: true, doubts };
        const typing = tr.getMeta(SPOKEN_CORRECTION)
          ? previous.typing
          : tr.docChanged || (previous.typing && !tr.selectionSet);
        if (!tr.docChanged) {
          return typing === previous.typing && doubts === previous.doubts
            ? previous
            : { ...previous, typing, doubts };
        }
        return {
          typing,
          landed: previous.landed,
          doubts,
          regions: Object.fromEntries(
            Object.entries(previous.regions).map(([id, region]) => [
              id,
              carryThroughEdit(region, tr.mapping, tr.doc),
            ]),
          ),
        };
      },
    },
  });
}

export function readLiveWords(state: EditorState, id: string): LiveWords | undefined {
  return liveWordsKey.getState(state)?.regions[id];
}

/** Whether `u` in Vim mode must go through the editor's own history. */
export function draftHasLiveWords(state: EditorState): boolean {
  return liveWordsKey.getState(state)?.landed ?? false;
}

function writeRegion(tr: Transaction, state: EditorState, id: string, region: LiveWords | null) {
  const { [id]: _previous, ...others } = liveWordsKey.getState(state)?.regions ?? {};
  // Another recording's words may sit after these ones.
  const regions: Record<string, LiveWords> = {};
  for (const [otherId, other] of Object.entries(others)) {
    regions[otherId] = moveRegion(other, tr.mapping);
  }
  if (region) regions[id] = region;
  return tr.setMeta(liveWordsKey, regions).setMeta("addToHistory", false);
}

const moveWord = (word: LiveWord, mapping: Mappable): LiveWord => {
  const from = mapping.map(word.from, 1);
  const to = mapping.map(word.to, -1);
  return { ...word, from: Math.min(from, to), to };
};

const moveRegion = (region: LiveWords, mapping: Mappable): LiveWords => ({
  ...region,
  words: region.words.map((word) => moveWord(word, mapping)),
  end: mapping.map(region.end, 1),
});

const characterAt = (doc: ProseMirrorNode, position: number) =>
  position < 0 || position >= doc.content.size
    ? ""
    : doc.textBetween(position, position + 1, "\n", "\uFFFC");

/** A doubt stands for the word as heard: any change to that word settles it. */
function carryDoubts(
  doubts: ReadonlyArray<LiveDoubt>,
  mapping: Mappable,
  doc: ProseMirrorNode,
): ReadonlyArray<LiveDoubt> {
  return doubts.flatMap((doubt) => {
    const from = mapping.map(doubt.from, 1);
    const to = mapping.map(doubt.to, -1);
    const isSame =
      to > from &&
      doc.textBetween(from, to, "\n", "\uFFFC") === doubt.word &&
      !isLetter(characterAt(doc, from - 1)) &&
      !isLetter(characterAt(doc, to));
    return isSame ? [{ ...doubt, from, to }] : [];
  });
}

const isLetter = (character: string) => /[\p{L}\p{N}]/u.test(character);

const isInk = (character: string) => character !== "" && !/\s/.test(character);

/** A word the user extended ("casa" to "casas") reads the same between its ends: look past them. */
function isAsHeard(doc: ProseMirrorNode, word: LiveWord): boolean {
  return (
    doc.textBetween(word.from, word.to, "\n", "\uFFFC") === word.heard &&
    !isInk(characterAt(doc, word.from - 1)) &&
    !isInk(characterAt(doc, word.to))
  );
}

function carryThroughEdit(region: LiveWords, mapping: Mappable, doc: ProseMirrorNode): LiveWords {
  const moved = moveRegion(region, mapping);
  return {
    ...moved,
    words: moved.words.map((word) =>
      word.owned || isAsHeard(doc, word) ? word : { ...word, owned: true },
    ),
  };
}

/** Starts a recording's words at the caret, or at the draft's end when it has none. */
export function beginLiveWords(state: EditorState, id: string, atCaret: boolean): Transaction {
  const { tr } = state;
  if (!atCaret) tr.setSelection(Selection.atEnd(tr.doc));
  const end = tr.selection.to;
  return writeRegion(tr, state, id, { words: [], end, confirmedCount: 0 });
}

/** Puts `node` right after the words; a caret that sat there stays before it. */
export function placeAfterLiveWords(
  state: EditorState,
  id: string,
  node: ProseMirrorNode,
): Transaction | null {
  const region = readLiveWords(state, id);
  if (!region) return null;
  const { tr, selection } = state;
  tr.insert(region.end, node);
  if (isInk(characterAt(state.doc, region.end - 1))) tr.insertText(" ", region.end);
  if (selection.empty && selection.from === region.end) {
    tr.setSelection(TextSelection.create(tr.doc, region.end));
  }
  return writeRegion(tr, state, id, region);
}

export function endLiveWords(state: EditorState, id: string): Transaction {
  return writeRegion(state.tr, state, id, null);
}

/** Whether the caret sits where words arrive and moves along with them. */
export function caretFollowsWords(state: EditorState, region: LiveWords): boolean {
  const { selection } = state;
  return (
    selection.empty &&
    selection.from === region.end &&
    !(liveWordsKey.getState(state)?.typing ?? false)
  );
}

/**
 * Brings the draft to a newer transcript. Works from the last change to the first, so positions
 * before each change stay valid while it is made.
 */
export function hearTranscript(
  state: EditorState,
  id: string,
  heard: { readonly confirmed: string; readonly provisional: string },
): Transaction | null {
  const region = readLiveWords(state, id);
  if (!region) return null;
  const confirmed = splitWords(heard.confirmed);
  const next = [...confirmed, ...splitWords(heard.provisional)];
  const old = region.words;
  const changes = wordChanges(
    old.map((word) => word.heard),
    next,
  );
  if (changes.length === 0 && confirmed.length === region.confirmedCount) return null;

  const { tr } = state;
  const follows = caretFollowsWords(state, region);
  const caret = state.selection.empty ? state.selection.from : null;
  /** Each written word with the number of steps already in `tr`, to map it through the later ones. */
  const written = new Map<number, { word: LiveWord; steps: number }>();
  const write = (index: number, word: LiveWord) =>
    written.set(index, { word, steps: tr.mapping.maps.length });
  let end: { at: number; steps: number } | null = null;

  for (const change of changes.toReversed()) {
    const paired = Math.min(change.oldTo - change.oldFrom, change.newTo - change.newFrom);
    const extra = next.slice(change.newFrom + paired, change.newTo);
    if (extra.length > 0) {
      const following = old[change.oldTo];
      const at = following ? following.from : region.end;
      const before = isInk(characterAt(tr.doc, at - 1)) ? " " : "";
      const after = following || isInk(characterAt(tr.doc, at)) ? " " : "";
      tr.insertText(`${before}${extra.join(" ")}${after}`, at);
      let from = at + before.length;
      extra.forEach((text, offset) => {
        write(change.newFrom + paired + offset, {
          heard: text,
          from,
          to: from + text.length,
          owned: false,
        });
        from += text.length + 1;
      });
      if (!following) end = { at: from - 1, steps: tr.mapping.maps.length };
    }
    for (let index = change.oldTo - 1; index >= change.oldFrom + paired; index -= 1) {
      const word = old[index]!;
      if (word.owned) continue;
      const from = characterAt(tr.doc, word.from - 1) === " " ? word.from - 1 : word.from;
      tr.delete(from, word.to);
    }
    for (let offset = paired - 1; offset >= 0; offset -= 1) {
      const word = old[change.oldFrom + offset]!;
      const text = next[change.newFrom + offset]!;
      if (!word.owned) replaceWord(tr, word, text);
      write(change.newFrom + offset, {
        ...word,
        heard: text,
        to: word.owned ? word.to : word.from + text.length,
      });
    }
  }

  const words: LiveWord[] = [];
  let oldIndex = 0;
  let changeIndex = 0;
  for (let index = 0; index < next.length; index += 1) {
    while (changes[changeIndex] && index >= changes[changeIndex]!.newTo) {
      oldIndex = changes[changeIndex]!.oldTo + (index - changes[changeIndex]!.newTo);
      changeIndex += 1;
    }
    const entry = written.get(index);
    if (entry) {
      words.push(moveWord(entry.word, tr.mapping.slice(entry.steps)));
    } else {
      words.push(moveWord(old[oldIndex]!, tr.mapping));
      oldIndex += 1;
    }
  }
  const nextEnd = end ? tr.mapping.slice(end.steps).map(end.at, 1) : tr.mapping.map(region.end, 1);
  if (caret !== null) {
    const position = follows ? nextEnd : tr.mapping.map(caret, -1);
    tr.setSelection(TextSelection.create(tr.doc, position));
  }
  return writeRegion(tr, state, id, {
    words,
    end: nextEnd,
    confirmedCount: confirmed.length,
  });
}

/** Changes only what differs at the word's end, so a caret or a mark inside it stays put. */
function replaceWord(tr: Transaction, word: LiveWord, text: string) {
  let shared = 0;
  while (
    shared < word.heard.length &&
    shared < text.length &&
    word.heard[shared] === text[shared]
  ) {
    shared += 1;
  }
  tr.insertText(text.slice(shared), word.from + shared, word.to);
}

/** Takes the recording's words out of the draft, the user's edits to them included. */
export function removeLiveWords(state: EditorState, id: string): Transaction | null {
  const region = readLiveWords(state, id);
  if (!region) return null;
  const { tr } = state;
  const start = region.words[0]?.from ?? region.end;
  if (region.end > start) {
    const from = characterAt(tr.doc, start - 1) === " " ? start - 1 : start;
    tr.delete(from, region.end);
  }
  return writeRegion(tr, state, id, null);
}

/** Words `[first, last)` as the draft shows them now, with the position of each character. */
function shownWords(state: EditorState, region: LiveWords, first = 0, last = region.words.length) {
  const start = region.words[first]?.from ?? region.end;
  const end = last < region.words.length ? region.words[last]!.from : region.end;
  let text = "";
  const positions: number[] = [];
  state.doc.nodesBetween(start, Math.max(start, end), (node, position) => {
    if (!node.isText) {
      if (text && node.isTextblock) {
        text += "\n";
        positions.push(position);
      }
      return;
    }
    const from = Math.max(0, start - position);
    const to = Math.min(node.text!.length, end - position);
    for (let index = from; index < to; index += 1) {
      text += node.text![index];
      positions.push(position + index);
    }
  });
  return { text, positions };
}

export function liveWordsText(
  state: EditorState,
  id: string,
  first?: number,
  last?: number,
): string {
  const region = readLiveWords(state, id);
  return region ? shownWords(state, region, first, last).text : "";
}

export function readLiveDoubts(state: EditorState): ReadonlyArray<LiveDoubt> {
  return liveWordsKey.getState(state)?.doubts ?? [];
}

/** The doubt the caret touches. */
export function doubtAtCaret(state: EditorState): LiveDoubt | null {
  const { from, to, empty } = state.selection;
  if (!empty) return null;
  return readLiveDoubts(state).find((doubt) => doubt.from <= from && to <= doubt.to) ?? null;
}

const writeDoubts = (tr: Transaction, doubts: ReadonlyArray<LiveDoubt>) =>
  tr
    .setMeta(
      DOUBTS,
      doubts.toSorted((left, right) => left.from - right.from),
    )
    .setMeta("addToHistory", false);

/** Marks the doubted words among `[first, last)`, except the ones the user already changed. */
export function markLiveDoubts(
  state: EditorState,
  id: string,
  first: number,
  last: number,
  found: ReadonlyArray<{ readonly word: string; readonly likely: string }>,
): Transaction | null {
  const region = readLiveWords(state, id);
  if (!region || found.length === 0) return null;
  const { text, positions } = shownWords(state, region, first, last);
  const known = readLiveDoubts(state);
  const added: LiveDoubt[] = [];
  for (const { word, likely } of found) {
    if (word === "" || likely === "" || word.toLowerCase() === likely.toLowerCase()) continue;
    let at = text.indexOf(word);
    while (at >= 0 && (isLetter(text[at - 1] ?? "") || isLetter(text[at + word.length] ?? ""))) {
      at = text.indexOf(word, at + 1);
    }
    if (at < 0) continue;
    const from = positions[at]!;
    const to = positions[at + word.length - 1]! + 1;
    const isTaken =
      region.words.some((heard) => heard.owned && heard.from < to && from < heard.to) ||
      [...known, ...added].some((doubt) => doubt.from < to && from < doubt.to);
    if (!isTaken) added.push({ word, likely, from, to });
  }
  return added.length > 0 ? writeDoubts(state.tr, [...known, ...added]) : null;
}

/** Writes what was probably said, as an edit of the user's that undo takes back. */
export function acceptLiveDoubt(state: EditorState, doubt: LiveDoubt): Transaction {
  return state.tr.insertText(doubt.likely, doubt.from, doubt.to);
}

export function dismissLiveDoubt(state: EditorState, doubt: LiveDoubt): Transaction {
  return writeDoubts(
    state.tr,
    readLiveDoubts(state).filter((other) => other.from !== doubt.from),
  );
}

/**
 * Applies a correction the user said aloud as if they had typed it: the words become theirs, and
 * undo brings back what was heard. `null` when the words are no longer there.
 */
export function applySpokenCorrection(
  state: EditorState,
  id: string,
  correction: { readonly wrong: string; readonly right: string; readonly spoken: string },
): Transaction | null {
  const region = readLiveWords(state, id);
  if (!region) return null;
  const { text, positions } = shownWords(state, region);
  const spokenAt = text.lastIndexOf(correction.spoken);
  const wrongAt = spokenAt < 0 ? -1 : text.slice(0, spokenAt).lastIndexOf(correction.wrong);
  if (wrongAt < 0) return null;
  const { tr } = state;
  const lead = /[\s,]*$/.exec(text.slice(0, spokenAt))![0].length;
  // "jueves. Perdón, quise decir X." leaves one full stop, not two.
  const endsSentence = /[.?!]\s*$/.test(text.slice(0, spokenAt));
  const punctuation = endsSentence
    ? /^[.,;]*/.exec(text.slice(spokenAt + correction.spoken.length))![0].length
    : 0;
  const lastSpoken = spokenAt + correction.spoken.length + punctuation - 1;
  tr.delete(positions[spokenAt - lead]!, positions[lastSpoken]! + 1);
  tr.insertText(
    correction.right,
    positions[wrongAt]!,
    positions[wrongAt + correction.wrong.length - 1]! + 1,
  );
  return tr.setMeta(SPOKEN_CORRECTION, true);
}

/** What a draft keeps of a recording's words while no editor shows it. */
export interface ParkedLiveWords {
  readonly region: LiveWords;
  readonly doc: ProseMirrorNode;
}

/**
 * Puts parked words back over the document the editor has now. The same document takes the same
 * positions; in another one each word is looked up again, and one not found counts as edited.
 */
export function resumeLiveWords(
  state: EditorState,
  id: string,
  { region, doc }: ParkedLiveWords,
): Transaction {
  const { tr } = state;
  if (state.doc.eq(doc)) return writeRegion(tr, state, id, region);
  const shown: { text: string; from: number }[] = [];
  state.doc.descendants((node, position) => {
    if (!node.isText) return;
    for (const match of node.text!.matchAll(/\S+/g)) {
      shown.push({ text: match[0], from: position + match.index });
    }
  });
  const found = new Map<number, number>();
  let oldIndex = 0;
  let newIndex = 0;
  const heard = region.words.map((word) => word.heard);
  const texts = shown.map((word) => word.text);
  for (const change of [
    ...wordChanges(heard, texts),
    { oldFrom: heard.length, newFrom: texts.length, oldTo: 0, newTo: 0 },
  ]) {
    while (oldIndex < change.oldFrom) found.set(oldIndex++, newIndex++);
    oldIndex = change.oldTo;
    newIndex = change.newTo;
  }
  const tail = doc.content.size - region.end;
  const end = Selection.near(state.doc.resolve(Math.max(0, state.doc.content.size - tail)), -1).to;
  let position = end;
  const words = region.words
    .map((word, index) => ({ word, index }))
    .toReversed()
    .map(({ word, index }): LiveWord => {
      const at = found.get(index);
      if (at === undefined) return { ...word, from: position, to: position, owned: true };
      position = shown[at]!.from;
      return { ...word, from: position, to: position + word.heard.length };
    })
    .toReversed();
  return writeRegion(tr, state, id, { ...region, words, end });
}
