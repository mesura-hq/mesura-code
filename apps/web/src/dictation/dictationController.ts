import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  DEFAULT_DICTATION_MODE,
  nextDictationMode,
  runDictationStop,
  type DictationJobsCursor,
} from "@t3tools/client-runtime/dictation";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  DictationJobId,
  type DictationJob,
  type DictationMode,
  type DictationTarget,
  type DictationThreadTarget,
} from "@t3tools/contracts/dictation";
import type { DictationKeybindingCommand, KeybindingCommand } from "@t3tools/contracts/keybindings";
import {
  fillDictationSlot,
  findDictationSlots,
  formatDictationSlot,
  removeDictationSlot,
} from "@t3tools/shared/dictationSlots";

import { toastManager } from "~/components/ui/toast";
import { openTranscriptionsList } from "~/components/dictation/TranscriptionsList";
import {
  appendDictationSlotToDraft,
  COMPOSER_DRAFT_STORAGE_KEY,
  type ComposerThreadTarget,
  composerTargetKey,
  DraftId,
  fillDictationSlotInDraft,
  persistComposerDrafts,
  readStoredDraftPrompt,
  removeDictationSlotFromDraft,
  useComposerDraftStore,
} from "~/composerDraftStore";
import { writeTextToClipboard } from "~/hooks/useCopyToClipboard";
import { TRANSCRIPTION_CLIPBOARD_TARGET } from "./dictationPresentation";
import {
  editPendingUserInputAnswerText,
  markPendingUserInputAnswerVoiced,
  readPendingUserInputAnswerText,
} from "~/pendingUserInputDraftStore";
import { randomUUID } from "~/lib/utils";
import { dictationJobStamp, listProvesJobGone, type DictationJobStamp } from "./dictationJobStamps";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { dictationEnvironment } from "~/state/dictation";
import {
  DICTATION_MAX_RECORDING_MS,
  openDictationRecording,
  type DictationAudio,
  type DictationRecording,
} from "./recorder";
import { appendDictationSlot } from "./dictationSlotEdits";
import { startDictationTranscription, uploadDictationAudio } from "./dictationTransport";
import {
  type LiveRecordingReference,
  type LiveCapture,
  type LiveTranscription,
  openLiveCapture,
  startLiveTranscription,
} from "./liveTranscription";
import {
  closeStoppedReviewer,
  deliverLiveDraft,
  forgetLiveDraft,
  isRecordingInto,
  placeLiveDraftMarker,
  prepareLiveDraft,
  settleLiveDraft,
  stopLiveDraft,
  withdrawLiveDraft,
} from "./liveDraft";
import {
  forgetStoppedTranscript,
  useLiveDictationPreference,
  useLiveTranscriptStore,
} from "./liveTranscriptStore";
import {
  guardRecordingScreen,
  type RecordingScreenGuard,
  warnRecordingMayBeSilent,
} from "./recordingScreen";
import {
  armQuestionSendWhenReady,
  armSendWhenReady,
  disarmQuestionSendWhenReady,
  disarmSendWhenReady,
  markDictationFilled,
  noteDictationMarkerTakenOut,
  readDictationDraftModel,
  sendWhenReadyKey,
  useSendWhenReadyStore,
} from "./sendWhenReady";
import {
  type DictationQuestionAnswer,
  forgetOwnDictationJob,
  type OwnDictationJob,
  recordedDictationMs,
  onDictationEnvironmentForgotten,
  recordOwnDictationJob,
  updateOwnDictationJob,
  useDictationSessionStore,
  useOwnDictationJobsStore,
} from "./dictationSessionStore";
import { claimMicrophone, microphoneBlocker } from "../voice/microphoneClaim";
import { dictationTargetLabel } from "./dictationTargetLabel";
import {
  recordDictationDelivery,
  recordDictationFailure,
  setDictationJobUnlisted,
  setTranscribingDictationJobs,
  useDictationWidgetActivityStore,
} from "./dictationWidgetState";

/**
 * Mesura's own dictation, end to end in the window: record, drop a marker where the caret was
 * when the recording stopped, upload, start the server job, and fill the marker when the job
 * completes. Plain functions over module state, so the strip, the keybindings and the desktop
 * command line all drive the same session.
 */

const LEVEL_POLL_INTERVAL_MS = 100;

/** The composer a stopped recording drops its marker into: the one on screen, else the last shown. */
export interface DictationComposer {
  readonly environmentId: EnvironmentId;
  readonly target: Exclude<DictationTarget, null>;
  readonly draftTarget: ComposerThreadTarget;
  /** Inserts at the editor's caret; `null` once the composer is no longer mounted. */
  readonly insertSlot: ((slot: string) => boolean) | null;
  /** Set for a focused question card: the marker goes into that answer, not into the draft. */
  readonly question?: DictationQuestionAnswer;
  /**
   * The server thread a recording started here belongs to, when `target` names only a draft: a
   * question card's answer, or a queued message being edited.
   */
  readonly thread?: DictationThreadTarget;
  /** A side chat or a popped-out thread: it takes dictation once the user goes into it. */
  readonly isSecondary?: boolean;
  /**
   * Whether a recording can start here now. A mounted chat may show no editor (a subagent's), sit
   * in a panel that slides away, or be covered by a maximized one.
   */
  readonly isAvailable?: () => boolean;
}

let activeRecording: DictationRecording | null = null;
/** The words of `activeRecording` while it runs; `null` when it has no live text. */
let liveTranscription: LiveTranscription | null = null;
let opening = false;
let levelTimer: ReturnType<typeof setInterval> | null = null;
let screenGuard: RecordingScreenGuard | null = null;
/**
 * Bumped by every start, stop, cancel and restart. A microphone that opens after the session it
 * was opened for has moved on (cancelled during a restart, say) is discarded, not installed.
 */
let sessionGeneration = 0;
/** Jobs the server knows, so a mode change goes to the server instead of into the start. */
const startedJobIds = new Set<string>();
/** Jobs a server snapshot listed: one listed and then missing from a later list is gone. */
const listedJobIds = new Set<string>();
/**
 * Where each job of this tab entered the server's change sequence: the run and the revision the
 * start response (or the first listing) carried. A list whose cursor is from a later run, or at
 * or past that revision, and that lacks the job, proves the server forgot it. A list behind it is
 * only older than the job.
 */
const jobStamps = new Map<string, DictationJobStamp>();
/**
 * Jobs forgotten as vanished. A forgotten job that a later snapshot lists as transcribing (a start
 * resent after a reconnect) takes the mode keys back.
 */
