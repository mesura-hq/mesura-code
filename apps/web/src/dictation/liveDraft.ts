import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { DICTATION_CONTEXT_KIND } from "@t3tools/contracts/composerContext";
import type { DictationJobId } from "@t3tools/contracts/dictation";
import type { Editor } from "@tiptap/core";
import { closeHistory } from "@tiptap/pm/history";
import { EditorState, type Transaction } from "@tiptap/pm/state";

import {
  composerTargetKey,
  DraftId,
  editComposerDraftPrompt,
  persistComposerDrafts,
  useComposerDraftStore,
} from "~/composerDraftStore";
import { composerSurface } from "~/keys/composer/composerSurface";
import { randomUUID } from "~/lib/utils";
import { type DictationReviewer, openDictationReviewer } from "./liveTranscription";
import { updateOwnDictationJob, useOwnDictationJobsStore } from "./dictationSessionStore";
import { type LiveTranscript, useLiveTranscriptStore } from "./liveTranscriptStore";
import {
  applySpokenCorrection,
  beginLiveWords,
  closeLiveWords,
  CORRECTION_CUE,
  endLiveWords,
  followLiveWords,
  hearTranscript,
  isCorrectionWhole,
  liveWordsPlugin,
  markLiveDoubts,
  placeAfterLiveWords,
  type ParkedLiveWords,
  readLiveWords,
  removeLiveWords,
  resumeLiveWords,
} from "./liveWords";
import { draftTargetOfKey, findMarker, storedDraftDoc, storedDraftText } from "./storedDraft";

/**
 * Keeps a recording's words in the draft it dictates into, as text the user can edit
 * while more arrives, from the recording's start until its job delivers the final text.
 */

