import { getEnvironmentSpeechStreamUrl } from "@t3tools/client-runtime/voice-input";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  DICTATION_LIVE_PATH,
  DICTATION_LIVE_SAMPLE_RATE,
  type DictationLiveCommand,
  DictationLiveEvent,
  type DictationReview,
  type DictationStartInput,
} from "@t3tools/contracts/dictation";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { randomUUID } from "~/lib/utils";
import { reportClientFailure } from "~/observability/clientFailures";
import { runEnvironmentSpeech } from "~/speech/runEnvironmentSpeech";
import { readPreparedConnection } from "~/state/session";
import type { DictationPcmFrame } from "./dictationPcmWorklet";
import workletUrl from "./dictationPcmWorklet.ts?worker&url";
import { liveCaptureFault, measureLiveCaptureGaps } from "./liveCaptureGaps";
import {
  type LiveTranscript,
  keepStoppedTranscript,
  useLiveDictationPreference,
  useLiveTranscriptStore,
} from "./liveTranscriptStore";

/** What the server job needs to use a recording's live text. */
export type LiveRecordingReference = NonNullable<DictationStartInput["live"]>;

export interface LiveTranscription {
  readonly pause: () => void;
  readonly resume: () => void;
  /** The recording stopped into this job, whose marker holds the words from here on. */
  readonly keepFor: (jobId: string) => void;
  /**
   * Sends the last audio. `undefined` when this recording has no live text to use, which includes
   * live capture having missed words of the `durationMs` recorded.
   */
  readonly finish: (durationMs: number) => Promise<LiveRecordingReference | undefined>;
  readonly discard: () => void;
}

const MAX_RECONNECT_DELAY_MS = 4_000;
const MAX_CANCEL_DELAY_MS = 15_000;
/** The server acknowledges every second of audio; silence this long means the socket is dead. */
const ACKNOWLEDGE_TIMEOUT_MS = 6_000;
const FLUSH_TIMEOUT_MS = 500;
/** From dialling until the server answers `ready`. */
const CONNECT_TIMEOUT_MS = 10_000;
/** How long the tail may take to reach the server after the recording stops. */
const DRAIN_TIMEOUT_MS = 60_000;
/** Audio held for a lost connection, about 29 MB; past it the recording is transcribed whole. */
const MAX_HELD_SAMPLES = 10 * 60 * DICTATION_LIVE_SAMPLE_RATE;

/**
 * The worklet has only the wall clock, and a clock set back during the recording hides a hole. The
 * page also has a clock nobody sets.
 */
const MAX_CLOCK_STEP_MS = 100;
const wallClockOffsetMs = () => Date.now() - performance.now();

/** The server keeps an abandoned recording this long before it files its text. */
const CANCEL_RETRY_MS = 10 * 60_000;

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

export interface DictationReviewer {
  /** What the model says of `text`, which follows `before`; `null` when it could not be asked. */
  readonly review: (before: string, text: string) => Promise<DictationReview | null>;
  readonly close: () => void;
}

/** Longer than the server's own limits, for one that no longer answers. */
const REVIEW_DEADLINE_MS = 30_000;

