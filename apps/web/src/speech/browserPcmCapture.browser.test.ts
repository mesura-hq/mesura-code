import { expect, it, vi } from "vite-plus/test";
import { createBrowserPcmCapture } from "./browserPcmCapture";
import { requestMicrophone } from "./requestMicrophone";
import { fakeTimers, stubGlobal } from "../../test/render";
import {
  claimMicrophone,
  microphoneBlocker,
  resetMicrophoneClaimForTest,
} from "../voice/microphoneClaim";

it("records from the chosen microphone, cancels an unanswered prompt, and stops a late stream", async () => {
  let grantPermission!: (media: MediaStream) => void;
  const permission = new Promise<MediaStream>((resolve) => {
    grantPermission = resolve;
  });
  using microphone = vi.spyOn(navigator.mediaDevices, "getUserMedia").mockReturnValue(permission);
  const capture = createBrowserPcmCapture(
    {
      getMicrophoneId: async () => "blue-yeti",
      onLevel: vi.fn(),
      onError: vi.fn(),
    },
    async () => ({ locale: "en", transcribe: async () => "" }),
  );
  const abort = new AbortController();
  await capture.transcriber.prepare({ signal: abort.signal });
  const rejected = vi.fn();
  const preparing = capture.recorder.prepareToRecordAsync(abort.signal).catch(rejected);
  await vi.waitFor(() =>
    expect(microphone).toHaveBeenCalledExactlyOnceWith({
      audio: { deviceId: { exact: "blue-yeti" } },
    }),
  );
  abort.abort();
  const stop = vi.fn();
  try {
    await vi.waitFor(() => expect(rejected).toHaveBeenCalledWith(abort.signal.reason));
  } finally {
    grantPermission({ getTracks: () => [{ stop }] } as unknown as MediaStream);
    await preparing;
  }
  await vi.waitFor(() => expect(stop).toHaveBeenCalledOnce());
});

it("falls back to the system default when the saved microphone is gone, and reports other failures", async () => {
  const media = {} as MediaStream;
  using microphone = vi
    .spyOn(navigator.mediaDevices, "getUserMedia")
    .mockRejectedValueOnce(new DOMException("gone", "OverconstrainedError"))
    .mockResolvedValueOnce(media);
  await expect(requestMicrophone("blue-yeti")).resolves.toBe(media);
  expect(microphone).toHaveBeenLastCalledWith({ audio: true });

  const denied = new DOMException("denied", "NotAllowedError");
  microphone.mockRejectedValueOnce(denied);
  await expect(requestMicrophone("blue-yeti")).rejects.toBe(denied);
  expect(microphone).toHaveBeenCalledTimes(3);
});

it("takes the shared microphone claim while capturing and gives it back on failure", async () => {
  resetMicrophoneClaimForTest();
  const capture = createBrowserPcmCapture(
    {
      getMicrophoneId: async () => "",
      onLevel: vi.fn(),
      onError: vi.fn(),
    },
    async () => ({ locale: "en", transcribe: async () => "" }),
  );
  await capture.transcriber.prepare({ signal: new AbortController().signal });

  const call = claimMicrophone("call");
  await expect(capture.recorder.prepareToRecordAsync()).rejects.toThrow(
    "Dictation is unavailable during a voice call",
  );
  call!();

  const denied = new DOMException("denied", "NotAllowedError");
  using _microphone = vi.spyOn(navigator.mediaDevices, "getUserMedia").mockRejectedValue(denied);
  const preparing = capture.recorder.prepareToRecordAsync();
  expect(microphoneBlocker("dictation")).toBe("Dictation is unavailable during voice input");
  await expect(preparing).rejects.toBe(denied);
  expect(microphoneBlocker("dictation")).toBeNull();
});

it("keeps the claim until a cancelled saved-device request settles, and opens no default after", async () => {
  resetMicrophoneClaimForTest();
  let failRequest!: (error: unknown) => void;
  const request = new Promise<MediaStream>((_resolve, reject) => {
    failRequest = reject;
  });
  using microphone = vi.spyOn(navigator.mediaDevices, "getUserMedia").mockReturnValue(request);
  const capture = createBrowserPcmCapture(
    {
      getMicrophoneId: async () => "blue-yeti",
      onLevel: vi.fn(),
      onError: vi.fn(),
    },
    async () => ({ locale: "en", transcribe: async () => "" }),
  );
  const abort = new AbortController();
  await capture.transcriber.prepare({ signal: abort.signal });
  const preparing = capture.recorder.prepareToRecordAsync();
  await vi.waitFor(() => expect(microphone).toHaveBeenCalledOnce());
  abort.abort();
  await expect(preparing).rejects.toBe(abort.signal.reason);
  // Another recorder stays blocked while the browser still resolves the old request.
  expect(microphoneBlocker("dictation")).toBe("Dictation is unavailable during voice input");

  failRequest(new DOMException("gone", "NotFoundError"));
  await vi.waitFor(() => expect(microphoneBlocker("dictation")).toBeNull());
  expect(microphone).toHaveBeenCalledOnce();
});

