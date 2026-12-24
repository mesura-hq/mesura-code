/**
 * Mesura: the client failure log, one row per report in `mesura_client_failures`. Server traces
 * rotate within hours and never see a failure the client decided alone, so clients report here.
 * The reporting client's identity comes from its authenticated session, never from the report.
 */
import { AuthSessionId, EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type ClientFailureKind,
  type ClientFailureRecord,
  type ClientFailureReport,
  type ClientFailuresListInput,
  CLIENT_FAILURE_LIMITS,
  ClientFailureLogError,
  ClientFailureReportInvalidError,
  findClientFailureReportViolation,
} from "@t3tools/contracts/clientFailures";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

export const CLIENT_FAILURE_RETENTION_DAYS = 7;
export const CLIENT_FAILURE_MAX_ROWS = 5000;

/** The authenticated connection a report arrived on. */
export interface ClientFailureConnection {
  readonly sessionId: AuthSessionId;
  /** The surface the connection presented at upgrade, already validated as a `ClientSurface`. */
  readonly clientSurface: string | null;
}

export interface ClientFailureIdentity {
  readonly sessionId: AuthSessionId | null;
  readonly clientLabel: string | null;
  readonly clientSurface: string | null;
}

interface ClientFailureRow {
  readonly id: string;
  readonly recorded_at: string;
  readonly session_id: string | null;
  readonly client_label: string | null;
  readonly client_surface: string | null;
  readonly environment_id: string;
  readonly thread_id: string | null;
  readonly kind: string;
  readonly reason_code: string;
  readonly surface: string;
  readonly message: string;
  readonly resource: string | null;
  readonly detail_json: string | null;
  readonly first_seen_at: string;
  readonly last_seen_at: string;
  readonly count: number;
}

export class ClientFailureLog extends Context.Service<
  ClientFailureLog,
  {
    /** Stores a batch with the given identity, then prunes by age and row count. */
    readonly record: (
      reports: ReadonlyArray<ClientFailureReport>,
      identity: ClientFailureIdentity,
    ) => Effect.Effect<void, ClientFailureReportInvalidError | ClientFailureLogError>;
    /**
     * `record`, with the label from the session's `auth_sessions` row and the surface the
     * connection presented, falling back to the row's surface when it presented none.
     */
    readonly recordForConnection: (
      reports: ReadonlyArray<ClientFailureReport>,
      connection: ClientFailureConnection,
    ) => Effect.Effect<void, ClientFailureReportInvalidError | ClientFailureLogError>;
    /** Newest first; `since` is inclusive and never earlier than the retention cutoff. */
    readonly list: (
      input: ClientFailuresListInput,
    ) => Effect.Effect<ReadonlyArray<ClientFailureRecord>, ClientFailureLogError>;
  }
>()("t3/clientFailures/ClientFailureLog") {}

const DetailJson = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));
const encodeDetail = Schema.encodeEffect(DetailJson);
const decodeDetail = Schema.decodeUnknownEffect(DetailJson);

const toRecord = (
  row: ClientFailureRow,
  detail: ClientFailureRecord["detail"],
): ClientFailureRecord => ({
  id: row.id,
  recordedAt: row.recorded_at,
  sessionId: row.session_id === null ? null : AuthSessionId.make(row.session_id),
  clientLabel: row.client_label,
  clientSurface: row.client_surface,
  environmentId: EnvironmentId.make(row.environment_id),
  ...(row.thread_id === null ? {} : { threadId: ThreadId.make(row.thread_id) }),
  // Only `record` writes this table, and it stores a decoded `ClientFailureKind`.
  kind: row.kind as ClientFailureKind,
  reasonCode: row.reason_code,
  surface: row.surface,
  message: row.message,
  ...(row.resource === null ? {} : { resource: row.resource }),
  ...(detail === undefined ? {} : { detail }),
  firstSeenAt: row.first_seen_at,
  lastSeenAt: row.last_seen_at,
  count: row.count,
});

const retentionCutoff = (now: DateTime.Utc) =>
  DateTime.subtract(now, { days: CLIENT_FAILURE_RETENTION_DAYS });

/**
 * Stored times are `formatIso` output, so a client's other ISO spelling is normalized first. The
 * retention cutoff bounds every read: expired rows stay until the next batch prunes them.
 */
const listCutoff = (since: string | undefined, now: DateTime.Utc) => {
  const cutoff = retentionCutoff(now);
  const requested = since === undefined ? Option.none() : DateTime.make(since);
  return DateTime.formatIso(
    Option.match(requested, {
      onNone: () => cutoff,
      onSome: (time) => DateTime.max(DateTime.toUtc(time), cutoff),
    }),
  );
};

const stringColumn = (row: Record<string, unknown> | undefined, column: string) => {
  const value = row?.[column];
  return typeof value === "string" ? value : null;
};

