import type { OrchestrationV2ThreadShell } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

export type SubthreadResolutionShell = Pick<OrchestrationV2ThreadShell, "settledAt" | "archivedAt">;

export type SubthreadStatusShell = Pick<
  OrchestrationV2ThreadShell,
  | "pendingRuntimeRequest"
  | "agentSignal"
  | "hasActionableProposedPlan"
  | "activityRunStatus"
  | "status"
  | "latestVisibleMessage"
  | "lastVisitedAt"
  | "latestRunCompletedAt"
  | "latestRunStartedAt"
>;

export type SubthreadRowStatus = "needs_input" | "working" | "unread" | "idle";

export function isResolvedSubthread(child: SubthreadResolutionShell): boolean {
  return child.settledAt != null || child.archivedAt != null;
}

export function partitionSubthreads<T extends SubthreadResolutionShell>(
  children: ReadonlyArray<T>,
): {
  readonly unresolved: ReadonlyArray<T>;
  readonly resolved: ReadonlyArray<T>;
} {
  const unresolved: T[] = [];
  const resolved: T[] = [];
  for (const child of children) {
    if (isResolvedSubthread(child)) resolved.push(child);
    else unresolved.push(child);
  }
  return { unresolved, resolved };
}

export function subthreadNeedsInput(
  child: Pick<
    SubthreadStatusShell,
    "pendingRuntimeRequest" | "agentSignal" | "hasActionableProposedPlan"
  >,
): boolean {
  return (
    child.pendingRuntimeRequest != null ||
    child.agentSignal?.kind === "needs_input" ||
    child.hasActionableProposedPlan
  );
}

export function isSubthreadWorking(
  child: Pick<SubthreadStatusShell, "activityRunStatus" | "status">,
): boolean {
  return (
    Boolean(child.activityRunStatus) ||
    ["running", "starting", "preparing", "queued", "waiting"].includes(child.status)
  );
}

export function isSubthreadUnread(
  child: Pick<
    SubthreadStatusShell,
    | "latestVisibleMessage"
    | "lastVisitedAt"
    | "pendingRuntimeRequest"
    | "latestRunCompletedAt"
    | "latestRunStartedAt"
  >,
  localLastVisitedAt?: string | null,
): boolean {
  const assistant =
    child.latestVisibleMessage?.role === "assistant" ? child.latestVisibleMessage : null;
  const serverVisitedMs = child.lastVisitedAt ? DateTime.toEpochMillis(child.lastVisitedAt) : null;
  const parsedLocalMs = localLastVisitedAt ? Date.parse(localLastVisitedAt) : Number.NaN;
  const localVisitedMs = Number.isFinite(parsedLocalMs) ? parsedLocalMs : null;
  const visitedMs =
    serverVisitedMs !== null && localVisitedMs !== null
      ? Math.max(serverVisitedMs, localVisitedMs)
      : (serverVisitedMs ?? localVisitedMs);
  return [
    assistant?.updatedAt,
    child.pendingRuntimeRequest?.createdAt,
    child.latestRunCompletedAt,
    child.latestRunStartedAt,
  ].some(
    (activity) =>
      activity != null && (visitedMs === null || DateTime.toEpochMillis(activity) > visitedMs),
  );
}

export function resolveSubthreadRowStatus(
  child: SubthreadStatusShell,
  localLastVisitedAt?: string | null,
): { readonly status: SubthreadRowStatus; readonly unread: boolean } {
  const unread = isSubthreadUnread(child, localLastVisitedAt);
  if (subthreadNeedsInput(child)) return { status: "needs_input", unread };
  if (isSubthreadWorking(child)) return { status: "working", unread };
  if (unread) return { status: "unread", unread };
  return { status: "idle", unread };
}
