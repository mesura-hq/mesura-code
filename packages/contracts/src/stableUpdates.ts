import * as Schema from "effect/Schema";

import { ProjectId, RunId, ThreadId } from "./baseSchemas.ts";

/**
 * Mesura Phase 3+: shared contracts for the Vigilia stable-update supervisor,
 * its bounded tool surface, model failover chain, and durable audit reports.
 */
export const STABLE_UPDATE_SUPERVISOR_PROJECT_ID = ProjectId.make("mesura-stable-updates");
export const STABLE_UPDATE_SUPERVISOR_THREAD_PREFIX = "thread:stable-update-audit:" as const;
export const STABLE_UPDATE_INVESTIGATION_THREAD_PREFIX =
  "thread:stable-update-investigation:" as const;
export const STABLE_UPDATE_SOURCE_REPO_ENV = "MESURA_STABLE_UPDATE_SOURCE_REPO" as const;
export const STABLE_UPDATE_SUPERVISOR_MCP_SERVER_NAME = "mesura_stable_update_supervisor" as const;

export const STABLE_UPDATE_INSPECT_TOOL = "stable_update_inspect" as const;
export const STABLE_UPDATE_REPAIR_TURN_TOOL = "stable_update_repair_turn" as const;
export const STABLE_UPDATE_INVESTIGATE_DEFECT_TOOL = "stable_update_investigate_defect" as const;

export const STABLE_UPDATE_SUPERVISOR_TOOL_NAMES = [
  STABLE_UPDATE_INSPECT_TOOL,
  STABLE_UPDATE_REPAIR_TURN_TOOL,
  STABLE_UPDATE_INVESTIGATE_DEFECT_TOOL,
] as const;

export const StableUpdateSupervisorToolName = Schema.Literals([
  STABLE_UPDATE_INSPECT_TOOL,
  STABLE_UPDATE_REPAIR_TURN_TOOL,
  STABLE_UPDATE_INVESTIGATE_DEFECT_TOOL,
]);
export type StableUpdateSupervisorToolName = typeof StableUpdateSupervisorToolName.Type;

export const StableUpdateSupervisorDriver = Schema.Literals([
  "codex",
  "claudeAgent",
  "antigravity",
]);
export type StableUpdateSupervisorDriver = typeof StableUpdateSupervisorDriver.Type;

export const StableUpdateSupervisorModelStep = Schema.Struct({
  driver: StableUpdateSupervisorDriver,
  model: Schema.String,
  options: Schema.Record(Schema.String, Schema.Unknown),
});
export type StableUpdateSupervisorModelStep = typeof StableUpdateSupervisorModelStep.Type;

/**
 * Required failover order from actualizacion-estable.md:
 * 1. Codex gpt-6.2-sol (reasoningEffort=high)
 * 2. Claude Code claude-opus-5-5 (effort=medium)
 * 3. Antigravity gemini-4-neon (thought_level=medium)
 */
export const STABLE_UPDATE_SUPERVISOR_MODEL_CHAIN: ReadonlyArray<StableUpdateSupervisorModelStep> =
  [
    {
      driver: "codex",
      model: "gpt-6.2-sol",
      options: { reasoningEffort: "high" },
    },
    {
      driver: "claudeAgent",
      model: "claude-opus-5-5",
      options: { effort: "medium" },
    },
    {
      driver: "antigravity",
      model: "gemini-4-neon",
      options: { thought_level: "medium" },
    },
  ];

export const StableUpdateInstallationOutcome = Schema.Literals(["committed", "rolled-back"]);
export type StableUpdateInstallationOutcome = typeof StableUpdateInstallationOutcome.Type;

export const StableUpdateSupervisorAuditStatus = Schema.Literals([
  "active",
  "pending",
  "reviewed",
  "stopped",
]);
export type StableUpdateSupervisorAuditStatus = typeof StableUpdateSupervisorAuditStatus.Type;

export const StableUpdateHostReviewStatus = Schema.Literals(["pending", "reviewed"]);
export type StableUpdateHostReviewStatus = typeof StableUpdateHostReviewStatus.Type;

export const StableUpdateSupervisorHostStatus = Schema.Struct({
  environmentId: Schema.String,
  revision: Schema.optional(Schema.String),
  installation: Schema.optional(StableUpdateInstallationOutcome),
  review: StableUpdateHostReviewStatus,
});
export type StableUpdateSupervisorHostStatus = typeof StableUpdateSupervisorHostStatus.Type;

