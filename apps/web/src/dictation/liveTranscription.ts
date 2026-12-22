import { getEnvironmentSpeechStreamUrl } from "@t3tools/client-runtime/voice-input";
import {
  DICTATION_LIVE_PATH,
  DICTATION_LIVE_SAMPLE_RATE,
  type DictationLiveCommand,
  DictationLiveEvent,
  type DictationStartInput,
  type EnvironmentId,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { randomUUID } from "~/lib/utils";
import { runEnvironmentSpeech } from "~/speech/runEnvironmentSpeech";
import { readPreparedConnection } from "~/state/session";
import workletUrl from "./dictationPcmWorklet.ts?worker&url";
import {
  type LiveTranscript,
  useLiveDictationPreference,
  useLiveTranscriptStore,
} from "./liveTranscriptStore";

/** What the server job needs to use a recording's live text. */
export type LiveRecordingReference = NonNullable<DictationStartInput["live"]>;

export interface LiveTranscription {
  readonly pause: () => void;
  readonly resume: () => void;
  /** Sends the last audio. `undefined` when this recording has no live text to use. */
  readonly finish: () => Promise<LiveRecordingReference | undefined>;
  readonly discard: () => void;
}

const MAX_RECONNECT_DELAY_MS = 4_000;
/** The server acknowledges every second of audio; silence this long means the socket is dead. */
const ACKNOWLEDGE_TIMEOUT_MS = 6_000;
const FLUSH_TIMEOUT_MS = 500;
/** How long the tail may take to reach the server after the recording stops. */
const DRAIN_TIMEOUT_MS = 60_000;
/** Audio held for a lost connection, about 29 MB; past it the recording is transcribed whole. */
const MAX_HELD_SAMPLES = 10 * 60 * DICTATION_LIVE_SAMPLE_RATE;

const decodeEvent = Schema.decodeUnknownOption(Schema.fromJsonString(DictationLiveEvent));

const joinText = (left: string, parts: ReadonlyArray<string>) =>
  [left, ...parts].filter((part) => part.length > 0).join(" ");

async function openLiveSocket(environmentId: EnvironmentId): Promise<WebSocket> {
  const prepared = readPreparedConnection(environmentId);
  if (!prepared) throw new Error("The environment is not connected.");
  const url = new URL(await runEnvironmentSpeech(getEnvironmentSpeechStreamUrl(prepared)));
  url.pathname = DICTATION_LIVE_PATH;
  const socket = new WebSocket(url);
  socket.binaryType = "arraybuffer";
  return socket;
}

/**
 * Streams one recording to the server and mirrors its text into `useLiveTranscriptStore`. It holds
 * every frame until the server acknowledges it, so a lost connection resumes where it stopped.
 * `MediaRecorder` keeps the whole recording apart from this: any failure here only ends live text.
 */
export function startLiveTranscription(
  environmentId: EnvironmentId,
  stream: MediaStream,
): LiveTranscription | null {
  if (!useLiveDictationPreference.getState().enabled) return null;
  const sessionId = randomUUID();
  let context: AudioContext | null = null;
  let node: AudioWorkletNode | null = null;
  let flushed: (() => void) | null = null;
  let socket: WebSocket | null = null;
  let ready = false;
  let ended = false;
  let finishing = false;
  let recordedSamples = 0;
  let acknowledgedSamples = 0;
  let held: { readonly start: number; readonly frame: Int16Array<ArrayBuffer> }[] = [];
  let reconnectDelayMs = 250;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let watchdog: ReturnType<typeof setTimeout> | null = null;

  const show = (change: Partial<LiveTranscript>) => {
    const { transcript } = useLiveTranscriptStore.getState();
    // A newer recording owns the store.
    if (transcript === null || transcript !== shown) return;
    shown = { ...transcript, ...change };
    useLiveTranscriptStore.setState({ transcript: shown });
  };
  let shown: LiveTranscript = {
    confirmed: "",
    provisional: "",
    phase: "connecting",
    reason: null,
  };
  useLiveTranscriptStore.setState({ transcript: shown, jobId: null });

  const releaseAudio = () => {
    node?.disconnect();
    node?.port.close();
    node = null;
    void context?.close().catch(() => undefined);
    context = null;
  };

  const end = (phase: "unavailable" | "finished", reason: string | null = null) => {
    if (ended) return;
    ended = true;
    releaseAudio();
    held = [];
    if (reconnectTimer !== null) clearTimeout(reconnectTimer);
    if (watchdog !== null) clearTimeout(watchdog);
    window.removeEventListener("online", reconnectNow);
    socket?.close();
    socket = null;
    show({ phase, reason });
  };

  const send = (command: DictationLiveCommand) => socket?.send(JSON.stringify(command));

  const acknowledge = (receivedSamples: number) => {
    acknowledgedSamples = receivedSamples;
    held = held.filter(({ start, frame }) => start + frame.length > receivedSamples);
    if (watchdog !== null) clearTimeout(watchdog);
    watchdog = null;
    if (held.length > 0) watchForAcknowledgement();
  };

  function watchForAcknowledgement() {
    if (watchdog !== null || !ready) return;
    watchdog = setTimeout(() => {
      watchdog = null;
      dropSocket();
    }, ACKNOWLEDGE_TIMEOUT_MS);
  }

  function dropSocket() {
    const dropped = socket;
    socket = null;
    ready = false;
    dropped?.close();
    if (ended) return;
    show({ phase: "reconnecting" });
    if (reconnectTimer !== null) clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(connect, reconnectDelayMs);
    reconnectDelayMs = Math.min(MAX_RECONNECT_DELAY_MS, reconnectDelayMs * 2);
  }

  function reconnectNow() {
    if (ended || ready) return;
    if (reconnectTimer !== null) clearTimeout(reconnectTimer);
    reconnectDelayMs = 250;
    connect();
  }

  const onEvent = (raw: unknown) => {
    const event = Option.getOrNull(decodeEvent(raw));
    if (event === null || ended) return;
    if (event.type === "ready") {
      // The server lost audio this tab no longer holds, so its text would have a hole.
      if (event.receivedSamples < acknowledgedSamples) {
        end("unavailable", "The server restarted during the recording.");
        return;
      }
      ready = true;
      reconnectDelayMs = 250;
      acknowledge(event.receivedSamples);
      show({ confirmed: joinText("", event.confirmed) });
      for (const { frame } of held) socket?.send(frame);
      if (finishing) send({ type: "finish", samples: recordedSamples });
      return;
    }
    if (event.type === "update") {
      acknowledge(event.receivedSamples);
      show({
        phase: event.status,
        provisional: event.provisional,
        ...(event.confirmed.length > 0
          ? { confirmed: joinText(shown.confirmed, event.confirmed) }
          : {}),
      });
      return;
    }
    if (event.type === "finished") end("finished");
    else end("unavailable", event.reason);
  };

  function connect() {
    reconnectTimer = null;
    void openLiveSocket(environmentId).then(
      (opened) => {
        if (ended) {
          opened.close();
          return;
        }
        socket = opened;
        opened.addEventListener("open", () => send({ type: "start", sessionId }));
        opened.addEventListener("message", ({ data }) => {
          if (opened === socket) onEvent(data);
        });
        opened.addEventListener("close", () => {
          if (opened === socket) dropSocket();
        });
      },
      () => dropSocket(),
    );
  }

  const onFrame = (frame: Int16Array<ArrayBuffer>) => {
    if (ended) return;
    held.push({ start: recordedSamples, frame });
    recordedSamples += frame.length;
    if (recordedSamples - acknowledgedSamples > MAX_HELD_SAMPLES) {
      end("unavailable", "The connection was lost for too long.");
      return;
    }
    if (!ready) return;
    socket?.send(frame);
    watchForAcknowledgement();
  };

  const captureAudio = async () => {
    const opened = new AudioContext({ sampleRate: DICTATION_LIVE_SAMPLE_RATE });
    context = opened;
    await opened.audioWorklet.addModule(workletUrl);
    if (ended) return;
    const worklet = new AudioWorkletNode(opened, "mesura-dictation-pcm");
    node = worklet;
    worklet.port.onmessage = ({ data }: MessageEvent<Int16Array<ArrayBuffer> | "flushed">) => {
      if (data === "flushed") flushed?.();
      else onFrame(data);
    };
    opened.createMediaStreamSource(stream).connect(worklet);
    // The processor emits silence; the connection keeps the graph running.
    worklet.connect(opened.destination);
    await opened.resume();
  };

  const post = (message: "pause" | "resume" | "flush") => {
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- AudioWorklet MessagePorts do not accept a target origin
    node?.port.postMessage(message);
  };

  window.addEventListener("online", reconnectNow);
  captureAudio().then(connect, () =>
    end("unavailable", "This browser cannot stream the microphone."),
  );

  return {
    pause: () => post("pause"),
    resume: () => post("resume"),
    finish: async () => {
      if (ended || node === null) {
        end("unavailable", "The recording was too short for live text.");
        return undefined;
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, FLUSH_TIMEOUT_MS);
        flushed = () => {
          clearTimeout(timer);
          resolve();
        };
        post("flush");
      });
      releaseAudio();
      finishing = true;
      if (ready) send({ type: "finish", samples: recordedSamples });
      setTimeout(() => end("finished"), DRAIN_TIMEOUT_MS);
      return recordedSamples > 0 && !ended ? { sessionId, samples: recordedSamples } : undefined;
    },
    discard: () => {
      if (ready) send({ type: "cancel" });
      end("finished");
      if (useLiveTranscriptStore.getState().transcript === shown) {
        useLiveTranscriptStore.setState({ transcript: null });
      }
    },
  };
}
