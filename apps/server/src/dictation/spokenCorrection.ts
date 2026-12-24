import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientRequest } from "effect/http";

/**
 * PROTOTYPE. Asks a small OpenAI model whether the end of a live transcript corrects something
 * said before it ("no, deploy, no diploy"), and which words change.
 */

const RESPONSES_URL = "https://api.openai.com/v1/responses";
const MODEL = "gpt-6-luna";

const INSTRUCTIONS = `You edit a live speech transcript, mostly Spanish with English technical terms.
The speaker sees the text while talking. When a word was misheard or misspoken, they may say a correction aloud, for example "perdón, quise decir X", "no, X, no Y", "corrección: X", "I meant X".
Decide whether the END of the text is such a correction of words BEFORE it.
If it is, return:
- wrong: the exact words to replace, copied character for character from the text before the correction. The fewest words that must change. A misheard word usually sounds like its correction.
- right: what replaces them, spelled as the speaker means it, with fitting capitals and no added punctuation.
- spoken: the correction phrase itself, copied character for character from the text, from its first word to its last. It usually runs to the end of the text. It is removed, so never include words that belong to the message.
The transcription may mishear the correction the same way it misheard the word. Then use the sentence to choose the term the speaker means, such as a common software term.
If the speaker is only talking about a correction, apologising to someone, asking for one, or saying "no" as part of the message, it is not a correction: return empty strings. When unsure, return empty strings.`;

const Correction = Schema.Struct({
  wrong: Schema.String,
  right: Schema.String,
  spoken: Schema.String,
});
export type SpokenCorrection = typeof Correction.Type;

const decodeCorrection = Schema.decodeUnknownEffect(Schema.fromJsonString(Correction));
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
      usage: Schema.Struct({ input_tokens: Schema.Finite, output_tokens: Schema.Finite }),
    }),
  ),
);

export const readSpokenCorrection = Effect.fn("LiveDictation.readSpokenCorrection")(function* (
  client: HttpClient.HttpClient,
  apiKey: string,
  text: string,
) {
  const field = { type: "string" };
  const request = HttpClientRequest.post(RESPONSES_URL).pipe(
    HttpClientRequest.bearerToken(apiKey),
    HttpClientRequest.bodyJsonUnsafe({
      model: MODEL,
      reasoning: { effort: "none" },
      store: false,
      max_output_tokens: 200,
      instructions: INSTRUCTIONS,
      input: text,
      text: {
        format: {
          type: "json_schema",
          name: "correction",
          strict: true,
          schema: {
            type: "object",
            additionalProperties: false,
            required: ["wrong", "right", "spoken"],
            properties: { wrong: field, right: field, spoken: field },
          },
        },
      },
    }),
  );
  const [elapsed, body] = yield* client.execute(request).pipe(
    Effect.flatMap((response) => response.text),
    Effect.timed,
  );
  const response = yield* decodeResponse(body);
  const answer = response.output
    .flatMap((item) => item.content ?? [])
    .find((part) => part.type === "output_text")?.text;
  yield* Effect.logInfo("spoken correction read", {
    elapsed: String(elapsed),
    inputTokens: response.usage.input_tokens,
    outputTokens: response.usage.output_tokens,
  });
  const correction = yield* decodeCorrection(answer ?? "");
  const isUsable =
    correction.wrong !== "" &&
    correction.right !== "" &&
    correction.spoken !== "" &&
    text.includes(correction.wrong) &&
    text.includes(correction.spoken) &&
    text.indexOf(correction.wrong) < text.lastIndexOf(correction.spoken);
  return isUsable ? correction : null;
});
