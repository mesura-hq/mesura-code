import { describe, expect, it } from "vite-plus/test";

import { liveCaptureFault, measureLiveCaptureGaps } from "./liveCaptureGaps";

const FRAME_MS = 100;

/** Captures `frames` frames, each losing `lostMs(frame)` before it and arriving `lateMs(frame)` late. */
function capture(
  frames: number,
  { lostMs = () => 0, lateMs = () => 0, edgeMs = 0 }: CaptureOptions = {},
) {
  let lost = 0;
  const lagsMs = Array.from({ length: frames }, (_, frame) => {
    lost += lostMs(frame);
    return lost + lateMs(frame);
  });
  const capturedMs = frames * FRAME_MS;
  const durationMs = capturedMs + lost + edgeMs;
  const gaps = measureLiveCaptureGaps(lagsMs, capturedMs, durationMs);
  return { gaps, fault: liveCaptureFault(gaps, durationMs) };
}

interface CaptureOptions {
  readonly lostMs?: (frame: number) => number;
  readonly lateMs?: (frame: number) => number;
  readonly edgeMs?: number;
}

const NINE_MINUTES = 5_400;
const at = (target: number, ms: number) => (frame: number) => (frame === target ? ms : 0);

describe("live capture gaps", () => {
  it("accepts the crumbs a phone loses over nine minutes", () => {
    const { gaps, fault } = capture(NINE_MINUTES, {
      lostMs: (frame) => (frame % 25 === 24 ? 10 : 0),
    });
    expect(gaps.scatteredMs).toBe(2_160);
    expect(gaps.longestGapMs).toBe(10);
    expect(fault).toBeNull();
  });

  it("refuses a stretch lost in one place, however long the recording", () => {
    expect(capture(NINE_MINUTES, { lostMs: at(3_000, 500) }).fault).toBe("gap");
  });

  it("counts losses close together as one stretch", () => {
    const lostMs = (frame: number) => (frame >= 50 && frame < 55 ? 80 : 0);
    expect(capture(600, { lostMs }).fault).toBe("gap");
  });

  it("finds a stretch behind frames that arrive late", () => {
    const { gaps, fault } = capture(600, {
      lostMs: at(300, 500),
      lateMs: (frame) => (frame % 7) * 15,
    });
    expect(gaps.longestGapMs).toBeGreaterThanOrEqual(500);
    expect(fault).toBe("gap");
  });

  it("finds a stretch that also shortened the capture delay", () => {
    const { gaps, fault } = capture(NINE_MINUTES, {
      lostMs: (frame) => (frame === 3_000 ? 500 : 0) + (frame % 25 === 24 ? 10 : 0),
      lateMs: (frame) => (frame < 3_000 ? 260 : 0),
    });
    expect(gaps.longestGapMs).toBeLessThan(300);
    expect(fault).toBe("edge");
  });

  it("does not take a stall that catches up for a loss", () => {
    const lateMs = (frame: number) => (frame >= 100 && frame < 120 ? (120 - frame) * 100 : 0);
    expect(capture(600, { lateMs })).toEqual({
      gaps: { longestGapMs: 0, scatteredMs: 0, edgeMs: 0 },
      fault: null,
    });
  });

  it.each([1_000, -1_000])("refuses %d ms at the edges, also beside crumbs", (edgeMs) => {
    const lostMs = (frame: number) => (frame % 25 === 24 ? 10 : 0);
    expect(capture(NINE_MINUTES, { lostMs, edgeMs }).fault).toBe("edge");
  });

  it("refuses crumbs past the share that was tested", () => {
    expect(capture(NINE_MINUTES, { lostMs: () => 3 }).fault).toBe("scattered");
  });

  it("refuses a recording live capture never heard", () => {
    expect(capture(0, { edgeMs: 2_000 }).fault).toBe("edge");
  });
});
