// oxlint-disable effecttsgo/node-builtin-import -- SHA-256 token hashing uses node:crypto synchronously for deterministic SQLite key lookups.
import * as NodeCrypto from "node:crypto";

import { MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2DomainEvent,
  OrchestrationV2ExecutionNode,
  OrchestrationV2ProviderThread,
  OrchestrationV2Run,
  OrchestrationV2RunAttempt,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { type ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  isStableUpdateManagedThreadId,
  StableUpdateInstallationOutcome,
  StableUpdateSupervisorActionOutcome,
  StableUpdateSupervisorAuditStatus,
  StableUpdateSupervisorDriver,
  StableUpdateSupervisorHostStatus,
  type StableUpdateSupervisorActionRecord,
  type StableUpdateSupervisorReport,
} from "@t3tools/contracts/stableUpdates";
import type * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import type * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

export const HostEvidenceTracking = Schema.Struct({
  observedGeneration: Schema.Number,
  reviewedGeneration: Schema.Number,
  digest: Schema.optional(Schema.String),
});
export type HostEvidenceTracking = typeof HostEvidenceTracking.Type;

export type HostEvidenceMap = Readonly<Record<string, HostEvidenceTracking>>;
export type DeliveredEvidenceMap = Readonly<Record<string, number>>;

export const PendingAuditRunSettlement = Schema.Struct({
  runId: Schema.NullOr(RunId),
  driver: StableUpdateSupervisorDriver,
  modelSelection: ModelSelection,
  status: Schema.Literals(["completed", "waiting", "interrupted"]),
  summaryText: Schema.String,
});
export type PendingAuditRunSettlement = typeof PendingAuditRunSettlement.Type;

export const InvestigationStatus = Schema.Literals([
  "reserved",
  "running",
  "completed",
  "waiting",
  "interrupted",
  "failed",
]);
export type InvestigationStatus = typeof InvestigationStatus.Type;

const HostsJson = Schema.fromJsonString(Schema.Array(StableUpdateSupervisorHostStatus));
const HostEvidenceJson = Schema.fromJsonString(Schema.Record(Schema.String, HostEvidenceTracking));
const DeliveredEvidenceJson = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Number));
const FindingsJson = Schema.fromJsonString(Schema.Array(Schema.String));
const PendingSettlementJson = Schema.fromJsonString(PendingAuditRunSettlement);

const decodeHostsJson = Schema.decodeUnknownEffect(HostsJson);
const encodeHostsJson = Schema.encodeSync(HostsJson);
const decodeHostEvidenceJson = Schema.decodeUnknownEffect(HostEvidenceJson);
const encodeHostEvidenceJson = Schema.encodeSync(HostEvidenceJson);
const decodeDeliveredEvidenceJson = Schema.decodeUnknownEffect(DeliveredEvidenceJson);
const encodeDeliveredEvidenceJson = Schema.encodeSync(DeliveredEvidenceJson);
const decodeFindingsJson = Schema.decodeUnknownEffect(FindingsJson);
const encodeFindingsJson = Schema.encodeSync(FindingsJson);
const decodePendingSettlementJson = Schema.decodeUnknownEffect(PendingSettlementJson);
const encodePendingSettlementJson = Schema.encodeSync(PendingSettlementJson);
const decodeAuditStatus = Schema.decodeUnknownEffect(StableUpdateSupervisorAuditStatus);
const decodeInstallation = Schema.decodeUnknownEffect(StableUpdateInstallationOutcome);
const decodeActionOutcome = Schema.decodeUnknownEffect(StableUpdateSupervisorActionOutcome);
const decodeDriver = Schema.decodeUnknownEffect(StableUpdateSupervisorDriver);
const decodeInvestigationStatus = Schema.decodeUnknownEffect(InvestigationStatus);

const AuthorizationStatus = Schema.Literals(["active", "revoked", "completed", "expired"]);
type AuthorizationStatus = typeof AuthorizationStatus.Type;
const decodeAuthStatus = Schema.decodeUnknownEffect(AuthorizationStatus);

