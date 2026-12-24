import {
  hasUnseenCompletion,
  resolveThreadListRowStatus,
} from "@t3tools/client-runtime/state/thread-status";
import { msg, mSource } from "gt-react";
import type { MessageResolver } from "../i18n/messages";
import { factoryRunShortLabel } from "@t3tools/client-runtime/factory/run-presentation";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import {
  agentQuestionIsOpen,
  threadRuntimeIsExecuting,
} from "@t3tools/client-runtime/state/thread-inbox";
import { factoryRunIsUnclosed, type FactoryRunShellSummary } from "@t3tools/contracts/factory";

import { threadWokeAt } from "@t3tools/client-runtime/state/thread-settled";
import { parseTimestampDate } from "../timestampFormat";
import { resolveThreadLastVisitedAt, type SidebarThreadStatus } from "./Sidebar.logic";

export function sidebarThreadRowState(
  thread: EnvironmentThreadShell,
  wokeAt: string | null,
  localLastVisitedAt: string | undefined,
  resolve: MessageResolver = mSource,
) {
  const lastVisitedAt = resolveThreadLastVisitedAt(thread.lastVisitedAt, localLastVisitedAt);
  const visited = { ...thread, lastVisitedAt };
  const isUnread = hasUnseenCompletion(visited);
  const status = resolveThreadListRowStatus(visited);
  const lastVisitedDate = lastVisitedAt === undefined ? null : parseTimestampDate(lastVisitedAt);
  const wokeAtDate = wokeAt === null ? null : parseTimestampDate(wokeAt);
  const isWoke =
    wokeAtDate !== null &&
    (lastVisitedDate === null || lastVisitedDate < wokeAtDate) &&
    thread.settledOverride !== "settled";
  const attention = resolveSidebarThreadAttention(
    { status, isUnread, isWoke, ...sidebarThreadAttentionFacts(thread) },
    resolve,
  );
  return { status, isUnread, isWoke, attention };
}

export function assistantRowNeedsAttention(
  thread: EnvironmentThreadShell,
  now: string,
  localLastVisitedAt?: string,
) {
  const { status, attention } = sidebarThreadRowState(
    thread,
    threadWokeAt(thread, { now }),
    localLastVisitedAt,
  );
  return status !== "ready" || attention !== null;
}

export type SidebarThreadAttentionKind =
  | "approval"
  | "input"
  | "request"
  | "failed"
  | "limited"
  | "factory"
  | "unclosed"
  | "working"
  | "waiting"
  | "woke"
  | "done";

/**
 * `quiet` is busy work the developer need not look at; `loud` needs the developer; `calm` is
 * finished.
 */
export type SidebarThreadAttentionEmphasis = "quiet" | "loud" | "calm";

export interface SidebarThreadAttention {
  readonly kind: SidebarThreadAttentionKind;
  readonly text: string;
  readonly emphasis: SidebarThreadAttentionEmphasis;
  /** An agent question (`agentQuestionIsOpen`) is still open while the agent executes a later turn. */
  readonly questionOpen?: true;
}

export interface SidebarThreadAttentionInput {
  readonly status: SidebarThreadStatus;
  readonly isUnread: boolean;
  readonly isWoke: boolean;
  /** `agentQuestionIsOpen`: a `needs_input` signal or an unanswered Factory question. */
  readonly agentQuestionOpen: boolean;
  /** The agent is executing a turn (`threadRuntimeIsExecuting`), not waiting on background work. */
  readonly agentExecuting: boolean;
  readonly factoryRun: FactoryRunShellSummary | null | undefined;
  /** A provider goal in progress reads `Goal` instead of `Working`. */
  readonly goalActive?: boolean;
}

/** The fields of `SidebarThreadAttentionInput` that come straight from the thread. */
export function sidebarThreadAttentionFacts(
  thread: Pick<
    EnvironmentThreadShell,
    "agentSignal" | "factoryRun" | "latestDeveloperReplyAt" | "runtime" | "goal"
  >,
): Pick<
  SidebarThreadAttentionInput,
  "agentQuestionOpen" | "agentExecuting" | "factoryRun" | "goalActive"
> {
  return {
    agentQuestionOpen: agentQuestionIsOpen(thread),
    agentExecuting: threadRuntimeIsExecuting(thread.runtime),
    factoryRun: thread.factoryRun,
    goalActive: thread.goal?.status === "active",
  };
}