const vanishedJobIds = new Map<string, EnvironmentId>();
/** The newest list of each environment, for a reclaim a recording deferred. */
const latestJobLists = new Map<EnvironmentId, ReadonlyArray<DictationJob>>();
onDictationEnvironmentForgotten((environmentId) => {
  latestJobLists.delete(environmentId);
  for (const [jobId, owner] of vanishedJobIds) {
    if (owner === environmentId) vanishedJobIds.delete(jobId);
  }
});
/**
 * The failed attempt of each job this tab has already handled, by the attempt's `completedAt`.
 * A retry keeps the job id but its failure carries a new `completedAt`, and that failure may be
 * all this tab receives: the server publishes a retry only when its attempt ends, and the job
 * stream coalesces per job, so no `transcribing` need come between the two failures.
 */
const seenFailedAttempts = new Map<string, string>();
let lastFailureAt = 0;
/** Jobs this tab has finished delivering, so a repeated job list does no work. */
const settledInTab = new Set<string>();
/** Jobs whose fill reached the draft but not storage; the next delivery retries the write. */
const filledAwaitingWrite = new Set<string>();
const delivering = new Set<string>();
/** After a reload the mode keys pick the newest job back up, once, if it still transcribes. */
let lastJobRestored = false;
/**
 * Transcripts this tab placed, watched until the user's own draft no longer holds them. Tabs
 * persist the whole draft store and the last writer wins (upstream behaviour), so another tab can
 * erase a transcript from storage; the user is told once per job it is kept in Transcriptions.
 */
const placedTranscripts = new Map<
  string,
  {
    readonly environmentId: EnvironmentId;
    readonly target: ComposerThreadTarget;
    readonly text: string;
  }
>();
let survivalCheck: ReturnType<typeof setTimeout> | null = null;
/**
 * Markers this tab's own copy of the draft has held. Each tab keeps its own copy and never sees
 * another tab's edits, so a marker this tab never held is not missing here for anything the user
 * did here: it lives in another tab's copy, or another tab's save replaced the draft.
 */
const markersHeldInTab = new Set<string>();
/** How long the tab that holds a marker has to deliver it before another tab judges it lost. */
const UNCLAIMED_GRACE_MS = 3_000;
/** Two tabs that both write within this window settle before storage is judged. */
const SURVIVAL_CHECK_DELAY_MS = 1_000;

/** The server thread a composer writes into. */
function composerThread(composer: DictationComposer): DictationThreadTarget | null {
  return composer.thread ?? (composer.target.kind === "thread" ? composer.target : null);
}

function isComposerOfThread(composer: DictationComposer, thread: DictationThreadTarget): boolean {
  const own = composerThread(composer);
  return own !== null && sameTarget(own, thread);
}

/** The chats on screen, oldest first: a side chat shows a second one beside the main chat. */
const mountedChats = new Set<DictationComposer>();
/** What takes the next recording: the chat or question card the user was last in. */
let selected: DictationComposer | null = null;
/**
 * The draft of the chat the user last went into. It outlives that chat's composer, which a panel
 * layout change unmounts and mounts again some time later.
 */
let chosenChatKey: string | null = null;

const findChat = (matches: (chat: DictationComposer) => boolean): DictationComposer | null =>
  [...mountedChats].findLast(matches) ?? null;

const chatOfThread = (thread: DictationThreadTarget | null) =>
  thread && findChat((chat) => isComposerOfThread(chat, thread));

const chatOfDraft = (target: ComposerThreadTarget) => {
  const key = composerTargetKey(target);
  return findChat((chat) => composerTargetKey(chat.draftTarget) === key);
};

/** The chat a composer sits in: a question card's, or itself. */
const chatOf = (composer: DictationComposer) =>
  composer.question ? chatOfThread(composerThread(composer)) : composer;

const isAvailable = (composer: DictationComposer) => chatOf(composer)?.isAvailable?.() ?? true;

const leftTheScreen = (chat: DictationComposer): DictationComposer => ({
  ...chat,
  insertSlot: null,
});

/**
 * The thread the recording belongs to and its composer there, bound at start so another thread's
 * composer never takes the marker. A recording started in a new-thread draft is not bound and
 * follows `selected`, since sending the draft creates the thread mid-run.
 */
let recordingThread: {
  readonly thread: DictationThreadTarget;
  readonly environmentId: EnvironmentId;
  composer: DictationComposer | null;
} | null = null;

function bindRecordingThread() {
  // For this recording alone: the user's choice stands once its chat is available again.
  const composer =
    selected && !isAvailable(selected) ? (findChat(isAvailable) ?? selected) : selected;
  const thread = composer ? composerThread(composer) : null;
  recordingThread =
    composer && thread ? { thread, environmentId: composer.environmentId, composer } : null;
  return thread;
}

/**
 * The new-thread draft that holds the words of an unbound recording: once they are there, the
 * recording ends there too, wherever the user goes.
 */
let composerWithWords: DictationComposer | null = null;
/** What the last publication named, to know it once the user has left it. */
let publishedComposer: DictationComposer | null = null;

/** The composer a recording stopped now drops its marker into. */
function recordingComposer(): DictationComposer | null {
  if (!recordingThread) return composerWithWords ?? selected;
  const { composer, thread, environmentId } = recordingThread;
  return (
    composer ?? {
      environmentId,
      target: thread,
      draftTarget: toComposerThreadTarget(thread),
      insertSlot: null,
    }
  );
}

/** Tells the composers which of them shows the live words: the one the marker would go into. */
function publishLiveTranscriptDraft() {
  const held = composerWithWords ?? (recordingThread ? null : publishedComposer);
  if (held && isRecordingInto(composerTargetKey(held.draftTarget))) {
    composerWithWords = chatOfDraft(held.draftTarget) ?? leftTheScreen(held);
  }
  const composer = recordingComposer();
  publishedComposer = composer;
  const onScreen = composer?.insertSlot && !composer.question;
  const draftKey = onScreen ? composerTargetKey(composer.draftTarget) : null;
  if (useLiveTranscriptStore.getState().draftKey !== draftKey) {
    useLiveTranscriptStore.setState({ draftKey });
  }
}

/**
 * A thread whose composer starts a recording as it mounts, for a launch that opens a thread to
 * dictate into. The next thread composer to mount spends it, so a launch the user walked away
 * from never opens the microphone in a later visit.
 */
let recordingOnMount: DictationThreadTarget | null = null;

/** Returns the way to withdraw the request, for a launch that never reaches the thread. */
export function startDictationWhenComposerMounts(thread: DictationThreadTarget): () => void {
  recordingOnMount = thread;
  return () => {
    if (recordingOnMount === thread) recordingOnMount = null;
  };
}

