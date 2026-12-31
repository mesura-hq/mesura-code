import * as Schema from "effect/Schema";
import { ThreadId, TurnItemId } from "./baseSchemas.ts";

/** Mesura: turns one agent response into a short text for read aloud to speak. */
export const SPOKEN_OVERVIEW_WS_METHODS = {
  write: "spokenOverview.write",
} as const;

export const SpokenOverviewInput = Schema.Struct({
  threadId: ThreadId,
  /** The projected item's source item: the assistant message to summarize. */
  itemId: TurnItemId,
});
export type SpokenOverviewInput = typeof SpokenOverviewInput.Type;

export const SpokenOverviewResult = Schema.Struct({
  text: Schema.String,
  /** ISO 639-1 code of the language `text` is written in, so a voice that speaks it can read it. */
  language: Schema.String,
});
export type SpokenOverviewResult = typeof SpokenOverviewResult.Type;

export class SpokenOverviewError extends Schema.TaggedError<SpokenOverviewError>()(
  "SpokenOverviewError",
  {
    reason: Schema.Literals([
      "missing-key",
      "rejected-key",
      "rate-limit",
      "not-found",
      "unavailable",
    ]),
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message() {
    switch (this.reason) {
      case "missing-key":
        return "Add an OpenAI API key in Settings → Voice, or turn off spoken overviews there.";
      case "rejected-key":
        return "OpenAI rejected the API key. Check it in Settings → Voice.";
      case "rate-limit":
        return "OpenAI reached a usage limit. Try again later.";
      case "not-found":
        return "This response is no longer available to summarize.";
      case "unavailable":
        return "OpenAI could not summarize this response. Try again.";
    }
  }
}
