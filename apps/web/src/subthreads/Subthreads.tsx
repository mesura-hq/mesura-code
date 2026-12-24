import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { formatSubagentDisplayTitle } from "@t3tools/client-runtime/state/subagent-display";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { OrchestrationV2ThreadShell } from "@t3tools/contracts/orchestrationV2";
import { msg, part, plural, useGT, useMessages } from "gt-react";
import {
  ChevronDownIcon,
  ListChecksIcon,
  MessageCircleQuestionIcon,
  MessageSquarePlusIcon,
  PlusIcon,
} from "lucide-react";
import { memo } from "react";
import { useAtomValue } from "@effect/atom-react";
import { ModelMark, type ModelMarkProvider } from "../components/ModelMark";
import { ThreadDetailsControl } from "../components/chat/ThreadDetailsControl";
import { ThreadDetailsSection } from "../components/chat/ThreadDetailsSection";
import { THREAD_DETAILS_PANEL_SPLIT_GROUP_CLASS } from "../components/chat/threadDetailsPanelStyles";
import { useThreadFileDrop, type ThreadFileDrop } from "../components/sidebar/useThreadFileDrop";
import { WorkingSweepText } from "../components/sidebar/workingSweep";
import { SharedTooltipTrigger } from "../components/ui/shared-tooltip";
import { useNowMinute } from "../hooks/useNowMinute";
import { useSideThreadTrigger } from "../hooks/useSideThreadTrigger";
import { cn } from "../lib/utils";
import { deriveProviderInstanceEntries, shouldShowInstanceBadge } from "../providerInstances";
import { useEnvironmentProviders } from "../state/environments";
import { environmentThreadShells } from "../state/threads";
import { formatRelativeTime } from "../timestampFormat";
import { useUiStateStore } from "../uiStateStore";
import {
  partitionSubthreads,
  resolveSubthreadRowStatus,
  shouldShowSidebarSubthreadList,
  subthreadActivityTimestamp,
  subthreadNeedsInput,
  type SubthreadRowStatus,
} from "./subthreadPresentation";
import {
  toggleResolvedSubthreads,
  toggleSubthreads,
  useResolvedSubthreadsExpanded,
  useSubthreadsExpanded,
} from "./subthreadStore";
import {
  useChangeSubthread,
  useNewSubthread,
  useOpenChild,
  useSubthreadAccess,
} from "./useSubthreadActions";

type Child = OrchestrationV2ThreadShell;
type ParentProps = { parent: ScopedThreadRef };
type ProviderMap = ReadonlyMap<string, ModelMarkProvider>;

function SubthreadRelativeTime({ timestamp }: { timestamp: string | null }) {
  const nowMinute = useNowMinute();
  const messages = useMessages();
  if (timestamp === null) return null;
  const parts = formatRelativeTime(timestamp, Date.parse(`${nowMinute}:00.000Z`), messages);
  if (parts === null) return null;
  const label =
    parts.suffix === null ? messages(msg({ context: "relative time" })`now`) : parts.value;
  return <span className="shrink-0 text-xs tabular-nums text-muted-foreground">{label}</span>;
}

function SubthreadRightStatus({
  status,
  timestamp,
}: {
  status: SubthreadRowStatus;
  timestamp: string | null;
}) {
  const gt = useGT();
  switch (status) {
    case "needs_input":
      return (
        <SharedTooltipTrigger
          label={gt`Needs input`}
          render={
            <span className="inline-flex shrink-0 items-center text-needs-input">
              <MessageCircleQuestionIcon aria-hidden className="size-3.5" />
              <span className="sr-only">{gt`Needs input`}</span>
            </span>
          }
        />
      );
    case "working":
      return (
        <span className="shrink-0 text-xs font-medium text-(--mesura-working)">
          <WorkingSweepText text={gt`Working`} />
        </span>
      );
    case "unread":
      return (
        <SharedTooltipTrigger
          label={gt`Unread`}
          render={
            <span className="inline-flex shrink-0 items-center">
              <span className="size-1.5 shrink-0 rounded-full bg-success" />
              <span className="sr-only">{gt`Unread`}</span>
            </span>
          }
        />
      );
    case "idle":
      return <SubthreadRelativeTime timestamp={timestamp} />;
  }
}

