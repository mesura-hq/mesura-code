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

export const useLiveTranscriptStore = create<{ readonly transcript: LiveTranscript | null }>(
  () => ({ transcript: null }),
);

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
