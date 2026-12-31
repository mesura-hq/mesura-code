import {
  DICTATION_LIVE_SAMPLE_RATE,
  type DictationLiveEvent,
  type DictationLiveStatus,
} from "@t3tools/contracts/dictation";
import { parseDictationWords, spellDictationWords } from "@t3tools/shared/dictationVocabulary";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Socket from "effect/socket/Socket";

import { upstreamWebSocketConstructor } from "../device/DeviceHubProxy.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { LiveTranscript } from "./liveTranscript.ts";
import { KEYWORD_FORBIDDEN } from "./openAiTranscription.ts";

const OPENAI_REALTIME_URL = "wss://api.openai.com/v1/realtime?intent=transcription";
/** Points live transcription at a local stand-in; there is no UI for it. */
const OPENAI_REALTIME_URL_ENV = "T3CODE_DICTATION_LIVE_OPENAI_URL";
const LIVE_MODEL = "gpt-live-transcribe";
/** English quoted inside Spanish still comes out in English with only this hint. */
const LIVE_LANGUAGES = ["es"];
const LIVE_USD_PER_MINUTE = 0.017;
const MAX_KEYWORDS = 50;
const MAX_PROMPT_LENGTH = 900;
const SETTING =
  "A developer dictates messages to coding agents, in Rioplatense Spanish with English software terms.";

/** What helps the model hear the user's own words: the words, and what the ones it knows least mean. */
function transcriptionContext(vocabularyHints: ReadonlyArray<string>) {
  const allWords = parseDictationWords(vocabularyHints);
  const words = allWords
    .filter(({ term }) => !KEYWORD_FORBIDDEN.test(term))
    // The newest are last, and the likeliest to come up.
    .slice(-MAX_KEYWORDS);
  let prompt = SETTING;
  for (const { term, meaning } of words.toReversed()) {
    if (meaning === "" || prompt.length + term.length + meaning.length > MAX_PROMPT_LENGTH)
      continue;
    prompt += ` ${term}: ${meaning}.`;
  }
  return {
    prompt,
    keywords: words.map(({ term }) => term),
    spell: (text: string) => spellDictationWords(text, allWords),
  };
}

const MAX_SESSIONS = 3;
/** The client stops at 45 minutes; this bounds the cost if it does not. */
const MAX_SAMPLES = 46 * 60 * DICTATION_LIVE_SAMPLE_RATE;
/** Failed connections in a row, with no text confirmed between them, before live text ends. */
const MAX_FAILURES = 6;
const MAX_BACKOFF_MS = 8_000;
const SETUP_TIMEOUT = "10 seconds";
/** Sent audio unanswered this long means the connection is stuck. */
const ANSWER_TIMEOUT = "15 seconds";
/** Bounds what a client that sends slivers can make the server keep: twice the usual frame rate. */
const MAX_FRAMES = 46 * 60 * 20;
/** The client keeps no more than this either. */
const MAX_UNCONFIRMED_SAMPLES = 10 * 60 * DICTATION_LIVE_SAMPLE_RATE;
/** A recording paused and forgotten gives its place back. */
const MAX_SESSION_AGE = "4 hours";
const TAKE_TIMEOUT = "45 seconds";
/** How long a stopped recording's last audio may take to arrive from a slow client. */
const TAIL_TIMEOUT = "10 seconds";
/** How long a recording survives with no client; a phone may lose its network this long. */
const ABANDON_AFTER = "10 minutes";

const MISSING_KEY = "No OpenAI API key is configured. Add it in Settings → Dictation.";
const SETTINGS_UNREADABLE = "The server could not read its dictation settings.";

export class LiveDictationError extends Schema.TaggedError<LiveDictationError>()(
  "LiveDictationError",
  { reason: Schema.String },
) {}

/** What a recording's live transcription amounted to once it stopped. */
export type LiveOutcome =
  | { readonly kind: "complete"; readonly text: string }
  /** Some audio has no text: `text` is what was confirmed before that. */
  | { readonly kind: "incomplete"; readonly text: string };

export interface LiveSession {
  readonly receivedSamples: () => number;
  readonly append: (pcm: Uint8Array) => Effect.Effect<void>;
  readonly finish: (samples: number) => Effect.Effect<void>;
  /** Sends this client the session so far, then every change, until the scope closes. */
  readonly follow: (
    send: (event: DictationLiveEvent) => Effect.Effect<void, Socket.SocketError>,
  ) => Effect.Effect<void, Socket.SocketError>;
}

