import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { DICTATION_CONTEXT_KIND } from "@t3tools/contracts/composerContext";
import type { DictationJobId } from "@t3tools/contracts/dictation";
import type { Editor } from "@tiptap/core";
import type { Transaction } from "@tiptap/pm/state";
import { closeHistory } from "@tiptap/pm/history";

import { composerSurface } from "~/keys/composer/composerSurface";
import { randomUUID } from "~/lib/utils";
import { type DictationReviewer, openDictationReviewer } from "./liveTranscription";
import { updateOwnDictationJob, useOwnDictationJobsStore } from "./dictationSessionStore";
import { type LiveTranscript, useLiveTranscriptStore } from "./liveTranscriptStore";
import {
  applySpokenCorrection,
  beginLiveWords,
  closeLiveWords,
  liveWordsText,
  markLiveDoubts,
  endLiveWords,
  hearTranscript,
  placeAfterLiveWords,
  type ParkedLiveWords,
  readLiveWords,
  removeLiveWords,
  resumeLiveWords,
} from "./liveWords";
import { splitWords, wordChanges } from "./wordChanges";

/**
 * Keeps a recording's words in the draft it dictates into, as text the user can edit
 * while more arrives, from the recording's start until its job delivers the final text.
 */

interface LiveDraft {
  readonly id: string;
  readonly draftKey: string;
  readonly reviewer: DictationReviewer | null;
  transcript: LiveTranscript;
  parked: ParkedLiveWords | null;
  /** How many of its words the model was already asked about. */
  reviewed: number;
  /** Where the words asked about a second time start: a correction gets one more question. */
  askedAgainFrom: number | null;
  /** The question on its way; the next one waits for it. */
  asking: Promise<void> | null;
  reviewTimer: ReturnType<typeof setTimeout> | null;
}

interface AttachedEditor {
  readonly editor: Editor;
  readonly hasCaret: () => boolean;
}

const editors = new Map<string, AttachedEditor>();
let recording: LiveDraft | null = null;
/** Stopped recordings whose job has not delivered yet. */
const stopped = new Map<string, LiveDraft>();
let heldTimer: ReturnType<typeof setTimeout> | null = null;
const HELD_RETRY_MS = 120;

const allDrafts = () => (recording ? [recording, ...stopped.values()] : [...stopped.values()]);

function editorOf(draft: LiveDraft): Editor | null {
  const editor = editors.get(draft.draftKey)?.editor;
  return editor && !editor.isDestroyed && !draft.parked ? editor : null;
}

const dispatch = (editor: Editor, tr: Transaction | null) => {
  if (tr) editor.view.dispatch(tr);
};

/**
 * Whether the user is aiming at the text: labels, a selection or a half-typed command would end
 * up on other words. The words wait, and land together afterwards.
 */
function isAiming(editor: Editor): boolean {
  if (editor.view.composing) return true;
  if (!editor.view.hasFocus()) return false;
  if (!editor.state.selection.empty) return true;
  return composerSurface.mode() === "visual" || composerSurface.isPending();
}

function hear(draft: LiveDraft) {
  const editor = editorOf(draft);
  if (!editor) return;
  if (isAiming(editor)) {
    heldTimer ??= setTimeout(() => {
      heldTimer = null;
      for (const waiting of allDrafts()) hear(waiting);
    }, HELD_RETRY_MS);
    return;
  }
  const tr = hearTranscript(editor.state, draft.id, draft.transcript);
  dispatch(editor, tr);
  if (tr?.docChanged) scheduleReview(draft);
}

/** Phrases that may open a spoken correction: without one the model's correction is not taken. */
const CORRECTION_CUE =
  /(?<!\p{L})(?:perd[oó]n|quise decir|quiero decir|mejor dicho|correcci[oó]n|corrijo|correg[ií]|me equivoqu[eé]|i meant?|correction|no,? \S+ no)(?!\p{L})/iu;