const NEEDS_INPUT: SidebarThreadAttention = {
  kind: "input",
  text: "Needs input",
  emphasis: "loud",
};
/** Precedence follows the prototype's `statusAfter`: what needs the developer first, then busy work, then finished. */
export function resolveSidebarThreadAttention(
  input: SidebarThreadAttentionInput,
  resolve: MessageResolver = mSource,
): SidebarThreadAttention | null {
  const { status, agentQuestionOpen, factoryRun } = input;
  if (status === "approval") return { kind: "approval", text: "Approval", emphasis: "loud" };
  // An open question yields to the executing agent's label; Preparing has none of its own.
  const executingLabelShown =
    input.agentExecuting && (status !== "preparing" || factoryRun?.status === "running");
  // `action` is upstream's request for work outside the thread; the fork gives it the same label.
  if (status === "input" || status === "action" || (agentQuestionOpen && !executingLabelShown)) {
    return NEEDS_INPUT;
  }
  if (status === "request") return { kind: "request", text: "Request", emphasis: "loud" };
  if (status === "failed") return { kind: "failed", text: "Failed", emphasis: "loud" };
  if (status === "limited") return { kind: "limited", text: "Limited", emphasis: "loud" };
  const busy = (attention: SidebarThreadAttention): SidebarThreadAttention =>
    agentQuestionOpen ? { ...attention, questionOpen: true } : attention;
  if (factoryRun?.status === "running") {
    return busy({
      kind: "factory",
      text: factoryRunShortLabel(factoryRun) ?? "",
      emphasis: "quiet",
    });
  }
  if (factoryRunIsUnclosed(factoryRun)) {
    return input.agentExecuting
      ? busy({ kind: "working", text: resolve(msg("Working")), emphasis: "quiet" })
      : { kind: "unclosed", text: resolve(msg("Not closed")), emphasis: "loud" };
  }
  if (status === "working") {
    return busy({
      kind: "working",
      text: input.goalActive ? "Goal" : "Working",
      emphasis: "quiet",
    });
  }
  if (status === "waiting") return busy({ kind: "waiting", text: "Waiting", emphasis: "quiet" });
  if (input.isWoke) return { kind: "woke", text: "Woke", emphasis: "calm" };
  return input.isUnread ? { kind: "done", text: "Done", emphasis: "calm" } : null;
}

export type SidebarThreadAttentionIcon =
  | "approval"
  | "input"
  | "request"
  | "failed"
  | "done"
  | "woke"
  | null;

export interface SidebarThreadAttentionLook {
  readonly className: string;
  readonly icon: SidebarThreadAttentionIcon;
  /** The 2 px left edge Approval and Failed rows carry in their label's color; empty for the rest. */
  readonly rowEdgeClassName: string;
}

const QUIET_LOOK: SidebarThreadAttentionLook = {
  className: "font-normal text-muted-foreground opacity-75",
  icon: null,
  rowEdgeClassName: "",
};
// Working rows read azure, apart from Waiting's grey, and carry the Working section's band
// (sidebar/workingSweep.tsx); the developer chose it from the working-state prototype.
const WORKING_LOOK: SidebarThreadAttentionLook = {
  className: "font-medium text-(--mesura-working)",
  icon: null,
  rowEdgeClassName: "",
};

// The prototype's emphasis levels on the sidebar's own hues. Limited, Woke and Done keep the look
// they had before the label moved here; Limited therefore carries no edge. Needs input is loud
// but carries no edge either: its label and icon are enough (developer, 2026-10-26).
const LOOK_BY_KIND: Readonly<Record<SidebarThreadAttentionKind, SidebarThreadAttentionLook>> = {
  approval: {
    className: "font-semibold text-warning-foreground",
    icon: "approval",
    rowEdgeClassName: "shadow-[inset_2px_0_0_var(--color-warning)]",
  },
  input: {
    className: "font-semibold text-needs-input",
    icon: "input",
    rowEdgeClassName: "",
  },
  request: {
    className: "font-semibold text-guest-foreground",
    icon: "request",
    rowEdgeClassName: "",
  },
  failed: {
    className: "font-semibold text-error",
    icon: "failed",
    rowEdgeClassName: "shadow-[inset_2px_0_0_var(--color-error)]",
  },
  limited: { className: "font-medium text-warning", icon: "failed", rowEdgeClassName: "" },
  factory: WORKING_LOOK,
  unclosed: { className: "font-medium text-warning", icon: "failed", rowEdgeClassName: "" },
  working: WORKING_LOOK,
  waiting: QUIET_LOOK,
  woke: { className: "font-medium text-warning", icon: "woke", rowEdgeClassName: "" },
  done: { className: "font-medium text-success", icon: "done", rowEdgeClassName: "" },
};

/**
 * The labels that read as their icon beside the row's time instead of their text: Needs input
 * (developer, 2026-10-27) and Done (developer, 2026-11-22).
 */
export function sidebarThreadAttentionShowsTime(kind: SidebarThreadAttentionKind): boolean {
  return kind === "input" || kind === "done";
}

/** The labels that carry the Working section's band. */
export function sidebarThreadAttentionSweeps(kind: SidebarThreadAttentionKind): boolean {
  return kind === "working" || kind === "factory";
}

export function sidebarThreadAttentionLook(
  kind: SidebarThreadAttentionKind,
): SidebarThreadAttentionLook {
  return LOOK_BY_KIND[kind];
}