export class LiveDictation extends Context.Service<
  LiveDictation,
  {
    /** Starts `sessionId`, or resumes it after its client reconnects. */
    readonly open: (input: {
      readonly sessionId: string;
      readonly owner: string;
    }) => Effect.Effect<LiveSession, LiveDictationError>;
    /** Drops the session and its text. A session that is gone, or another's, is left alone. */
    readonly cancel: (input: {
      readonly sessionId: string;
      readonly owner: string;
    }) => Effect.Effect<void>;
    /** Stops transcribing for a client whose access ended; its confirmed text is kept. */
    readonly stopAll: (owner: string) => Effect.Effect<void>;
    /**
     * Waits for the last segment and ends the session. A session that is unknown, another's or
     * already taken is incomplete.
     */
    readonly take: (input: {
      readonly sessionId: string;
      readonly owner: string;
      readonly samples: number;
    }) => Effect.Effect<LiveOutcome>;
    /** The confirmed text of recordings whose client never came back. */
    readonly abandoned: Queue.Dequeue<{ readonly text: string; readonly durationMs: number }>;
  }
>()("t3/dictation/LiveDictation") {}

const RealtimeEvent = Schema.Struct({
  type: Schema.String,
  item_id: Schema.optional(Schema.String),
  delta: Schema.optional(Schema.String),
  transcript: Schema.optional(Schema.String),
  usage: Schema.optional(Schema.NullOr(Schema.Struct({ seconds: Schema.optional(Schema.Finite) }))),
  error: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        code: Schema.optional(Schema.NullOr(Schema.String)),
        message: Schema.optional(Schema.NullOr(Schema.String)),
      }),
    ),
  ),
});
const decodeRealtimeEvent = Schema.decodeUnknownEffect(Schema.fromJsonString(RealtimeEvent));

const encodeMessage = (message: object) => JSON.stringify(message);

interface SessionState {
  readonly id: string;
  readonly owner: string;
  readonly transcript: LiveTranscript;
  readonly scope: Scope.Closeable;
  /** Completed when nothing more will change: every segment confirmed, or live text gave up. */
  readonly settled: Deferred.Deferred<void>;
  /** Rung when there is audio for OpenAI. */
  readonly outgoing: Queue.Queue<void>;
  readonly followers: Set<Queue.Queue<void>>;
  status: DictationLiveStatus;
  unavailable: string | null;
  attachments: number;
  /** The newest handle; an older socket's late frames would repeat audio. */
  writer: number;
  frames: number;
  taken: boolean;
  billedSeconds: number;
  connections: number;
}