export class StableUpdateAuditPersistenceError extends Schema.TaggedError<StableUpdateAuditPersistenceError>()(
  "StableUpdateAuditPersistenceError",
  {
    operation: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Stable update audit persistence failed during ${this.operation}.`;
  }
}

export interface StoredSupervisorAudit {
  readonly updateId: string;
  readonly threadId: ThreadId;
  readonly activeRunId: RunId | null;
  readonly status: StableUpdateSupervisorAuditStatus;
  readonly installation: StableUpdateInstallationOutcome;
  readonly revision: string;
  readonly attemptedRevision: string;
  readonly previousRevision: string;
  readonly modelIndex: number;
  readonly activeAttemptId: string | null;
  readonly generation: number;
  readonly hosts: ReadonlyArray<StableUpdateSupervisorHostStatus>;
  readonly hostEvidence: HostEvidenceMap;
  readonly findings: ReadonlyArray<string>;
  readonly pendingSettlement: PendingAuditRunSettlement | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface StoredSupervisorAuthorization {
  readonly tokenHash: string;
  readonly attemptId: string;
  readonly updateId: string;
  readonly threadId: ThreadId;
  readonly modelIndex: number;
  readonly driver: StableUpdateSupervisorDriver;
  readonly providerInstanceId: ProviderInstanceId;
  readonly model: string;
  readonly deliveredEvidence: DeliveredEvidenceMap;
  readonly status: AuthorizationStatus;
  readonly issuedAt: string;
  readonly expiresAt: string;
  readonly revokedAt: string | null;
}

export interface StoredSupervisorInvestigation {
  readonly investigationId: string;
  readonly updateId: string;
  readonly attemptId: string;
  readonly finding: string;
  readonly threadId: ThreadId;
  readonly worktreePath: string;
  readonly revision: string;
  readonly status: InvestigationStatus;
  readonly activeRunId: RunId | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

interface AuditRow {
  readonly update_id: string;
  readonly thread_id: string;
  readonly active_run_id: string | null;
  readonly status: string;
  readonly installation: string;
  readonly revision: string;
  readonly attempted_revision: string;
  readonly previous_revision: string;
  readonly model_index: number;
  readonly active_attempt_id: string | null;
  readonly generation: number;
  readonly hosts_json: string;
  readonly host_evidence_json: string;
  readonly findings_json: string;
  readonly pending_settlement_json: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

interface AuthorizationRow {
  readonly token_hash: string;
  readonly attempt_id: string;
  readonly update_id: string;
  readonly thread_id: string;
  readonly model_index: number;
  readonly driver: string;
  readonly provider_instance_id: string;
  readonly model: string;
  readonly delivered_evidence_json: string;
  readonly status: string;
  readonly issued_at: string;
  readonly expires_at: string;
  readonly revoked_at: string | null;
}

interface ActionRow {
  readonly action_id: string;
  readonly update_id: string;
  readonly environment_id: string;
  readonly thread_id: string;
  readonly original_run_id: string;
  readonly request_id: string;
  readonly attempt_id: string;
  readonly kind: string;
  readonly outcome: string;
  readonly detail: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

interface InvestigationRow {
  readonly investigation_id: string;
  readonly update_id: string;
  readonly attempt_id: string;
  readonly finding: string;
  readonly thread_id: string;
  readonly worktree_path: string;
  readonly revision: string;
  readonly status: string;
  readonly active_run_id: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

const mapSqlError = (operation: string) => (cause: unknown) =>
  new StableUpdateAuditPersistenceError({ operation, cause });

export function hashSupervisorToken(rawToken: string): string {
  return NodeCrypto.createHash("sha256").update(rawToken, "utf8").digest("hex");
}

export function generateSupervisorToken(): string {
  return `msu_${NodeCrypto.randomBytes(32).toString("base64url")}`;
}

export function generateSupervisorId(prefix: string): string {
  return `${prefix}_${NodeCrypto.randomBytes(12).toString("hex")}`;
}

const decodeAuditRow = Effect.fnUntraced(function* (row: AuditRow) {
  const status = yield* decodeAuditStatus(row.status);
  const installation = yield* decodeInstallation(row.installation);
  const hosts = yield* decodeHostsJson(row.hosts_json);
  const hostEvidence = yield* decodeHostEvidenceJson(row.host_evidence_json || "{}");
  const findings = yield* decodeFindingsJson(row.findings_json);
  const pendingSettlement =
    row.pending_settlement_json === null
      ? null
      : yield* decodePendingSettlementJson(row.pending_settlement_json);
  return {
    updateId: row.update_id,
    threadId: ThreadId.make(row.thread_id),
    activeRunId: row.active_run_id === null ? null : RunId.make(row.active_run_id),
    status,
    installation,
    revision: row.revision,
    attemptedRevision: row.attempted_revision.length > 0 ? row.attempted_revision : row.revision,
    previousRevision: row.previous_revision,
    modelIndex: row.model_index,
    activeAttemptId: row.active_attempt_id,
    generation: row.generation,
    hosts,
    hostEvidence,
    findings,
    pendingSettlement,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  } satisfies StoredSupervisorAudit;
});

const decodeAuthorizationRow = Effect.fnUntraced(function* (row: AuthorizationRow) {
  const driver = yield* decodeDriver(row.driver);
  const status = yield* decodeAuthStatus(row.status);
  const deliveredEvidence = yield* decodeDeliveredEvidenceJson(row.delivered_evidence_json || "{}");
  return {
    tokenHash: row.token_hash,
    attemptId: row.attempt_id,
    updateId: row.update_id,
    threadId: ThreadId.make(row.thread_id),
    modelIndex: row.model_index,
    driver,
    providerInstanceId: ProviderInstanceId.make(
      row.provider_instance_id.length > 0 ? row.provider_instance_id : driver,
    ),
    model: row.model,
    deliveredEvidence,
    status,
    issuedAt: row.issued_at,
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at,
  } satisfies StoredSupervisorAuthorization;
});

const decodeActionRow = Effect.fnUntraced(function* (row: ActionRow) {
  const outcome = yield* decodeActionOutcome(row.outcome);
  return {
    actionId: row.action_id,
    requestId: row.request_id,
    outcome,
    target: {
      updateId: row.update_id,
      environmentId: row.environment_id,
      threadId: ThreadId.make(row.thread_id),
      originalRunId: RunId.make(row.original_run_id),
    },
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  } satisfies StableUpdateSupervisorActionRecord;
});

const decodeInvestigationRow = Effect.fnUntraced(function* (row: InvestigationRow) {
  const status = yield* decodeInvestigationStatus(row.status || "reserved");
  return {
    investigationId: row.investigation_id,
    updateId: row.update_id,
    attemptId: row.attempt_id,
    finding: row.finding,
    threadId: ThreadId.make(row.thread_id),
    worktreePath: row.worktree_path,
    revision: row.revision,
    status,
    activeRunId: row.active_run_id === null ? null : RunId.make(row.active_run_id),
    createdAt: row.created_at,
    updatedAt: row.updated_at.length > 0 ? row.updated_at : row.created_at,
  } satisfies StoredSupervisorInvestigation;
});

/** Lists every thread owned by a durable stable-update supervisor audit. */
export const listSupervisorAuditThreadIds = Effect.fn("StableUpdateAudit.listThreadIds")(function* (
  sql: SqlClient.SqlClient,
) {
  const rows = yield* sql<{ readonly thread_id: string }>`
    SELECT thread_id
    FROM mesura_stable_update_audits
  `.pipe(
    NodeSqliteClient.readOnly,
    Effect.orElseSucceed(() => [] as ReadonlyArray<{ readonly thread_id: string }>),
  );
  return new Set(rows.map((row) => ThreadId.make(row.thread_id)));
});

export function isSupervisorExcludedThread(
  threadId: ThreadId,
  persistedAuditThreads: ReadonlySet<ThreadId>,
): boolean {
  return isStableUpdateManagedThreadId(threadId) || persistedAuditThreads.has(threadId);
}

const selectAuditByUpdateIdQuery = (sql: SqlClient.SqlClient, updateId: string) => sql<AuditRow>`
  SELECT
    update_id,
    thread_id,
    active_run_id,
    status,
    installation,
    revision,
    attempted_revision,
    previous_revision,
    model_index,
    active_attempt_id,
    generation,
    hosts_json,
    host_evidence_json,
    findings_json,
    pending_settlement_json,
    created_at,
    updated_at
  FROM mesura_stable_update_audits
  WHERE update_id = ${updateId}
`;

export const readAudit = Effect.fn("StableUpdateAudit.readAudit")(function* (
  sql: SqlClient.SqlClient,
  updateId: string,
  inTx = false,
) {
  const query = selectAuditByUpdateIdQuery(sql, updateId);
  const rows = yield* (inTx ? query : query.pipe(NodeSqliteClient.readOnly)).pipe(
    Effect.mapError(mapSqlError("read-audit")),
  );
  const row = rows[0];
  if (row === undefined) return undefined;
  return yield* decodeAuditRow(row).pipe(Effect.mapError(mapSqlError("decode-audit")));
});

export const readAuditByThreadId = Effect.fn("StableUpdateAudit.readAuditByThreadId")(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  inTx = false,
) {
  const query = sql<AuditRow>`
    SELECT
      update_id,
      thread_id,
      active_run_id,
      status,
      installation,
      revision,
      attempted_revision,
      previous_revision,
      model_index,
      active_attempt_id,
      generation,
      hosts_json,
      host_evidence_json,
      findings_json,
      pending_settlement_json,
      created_at,
      updated_at
    FROM mesura_stable_update_audits
    WHERE thread_id = ${threadId}
    LIMIT 1
  `;
  const rows = yield* (inTx ? query : query.pipe(NodeSqliteClient.readOnly)).pipe(
    Effect.mapError(mapSqlError("read-audit-by-thread")),
  );
  const row = rows[0];
  if (row === undefined) return undefined;
  return yield* decodeAuditRow(row).pipe(Effect.mapError(mapSqlError("decode-audit")));
});

export const listAudits = Effect.fn("StableUpdateAudit.listAudits")(function* (
  sql: SqlClient.SqlClient,
) {
  const rows = yield* sql<AuditRow>`
    SELECT
      update_id,
      thread_id,
      active_run_id,
      status,
      installation,
      revision,
      attempted_revision,
      previous_revision,
      model_index,
      active_attempt_id,
      generation,
      hosts_json,
      host_evidence_json,
      findings_json,
      pending_settlement_json,
      created_at,
      updated_at
    FROM mesura_stable_update_audits
    ORDER BY created_at ASC, update_id ASC
  `.pipe(NodeSqliteClient.readOnly, Effect.mapError(mapSqlError("list-audits")));
  return yield* Effect.forEach(rows, decodeAuditRow, { concurrency: 1 }).pipe(
    Effect.mapError(mapSqlError("decode-audits")),
  );
});

/**
 * Lightweight change token covering EVERY supervisor audit and action row (including older
 * attempts and same-count outcome/finding updates) without loading full history payloads.
 */
export const readSupervisorHistoryToken = Effect.fn("StableUpdateAudit.readSupervisorHistoryToken")(
  function* (sql: SqlClient.SqlClient) {
    const audits = yield* sql<{
      readonly update_id: string;
      readonly status: string;
      readonly active_run_id: string | null;
      readonly generation: number;
      readonly updated_at: string;
    }>`
      SELECT update_id, status, active_run_id, generation, updated_at
      FROM mesura_stable_update_audits
      ORDER BY update_id ASC
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.orElseSucceed(
        () =>
          [] as ReadonlyArray<{
            readonly update_id: string;
            readonly status: string;
            readonly active_run_id: string | null;
            readonly generation: number;
            readonly updated_at: string;
          }>,
      ),
    );
    const actions = yield* sql<{
      readonly update_id: string;
      readonly action_id: string;
      readonly outcome: string;
      readonly updated_at: string;
    }>`
      SELECT update_id, action_id, outcome, updated_at
      FROM mesura_stable_update_audit_actions
      ORDER BY update_id ASC, action_id ASC
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.orElseSucceed(
        () =>
          [] as ReadonlyArray<{
            readonly update_id: string;
            readonly action_id: string;
            readonly outcome: string;
            readonly updated_at: string;
          }>,
      ),
    );
    const hash = NodeCrypto.createHash("sha256");
    for (const row of audits) {
      hash.update(
        `a:${row.update_id}:${row.status}:${row.active_run_id ?? ""}:${row.generation}:${row.updated_at}\n`,
      );
    }
    for (const row of actions) {
      hash.update(`x:${row.update_id}:${row.action_id}:${row.outcome}:${row.updated_at}\n`);
    }
    return hash.digest("hex").slice(0, 16);
  },
);

export const insertAuditIfAbsent = Effect.fn("StableUpdateAudit.insertAuditIfAbsent")(function* (
  sql: SqlClient.SqlClient,
  audit: StoredSupervisorAudit,
) {
  const hostsJson = encodeHostsJson(audit.hosts);
  const hostEvidenceJson = encodeHostEvidenceJson(audit.hostEvidence);
  const findingsJson = encodeFindingsJson(audit.findings);
  const pendingSettlementJson =
    audit.pendingSettlement === null ? null : encodePendingSettlementJson(audit.pendingSettlement);
  yield* sql`
    INSERT OR IGNORE INTO mesura_stable_update_audits (
      update_id,
      thread_id,
      active_run_id,
      status,
      installation,
      revision,
      attempted_revision,
      previous_revision,
      model_index,
      active_attempt_id,
      generation,
      hosts_json,
      host_evidence_json,
      findings_json,
      pending_settlement_json,
      created_at,
      updated_at
    )
    VALUES (
      ${audit.updateId},
      ${audit.threadId},
      ${audit.activeRunId},
      ${audit.status},
      ${audit.installation},
      ${audit.revision},
      ${audit.attemptedRevision},
      ${audit.previousRevision},
      ${audit.modelIndex},
      ${audit.activeAttemptId},
      ${audit.generation},
      ${hostsJson},
      ${hostEvidenceJson},
      ${findingsJson},
      ${pendingSettlementJson},
      ${audit.createdAt},
      ${audit.updatedAt}
    )
  `.pipe(Effect.mapError(mapSqlError("insert-audit")));
  const stored = yield* readAudit(sql, audit.updateId, true);
  if (stored === undefined) {
    return yield* new StableUpdateAuditPersistenceError({
      operation: "insert-audit-readback",
      cause: `Audit row missing after insert for ${audit.updateId}`,
    });
  }
  return stored;
});

/**
 * Updates ONLY host observation fields and evidence generations inside a generation-guarded
 * transaction. Never mutates lifecycle status, active attempt, model index, or findings,
 * and refuses to touch a stopped audit.
 */
export const updateAuditHostObservations = Effect.fn(
  "StableUpdateAudit.updateAuditHostObservations",
)(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly updateId: string;
    readonly expectedGeneration: number;
    readonly hosts: ReadonlyArray<StableUpdateSupervisorHostStatus>;
    readonly hostEvidence: HostEvidenceMap;
    readonly nowIso: string;
  },
) {
  return yield* sql
    .withTransaction(
      Effect.gen(function* () {
        const current = yield* readAudit(sql, input.updateId, true);
        if (
          current === undefined ||
          current.status === "stopped" ||
          current.generation !== input.expectedGeneration
        ) {
          return undefined;
        }
        const hostsJson = encodeHostsJson(input.hosts);
        const hostEvidenceJson = encodeHostEvidenceJson(input.hostEvidence);
        yield* sql`
          UPDATE mesura_stable_update_audits
          SET
            hosts_json = ${hostsJson},
            host_evidence_json = ${hostEvidenceJson},
            generation = generation + 1,
            updated_at = ${input.nowIso}
          WHERE update_id = ${input.updateId}
            AND generation = ${input.expectedGeneration}
            AND status != 'stopped'
        `;
        return yield* readAudit(sql, input.updateId, true);
      }),
    )
    .pipe(Effect.mapError(mapSqlError("update-audit-host-observations")));
});

export const updateAuditActiveRun = Effect.fn("StableUpdateAudit.updateAuditActiveRun")(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly updateId: string;
    readonly activeRunId: RunId;
    readonly expectedGeneration: number;
    readonly nowIso: string;
  },
) {
  return yield* sql
    .withTransaction(
      Effect.gen(function* () {
        const current = yield* readAudit(sql, input.updateId, true);
        if (
          current === undefined ||
          current.status !== "active" ||
          current.generation !== input.expectedGeneration
        ) {
          return undefined;
        }
        yield* sql`
          UPDATE mesura_stable_update_audits
          SET
            active_run_id = ${input.activeRunId},
            generation = generation + 1,
            updated_at = ${input.nowIso}
          WHERE update_id = ${input.updateId}
            AND generation = ${input.expectedGeneration}
            AND status = 'active'
        `;
        return yield* readAudit(sql, input.updateId, true);
      }),
    )
    .pipe(Effect.mapError(mapSqlError("update-audit-active-run")));
});

/**
 * Atomically revokes any previously active authorization for `updateId`, inserts the new active
 * authorization bound to the concrete provider instance and delivered evidence generations,
 * and binds `active_attempt_id` on the audit row.
 */
export const issueExclusiveAuthorization = Effect.fn(
  "StableUpdateAudit.issueExclusiveAuthorization",
)(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly updateId: string;
    readonly threadId: ThreadId;
    readonly attemptId: string;
    readonly tokenHash: string;
    readonly modelIndex: number;
    readonly driver: StableUpdateSupervisorDriver;
    readonly providerInstanceId: ProviderInstanceId;
    readonly model: string;
    readonly deliveredEvidence: DeliveredEvidenceMap;
    readonly issuedAt: string;
    readonly expiresAt: string;
  },
) {
  return yield* sql
    .withTransaction(
      Effect.gen(function* () {
        const audit = yield* readAudit(sql, input.updateId, true);
        if (audit === undefined || audit.status !== "active") {
          return false;
        }
        yield* sql`
          UPDATE mesura_stable_update_audit_authorizations
          SET status = 'revoked', revoked_at = ${input.issuedAt}
          WHERE update_id = ${input.updateId} AND status = 'active'
        `;
        const deliveredJson = encodeDeliveredEvidenceJson(input.deliveredEvidence);
        yield* sql`
          INSERT INTO mesura_stable_update_audit_authorizations (
            token_hash,
            attempt_id,
            update_id,
            thread_id,
            model_index,
            driver,
            provider_instance_id,
            model,
            delivered_evidence_json,
            status,
            issued_at,
            expires_at,
            revoked_at
          )
          VALUES (
            ${input.tokenHash},
            ${input.attemptId},
            ${input.updateId},
            ${input.threadId},
            ${input.modelIndex},
            ${input.driver},
            ${input.providerInstanceId},
            ${input.model},
            ${deliveredJson},
            'active',
            ${input.issuedAt},
            ${input.expiresAt},
            NULL
          )
        `;
        yield* sql`
          UPDATE mesura_stable_update_audits
          SET
            active_attempt_id = ${input.attemptId},
            model_index = ${input.modelIndex},
            generation = generation + 1,
            updated_at = ${input.issuedAt}
          WHERE update_id = ${input.updateId}
        `;
        return true;
      }),
    )
    .pipe(Effect.mapError(mapSqlError("issue-exclusive-authorization")));
});

export const recordAttemptDeliveredEvidence = Effect.fn(
  "StableUpdateAudit.recordAttemptDeliveredEvidence",
)(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly attemptId: string;
    readonly deliveredEvidence: DeliveredEvidenceMap;
  },
) {
  yield* sql
    .withTransaction(
      Effect.gen(function* () {
        const rows = yield* sql<{ readonly delivered_evidence_json: string }>`
          SELECT delivered_evidence_json
          FROM mesura_stable_update_audit_authorizations
          WHERE attempt_id = ${input.attemptId} AND status = 'active'
          LIMIT 1
        `;
        const row = rows[0];
        if (row === undefined) return;
        const current = yield* decodeDeliveredEvidenceJson(row.delivered_evidence_json || "{}");
        const merged: Record<string, number> = { ...current };
        for (const [envId, generation] of Object.entries(input.deliveredEvidence)) {
          merged[envId] = Math.max(merged[envId] ?? 0, generation);
        }
        const mergedJson = encodeDeliveredEvidenceJson(merged);
        yield* sql`
          UPDATE mesura_stable_update_audit_authorizations
          SET delivered_evidence_json = ${mergedJson}
          WHERE attempt_id = ${input.attemptId} AND status = 'active'
        `;
      }),
    )
    .pipe(Effect.mapError(mapSqlError("record-attempt-delivered-evidence")));
});

export const revokeActiveAuthorizations = Effect.fn("StableUpdateAudit.revokeActiveAuthorizations")(
  function* (
    sql: SqlClient.SqlClient,
    updateId: string,
    nowIso: string,
    status: "revoked" | "completed" | "expired" = "revoked",
  ) {
    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* sql`
            UPDATE mesura_stable_update_audit_authorizations
            SET status = ${status}, revoked_at = ${nowIso}
            WHERE update_id = ${updateId} AND status = 'active'
          `;
          yield* sql`
            UPDATE mesura_stable_update_audits
            SET
              active_attempt_id = NULL,
              generation = generation + 1,
              updated_at = ${nowIso}
            WHERE update_id = ${updateId}
          `;
        }),
      )
      .pipe(Effect.mapError(mapSqlError("revoke-active-authorizations")));
  },
);

export const expireAuthorizationIfMatches = Effect.fn(
  "StableUpdateAudit.expireAuthorizationIfMatches",
)(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly updateId: string;
    readonly attemptId: string;
    readonly nowIso: string;
  },
) {
  return yield* sql
    .withTransaction(
      Effect.gen(function* () {
        yield* sql`
          UPDATE mesura_stable_update_audit_authorizations
          SET status = 'expired', revoked_at = ${input.nowIso}
          WHERE update_id = ${input.updateId}
            AND attempt_id = ${input.attemptId}
            AND status = 'active'
        `;
        const audit = yield* readAudit(sql, input.updateId, true);
        if (audit === undefined || audit.activeAttemptId !== input.attemptId) {
          return false;
        }
        yield* sql`
          UPDATE mesura_stable_update_audits
          SET
            active_attempt_id = NULL,
            generation = generation + 1,
            updated_at = ${input.nowIso}
          WHERE update_id = ${input.updateId}
            AND active_attempt_id = ${input.attemptId}
        `;
        return true;
      }),
    )
    .pipe(Effect.mapError(mapSqlError("expire-authorization-if-matches")));
});

export const transitionAuditStopped = Effect.fn("StableUpdateAudit.transitionAuditStopped")(
  function* (
    sql: SqlClient.SqlClient,
    input: {
      readonly updateId: string;
      readonly buildPendingSettlement: (audit: StoredSupervisorAudit) => PendingAuditRunSettlement;
      readonly nowIso: string;
    },
  ) {
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const current = yield* readAudit(sql, input.updateId, true);
          if (current === undefined) return undefined;
          yield* sql`
            UPDATE mesura_stable_update_audit_authorizations
            SET status = 'revoked', revoked_at = ${input.nowIso}
            WHERE update_id = ${input.updateId} AND status = 'active'
          `;
          if (current.status === "stopped") {
            return current;
          }
          const settlement = input.buildPendingSettlement(current);
          const settlementJson = encodePendingSettlementJson(settlement);
          yield* sql`
            UPDATE mesura_stable_update_audits
            SET
              status = 'stopped',
              active_attempt_id = NULL,
              pending_settlement_json = ${settlementJson},
              generation = generation + 1,
              updated_at = ${input.nowIso}
            WHERE update_id = ${input.updateId}
              AND status != 'stopped'
          `;
          return yield* readAudit(sql, input.updateId, true);
        }),
      )
      .pipe(Effect.mapError(mapSqlError("transition-audit-stopped")));
  },
);

export const transitionAuditFailover = Effect.fn("StableUpdateAudit.transitionAuditFailover")(
  function* (
    sql: SqlClient.SqlClient,
    input: {
      readonly updateId: string;
      readonly expectedAttemptId: string;
      readonly nextModelIndex: number;
      readonly nowIso: string;
    },
  ) {
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const current = yield* readAudit(sql, input.updateId, true);
          if (
            current === undefined ||
            current.status !== "active" ||
            current.activeAttemptId !== input.expectedAttemptId
          ) {
            return false;
          }
          yield* sql`
            UPDATE mesura_stable_update_audit_authorizations
            SET status = 'revoked', revoked_at = ${input.nowIso}
            WHERE update_id = ${input.updateId} AND status = 'active'
          `;
          yield* sql`
            UPDATE mesura_stable_update_audits
            SET
              status = 'active',
              model_index = ${input.nextModelIndex},
              active_attempt_id = NULL,
              generation = generation + 1,
              updated_at = ${input.nowIso}
            WHERE update_id = ${input.updateId}
              AND status = 'active'
              AND active_attempt_id = ${input.expectedAttemptId}
          `;
          return true;
        }),
      )
      .pipe(Effect.mapError(mapSqlError("transition-audit-failover")));
  },
);

export const transitionAuditPending = Effect.fn("StableUpdateAudit.transitionAuditPending")(
  function* (
    sql: SqlClient.SqlClient,
    input: {
      readonly updateId: string;
      readonly expectedAttemptId?: string;
      readonly buildPendingSettlement: (audit: StoredSupervisorAudit) => PendingAuditRunSettlement;
      readonly nowIso: string;
    },
  ) {
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const current = yield* readAudit(sql, input.updateId, true);
          if (current === undefined || current.status !== "active") {
            return undefined;
          }
          if (
            input.expectedAttemptId !== undefined &&
            current.activeAttemptId !== input.expectedAttemptId
          ) {
            return undefined;
          }
          yield* sql`
            UPDATE mesura_stable_update_audit_authorizations
            SET status = 'revoked', revoked_at = ${input.nowIso}
            WHERE update_id = ${input.updateId} AND status = 'active'
          `;
          const settlement = input.buildPendingSettlement(current);
          const settlementJson = encodePendingSettlementJson(settlement);
          yield* sql`
            UPDATE mesura_stable_update_audits
            SET
              status = 'pending',
              model_index = 0,
              active_attempt_id = NULL,
              pending_settlement_json = ${settlementJson},
              generation = generation + 1,
              updated_at = ${input.nowIso}
            WHERE update_id = ${input.updateId}
              AND status = 'active'
          `;
          return yield* readAudit(sql, input.updateId, true);
        }),
      )
      .pipe(Effect.mapError(mapSqlError("transition-audit-pending")));
  },
);

export const transitionAuditReviewed = Effect.fn("StableUpdateAudit.transitionAuditReviewed")(
  function* (
    sql: SqlClient.SqlClient,
    input: {
      readonly updateId: string;
      readonly expectedAttemptId: string;
      readonly localEnvironmentId: string;
      readonly mergeFindings: (existing: ReadonlyArray<string>) => ReadonlyArray<string>;
      readonly buildPendingSettlement: (
        audit: StoredSupervisorAudit,
        reviewedHosts: ReadonlyArray<StableUpdateSupervisorHostStatus>,
        mergedFindings: ReadonlyArray<string>,
      ) => PendingAuditRunSettlement;
      readonly nowIso: string;
    },
  ) {
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const current = yield* readAudit(sql, input.updateId, true);
          if (
            current === undefined ||
            current.status !== "active" ||
            current.activeAttemptId !== input.expectedAttemptId
          ) {
            return undefined;
          }
          const authRows = yield* sql<AuthorizationRow>`
            SELECT
              token_hash,
              attempt_id,
              update_id,
              thread_id,
              model_index,
              driver,
              provider_instance_id,
              model,
              delivered_evidence_json,
              status,
              issued_at,
              expires_at,
              revoked_at
            FROM mesura_stable_update_audit_authorizations
            WHERE attempt_id = ${input.expectedAttemptId}
              AND update_id = ${input.updateId}
              AND status = 'active'
            LIMIT 1
          `;
          const authRow = authRows[0];
          if (authRow === undefined || authRow.expires_at <= input.nowIso) {
            return undefined;
          }
          const deliveredEvidence = yield* decodeDeliveredEvidenceJson(
            authRow.delivered_evidence_json || "{}",
          );
          yield* sql`
            UPDATE mesura_stable_update_audit_authorizations
            SET status = 'completed', revoked_at = ${input.nowIso}
            WHERE update_id = ${input.updateId} AND status = 'active'
          `;

          const nextHostEvidence: Record<string, HostEvidenceTracking> = {
            ...current.hostEvidence,
          };
          let hasPendingObservedHost = false;
          const reviewedHosts: ReadonlyArray<StableUpdateSupervisorHostStatus> = current.hosts.map(
            (host) => {
              const prevTracking = nextHostEvidence[host.environmentId] ?? {
                observedGeneration: host.environmentId === input.localEnvironmentId ? 1 : 0,
                reviewedGeneration: host.review === "reviewed" ? 1 : 0,
              };
              const deliveredGen =
                deliveredEvidence[host.environmentId] ??
                (host.environmentId === input.localEnvironmentId
                  ? prevTracking.observedGeneration
                  : 0);
              const nextReviewedGen = Math.max(prevTracking.reviewedGeneration, deliveredGen);
              nextHostEvidence[host.environmentId] = {
                ...prevTracking,
                reviewedGeneration: nextReviewedGen,
              };
              const isReviewed =
                prevTracking.observedGeneration > 0 &&
                nextReviewedGen >= prevTracking.observedGeneration;
              if (!isReviewed && prevTracking.observedGeneration > nextReviewedGen) {
                hasPendingObservedHost = true;
              }
              return {
                ...host,
                review: isReviewed ? ("reviewed" as const) : ("pending" as const),
              };
            },
          );

          const mergedFindings = input.mergeFindings(current.findings);
          const settlement = input.buildPendingSettlement(current, reviewedHosts, mergedFindings);
          const hostsJson = encodeHostsJson(reviewedHosts);
          const hostEvidenceJson = encodeHostEvidenceJson(nextHostEvidence);
          const findingsJson = encodeFindingsJson(mergedFindings);
          const settlementJson = encodePendingSettlementJson(settlement);
          yield* sql`
            UPDATE mesura_stable_update_audits
            SET
              status = 'reviewed',
              active_attempt_id = NULL,
              hosts_json = ${hostsJson},
              host_evidence_json = ${hostEvidenceJson},
              findings_json = ${findingsJson},
              pending_settlement_json = ${settlementJson},
              generation = generation + 1,
              updated_at = ${input.nowIso}
            WHERE update_id = ${input.updateId}
              AND status = 'active'
              AND active_attempt_id = ${input.expectedAttemptId}
          `;
          const updated = yield* readAudit(sql, input.updateId, true);
          return updated === undefined ? undefined : { audit: updated, hasPendingObservedHost };
        }),
      )
      .pipe(Effect.mapError(mapSqlError("transition-audit-reviewed")));
  },
);

export const transitionAuditReopen = Effect.fn("StableUpdateAudit.transitionAuditReopen")(
  function* (
    sql: SqlClient.SqlClient,
    input: {
      readonly updateId: string;
      readonly expectedGeneration: number;
      readonly nowIso: string;
    },
  ) {
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const current = yield* readAudit(sql, input.updateId, true);
          if (
            current === undefined ||
            current.generation !== input.expectedGeneration ||
            (current.status !== "reviewed" && current.status !== "pending")
          ) {
            return undefined;
          }
          yield* sql`
            UPDATE mesura_stable_update_audits
            SET
              status = 'active',
              model_index = 0,
              active_attempt_id = NULL,
              generation = generation + 1,
              updated_at = ${input.nowIso}
            WHERE update_id = ${input.updateId}
              AND generation = ${input.expectedGeneration}
              AND status IN ('reviewed', 'pending')
          `;
          return yield* readAudit(sql, input.updateId, true);
        }),
      )
      .pipe(Effect.mapError(mapSqlError("transition-audit-reopen")));
  },
);

export const clearPendingSettlement = Effect.fn("StableUpdateAudit.clearPendingSettlement")(
  function* (
    sql: SqlClient.SqlClient,
    input: {
      readonly updateId: string;
      readonly expectedSettlement: PendingAuditRunSettlement;
      readonly nowIso: string;
    },
  ) {
    const expectedJson = encodePendingSettlementJson(input.expectedSettlement);
    yield* sql`
      UPDATE mesura_stable_update_audits
      SET
        pending_settlement_json = NULL,
        generation = generation + 1,
        updated_at = ${input.nowIso}
      WHERE update_id = ${input.updateId}
        AND pending_settlement_json = ${expectedJson}
    `.pipe(Effect.mapError(mapSqlError("clear-pending-settlement")));
  },
);

export const readAuthorizationByToken = Effect.fn("StableUpdateAudit.readAuthorizationByToken")(
  function* (sql: SqlClient.SqlClient, rawToken: string, inTx = false) {
    if (rawToken.trim().length === 0) return undefined;
    const tokenHash = hashSupervisorToken(rawToken);
    const query = sql<AuthorizationRow>`
      SELECT
        token_hash,
        attempt_id,
        update_id,
        thread_id,
        model_index,
        driver,
        provider_instance_id,
        model,
        delivered_evidence_json,
        status,
        issued_at,
        expires_at,
        revoked_at
      FROM mesura_stable_update_audit_authorizations
      WHERE token_hash = ${tokenHash}
    `;
    const rows = yield* (inTx ? query : query.pipe(NodeSqliteClient.readOnly)).pipe(
      Effect.mapError(mapSqlError("read-authorization")),
    );
    const row = rows[0];
    if (row === undefined) return undefined;
    return yield* decodeAuthorizationRow(row).pipe(
      Effect.mapError(mapSqlError("decode-authorization")),
    );
  },
);

export const readAuthorizationByAttemptId = Effect.fn(
  "StableUpdateAudit.readAuthorizationByAttemptId",
)(function* (sql: SqlClient.SqlClient, attemptId: string, inTx = false) {
  const query = sql<AuthorizationRow>`
    SELECT
      token_hash,
      attempt_id,
      update_id,
      thread_id,
      model_index,
      driver,
      provider_instance_id,
      model,
      delivered_evidence_json,
      status,
      issued_at,
      expires_at,
      revoked_at
    FROM mesura_stable_update_audit_authorizations
    WHERE attempt_id = ${attemptId}
    LIMIT 1
  `;
  const rows = yield* (inTx ? query : query.pipe(NodeSqliteClient.readOnly)).pipe(
    Effect.mapError(mapSqlError("read-authorization-by-attempt")),
  );
  const row = rows[0];
  if (row === undefined) return undefined;
  return yield* decodeAuthorizationRow(row).pipe(
    Effect.mapError(mapSqlError("decode-authorization")),
  );
});

export const listActions = Effect.fn("StableUpdateAudit.listActions")(function* (
  sql: SqlClient.SqlClient,
  updateId: string,
  inTx = false,
) {
  const query = sql<ActionRow>`
    SELECT
      action_id,
      update_id,
      environment_id,
      thread_id,
      original_run_id,
      request_id,
      attempt_id,
      kind,
      outcome,
      detail,
      created_at,
      updated_at
    FROM mesura_stable_update_audit_actions
    WHERE update_id = ${updateId}
    ORDER BY created_at ASC, action_id ASC
  `;
  const rows = yield* (inTx ? query : query.pipe(NodeSqliteClient.readOnly)).pipe(
    Effect.mapError(mapSqlError("list-actions")),
  );
  return yield* Effect.forEach(rows, decodeActionRow, { concurrency: 1 }).pipe(
    Effect.mapError(mapSqlError("decode-actions")),
  );
});

/**
 * Reserves a repair action durably as `uncertain` BEFORE any repair effect is sent to a host.
 * Both `(updateId, environmentId, threadId, originalRunId, kind)` and `(updateId, requestId)`
 * are enforced unique in SQLite so retries, distinct request IDs, or crashes mid-repair never
 * repeat delivery.
 */
export const reserveRepairAction = Effect.fn("StableUpdateAudit.reserveRepairAction")(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly actionId: string;
    readonly updateId: string;
    readonly environmentId: string;
    readonly threadId: ThreadId;
    readonly originalRunId: RunId;
    readonly requestId: string;
    readonly attemptId: string;
    readonly tokenHash: string;
    readonly nowIso: string;
  },
) {
  return yield* sql
    .withTransaction(
      Effect.gen(function* () {
        const authRows = yield* sql<AuthorizationRow>`
          SELECT
            token_hash,
            attempt_id,
            update_id,
            thread_id,
            model_index,
            driver,
            provider_instance_id,
            model,
            delivered_evidence_json,
            status,
            issued_at,
            expires_at,
            revoked_at
          FROM mesura_stable_update_audit_authorizations
          WHERE token_hash = ${input.tokenHash}
        `;
        const authRow = authRows[0];
        if (
          authRow === undefined ||
          authRow.status !== "active" ||
          authRow.attempt_id !== input.attemptId ||
          authRow.update_id !== input.updateId ||
          authRow.expires_at <= input.nowIso
        ) {
          return { _tag: "unauthorized" as const };
        }
        const audit = yield* readAudit(sql, input.updateId, true);
        if (
          audit === undefined ||
          audit.status !== "active" ||
          audit.activeAttemptId !== input.attemptId
        ) {
          return { _tag: "unauthorized" as const };
        }
        const existingTarget = yield* sql<ActionRow>`
          SELECT
            action_id,
            update_id,
            environment_id,
            thread_id,
            original_run_id,
            request_id,
            attempt_id,
            kind,
            outcome,
            detail,
            created_at,
            updated_at
          FROM mesura_stable_update_audit_actions
          WHERE update_id = ${input.updateId}
            AND (
              request_id = ${input.requestId}
              OR (
                environment_id = ${input.environmentId}
                AND thread_id = ${input.threadId}
                AND original_run_id = ${input.originalRunId}
                AND kind = 'repair_turn'
              )
            )
          LIMIT 1
        `;
        if (existingTarget.length > 0) {
          const decoded = yield* decodeActionRow(existingTarget[0]!);
          return { _tag: "duplicate" as const, existing: decoded };
        }
        yield* sql`
          INSERT INTO mesura_stable_update_audit_actions (
            action_id,
            update_id,
            environment_id,
            thread_id,
            original_run_id,
            request_id,
            attempt_id,
            kind,
            outcome,
            detail,
            created_at,
            updated_at
          )
          VALUES (
            ${input.actionId},
            ${input.updateId},
            ${input.environmentId},
            ${input.threadId},
            ${input.originalRunId},
            ${input.requestId},
            ${input.attemptId},
            'repair_turn',
            'uncertain',
            NULL,
            ${input.nowIso},
            ${input.nowIso}
          )
        `;
        return { _tag: "reserved" as const };
      }),
    )
    .pipe(Effect.mapError(mapSqlError("reserve-repair-action")));
});

export const markRepairActionApplied = Effect.fn("StableUpdateAudit.markRepairActionApplied")(
  function* (sql: SqlClient.SqlClient, actionId: string, nowIso: string) {
    yield* sql`
      UPDATE mesura_stable_update_audit_actions
      SET outcome = 'applied', updated_at = ${nowIso}
      WHERE action_id = ${actionId}
    `.pipe(Effect.mapError(mapSqlError("mark-repair-action-applied")));
  },
);

export const findInvestigation = Effect.fn("StableUpdateAudit.findInvestigation")(function* (
  sql: SqlClient.SqlClient,
  updateId: string,
  finding: string,
  inTx = false,
) {
  const query = sql<InvestigationRow>`
    SELECT
      investigation_id,
      update_id,
      attempt_id,
      finding,
      thread_id,
      worktree_path,
      revision,
      status,
      active_run_id,
      created_at,
      updated_at
    FROM mesura_stable_update_audit_investigations
    WHERE update_id = ${updateId} AND finding = ${finding}
    LIMIT 1
  `;
  const rows = yield* (inTx ? query : query.pipe(NodeSqliteClient.readOnly)).pipe(
    Effect.mapError(mapSqlError("find-investigation")),
  );
  if (rows[0] === undefined) return undefined;
  return yield* decodeInvestigationRow(rows[0]).pipe(
    Effect.mapError(mapSqlError("decode-investigation")),
  );
});

/**
 * Atomically verifies the active unexpired authorization and inserts a durable `'reserved'`
 * investigation row BEFORE any checkout creation or OrchestratorV2 run publication.
 */
export const reserveInvestigation = Effect.fn("StableUpdateAudit.reserveInvestigation")(function* (
  sql: SqlClient.SqlClient,
  input: {
    readonly investigationId: string;
    readonly updateId: string;
    readonly attemptId: string;
    readonly tokenHash: string;
    readonly finding: string;
    readonly threadId: ThreadId;
    readonly worktreePath: string;
    readonly revision: string;
    readonly nowIso: string;
  },
) {
  return yield* sql
    .withTransaction(
      Effect.gen(function* () {
        const authRows = yield* sql<AuthorizationRow>`
          SELECT
            token_hash,
            attempt_id,
            update_id,
            thread_id,
            model_index,
            driver,
            provider_instance_id,
            model,
            delivered_evidence_json,
            status,
            issued_at,
            expires_at,
            revoked_at
          FROM mesura_stable_update_audit_authorizations
          WHERE token_hash = ${input.tokenHash}
        `;
        const authRow = authRows[0];
        if (
          authRow === undefined ||
          authRow.status !== "active" ||
          authRow.attempt_id !== input.attemptId ||
          authRow.update_id !== input.updateId ||
          authRow.expires_at <= input.nowIso
        ) {
          return { _tag: "unauthorized" as const };
        }
        const audit = yield* readAudit(sql, input.updateId, true);
        if (
          audit === undefined ||
          audit.status !== "active" ||
          audit.activeAttemptId !== input.attemptId
        ) {
          return { _tag: "unauthorized" as const };
        }
        const existing = yield* findInvestigation(sql, input.updateId, input.finding, true);
        if (existing !== undefined) {
          return { _tag: "existing" as const, record: existing };
        }
        yield* sql`
          INSERT INTO mesura_stable_update_audit_investigations (
            investigation_id,
            update_id,
            attempt_id,
            finding,
            thread_id,
            worktree_path,
            revision,
            status,
            active_run_id,
            created_at,
            updated_at
          )
          VALUES (
            ${input.investigationId},
            ${input.updateId},
            ${input.attemptId},
            ${input.finding},
            ${input.threadId},
            ${input.worktreePath},
            ${input.revision},
            'reserved',
            NULL,
            ${input.nowIso},
            ${input.nowIso}
          )
        `;
        const stored = yield* findInvestigation(sql, input.updateId, input.finding, true);
        if (stored === undefined) {
          return yield* new StableUpdateAuditPersistenceError({
            operation: "reserve-investigation-readback",
            cause: `Investigation reservation missing after insert for ${input.updateId}`,
          });
        }
        return { _tag: "reserved" as const, record: stored };
      }),
    )
    .pipe(Effect.mapError(mapSqlError("reserve-investigation")));
});

export const updateInvestigationState = Effect.fn("StableUpdateAudit.updateInvestigationState")(
  function* (
    sql: SqlClient.SqlClient,
    input: {
      readonly investigationId: string;
      readonly status: InvestigationStatus;
      readonly threadId?: ThreadId;
      readonly worktreePath?: string;
      readonly revision?: string;
      readonly activeRunId?: RunId | null;
      readonly nowIso: string;
    },
  ) {
    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const rows = yield* sql<InvestigationRow>`
            SELECT
              investigation_id,
              update_id,
              attempt_id,
              finding,
              thread_id,
              worktree_path,
              revision,
              status,
              active_run_id,
              created_at,
              updated_at
            FROM mesura_stable_update_audit_investigations
            WHERE investigation_id = ${input.investigationId}
            LIMIT 1
          `;
          const row = rows[0];
          if (row === undefined) return;
          yield* sql`
            UPDATE mesura_stable_update_audit_investigations
            SET
              status = ${input.status},
              thread_id = ${input.threadId ?? row.thread_id},
              worktree_path = ${input.worktreePath ?? row.worktree_path},
              revision = ${input.revision ?? row.revision},
              active_run_id = ${input.activeRunId === undefined ? row.active_run_id : input.activeRunId},
              updated_at = ${input.nowIso}
            WHERE investigation_id = ${input.investigationId}
          `;
        }),
      )
      .pipe(Effect.mapError(mapSqlError("update-investigation-state")));
  },
);

export const releaseInvestigationReservation = Effect.fn(
  "StableUpdateAudit.releaseInvestigationReservation",
)(function* (sql: SqlClient.SqlClient, investigationId: string) {
  yield* sql`
    DELETE FROM mesura_stable_update_audit_investigations
    WHERE investigation_id = ${investigationId}
      AND status = 'reserved'
  `.pipe(Effect.mapError(mapSqlError("release-investigation-reservation")));
});

export const listUnsettledInvestigations = Effect.fn(
  "StableUpdateAudit.listUnsettledInvestigations",
)(function* (sql: SqlClient.SqlClient) {
  const rows = yield* sql<InvestigationRow>`
    SELECT
      investigation_id,
      update_id,
      attempt_id,
      finding,
      thread_id,
      worktree_path,
      revision,
      status,
      active_run_id,
      created_at,
      updated_at
    FROM mesura_stable_update_audit_investigations
    WHERE status IN ('reserved', 'running')
    ORDER BY created_at ASC, investigation_id ASC
  `.pipe(NodeSqliteClient.readOnly, Effect.mapError(mapSqlError("list-unsettled-investigations")));
  return yield* Effect.forEach(rows, decodeInvestigationRow, { concurrency: 1 }).pipe(
    Effect.mapError(mapSqlError("decode-unsettled-investigations")),
  );
});

export const buildAuditReport = Effect.fn("StableUpdateAudit.buildAuditReport")(function* (
  sql: SqlClient.SqlClient,
  updateId: string,
): Effect.fn.Return<StableUpdateSupervisorReport | undefined, StableUpdateAuditPersistenceError> {
  const audit = yield* readAudit(sql, updateId);
  if (audit === undefined) return undefined;
  const actions = yield* listActions(sql, updateId);
  return {
    updateId: audit.updateId,
    threadId: audit.threadId,
    ...(audit.status === "active" && audit.activeRunId !== null
      ? { activeRunId: audit.activeRunId }
      : {}),
    status: audit.status,
    hosts: [...audit.hosts],
    actions: [...actions],
    findings: [...audit.findings],
  };
});

export interface StableUpdateAuditRunSyncInput {
  readonly threadId: ThreadId;
  readonly driver: ProviderDriverKind;
  readonly modelSelection: ModelSelection;
  readonly action:
    | { readonly kind: "start"; readonly promptText: string }
    | {
        readonly kind: "settle";
        readonly runId?: RunId;
        readonly status: "completed" | "waiting" | "interrupted";
        readonly summaryText?: string;
      };
}

export function isSupervisorOwnedRun(run: OrchestrationV2Run): boolean {
  return run.userMessageId !== null && run.userMessageId.startsWith("stable-update-audit:");
}

/**
 * Pure event builder for OrchestratorV2's visible, stoppable supervisor audit runs.
 * Lives in the fork module so `Orchestrator.ts` carries only a thin lock-and-write hook.
 */
export function planStableUpdateAuditRunEvents(input: {
  readonly request: StableUpdateAuditRunSyncInput;
  readonly projection: {
    readonly runs: ReadonlyArray<OrchestrationV2Run>;
    readonly attempts: ReadonlyArray<OrchestrationV2RunAttempt>;
    readonly nodes: ReadonlyArray<OrchestrationV2ExecutionNode>;
    readonly providerThreads: ReadonlyArray<OrchestrationV2ProviderThread>;
    readonly messages: ReadonlyArray<OrchestrationV2ConversationMessage>;
  };
  readonly nextTurnItemOrdinal: number;
  readonly idAllocator: IdAllocator.IdAllocatorV2["Service"];
  readonly now: DateTime.Utc;
}): {
  readonly runId: RunId | null;
  readonly events: ReadonlyArray<Omit<OrchestrationV2DomainEvent, "id">>;
} {
  const { request, projection, idAllocator, now } = input;
  if (request.action.kind === "start") {
    const liveRun = projection.runs.findLast(
      (run) =>
        isSupervisorOwnedRun(run) &&
        (run.status === "starting" || run.status === "running" || run.status === "waiting"),
    );
    if (liveRun !== undefined) {
      const updatedRun: OrchestrationV2Run = {
        ...liveRun,
        status: "running",
        startedAt: liveRun.startedAt ?? now,
        providerInstanceId: request.modelSelection.instanceId,
        modelSelection: request.modelSelection,
      };
      return {
        runId: updatedRun.id,
        events: [
          {
            type: "run.updated",
            threadId: request.threadId,
            runId: updatedRun.id,
            nodeId: updatedRun.rootNodeId ?? undefined,
            providerInstanceId: updatedRun.providerInstanceId,
            occurredAt: now,
            payload: updatedRun,
          },
        ],
      };
    }
    const ordinal =
      projection.runs.reduce((max, candidate) => Math.max(max, candidate.ordinal), 0) + 1;
    const runId = idAllocator.derive.run({ threadId: request.threadId, ordinal });
    const existingProviderThread = projection.providerThreads.at(-1);
    const providerThreadId =
      existingProviderThread?.id ??
      idAllocator.derive.providerThread({
        driver: request.driver,
        nativeThreadId: `stable-update-audit:${request.threadId}:${ordinal}`,
        providerInstanceId: request.modelSelection.instanceId,
      });
    const providerThread: OrchestrationV2ProviderThread =
      existingProviderThread === undefined
        ? {
            id: providerThreadId,
            driver: request.driver,
            providerInstanceId: request.modelSelection.instanceId,
            providerSessionId: null,
            appThreadId: request.threadId,
            ownerNodeId: null,
            nativeThreadRef: null,
            nativeConversationHeadRef: null,
            status: "not_loaded",
            firstRunOrdinal: ordinal,
            lastRunOrdinal: ordinal,
            handoffIds: [],
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
          }
        : {
            ...existingProviderThread,
            lastRunOrdinal: ordinal,
            updatedAt: now,
          };
    const attemptId = idAllocator.derive.runAttempt({ runId, attemptOrdinal: 1 });
    const rootNodeId = idAllocator.derive.rootNode({ runId });
    const messageId = MessageId.make(`stable-update-audit:${runId}:prompt`);
    const run: OrchestrationV2Run = {
      id: runId,
      threadId: request.threadId,
      ordinal,
      providerInstanceId: request.modelSelection.instanceId,
      modelSelection: request.modelSelection,
      providerThreadId,
      userMessageId: messageId,
      rootNodeId,
      activeAttemptId: attemptId,
      status: "running",
      queuePosition: null,
      requestedAt: now,
      startedAt: now,
      completedAt: null,
      checkpointId: null,
      contextHandoffId: null,
    };
    const attempt: OrchestrationV2RunAttempt = {
      id: attemptId,
      runId,
      attemptOrdinal: 1,
      rootNodeId,
      providerInstanceId: request.modelSelection.instanceId,
      providerThreadId,
      providerTurnId: null,
      reason: "initial",
      status: "running",
      startedAt: now,
      completedAt: null,
    };
    const rootNode: OrchestrationV2ExecutionNode = {
      id: rootNodeId,
      threadId: request.threadId,
      runId,
      parentNodeId: null,
      rootNodeId,
      kind: "root_turn",
      status: "running",
      countsForRun: true,
      providerThreadId,
      providerTurnId: null,
      nativeItemRef: null,
      runtimeRequestId: null,
      checkpointScopeId: null,
      startedAt: now,
      completedAt: null,
    };
    const message: OrchestrationV2ConversationMessage = {
      createdBy: "system",
      creationSource: "server",
      id: messageId,
      threadId: request.threadId,
      runId,
      nodeId: rootNodeId,
      role: "user",
      text: request.action.promptText,
      attachments: [],
      streaming: false,
      createdAt: now,
      updatedAt: now,
    };
    const turnItem: OrchestrationV2TurnItem = {
      createdBy: "system",
      creationSource: "server",
      id: idAllocator.derive.userTurnItem({ messageId }),
      threadId: request.threadId,
      runId,
      nodeId: rootNodeId,
      providerThreadId,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: input.nextTurnItemOrdinal,
      status: "completed",
      title: null,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
      type: "user_message",
      messageId,
      inputIntent: "turn_start",
      text: request.action.promptText,
      attachments: [],
    };
    return {
      runId,
      events: [
        {
          type: "provider-thread.updated",
          threadId: request.threadId,
          driver: providerThread.driver,
          providerInstanceId: providerThread.providerInstanceId,
          occurredAt: now,
          payload: providerThread,
        },
        {
          type: "run.created",
          threadId: request.threadId,
          runId,
          nodeId: rootNodeId,
          providerInstanceId: request.modelSelection.instanceId,
          occurredAt: now,
          payload: run,
        },
        {
          type: "run-attempt.created",
          threadId: request.threadId,
          runId,
          nodeId: rootNodeId,
          providerInstanceId: request.modelSelection.instanceId,
          occurredAt: now,
          payload: attempt,
        },
        {
          type: "node.updated",
          threadId: request.threadId,
          runId,
          nodeId: rootNodeId,
          providerInstanceId: request.modelSelection.instanceId,
          occurredAt: now,
          payload: rootNode,
        },
        {
          type: "message.updated",
          threadId: request.threadId,
          runId,
          nodeId: rootNodeId,
          providerInstanceId: request.modelSelection.instanceId,
          occurredAt: now,
          payload: message,
        },
        {
          type: "turn-item.updated",
          threadId: request.threadId,
          runId,
          nodeId: rootNodeId,
          providerInstanceId: request.modelSelection.instanceId,
          occurredAt: now,
          payload: turnItem,
        },
      ],
    };
  }

  const settleAction = request.action;
  const targetRun =
    (settleAction.runId === undefined
      ? undefined
      : projection.runs.find(
          (candidate) => candidate.id === settleAction.runId && isSupervisorOwnedRun(candidate),
        )) ?? projection.runs.findLast(isSupervisorOwnedRun);
  if (targetRun === undefined) return { runId: null, events: [] };
  const events: Array<Omit<OrchestrationV2DomainEvent, "id">> = [];
  if (settleAction.summaryText !== undefined && settleAction.summaryText.length > 0) {
    const summaryAlreadyRecorded = projection.messages.some(
      (msg) =>
        msg.runId === targetRun.id &&
        msg.role === "assistant" &&
        msg.text === settleAction.summaryText,
    );
    if (!summaryAlreadyRecorded) {
      const summaryMessageId = MessageId.make(
        `stable-update-audit:${targetRun.id}:summary:${projection.messages.length + 1}`,
      );
      const summaryMessage: OrchestrationV2ConversationMessage = {
        createdBy: "system",
        creationSource: "server",
        id: summaryMessageId,
        threadId: request.threadId,
        runId: targetRun.id,
        nodeId: targetRun.rootNodeId,
        role: "assistant",
        text: settleAction.summaryText,
        attachments: [],
        streaming: false,
        createdAt: now,
        updatedAt: now,
      };
      events.push({
        type: "message.updated",
        threadId: request.threadId,
        runId: targetRun.id,
        nodeId: targetRun.rootNodeId ?? undefined,
        providerInstanceId: targetRun.providerInstanceId,
        occurredAt: now,
        payload: summaryMessage,
      });
    }
  }
  const isTerminal = settleAction.status === "completed" || settleAction.status === "interrupted";
  const alreadyTerminal =
    targetRun.status === "completed" ||
    targetRun.status === "failed" ||
    targetRun.status === "cancelled" ||
    targetRun.status === "interrupted";
  if (!alreadyTerminal && targetRun.status !== settleAction.status) {
    const attempt = projection.attempts.find(
      (candidate) => candidate.id === targetRun.activeAttemptId,
    );
    if (attempt !== undefined && isTerminal) {
      events.push({
        type: "run-attempt.updated",
        threadId: request.threadId,
        runId: targetRun.id,
        nodeId: targetRun.rootNodeId ?? undefined,
        providerInstanceId: targetRun.providerInstanceId,
        occurredAt: now,
        payload: { ...attempt, status: settleAction.status, completedAt: now },
      });
    }
    const rootNode = projection.nodes.find((candidate) => candidate.id === targetRun.rootNodeId);
    if (rootNode !== undefined && isTerminal) {
      events.push({
        type: "node.updated",
        threadId: request.threadId,
        runId: targetRun.id,
        nodeId: rootNode.id,
        providerInstanceId: targetRun.providerInstanceId,
        occurredAt: now,
        payload: { ...rootNode, status: settleAction.status, completedAt: now },
      });
    }
    events.push({
      type: "run.updated",
      threadId: request.threadId,
      runId: targetRun.id,
      nodeId: targetRun.rootNodeId ?? undefined,
      providerInstanceId: targetRun.providerInstanceId,
      occurredAt: now,
      payload: {
        ...targetRun,
        status: settleAction.status,
        completedAt: isTerminal ? now : null,
      },
    });
  }
  return { runId: targetRun.id, events };
}