/** Whether a chat that mounts takes the next recording from the one that has it. */
function selectsOnMount(chat: DictationComposer): boolean {
  if (!selected?.insertSlot) return true;
  const thread = composerThread(chat);
  if (selected.question && thread && isComposerOfThread(selected, thread)) return false;
  return !chat.isSecondary || composerTargetKey(chat.draftTarget) === chosenChatKey;
}

function select(composer: DictationComposer) {
  selected = composer;
  const chat = chatOf(composer);
  if (chat) chosenChatKey = composerTargetKey(chat.draftTarget);
  if (recordingThread && isComposerOfThread(composer, recordingThread.thread)) {
    recordingThread.composer = composer;
  }
}

function mountChat(chat: DictationComposer) {
  mountedChats.add(chat);
  const requested = recordingOnMount !== null && isComposerOfThread(chat, recordingOnMount);
  recordingOnMount = null;
  if (requested || selectsOnMount(chat)) select(chat);
  else if (recordingThread && !recordingThread.composer?.insertSlot) {
    // The recording's own chat came back while another has the next one.
    if (isComposerOfThread(chat, recordingThread.thread)) recordingThread.composer = chat;
  }
  if (requested) void startDictation();
}

function unmountChat(chat: DictationComposer) {
  mountedChats.delete(chat);
  if (selected === chat) {
    selected = findChat(isAvailable) ?? leftTheScreen(chat);
  }
  if (recordingThread?.composer === chat) {
    recordingThread.composer = chatOfThread(recordingThread.thread) ?? leftTheScreen(chat);
  }
}

/** The question card lost focus or closed: its own chat takes over. */
function releaseQuestion(card: DictationComposer) {
  const chat = chatOfThread(composerThread(card));
  if (selected === card) selected = chat ?? findChat(isAvailable);
  if (recordingThread?.composer === card) recordingThread.composer = chat;
}

export function registerDictationComposer(composer: DictationComposer): () => void {
  if (composer.question) select(composer);
  else mountChat(composer);
  publishLiveTranscriptDraft();
  return () => {
    if (composer.question) releaseQuestion(composer);
    else unmountChat(composer);
    publishLiveTranscriptDraft();
  };
}

/** The server that dictation writes into, for what applies to it (its vocabulary). */
export function currentDictationEnvironmentId(): EnvironmentId | null {
  return recordingComposer()?.environmentId ?? null;
}

/** Where a recording stopped now would drop its marker, for the desktop widget. */
export function currentDictationTarget(): Exclude<DictationTarget, null> | null {
  return recordingComposer()?.target ?? null;
}

/** This chat's editor took focus, from a question card or another chat: it takes the next marker. */
export function reclaimDictationComposer(target: ComposerThreadTarget): void {
  const chat = chatOfDraft(target);
  if (!chat) return;
  select(chat);
  publishLiveTranscriptDraft();
}

/** This chat's microphone was pressed. A focused question card of the same chat keeps dictation. */
export function dictateIntoChat(target: ComposerThreadTarget): void {
  const chat = chatOfDraft(target);
  const thread = chat && composerThread(chat);
  if (selected?.question && thread && isComposerOfThread(selected, thread)) return;
  reclaimDictationComposer(target);
}

/** Where a job's marker lives, and what fills, removes and sends it there. */
interface DictationSlotHost {
  readonly append: (slot: string) => void;
  readonly fill: (jobId: string, transcript: string) => "filled" | "unsaved" | "missing";
  readonly remove: (jobId: string) => void;
  readonly read: () => string;
  /** What storage holds; `null` when it cannot be judged. */
  readonly readStored: () => Promise<string | null>;
  readonly armSend: () => void;
  readonly disarmSend: () => void;
  readonly markFilled: (jobId: string) => void;
}

function questionSlotHost(question: DictationQuestionAnswer): DictationSlotHost {
  const edit = (change: (text: string) => string | null) =>
    editPendingUserInputAnswerText(question.requestKey, question.questionId, change);
  const read = () => readPendingUserInputAnswerText(question.requestKey, question.questionId);
  return {
    append: (slot) => void edit((text) => appendDictationSlot(text, slot)),
    fill: (jobId, transcript) =>
      edit((text) => {
        const result = fillDictationSlot(text, jobId, transcript);
        return "missing" in result ? null : result.text;
      })
        ? "filled"
        : "missing",
    remove: (jobId) =>
      void edit((text) => {
        const result = removeDictationSlot(text, jobId);
        return "missing" in result ? null : result.text;
      }),
    read,
    // The answers store writes through on every change; the copy in memory is what storage holds.
    readStored: async () => read(),
    armSend: () => armQuestionSendWhenReady(question.requestKey),
    disarmSend: () => disarmQuestionSendWhenReady(question.requestKey),
    markFilled: () => markPendingUserInputAnswerVoiced(question.requestKey, question.questionId),
  };
}

function draftSlotHost(draftTarget: ComposerThreadTarget): DictationSlotHost {
  return {
    append: (slot) => void appendDictationSlotToDraft(draftTarget, slot),
    fill: (jobId, transcript) => fillDictationSlotInDraft(draftTarget, jobId, transcript),
    remove: (jobId) => void removeDictationSlotFromDraft(draftTarget, jobId),
    read: () => useComposerDraftStore.getState().getComposerDraft(draftTarget)?.prompt ?? "",
    readStored: () => readStoredDraftPrompt(draftTarget),
    armSend: () => armSendWhenReady(draftTarget),
    disarmSend: () => disarmSendWhenReady(draftTarget),
    markFilled: (jobId) => markDictationFilled(draftTarget, jobId),
  };
}

function slotHostFor(owner: Pick<OwnDictationJob, "target" | "question">): DictationSlotHost {
  const host = owner.question
    ? questionSlotHost(owner.question)
    : draftSlotHost(toComposerThreadTarget(owner.target));
  // A marker dictation takes out is not one the user deleted, which would disarm the send.
  return {
    ...host,
    fill: (jobId, transcript) => {
      const outcome = host.fill(jobId, transcript);
      if (outcome !== "missing") noteDictationMarkerTakenOut(jobId);
      return outcome;
    },
    remove: (jobId) => {
      noteDictationMarkerTakenOut(jobId);
      host.remove(jobId);
    },
  };
}

/**
 * Turns the send-mode jobs whose markers wait in a draft or answer that no longer sends by itself
 * to insert, so the record, the marker and the mode keys say what will happen. Their transcripts
 * still land.
 */
