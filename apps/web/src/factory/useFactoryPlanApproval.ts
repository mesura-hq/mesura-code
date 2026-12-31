import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { FactoryPlanActivityPayload } from "@t3tools/contracts/factory";
import {
  DEFAULT_PROVIDER_INTERACTION_MODE,
  type ProviderInteractionMode,
} from "@t3tools/contracts/providerPolicy";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  findPlanDecisions,
  formatPlanApprovalMessage,
  formatPlanDenialMessage,
  resolvePlanApprovalState,
  type FactoryPlanApprovalState,
} from "@t3tools/client-runtime/factory/plan-approval";
import type { FactoryRoutes } from "@t3tools/client-runtime/factory/routes";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { useEffect } from "react";

import { newCommandId, newMessageId } from "../lib/utils";
import {
  readThreadShell,
  useQuietThreadProjection,
  useTimelineVisibleTurnItems,
} from "../state/entities";
import { useEnvironmentProviders } from "../state/environments";
import { threadEnvironment } from "../state/threads";
import { readEnvironmentScope, useEnvironmentScope } from "../state/session";
import { useAtomCommand } from "../state/use-atom-command";
import { buildDirectedTurnStartInput } from "../dictation/directedComposerSubmission";
import { latestPlanDecisionMessageId, planDecisionMessages } from "./planDecisionMessages";
import {
  beginFactoryPlanSend,
  releaseFactoryPlanSend,
  setFactoryPlanDeclinedOpen,
  setFactoryPlanDenyReason,
  useFactoryPlanSendingId,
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
 * A plan card's decision: where the plan stands in this thread, the provider
 * lists its route picker offers, and Approve and Deny, which each send one
 * user turn with the thread's current model and runtime mode.
 */
export function useFactoryPlanApproval(
  threadRef: ScopedThreadRef,
  plan: FactoryPlanActivityPayload,
) {
  const messages = planDecisionMessages(useTimelineVisibleTurnItems(threadRef));
  const decisions = (() => findPlanDecisions(messages))();
  const latestDecisionId = latestPlanDecisionMessageId(messages, plan);
  // The server holds a sent message once the thread lists it or a queued run names it, before
  // any timeline item exists for it.
  const structure = useQuietThreadProjection(threadRef)?.projection;
  const arrived = (messageId: string) =>
    structure !== undefined &&
    (structure.messages.some((message) => message.id === messageId) ||
      structure.runs.some((run) => run.userMessageId === messageId));
  // The thread changes with every streamed token; keep the state's identity
  // until what it says changes, so the rows below do not re-render.
  const stateKey = JSON.stringify(resolvePlanApprovalState(decisions, plan));
  const state = (() => JSON.parse(stateKey) as FactoryPlanApprovalState)();

  const providersByEnvironment = useEnvironmentProviders();
  const providers = providersByEnvironment.get(threadRef.environmentId) ?? EMPTY_PROVIDERS;

  const canApprove = useEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope);
  const startTurn = useAtomCommand(threadEnvironment.startTurn);
  // A sent or sending decision on these bytes: Approve and Deny stay disabled on every card of the
  // plan until the message comes back as a decision, and a failed send clears it.
  const planKey = factoryPlanRoutesKey(threadRef, plan);
  useHoldFactoryPlanCardSession(planKey);
  const sendingId = useFactoryPlanSendingId(planKey);
  const sentArrived = sendingId !== null && arrived(sendingId);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fork: releases the send once the server's projection holds its message; a later snapshot, a removed queue entry or a rewind may drop it again
  useEffect(() => {
    if (sendingId !== null && sentArrived) releaseFactoryPlanSend(planKey, sendingId);
  }, [planKey, sendingId, sentArrived]);
  const sending = sendingId !== null && !sentArrived;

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
      releaseFactoryPlanSend(planKey, messageId);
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

  return { state, providers, approve, deny, canApprove, sending, planKey, latestDecisionId };
}