/** One recording's line to the model that reads its words, on a socket of its own. */
export function openDictationReviewer(environmentId: EnvironmentId): DictationReviewer {
  const waiting = new Map<number, (review: DictationReview | null) => void>();
  let lastId = 0;
  const end = () => {
    for (const resolve of waiting.values()) resolve(null);
    waiting.clear();
  };
  const opening = openLiveSocket(environmentId).then(
    (socket) =>
      new Promise<WebSocket | null>((resolve) => {
        socket.addEventListener("open", () => resolve(socket));
        socket.addEventListener("close", () => {
          resolve(null);
          end();
        });
        socket.addEventListener("message", ({ data }) => {
          const event = Option.getOrNull(decodeEvent(data));
          if (event?.type !== "review") return;
          waiting.get(event.id)?.(event.review);
          waiting.delete(event.id);
        });
      }),
    () => null,
  );
  const review = async (before: string, text: string) => {
    const socket = await opening;
    if (socket?.readyState !== WebSocket.OPEN) return null;
    const id = (lastId += 1);
    const command: DictationLiveCommand = { type: "review", id, before, text };
    return await new Promise<DictationReview | null>((resolve) => {
      const giveUp = setTimeout(() => {
        waiting.delete(id);
        resolve(null);
      }, REVIEW_DEADLINE_MS);
      waiting.set(id, (answer) => {
        clearTimeout(giveUp);
        resolve(answer);
      });
      socket.send(JSON.stringify(command));
    });
  };
  // Empty: only starts the model, which takes a few seconds.
  void review("", "");
  return { review, close: () => void opening.then((socket) => socket?.close()) };
}

/** Asks once over `socket`, and closes it. */
const requestCancel = (socket: WebSocket, sessionId: string) =>
  new Promise<boolean>((resolve) => {
    const command: DictationLiveCommand = { type: "cancel", sessionId };
    const ask = () => socket.send(JSON.stringify(command));
    const timer = setTimeout(() => socket.close(), ACKNOWLEDGE_TIMEOUT_MS);
    socket.addEventListener("message", ({ data }) => {
      if (Option.getOrNull(decodeEvent(data))?.type !== "finished") return;
      resolve(true);
      socket.close();
    });
    socket.addEventListener("close", () => {
      clearTimeout(timer);
      resolve(false);
    });
    if (socket.readyState === WebSocket.OPEN) ask();
    else socket.addEventListener("open", ask);
  });

/**
 * Ends the server's session, over the recording's own socket if it still works, and retried until
 * the server answers: a recording cancelled during an outage would otherwise appear in
 * Transcriptions as one its client abandoned.
 */
async function cancelLiveSession(
  environmentId: EnvironmentId,
  sessionId: string,
  current: WebSocket | null,
): Promise<void> {
  if (current && (await requestCancel(current, sessionId))) return;
  const giveUpAt = Date.now() + CANCEL_RETRY_MS;
  let delayMs = 250;
  while (Date.now() < giveUpAt) {
    const isCancelled = await openLiveSocket(environmentId).then(
      (socket) => requestCancel(socket, sessionId),
      () => false,
    );
    if (isCancelled) return;
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    delayMs = Math.min(MAX_CANCEL_DELAY_MS, delayMs * 2);
  }
}

/** The audio graph, opened before the microphone so capture starts with the recorder. */
export interface LiveCapture {
  readonly ready: Promise<AudioContext>;
  readonly close: () => void;
}

export function openLiveCapture(): LiveCapture | null {
  if (!useLiveDictationPreference.getState().enabled) return null;
  let context: AudioContext | null = null;
  const open = async () => {
    context = new AudioContext({ sampleRate: DICTATION_LIVE_SAMPLE_RATE });
    await context.audioWorklet.addModule(workletUrl);
    return context;
  };
  const ready = open();
  // Reported by whoever uses the capture; one closed unused has no one to tell.
  ready.catch(() => undefined);
  return { ready, close: () => void context?.close().catch(() => undefined) };
}

/**
 * Streams one recording to the server and mirrors its text into `useLiveTranscriptStore`. It holds
 * every frame until the server acknowledges it, so a lost connection resumes where it stopped.
 * `MediaRecorder` keeps the whole recording apart from this: any failure here only ends live text.
 */