function ResolvedToggleRow({
  count,
  expanded,
  onToggle,
  surface,
}: {
  count: number;
  expanded: boolean;
  onToggle: () => void;
  surface: "sidebar" | "details";
}) {
  const gt = useGT();
  const label = gt`${plural(
    { count },
    {
      one: part`${{ count }} resolved`,
      other: part`${{ count }} resolved`,
    },
  )}`;
  if (surface === "details") {
    return (
      <ThreadDetailsControl
        variant="ghost"
        size="sm"
        tone="muted"
        aria-expanded={expanded}
        onClick={onToggle}
        className="w-full active:scale-100"
      >
        <ChevronDownIcon
          aria-hidden
          className={cn("size-3.5 shrink-0", !expanded && "-rotate-90")}
        />
        <span className="truncate text-xs tabular-nums">{label}</span>
      </ThreadDetailsControl>
    );
  }
  return (
    <button
      type="button"
      aria-expanded={expanded}
      onClick={onToggle}
      className="flex min-h-7 w-full cursor-pointer items-center gap-1.5 rounded-lg px-2 text-left text-xs text-muted-foreground hover:bg-sidebar-row-hover hover:text-foreground pointer-coarse:min-h-10"
    >
      <ChevronDownIcon aria-hidden className={cn("size-3 shrink-0", !expanded && "-rotate-90")} />
      <span className="truncate tabular-nums">{label}</span>
    </button>
  );
}

export function SubthreadAction({
  parent,
  id,
  demote = false,
}: ParentProps & { id: ThreadId; demote?: boolean }) {
  const gt = useGT();
  const { change, pending } = useChangeSubthread();
  const label = demote ? gt`Make it a task` : gt`Make sub-thread`;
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
          onClick={() => change(scopeThreadRef(parent.environmentId, id), !demote)}
        />
      }
    >
      <Icon className="size-3.5 text-muted-foreground" />
    </SharedTooltipTrigger>
  );
}

function resolveProviderBadge(
  providerEntry: ModelMarkProvider | null,
  providerEntryByInstanceId: ProviderMap | undefined,
): boolean {
  return (
    providerEntry !== null &&
    providerEntryByInstanceId !== undefined &&
    shouldShowInstanceBadge(providerEntry, providerEntryByInstanceId.values())
  );
}

function DetailsRow({
  parent,
  child,
  editable,
  providerEntryByInstanceId,
}: ParentProps & {
  child: Child;
  editable: boolean;
  providerEntryByInstanceId: ProviderMap;
}) {
  const open = useOpenChild(parent);
  const trigger = useSideThreadTrigger();
  const childKey = scopedThreadKey(scopeThreadRef(parent.environmentId, child.id));
  const localLastVisitedAt = useUiStateStore((state) => state.threadLastVisitedAtById[childKey]);
  const { status, unread } = resolveSubthreadRowStatus(child, localLastVisitedAt);
  const timestamp = status === "idle" ? subthreadActivityTimestamp(child) : null;
  const providerEntry = providerEntryByInstanceId.get(child.modelSelection.instanceId) ?? null;
  const showBadge = resolveProviderBadge(providerEntry, providerEntryByInstanceId);
  return (
    <div className={THREAD_DETAILS_PANEL_SPLIT_GROUP_CLASS}>
      <ThreadDetailsControl
        part="primary"
        variant="ghost"
        size="sm"
        {...trigger((intent) => open(child.id, intent))}
      >
        <ModelMark
          modelId={child.modelSelection.model}
          providerEntry={providerEntry}
          showBadge={showBadge}
          halo="card"
          showTooltip
        />
        <span
          className={cn(
            "min-w-0 flex-1 truncate text-sm",
            unread ? "font-semibold" : "font-normal",
          )}
        >
          {formatSubagentDisplayTitle(child.title)}
        </span>
        <SubthreadRightStatus status={status} timestamp={timestamp} />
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
  const resolvedExpanded = useResolvedSubthreadsExpanded(parent);
  const providers = useEnvironmentProviders().get(parent.environmentId);
  if (!children.length && !action) return null;
  const providerEntryByInstanceId = new Map<string, ModelMarkProvider>(
    deriveProviderInstanceEntries(providers ?? []).map((entry) => [entry.instanceId, entry]),
  );
  const { unresolved, resolved } = partitionSubthreads(children);
  return (
    <ThreadDetailsSection
      headingId="thread-details-subthreads"
      title={gt`Subthreads`}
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
            {gt`New sub-thread`}
          </ThreadDetailsControl>
        ) : null
      }
    >
      {unresolved.map((child) => (
        <DetailsRow
          key={child.id}
          parent={parent}
          child={child}
          editable={editable}
          providerEntryByInstanceId={providerEntryByInstanceId}
        />
      ))}
      {resolved.length > 0 ? (
        <>
          <ResolvedToggleRow
            count={resolved.length}
            expanded={resolvedExpanded}
            onToggle={() => toggleResolvedSubthreads(parent)}
            surface="details"
          />
          {resolvedExpanded
            ? resolved.map((child) => (
                <DetailsRow
                  key={child.id}
                  parent={parent}
                  child={child}
                  editable={editable}
                  providerEntryByInstanceId={providerEntryByInstanceId}
                />
              ))
            : null}
        </>
      ) : null}
    </ThreadDetailsSection>
  );
}