function turnPendingSendJobsToInsert(inScope: (own: OwnDictationJob) => boolean) {
  for (const [jobId, own] of Object.entries(useOwnDictationJobsStore.getState().jobs)) {
    if (own.mode !== "submit" || own.handled || !inScope(own)) continue;
    if (!draftHoldsMarker(own, jobId)) continue;
    updateOwnDictationJob(jobId, { mode: "inject" });
    if (startedJobIds.has(jobId)) {
      sendModeChange(own.environmentId, DictationJobId.make(jobId), "inject");
    }
  }
}

// Whatever disarms a draft or answer (its send glyph, insert, a marker deleted by hand), a
// send-mode job never keeps waiting in one that will not send.
useSendWhenReadyStore.subscribe((next, previous) => {
  for (const [key, entry] of Object.entries(previous.drafts)) {
    if (!entry.armed || next.drafts[key]?.armed) continue;
    turnPendingSendJobsToInsert(
      (own) => !own.question && sendWhenReadyKey(toComposerThreadTarget(own.target)) === key,
    );
  }
  for (const requestKey of Object.keys(previous.questions)) {
    if (requestKey in next.questions) continue;
    turnPendingSendJobsToInsert((own) => own.question?.requestKey === requestKey);
  }
});

export function toComposerThreadTarget(
  target: Exclude<DictationTarget, null>,
): ComposerThreadTarget {
  return target.kind === "thread"
    ? scopeThreadRef(target.environmentId, target.threadId)
    : DraftId.make(target.draftId);
}

const errorMessage = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause));

function reportError(title: string, cause?: unknown) {
  toastManager.add({
    type: "error",
    title,
    ...(cause === undefined ? {} : { description: errorMessage(cause) }),
  });
}

function stopLevelPolling() {
  if (levelTimer !== null) clearInterval(levelTimer);
  levelTimer = null;
}

function startLevelPolling() {
  stopLevelPolling();
  levelTimer = setInterval(() => {
    const { session } = useDictationSessionStore.getState();
    if (!session || !activeRecording) return stopLevelPolling();
    if (recordedDictationMs(session, Date.now()) >= DICTATION_MAX_RECORDING_MS) {
      void stopDictation();
      return;
    }
    const level = activeRecording.readLevel();
    useDictationSessionStore.setState({ session: { ...session, level, sampledAt: Date.now() } });
  }, LEVEL_POLL_INTERVAL_MS);
}

function warnMicrophoneMayHaveStopped(hiddenMs: number) {
  const { session } = useDictationSessionStore.getState();
  if (session) warnRecordingMayBeSilent(session.sessionId, hiddenMs);
}

function guardScreenForRecording() {
  screenGuard?.release();
  screenGuard = guardRecordingScreen({
    isCapturing: () => useDictationSessionStore.getState().session?.runningSince != null,
    onMicrophoneMayHaveStopped: warnMicrophoneMayHaveStopped,
  });
}

/** Live text goes to the server that will own the job, so its key pays and its job finds it. */
function installRecording({ recording, capture }: OpenedRecording) {
  activeRecording = recording;
  publishLiveTranscriptDraft();
  const environmentId = recordingComposer()?.environmentId;
  prepareLiveDraft(environmentId);
  liveTranscription =
    // Read again: the setting may have changed while the microphone opened.
    environmentId && capture && useLiveDictationPreference.getState().enabled
      ? startLiveTranscription(environmentId, recording.stream, capture)
      : null;
  if (!liveTranscription) capture?.close();
}

interface OpenedRecording {
  readonly recording: DictationRecording;
  readonly capture: LiveCapture | null;
}

function discardOpened({ recording, capture }: OpenedRecording) {
  recording.discard();
  capture?.close();
}

/** Live capture loads while the microphone opens, so it hears the recording's first word too. */
async function openRecording(): Promise<OpenedRecording | null> {
  opening = true;
  const capture = openLiveCapture();
  try {
    return { recording: await openDictationRecording(), capture };
  } catch (cause) {
    capture?.close();
    reportError("Could not open the microphone", cause);
    return null;
  } finally {
    opening = false;
  }
}

export async function startDictation(): Promise<void> {
  if (useDictationSessionStore.getState().session !== null || opening) return;
  await withDictationMicrophone(openDictationSession);
}

// Cancellation clears the session before a pending microphone settles. Keep its claim through
// acquisition and stale-recorder cleanup for both starts and restarts.
async function withDictationMicrophone(open: () => Promise<void>): Promise<void> {
  const releaseMicrophone = claimMicrophone("dictation");
  if (!releaseMicrophone) {
    // Another dictation start already holds the claim; only a call needs explaining.
    const blocker = microphoneBlocker("dictation");
    if (blocker !== null) reportError(blocker);
    return;
  }
  try {
    await open();
  } finally {
    releaseMicrophone();
  }
}

async function openDictationSession(): Promise<void> {
  const generation = ++sessionGeneration;
  // Bound before the microphone opens: the user pressed record in this thread, and may leave it
  // while the browser asks for the microphone.
  const thread = bindRecordingThread();
  const opened = await openRecording();
  if (!opened || generation !== sessionGeneration) {
    if (generation === sessionGeneration) recordingThread = null;
    if (opened) discardOpened(opened);
    return;
  }
  installRecording(opened);
  // A new recording replaces the last delivery result or failure in the widget.
  recordDictationDelivery(null);
  recordDictationFailure(null);
  const now = Date.now();
  useDictationSessionStore.setState({
    session: {
      sessionId: randomUUID(),
      mode: DEFAULT_DICTATION_MODE,
      startedAt: now,
      bankedMs: 0,
      runningSince: now,
      level: 0,
      sampledAt: now,
      thread,
    },
  });
  startLevelPolling();
  guardScreenForRecording();
}

function endRecording() {
  stopLevelPolling();
  screenGuard?.release();
  screenGuard = null;
  activeRecording = null;
  liveTranscription = null;
  recordingThread = null;
  composerWithWords = null;
  publishLiveTranscriptDraft();
  useDictationSessionStore.setState({ session: null });
}

export function cancelDictation(): void {
  sessionGeneration += 1;
  liveTranscription?.discard();
  activeRecording?.discard();
  endRecording();
  // A recording may have deferred a reappeared job; the keys are free for it now.
  for (const [environmentId, jobs] of latestJobLists) reclaimReappearedJob(environmentId, jobs);
}

export function toggleDictationPause(): void {
  const { session } = useDictationSessionStore.getState();
  if (!session || !activeRecording) return;
  const now = Date.now();
  if (session.runningSince === null) {
    activeRecording.resume();
    liveTranscription?.resume();
    useDictationSessionStore.setState({
      session: { ...session, runningSince: now, sampledAt: now },
    });
  } else {
    activeRecording.pause();
    liveTranscription?.pause();
    useDictationSessionStore.setState({
      session: {
        ...session,
        bankedMs: recordedDictationMs(session, now),
        runningSince: null,
        sampledAt: now,
      },
    });
  }
}