export const StableUpdateSupervisorRepairTarget = Schema.Struct({
  updateId: Schema.String,
  environmentId: Schema.String,
  threadId: ThreadId,
  originalRunId: RunId,
});
export type StableUpdateSupervisorRepairTarget = typeof StableUpdateSupervisorRepairTarget.Type;

export const StableUpdateSupervisorActionOutcome = Schema.Literals(["applied", "uncertain"]);
export type StableUpdateSupervisorActionOutcome = typeof StableUpdateSupervisorActionOutcome.Type;

export const StableUpdateSupervisorActionRecord = Schema.Struct({
  actionId: Schema.String,
  requestId: Schema.String,
  outcome: StableUpdateSupervisorActionOutcome,
  target: StableUpdateSupervisorRepairTarget,
  createdAt: Schema.String,
  updatedAt: Schema.String,
});
export type StableUpdateSupervisorActionRecord = typeof StableUpdateSupervisorActionRecord.Type;

export const StableUpdateSupervisorInvestigationRequest = Schema.Struct({
  updateId: Schema.String,
  finding: Schema.String,
  workspace: Schema.Literal("isolated-worktree"),
  requireTests: Schema.Literal(true),
  allowPublish: Schema.Literal(false),
  allowMerge: Schema.Literal(false),
  allowInstallationChanges: Schema.Literal(false),
});
export type StableUpdateSupervisorInvestigationRequest =
  typeof StableUpdateSupervisorInvestigationRequest.Type;

export const StableUpdateSupervisorReport = Schema.Struct({
  updateId: Schema.String,
  threadId: ThreadId,
  activeRunId: Schema.optional(Schema.NullOr(RunId)),
  status: StableUpdateSupervisorAuditStatus,
  hosts: Schema.Array(StableUpdateSupervisorHostStatus),
  actions: Schema.Array(StableUpdateSupervisorActionRecord),
  findings: Schema.Array(Schema.String),
});
export type StableUpdateSupervisorReport = typeof StableUpdateSupervisorReport.Type;

export const StableUpdateSupervisorProviderResult = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("unavailable"),
    reason: Schema.optional(Schema.String),
  }),
  Schema.Struct({
    kind: Schema.Literal("reviewed"),
    findings: Schema.Array(Schema.String),
  }),
]);
export type StableUpdateSupervisorProviderResult = typeof StableUpdateSupervisorProviderResult.Type;

export function makeStableUpdateAuditThreadId(updateId: string): ThreadId {
  return ThreadId.make(`${STABLE_UPDATE_SUPERVISOR_THREAD_PREFIX}${updateId}`);
}

export function isStableUpdateSupervisorThreadId(threadId: ThreadId | string | undefined): boolean {
  return (
    typeof threadId === "string" && threadId.startsWith(STABLE_UPDATE_SUPERVISOR_THREAD_PREFIX)
  );
}

export function isStableUpdateInvestigationThreadId(
  threadId: ThreadId | string | undefined,
): boolean {
  return (
    typeof threadId === "string" && threadId.startsWith(STABLE_UPDATE_INVESTIGATION_THREAD_PREFIX)
  );
}

export function isStableUpdateManagedThreadId(threadId: ThreadId | string | undefined): boolean {
  return (
    isStableUpdateSupervisorThreadId(threadId) || isStableUpdateInvestigationThreadId(threadId)
  );
}

/**
 * Mesura Phase 4+: shared contracts for stable-revision preparation, explicit user authorization,
 * paired-host distribution, reconnect recovery, and durable per-host history.
 */
export const STABLE_UPDATES_WS_METHODS = {
  authorize: "stableUpdates.authorize",
  history: "stableUpdates.history",
  status: "stableUpdates.status",
  cancel: "stableUpdates.cancel",
  retry: "stableUpdates.retry",
  retryLocalTurn: "stableUpdates.retryLocalTurn",
  stopSupervisor: "stableUpdates.stopSupervisor",
  reportClientWork: "stableUpdates.reportClientWork",
} as const;

export const STABLE_UPDATE_PEER_ROUTES = {
  status: "/_mesura/peer/stable-update/status",
  preloadFile: "/_mesura/peer/stable-update/preload-file",
  preloadFinalize: "/_mesura/peer/stable-update/preload-finalize",
  handoff: "/_mesura/peer/stable-update/handoff",
  cancel: "/_mesura/peer/stable-update/cancel",
  receipt: "/_mesura/peer/stable-update/receipt",
  repair: "/_mesura/peer/stable-update/repair",
  repairConfirm: "/_mesura/peer/stable-update/repair-confirm",
  attemptState: "/_mesura/peer/stable-update/attempt-state",
} as const;

