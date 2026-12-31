import {
  findPlanDecisions,
  isPlanAwaitingDecision,
  resolvePlanApprovalState,
} from "@t3tools/client-runtime/factory/plan-approval";

import { planDecisionMessages } from "../../factory/planDecisionMessages";
import type { TimelineEntry } from "../../session-logic";
import type { MessagesTimelineRow } from "./MessagesTimeline.logic";

type PlanRow = Extract<MessagesTimelineRow, { kind: "factory-plan" }>;
type EventRow = Extract<MessagesTimelineRow, { kind: "event" }>;

/** A secret, link or browser takeover request still waiting for an answer in this thread. */
function isPendingAgentRequestRow(row: MessagesTimelineRow): row is EventRow {
  if (row.kind !== "event" || row.projectedItem.visibility !== "local") return false;
  const { item } = row.projectedItem;
  switch (item.type) {
    case "secret_request":
      return item.secretStatus === "pending";
    case "link_request":
      return item.linkStatus === "pending";
    case "browser_takeover_request":
      return item.takeoverStatus === "pending";
    default:
      return false;
  }
}

function newestFactoryPlanRow(rows: ReadonlyArray<MessagesTimelineRow>): PlanRow | null {
  let newest: PlanRow | null = null;
  for (const row of rows) {
    if (row.kind !== "factory-plan") continue;
    // A revised plan keeps its original anchor; presentation time decides which card waits last.
    if (
      newest === null ||
      Date.parse(row.factoryPlan.plan.presentedAt) >
        Date.parse(newest.factoryPlan.plan.presentedAt) ||
      (row.factoryPlan.plan.presentedAt === newest.factoryPlan.plan.presentedAt &&
        Date.parse(row.createdAt) >= Date.parse(newest.createdAt))
    ) {
      newest = row;
    }
  }
  return newest;
}

export function placePendingTimelineRows(
  rows: MessagesTimelineRow[],
  entries: ReadonlyArray<TimelineEntry>,
): MessagesTimelineRow[] {
  const newest = newestFactoryPlanRow(rows);
  const decisions = newest
    ? findPlanDecisions(
        planDecisionMessages(
          entries.flatMap((entry) =>
            entry.kind === "message" && entry.projectedItem !== undefined
              ? [entry.projectedItem]
              : [],
          ),
        ),
      )
    : [];
  const pendingPlan =
    newest && isPlanAwaitingDecision(resolvePlanApprovalState(decisions, newest.factoryPlan.plan))
      ? newest
      : null;
  const chronological: MessagesTimelineRow[] = [];
  const agentRequests: EventRow[] = [];
  const questions: MessagesTimelineRow[] = [];
  for (const row of rows) {
    if (row.kind === "pending-user-input") questions.push(row);
    else if (isPendingAgentRequestRow(row)) agentRequests.push(row);
    else if (row !== pendingPlan) chronological.push(row);
  }
  // Upstream's derivation already moved pending secrets past the links and takeovers around them.
  agentRequests.sort((left, right) => Date.parse(left.createdAt) - Date.parse(right.createdAt));
  return [...chronological, ...agentRequests, ...(pendingPlan ? [pendingPlan] : []), ...questions];
}