const SidebarChild = memo(function SidebarChild({
  child,
  threadRef,
  current,
  activate,
  onDrop,
  providerEntryByInstanceId,
}: {
  child: Child;
  threadRef: ScopedThreadRef;
  current: boolean;
  activate: (ref: ScopedThreadRef) => void;
  onDrop: ThreadFileDrop | undefined;
  providerEntryByInstanceId: ProviderMap | undefined;
}) {
  const { isFileDragOver, fileDropHandlers } = useThreadFileDrop(threadRef, onDrop);
  const childKey = scopedThreadKey(threadRef);
  const localLastVisitedAt = useUiStateStore((state) => state.threadLastVisitedAtById[childKey]);
  const { status, unread } = resolveSubthreadRowStatus(child, localLastVisitedAt);
  const timestamp = status === "idle" ? subthreadActivityTimestamp(child) : null;
  const providerEntry = providerEntryByInstanceId?.get(child.modelSelection.instanceId) ?? null;
  const showBadge = resolveProviderBadge(providerEntry, providerEntryByInstanceId);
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
      <ModelMark
        modelId={child.modelSelection.model}
        providerEntry={providerEntry}
        showBadge={showBadge}
        halo="sidebar"
        showTooltip
      />
      <span className={cn("min-w-0 flex-1 truncate", unread && "font-semibold")}>
        {formatSubagentDisplayTitle(child.title)}
      </span>
      <SubthreadRightStatus status={status} timestamp={timestamp} />
    </button>
  );
});

export function useSidebarSubthreads(
  parent: ScopedThreadRef,
  activeRouteKey: string | null | undefined,
  activate: (ref: ScopedThreadRef) => void,
  onDrop: ThreadFileDrop | undefined,
  providerEntryByInstanceId?: ProviderMap,
) {
  const gt = useGT();
  const children = useAtomValue(environmentThreadShells.subthreadsAtom(parent));
  const expanded = useSubthreadsExpanded(parent);
  const resolvedExpanded = useResolvedSubthreadsExpanded(parent);
  if (!children.length) return { count: null, nested: null, hasCurrentChild: false };
  const { unresolved, resolved } = partitionSubthreads(children);
  const waiting = !expanded && unresolved.some(subthreadNeedsInput);
  const count =
    unresolved.length > 0 ? (
      <SharedTooltipTrigger
        label={waiting ? gt`Needs input` : gt`Subthreads`}
        render={
          <button
            type="button"
            aria-expanded={expanded}
            aria-label={gt`Subthreads`}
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
          <MessageCircleQuestionIcon aria-label={gt`Needs input`} className="size-3.5" />
        ) : null}
        <ChevronDownIcon className={cn("size-3.5", !expanded && "-rotate-90")} />
        {unresolved.length}
      </SharedTooltipTrigger>
    ) : null;
  const active =
    scopedThreadKey(parent) === activeRouteKey ||
    resolved.some(
      (child) => scopedThreadKey(scopeThreadRef(parent.environmentId, child.id)) === activeRouteKey,
    );
  const showNested = shouldShowSidebarSubthreadList({
    unresolvedCount: unresolved.length,
    resolvedCount: resolved.length,
    expanded,
    active,
  });
  const toRow = (child: Child) => {
    const threadRef = scopeThreadRef(parent.environmentId, child.id);
    return { child, threadRef, current: scopedThreadKey(threadRef) === activeRouteKey };
  };
  const unresolvedRows = showNested ? unresolved.map(toRow) : [];
  const resolvedRows = showNested && resolvedExpanded ? resolved.map(toRow) : [];
  const nested = showNested ? (
    <div className="ms-3 border-s border-border/60 ps-1">
      {unresolvedRows.map((row) => (
        <SidebarChild
          key={row.child.id}
          {...row}
          activate={activate}
          onDrop={onDrop}
          providerEntryByInstanceId={providerEntryByInstanceId}
        />
      ))}
      {resolved.length > 0 ? (
        <>
          <ResolvedToggleRow
            count={resolved.length}
            expanded={resolvedExpanded}
            onToggle={() => toggleResolvedSubthreads(parent)}
            surface="sidebar"
          />
          {resolvedRows.map((row) => (
            <SidebarChild
              key={row.child.id}
              {...row}
              activate={activate}
              onDrop={onDrop}
              providerEntryByInstanceId={providerEntryByInstanceId}
            />
          ))}
        </>
      ) : null}
    </div>
  ) : null;
  const hasCurrentChild =
    unresolvedRows.some((row) => row.current) || resolvedRows.some((row) => row.current);
  return { count, nested, hasCurrentChild };
}
