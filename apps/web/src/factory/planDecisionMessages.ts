import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import {
  findPlanDecisions,
  planDecisionApplies,
} from "@t3tools/client-runtime/factory/plan-approval";

interface PlanDecisionMessage {
  readonly id: string;
  readonly role: "user";
  readonly text: string;
}

/**
 * The user messages a plan's Approve and Deny decisions are read from. The card and the pinned
 * timeline row both read them through here, from items the server committed and the timeline
 * shows (inherited ones included): an optimistic, held, or rewound message decides nothing.
 */
export function planDecisionMessages(
  items: ReadonlyArray<Pick<OrchestrationV2ProjectedTurnItem, "item">>,
): ReadonlyArray<PlanDecisionMessage> {
  return items.flatMap(({ item }) =>
    item.type === "user_message" &&
    !(item.inputIntent === "queued_turn" && item.status === "pending")
      ? [{ id: item.messageId, role: "user" as const, text: item.text }]
      : [],
  );
}

/** The message whose decision stands for the plan now: the latest that applies to it. */
export function latestPlanDecisionMessageId(
  messages: ReadonlyArray<PlanDecisionMessage>,
  plan: { readonly digest: string; readonly planPath: string },
): string | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    const decision = findPlanDecisions([message])[0];
    if (decision !== undefined && planDecisionApplies(decision, plan)) return message.id;
  }
  return null;
}