interface LiveDraft {
  readonly id: string;
  readonly draftKey: string;
  readonly reviewer: DictationReviewer | null;
  transcript: LiveTranscript;
  /** Its words while no editor shows the draft. */
  parked: ParkedLiveWords | null;
  /** The job whose marker is in the draft: once the user deletes it, no more words come. */
  markedBy: string | null;
  /** `transcript` is the job's final text. */
  isFinal: boolean;
  /** How many of its words the model was already asked about. */
  reviewed: number;
  /** Where words start whose marks found no editor to show them. */
  unmarkedFrom: number | null;
  /** The question on its way, about the words from `first` on; the next one waits for it. */
  asking: { readonly first: number; readonly done: Promise<void> } | null;
  reviewTimer: ReturnType<typeof setTimeout> | null;
  isOver: boolean;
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

const readStoredPrompt = (draftKey: string) =>
  useComposerDraftStore.getState().getComposerDraft(draftTargetOfKey(draftKey))?.prompt ?? "";

/** The draft with the words in their place: as its editor has it, or as it is stored. */
function stateOf(draft: LiveDraft): EditorState | null {
  const editor = editorOf(draft);
  if (editor) return editor.state;
  if (!draft.parked) return null;
  const state = EditorState.create({
    doc: storedDraftDoc(readStoredPrompt(draft.draftKey)),
    plugins: [liveWordsPlugin()],
  });
  return state.apply(resumeLiveWords(state, draft.id, draft.parked));
}

/** Changes the draft wherever it is. False when its text stayed the same. */
function change(draft: LiveDraft, write: (state: EditorState) => Transaction | null): boolean {
  const state = stateOf(draft);
  const tr = state && write(state);
  if (!tr) return false;
  const editor = editorOf(draft);
  if (editor) {
    editor.view.dispatch(tr);
    return tr.docChanged;
  }
  const { doc } = tr;
  const region = readLiveWords(state.apply(tr), draft.id);
  if (editComposerDraftPrompt(draftTargetOfKey(draft.draftKey), () => storedDraftText(doc))) {
    persistComposerDrafts();
  }
  if (region) draft.parked = { region, doc };
  return tr.docChanged;
}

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

/** Waits until the user stops aiming at the draft, or nobody needs the wait any more. */
async function whileAiming(draft: LiveDraft): Promise<void> {
  for (let editor = editorOf(draft); editor && isAiming(editor); editor = editorOf(draft)) {
    if (draft.isOver) return;
    await new Promise((resolve) => setTimeout(resolve, HELD_RETRY_MS));
  }
}

/** Whether the draft still takes the recording's words: the user has not deleted its marker. */
function isWanted(draft: LiveDraft): boolean {
  if (draft.isOver) return false;
  const state = draft.markedBy === null ? null : stateOf(draft);
  return state === null || findMarker(state.doc, draft.markedBy!) !== null;
}

function hear(draft: LiveDraft) {
  const editor = editorOf(draft);
  // Off screen the words wait for the final text, or for the draft to be back.
  if ((!editor && !draft.isFinal) || !isWanted(draft)) return;
  if (editor && isAiming(editor)) {
    heldTimer ??= setTimeout(() => {
      heldTimer = null;
      for (const waiting of allDrafts()) hear(waiting);
    }, HELD_RETRY_MS);
    return;
  }
  if (change(draft, (state) => hearTranscript(state, draft.id, draft.transcript))) {
    scheduleReview(draft);
  }
}

/** Words are reviewed at a pause, which also ends a spoken correction, or in groups without one. */
const REVIEW_PAUSE_MS = 800;
const REVIEW_WORDS = 14;
/** The newest words may still be half heard. */
const UNSETTLED_WORDS = 2;
const CONTEXT_WORDS = 40;
/** How long the final text waits for a correction said right before Stop. */
const LAST_REVIEW_MS = 3_000;
const REVIEWER_AFTER_STOP_MS = 60_000;
let openReviewer: (() => DictationReviewer) | null = null;

/** The server that transcribes the next recording also reviews its words. */
export function prepareLiveDraft(
  environment: EnvironmentId | undefined,
  open: typeof openDictationReviewer = openDictationReviewer,
): void {
  openReviewer = environment ? () => open(environment) : null;
}

const heardWords = (draft: LiveDraft): string[] => {
  const state = stateOf(draft);
  return (state && readLiveWords(state, draft.id)?.words.map((word) => word.heard)) ?? [];
};

const stopReviewTimer = (draft: LiveDraft) => {
  if (draft.reviewTimer !== null) clearTimeout(draft.reviewTimer);
  draft.reviewTimer = null;
};

/** Off screen, the draft lacks what was heard since, until the final text. */
const isUpToDate = (draft: LiveDraft): boolean => editorOf(draft) !== null || draft.isFinal;

/** Whether the words without an answer yet may correct others. */
function maySayCorrection(draft: LiveDraft, heard: ReadonlyArray<string>): boolean {
  const first = Math.max(0, (draft.asking?.first ?? draft.reviewed) - UNSETTLED_WORDS);
  return CORRECTION_CUE.test(heard.slice(first).join(" "));
}

function scheduleReview(draft: LiveDraft) {
  stopReviewTimer(draft);
  if (draft.reviewer === null || draft.asking || draft.isOver || !isUpToDate(draft)) return;
  const heard = heardWords(draft);
  const waiting = heard.length - draft.reviewed;
  if (waiting <= 0) return;
  if (waiting >= REVIEW_WORDS + UNSETTLED_WORDS && !maySayCorrection(draft, heard)) {
    review(draft, heard.length - UNSETTLED_WORDS);
    return;
  }
  draft.reviewTimer = setTimeout(() => review(draft, heardWords(draft).length), REVIEW_PAUSE_MS);
}

/**
 * Asks about the words up to `last`, then marks and corrects what the answer names. Only what was
 * heard is sent: what the user wrote among the words is not dictation.
 */
function review(draft: LiveDraft, last: number) {
  stopReviewTimer(draft);
  const first = Math.min(draft.reviewed, last);
  if (draft.reviewer === null || first === last) return;
  const heard = heardWords(draft);
  const readContext = (words: ReadonlyArray<string>) =>
    words.slice(Math.max(0, first - CONTEXT_WORDS), first).join(" ");
  const before = readContext(heard);
  const text = heard.slice(first, last).join(" ");
  draft.reviewed = last;
  const done = draft.reviewer
    .review(before, text)
    .then(async (answer) => {
      if (!answer) return;
      await whileAiming(draft);
      const state = isWanted(draft) ? stateOf(draft) : null;
      if (!state) return;
      const { correction } = answer;
      if (correction) {
        const now = heardWords(draft);
        // Said on, maybe the rest of the phrase ("…, no el martes"), or heard otherwise since.
        const isLate =
          !isUpToDate(draft) ||
          readContext(now) !== before ||
          now.slice(first, last).join(" ") !== text ||
          (now.length > last && !isCorrectionWhole(state, draft.id, correction));
        if (isLate) {
          draft.reviewed = Math.min(draft.reviewed, first);
          return;
        }
        change(draft, (current) => applySpokenCorrection(current, draft.id, correction));
      }
      const names = answer.names.map((word) => ({ word, likely: null }));
      const found = [...answer.doubts, ...names];
      const editor = editorOf(draft);
      if (!editor) {
        if (found.length > 0) draft.unmarkedFrom = Math.min(draft.unmarkedFrom ?? first, first);
        return;
      }
      // A later transcript may have split or joined words before these ones.
      const from = Math.max(0, first - UNSETTLED_WORDS);
      const to = Math.min(heardWords(draft).length, last + UNSETTLED_WORDS);
      dispatch(editor, markLiveDoubts(editor.state, draft.id, from, to, found));
    })
    .finally(() => {
      draft.asking = null;
      scheduleReview(draft);
    });
  draft.asking = { first, done };
}

/** Reviews every word left. */
async function finishReview(draft: LiveDraft): Promise<void> {
  while (!draft.isOver) {
    if (draft.asking) await draft.asking.done;
    const count = heardWords(draft).length;
    if (draft.reviewer === null || draft.reviewed >= count) break;
    review(draft, count);
  }
  stopReviewTimer(draft);
}

function endReview(draft: LiveDraft) {
  draft.isOver = true;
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
    draft.reviewed = Math.min(draft.reviewed, draft.unmarkedFrom ?? draft.reviewed);
    draft.unmarkedFrom = null;
    hear(draft);
    scheduleReview(draft);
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
    if (!latest || latest === draft.transcript || draft.isFinal) continue;
    if (!isWanted(draft)) {
      forgetLiveDraft(jobId);
      continue;
    }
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
    recording = newLiveDraft(draftKey, transcript, openReviewer?.() ?? null);
    dispatch(
      attached.editor,
      beginLiveWords(attached.editor.state, recording.id, placeForWords(attached)),
    );
  } else if (recording.transcript === transcript) return;
  recording.transcript = transcript;
  hear(recording);
});

