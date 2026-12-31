import { listAudioInputs, updateMicrophoneOrder } from "../speech/browserMicrophones";
import { rememberMicrophones } from "../speech/microphoneOrder";
import { microphoneCandidates } from "./microphoneCandidates";
import { explainMicrophoneWait } from "./microphoneWait";

/**
 * Records dictation audio with one `MediaRecorder` per recording: opus in WebM where available
 * (MP4 otherwise), at 32 kbps so 45 minutes stay far under OpenAI's 25 MB limit, plus an
 * `AnalyserNode` for the waveform level. Tests install a fake `DictationMediaBackend`.
 */
export interface DictationLevelMeter {
  /** The current input level, 0-1. */
  readonly read: () => number;
  readonly close: () => void;
}

export interface DictationMediaBackend {
  /**
   * The device ids to try from Settings → Voice → Microphone, ending with `""` for the system
   * default, and whether the browser still hid device ids when it listed them.
   */
  readonly chooseMicrophones: () => Promise<{
    readonly candidates: ReadonlyArray<string>;
    readonly idsHidden: boolean;
  }>;
  /** Opens exactly `microphoneId`, or the system default for `""`. */
  readonly openMicrophone: (microphoneId: string) => Promise<MediaStream>;
  readonly isTypeSupported: (mimeType: string) => boolean;
  readonly createMediaRecorder: (
    stream: MediaStream,
    options: MediaRecorderOptions,
  ) => MediaRecorder;
  readonly createLevelMeter: (stream: MediaStream) => DictationLevelMeter;
}

export interface DictationAudio {
  readonly blob: Blob;
  readonly mimeType: string;
}

export interface DictationRecording {
  /** The open microphone, for the live transcription that listens beside the recorder. */
  readonly stream: MediaStream;
  readonly pause: () => void;
  readonly resume: () => void;
  /** Stops the microphone and resolves the whole recording as one file. */
  readonly stop: () => Promise<DictationAudio>;
  /** Stops the microphone and drops what was recorded. */
  readonly discard: () => void;
  readonly readLevel: () => number;
}

const PREFERRED_MIME_TYPES = ["audio/webm;codecs=opus", "audio/mp4"] as const;
const AUDIO_BITS_PER_SECOND = 32_000;
const CHUNK_INTERVAL_MS = 1_000;

/** Recordings stop by themselves here; at 32 kbps that is about 11 MB. */
export const DICTATION_MAX_RECORDING_MS = 45 * 60 * 1000;

function createBrowserLevelMeter(stream: MediaStream): DictationLevelMeter {
  const AudioContextClass = globalThis.AudioContext;
  if (!AudioContextClass) return { read: () => 0, close: () => undefined };
  const context = new AudioContextClass();
  const analyser = context.createAnalyser();
  analyser.fftSize = 512;
  context.createMediaStreamSource(stream).connect(analyser);
  const samples = new Float32Array(analyser.fftSize);
  return {
    read: () => {
      analyser.getFloatTimeDomainData(samples);
      let sum = 0;
      for (const sample of samples) sum += sample * sample;
      // Speech RMS sits around 0.05-0.2; scale it into the waveform's 0-1 range.
      return Math.min(1, Math.sqrt(sum / samples.length) * 4);
    },
    close: () => {
      void context.close().catch(() => undefined);
    },
  };
}

const browserBackend: DictationMediaBackend = {
  chooseMicrophones: async () => {
    // Rejects where the browser has no media devices, such as plain HTTP.
    const devices = await listAudioInputs().catch(() => []);
    const order = updateMicrophoneOrder((saved) => rememberMicrophones(saved, devices));
    return {
      candidates: microphoneCandidates(order, devices),
      idsHidden: devices.every((device) => !device.deviceId),
    };
  },
  openMicrophone: (microphoneId) =>
    navigator.mediaDevices.getUserMedia({
      audio: microphoneId ? { deviceId: { exact: microphoneId } } : true,
    }),
  isTypeSupported: (mimeType) =>
    typeof MediaRecorder !== "undefined" && MediaRecorder.isTypeSupported(mimeType),
  createMediaRecorder: (stream, options) => new MediaRecorder(stream, options),
  createLevelMeter: createBrowserLevelMeter,
};

