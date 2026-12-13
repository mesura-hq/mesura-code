import * as Schema from "effect/Schema";

export const OPEN_KOSMOS_THREAD = "kosmosThread.open";
export const KOSMOS_THREAD_PREFIX = "mesura-kosmos-";
export const KOSMOS_AGENT_TITLE = "Kosmos Agent";

export const isKosmosThread = (id: string) => id.startsWith(KOSMOS_THREAD_PREFIX);

export class OpenKosmosThreadError extends Schema.TaggedError<OpenKosmosThreadError>()(
  "OpenKosmosThreadError",
  { message: Schema.String },
) {}
