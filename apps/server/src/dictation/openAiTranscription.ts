import { parseDictationWords } from "@t3tools/shared/dictationVocabulary";
import * as Config from "effect/Config";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Option from "effect/Option";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

export const OPENAI_TRANSCRIPTION_URL = "https://api.openai.com/v1/audio/transcriptions";

/** Points transcription at a local stub or a proxy; there is no UI for it. */
const OPENAI_TRANSCRIPTION_URL_ENV = "T3CODE_DICTATION_OPENAI_URL";

/**
 * `gpt-4o-transcribe` stops at 2,048 output tokens, about nine minutes of fast speech, so past
 * this length `gpt-transcribe` takes over. Not `whisper-1`: it translates a recording whose first
 * 30 seconds are in another language and loops on pauses, more so with an English prompt.
 */
export const LONG_RECORDING_THRESHOLD_MS = 420_000;

const LONG_RECORDING_MODEL = "gpt-transcribe";
const LONG_RECORDING_LANGUAGES = ["es", "en"];
const LANGUAGE_LINE = "The speaker primarily speaks English and Spanish.";
const GPT_4O_INSTRUCTIONS =
  "Transcribe verbatim. Keep filler words and false starts. " +
  "Insert paragraph breaks at topic shifts.";
const VOCABULARY_HINTS_MAX_LENGTH = 400;
/** OpenAI refuses the request for one keyword with any of these. */
export const KEYWORD_FORBIDDEN = /[<>\r\n]/u;
const ATTEMPT_TIMEOUT = "110 seconds";
const RETRY_DELAY = "2 seconds";
const RETRIES = 2;

export class OpenAiTranscriptionError extends Schema.TaggedError<OpenAiTranscriptionError>()(
  "OpenAiTranscriptionError",
  {
    reason: Schema.String,
    retryable: Schema.Boolean,
    /** OpenAI refused the audio itself or heard nothing in it, as opposed to the key or the network. */
    audioRejected: Schema.optional(Schema.Boolean),
  },
) {}

export interface OpenAiTranscriptionRequest {
  readonly apiKey: string;
  readonly audio: Uint8Array;
  /** OpenAI detects the audio format from this name's extension. */
  readonly fileName: string;
  readonly durationMs: number;
  readonly vocabularyHints: ReadonlyArray<string>;
}

export interface OpenAiTranscription {
  readonly transcribe: (
    request: OpenAiTranscriptionRequest,
  ) => Effect.Effect<string, OpenAiTranscriptionError>;
}

/** Deduplicated, keeping only whole hints that fit in 400 characters once comma-joined. */
function selectVocabularyHints(hints: ReadonlyArray<string>): ReadonlyArray<string> {
  const selected: string[] = [];
  for (const hint of new Set(parseDictationWords(hints).map(({ term }) => term))) {
    if ([...selected, hint].join(", ").length > VOCABULARY_HINTS_MAX_LENGTH) break;
    selected.push(hint);
  }
  return selected;
}

function transcriptionPrompt(hints: ReadonlyArray<string>): string {
  const spellings = selectVocabularyHints(hints).join(", ");
  const prompt = `${GPT_4O_INSTRUCTIONS} ${LANGUAGE_LINE}`;
  return spellings.length > 0 ? `${prompt} Use these exact spellings: ${spellings}` : prompt;
}

const decodeTranscriptionBody = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ text: Schema.String })),
);

const decodeErrorBody = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      error: Schema.Struct({
        message: Schema.optional(Schema.NullOr(Schema.String)),
        param: Schema.optional(Schema.NullOr(Schema.String)),
        code: Schema.optional(Schema.NullOr(Schema.String)),
      }),
    }),
  ),
);

/** Whisper reports a refused file with no `param` or `code`; only its message names the file. */
const FILE_FORMAT_MESSAGE =
  /invalid file format|corrupted or unsupported|could not be decoded|unsupported (?:file|audio) format/i;

/**
 * Whether OpenAI refused the recording itself, so sending the whole recording may succeed. A
 * 403, a 404, a 413 (the whole recording is larger) or a 400 about another field is not that.
 */
function rejectsAudio(status: number, body: string): boolean {
  if (status !== 400 && status !== 415 && status !== 422) return false;
  const error = Option.getOrUndefined(decodeErrorBody(body))?.error;
  return (
    error?.param === "file" ||
    /audio|file/i.test(error?.code ?? "") ||
    FILE_FORMAT_MESSAGE.test(error?.message ?? "")
  );
}

