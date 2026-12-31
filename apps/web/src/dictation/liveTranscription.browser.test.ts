import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { DICTATION_LIVE_SAMPLE_RATE } from "@t3tools/contracts/dictation";
import { expect, it, vi } from "vite-plus/test";

import type { DictationPcmFrame } from "./dictationPcmWorklet";
import { type LiveCapture, startLiveTranscription } from "./liveTranscription";
import { setLiveDictationEnabled } from "./liveTranscriptStore";

const environmentId = EnvironmentId.make("environment-live");
const FRAME_MS = 100;

/** Live capture on a scripted worklet, with no server: the reference does not need one. */
async function setup() {
  setLiveDictationEnabled(true);
  const port = {
    onmessage: null as ((event: { data: DictationPcmFrame | "flushed" }) => void) | null,
    postMessage: (message: string) => {
      if (message === "flush") port.onmessage?.({ data: "flushed" });
    },
    close: () => undefined,
  };
  const started = Promise.withResolvers<void>();
  class ScriptedWorkletNode {
    readonly port = port;
    connect() {}
    disconnect() {}
  }
  const worklet = vi
    .spyOn(globalThis, "AudioWorkletNode")
    .mockImplementation(ScriptedWorkletNode as never);
  const context = {
    createMediaStreamSource: () => ({ connect: () => undefined, disconnect: () => undefined }),
    destination: null,
    resume: async () => started.resolve(),
  };
  const capture: LiveCapture = {
    ready: Promise.resolve(context as unknown as AudioContext),
    close: () => undefined,
  };
  const live = startLiveTranscription(environmentId, new MediaStream(), capture);
  await started.promise;
  let clockMs = 0;
  return {
    live,
    hear: (frames: number, lostMs = 0) => {
      clockMs += lostMs;
      for (let frame = 0; frame < frames; frame += 1) {
        clockMs += FRAME_MS;
        const samples = new Int16Array((DICTATION_LIVE_SAMPLE_RATE * FRAME_MS) / 1_000);
        port.onmessage?.({ data: { samples, recordingMs: clockMs } });
      }
    },
    finish: () => live.finish(clockMs),
    [Symbol.dispose]: () => {
      live.discard();
      worklet.mockRestore();
    },
  };
}

it("offers the live text of a recording that lost audio in crumbs", async () => {
  using recording = await setup();
  for (let second = 0; second < 60; second += 1) recording.hear(10, 15);
  expect(await recording.finish()).toMatchObject({ samples: 60 * DICTATION_LIVE_SAMPLE_RATE });
});

it("refuses the live text of a recording with a hole", async () => {
  using recording = await setup();
  recording.hear(100);
  recording.hear(100, 700);
  expect(await recording.finish()).toBeUndefined();
});

it("refuses the live text when the clock was set back during the recording", async () => {
  using recording = await setup();
  recording.hear(100);
  using _clock = vi.spyOn(Date, "now").mockReturnValue(0);
  expect(await recording.finish()).toBeUndefined();
});

it("offers nothing once the user turned live text off", async () => {
  using recording = await setup();
  recording.hear(100);
  setLiveDictationEnabled(false);
  expect(await recording.finish()).toBeUndefined();
});

it("offers nothing when live capture heard nothing, however short the recording", async () => {
  using recording = await setup();
  expect(await recording.finish()).toBeUndefined();
});
