import * as Schema from "effect/Schema";

export const OPEN_GENERAL_THREAD = "generalThread.open";
export const OPEN_KOSMOS_THREAD = "kosmosThread.open";
export const KOSMOS_THREAD_PREFIX = "mesura-kosmos-";
export const KOSMOS_AGENT_TITLE = "Kosmos Agent";
export const GENERAL_THREAD_PREFIX = "mesura-general-";

export const isAssistantThread = (id: string) =>
  id.startsWith(GENERAL_THREAD_PREFIX) || id.startsWith(KOSMOS_THREAD_PREFIX);

export class OpenGeneralThreadError extends Schema.TaggedError<OpenGeneralThreadError>()(
  "OpenGeneralThreadError",
  { message: Schema.String },
) {}