export const STABLE_UPDATE_QUIET_PERIOD_MS = 15 * 60 * 1_000;
export const STABLE_UPDATE_BLOCKER_WAIT_MS = 5 * 60 * 1_000;
export const STABLE_UPDATE_COORDINATOR_ENV_ID =
  "MESURA_STABLE_UPDATE_COORDINATOR_ENVIRONMENT_ID" as const;
export const STABLE_UPDATE_LAPTOP_ENV_ID = "MESURA_STABLE_UPDATE_LAPTOP_ENVIRONMENT_ID" as const;
export const STABLE_UPDATE_TRUSTED_SOURCE_ENV = "MESURA_STABLE_UPDATE_TRUSTED_SOURCE" as const;
export const STABLE_UPDATE_CHECKS_API_BASE_URL_ENV =
  "MESURA_STABLE_UPDATE_CHECKS_API_BASE_URL" as const;
export const STABLE_UPDATE_TRUSTED_SOURCE_DEFAULT = "https://github.com/mesura-hq/mesura-code";

export const StableUpdateHostRoleSchema = Schema.Literals(["vigilia", "desktop"]);
export type StableUpdateHostRoleContract = typeof StableUpdateHostRoleSchema.Type;

export const StableUpdateConnectionKind = Schema.Literals([
  "offline",
  "metered",
  "unmetered",
  "unknown",
]);
export type StableUpdateConnectionKind = typeof StableUpdateConnectionKind.Type;

export const StableUpdateBuildPriority = Schema.Literals(["background", "interactive"]);
export type StableUpdateBuildPriority = typeof StableUpdateBuildPriority.Type;

export const StableUpdatePullRequest = Schema.Struct({
  number: Schema.Int,
  title: Schema.String,
  url: Schema.String,
});
export type StableUpdatePullRequest = typeof StableUpdatePullRequest.Type;

export const StableUpdatePullRequestInterval = Schema.Struct({
  entries: Schema.Array(StableUpdatePullRequest),
  complete: Schema.Boolean,
});
export type StableUpdatePullRequestInterval = typeof StableUpdatePullRequestInterval.Type;

export const StableUpdateHostAttemptStatus = Schema.Literals([
  "pending",
  "committed",
  "rolled-back",
  "deferred",
  "cancelled",
]);
export type StableUpdateHostAttemptStatus = typeof StableUpdateHostAttemptStatus.Type;

export const StableUpdateHostPendingReason = Schema.Literals([
  "offline",
  "metered",
  "unknown-network",
  "draft",
  "terminal",
  "active-use",
  "blocker-timeout",
  "handoff-in-flight",
  "uncertain-handoff",
  "awaiting-receipt",
  "incompatible",
  "verification-failed",
  "cancelling",
  "cancelled",
]);
export type StableUpdateHostPendingReason = typeof StableUpdateHostPendingReason.Type;

export const StableUpdateInventoryTurnContract = Schema.Struct({
  threadId: ThreadId,
  originalRunId: RunId,
  continuationRunId: Schema.optional(RunId),
  outcome: Schema.Literals(["pending", "resumed", "completed", "stopped", "skipped"]),
});
export type StableUpdateInventoryTurnContract = typeof StableUpdateInventoryTurnContract.Type;

export const StableUpdateInventoryBlockerKind = Schema.Literals([
  "approval",
  "secret",
  "uncertain-operation",
  "unrecoverable-session",
]);
export type StableUpdateInventoryBlockerKind = typeof StableUpdateInventoryBlockerKind.Type;

export const StableUpdateInventoryBlockerContract = Schema.Struct({
  kind: StableUpdateInventoryBlockerKind,
  threadId: ThreadId,
});
export type StableUpdateInventoryBlockerContract = typeof StableUpdateInventoryBlockerContract.Type;

export const StableUpdateInventoryContract = Schema.Struct({
  environmentId: Schema.String,
  updateId: Schema.String,
  packageId: Schema.String,
  status: Schema.Literals(["draining", "deferred", "cancelled", "cut", "recovering"]),
  blockers: Schema.Array(StableUpdateInventoryBlockerContract),
  turns: Schema.Array(StableUpdateInventoryTurnContract),
});
export type StableUpdateInventoryContract = typeof StableUpdateInventoryContract.Type;

export const StableUpdateInstallerReceiptContract = Schema.Struct({
  requestedRevision: Schema.String,
  installedRevision: Schema.String,
  installation: StableUpdateInstallationOutcome,
  startedAt: Schema.optional(Schema.String),
  finishedAt: Schema.String,
  readyAt: Schema.optional(Schema.NullOr(Schema.String)),
  inventory: StableUpdateInventoryContract,
});
export type StableUpdateInstallerReceiptContract = typeof StableUpdateInstallerReceiptContract.Type;

