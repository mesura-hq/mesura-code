import * as Schema from "effect/Schema";

export const OPEN_GENERAL_THREAD = "generalThread.open";
export const GENERAL_THREAD_PREFIX = "mesura-general-";

export class OpenGeneralThreadError extends Schema.TaggedError<OpenGeneralThreadError>()(
  "OpenGeneralThreadError",
  { message: Schema.String },
) {}