/** Words are reviewed at a pause, which also ends a spoken correction, or in groups without one. */
const REVIEW_PAUSE_MS = 800;
const REVIEW_WORDS = 14;
/** The newest words may still be half heard. */
const UNSETTLED_WORDS = 2;
const CONTEXT_WORDS = 40;
/** How long the final text waits for a correction said right before Stop. */
const LAST_REVIEW_MS = 3_000;
let openReviewer: (() => DictationReviewer) | null = null;

/** The server that transcribes the next recording also reviews its words. */
export function prepareLiveDraft(
  environment: EnvironmentId | undefined,
  open: typeof openDictationReviewer = openDictationReviewer,
): void {
  openReviewer = environment ? () => open(environment) : null;
}

const wordCount = (draft: LiveDraft, editor: Editor) =>
  readLiveWords(editor.state, draft.id)?.words.length ?? 0;

const stopReviewTimer = (draft: LiveDraft) => {
  if (draft.reviewTimer !== null) clearTimeout(draft.reviewTimer);
  draft.reviewTimer = null;
};

/** Whether the words not reviewed yet may correct others. */
function maySayCorrection(draft: LiveDraft, editor: Editor): boolean {
  const first = Math.max(0, draft.reviewed - UNSETTLED_WORDS);
  return CORRECTION_CUE.test(liveWordsText(editor.state, draft.id, first));
}

function scheduleReview(draft: LiveDraft) {
  stopReviewTimer(draft);
  const editor = editorOf(draft);
  if (!editor || draft.reviewer === null || draft.asking) return;
  const count = wordCount(draft, editor);
  const waiting = count - draft.reviewed;
  if (waiting <= 0) return;
  if (waiting >= REVIEW_WORDS + UNSETTLED_WORDS && !maySayCorrection(draft, editor)) {
    review(draft, count - UNSETTLED_WORDS);
    return;
  }
  draft.reviewTimer = setTimeout(() => review(draft, wordCount(draft, editor)), REVIEW_PAUSE_MS);
}

/** Asks about the words up to `last`, then marks and corrects what the answer names. */
function review(draft: LiveDraft, last: number) {
  stopReviewTimer(draft);
  const editor = editorOf(draft);
  const first = Math.min(draft.reviewed, last);
  if (!editor || draft.reviewer === null || first === last) return;
  const { state } = editor;
  const before = liveWordsText(state, draft.id, Math.max(0, first - CONTEXT_WORDS), first);
  const text = liveWordsText(state, draft.id, first, last);
  draft.reviewed = last;
  draft.asking = draft.reviewer
    .review(before, text)
    .then(async (answer) => {
      if (!answer) return;
      while (isAiming(editor)) await new Promise((resolve) => setTimeout(resolve, HELD_RETRY_MS));
      if (editorOf(draft) !== editor) return;
      if (answer.correction && draft.askedAgainFrom !== first && wordCount(draft, editor) > last) {
        // More was said meanwhile, maybe the rest of the phrase ("…, no el martes"): ask about all.
        draft.askedAgainFrom = first;
        draft.reviewed = first;
        return;
      }
      if (answer.correction && CORRECTION_CUE.test(`${before} ${text}`)) {
        dispatch(editor, applySpokenCorrection(editor.state, draft.id, answer.correction));
      }
      // A later transcript may have split or joined words before these ones.
      const from = Math.max(0, first - UNSETTLED_WORDS);
      const to = Math.min(wordCount(draft, editor), last + UNSETTLED_WORDS);
      const names = answer.names.map((word) => ({ word, likely: null }));
      const found = [...answer.doubts, ...names];
      dispatch(editor, markLiveDoubts(editor.state, draft.id, from, to, found));
    })
    .finally(() => {
      draft.asking = null;
      scheduleReview(draft);
    });
}

/** Reviews every word left. */
async function finishReview(draft: LiveDraft): Promise<void> {
  if (draft.asking) await draft.asking;
  const editor = editorOf(draft);
  if (editor) review(draft, wordCount(draft, editor));
  if (draft.asking) await draft.asking;
  stopReviewTimer(draft);
}