async function recordingMicrophone(
  setup: {
    muted?: boolean;
    onWorkletLoad?: (track: EventTarget & { muted: boolean }) => void;
  } = {},
) {
  const resources = new DisposableStack();
  const track = Object.assign(new EventTarget(), {
    stop: vi.fn(),
    muted: setup.muted ?? false,
    readyState: "live",
  });
  let context: (EventTarget & { state: AudioContextState }) | undefined;
  type Port = {
    onmessage?: (event: { data: Float32Array | "stopped" }) => void;
    postMessage: (message: string) => void;
    close: () => void;
  };
  let port: Port | undefined;
  resources.use(
    stubGlobal(
      "AudioContext",
      class extends EventTarget {
        state: AudioContextState = "suspended";
        audioWorklet = { addModule: async () => setup.onWorkletLoad?.(track) };
        constructor() {
          super();
          context = this;
        }
        createMediaStreamSource() {
          return { connect() {} };
        }
        resume = async () => {
          this.state = "running";
          this.dispatchEvent(new Event("statechange"));
        };
        close = async () => {};
      },
    ),
  );
  resources.use(
    stubGlobal(
      "AudioWorkletNode",
      class {
        port: Port = {
          postMessage: (message) => {
            if (message === "stop") this.port.onmessage?.({ data: "stopped" });
          },
          close() {},
        };
        constructor() {
          port = this.port;
        }
        connect() {}
        disconnect() {}
      },
    ),
  );
  resources.use(
    vi
      .spyOn(navigator.mediaDevices, "getUserMedia")
      .mockResolvedValue({ getTracks: () => [track] } as unknown as MediaStream),
  );
  const onError = vi.fn();
  const capture = createBrowserPcmCapture(
    { getMicrophoneId: async () => "default", onLevel: vi.fn(), onError },
    async () => ({ locale: "en", transcribe: async () => "" }),
  );
  const abort = new AbortController();
  resources.use(fakeTimers());
  await capture.transcriber.prepare({ signal: abort.signal });
  await capture.recorder.prepareToRecordAsync(abort.signal);
  capture.recorder.record();
  resources.defer(() => capture.cancelRecording());
  return {
    track,
    context: context!,
    onError,
    cancel: capture.cancelRecording,
    recorder: capture.recorder,
    speak: (samples: number) => port!.onmessage?.({ data: new Float32Array(samples) }),
    [Symbol.dispose]: () => resources.dispose(),
  };
}

it("reports a failure when the microphone track mutes mid-recording", async () => {
  using microphone = await recordingMicrophone();
  microphone.track.dispatchEvent(new Event("mute"));
  expect(microphone.onError).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1_000);
  expect(microphone.onError).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ code: "microphone-disconnected" }),
  );
});

it.each([
  ["is already muted when the stream arrives", { muted: true }],
  [
    "mutes while the worklet module loads",
    {
      onWorkletLoad: (track: EventTarget & { muted: boolean }) => {
        track.muted = true;
        track.dispatchEvent(new Event("mute"));
      },
    },
  ],
])("reports a failure when the microphone track %s", async (_, setup) => {
  using microphone = await recordingMicrophone(setup);
  vi.advanceTimersByTime(1_000);
  expect(microphone.onError).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ code: "microphone-disconnected" }),
  );
});

it("keeps speech from both sides of a brief mute, and reports a track that ends at once", async () => {
  using microphone = await recordingMicrophone();
  microphone.speak(1_600);
  microphone.track.dispatchEvent(new Event("mute"));
  microphone.track.dispatchEvent(new Event("unmute"));
  vi.advanceTimersByTime(5_000);
  microphone.speak(800);
  expect(microphone.onError).not.toHaveBeenCalled();
  await microphone.recorder.stop();
  const saved = await fetch(microphone.recorder.uri!).then((response) => response.arrayBuffer());
  expect(saved.byteLength).toBe(2_400 * Float32Array.BYTES_PER_ELEMENT);

  using ending = await recordingMicrophone();
  ending.track.dispatchEvent(new Event("ended"));
  expect(ending.onError).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ code: "microphone-disconnected" }),
  );
});

it("reports a failure when the audio context stops running mid-recording", async () => {
  using microphone = await recordingMicrophone();
  microphone.context.state = "suspended";
  microphone.context.dispatchEvent(new Event("statechange"));
  await vi.waitFor(() => expect(microphone.onError).toHaveBeenCalled());
});

it("stays quiet when its own cleanup closes the audio context", async () => {
  using microphone = await recordingMicrophone();
  microphone.cancel();
  microphone.context.state = "closed";
  microphone.context.dispatchEvent(new Event("statechange"));
  expect(microphone.onError).not.toHaveBeenCalled();
});
