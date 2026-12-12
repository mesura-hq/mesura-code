import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { formatSubagentDisplayTitle } from "@t3tools/client-runtime/state/subagent-display";
import type { OrchestrationV2ThreadShell, ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { useGT } from "gt-react";
import {
  ChevronDownIcon,
  CornerDownRightIcon,
  ListChecksIcon,
  MessageCircleQuestionIcon,
  MessageSquareIcon,
  MessageSquarePlusIcon,
  PlusIcon,
} from "lucide-react";
import { useAtomValue } from "@effect/atom-react";
import { useState } from "react";
import { ThreadDetailsControl } from "../components/chat/ThreadDetailsControl";
import { ThreadDetailsSection } from "../components/chat/ThreadDetailsSection";
import { ThreadRelationshipIcon } from "../components/chat/ThreadRelationshipIcon";
import { THREAD_DETAILS_PANEL_SPLIT_GROUP_CLASS } from "../components/chat/threadDetailsPanelStyles";
import { SharedTooltipTrigger } from "../components/ui/shared-tooltip";
import { useSideThreadTrigger } from "../hooks/useSideThreadTrigger";
import { cn } from "../lib/utils";
import { useThreadShell } from "../state/entities";
import { environmentThreadShells } from "../state/threads";
import { useThreadFileDrop, type ThreadFileDrop } from "../components/sidebar/useThreadFileDrop";
import { toggleSubthreads, useSubthreadsExpanded } from "./subthreadStore";
import {
  useNewSubthread,
  useOpenChild,
  useChangeSubthread,
  useSubthreadAccess,
} from "./useSubthreadActions";

type Child = OrchestrationV2ThreadShell;
type ParentProps = { parent: ScopedThreadRef };

function needsInput(child: Child) {
  return (
    child.pendingRuntimeRequest != null ||
    child.agentSignal?.kind === "needs_input" ||
    child.hasActionableProposedPlan
  );
}

function Status({ child, compact = false }: { child: Child; compact?: boolean }) {
  const gt = useGT();
  const waiting = needsInput(child);
  const working =
    child.activityRunStatus ||
    ["running", "starting", "preparing", "queued", "waiting"].includes(child.status);
  const label = waiting ? gt("Needs input") : working ? gt("Working") : gt("Idle");
  const indicator = (
    <span
      className={cn(
        "inline-flex shrink-0 items-center gap-1 text-2xs",
        waiting ? "text-needs-input" : working ? "text-info" : "text-muted-foreground",
      )}
    >
      {waiting ? (
        <MessageCircleQuestionIcon className="size-4" />
      ) : (
        <ThreadRelationshipIcon
          fallbackIcon={MessageSquareIcon}
          status={working ? "running" : "idle"}
        />
      )}
      <span className={compact ? "sr-only" : undefined}>{label}</span>
    </span>
  );
  return compact ? (
    <SharedTooltipTrigger label={label} render={<span className="inline-flex" />}>
      {indicator}
    </SharedTooltipTrigger>
  ) : (
    indicator
  );
}

export function SubthreadAction({
  parent,
  id,
  demote = false,
}: ParentProps & { id: ThreadId; demote?: boolean }) {
  const gt = useGT();
  const change = useChangeSubthread();
  const [pending, setPending] = useState(false);
  const label = demote ? gt("Make it a task") : gt("Make sub-thread");
  const Icon = demote ? ListChecksIcon : MessageSquarePlusIcon;
  return (
    <SharedTooltipTrigger
      label={label}
      side="left"
      render={
        <ThreadDetailsControl
          part="secondary"
          variant="ghost"
          size="sm"
          aria-label={label}
          disabled={pending}
          onClick={async () => {
            setPending(true);
            try {
              await change(scopeThreadRef(parent.environmentId, id), !demote);
            } finally {
              setPending(false);
            }
          }}
        />
      }
    >
      <Icon className="size-3.5 text-muted-foreground" />
    </SharedTooltipTrigger>
  );
}

function DetailsRow({
  parent,
  child,
  editable,
}: ParentProps & { child: Child; editable: boolean }) {
  const gt = useGT();
  const open = useOpenChild(parent);
  const trigger = useSideThreadTrigger();
  const ref = scopeThreadRef(parent.environmentId, child.id);
  const live = useThreadShell(ref)?.source ?? child;
  const assistant =
    live.latestVisibleMessage?.role === "assistant" ? live.latestVisibleMessage : null;
  const preview = assistant?.text.trim().split("\n").at(-1);
  const visited = live.lastVisitedAt;
  const unread = [
    assistant?.updatedAt,
    child.pendingRuntimeRequest?.createdAt,
    child.latestRunCompletedAt,
    child.latestRunStartedAt,
  ].some((activity) => activity && (!visited || DateTime.isGreaterThan(activity, visited)));
  return (
    <div className={THREAD_DETAILS_PANEL_SPLIT_GROUP_CLASS}>
      <ThreadDetailsControl
        multiline
        part="primary"
        variant="ghost"
        size="sm"
        {...trigger((intent) => open(child.id, intent))}
      >
        <span className="min-w-0 flex-1">
          <span className="flex items-center gap-1.5">
            {unread ? (
              <span aria-label={gt("Unread")} className="size-1.5 shrink-0 rounded-full bg-info" />
            ) : null}
            <span className="min-w-0 flex-1 truncate text-sm">
              {formatSubagentDisplayTitle(child.title)}
            </span>
          </span>
          <span className="mt-0.5 flex items-center gap-2 text-xs font-normal text-muted-foreground">
            <Status child={child} />
            <span className="truncate">
              {preview || child.agentSignal?.note || gt("No replies yet")}
            </span>
          </span>
        </span>
      </ThreadDetailsControl>
      {editable ? <SubthreadAction parent={parent} id={child.id} demote /> : null}
    </div>
  );
}

export function SubthreadsSection({ parent }: ParentProps) {
  const gt = useGT();
  const action = useNewSubthread(parent);
  const editable = useSubthreadAccess(parent);
  const children = useAtomValue(environmentThreadShells.subthreadsAtom(parent));
  if (!children.length && !action) return null;
  return (
    <ThreadDetailsSection
      headingId="thread-details-subthreads"
      title={gt("Subthreads")}
      actions={
        action ? (
          <ThreadDetailsControl
            part="meta"
            variant="ghost"
            size="sm"
            disabled={action.pending}
            onClick={() => void action.create()}
          >
            <PlusIcon className="size-3.5" />
            {gt("New sub-thread")}
          </ThreadDetailsControl>
        ) : null
      }
    >
      {children.map((child) => (
        <DetailsRow key={child.id} parent={parent} child={child} editable={editable} />
      ))}
    </ThreadDetailsSection>
  );
}

function SidebarChild({
  child,
  threadRef,
  current,
  activate,
  onDrop,
}: {
  child: Child;
  threadRef: ScopedThreadRef;
  current: boolean;
  activate: (ref: ScopedThreadRef) => void;
  onDrop: ThreadFileDrop | undefined;
}) {
  const { isFileDragOver, fileDropHandlers } = useThreadFileDrop(threadRef, onDrop);
  return (
    <button
      type="button"
      {...fileDropHandlers}
      aria-current={current ? "page" : undefined}
      onClick={() => activate(threadRef)}
      className={cn(
        "flex min-h-8 w-full cursor-pointer items-center gap-2 rounded-lg px-2 text-left text-sm pointer-coarse:min-h-11",
        current ? "bg-sidebar-row-active text-sidebar-foreground" : "hover:bg-sidebar-row-hover",
        isFileDragOver && "ring-1 ring-inset ring-primary/70",
      )}
    >
      <CornerDownRightIcon className="size-3.5 shrink-0 text-muted-foreground" />
      <span className="flex-1 truncate">{formatSubagentDisplayTitle(child.title)}</span>
      <Status child={child} compact />
    </button>
  );
}

export function useSidebarSubthreads(
  parent: ScopedThreadRef,
  activeRouteKey: string | null | undefined,
  activate: (ref: ScopedThreadRef) => void,
  onDrop: ThreadFileDrop | undefined,
) {
  const gt = useGT();
  const children = useAtomValue(environmentThreadShells.subthreadsAtom(parent));
  const expanded = useSubthreadsExpanded(parent);
  if (!children.length) return { count: null, nested: null, hasCurrentChild: false };
  const waiting = !expanded && children.some(needsInput);
  const count = (
    <SharedTooltipTrigger
      label={waiting ? gt("Needs input") : gt("Subthreads")}
      render={
        <button
          type="button"
          aria-expanded={expanded}
          aria-label={gt("Subthreads")}
          onPointerDown={(event) => event.stopPropagation()}
          onKeyDown={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.stopPropagation();
            toggleSubthreads(parent);
          }}
          className={cn(
            "relative inline-flex shrink-0 cursor-pointer items-center gap-0.5 rounded px-1 text-xs tabular-nums hover:bg-muted pointer-coarse:after:absolute pointer-coarse:after:-inset-2",
            waiting ? "text-needs-input" : "text-muted-foreground",
          )}
        />
      }
    >
      {waiting ? (
        <MessageCircleQuestionIcon aria-label={gt("Needs input")} className="size-3.5" />
      ) : null}
      <ChevronDownIcon className={cn("size-3.5", !expanded && "-rotate-90")} />
      {children.length}
    </SharedTooltipTrigger>
  );
  const rows = expanded
    ? children.map((child) => {
        const threadRef = scopeThreadRef(parent.environmentId, child.id);
        return { child, threadRef, current: scopedThreadKey(threadRef) === activeRouteKey };
      })
    : [];
  const nested = expanded ? (
    <div className="ms-3 border-s border-border/60 ps-1">
      {rows.map((row) => (
        <SidebarChild key={row.child.id} {...row} activate={activate} onDrop={onDrop} />
      ))}
    </div>
  ) : null;
  return { count, nested, hasCurrentChild: rows.some((row) => row.current) };
}