export async function restartDictation(): Promise<void> {
  if (!useDictationSessionStore.getState().session || !activeRecording || opening) return;
  await withDictationMicrophone(restartDictationRecording);
}

async function restartDictationRecording(): Promise<void> {
  if (!activeRecording) return;
  const generation = ++sessionGeneration;
  liveTranscription?.discard();
  liveTranscription = null;
  activeRecording.discard();
  stopLevelPolling();
  activeRecording = null;
  const opened = await openRecording();
  // Read again: a cancel during the wait ended the session, a mode key changed it.
  const session = useDictationSessionStore.getState().session;
  if (generation !== sessionGeneration || !session) {
    if (opened) discardOpened(opened);
    return;
  }
  if (!opened) {
    endRecording();
    return;
  }
  installRecording(opened);
  const now = Date.now();
  useDictationSessionStore.setState({
    session: {
      ...session,
      startedAt: now,
      bankedMs: 0,
      runningSince: now,
      level: 0,
      sampledAt: now,
    },
  });
  startLevelPolling();
}

/**
 * The audio of jobs that have not reached the server yet, so a failed upload or start can be
 * retried. Only this tab holds it; after a reload such a job can only be discarded.
 */
const unstartedAudio = new Map<string, DictationJobAudio>();

interface DictationJobAudio {
  readonly audio: DictationAudio;
  readonly durationMs: number;
  readonly live: LiveRecordingReference | undefined;
}

/**
 * A job that never reached the server. A save-only job has no marker and is dropped. A marker
 * stays, shown as failed, so an armed draft does not send without its transcript.
 */
/** Tells the desktop widget that an attempt of this device's job failed. */
function announceFailed(jobId: string, own: Pick<OwnDictationJob, "target">) {
  // Strictly increasing: the desktop tells a new failure from a dismissed one by this time.
  lastFailureAt = Math.max(Date.now(), lastFailureAt + 1);
  recordDictationFailure({ jobId, at: lastFailureAt, target: dictationTargetLabel(own.target) });
}

/** A new attempt of `jobId` began: the widget's notice of its last failure is no longer true. */
function clearFailureNotice(jobId: string) {
  if (useDictationWidgetActivityStore.getState().failed?.jobId === jobId) {
    recordDictationFailure(null);
  }
}

function failToStart(jobId: DictationJobId, host: DictationSlotHost, cause: unknown) {
  const { lastJob } = useDictationSessionStore.getState();
  if (lastJob?.jobId === jobId) useDictationSessionStore.setState({ lastJob: null });
  const own = useOwnDictationJobsStore.getState().jobs[jobId];
  if (own) setDictationJobUnlisted(own.environmentId, jobId, false);
  if (own) announceFailed(jobId, own);
  closeStoppedReviewer(jobId);
  reportError("Dictation could not be sent for transcription", cause);
  if (useOwnDictationJobsStore.getState().jobs[jobId]?.mode === "clipboard") {
    forgetOwnDictationJob(jobId);
    unstartedAudio.delete(jobId);
    host.remove(jobId);
    return;
  }
  updateOwnDictationJob(jobId, { notStarted: errorMessage(cause) });
}

/** Uploads the audio and starts the server job, in whatever mode the job has by then. */
async function startDictationJob(
  jobId: DictationJobId,
  own: Pick<OwnDictationJob, "environmentId" | "target">,
  recorded: DictationJobAudio,
): Promise<void> {
  const attachmentId = await uploadDictationJobAudio(jobId, own, recorded);
  await startUploadedDictationJob(jobId, own, attachmentId, recorded);
}

/** Keeps the audio for a retry, then uploads it. */
function uploadDictationJobAudio(
  jobId: DictationJobId,
  own: Pick<OwnDictationJob, "environmentId">,
  recorded: DictationJobAudio,
): Promise<string> {
  unstartedAudio.set(jobId, recorded);
  return uploadDictationAudio(own.environmentId, recorded.audio, jobId);
}

async function startUploadedDictationJob(
  jobId: DictationJobId,
  own: Pick<OwnDictationJob, "environmentId" | "target">,
  attachmentId: string,
  { durationMs, live }: Pick<DictationJobAudio, "durationMs" | "live">,
): Promise<void> {
  const { environmentId } = own;
  // A mode key pressed during the upload changed the record, not a server job.
  const mode = useOwnDictationJobsStore.getState().jobs[jobId]?.mode ?? DEFAULT_DICTATION_MODE;
  const target = mode === "clipboard" ? null : own.target;
  const started = await startDictationTranscription(environmentId, {
    jobId,
    attachmentId,
    durationMs,
    mode,
    target,
    ...(live ? { live } : {}),
  });
  unstartedAudio.delete(jobId);
  startedJobIds.add(jobId);
  rememberJobStamp(started);
  // A mode key pressed while the start was on the wire changed only the record.
  const latest = useOwnDictationJobsStore.getState().jobs[jobId]?.mode;
  if (latest !== undefined && latest !== mode) sendModeChange(environmentId, jobId, latest);
}

/** Stops the recording, drops the marker at the caret, then uploads and starts the job. */
export async function stopDictation(): Promise<void> {
  const { session } = useDictationSessionStore.getState();
  const recording = activeRecording;
  if (!session || !recording) return;
  const composer = recordingComposer();
  const listening = liveTranscription;
  sessionGeneration += 1;
  endRecording();
  if (!composer) {
    listening?.discard();
    recording.discard();
    reportError("Open a thread to dictate into");
    return;
  }

  const now = Date.now();
  const durationMs = Math.round(recordedDictationMs(session, now));
  const jobId = DictationJobId.make(randomUUID());
  const { environmentId } = composer;
  const host = slotHostFor(composer);
  // Recorded before the marker drops: nothing below reads it, and the shared stop order owns
  // what follows (marker, arm, upload, start).
  recordOwnDictationJob(jobId, {
    environmentId,
    target: composer.target,
    draftModelSelection: readDictationDraftModel(composer.draftTarget),
    mode: session.mode,
    createdAt: now,
    ...(composer.question ? { question: composer.question } : {}),
    ...(composer.thread ? { thread: composer.thread } : {}),
  });
  setDictationJobUnlisted(environmentId, jobId, true);
  stopLiveDraft(jobId, session.mode !== "clipboard" && !composer.question);
  listening?.keepFor(jobId);
  lastJobRestored = true;
  useDictationSessionStore.setState({ lastJob: { environmentId, jobId } });

  let live: LiveRecordingReference | undefined;
  await runDictationStop({
    jobId,
    mode: session.mode,
    placeMarker: (id) => placeDictationSlot(composer, id),
    armSend: () => host.armSend(),
    finishRecording: async () => {
      // Before the recorder: stopping it closes the microphone the last words come from.
      if (listening) live = await listening.finish(durationMs);
      return recording.stop();
    },
    upload: (id, audio) => uploadDictationJobAudio(id, composer, { audio, durationMs, live }),
    start: (id, attachmentId) =>
      startUploadedDictationJob(id, composer, attachmentId, { durationMs, live }),
    onFailed: (id, cause) => failToStart(id, host, cause),
  });
}

