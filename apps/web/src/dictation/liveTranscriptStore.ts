import { create } from "zustand";

/**
 * The words of the recording in progress. `confirmed` never changes once shown; `provisional` may
 * until its pause. Apart from the session store, which changes ten times a second with the level.
 */
export type LiveTranscriptPhase =
  | "connecting"
  | "listening"
  /** Audio is kept, here or on the server, and catches up when the connection returns. */
  | "reconnecting"
  /** No live text for this recording; it is transcribed whole when it stops. */
  | "unavailable"
  | "finished";

export interface LiveTranscript {
  readonly confirmed: string;
  readonly provisional: string;
  readonly phase: LiveTranscriptPhase;
  readonly reason: string | null;
}

interface LiveTranscriptState {
  /** The recording in progress. */
  readonly transcript: LiveTranscript | null;
  /** Stopped recordings by job: a marker holds its words until the job fills it. */
  readonly stopped: Readonly<Record<string, LiveTranscript>>;
  /**
   * `composerTargetKey` of the composer on screen that a recording stopped now writes into. `null`
   * when none is (another thread is open, or a question card has focus): the strip shows the words.
   */
  readonly draftKey: string | null;
}

export const useLiveTranscriptStore = create<LiveTranscriptState>(() => ({
  transcript: null,
  stopped: {},
  draftKey: null,
}));

export function keepStoppedTranscript(jobId: string, transcript: LiveTranscript): void {
  useLiveTranscriptStore.setState(({ stopped }) => ({
    stopped: { ...stopped, [jobId]: transcript },
  }));
}

/** The job is over: its text landed or the user discarded it. A mode change may still need it. */
export function forgetStoppedTranscript(jobId: string): void {
  useLiveTranscriptStore.setState(({ stopped }) => {
    if (!(jobId in stopped)) return {};
    const { [jobId]: _forgotten, ...others } = stopped;
    return { stopped: others };
  });
}

/** Whether the recording's words show in this draft's text box, at the place they will land. */
export function useLiveTranscriptInDraft(draftKey: string | undefined): boolean {
  return useLiveTranscriptStore(
    (state) => state.transcript !== null && state.draftKey === draftKey,
  );
}

const PREFERENCE_KEY = "mesura:live-dictation";

function readPreference(): boolean {
  try {
    return window.localStorage.getItem(PREFERENCE_KEY) !== "off";
  } catch {
    return true;
  }
}

/** Whether this device shows words while recording (Settings → Dictation). */
export const useLiveDictationPreference = create<{ readonly enabled: boolean }>(() => ({
  enabled: typeof window === "undefined" ? true : readPreference(),
}));

export function setLiveDictationEnabled(enabled: boolean): void {
  useLiveDictationPreference.setState({ enabled });
  try {
    window.localStorage.setItem(PREFERENCE_KEY, enabled ? "on" : "off");
  } catch {
    // The choice then lasts until this window closes.
  }
}