const newLiveDraft = (
  draftKey: string,
  transcript: LiveTranscript,
  reviewer: DictationReviewer | null,
): LiveDraft => ({
  id: randomUUID(),
  draftKey,
  reviewer,
  transcript,
  parked: null,
  markedBy: null,
  isFinal: false,
  reviewed: 0,
  unmarkedFrom: null,
  asking: null,
  reviewTimer: null,
  isOver: false,
});

function takeWordsOut(draft: LiveDraft) {
  endReview(draft);
  change(draft, (state) => removeLiveWords(state, draft.id));
}

/** Cancelled, restarted, or live text was turned off: the words go. */
function abandon() {
  const draft = recording;
  recording = null;
  if (draft) takeWordsOut(draft);
}

/** The stopped job only saves its text now: its words leave the draft. */
export function withdrawLiveDraft(jobId: string): void {
  const draft = stoppedDraft(jobId);
  stopped.delete(jobId);
  if (!draft) return;
  takeWordsOut(draft);
  updateOwnDictationJob(jobId, { wordsInDraft: undefined });
}

/**
 * A stopped recording still in its draft. After a reload its words are found again, from what the
 * page that followed them noted of them.
 */
function stoppedDraft(jobId: string): LiveDraft | null {
  const known = stopped.get(jobId);
  if (known) return known;
  const own = useOwnDictationJobsStore.getState().jobs[jobId];
  const noted = own?.wordsInDraft;
  if (!own || own.question || !noted) return null;
  const { target } = own;
  const draftKey = composerTargetKey(
    target.kind === "thread" ? target : DraftId.make(target.draftId),
  );
  const doc = storedDraftDoc(readStoredPrompt(draftKey));
  if (!findMarker(doc, jobId)) return null;
  const region = followLiveWords({ region: noted.region, doc: storedDraftDoc(noted.prompt) }, doc);
  // Another tab may hold an older draft: the last words, not in it yet, are not ones it deleted.
  const inDraft = region.words.findLastIndex(
    (word, index) => word.to > word.from || noted.region.words[index]!.owned,
  );
  const words = region.words.slice(0, inDraft + 1);
  if (words.length + region.omitted.length === 0) return null;
  const transcript: LiveTranscript = {
    confirmed: words.map((word) => word.heard).join(" "),
    provisional: "",
    phase: "finished",
    reason: null,
  };
  const draft = newLiveDraft(draftKey, transcript, null);
  draft.parked = { region: { ...region, words }, doc };
  const editor = editors.get(draftKey)?.editor;
  if (editor && !editor.isDestroyed) {
    dispatch(editor, resumeLiveWords(editor.state, draft.id, draft.parked));
    draft.parked = null;
  }
  draft.markedBy = jobId;
  stopped.set(jobId, draft);
  return draft;
}

/** The recording's words belong to `jobId` from here on. False when it has none in a draft. */
export function stopLiveDraft(jobId: DictationJobId, keepsWords: boolean): boolean {
  if (!recording) return false;
  if (!keepsWords) {
    abandon();
    return false;
  }
  stopped.set(jobId, recording);
  const { reviewer } = recording;
  // A failed job may wait for a retry for hours; its reviewer is a process on the server.
  if (reviewer) setTimeout(() => reviewer.close(), REVIEWER_AFTER_STOP_MS);
  recording = null;
  return true;
}