/** Send, pressed while this draft is being dictated: stops, and the last words go with it. */
export function sendRecordingDraft(target: ComposerThreadTarget): boolean {
  if (!isRecordingInto(composerTargetKey(target))) return false;
  selectDictationMode("submit");
  void stopDictation();
  return true;
}

export async function toggleDictation(): Promise<void> {
  if (useDictationSessionStore.getState().session) await stopDictation();
  else await startDictation();
}

/** Drops the marker at the composer's caret when it is the one on screen, else at the end. */
function placeDictationSlot(composer: DictationComposer, jobId: DictationJobId) {
  markersHeldInTab.add(jobId);
  const slot = formatDictationSlot(jobId);
  if (placeLiveDraftMarker(jobId, slot)) return;
  if (!(composer.insertSlot?.(slot) ?? false)) slotHostFor(composer).append(slot);
}

function sameTarget(
  left: Exclude<DictationTarget, null>,
  right: Exclude<DictationTarget, null>,
): boolean {
  return left.kind === "thread" && right.kind === "thread"
    ? left.environmentId === right.environmentId && left.threadId === right.threadId
    : left.kind === "draft" && right.kind === "draft" && left.draftId === right.draftId;
}

function sendModeChange(environmentId: EnvironmentId, jobId: DictationJobId, mode: DictationMode) {
  void runAtomCommand(appAtomRegistry, dictationEnvironment.setMode, {
    environmentId,
    input: { jobId, mode },
  });
}

/**
 * Selects where the transcript goes: the recording's mode, or the last job's while it
 * transcribes. Turning a stopped job into save takes its marker out of the draft; turning a
 * saved job into insert or send puts one in, at the caret when its composer is on screen.
 */
export function selectDictationMode(mode: DictationMode): void {
  const { session, lastJob } = useDictationSessionStore.getState();
  if (session) {
    useDictationSessionStore.setState({ session: { ...session, mode } });
    return;
  }
  if (!lastJob) return;
  const own = useOwnDictationJobsStore.getState().jobs[lastJob.jobId];
  if (!own) return;
  // Insert is the keyboard's way out of send-when-ready, whoever armed the draft. Disarming turns
  // a send-mode job there, this one included, to insert, so read it again.
  if (mode === "inject") slotHostFor(own).disarmSend();
  if (useOwnDictationJobsStore.getState().jobs[lastJob.jobId]?.mode === mode) return;
  updateOwnDictationJob(lastJob.jobId, { mode });
  const host = slotHostFor(own);
  if (own.mode === "clipboard") {
    const focused = selected;
    const composer =
      focused &&
      sameTarget(focused.target, own.target) &&
      focused.question?.questionId === own.question?.questionId
        ? focused
        : null;
    placeDictationSlot(
      composer ?? {
        environmentId: own.environmentId,
        target: own.target,
        draftTarget: toComposerThreadTarget(own.target),
        insertSlot: null,
        ...(own.question ? { question: own.question } : {}),
      },
      lastJob.jobId,
    );
  } else if (mode === "clipboard") {
    withdrawLiveDraft(lastJob.jobId);
    host.remove(lastJob.jobId);
  }
  if (mode === "submit") host.armSend();
  else if (own.mode === "submit") host.disarmSend();
  if (startedJobIds.has(lastJob.jobId)) sendModeChange(lastJob.environmentId, lastJob.jobId, mode);
}

export function cycleDictationMode(): void {
  const { session, lastJob } = useDictationSessionStore.getState();
  const current =
    session?.mode ??
    (lastJob ? useOwnDictationJobsStore.getState().jobs[lastJob.jobId]?.mode : undefined) ??
    DEFAULT_DICTATION_MODE;
  selectDictationMode(nextDictationMode(current));
}

export function retryDictationJob(jobId: string): void {
  const own = useOwnDictationJobsStore.getState().jobs[jobId];
  if (!own) return;
  clearFailureNotice(jobId);
  if (own.notStarted !== undefined) {
    const kept = unstartedAudio.get(jobId);
    if (!kept) {
      reportError("The recording is no longer available", "Discard the marker and dictate again.");
      return;
    }
    const id = DictationJobId.make(jobId);
    updateOwnDictationJob(jobId, { notStarted: undefined });
    setDictationJobUnlisted(own.environmentId, jobId, true);
    void startDictationJob(id, own, kept).catch((cause: unknown) =>
      failToStart(id, slotHostFor(own), cause),
    );
    return;
  }
  void runAtomCommand(appAtomRegistry, dictationEnvironment.retry, {
    environmentId: own.environmentId,
    input: { jobId: DictationJobId.make(jobId) },
  });
}

/** Drops a failed job's marker; the recording stays in the Transcriptions list for a retry. */
export function discardDictationJob(jobId: string): void {
  const own = useOwnDictationJobsStore.getState().jobs[jobId];
  if (!own) return;
  unstartedAudio.delete(jobId);
  slotHostFor(own).remove(jobId);
  forgetStoppedTranscript(jobId);
  forgetLiveDraft(jobId);
  updateOwnDictationJob(jobId, { handled: true });
}

const DICTATION_COMMAND_ACTIONS: Record<DictationKeybindingCommand, () => void> = {
  "dictation.toggle": () => void toggleDictation(),
  "dictation.mode.clipboard": () => selectDictationMode("clipboard"),
  "dictation.mode.inject": () => selectDictationMode("inject"),
  "dictation.mode.submit": () => selectDictationMode("submit"),
  "dictation.pause": toggleDictationPause,
  "dictation.restart": () => void restartDictation(),
  "dictation.cancel": cancelDictation,
};

export function isDictationKeybindingCommand(
  command: KeybindingCommand,
): command is DictationKeybindingCommand {
  return command in DICTATION_COMMAND_ACTIONS;
}

export function runDictationKeybindingCommand(command: DictationKeybindingCommand): void {
  DICTATION_COMMAND_ACTIONS[command]();
}

const MARKER_DELETED = "Its marker was deleted, so the text was not placed in the draft.";
const OVERWRITTEN_BY_OTHER_TAB = "Another tab saved this draft without it, so the draft lost it.";

