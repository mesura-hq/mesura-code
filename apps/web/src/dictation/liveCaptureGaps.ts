/** Words survive audio lost in crumbs, but not a stretch this long lost in one place. */
const MAX_GAP_MS = 300;
/** Ten frames, a second of audio: losses this close together are one gap. */
const GAP_FRAMES = 10;
/** Transcripts of audio that lost this share in crumbs matched those of the whole audio. */
const MAX_SCATTERED_SHARE = 0.02;

export interface LiveCaptureGaps {
  /** The most audio lost within one second of captured audio. */
  readonly longestGapMs: number;
  /** All the audio lost between the first frame and the last. */
  readonly scatteredMs: number;
  /**
   * What is missing before the first frame, after the last, or around a pause. Negative when live
   * capture ran longer than the recorder.
   */
  readonly edgeMs: number;
}

/**
 * Finds where live capture lost audio. `lagsMs` holds, per frame, how far the audio captured so far
 * trails the clock. A late frame trails too, but only until the next punctual one; lost audio never
 * comes back. So the loss up to a frame is the smallest lag from that frame on.
 */
export function measureLiveCaptureGaps(
  lagsMs: ReadonlyArray<number>,
  capturedMs: number,
  durationMs: number,
): LiveCaptureGaps {
  const lostMs = [...lagsMs];
  for (let index = lostMs.length - 2; index >= 0; index -= 1) {
    lostMs[index] = Math.min(lostMs[index]!, lostMs[index + 1]!);
  }
  let longestGapMs = 0;
  for (let index = 1; index < lostMs.length; index += 1) {
    const gapMs = lostMs[index]! - lostMs[Math.max(0, index - GAP_FRAMES)]!;
    longestGapMs = Math.max(longestGapMs, gapMs);
  }
  const scatteredMs = lostMs.length > 0 ? lostMs.at(-1)! - lostMs[0]! : 0;
  return { longestGapMs, scatteredMs, edgeMs: durationMs - capturedMs - scatteredMs };
}

/** Why the live text may lack words the recorder has, or `null` when it can be used. */
export function liveCaptureFault(
  { longestGapMs, scatteredMs, edgeMs }: LiveCaptureGaps,
  durationMs: number,
): "gap" | "edge" | "scattered" | null {
  if (longestGapMs > MAX_GAP_MS) return "gap";
  // A slow audio clock counts as crumbs; only a fast one makes live capture run long.
  const driftMs = edgeMs < 0 ? durationMs * 0.0005 : 0;
  // Together: when a stall also shortens the capture delay, part of its gap shows up as edge.
  if (longestGapMs + Math.abs(edgeMs) > MAX_GAP_MS + driftMs) return "edge";
  if (scatteredMs > MAX_GAP_MS + durationMs * MAX_SCATTERED_SHARE) return "scattered";
  return null;
}
