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