const listLimit = (limit: number | undefined) =>
  Math.min(Math.max(limit ?? CLIENT_FAILURE_LIMITS.listDefault, 1), CLIENT_FAILURE_LIMITS.listMax);

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const storageFailure = (operation: "record" | "list") => (cause: unknown) =>
    new ClientFailureLogError({ operation, cause });

  const record = Effect.fn("ClientFailureLog.record")(function* (
    reports: ReadonlyArray<ClientFailureReport>,
    identity: ClientFailureIdentity,
  ) {
    if (reports.length > CLIENT_FAILURE_LIMITS.reportsPerBatch) {
      return yield* new ClientFailureReportInvalidError({
        detail: `A batch holds at most ${CLIENT_FAILURE_LIMITS.reportsPerBatch} reports.`,
      });
    }
    // Serialized once: the string whose length is checked is the string stored.
    const details = yield* Effect.forEach(reports, (report) =>
      report.detail === undefined ? Effect.succeed(null) : encodeDetail(report.detail),
    ).pipe(
      // `JSON.stringify` throws on a too-deep object, which reaches here as a defect.
      Effect.catchDefect(Effect.fail),
      Effect.mapError(
        () =>
          // oxlint-disable-next-line t3code/require-error-cause -- The RPC error excludes the untrusted report payload from the response.
          new ClientFailureReportInvalidError({
            detail: "detail is not a serializable JSON object.",
          }),
      ),
    );
    const violation = findClientFailureReportViolation(reports, details);
    if (violation !== null) {
      return yield* new ClientFailureReportInvalidError({ detail: violation });
    }
    if (reports.length === 0) return;
    const now = yield* DateTime.now;
    const recordedAt = DateTime.formatIso(now);
    const cutoff = DateTime.formatIso(retentionCutoff(now));
    const pruned = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          for (const [index, report] of reports.entries()) {
            yield* sql`
              INSERT INTO mesura_client_failures (
                id, recorded_at, session_id, client_label, client_surface, environment_id,
                thread_id, kind, reason_code, surface, message, resource, detail_json,
                first_seen_at, last_seen_at, count
              ) VALUES (
                lower(hex(randomblob(16))), ${recordedAt}, ${identity.sessionId},
                ${identity.clientLabel}, ${identity.clientSurface}, ${report.environmentId},
                ${report.threadId ?? null}, ${report.kind}, ${report.reasonCode},
                ${report.surface}, ${report.message}, ${report.resource ?? null},
                ${details[index] ?? null},
                ${report.firstSeenAt}, ${report.lastSeenAt}, ${report.count}
              )
            `;
          }
          const expired = yield* sql<{ readonly id: string }>`
            DELETE FROM mesura_client_failures WHERE recorded_at < ${cutoff} RETURNING id
          `;
          const overflow = yield* sql<{ readonly id: string }>`
            DELETE FROM mesura_client_failures WHERE id IN (
              SELECT id FROM mesura_client_failures
              ORDER BY recorded_at DESC, rowid DESC
              LIMIT -1 OFFSET ${CLIENT_FAILURE_MAX_ROWS}
            ) RETURNING id
          `;
          return expired.length + overflow.length;
        }),
      )
      .pipe(Effect.mapError(storageFailure("record")));
    yield* Effect.logDebug("Client failures stored", { stored: reports.length, pruned });
  });

  const recordForConnection = Effect.fn("ClientFailureLog.recordForConnection")(function* (
    reports: ReadonlyArray<ClientFailureReport>,
    connection: ClientFailureConnection,
  ) {
    // `*`: databases whose migration 41 is a site-local one have no `client_surface` column.
    const rows = yield* sql<Record<string, unknown>>`
      SELECT * FROM auth_sessions WHERE session_id = ${connection.sessionId}
    `.pipe(Effect.mapError(storageFailure("record")));
    yield* record(reports, {
      sessionId: connection.sessionId,
      clientLabel: stringColumn(rows[0], "client_label"),
      clientSurface: connection.clientSurface ?? stringColumn(rows[0], "client_surface"),
    });
  });

  const list = Effect.fn("ClientFailureLog.list")(
    function* (input: ClientFailuresListInput) {
      const since = listCutoff(input.since, yield* DateTime.now);
      const rows = yield* sql<ClientFailureRow>`
        SELECT * FROM mesura_client_failures
        WHERE ${sql.and([
          ...(input.threadId === undefined ? [] : [sql`thread_id = ${input.threadId}`]),
          ...(input.kind === undefined ? [] : [sql`kind = ${input.kind}`]),
          sql`recorded_at >= ${since}`,
        ])}
        ORDER BY recorded_at DESC, rowid DESC
        LIMIT ${listLimit(input.limit)}
      `;
      const records: Array<ClientFailureRecord> = [];
      for (const row of rows) {
        const detail = row.detail_json === null ? undefined : yield* decodeDetail(row.detail_json);
        records.push(toRecord(row, detail));
      }
      return records;
    },
    Effect.mapError(storageFailure("list")),
  );

  return ClientFailureLog.of({ record, recordForConnection, list });
});

export const layer = Layer.effect(ClientFailureLog, make);
