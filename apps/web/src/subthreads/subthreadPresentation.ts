import { isThreadSettled } from "@t3tools/client-runtime/state/thread-list";
import { terminalRunStatus } from "@t3tools/client-runtime/state/models";
import { resolveThreadActivityTimestamp } from "@t3tools/client-runtime/state/thread-sort";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";

export type SubthreadResolutionShell = Pick<OrchestrationV2ThreadShell, "settledOverride">;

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

export const isResolvedSubthread: (child: SubthreadResolutionShell) => boolean = isThreadSettled;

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

export function shouldShowSidebarSubthreadList(input: {
  readonly unresolvedCount: number;
  readonly resolvedCount: number;
  readonly expanded: boolean;
  readonly active: boolean;
}): boolean {
  if (input.unresolvedCount > 0) return input.expanded;
  return input.resolvedCount > 0 && input.active;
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

export function subthreadActivityTimestamp(
  child: Pick<
    OrchestrationV2ThreadShell,
    | "latestUserMessageAt"
    | "latestRunRequestedAt"
    | "latestRunStartedAt"
    | "latestRunCompletedAt"
    | "updatedAt"
    | "status"
  >,
): string | null {
  const updatedAt = DateTime.formatIso(child.updatedAt);
  // Same fallback as presentThreadShell: a finished run whose shell omits its end ended by updatedAt.
  const completedAt =
    child.latestRunCompletedAt === undefined
      ? child.status === "idle" || terminalRunStatus(child.status)
        ? updatedAt
        : null
      : child.latestRunCompletedAt
        ? DateTime.formatIso(child.latestRunCompletedAt)
        : null;
  return resolveThreadActivityTimestamp({
    latestUserMessageAt: child.latestUserMessageAt
      ? DateTime.formatIso(child.latestUserMessageAt)
      : null,
    latestRun: {
      runId: "" as never,
      status: "completed",
      requestedAt: child.latestRunRequestedAt
        ? DateTime.formatIso(child.latestRunRequestedAt)
        : null,
      startedAt: child.latestRunStartedAt ? DateTime.formatIso(child.latestRunStartedAt) : null,
      completedAt,
      assistantMessageId: null,
    },
    updatedAt,
  });
}
