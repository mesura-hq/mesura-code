import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { hasMesuraLedgerRows, reconcileMesuraMigrations } from "./reconcileMesuraMigrations.ts";

/**
 * Mesura: the fork's own tables, created with idempotent DDL on every boot after upstream's
 * migrations. A fork table never takes a migration id: the migrator runs only ids above the
 * latest recorded one, so a fork id would hide upstream's next migration under that number.
 * A change to an upstream table still needs a migration and `reconcileMesuraMigrations.ts`.
 */
/** Voice events the prototype stored as v1 thread rows; the UPDATE below moves them. */
const LEGACY_VOICE_EVENT_TYPES = [
  "thread.voice-call-started",
  "thread.voice-transcript-appended",
  "thread.voice-call-ended",
] as const;

/** SQLite uses the index below only for this exact expression. `table` is an alias with its dot. */
export const threadSubthreadMark = (table = "") =>
  `CASE WHEN json_valid(${table}payload_json) THEN json_extract(${table}payload_json, '$.lineage.subthread') END`;

const OBSOLETE_IMAGE_INDEXES = ["idx_mesura_image_messages", "idx_mesura_image_items"];

export const MESURA_SCHEMA_STATEMENTS: ReadonlyArray<string> = [
  ...OBSOLETE_IMAGE_INDEXES.map((name) => `DROP INDEX IF EXISTS ${name}`),
  `CREATE TABLE IF NOT EXISTS mesura_agent_image_snapshots (
    thread_id TEXT NOT NULL,
    source_path TEXT NOT NULL,
    source_id TEXT NOT NULL,
    digest TEXT NOT NULL,
    size_bytes INTEGER NOT NULL,
    captured_at INTEGER NOT NULL,
    PRIMARY KEY (thread_id, source_path, source_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_mesura_agent_image_digest
    ON mesura_agent_image_snapshots(digest, size_bytes)`,
  // The projections own the text. Only direct user messages in opted-in subthreads get a row.
  `CREATE TABLE IF NOT EXISTS mesura_subthread_messages (
    parent_id TEXT NOT NULL,
    child_id TEXT NOT NULL,
    message_id TEXT PRIMARY KEY NOT NULL,
    sequence INTEGER NOT NULL,
    attempt_id TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_mesura_subthread_parent
    ON mesura_subthread_messages(parent_id, sequence)`,
  `CREATE INDEX IF NOT EXISTS idx_mesura_subthread_child
    ON mesura_subthread_messages(child_id)`,
  // `ProjectionStore.listActiveShellIndex` reads the mark here, since upstream's shell index does not
  // hold it and parsing every active thread's payload is what that read avoids.
  `CREATE INDEX IF NOT EXISTS idx_mesura_threads_subthread
    ON orchestration_v2_projection_threads(thread_id, ${threadSubthreadMark()})
    WHERE ${threadSubthreadMark()} IS NOT NULL`,
  // The current agent icon search for each project (`ProjectIconDiscoveryState`
  // JSON). One row per project with a search; absent means no search yet.
  `CREATE TABLE IF NOT EXISTS mesura_project_icon_discovery (
    project_id TEXT PRIMARY KEY NOT NULL,
    state_json TEXT NOT NULL
  )`,
  // One row per device subscribed to Web Push (`push/PushSubscriptions.ts`),
  // keyed by its push endpoint. `preferences_json` is `PushPreferences` JSON.
  `CREATE TABLE IF NOT EXISTS mesura_push_subscriptions (
    endpoint TEXT PRIMARY KEY,
    p256dh TEXT NOT NULL,
    auth TEXT NOT NULL,
    label TEXT NOT NULL,
    preferences_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    last_success_at TEXT,
    last_failure TEXT
  )`,
  // Every push reason each thread has announced (`push/PushDispatcher.ts`),
  // so a repeated or returning state does not push twice. The dispatcher keeps
  // the newest 32 keys per thread.
  `CREATE TABLE IF NOT EXISTS mesura_push_announced (
    thread_id TEXT NOT NULL,
    push_key TEXT NOT NULL,
    sent_at TEXT NOT NULL,
    PRIMARY KEY (thread_id, push_key)
  )`,
  // Voice history (`voice/VoiceHistoryEvents.ts`): events under aggregate kind 'voice', and the
  // rebuildable projection below. The voice prototype stored the same events as v1 thread rows,
  // which `ProjectionMaintenance` deletes once a thread is imported; moving them keeps every ID,
  // sequence and payload, and a subset of a stream's versions stays unique.
  `UPDATE orchestration_events SET aggregate_kind = 'voice'
    WHERE aggregate_kind = 'thread'
      AND event_type IN (${LEGACY_VOICE_EVENT_TYPES.map((type) => `'${type}'`).join(", ")})`,
  // The voice projector reads voice rows and v2 thread deletions in sequence order.
  `CREATE INDEX IF NOT EXISTS idx_mesura_voice_projection_source
    ON orchestration_events(sequence)
    WHERE aggregate_kind = 'voice'
      OR (aggregate_kind = 'thread' AND application_event_version = 2
        AND event_type = 'thread.deleted')`,
  // One row: the last event sequence the voice projection applied. Absent means rebuild.
  `CREATE TABLE IF NOT EXISTS mesura_voice_projection_state (
    projector TEXT PRIMARY KEY NOT NULL,
    last_sequence INTEGER NOT NULL
  )`,
  // `final_sequence` is the owner's transcript boundary: NULL while the call is open and after a
  // server-side end until the owner declares it. `last_sequence` is the highest stored fragment.
  `CREATE TABLE IF NOT EXISTS projection_voice_calls (
    call_id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    owner_key TEXT NOT NULL,
    started_at TEXT NOT NULL,
    ended_at TEXT,
    end_reason TEXT,
    final_sequence INTEGER,
    last_sequence INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE INDEX IF NOT EXISTS idx_projection_voice_calls_thread_started
    ON projection_voice_calls(thread_id, started_at DESC, call_id DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_projection_voice_calls_open
    ON projection_voice_calls(ended_at) WHERE ended_at IS NULL`,
  // Keep client observations across a rebuild of the transcript projection.
  `CREATE TABLE IF NOT EXISTS mesura_voice_diagnostics (
    call_id TEXT PRIMARY KEY,
    setup_json TEXT NOT NULL,
    snapshot_json TEXT,
    event_count INTEGER NOT NULL DEFAULT 0,
    finalized INTEGER NOT NULL DEFAULT 0,
    cleanup_ms INTEGER,
    cleanup_attempts INTEGER,
    cleanup_confirmed INTEGER
  )`,
  // `batch_id` is the batch that first stored each fragment.
  `CREATE TABLE IF NOT EXISTS projection_voice_fragments (
    call_id TEXT NOT NULL,
    sequence INTEGER NOT NULL,
    fragment_id TEXT NOT NULL,
    batch_id TEXT NOT NULL,
    speaker TEXT NOT NULL,
    text TEXT NOT NULL,
    start_offset_ms INTEGER,
    end_offset_ms INTEGER,
    PRIMARY KEY (call_id, sequence)
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_projection_voice_fragments_fragment
    ON projection_voice_fragments(call_id, fragment_id)`,
  `CREATE INDEX IF NOT EXISTS idx_projection_voice_fragments_batch
    ON projection_voice_fragments(call_id, batch_id)`,
  // The complete accepted content of each transcript batch, as a digest, so a re-sent batch ID
  // is compared with the whole request it was first accepted with, also after a replay.
  `CREATE TABLE IF NOT EXISTS projection_voice_batches (
    call_id TEXT NOT NULL,
    batch_id TEXT NOT NULL,
    content_digest TEXT NOT NULL,
    PRIMARY KEY (call_id, batch_id)
  )`,
  // MCP OAuth refresh tokens (`auth/McpRefreshTokens.ts`), stored only as SHA-256 hashes.
  // `access` and `peer_link` restore the signed claims the `auth_sessions` row does not keep.
  // `used_at` marks a rotated token; `replaced_by` is the hash of the token it was rotated into.
  `CREATE TABLE IF NOT EXISTS mesura_mcp_refresh_tokens (
    token_hash TEXT PRIMARY KEY NOT NULL,
    session_id TEXT NOT NULL,
    client_id_hash TEXT NOT NULL,
    access TEXT NOT NULL,
    peer_link INTEGER NOT NULL,
    issued_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    used_at TEXT,
    replaced_by TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_mesura_mcp_refresh_tokens_session
    ON mesura_mcp_refresh_tokens(session_id)`,
  // Boards (`board/BoardStore.ts`). A version's drawing never changes after its insert. Invite
  // and session secrets are stored only as SHA-256 hashes.
  `CREATE TABLE IF NOT EXISTS mesura_boards (
    id TEXT PRIMARY KEY NOT NULL,
    project_id TEXT NOT NULL,
    title TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_mesura_boards_project ON mesura_boards(project_id, updated_at)`,
  `CREATE TABLE IF NOT EXISTS mesura_board_participants (
    id TEXT PRIMARY KEY NOT NULL,
    board_id TEXT NOT NULL,
    role TEXT NOT NULL,
    access TEXT NOT NULL,
    name TEXT,
    invite_hash TEXT,
    session_hash TEXT,
    created_at TEXT NOT NULL,
    expires_at TEXT,
    revoked_at TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_mesura_board_participants_board
    ON mesura_board_participants(board_id, created_at)`,
  `CREATE TABLE IF NOT EXISTS mesura_board_versions (
    id TEXT PRIMARY KEY NOT NULL,
    board_id TEXT NOT NULL,
    label TEXT NOT NULL,
    author_id TEXT NOT NULL,
    parent_id TEXT,
    elements_json TEXT NOT NULL,
    size INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE (board_id, label)
  )`,
  // `size` columns count the characters of the drawing beside them, for the board's total.
  // `review_of` is the version under review, or an empty string for the author's next version.
  `CREATE TABLE IF NOT EXISTS mesura_board_drafts (
    board_id TEXT NOT NULL,
    participant_id TEXT NOT NULL,
    review_of TEXT NOT NULL,
    revision TEXT NOT NULL,
    content_json TEXT NOT NULL,
    size INTEGER NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (board_id, participant_id, review_of)
  )`,
  `CREATE TABLE IF NOT EXISTS mesura_board_annotations (
    id TEXT PRIMARY KEY NOT NULL,
    board_id TEXT NOT NULL,
    version_id TEXT NOT NULL,
    author_id TEXT NOT NULL,
    text TEXT NOT NULL,
    anchor_json TEXT NOT NULL,
    marks_json TEXT NOT NULL,
    mark_count INTEGER NOT NULL,
    size INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    resolved_by TEXT
  )`,
  `CREATE INDEX IF NOT EXISTS idx_mesura_board_annotations_board
    ON mesura_board_annotations(board_id)`,
  `CREATE TABLE IF NOT EXISTS mesura_board_replies (
    id TEXT PRIMARY KEY NOT NULL,
    board_id TEXT NOT NULL,
    annotation_id TEXT NOT NULL,
    author_id TEXT NOT NULL,
    text TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_mesura_board_replies_board ON mesura_board_replies(board_id)`,
  // Usage allocation (`usageAllocation/`). A ledger is one finished month as `UsageMonthLedger`
  // JSON, a reading one change of an account-limits window, a record one user decision.
  `CREATE TABLE IF NOT EXISTS mesura_usage_months (
    month TEXT PRIMARY KEY NOT NULL,
    ledger_json TEXT NOT NULL,
    stored_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS mesura_usage_limit_readings (
    subscription TEXT NOT NULL,
    label TEXT NOT NULL,
    provider_instance_id TEXT,
    window_key TEXT NOT NULL,
    window_minutes INTEGER,
    used_percent REAL NOT NULL,
    resets_at TEXT NOT NULL,
    observed_at TEXT NOT NULL,
    PRIMARY KEY (subscription, window_key, observed_at)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_mesura_usage_limit_readings_reset
    ON mesura_usage_limit_readings(resets_at)`,
  `CREATE TABLE IF NOT EXISTS mesura_usage_allocation_records (
    record_key TEXT PRIMARY KEY NOT NULL,
    record_json TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  // Failures clients reported (`clientFailures/ClientFailureLog.ts`), kept 7 days and at most
  // 5000 rows. The session columns are copied from `auth_sessions` when the report arrives.
  `CREATE TABLE IF NOT EXISTS mesura_client_failures (
    id TEXT PRIMARY KEY,
    recorded_at TEXT NOT NULL,
    session_id TEXT,
    client_label TEXT,
    client_surface TEXT,
    environment_id TEXT NOT NULL,
    thread_id TEXT,
    kind TEXT NOT NULL,
    reason_code TEXT NOT NULL,
    surface TEXT NOT NULL,
    message TEXT NOT NULL,
    resource TEXT,
    detail_json TEXT,
    first_seen_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL,
    count INTEGER NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_mesura_client_failures_recorded
    ON mesura_client_failures(recorded_at)`,
  `CREATE INDEX IF NOT EXISTS idx_mesura_client_failures_thread_recorded
    ON mesura_client_failures(thread_id, recorded_at)`,
  // Stable update cut state, inventory, and process-ownership blocks (`stableUpdates/`).
  `CREATE TABLE IF NOT EXISTS mesura_stable_update_attempts (
    environment_id TEXT NOT NULL,
    update_id TEXT NOT NULL,
    package_id TEXT NOT NULL,
    status TEXT NOT NULL,
    started_at TEXT NOT NULL,
    deadline_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    blockers_json TEXT NOT NULL,
    processes_json TEXT NOT NULL,
    session_roster_json TEXT NOT NULL DEFAULT '[]',
    PRIMARY KEY (environment_id, update_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_mesura_stable_update_attempts_status
    ON mesura_stable_update_attempts(status, deadline_at)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_mesura_stable_update_single_active_cut
    ON mesura_stable_update_attempts((1))
    WHERE status IN ('draining', 'cut')`,
  `CREATE TABLE IF NOT EXISTS mesura_stable_update_turns (
    environment_id TEXT NOT NULL,
    update_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    original_run_id TEXT NOT NULL,
    provider_session_id TEXT,
    continuation_run_id TEXT,
    outcome TEXT NOT NULL,
    blocked_reason TEXT,
    intervention_reason TEXT,
    originally_unstarted INTEGER NOT NULL DEFAULT 0,
    auto_deliver_original INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (environment_id, update_id, thread_id, original_run_id)
  )`,
  `CREATE TABLE IF NOT EXISTS mesura_stable_update_blocked_threads (
    thread_id TEXT PRIMARY KEY NOT NULL,
    environment_id TEXT NOT NULL,
    update_id TEXT NOT NULL,
    provider_session_id TEXT,
    reason TEXT NOT NULL,
    blocked_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_mesura_stable_update_blocked_attempt
    ON mesura_stable_update_blocked_threads(environment_id, update_id)`,
  // Durable provider-prompt delivery intent so recovery distinguishes unclaimed starts,
  // confirmed refusals before prompt, and attempted deliveries with unknown outcome.
  `CREATE TABLE IF NOT EXISTS mesura_stable_update_delivery_intents (
    run_id TEXT NOT NULL,
    attempt_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    status TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (run_id, attempt_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_mesura_stable_update_delivery_intents_run
    ON mesura_stable_update_delivery_intents(run_id, status)`,
  // Durable queue wakeups deferred while a stable-update cut paused run-end transitions.
  `CREATE TABLE IF NOT EXISTS mesura_stable_update_deferred_queue_wakes (
    thread_id TEXT PRIMARY KEY NOT NULL,
    failed_run_id TEXT,
    ended_run_id TEXT,
    environment_id TEXT,
    update_id TEXT,
    created_at TEXT NOT NULL
  )`,
  // Durable gated scheduled task occurrences tracked across a stable-update cut.
  `CREATE TABLE IF NOT EXISTS mesura_stable_update_scheduled_gates (
    task_id TEXT NOT NULL,
    slot_at TEXT NOT NULL,
    thread_id TEXT,
    state TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (task_id, slot_at)
  )`,
  // Durable stable-update supervisor audits, single active authorization per update,
  // idempotent repair actions, and isolated defect investigations (`stableUpdates/audit.ts`).
  `CREATE TABLE IF NOT EXISTS mesura_stable_update_audits (
    update_id TEXT PRIMARY KEY NOT NULL,
    thread_id TEXT UNIQUE NOT NULL,
    active_run_id TEXT,
    status TEXT NOT NULL,
    installation TEXT NOT NULL,
    revision TEXT NOT NULL,
    attempted_revision TEXT NOT NULL DEFAULT '',
    previous_revision TEXT NOT NULL,
    model_index INTEGER NOT NULL DEFAULT 0,
    active_attempt_id TEXT,
    generation INTEGER NOT NULL DEFAULT 1,
    hosts_json TEXT NOT NULL,
    host_evidence_json TEXT NOT NULL DEFAULT '{}',
    findings_json TEXT NOT NULL,
    pending_settlement_json TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS idx_mesura_stable_update_audits_status
    ON mesura_stable_update_audits(status, updated_at)`,
  `CREATE TABLE IF NOT EXISTS mesura_stable_update_audit_authorizations (
    token_hash TEXT PRIMARY KEY NOT NULL,
    attempt_id TEXT UNIQUE NOT NULL,
    update_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    model_index INTEGER NOT NULL,
    driver TEXT NOT NULL,
    provider_instance_id TEXT NOT NULL DEFAULT '',
    model TEXT NOT NULL,
    delivered_evidence_json TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL,
    issued_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    revoked_at TEXT
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_mesura_stable_update_single_active_auth
    ON mesura_stable_update_audit_authorizations(update_id)
    WHERE status = 'active'`,
  `CREATE INDEX IF NOT EXISTS idx_mesura_stable_update_auth_thread
    ON mesura_stable_update_audit_authorizations(thread_id, status)`,
  `CREATE TABLE IF NOT EXISTS mesura_stable_update_audit_actions (
    action_id TEXT PRIMARY KEY NOT NULL,
    update_id TEXT NOT NULL,
    environment_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    original_run_id TEXT NOT NULL,
    request_id TEXT NOT NULL,
    attempt_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    outcome TEXT NOT NULL,
    detail TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_mesura_stable_update_action_target
    ON mesura_stable_update_audit_actions(update_id, environment_id, thread_id, original_run_id, kind)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_mesura_stable_update_action_request
    ON mesura_stable_update_audit_actions(update_id, request_id)`,
  `CREATE TABLE IF NOT EXISTS mesura_stable_update_audit_investigations (
    investigation_id TEXT PRIMARY KEY NOT NULL,
    update_id TEXT NOT NULL,
    attempt_id TEXT NOT NULL,
    finding TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    worktree_path TEXT NOT NULL,
    revision TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'reserved',
    active_run_id TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT ''
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_mesura_stable_update_investigation_finding
    ON mesura_stable_update_audit_investigations(update_id, finding)`,
];

const SCHEMA_OBJECT_NAMES = MESURA_SCHEMA_STATEMENTS.flatMap((statement) => {
  const name = /IF NOT EXISTS\s+(\w+)/u.exec(statement)?.[1];
  return name === undefined ? [] : [name];
});

/**
 * Read-only, so a CLI start on a current database takes no write lock (upstream's
 * `hasPendingMigrations` rule). A statement that is neither `IF NOT EXISTS` DDL nor the
 * voice-row UPDATE needs its own check here.
 */
const isMesuraSchemaCurrent = Effect.fn("isMesuraSchemaCurrent")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const present = yield* sql<{ readonly name: string }>`
    SELECT name FROM sqlite_master WHERE name IN ${sql.in([...SCHEMA_OBJECT_NAMES, ...OBSOLETE_IMAGE_INDEXES])}
  `;
  if (present.length < SCHEMA_OBJECT_NAMES.length) return false;
  if (present.some(({ name }) => OBSOLETE_IMAGE_INDEXES.includes(name))) return false;
  const legacyVoiceRows = yield* sql`
    SELECT 1 FROM orchestration_events
    WHERE aggregate_kind = 'thread' AND event_type IN ${sql.in(LEGACY_VOICE_EVENT_TYPES)}
    LIMIT 1
  `;
  return legacyVoiceRows.length === 0;
});

export const ensureMesuraSchema = Effect.fn("ensureMesuraSchema")(function* () {
  if (yield* isMesuraSchemaCurrent()) return;
  const sql = yield* SqlClient.SqlClient;
  for (const statement of MESURA_SCHEMA_STATEMENTS) {
    yield* sql.unsafe(statement);
  }
});

/** The fork's part of `runMigrations`, for a start that skips it because the ledger is current. */
export const ensureMesuraDatabase = Effect.fn("ensureMesuraDatabase")(function* () {
  if (yield* hasMesuraLedgerRows()) yield* reconcileMesuraMigrations();
  yield* ensureMesuraSchema();
});
