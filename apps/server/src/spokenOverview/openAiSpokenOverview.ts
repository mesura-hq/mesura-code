import { SpokenOverviewError, type SpokenOverviewResult } from "@t3tools/contracts/spokenOverview";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import { SPOKEN_OVERVIEW_INSTRUCTIONS } from "./spokenOverviewPrompt.ts";

const OPENAI_RESPONSES_URL = "https://api.openai.com/v1/responses";
/** Points the request at a local stub or a proxy; there is no UI for it. */
const OPENAI_RESPONSES_URL_ENV = "T3CODE_SPOKEN_OVERVIEW_OPENAI_URL";
const OVERVIEW_MODEL = "gpt-6-luna";
const REQUEST_TIMEOUT = "45 seconds";
const MAX_OUTPUT_TOKENS = 2_000;

const OVERVIEW_FORMAT = {
  type: "json_schema",
  name: "spoken_overview",
  strict: true,
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["language", "text"],
    properties: {
      language: { type: "string", description: "ISO 639-1 code of the language of `text`" },
      text: { type: "string", description: "The overview to speak" },
    },
  },
} as const;

const decodeResponse = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      output: Schema.Array(
        Schema.Struct({
          type: Schema.String,
          content: Schema.optional(
            Schema.Array(
              Schema.Struct({ type: Schema.String, text: Schema.optional(Schema.String) }),
            ),
          ),
        }),
      ),
    }),
  ),
);

const decodeOverview = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      language: Schema.String.check(Schema.isPattern(/^[a-z]{2}$/)),
      text: Schema.NonEmptyString,
    }),
  ),
);

const reasonForStatus = (status: number): SpokenOverviewError["reason"] =>
  status === 401 || status === 403 ? "rejected-key" : status === 429 ? "rate-limit" : "unavailable";

export interface OpenAiSpokenOverviewRequest {
  readonly apiKey: string;
  readonly text: string;
  readonly images: ReadonlyArray<{ readonly bytes: Uint8Array; readonly mimeType: string }>;
}

/** Writes an overview with the user's OpenAI key. */
export const makeOpenAiSpokenOverview = Effect.gen(function* () {
  const client = yield* HttpClient.HttpClient;
  const url = yield* Config.String(OPENAI_RESPONSES_URL_ENV).pipe(
    Config.withDefault(OPENAI_RESPONSES_URL),
    Effect.orElseSucceed(() => OPENAI_RESPONSES_URL),
  );

  return Effect.fn("OpenAiSpokenOverview.write")(
    function* (input: OpenAiSpokenOverviewRequest) {
      const response = yield* client.execute(
        HttpClientRequest.post(url).pipe(
          HttpClientRequest.bearerToken(input.apiKey),
          HttpClientRequest.bodyJsonUnsafe({
            model: OVERVIEW_MODEL,
            reasoning: { effort: "low" },
            instructions: SPOKEN_OVERVIEW_INSTRUCTIONS,
            store: false,
            max_output_tokens: MAX_OUTPUT_TOKENS,
            text: { format: OVERVIEW_FORMAT },
            input: [
              {
                role: "user",
                content: [
                  { type: "input_text", text: input.text },
                  ...input.images.map((image) => ({
                    type: "input_image",
                    image_url: `data:${image.mimeType};base64,${Base64.encode(image.bytes)}`,
                    detail: "low",
                  })),
                ],
              },
            ],
          }),
        ),
      );
      const body = yield* response.text;
      if (response.status < 200 || response.status >= 300) {
        // OpenAI's error body names the problem and never repeats the request or the whole key.
        yield* Effect.logWarning("OpenAI refused a spoken overview", {
          status: response.status,
          body: body.slice(0, 300),
        });
        return yield* new SpokenOverviewError({ reason: reasonForStatus(response.status) });
      }
      const { output } = yield* decodeResponse(body);
      const written = output
        .flatMap((item) => (item.type === "message" ? (item.content ?? []) : []))
        .map((part) => (part.type === "output_text" ? (part.text ?? "") : ""))
        .join("");
      return (yield* decodeOverview(written)) satisfies SpokenOverviewResult;
    },
    Effect.timeout(REQUEST_TIMEOUT),
    Effect.catchTags({
      HttpClientError: (cause) => new SpokenOverviewError({ reason: "unavailable", cause }),
      SchemaError: (cause) => new SpokenOverviewError({ reason: "unavailable", cause }),
      TimeoutError: (cause) => new SpokenOverviewError({ reason: "unavailable", cause }),
    }),
  );
});