function endReview(draft: LiveDraft) {
  stopReviewTimer(draft);
  draft.reviewer?.close();
}

/** The editor on screen for `draftKey`. Detaching keeps what its document says of the words. */
export function attachLiveDraftEditor(
  draftKey: string,
  editor: Editor,
  hasCaret: () => boolean,
): () => void {
  editors.set(draftKey, { editor, hasCaret });
  for (const draft of allDrafts()) {
    if (draft.draftKey !== draftKey || !draft.parked) continue;
    dispatch(editor, resumeLiveWords(editor.state, draft.id, draft.parked));
    draft.parked = null;
    hear(draft);
  }
  return () => {
    if (editors.get(draftKey)?.editor !== editor) return;
    for (const draft of allDrafts()) {
      if (draft.draftKey !== draftKey || draft.parked) continue;
      const region = readLiveWords(editor.state, draft.id);
      if (region) draft.parked = { region, doc: editor.state.doc };
    }
    editors.delete(draftKey);
  };
}

/** Where a recording's words go: at the caret, or `null` for the draft's end. */
function placeForWords({ editor, hasCaret }: AttachedEditor): number | null {
  if (!hasCaret()) return null;
  const { selection } = editor.state;
  const isOnCharacter =
    composerSurface.mode() === "normal" &&
    editor.view.hasFocus() &&
    selection.$to.parentOffset < selection.$to.parent.content.size;
  // Vim's cursor sits on a character: the words go after it, as `a` would write.
  return isOnCharacter ? selection.to + 1 : selection.to;
}

useLiveTranscriptStore.subscribe((state, previous) => {
  const { transcript, draftKey } = state;
  for (const [jobId, draft] of stopped) {
    const latest = state.stopped[jobId];
    if (!latest || latest === draft.transcript) continue;
    draft.transcript = latest;
    hear(draft);
    noteWordsInDraft(jobId, draft);
  }
  if (transcript === null) {
    if (previous.transcript !== null && recording) abandon();
    return;
  }
  if (!recording) {
    const attached = draftKey ? editors.get(draftKey) : undefined;
    if (!draftKey || !attached) return;
    recording = {
      id: randomUUID(),
      draftKey,
      reviewer: openReviewer?.() ?? null,
      transcript,
      parked: null,
      reviewed: 0,
      askedAgainFrom: null,
      asking: null,
      reviewTimer: null,
    };
    dispatch(
      attached.editor,
      beginLiveWords(attached.editor.state, recording.id, placeForWords(attached)),
    );
  } else if (recording.transcript === transcript) return;
  recording.transcript = transcript;
  hear(recording);
});

/** Cancelled, restarted, or live text was turned off: the words go. */
function abandon() {
  const draft = recording;
  recording = null;
  if (draft) endReview(draft);
  const editor = draft && editorOf(draft);
  if (editor) dispatch(editor, removeLiveWords(editor.state, draft.id));
}

/** The recording's words belong to `jobId` from here on. False when it has none in a draft. */
export function stopLiveDraft(jobId: DictationJobId, keepsWords: boolean): boolean {
  if (!recording) return false;
  if (!keepsWords) {
    abandon();
    return false;
  }
  stopped.set(jobId, recording);
  noteWordsInDraft(jobId, recording);
  recording = null;
  return true;
}

/** Kept with the job, so a reloaded page or another tab adds only the words that are missing. */
function noteWordsInDraft(jobId: string, draft: LiveDraft) {
  const editor = editorOf(draft);
  const region = editor ? readLiveWords(editor.state, draft.id) : draft.parked?.region;
  const wordsInDraft = region?.words.map((word) => word.heard).join(" ");
  if (wordsInDraft) updateOwnDictationJob(jobId, { wordsInDraft });
}

