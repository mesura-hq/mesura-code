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
 * The dictated words as text of the draft, in a place of their own. Each word remembers what was
 * heard and where it is, so later transcripts change only words the user did not touch: the user's
 * edit always wins. New words land at the place's end whatever the user does elsewhere, and a space
 * on each side keeps what they write there outside it: "typed| dictated words |typed".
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
  readonly start: number;
  /** Where the next word goes. */
  readonly end: number;
  /** The spaces added around the place, which leave with it unless a word needs them. */
  readonly spaceBefore: boolean;
  readonly spaceAfter: boolean;
  readonly confirmedCount: number;
}

/** A word for the user to check, until they settle it or it changes. */
export interface LiveDoubt {
  readonly word: string;
  /** What was probably said; `null` for a name, which is marked even when it looks right. */
  readonly likely: string | null;
  readonly from: number;
  readonly to: number;
}

type LiveWordsById = Readonly<Record<string, LiveWords>>;

interface LiveWordsPluginState {
  readonly regions: LiveWordsById;
  /** The user moved or wrote since the recording began; else the caret goes to its end after it. */
  readonly touched: boolean;
  /** Words landed in this document: `u` must use the editor's history, which steps over them. */
  readonly landed: boolean;
  /** In document order. They outlive the recording. */
  readonly doubts: ReadonlyArray<LiveDoubt>;
  /** Words the user said are right: they are not marked again in this draft. */
  readonly settled: ReadonlySet<string>;
}

export const liveWordsKey = new PluginKey<LiveWordsPluginState>("mesura-live-words");

const DOUBTS = "mesura-dictation-doubts";
const SETTLED = "mesura-dictation-settled";
const BEGINS = "mesura-live-words-begin";
const SPOKEN_CORRECTION = "mesura-spoken-correction";

const NONE: LiveWordsPluginState = {
  regions: {},
  touched: false,
  landed: false,
  doubts: [],
  settled: new Set(),
};