function statusFailure(status: number, body: string): OpenAiTranscriptionError {
  if (status === 401) {
    return new OpenAiTranscriptionError({
      reason: "OpenAI rejected the API key (HTTP 401). Check the key in Settings.",
      retryable: false,
    });
  }
  if (status === 413) {
    return new OpenAiTranscriptionError({
      reason: "OpenAI refused the recording as too large (HTTP 413).",
      retryable: false,
    });
  }
  if (status === 429) {
    return new OpenAiTranscriptionError({
      reason: "OpenAI rate limit or quota reached (HTTP 429).",
      retryable: false,
    });
  }
  return new OpenAiTranscriptionError({
    reason:
      status >= 500
        ? `OpenAI failed to transcribe (HTTP ${status}).`
        : `OpenAI refused the recording (HTTP ${status}).`,
    retryable: status >= 500,
    audioRejected: rejectsAudio(status, body),
  });
}

/** Turns an uploaded recording into text with the user's OpenAI key. */
export const makeOpenAiTranscription: Effect.Effect<
  OpenAiTranscription,
  never,
  HttpClient.HttpClient
> = Effect.gen(function* () {
  const client = yield* HttpClient.HttpClient;
  const transcriptionUrl = yield* Config.String(OPENAI_TRANSCRIPTION_URL_ENV).pipe(
    Config.withDefault(OPENAI_TRANSCRIPTION_URL),
    Effect.orElseSucceed(() => OPENAI_TRANSCRIPTION_URL),
  );

  const transcribe = Effect.fn("OpenAiTranscription.transcribe")(function (
    request: OpenAiTranscriptionRequest,
  ) {
    const isLong = request.durationMs > LONG_RECORDING_THRESHOLD_MS;
    const form = new FormData();
    form.append("file", new Blob([request.audio]), request.fileName);
    form.append("response_format", "json");
    if (isLong) {
      form.append("model", LONG_RECORDING_MODEL);
      for (const language of LONG_RECORDING_LANGUAGES) form.append("languages[]", language);
      for (const hint of selectVocabularyHints(request.vocabularyHints)) {
        if (!KEYWORD_FORBIDDEN.test(hint)) form.append("keywords[]", hint);
      }
    } else {
      form.append("model", "gpt-4o-transcribe");
      form.append("prompt", transcriptionPrompt(request.vocabularyHints));
      form.append("temperature", "0");
    }
    const httpRequest = HttpClientRequest.post(transcriptionUrl).pipe(
      HttpClientRequest.bearerToken(request.apiKey),
      HttpClientRequest.bodyFormData(form),
    );

    const attempt = Effect.gen(function* () {
      const response = yield* client.execute(httpRequest);
      if (response.status < 200 || response.status >= 300) {
        const errorBody = yield* response.text.pipe(Effect.orElseSucceed(() => ""));
        return yield* statusFailure(response.status, errorBody);
      }
      const body = yield* response.text;
      const decoded = yield* decodeTranscriptionBody(body).pipe(
        Effect.mapError(
          () =>
            // oxlint-disable-next-line t3code/require-error-cause -- The decode failure can include the transcript or the upstream body.
            new OpenAiTranscriptionError({
              reason: "OpenAI answered in an unexpected format.",
              retryable: false,
            }),
        ),
      );
      const text = decoded.text.trim();
      if (text.length === 0) {
        return yield* new OpenAiTranscriptionError({
          reason: "No speech detected",
          retryable: false,
          audioRejected: true,
        });
      }
      return text;
    }).pipe(
      Effect.timeoutOrElse({
        duration: ATTEMPT_TIMEOUT,
        orElse: () =>
          Effect.fail(
            new OpenAiTranscriptionError({
              reason: "OpenAI did not answer within 110 seconds.",
              retryable: true,
            }),
          ),
      }),
      Effect.mapError((error) =>
        HttpClientError.isHttpClientError(error)
          ? new OpenAiTranscriptionError({
              reason: "Could not reach OpenAI. Check the server's network connection.",
              retryable: true,
            })
          : error,
      ),
    );

    return attempt.pipe(
      Effect.retry({
        schedule: Schedule.spaced(RETRY_DELAY),
        times: RETRIES,
        while: (error) => error.retryable,
      }),
    );
  });

  return { transcribe };
});