export const StableUpdateHostPhase = Schema.Literals([
  "preparing",
  "waiting",
  "cut",
  "reconnecting",
]);
export type StableUpdateHostPhase = typeof StableUpdateHostPhase.Type;

export const StableUpdateLiveBlocker = Schema.Struct({
  kind: StableUpdateInventoryBlockerKind,
  threadId: ThreadId,
  expiresAt: Schema.optional(Schema.String),
});
export type StableUpdateLiveBlocker = typeof StableUpdateLiveBlocker.Type;

export const StableUpdateHostHistory = Schema.Struct({
  environmentId: Schema.String,
  role: StableUpdateHostRoleSchema,
  previousRevision: Schema.String,
  installedRevision: Schema.String,
  status: StableUpdateHostAttemptStatus,
  pendingReason: Schema.optional(StableUpdateHostPendingReason),
  retryAvailable: Schema.Boolean,
  canCancel: Schema.Boolean,
  startedAt: Schema.optional(Schema.String),
  finishedAt: Schema.optional(Schema.String),
  deferredAt: Schema.optional(Schema.String),
  pullRequests: StableUpdatePullRequestInterval,
  receipt: Schema.optional(StableUpdateInstallerReceiptContract),
  interruptionMs: Schema.optional(Schema.Number),
});
export type StableUpdateHostHistory = typeof StableUpdateHostHistory.Type;

export const StableUpdateAttempt = Schema.Struct({
  updateId: Schema.String,
  revision: Schema.String,
  idempotencyKey: Schema.optional(Schema.String),
  authorizedAt: Schema.String,
  authorizedBySessionId: Schema.String,
  authorizedBySurface: Schema.String,
  hosts: Schema.Array(StableUpdateHostHistory),
  supervisor: Schema.optional(StableUpdateSupervisorReport),
});
export type StableUpdateAttempt = typeof StableUpdateAttempt.Type;

export const StableUpdateHostLiveStatus = Schema.Struct({
  environmentId: Schema.String,
  role: StableUpdateHostRoleSchema,
  installedRevision: Schema.optional(Schema.String),
  connection: StableUpdateConnectionKind,
  preloadedRevisions: Schema.Array(Schema.String),
  pendingReason: Schema.optional(StableUpdateHostPendingReason),
  phase: Schema.optional(StableUpdateHostPhase),
  blocker: Schema.optional(StableUpdateLiveBlocker),
  waitExpiresAt: Schema.optional(Schema.String),
});
export type StableUpdateHostLiveStatus = typeof StableUpdateHostLiveStatus.Type;

export const StableUpdateStatusSnapshot = Schema.Struct({
  currentMainRevision: Schema.optional(Schema.String),
  quietSince: Schema.optional(Schema.String),
  quietPeriodMs: Schema.Int,
  preparedRevisions: Schema.Array(Schema.String),
  activeAttempt: Schema.optional(StableUpdateAttempt),
  latestAttempt: Schema.optional(StableUpdateAttempt),
  historyRevision: Schema.optional(Schema.String),
  hosts: Schema.Array(StableUpdateHostLiveStatus),
});
export type StableUpdateStatusSnapshot = typeof StableUpdateStatusSnapshot.Type;

export const StableUpdateStatusInput = Schema.Struct({
  refreshPeer: Schema.optional(Schema.Boolean),
});
export type StableUpdateStatusInput = typeof StableUpdateStatusInput.Type;

export const StableUpdateStopSupervisorInput = Schema.Struct({
  updateId: Schema.String,
});
export type StableUpdateStopSupervisorInput = typeof StableUpdateStopSupervisorInput.Type;

export const StableUpdateAuthorizeInput = Schema.Struct({
  revision: Schema.String,
  idempotencyKey: Schema.optional(Schema.String),
});
export type StableUpdateAuthorizeInput = typeof StableUpdateAuthorizeInput.Type;

export const StableUpdateCancelInput = Schema.Struct({
  updateId: Schema.String,
  environmentId: Schema.optional(Schema.String),
});
export type StableUpdateCancelInput = typeof StableUpdateCancelInput.Type;

export const StableUpdateRetryInput = Schema.Struct({
  updateId: Schema.String,
  environmentId: Schema.String,
  threadId: Schema.optional(ThreadId),
  originalRunId: Schema.optional(RunId),
});
export type StableUpdateRetryInput = typeof StableUpdateRetryInput.Type;