function noticeKeptInTranscriptions(environmentId: EnvironmentId, description: string) {
  const toastId = toastManager.add({
    type: "info",
    title: "Transcription kept in Transcriptions",
    description,
    actionProps: {
      children: "Show",
      onClick: () => {
        toastManager.close(toastId);
        openTranscriptionsList(environmentId);
      },
    },
  });
}

/** `false` when the copy failed; the user is told, and the text stays in the list. */
async function copyTranscript(environmentId: EnvironmentId, text: string): Promise<boolean> {
  try {
    await writeTextToClipboard(text, TRANSCRIPTION_CLIPBOARD_TARGET);
    return true;
  } catch (cause) {
    const toastId = toastManager.add({
      type: "error",
      title: "Could not copy the transcription",
      description: errorMessage(cause),
      actionProps: {
        children: "Show",
        onClick: () => {
          toastManager.close(toastId);
          openTranscriptionsList(environmentId);
        },
      },
    });
    return false;
  }
}

/** Gives the mode keys back the newest job after a reload, while it still transcribes. */
function restoreLastJob(environmentId: EnvironmentId, jobs: ReadonlyArray<DictationJob>) {
  if (lastJobRestored) return;
  const newest = Object.entries(useOwnDictationJobsStore.getState().jobs).reduce<
    [string, OwnDictationJob] | null
  >(
    (best, entry) => (best === null || entry[1].createdAt > best[1].createdAt ? entry : best),
    null,
  );
  if (newest === null) {
    lastJobRestored = true;
    return;
  }
  const [jobId, own] = newest;
  if (own.environmentId !== environmentId) return;
  lastJobRestored = true;
  const job = jobs.find((candidate) => candidate.id === jobId);
  const { session, lastJob } = useDictationSessionStore.getState();
  if (job?.status === "transcribing" && session === null && lastJob === null) {
    useDictationSessionStore.setState({ lastJob: { environmentId, jobId: job.id } });
  }
}

/**
 * The server keeps jobs in memory, so a restart or the retention sweep drops a job this tab never
 * saw finish, and the mode keys would keep the Alt keys forever. A job an earlier snapshot listed
 * and this one lacks is gone, as is an accepted job still missing well after its start; anything
 * else may only predate the job, so it stays.
 */
function rememberJobStamp(job: DictationJob) {
  const stamp = dictationJobStamp(job);
  if (stamp === undefined || jobStamps.has(job.id)) return;
  jobStamps.set(job.id, stamp);
}

function forgetVanishedLastJob(
  environmentId: EnvironmentId,
  jobs: ReadonlyArray<DictationJob>,
  cursor: DictationJobsCursor,
) {
  latestJobLists.set(environmentId, jobs);
  // A job is listed now, or a list proves the server lost it before it was ever listed.
  const unlisted = useDictationWidgetActivityStore.getState().unlisted[environmentId] ?? [];
  for (const jobId of unlisted) {
    if (jobs.some((job) => job.id === jobId) || listProvesJobGone(jobStamps.get(jobId), cursor)) {
      setDictationJobUnlisted(environmentId, jobId, false);
    }
  }
  reclaimReappearedJob(environmentId, jobs);
  const { lastJob } = useDictationSessionStore.getState();
  if (lastJob?.environmentId !== environmentId) return;
  if (jobs.some((job) => job.id === lastJob.jobId)) return;
  if (listedJobIds.has(lastJob.jobId) || listProvesJobGone(jobStamps.get(lastJob.jobId), cursor)) {
    vanishedJobIds.set(lastJob.jobId, environmentId);
    useDictationSessionStore.setState({ lastJob: null });
  }
}

function reclaimReappearedJob(environmentId: EnvironmentId, jobs: ReadonlyArray<DictationJob>) {
  for (const job of jobs) {
    if (vanishedJobIds.get(job.id) !== environmentId) continue;
    // Eligible until it finishes or is reclaimed: a recording in progress only defers it.
    if (job.status !== "transcribing") {
      vanishedJobIds.delete(job.id);
      continue;
    }
    const { session, lastJob } = useDictationSessionStore.getState();
    if (session === null && lastJob === null) {
      vanishedJobIds.delete(job.id);
      useDictationSessionStore.setState({ lastJob: { environmentId, jobId: job.id } });
    }
  }
}

function draftHoldsMarker(own: OwnDictationJob, jobId: string): boolean {
  return findDictationSlots(slotHostFor(own).read()).some((slot) => slot.jobId === jobId);
}

/** The words already in the draft are brought to the final text; without any, it fills the marker. */
function fillJobText(jobId: string, text: string, own: OwnDictationJob) {
  if (draftHoldsMarker(own, jobId)) {
    noteDictationMarkerTakenOut(jobId);
    if (deliverLiveDraft(jobId, text)) return persistComposerDrafts() ? "filled" : "unsaved";
  }
  forgetLiveDraft(jobId);
  return slotHostFor(own).fill(jobId, text);
}

/** One completed job, in this tab. See `OwnDictationJob` for the cross-tab rule. */
async function deliverCompletedJob(job: DictationJob, own: OwnDictationJob): Promise<void> {
  const draftTarget = toComposerThreadTarget(own.target);
  const host = slotHostFor(own);
  const settle = () => {
    settledInTab.add(job.id);
    filledAwaitingWrite.delete(job.id);
    updateOwnDictationJob(job.id, { handled: true });
  };
  const announceDelivered = () => {
    if (own.handled) return;
    recordDictationDelivery({
      at: Date.now(),
      mode: own.mode,
      target: dictationTargetLabel(own.target),
    });
  };
  if (own.mode === "clipboard") {
    // Another tab may have chosen it: the words this one put in its draft leave with the marker.
    withdrawLiveDraft(job.id);
    host.remove(job.id);
    forgetStoppedTranscript(job.id);
    if (!own.handled && (await copyTranscript(own.environmentId, job.text ?? ""))) {
      announceDelivered();
    }
    settle();
    return;
  }
  if (filledAwaitingWrite.has(job.id)) {
    if (persistComposerDrafts()) settle();
    return;
  }
  // Without its marker the text goes nowhere: the user deleted it.
  const settling = draftHoldsMarker(own, job.id) ? settleLiveDraft(job.id, job.text ?? "") : null;
  if (settling) await settling;
  // Another tab may have turned it to Save meanwhile.
  const latest = useOwnDictationJobsStore.getState().jobs[job.id];
  if (settling && latest?.mode === "clipboard") return await deliverCompletedJob(job, latest);
  const outcome = fillJobText(job.id, job.text ?? "", own);
  forgetStoppedTranscript(job.id);
  // The text is in the draft from here on, written through or not.
  if (outcome !== "missing") {
    host.markFilled(job.id);
    announceDelivered();
  }
  if (outcome === "unsaved") {
    filledAwaitingWrite.add(job.id);
    return;
  }
  if (outcome === "missing") {
    if (markersHeldInTab.has(job.id)) {
      // The user deleted it here. Write that edit through before judging storage.
      if (!own.handled) {
        persistComposerDrafts();
        await announceIfLost(job, own, host, MARKER_DELETED);
      }
      settle();
    } else {
      settledInTab.add(job.id);
      setTimeout(() => void announceIfUnclaimed(job, host), UNCLAIMED_GRACE_MS);
    }
    return;
  }
  // Only a composer draft is written whole by every tab; an answer is not watched.
  if (outcome === "filled" && job.text && !own.question) {
    placedTranscripts.set(job.id, {
      environmentId: own.environmentId,
      target: draftTarget,
      text: job.text,
    });
  }
  settle();
}