/** Puts the job's marker right after its words, wherever the caret is. */
export function placeLiveDraftMarker(jobId: DictationJobId, marker: string): boolean {
  const draft = stopped.get(jobId);
  const editor = draft && editorOf(draft);
  if (!editor) return false;
  dispatch(editor, hearTranscript(editor.state, draft.id, draft.transcript));
  const node = editor.schema.nodeFromJSON({
    type: "composer-context-reference",
    attrs: {
      kind: DICTATION_CONTEXT_KIND,
      contextId: jobId,
      // oxlint-disable-next-line t3code/no-untranslated-copy -- part of the stored marker, never shown
      label: "Transcribing",
      source: marker,
    },
  });
  const tr = placeAfterLiveWords(editor.state, draft.id, node);
  dispatch(editor, tr);
  return tr !== null;
}

/** How a finished job reaches a draft no editor shows: only the words it does not have yet. */
export function missingLiveWords(jobId: string, text: string): string | null {
  const draft = stopped.get(jobId);
  const heard = draft
    ? draft.parked?.region.words.map((word) => word.heard)
    : splitWords(useOwnDictationJobsStore.getState().jobs[jobId]?.wordsInDraft ?? "");
  if (!heard?.length) return null;
  const last = wordChanges(heard, splitWords(text)).at(-1);
  if (!last || last.oldTo < heard.length) return "";
  return splitWords(text)
    .slice(last.newFrom + (last.oldTo - last.oldFrom))
    .join(" ");
}

/**
 * Before the final text lands: a correction said right before Stop is applied first, so a draft
 * that sends itself does not send the correction as words. `null` when there is nothing to wait for.
 */
export function settleLiveDraft(jobId: string, text: string): Promise<void> | null {
  const draft = stopped.get(jobId);
  const editor = draft && editorOf(draft);
  if (!editor || draft.reviewer === null) return null;
  dispatch(editor, hearTranscript(editor.state, draft.id, { confirmed: text, provisional: "" }));
  if (!maySayCorrection(draft, editor)) return null;
  const tooLong = new Promise<void>((resolve) => setTimeout(resolve, LAST_REVIEW_MS));
  return Promise.race([finishReview(draft), tooLong]);
}

/**
 * Brings the words to the job's final text, keeping every edit, and takes the marker out. False
 * when the words are not in an editor.
 */
export function deliverLiveDraft(jobId: string, text: string): boolean {
  const draft = stopped.get(jobId);
  if (!draft) return false;
  const editor = editorOf(draft);
  if (!editor) return false;
  stopped.delete(jobId);
  dispatch(editor, hearTranscript(editor.state, draft.id, { confirmed: text, provisional: "" }));
  const { tr, doc } = editor.state;
  doc.descendants((node, position) => {
    if (node.attrs.contextId !== jobId) return;
    const from = tr.mapping.map(position);
    const spaced = doc.textBetween(Math.max(0, position - 1), position, "\n", "\uFFFC") === " ";
    tr.delete(spaced ? from - 1 : from, from + node.nodeSize);
  });
  dispatch(editor, tr.setMeta("addToHistory", false));
  dispatch(editor, closeLiveWords(editor.state, draft.id));
  dispatch(editor, closeHistory(editor.state.tr));
  void finishReview(draft).finally(() => {
    endReview(draft);
    if (editorOf(draft) === editor) dispatch(editor, endLiveWords(editor.state, draft.id));
  });
  return true;
}

/** The job is over without its text: the words stay as they are, as plain draft text. */
export function forgetLiveDraft(jobId: string): void {
  const draft = stopped.get(jobId);
  stopped.delete(jobId);
  if (draft) endReview(draft);
  const editor = draft && editorOf(draft);
  if (editor) dispatch(editor, endLiveWords(editor.state, draft.id));
}

/** Whether the job's words are in the draft already, so its marker shows none. */
export const isLiveDraftJob = (jobId: string): boolean => stopped.has(jobId);

/** Whether `draftKey` shows the words of the recording in progress. */
export const isRecordingInto = (draftKey: string): boolean => recording?.draftKey === draftKey;

export const isRecordingLiveWords = (id: string): boolean => recording?.id === id;