export function startLiveTranscription(
  environmentId: EnvironmentId,
  stream: MediaStream,
  capture: LiveCapture,
): LiveTranscription {
  const sessionId = randomUUID();
  let node: AudioWorkletNode | null = null;
  /** Held: a browser that collects it while the context is suspended leaves the worklet deaf. */
  let source: MediaStreamAudioSourceNode | null = null;
  let flushed: (() => void) | null = null;
  let socket: WebSocket | null = null;
  let ready = false;
  /** One attempt at a time: two sockets would both send the held audio. */
  let connecting = false;
  let paused = false;
  let cancelled = false;
  let contacted = false;
  let jobId: string | null = null;
  let ended = false;
  let finishing = false;
  let recordedSamples = 0;
  /** Per frame, how far the captured audio trails the recording's clock. */
  const lagsMs: number[] = [];
  const startOffsetMs = wallClockOffsetMs();
  let acknowledgedSamples = 0;
  let held: { readonly start: number; readonly frame: Int16Array<ArrayBuffer> }[] = [];
  let reconnectDelayMs = 250;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let watchdog: ReturnType<typeof setTimeout> | null = null;

  const show = (change: Partial<LiveTranscript>) => {
    const { transcript, stopped } = useLiveTranscriptStore.getState();
    // Discarded, or its marker's words were let go.
    if ((jobId === null ? transcript : stopped[jobId]) !== shown) return;
    shown = { ...shown, ...change };
    if (jobId === null) useLiveTranscriptStore.setState({ transcript: shown });
    else keepStoppedTranscript(jobId, shown);
  };
  let shown: LiveTranscript = {
    confirmed: "",
    provisional: "",
    phase: "connecting",
    reason: null,
  };
  useLiveTranscriptStore.setState({ transcript: shown });

  const releaseAudio = () => {
    source?.disconnect();
    source = null;
    node?.disconnect();
    node?.port.close();
    node = null;
    capture.close();
  };

  const end = (phase: "unavailable" | "finished", reason: string | null = null) => {
    if (ended) return;
    ended = true;
    releaseAudio();
    held = [];
    if (reconnectTimer !== null) clearTimeout(reconnectTimer);
    if (watchdog !== null) clearTimeout(watchdog);
    window.removeEventListener("online", reconnectNow);
    stopWatchingPreference();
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
    connecting = false;
    if (watchdog !== null) clearTimeout(watchdog);
    watchdog = null;
    dropped?.close();
    if (ended) return;
    show({ phase: "reconnecting" });
    if (reconnectTimer !== null) clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(connect, reconnectDelayMs);
    reconnectDelayMs = Math.min(MAX_RECONNECT_DELAY_MS, reconnectDelayMs * 2);
  }

  function reconnectNow() {
    if (ended || ready || connecting) return;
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
      connecting = false;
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
    else if (event.type === "unavailable") end("unavailable", event.reason);
  };

  function connect() {
    reconnectTimer = null;
    connecting = true;
    void openLiveSocket(environmentId).then(
      (opened) => {
        if (ended) {
          opened.close();
          return;
        }
        socket = opened;
        setTimeout(() => {
          if (opened === socket && !ready) dropSocket();
        }, CONNECT_TIMEOUT_MS);
        opened.addEventListener("open", () => {
          contacted = true;
          send({ type: "start", sessionId });
        });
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

  const capturedMs = () => (recordedSamples / DICTATION_LIVE_SAMPLE_RATE) * 1_000;

  const onFrame = ({ samples: frame, recordingMs }: DictationPcmFrame) => {
    if (ended) return;
    held.push({ start: recordedSamples, frame });
    recordedSamples += frame.length;
    lagsMs.push(recordingMs - capturedMs());
    if (recordedSamples - acknowledgedSamples > MAX_HELD_SAMPLES) {
      end("unavailable", "The connection was lost for too long.");
      return;
    }
    if (!ready) return;
    socket?.send(frame);
    watchForAcknowledgement();
  };

  const captureAudio = async () => {
    const opened = await capture.ready;
    if (ended) return;
    const worklet = new AudioWorkletNode(opened, "mesura-dictation-pcm");
    node = worklet;
    if (paused) post("pause");
    worklet.port.onmessage = ({ data }: MessageEvent<DictationPcmFrame | "flushed">) => {
      if (data === "flushed") flushed?.();
      else onFrame(data);
    };
    source = opened.createMediaStreamSource(stream);
    source.connect(worklet);
    // The processor emits silence; the connection keeps the graph running.
    worklet.connect(opened.destination);
    await opened.resume();
  };

  const post = (message: "pause" | "resume" | "flush") => {
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- AudioWorklet MessagePorts do not accept a target origin
    node?.port.postMessage(message);
  };

  /** Also after live text gave up here: the server may still hold confirmed words. */
  const cancelOnServer = () => {
    if (!contacted || cancelled) return;
    cancelled = true;
    const current = ready ? socket : null;
    // Taken from `end`, which would close it before the server answers.
    if (current) socket = null;
    ready = false;
    void cancelLiveSession(environmentId, sessionId, current);
  };

  /** The job falls back to the uploaded recording: slower, and paid twice. */
  const refuse = (reasonCode: string, message: string, detail: Record<string, unknown>) => {
    cancelOnServer();
    end("unavailable", message);
    reportClientFailure({
      kind: "dictation",
      reasonCode,
      message,
      surface: "live-dictation",
      environmentId,
      // Two recordings within minutes are two reports, each with its own numbers.
      resource: sessionId,
      detail,
    });
    return undefined;
  };

  const discard = () => {
    cancelOnServer();
    end("finished");
    if (useLiveTranscriptStore.getState().transcript === shown) {
      useLiveTranscriptStore.setState({ transcript: null });
    }
  };

  // Turned off while recording: stops paying at once; the recorder carries on.
  const stopWatchingPreference = useLiveDictationPreference.subscribe(({ enabled }) => {
    if (!enabled && !finishing) discard();
  });
  window.addEventListener("online", reconnectNow);
  captureAudio().then(connect, () =>
    end("unavailable", "This browser cannot stream the microphone."),
  );

  return {
    pause: () => {
      paused = true;
      post("pause");
    },
    resume: () => {
      paused = false;
      post("resume");
    },
    keepFor: (id) => {
      if (useLiveTranscriptStore.getState().transcript !== shown) return;
      jobId = id;
      useLiveTranscriptStore.setState({ transcript: null });
      keepStoppedTranscript(id, shown);
    },
    finish: async (durationMs) => {
      const isFlushed = await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(false), FLUSH_TIMEOUT_MS);
        flushed = () => {
          clearTimeout(timer);
          resolve(true);
        };
        if (ended || node === null) flushed();
        else post("flush");
      });
      if (ended) {
        // Without a reason, the user turned live text off, perhaps during the flush.
        if (shown.reason !== null) return refuse("ended", shown.reason, { durationMs });
        cancelOnServer();
        return undefined;
      }
      releaseAudio();
      finishing = true;
      if (isFlushed && recordedSamples === 0) {
        return refuse("no-audio", "Live capture heard no audio.", { durationMs });
      }
      const gaps = measureLiveCaptureGaps(lagsMs, capturedMs(), durationMs);
      const clockStepMs = wallClockOffsetMs() - startOffsetMs;
      const isClockSteady = Math.abs(clockStepMs) <= MAX_CLOCK_STEP_MS;
      const captureFault = isClockSteady ? liveCaptureFault(gaps, durationMs) : "clock";
      const fault = isFlushed ? captureFault : "flush";
      if (fault !== null) {
        return refuse(`capture-${fault}`, "Live capture did not match the recording.", {
          durationMs,
          capturedMs: Math.round(capturedMs()),
          longestGapMs: Math.round(gaps.longestGapMs),
          scatteredMs: Math.round(gaps.scatteredMs),
          edgeMs: Math.round(gaps.edgeMs),
          clockStepMs: Math.round(clockStepMs),
        });
      }
      if (ready) send({ type: "finish", samples: recordedSamples });
      setTimeout(() => end("finished"), DRAIN_TIMEOUT_MS);
      return { sessionId, samples: recordedSamples };
    },
    discard,
  };
}