let backendOverride: DictationMediaBackend | null = null;

/** Replaces the browser media APIs; `null` restores them. */
export function setDictationMediaBackend(backend: DictationMediaBackend | null): void {
  backendOverride = backend;
}

const isMissingDevice = (error: unknown) =>
  typeof error === "object" &&
  error !== null &&
  "name" in error &&
  (error.name === "NotFoundError" || error.name === "OverconstrainedError");

const stopTracks = (stream: MediaStream) => {
  for (const track of stream.getTracks()) track.stop();
};

/**
 * The first of `ids` that opens, in order. A missing device moves on; any other error ends the
 * search and is thrown.
 */
async function openFirstMicrophone(
  backend: DictationMediaBackend,
  ids: ReadonlyArray<string>,
): Promise<{ readonly id: string; readonly stream: MediaStream } | null> {
  for (const id of ids) {
    try {
      return { id, stream: await backend.openMicrophone(id) };
    } catch (error) {
      if (id === "" || !isMissingDevice(error)) throw error;
    }
  }
  return null;
}

/**
 * The first saved microphone that opens, else the system default. A denied permission stops the
 * search. When ids were hidden and the default answered, the browser may now show the saved
 * devices, and the first of them that opens replaces the default.
 */
async function openPreferredMicrophone(backend: DictationMediaBackend): Promise<MediaStream> {
  const first = await backend.chooseMicrophones();
  const opened = await openFirstMicrophone(backend, first.candidates);
  if (!opened) return backend.openMicrophone("");
  if (!first.idsHidden || opened.id !== "") return opened.stream;
  const revealed = await backend.chooseMicrophones().catch(() => null);
  if (!revealed || revealed.idsHidden) return opened.stream;
  const saved = revealed.candidates.filter((id) => id !== "");
  // The default already records: a failure here keeps it rather than failing the start.
  const better = await openFirstMicrophone(backend, saved).catch(() => null);
  if (!better) return opened.stream;
  stopTracks(opened.stream);
  return better.stream;
}

export async function openDictationRecording(): Promise<DictationRecording> {
  const backend = backendOverride ?? browserBackend;
  const stream = await explainMicrophoneWait(openPreferredMicrophone(backend));
  const mimeType =
    PREFERRED_MIME_TYPES.find((candidate) => backend.isTypeSupported(candidate)) ?? "";
  const chunks: Blob[] = [];
  let recorder: MediaRecorder;
  let meter: DictationLevelMeter | null = null;
  try {
    recorder = backend.createMediaRecorder(stream, {
      ...(mimeType ? { mimeType } : {}),
      audioBitsPerSecond: AUDIO_BITS_PER_SECOND,
    });
    meter = backend.createLevelMeter(stream);
    recorder.addEventListener("dataavailable", (event) => {
      if (event.data.size > 0) chunks.push(event.data);
    });
    recorder.start(CHUNK_INTERVAL_MS);
  } catch (cause) {
    // No handle reaches the caller, so nothing else would ever release the microphone.
    meter?.close();
    for (const track of stream.getTracks()) track.stop();
    throw cause;
  }
  const levelMeter = meter;

  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    levelMeter.close();
    for (const track of stream.getTracks()) track.stop();
  };

  return {
    stream,
    pause: () => {
      if (recorder.state === "recording") recorder.pause();
    },
    resume: () => {
      if (recorder.state === "paused") recorder.resume();
    },
    stop: () =>
      new Promise<DictationAudio>((resolve) => {
        const finish = () => {
          release();
          const type = recorder.mimeType || mimeType || "audio/webm";
          resolve({ blob: new Blob(chunks, { type }), mimeType: type });
        };
        if (recorder.state === "inactive") {
          finish();
          return;
        }
        recorder.addEventListener("stop", finish, { once: true });
        recorder.stop();
      }),
    discard: () => {
      chunks.length = 0;
      if (recorder.state !== "inactive") recorder.stop();
      release();
    },
    readLevel: () => (released ? 0 : levelMeter.read()),
  };
}
