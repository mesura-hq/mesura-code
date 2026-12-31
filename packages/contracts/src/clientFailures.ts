/**
 * Mesura: failures a client decided or observed (an unavailable image, a refused session, a failed
 * query), reported to the environment that owns the failing resource and kept there for 7 days.
 * The bounds are checked by the server rather than by the RPC payload schema, so a report over
 * them fails with `ClientFailureReportInvalidError` instead of a decode defect.
 */
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { AuthSessionId, EnvironmentId, IsoDateTime, ThreadId } from "./baseSchemas.ts";

export const CLIENT_FAILURE_KINDS = [
  "asset-url",
  "file-access",
  "media-load",
  "session",
  "connection",
  "query",
  "dictation",
] as const;
export const ClientFailureKind = Schema.Literals(CLIENT_FAILURE_KINDS);
export type ClientFailureKind = typeof ClientFailureKind.Type;

export const CLIENT_FAILURE_LIMITS = {
  reportsPerBatch: 50,
  reasonCode: 120,
  message: 2000,
  surface: 200,
  resource: 4000,
  detailJson: 8000,
  listDefault: 50,
  listMax: 200,
} as const;

const ISO_TIMESTAMP_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/u;

/** An ISO 8601 date and time with a zone that names a real instant. */
export const isClientFailureTimestamp = (value: string): boolean =>
  ISO_TIMESTAMP_PATTERN.test(value) && Option.isSome(DateTime.make(value));

export const ClientFailureReport = Schema.Struct({
  kind: ClientFailureKind,
  /** A stable machine string: an error `_tag`, `http-404`, `session-unresolved`. */
  reasonCode: Schema.String,
  /** The text the client showed, or would show. */
  message: Schema.String,
  /** Where it happened: `chat-image`, `environment-session`, or a query atom's label. */
  surface: Schema.String,
  /** The environment that owns the failing resource. */
  environmentId: EnvironmentId,
  threadId: Schema.optionalKey(ThreadId),
  /** A path or resource key. */
  resource: Schema.optionalKey(Schema.String),
  detail: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  firstSeenAt: IsoDateTime,
  lastSeenAt: IsoDateTime,
  /** How many times the client saw it between `firstSeenAt` and `lastSeenAt`. */
  count: Schema.Int,
});
export type ClientFailureReport = typeof ClientFailureReport.Type;

export const ClientFailureRecord = Schema.Struct({
  ...ClientFailureReport.fields,
  id: Schema.String,
  recordedAt: IsoDateTime,
  sessionId: Schema.NullOr(AuthSessionId),
  clientLabel: Schema.NullOr(Schema.String),
  clientSurface: Schema.NullOr(Schema.String),
});
export type ClientFailureRecord = typeof ClientFailureRecord.Type;

export const ClientFailuresReportInput = Schema.Struct({
  reports: Schema.Array(ClientFailureReport),
});
export type ClientFailuresReportInput = typeof ClientFailuresReportInput.Type;

export const ClientFailuresListInput = Schema.Struct({
  threadId: Schema.optionalKey(ThreadId),
  kind: Schema.optionalKey(ClientFailureKind),
  /** Inclusive lower bound on `recordedAt`; the 7-day retention bounds it too. */
  since: Schema.optionalKey(
    IsoDateTime.check(
      Schema.makeFilter(isClientFailureTimestamp, {
        expected: "an ISO 8601 date and time with a zone",
      }),
    ),
  ),
  /** Defaults to 50; at most 200. */
  limit: Schema.optionalKey(Schema.Int),
});
export type ClientFailuresListInput = typeof ClientFailuresListInput.Type;

export const ClientFailuresListResult = Schema.Struct({
  records: Schema.Array(ClientFailureRecord),
});
export type ClientFailuresListResult = typeof ClientFailuresListResult.Type;

export class ClientFailureReportInvalidError extends Schema.TaggedError<ClientFailureReportInvalidError>()(
  "ClientFailureReportInvalidError",
  { detail: Schema.String },
) {
  override get message(): string {
    return this.detail;
  }
}

export class ClientFailureLogError extends Schema.TaggedError<ClientFailureLogError>()(
  "ClientFailureLogError",
  { operation: Schema.Literals(["record", "list"]), cause: Schema.Defect() },
) {
  override get message(): string {
    return `Failed to ${this.operation} client failures.`;
  }
}

const overLength = (field: string, value: string | undefined | null, max: number) =>
  value != null && value.length > max ? `${field} is longer than ${max} characters.` : null;

const invalidTimestamp = (field: string, value: string) =>
  isClientFailureTimestamp(value) ? null : `${field} is not an ISO 8601 date and time.`;

/**
 * The first bound a batch breaks, or null when every report is within them. `detailJson[i]` is
 * report i's serialized `detail`, so the caller serializes once and stores the string it checked.
 */
export const findClientFailureReportViolation = (
  reports: ReadonlyArray<ClientFailureReport>,
  detailJson: ReadonlyArray<string | null>,
): string | null => {
  const limits = CLIENT_FAILURE_LIMITS;
  if (reports.length > limits.reportsPerBatch) {
    return `A batch holds at most ${limits.reportsPerBatch} reports.`;
  }
  for (const [index, report] of reports.entries()) {
    const violation =
      overLength("reasonCode", report.reasonCode, limits.reasonCode) ??
      overLength("message", report.message, limits.message) ??
      overLength("surface", report.surface, limits.surface) ??
      overLength("resource", report.resource, limits.resource) ??
      overLength("detail", detailJson[index], limits.detailJson) ??
      invalidTimestamp("firstSeenAt", report.firstSeenAt) ??
      invalidTimestamp("lastSeenAt", report.lastSeenAt) ??
      (report.count < 1 ? "count must be at least 1." : null);
    if (violation !== null) return `Report ${index}: ${violation}`;
  }
  return null;
};