export function liveWordsPlugin(): Plugin<LiveWordsPluginState> {
  return new Plugin<LiveWordsPluginState>({
    key: liveWordsKey,
    state: {
      init: () => NONE,
      apply: (tr, previous, before) => {
        const settledWord = tr.getMeta(SETTLED) as string | undefined;
        const settled =
          settledWord === undefined
            ? previous.settled
            : new Set([...previous.settled, settledWord]);
        const isRewrite = rewritesDocument(tr);
        const doubts =
          (tr.getMeta(DOUBTS) as ReadonlyArray<LiveDoubt> | undefined) ??
          (tr.docChanged && previous.doubts.length > 0
            ? isRewrite
              ? findDoubts(previous.doubts, tr.doc)
              : carryDoubts(previous.doubts, tr.mapping, tr.doc)
            : previous.doubts);
        const written = tr.getMeta(liveWordsKey) as LiveWordsById | undefined;
        if (written) {
          const touched = tr.getMeta(BEGINS) ? false : previous.touched;
          return { regions: written, touched, landed: true, doubts, settled };
        }
        const moved = tr.selectionSet && !tr.selection.eq(before.selection);
        const touched =
          previous.touched || (!tr.getMeta(SPOKEN_CORRECTION) && (tr.docChanged || moved));
        if (!tr.docChanged) {
          return touched === previous.touched &&
            doubts === previous.doubts &&
            settled === previous.settled
            ? previous
            : { ...previous, touched, doubts, settled };
        }
        return {
          touched,
          landed: previous.landed,
          doubts,
          settled,
          regions: Object.fromEntries(
            Object.entries(previous.regions).map(([id, region]) => [
              id,
              isRewrite
                ? findRegion(region, tr.before, tr.doc)
                : carryThroughEdit(region, tr.mapping, tr.doc),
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
  // Before the first word there are no spaces yet: what is typed there goes ahead of the place.
  start: mapping.map(region.start, region.words.length === 0 ? 1 : -1),
  end: mapping.map(region.end, 1),
});

/** The composer writes some edits (a chosen skill, a restored draft) as a whole new document. */
const rewritesDocument = (tr: Transaction) =>
  tr.docChanged &&
  tr.steps.some((step, index) => {
    const size = tr.docs[index]!.content.size;
    let isWhole = false;
    step.getMap().forEach((from, to) => {
      isWhole ||= from === 0 && to === size;
    });
    return isWhole;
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

/** Gives a recording its place: at `at`, or at the draft's end. The caret stays before it. */
export function beginLiveWords(state: EditorState, id: string, at: number | null): Transaction {
  const { tr } = state;
  if (at === null) tr.setSelection(Selection.atEnd(tr.doc));
  const place = at ?? tr.selection.to;
  return writeRegion(tr, state, id, {
    words: [],
    start: place,
    end: place,
    spaceBefore: false,
    spaceAfter: false,
    confirmedCount: 0,
  }).setMeta(BEGINS, true);
}

/**
 * The recording is over: takes out the spaces nothing needs. A caret the user never moved goes to
 * the words' end, to go on writing from there.
 */
export function closeLiveWords(state: EditorState, id: string): Transaction | null {
  const region = readLiveWords(state, id);
  if (!region) return null;
  const { tr, selection } = state;
  const isUntouched = !(liveWordsKey.getState(state)?.touched ?? true) && selection.empty;
  const after = characterAt(tr.doc, region.end + 1);
  const isWritingAfter = !isUntouched && selection.empty && selection.from === region.end + 1;
  if (
    region.spaceAfter &&
    characterAt(tr.doc, region.end) === " " &&
    (!isInk(after) || /[.,;:!?)]/.test(after)) &&
    !isWritingAfter
  ) {
    tr.delete(region.end, region.end + 1);
  }
  if (
    region.spaceBefore &&
    characterAt(tr.doc, region.start - 1) === " " &&
    !isInk(characterAt(tr.doc, region.start - 2))
  ) {
    tr.delete(region.start - 1, region.start);
  }
  const closed = {
    ...moveRegion(region, tr.mapping),
    start: tr.mapping.map(region.start, -1),
    end: tr.mapping.map(region.end, -1),
    spaceBefore: false,
    spaceAfter: false,
  };
  if (isUntouched) tr.setSelection(TextSelection.create(tr.doc, closed.end));
  return writeRegion(tr, state, id, closed);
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
  if (selection.empty) {
    tr.setSelection(TextSelection.create(tr.doc, tr.mapping.map(selection.from, -1)));
  }
  return writeRegion(tr, state, id, region);
}

export function endLiveWords(state: EditorState, id: string): Transaction {
  return writeRegion(state.tr, state, id, null);
}

/** Whether the user moved or wrote since the last recording began. */
export function hasTouchedDraft(state: EditorState): boolean {
  return liveWordsKey.getState(state)?.touched ?? false;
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
  const caret = state.selection.empty ? state.selection.from : null;
  /** Each written word with the number of steps already in `tr`, to map it through the later ones. */
  const written = new Map<number, { word: LiveWord; steps: number }>();
  const write = (index: number, word: LiveWord) =>
    written.set(index, { word, steps: tr.mapping.maps.length });
  let end: { at: number; steps: number } | null = null;
  let { start, spaceBefore, spaceAfter } = region;

  for (const change of changes.toReversed()) {
    const paired = Math.min(change.oldTo - change.oldFrom, change.newTo - change.newFrom);
    const extra = next.slice(change.newFrom + paired, change.newTo);
    if (extra.length > 0) {
      const following = old[change.oldTo];
      const at = following ? following.from : region.end;
      const isFirst = old.length === 0;
      const before = isInk(characterAt(tr.doc, at - 1)) || (isFirst && caret === at) ? " " : "";
      const after = following || (isFirst && characterAt(tr.doc, at) !== " ") ? " " : "";
      if (isFirst) {
        spaceBefore ||= before !== "";
        spaceAfter ||= after !== "";
      }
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
      if (isFirst) start = at + before.length;
    }
    for (let index = change.oldTo - 1; index >= change.oldFrom + paired; index -= 1) {
      const word = old[index]!;
      if (word.owned) continue;
      // The first word leaves with the space after it: the one before is the place's edge.
      if (word.from > region.start) {
        const from = characterAt(tr.doc, word.from - 1) === " " ? word.from - 1 : word.from;
        tr.delete(from, word.to);
      } else {
        const isAlone = word.to >= region.end;
        const to = !isAlone && characterAt(tr.doc, word.to) === " " ? word.to + 1 : word.to;
        tr.delete(word.from, to);
      }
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
    // At the place's edge the caret stays before the words, wherever they go.
    tr.setSelection(TextSelection.create(tr.doc, tr.mapping.map(caret, -1)));
  }
  return writeRegion(tr, state, id, {
    words,
    start,
    end: nextEnd,
    spaceBefore,
    spaceAfter,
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
  const isSpace = (position: number) => characterAt(tr.doc, position) === " ";
  const from = region.spaceBefore && isSpace(region.start - 1) ? region.start - 1 : region.start;
  const to = region.spaceAfter && isSpace(region.end) ? region.end + 1 : region.end;
  if (to > from) tr.delete(from, to);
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

/** Marks the words to check among `[first, last)`, except the ones the user already settled. */
export function markLiveDoubts(
  state: EditorState,
  id: string,
  first: number,
  last: number,
  found: ReadonlyArray<Pick<LiveDoubt, "word" | "likely">>,
): Transaction | null {
  const region = readLiveWords(state, id);
  if (!region || found.length === 0) return null;
  const { text, positions } = shownWords(state, region, first, last);
  const known = readLiveDoubts(state);
  const settled = liveWordsKey.getState(state)?.settled;
  const added: LiveDoubt[] = [];
  for (const { word, likely } of found) {
    if (word === "" || likely === "" || word.toLowerCase() === likely?.toLowerCase()) continue;
    if (settled?.has(word)) continue;
    for (const at of wholeWordsIn(text, word)) {
      const from = positions[at]!;
      const to = positions[at + word.length - 1]! + 1;
      const isTaken =
        region.words.some((heard) => heard.owned && heard.from < to && from < heard.to) ||
        [...known, ...added].some((doubt) => doubt.from < to && from < doubt.to);
      if (!isTaken) added.push({ word, likely, from, to });
    }
  }
  return added.length > 0 ? writeDoubts(state.tr, [...known, ...added]) : null;
}

/** Where `word` stands on its own in `text`. */
function wholeWordsIn(text: string, word: string): number[] {
  const found: number[] = [];
  for (let at = text.indexOf(word); at >= 0; at = text.indexOf(word, at + word.length)) {
    if (!isLetter(text[at - 1] ?? "") && !isLetter(text[at + word.length] ?? "")) found.push(at);
  }
  return found;
}

/**
 * Settles a doubt with what was probably said, as an edit of the user's that undo takes back. A
 * name has no suggestion: accepting it says it is right.
 */
export function acceptLiveDoubt(state: EditorState, doubt: LiveDoubt): Transaction {
  return doubt.likely === null
    ? dismissLiveDoubt(state, doubt)
    : state.tr.insertText(doubt.likely, doubt.from, doubt.to);
}

/** Marks a word the user points at, so it can be followed while they decide about it. */
export function markWordToCheck(
  state: EditorState,
  { from, to }: { readonly from: number; readonly to: number },
): Transaction {
  const word = state.doc.textBetween(from, to, "\n", "\uFFFC");
  return writeDoubts(state.tr, [...readLiveDoubts(state), { word, likely: null, from, to }]);
}

/** The word is right, here and wherever else this draft says it. */
export function dismissLiveDoubt(state: EditorState, doubt: LiveDoubt): Transaction {
  return writeDoubts(
    state.tr,
    readLiveDoubts(state).filter((other) => other.word !== doubt.word),
  ).setMeta(SETTLED, doubt.word);
}

/** The last place `text` says `phrase`, whatever its capitals and punctuation. */
function lastSaid(text: string, phrase: string): { from: number; to: number } | null {
  const words = phrase.match(/[\p{L}\p{M}\p{N}]+/gu);
  if (!words) return null;
  const said = [
    ...text.matchAll(
      new RegExp(`(?<![\\p{L}\\p{N}])${words.join("[^\\p{L}\\p{N}]+")}(?![\\p{L}\\p{N}])`, "giu"),
    ),
  ].at(-1);
  return said ? { from: said.index, to: said.index + said[0].length } : null;
}

/** An apology heard in an earlier group of words than the correction it opens. */
const APOLOGY = /(?<!\p{L})(?:perd[oó]n|correcci[oó]n|mejor dicho|sorry)[\s,.;:]*$/iu;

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
  const spoken = lastSaid(text, correction.spoken);
  if (!spoken) return null;
  const from = APOLOGY.exec(text.slice(0, spoken.from))?.index ?? spoken.from;
  const message = text.slice(0, from);
  const wrong = lastSaid(message, correction.wrong);
  if (!wrong) return null;
  const { tr } = state;
  const lead = /[\s,]*$/.exec(message)![0].length;
  // "jueves. Perdón, quise decir X." leaves one full stop, not two.
  const endsSentence = /[.?!]\s*$/.test(message);
  const punctuation = endsSentence ? /^[.,;]*/.exec(text.slice(spoken.to))![0].length : 0;
  tr.delete(positions[from - lead]!, positions[spoken.to + punctuation - 1]! + 1);
  tr.insertText(correction.right, positions[wrong.from]!, positions[wrong.to - 1]! + 1);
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
  const found = state.doc.eq(doc) ? region : findRegion(region, doc, state.doc);
  return writeRegion(state.tr, state, id, found);
}

const wordsOf = (doc: ProseMirrorNode) => {
  const words: { text: string; from: number }[] = [];
  doc.descendants((node, position) => {
    if (!node.isText) return;
    for (const match of node.text!.matchAll(/\S+/g)) {
      words.push({ text: match[0], from: position + match.index });
    }
  });
  return words;
};

/** The place's words in a document that was written anew, by their text and order. */
function findRegion(region: LiveWords, before: ProseMirrorNode, doc: ProseMirrorNode): LiveWords {
  const shown = wordsOf(doc);
  const earlier = wordsOf(before);
  // Aligns the whole drafts: a word typed outside the place may read the same as one inside.
  const found = new Map<number, number>();
  let oldIndex = 0;
  let newIndex = 0;
  const changes = wordChanges(
    earlier.map((word) => word.text),
    shown.map((word) => word.text),
  );
  const last = { oldFrom: earlier.length, oldTo: earlier.length, newFrom: 0, newTo: 0 };
  for (const change of [...changes, last]) {
    while (oldIndex < change.oldFrom) found.set(earlier[oldIndex++]!.from, shown[newIndex++]!.from);
    oldIndex = change.oldTo;
    newIndex = change.newTo;
  }
  const resolved = doc.resolve(Math.max(0, doc.content.size - (before.content.size - region.end)));
  const fallback = Selection.near(resolved, -1).to;
  const lastWord = region.words.at(-1);
  const lastFrom = lastWord && found.get(lastWord.from);
  const end = lastFrom === undefined ? fallback : lastFrom + (region.end - lastWord!.from);
  let position = end;
  const words = region.words.toReversed().map((word): LiveWord => {
    const from = found.get(word.from);
    if (from === undefined) return { ...word, from: position, to: position, owned: true };
    position = from;
    return { ...word, from, to: from + (word.to - word.from) };
  });
  return { ...region, words: words.toReversed(), start: position, end };
}

/** The doubts in a document that was written anew: each word's first place not taken yet. */
function findDoubts(doubts: ReadonlyArray<LiveDoubt>, doc: ProseMirrorNode): LiveDoubt[] {
  const found: LiveDoubt[] = [];
  doc.descendants((node, position) => {
    if (!node.isText) return;
    for (const doubt of doubts) {
      for (const at of wholeWordsIn(node.text!, doubt.word)) {
        const from = position + at;
        if (found.some((other) => other.from === from)) continue;
        found.push({ ...doubt, from, to: from + doubt.word.length });
      }
    }
  });
  return found.toSorted((left, right) => left.from - right.from);
}