/** @public */
export const make = Effect.gen(function* () {
  const settings = yield* ServerSettingsService;
  const realtimeUrl = yield* Config.String(OPENAI_REALTIME_URL_ENV).pipe(
    Config.withDefault(OPENAI_REALTIME_URL),
    Effect.orElseSucceed(() => OPENAI_REALTIME_URL),
  );
  const serviceScope = yield* Scope.make("parallel");
  yield* Effect.addFinalizer(() => Scope.close(serviceScope, Exit.void));
  const sessions = new Map<string, SessionState>();
  const abandoned = yield* Queue.sliding<{ text: string; durationMs: number }>(20);

  const changed = (session: SessionState) => {
    for (const follower of session.followers) Queue.offerUnsafe(follower, undefined);
  };

  const settle = (session: SessionState, unavailable: string | null) =>
    Effect.suspend(() => {
      session.unavailable ??= unavailable;
      if (session.unavailable !== null) session.transcript.releaseAudio();
      changed(session);
      return Deferred.succeed(session.settled, undefined);
    });

  /** One OpenAI connection, from the handshake until it fails or the recording is complete. */
  const connection = Effect.fn("LiveDictation.connection")(function* (
    session: SessionState,
    apiKey: string,
    context: ReturnType<typeof transcriptionContext>,
  ) {
    const { transcript } = session;
    const socket = yield* Socket.makeWebSocket(realtimeUrl, {
      openTimeout: SETUP_TIMEOUT,
      headers: { authorization: `Bearer ${apiKey}` },
    }).pipe(Effect.provide(upstreamWebSocketConstructor));
    const writer = yield* socket.writer;
    const reader = yield* socket.reader;
    const events = yield* Queue.unbounded<string | Uint8Array | Socket.SocketError>();
    yield* Effect.forever(
      reader.pull.pipe(Effect.tap((frames) => Queue.offerAll(events, frames))),
    ).pipe(
      Effect.catchCause(() =>
        Queue.offer(
          events,
          new Socket.SocketError({
            reason: new Socket.SocketCloseError({ code: 1006 }),
          }),
        ),
      ),
      Effect.forkScoped,
    );
    const nextEvent = Effect.gen(function* () {
      const frame = yield* Queue.take(events);
      if (Socket.isSocketError(frame)) return yield* frame;
      return yield* decodeRealtimeEvent(
        typeof frame === "string" ? frame : new TextDecoder().decode(frame),
      );
    });
    const failure = (reason: string) => new LiveDictationError({ reason });

    session.connections += 1;
    const configure = ({ prompt, keywords, spell }: ReturnType<typeof transcriptionContext>) => {
      transcript.spell = spell;
      return writer.write(
        encodeMessage({
          type: "session.update",
          session: {
            type: "transcription",
            audio: {
              input: {
                format: { type: "audio/pcm", rate: DICTATION_LIVE_SAMPLE_RATE },
                transcription: {
                  model: LIVE_MODEL,
                  languages: LIVE_LANGUAGES,
                  delay: "low",
                  prompt,
                  ...(keywords.length > 0 ? { keywords } : {}),
                },
                turn_detection: null,
              },
            },
          },
        }),
      );
    };
    yield* configure(context);
    yield* Effect.gen(function* () {
      while (true) {
        const event = yield* nextEvent;
        if (event.type === "error") return yield* failure(event.error?.code ?? "rejected");
        if (event.type === "session.updated") return;
      }
    }).pipe(
      Effect.timeoutOrElse({
        duration: SETUP_TIMEOUT,
        orElse: () => Effect.fail(failure("setup timed out")),
      }),
    );
    session.status = "listening";
    changed(session);

    const sendAudio = Effect.forever(
      Effect.gen(function* () {
        for (let next = transcript.nextOutgoing(); next; next = transcript.nextOutgoing()) {
          yield* writer.write(encodeMessage(next));
        }
        yield* Queue.take(session.outgoing);
      }),
    );
    const readText = Effect.gen(function* () {
      while (!transcript.isComplete) {
        const received = yield* nextEvent.pipe(Effect.timeoutOption(ANSWER_TIMEOUT));
        if (Option.isNone(received)) {
          if (transcript.awaitsText) return yield* failure("no answer");
          continue;
        }
        const event = received.value;
        if (event.type === "error" || event.type.endsWith("transcription.failed")) {
          return yield* failure(event.error?.code ?? event.type);
        }
        if (event.item_id === undefined) continue;
        if (event.type === "input_audio_buffer.committed") transcript.committed(event.item_id);
        else if (event.type.endsWith("input_audio_transcription.delta")) {
          transcript.delta(event.item_id, event.delta ?? "");
        } else if (event.type.endsWith("input_audio_transcription.completed")) {
          session.billedSeconds += event.usage?.seconds ?? 0;
          transcript.completed(event.item_id, event.transcript ?? "");
        } else continue;
        changed(session);
      }
    });
    yield* Queue.offer(session.outgoing, undefined);
    // A word added while recording helps from the next one on.
    yield* settings.streamChanges.pipe(
      Stream.map(({ dictation }) => dictation.vocabularyHints.join("\n")),
      Stream.changes,
      Stream.runForEach((lines) => configure(transcriptionContext(lines.split("\n")))),
      Effect.ignore,
      Effect.forkScoped,
    );
    yield* Effect.raceFirst(sendAudio, readText);
  });

  const run = Effect.fn("LiveDictation.run")(function* (session: SessionState) {
    const read = yield* settings.getSettings.pipe(Effect.result);
    if (read._tag === "Failure") return yield* settle(session, SETTINGS_UNREADABLE);
    const { openAiApiKey, vocabularyHints } = read.success.dictation;
    if (openAiApiKey.length === 0) return yield* settle(session, MISSING_KEY);
    const context = transcriptionContext(vocabularyHints);
    const { transcript } = session;
    let failures = 0;
    while (!transcript.isComplete) {
      const confirmedBefore = transcript.confirmedCount;
      const result = yield* connection(session, openAiApiKey, context).pipe(
        Effect.scoped,
        Effect.result,
      );
      if (result._tag === "Success") break;
      failures = transcript.confirmedCount > confirmedBefore ? 1 : failures + 1;
      yield* Effect.logWarning("live dictation connection ended", {
        reason: result.failure._tag === "LiveDictationError" ? result.failure.reason : "socket",
        failures,
      });
      if (failures >= MAX_FAILURES) {
        return yield* settle(session, "OpenAI's live transcription did not answer.");
      }
      transcript.rewind();
      session.status = "reconnecting";
      changed(session);
      yield* Effect.sleep(Math.min(MAX_BACKOFF_MS, 250 * 2 ** failures));
      // A paused recording may outlast an idle connection; open the next one when it speaks.
      while (!transcript.isEnded && !transcript.hasUnconfirmedAudio) {
        yield* Queue.take(session.outgoing);
      }
    }
    yield* settle(session, null);
  });

  const close = Effect.fn("LiveDictation.close")(function* (session: SessionState) {
    if (sessions.get(session.id) !== session) return;
    sessions.delete(session.id);
    yield* Effect.logInfo("live dictation ended", {
      recordedSeconds: Math.round(session.transcript.receivedSamples / DICTATION_LIVE_SAMPLE_RATE),
      billedSeconds: session.billedSeconds,
      estimatedUsd: Number(((session.billedSeconds / 60) * LIVE_USD_PER_MINUTE).toFixed(4)),
      connections: session.connections,
    });
    yield* Scope.close(session.scope, Exit.void);
  });

  /** Ends a session with no client. Runs outside its scope, which closing would interrupt. */
  const closeIfAbandoned = Effect.fn("LiveDictation.closeIfAbandoned")(function* (
    session: SessionState,
  ) {
    const detachedAt = yield* Clock.currentTimeMillis;
    lastDetached.set(session, detachedAt);
    yield* Effect.sleep(ABANDON_AFTER);
    if (session.attachments > 0 || lastDetached.get(session) !== detachedAt) return;
    if (sessions.get(session.id) !== session) return;
    const { text, receivedSamples } = session.transcript;
    if (text.length > 0) {
      const durationMs = Math.round((receivedSamples / DICTATION_LIVE_SAMPLE_RATE) * 1000);
      yield* Queue.offer(abandoned, { text, durationMs });
    }
    yield* close(session);
  });
  const lastDetached = new WeakMap<SessionState, number>();

  const finishRecording = (session: SessionState, samples: number) =>
    Effect.suspend(() => {
      const { transcript } = session;
      if (transcript.receivedSamples !== samples) return Effect.void;
      transcript.finish();
      return transcript.isComplete
        ? settle(session, null)
        : Queue.offer(session.outgoing, undefined);
    }).pipe(Effect.asVoid);

  const handleFor = (session: SessionState): LiveSession => {
    const { transcript } = session;
    const writer = (session.writer += 1);
    const isCurrent = () => session.writer === writer;
    return {
      receivedSamples: () => transcript.receivedSamples,
      append: (pcm) =>
        Effect.suspend(() => {
          // Without live text the whole recording is transcribed later; keep no audio for it.
          if (!isCurrent() || session.unavailable !== null) return Effect.void;
          session.frames += 1;
          if (transcript.receivedSamples >= MAX_SAMPLES || session.frames > MAX_FRAMES) {
            return settle(session, "Live transcription reached its 46 minute limit.");
          }
          if (transcript.unconfirmedSamples >= MAX_UNCONFIRMED_SAMPLES) {
            return settle(session, "OpenAI's live transcription fell too far behind.");
          }
          transcript.append(pcm);
          changed(session);
          return Queue.offer(session.outgoing, undefined);
        }).pipe(Effect.asVoid),
      finish: (samples) =>
        Effect.suspend(() => (isCurrent() ? finishRecording(session, samples) : Effect.void)),
      follow: Effect.fnUntraced(function* (send) {
        const wake = yield* Queue.sliding<void>(1);
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            session.followers.add(wake);
            session.attachments += 1;
          }),
          () =>
            Effect.suspend(() => {
              session.followers.delete(wake);
              session.attachments -= 1;
              return session.attachments > 0
                ? Effect.void
                : closeIfAbandoned(session).pipe(Effect.forkIn(serviceScope), Effect.asVoid);
            }),
        );
        let sentConfirmed = transcript.confirmedCount;
        yield* send({
          type: "ready",
          receivedSamples: transcript.receivedSamples,
          confirmed: transcript.confirmedFrom(0),
        });
        let sentProvisional = "";
        let sentStatus: DictationLiveStatus | null = null;
        let acknowledged = transcript.receivedSamples;
        while (true) {
          if (session.unavailable !== null) {
            yield* send({ type: "unavailable", reason: session.unavailable });
            return;
          }
          const confirmed = transcript.confirmedFrom(sentConfirmed);
          const { provisional, receivedSamples } = transcript;
          // An update a second is enough to acknowledge audio; text goes at once.
          if (
            confirmed.length > 0 ||
            provisional !== sentProvisional ||
            session.status !== sentStatus ||
            receivedSamples - acknowledged >= DICTATION_LIVE_SAMPLE_RATE
          ) {
            sentConfirmed += confirmed.length;
            sentProvisional = provisional;
            sentStatus = session.status;
            acknowledged = receivedSamples;
            yield* send({
              type: "update",
              receivedSamples,
              confirmed,
              provisional,
              status: session.status,
            });
          }
          if (transcript.isComplete) {
            yield* send({ type: "finished" });
            return;
          }
          yield* Queue.take(wake);
        }
      }, Effect.scoped),
    };
  };

  const open: LiveDictation["Service"]["open"] = Effect.fn("LiveDictation.open")(function* ({
    sessionId,
    owner,
  }) {
    const existing = sessions.get(sessionId);
    if (existing) {
      if (existing.owner !== owner) {
        return yield* new LiveDictationError({
          reason: "This recording belongs to another device.",
        });
      }
      return handleFor(existing);
    }
    if (sessions.size >= MAX_SESSIONS) {
      return yield* new LiveDictationError({
        reason: `${MAX_SESSIONS} recordings already have live text.`,
      });
    }
    const session: SessionState = {
      id: sessionId,
      owner,
      transcript: new LiveTranscript(),
      scope: yield* Scope.make("parallel"),
      settled: yield* Deferred.make<void>(),
      outgoing: yield* Queue.sliding<void>(1),
      followers: new Set(),
      status: "connecting",
      unavailable: null,
      attachments: 0,
      writer: 0,
      frames: 0,
      taken: false,
      billedSeconds: 0,
      connections: 0,
    };
    sessions.set(sessionId, session);
    // Giving up for any reason also ends the OpenAI connection.
    yield* Effect.raceFirst(run(session), Deferred.await(session.settled)).pipe(
      Effect.catchCause((cause) =>
        Effect.logError("live dictation failed", { cause }).pipe(
          Effect.andThen(settle(session, "Live transcription stopped unexpectedly.")),
        ),
      ),
      Effect.forkIn(session.scope),
    );
    yield* settle(session, "The recording has been open for too long.").pipe(
      Effect.andThen(
        Effect.suspend(() =>
          // A session already left behind keeps the deadline it has.
          session.attachments > 0 || lastDetached.has(session)
            ? Effect.void
            : closeIfAbandoned(session).pipe(Effect.forkIn(serviceScope)),
        ),
      ),
      Effect.delay(MAX_SESSION_AGE),
      Effect.forkIn(session.scope),
    );
    return handleFor(session);
  });

  const cancel: LiveDictation["Service"]["cancel"] = Effect.fn("LiveDictation.cancel")(function* ({
    sessionId,
    owner,
  }) {
    const session = sessions.get(sessionId);
    if (session?.owner === owner && !session.taken) yield* close(session);
  });

  const stopAll: LiveDictation["Service"]["stopAll"] = Effect.fn("LiveDictation.stopAll")(
    // The caller builds this effect before the recording starts: read the sessions when it runs.
    function* (owner) {
      for (const session of sessions.values()) {
        if (session.owner === owner) yield* settle(session, "This device no longer has access.");
      }
    },
  );

  const take: LiveDictation["Service"]["take"] = Effect.fn("LiveDictation.take")(function* ({
    sessionId,
    owner,
    samples,
  }) {
    const session = sessions.get(sessionId);
    if (!session || session.owner !== owner || session.taken) {
      return { kind: "incomplete", text: "" };
    }
    session.taken = true;
    const { transcript } = session;
    // The audio may still be arriving: the client's finish and this call use different sockets.
    yield* Effect.gen(function* () {
      const wake = yield* Queue.sliding<void>(1);
      yield* Effect.acquireRelease(
        Effect.sync(() => session.followers.add(wake)),
        () => Effect.sync(() => session.followers.delete(wake)),
      );
      while (session.unavailable === null && transcript.receivedSamples < samples) {
        yield* Queue.take(wake);
      }
    }).pipe(Effect.scoped, Effect.timeoutOption(TAIL_TIMEOUT));
    const whole = transcript.receivedSamples === samples && session.unavailable === null;
    if (whole) {
      yield* finishRecording(session, samples);
      yield* Deferred.await(session.settled).pipe(Effect.timeoutOption(TAKE_TIMEOUT));
    }
    const outcome: LiveOutcome = {
      kind: whole && transcript.isComplete ? "complete" : "incomplete",
      text: transcript.text,
    };
    yield* close(session);
    return outcome;
  });

  return LiveDictation.of({ open, cancel, stopAll, take, abandoned });
});

export const layer = Layer.effect(LiveDictation, make);
