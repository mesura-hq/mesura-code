import {
  AuthOrchestrationOperateScope,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  type FactoryPlanActivityPayload,
  type OrchestrationV2ProjectedTurnItem,
  type ProviderInteractionMode,
  type ScopedThreadRef,
  type ServerProvider,
} from "@t3tools/contracts";
import {
  findPlanDecisions,
  formatPlanApprovalMessage,
  formatPlanDenialMessage,
  planDecisionApplies,
  resolvePlanApprovalState,
  type FactoryPlanApprovalState,
} from "@t3tools/client-runtime/factory/plan-approval";
import type { FactoryRoutes } from "@t3tools/client-runtime/factory/routes";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";

import { newCommandId, newMessageId } from "../lib/utils";
import { readThreadShell, useTimelineVisibleTurnItems } from "../state/entities";
import { useEnvironmentProviders } from "../state/environments";
import { threadEnvironment } from "../state/threads";
import { readEnvironmentScope, useEnvironmentScope } from "../state/session";
import { useAtomCommand } from "../state/use-atom-command";
import { buildDirectedTurnStartInput } from "../dictation/directedComposerSubmission";
import {
  beginFactoryPlanSend,
  failFactoryPlanSend,
  setFactoryPlanDeclinedOpen,
  setFactoryPlanDenyReason,
  useFactoryPlanSending,
  useHoldFactoryPlanCardSession,
} from "./factoryPlanCardSession";

const EMPTY_PROVIDERS: ReadonlyArray<ServerProvider> = [];

/**
 * Which plan's session a card reads: one plan file's bytes in one thread. Two files with the same
 * bytes are two plans, as the decision parser treats them.
 */
export function factoryPlanRoutesKey(
  threadRef: ScopedThreadRef,
  plan: Pick<FactoryPlanActivityPayload, "digest" | "planPath">,
): string {
  return `${scopedThreadKey(threadRef)}\0${plan.digest}\0${plan.planPath}`;
}

/**
 * The user messages a plan's decisions are read from: the ones the timeline shows, inherited ones
 * included, so the card and the pinned timeline row agree. A held or rewound message decides nothing.
 */
function decisionMessages(items: ReadonlyArray<OrchestrationV2ProjectedTurnItem>) {
  return items.flatMap(({ item }) =>
    item.type === "user_message" &&
    !(item.inputIntent === "queued_turn" && item.status === "pending")
      ? [{ id: item.messageId, role: "user", text: item.text }]
      : [],
  );
}

/**
 * A plan card's decision: where the plan stands in this thread, the provider
 * lists its route picker offers, and Approve and Deny, which each send one
 * user turn with the thread's current model and runtime mode.
 */
export function useFactoryPlanApproval(
  threadRef: ScopedThreadRef,
  plan: FactoryPlanActivityPayload,
) {
  const messages = decisionMessages(useTimelineVisibleTurnItems(threadRef));
  const decisions = (() => findPlanDecisions(messages))();
  const arrived = (messageId: string) => messages.some((message) => message.id === messageId);
  // The thread changes with every streamed token; keep the state's identity
  // until what it says changes, so the rows below do not re-render.
  const stateKey = JSON.stringify(resolvePlanApprovalState(decisions, plan));
  const state = (() => JSON.parse(stateKey) as FactoryPlanApprovalState)();
  const decisionCount = decisions.filter((decision) => planDecisionApplies(decision, plan)).length;

  const providersByEnvironment = useEnvironmentProviders();
  const providers = providersByEnvironment.get(threadRef.environmentId) ?? EMPTY_PROVIDERS;

  const canApprove = useEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope);
  const startTurn = useAtomCommand(threadEnvironment.startTurn);
  // A sent or sending decision on these bytes: Approve and Deny stay disabled on every card of the
  // plan until the message comes back as a decision, and a failed send clears it.
  const planKey = factoryPlanRoutesKey(threadRef, plan);
  useHoldFactoryPlanCardSession(planKey);
  const sending = useFactoryPlanSending(planKey, arrived);

  /** A null `interactionMode` keeps the thread's own. */
  const sendDecision = async (
    prompt: string,
    interactionMode: ProviderInteractionMode | null,
  ): Promise<boolean> => {
    // On orchestrator v2, title, model and runtime mode live on the thread shell.
    const current = readThreadShell(threadRef);
    const messageId = newMessageId();
    if (
      current === null ||
      !readEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope) ||
      !beginFactoryPlanSend(planKey, messageId, arrived)
    )
      return false;
    const result = await startTurn({
      environmentId: threadRef.environmentId,
      input: buildDirectedTurnStartInput({
        environmentId: threadRef.environmentId,
        threadId: threadRef.threadId,
        commandId: newCommandId(),
        messageId,
        createdAt: new Date().toISOString(),
        prompt,
        modelSelection: current.modelSelection,
        titleSeed: current.title,
        runtimeMode: current.runtimeMode,
        interactionMode: interactionMode ?? current.interactionMode,
        attachments: [],
        bootstrap: undefined,
        pendingAction: { kind: "composer" },
      }),
    });
    if (result._tag !== "Success") {
      failFactoryPlanSend(planKey, messageId);
      return false;
    }
    return true;
  };

  const approve = async (routes: FactoryRoutes) => {
    await sendDecision(
      formatPlanApprovalMessage({
        digest: plan.digest,
        planPath: plan.planPath,
        intentPath: plan.intentPath,
        routes,
      }),
      // Approving is implementing, as the proposed plan's Implement is: a
      // thread left in plan mode would plan the build instead of running it.
      DEFAULT_PROVIDER_INTERACTION_MODE,
    );
  };

  // A declined plan is revised in whatever mode the thread is in.
  const deny = async (reason: string) => {
    const sent = await sendDecision(
      formatPlanDenialMessage({ digest: plan.digest, planPath: plan.planPath, reason }),
      null,
    );
    if (!sent) return;
    setFactoryPlanDenyReason(planKey, null);
    setFactoryPlanDeclinedOpen(planKey, null);
  };

  return { state, providers, approve, deny, canApprove, sending, planKey, decisionCount };
}