/** Shows the "kept in Transcriptions" notice unless one was already shown for this job. */
function announceKeptOnce(jobId: string, environmentId: EnvironmentId, description: string) {
  if (useOwnDictationJobsStore.getState().jobs[jobId]?.noticed) return;
  updateOwnDictationJob(jobId, { noticed: true });
  noticeKeptInTranscriptions(environmentId, description);
}

/** Announces a job whose text and marker are both gone from storage, which is what lasts. */
async function announceIfLost(
  job: DictationJob,
  own: OwnDictationJob,
  host: DictationSlotHost,
  description: string,
) {
  const stored = await host.readStored();
  if (stored !== null && job.text && stored.includes(job.text)) return;
  if (stored !== null && findDictationSlots(stored).some((slot) => slot.jobId === job.id)) return;
  announceKeptOnce(job.id, own.environmentId, description);
}

/**
 * A job whose marker this tab never held belongs to the tab that holds it. If no tab delivered
 * it within the grace period and storage holds neither its text nor its marker, another tab's
 * save took the marker away, and this tab says so.
 */
async function announceIfUnclaimed(job: DictationJob, host: DictationSlotHost) {
  const own = useOwnDictationJobsStore.getState().jobs[job.id];
  if (!own || own.handled || own.noticed) return;
  await announceIfLost(job, own, host, OVERWRITTEN_BY_OTHER_TAB);
  if (useOwnDictationJobsStore.getState().jobs[job.id]?.noticed) {
    updateOwnDictationJob(job.id, { handled: true });
  }
}

/**
 * Judges every watched transcript against storage after another tab wrote the drafts: lost when
 * this tab's draft still holds it but storage holds neither it nor its marker.
 */
export async function checkPlacedTranscriptsSurvived(): Promise<void> {
  for (const [jobId, placed] of placedTranscripts) {
    const shown = useComposerDraftStore.getState().getComposerDraft(placed.target)?.prompt ?? "";
    if (!shown.includes(placed.text)) {
      // The user sent or edited it here; what happens to it is theirs to decide.
      placedTranscripts.delete(jobId);
      continue;
    }
    const stored = await readStoredDraftPrompt(placed.target);
    if (stored === null || stored.includes(placed.text)) continue;
    if (findDictationSlots(stored).some((slot) => slot.jobId === jobId)) continue;
    placedTranscripts.delete(jobId);
    announceKeptOnce(jobId, placed.environmentId, OVERWRITTEN_BY_OTHER_TAB);
  }
}

if (typeof window !== "undefined") {
  // Fires only for writes made by other tabs.
  window.addEventListener("storage", (event) => {
    if (event.key !== COMPOSER_DRAFT_STORAGE_KEY || placedTranscripts.size === 0) return;
    if (survivalCheck !== null) clearTimeout(survivalCheck);
    survivalCheck = setTimeout(() => {
      survivalCheck = null;
      void checkPlacedTranscriptsSurvived();
    }, SURVIVAL_CHECK_DELAY_MS);
  });
}

/**
 * Delivers this device's jobs from one environment as the server reports them: fill the marker,
 * or copy the text in save mode, or keep it in the Transcriptions list when the marker is gone.
 */
export function deliverDictationJobs(
  environmentId: EnvironmentId,
  jobs: ReadonlyArray<DictationJob>,
  cursor: DictationJobsCursor = { epoch: null, revision: null },
): void {
  restoreLastJob(environmentId, jobs);
  forgetVanishedLastJob(environmentId, jobs, cursor);
  const ownJobs = useOwnDictationJobsStore.getState().jobs;
  // The jobs this tab watched transcribe; only their failures happen now.
  const watched = new Set(useDictationWidgetActivityStore.getState().transcribing[environmentId]);
  const lastJobId = useDictationSessionStore.getState().lastJob?.jobId;
  if (lastJobId) watched.add(lastJobId);
  setTranscribingDictationJobs(
    environmentId,
    jobs.filter((job) => job.status === "transcribing" && job.id in ownJobs).map((job) => job.id),
  );
  for (const job of jobs) {
    startedJobIds.add(job.id);
    listedJobIds.add(job.id);
    rememberJobStamp(job);
    const { lastJob } = useDictationSessionStore.getState();
    if (lastJob?.jobId === job.id && job.status !== "transcribing") {
      useDictationSessionStore.setState({ lastJob: null });
    }
    const own = useOwnDictationJobsStore.getState().jobs[job.id];
    if (!own || settledInTab.has(job.id) || delivering.has(job.id)) continue;
    if (!markersHeldInTab.has(job.id) && draftHoldsMarker(own, job.id)) {
      markersHeldInTab.add(job.id);
    }
    // Transcribing again after a failure: a retry from here, another tab or the list.
    if (job.status === "transcribing") clearFailureNotice(job.id);
    if (job.status === "failed") {
      closeStoppedReviewer(job.id);
      const attempt = job.completedAt ?? job.createdAt;
      const previous = seenFailedAttempts.get(job.id);
      const newAttempt = previous !== attempt;
      seenFailedAttempts.set(job.id, attempt);
      // News for the widget when it happened now: this tab saw the job transcribe, or saw an
      // earlier attempt fail (a retry). A failure first met after a reload is old news.
      if (newAttempt && !own.handled && (previous !== undefined || watched.has(job.id))) {
        announceFailed(job.id, own);
      }
      if (own.mode === "clipboard" && !own.handled && newAttempt) {
        reportError("Transcription failed", job.failure);
      }
      continue;
    }
    if (job.status !== "completed") continue;
    delivering.add(job.id);
    void deliverCompletedJob(job, own).finally(() => delivering.delete(job.id));
  }
}
