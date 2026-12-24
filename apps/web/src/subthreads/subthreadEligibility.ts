import { msg } from "gt-react";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  isListedThreadLineage,
  isProviderNativeSubagentThread,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";

export const SUBTHREAD_ACCESS_REQUIRED = msg(
  "Choose a permission mode other than Supervised on the source thread and a provider that supports it.",
);

type Child = Pick<
  OrchestrationV2ThreadShell,
  "lineage" | "creationSource" | "archivedAt" | "deletedAt"
>;

export function canStartSideChat(thread: {
  readonly lineage: OrchestrationV2ThreadShell["lineage"];
  readonly delegatedFrom?:
    | Pick<NonNullable<OrchestrationV2ThreadShell["delegatedFrom"]>, "threadId">
    | null
    | undefined;
}) {
  return isListedThreadLineage(thread.lineage) && thread.delegatedFrom == null;
}

export function isDemotedSideChat(
  parentId: ThreadId,
  child: Pick<Child, "lineage"> | null | undefined,
) {
  return (
    child?.lineage.parentThreadId === parentId &&
    child.lineage.sideChat === true &&
    child.lineage.subthread === false
  );
}

export function isPromotableChild(
  parentId: ThreadId,
  child: Child | null | undefined,
  task:
    | Pick<OrchestrationV2Subagent, "origin" | "threadId" | "childThreadId" | "remoteChild">
    | undefined,
) {
  if (
    child &&
    (child.archivedAt ||
      child.deletedAt ||
      child.lineage.parentThreadId !== parentId ||
      child.lineage.workflowStep ||
      child.lineage.subthread === true ||
      isProviderNativeSubagentThread(child))
  )
    return false;
  if (child?.lineage.sideChat) return isDemotedSideChat(parentId, child);
  // Idle tasks can have a projection entry but no shell.
  return (
    task?.origin === "app_owned" &&
    task.threadId === parentId &&
    task.childThreadId != null &&
    !task.remoteChild &&
    (!child || child.lineage.relationshipToParent === "subagent")
  );
}