export const StableUpdateRetryLocalTurnInput = Schema.Struct({
  updateId: Schema.String,
  environmentId: Schema.String,
  threadId: ThreadId,
  originalRunId: RunId,
});
export type StableUpdateRetryLocalTurnInput = typeof StableUpdateRetryLocalTurnInput.Type;

export const StableUpdateClientWorkReportInput = Schema.Struct({
  unsavedDrafts: Schema.Array(Schema.String),
  inUse: Schema.Boolean,
  connection: Schema.optional(StableUpdateConnectionKind),
});
export type StableUpdateClientWorkReportInput = typeof StableUpdateClientWorkReportInput.Type;

export const StableUpdateWorkStateContract = Schema.Struct({
  unsavedDrafts: Schema.Array(Schema.String),
  activeTerminals: Schema.Array(Schema.String),
  inUse: Schema.Boolean,
});
export type StableUpdateWorkStateContract = typeof StableUpdateWorkStateContract.Type;

export const StableUpdatePeerLiveAttempt = Schema.Struct({
  updateId: Schema.String,
  phase: StableUpdateHostPhase,
  blocker: Schema.optional(StableUpdateLiveBlocker),
  waitExpiresAt: Schema.optional(Schema.String),
});
export type StableUpdatePeerLiveAttempt = typeof StableUpdatePeerLiveAttempt.Type;

export const StableUpdatePeerStatusResponse = Schema.Struct({
  environmentId: Schema.String,
  role: StableUpdateHostRoleSchema,
  installedRevision: Schema.String,
  installedPackageId: Schema.optional(Schema.String),
  installedManifestSha256: Schema.optional(Schema.String),
  orchestrationProtocolVersion: Schema.optional(Schema.Int),
  supportedProtocolVersions: Schema.optional(Schema.Array(Schema.Int)),
  connection: StableUpdateConnectionKind,
  work: Schema.optional(StableUpdateWorkStateContract),
  activeAttempt: Schema.optional(StableUpdatePeerLiveAttempt),
});
export type StableUpdatePeerStatusResponse = typeof StableUpdatePeerStatusResponse.Type;

export const StableUpdatePeerPreloadFinalizeResponse = Schema.Struct({
  ok: Schema.Literal(true),
  packageDirectory: Schema.String,
  packageId: Schema.String,
  sha256: Schema.String,
  manifestSha256: Schema.optional(Schema.String),
});
export type StableUpdatePeerPreloadFinalizeResponse =
  typeof StableUpdatePeerPreloadFinalizeResponse.Type;

export const StableUpdatePeerHandoffResponse = Schema.Struct({
  ok: Schema.Literal(true),
  status: Schema.Literals(["handed-off", "provisional"]),
});
export type StableUpdatePeerHandoffResponse = typeof StableUpdatePeerHandoffResponse.Type;

export const StableUpdatePeerCancelResponse = Schema.Struct({
  ok: Schema.Literal(true),
  status: Schema.Literals(["cancelled", "not-found"]),
  admissionReopened: Schema.Boolean,
});
export type StableUpdatePeerCancelResponse = typeof StableUpdatePeerCancelResponse.Type;

export const StableUpdatePeerRepairConfirmResponse = Schema.Struct({
  authorized: Schema.Boolean,
  reason: Schema.optional(Schema.String),
});
export type StableUpdatePeerRepairConfirmResponse =
  typeof StableUpdatePeerRepairConfirmResponse.Type;

export const StableUpdatePeerAttemptStateResponse = Schema.Struct({
  state: Schema.Literals(["not-received", "in-progress", "terminal"]),
  phase: Schema.optional(Schema.String),
});
export type StableUpdatePeerAttemptStateResponse = typeof StableUpdatePeerAttemptStateResponse.Type;

export const StableUpdatePeerReceiptResponse = Schema.Struct({
  receipt: Schema.NullOr(StableUpdateInstallerReceiptContract),
});
export type StableUpdatePeerReceiptResponse = typeof StableUpdatePeerReceiptResponse.Type;

export const StableUpdatePeerHandoffRefusal = Schema.Struct({
  error: Schema.String,
  detail: Schema.optional(Schema.String),
});
export type StableUpdatePeerHandoffRefusal = typeof StableUpdatePeerHandoffRefusal.Type;

export class StableUpdateCoordinatorError extends Schema.TaggedError<StableUpdateCoordinatorError>()(
  "StableUpdateCoordinatorError",
  {
    reason: Schema.String,
    message: Schema.String,
  },
) {}
