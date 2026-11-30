import { msg } from "gt-react";

import type { ClipboardTarget } from "~/hooks/useCopyToClipboard";
import { recordedDictationMs, type DictationRecordingSession } from "./dictationSessionStore";

/** A finished transcription copied from the list or after a dictation without a field. */
export const TRANSCRIPTION_CLIPBOARD_TARGET: ClipboardTarget = {
  target: "transcription",
  unavailableMessage: msg("Clipboard API is unavailable while copying the transcription."),
  failureMessage: msg("Failed to copy the transcription to the clipboard."),
};

/** A recording in this window is running or paused; the strip goes away once it stops. */
export type DictationRecordingPhase = "recording" | "paused";

export function dictationRecordingPhase(
  session: DictationRecordingSession,
): DictationRecordingPhase {
  return session.runningSince === null ? "paused" : "recording";
}

/** The time recorded up to the last microphone sample, as the strip shows it. */
export function dictationRecordedElapsedMs(session: DictationRecordingSession): number {
  return Math.floor(recordedDictationMs(session, session.sampledAt));
}

/** Recorded time as `mm:ss`. */
export function formatDictationElapsed(elapsedMs: number): string {
  const totalSeconds = Math.floor(elapsedMs / 1000);
  return `${Math.floor(totalSeconds / 60)
    .toString()
    .padStart(2, "0")}:${(totalSeconds % 60).toString().padStart(2, "0")}`;
}

export function dictationPhaseLabel(phase: DictationRecordingPhase): string {
  return phase === "recording" ? "Recording" : "Paused";
}

export function shouldAnimateDictationWaveform(input: {
  readonly active: boolean;
  readonly reducedMotion: boolean;
  readonly phase: DictationRecordingPhase;
}): boolean {
  return input.active && !input.reducedMotion && input.phase === "recording";
}