/** Kept with the job, so a reloaded page goes on from what this one knew of the words. */
function noteWordsInDraft(jobId: string, draft: LiveDraft) {
  const state = stateOf(draft);
  const region = state && readLiveWords(state, draft.id);
  if (!region) return;
  // The record names the text it describes, so that text is stored first.
  persistComposerDrafts();
  const prompt = readStoredPrompt(draft.draftKey);
  const noted = followLiveWords({ region, doc: state.doc }, storedDraftDoc(prompt));
  updateOwnDictationJob(jobId, { wordsInDraft: { prompt, region: noted } });
}

if (typeof window !== "undefined") {
  window.addEventListener("pagehide", () => {
    for (const [jobId, draft] of stopped) if (draft.markedBy) noteWordsInDraft(jobId, draft);
  });
}

/** Puts the job's marker right after its words, wherever the caret is. */
export function placeLiveDraftMarker(jobId: DictationJobId, marker: string): boolean {
  const draft = stopped.get(jobId);
  if (!draft) return false;
  change(draft, (state) => hearTranscript(state, draft.id, draft.transcript));
  const isMarked = change(draft, (state) => {
    const chip = state.schema.nodes["composer-context-reference"];
    const node = chip
      ? chip.create({
          kind: DICTATION_CONTEXT_KIND,
          contextId: jobId,
          // oxlint-disable-next-line t3code/no-untranslated-copy -- part of the stored marker, never shown
          label: "Transcribing",
          source: marker,
        })
      : state.schema.text(marker);
    return placeAfterLiveWords(state, draft.id, node);
  });
  if (!isMarked) return false;
  draft.markedBy = jobId;
  noteWordsInDraft(jobId, draft);
  return true;
}

/**
 * Before the final text lands: waits for a user who is aiming at the draft, and applies a
 * correction said right before Stop, so a draft that sends itself does not send the correction as
 * words. `null` when there is nothing to wait for.
 */
export function settleLiveDraft(jobId: string, text: string): Promise<void> | null {
  const draft = stoppedDraft(jobId);
  if (!draft || !stateOf(draft)) return null;
  draft.transcript = { ...draft.transcript, confirmed: text, provisional: "" };
  draft.isFinal = true;
  const editor = editorOf(draft);
  if (editor && isAiming(editor)) return settle(jobId, draft);
  hear(draft);
  return hasCorrectionToApply(draft) ? settle(jobId, draft) : null;
}

const hasCorrectionToApply = (draft: LiveDraft): boolean =>
  draft.reviewer !== null && maySayCorrection(draft, heardWords(draft));

async function settle(jobId: string, draft: LiveDraft): Promise<void> {
  await whileAiming(draft);
  if (!isWanted(draft)) return;
  hear(draft);
  noteWordsInDraft(jobId, draft);
  if (hasCorrectionToApply(draft)) {
    const tooLong = new Promise<void>((resolve) => setTimeout(resolve, LAST_REVIEW_MS));
    await Promise.race([finishReview(draft), tooLong]);
  }
  await whileAiming(draft);
}

/**
 * Brings the words to the job's final text, keeping every edit, and takes the marker out. False
 * when the draft has no words of it.
 */
export function deliverLiveDraft(jobId: string, text: string): boolean {
  const draft = stoppedDraft(jobId);
  if (!draft || !stateOf(draft)) return false;
  stopped.delete(jobId);
  draft.markedBy = null;
  change(draft, (state) => hearTranscript(state, draft.id, { confirmed: text, provisional: "" }));
  const takeMarkerOut = ({ doc, tr }: EditorState) => {
    const marker = findMarker(doc, jobId);
    if (!marker) return null;
    const isSpaced = doc.textBetween(marker.from - 1, marker.from, "\n", "\uFFFC") === " ";
    return tr
      .delete(isSpaced ? marker.from - 1 : marker.from, marker.to)
      .setMeta("addToHistory", false);
  };
  // A copied marker leaves too.
  while (change(draft, takeMarkerOut));
  change(draft, (state) => closeLiveWords(state, draft.id));
  const editor = editorOf(draft);
  if (!editor) {
    endReview(draft);
    return true;
  }
  dispatch(editor, closeHistory(editor.state.tr));
  void finishReview(draft).finally(() => {
    endReview(draft);
    if (editorOf(draft) === editor) dispatch(editor, endLiveWords(editor.state, draft.id));
  });
  return true;
}

/** The job failed: its reviewer, a process on the server, does not wait for a retry. */
export function closeStoppedReviewer(jobId: string): void {
  stopped.get(jobId)?.reviewer?.close();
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
