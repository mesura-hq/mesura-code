import type { FactoryRouteSlots } from "@t3tools/client-runtime/factory/routes";
import { useEffect } from "react";
import { create } from "zustand";

/** The timeline retains each plan's routes, send and Deny state across virtualized card mounts. */
interface FactoryPlanCardSession {
  readonly routes?: FactoryRouteSlots;
  /** The message id of the decision being sent; it counts until that message is in the thread. */
  readonly sendingMessageId?: string | undefined;
  /** The Deny reason being typed; absent while the Deny form is closed. */
  readonly denyReason?: string | undefined;
  /** The denial a declined card was opened for; any other decision standing folds it again. */
  readonly declinedOpenFor?: string | undefined;
}

const useFactoryPlanCardSessions = create<{
  readonly byPlan: Readonly<Record<string, FactoryPlanCardSession>>;
}>(() => ({ byPlan: {} }));
const holdersByPlan = new Map<string, number>();

function updateSession(planKey: string, change: FactoryPlanCardSession) {
  useFactoryPlanCardSessions.setState((state) => ({
    byPlan: { ...state.byPlan, [planKey]: { ...state.byPlan[planKey], ...change } },
  }));
}

function dropSession(planKey: string) {
  useFactoryPlanCardSessions.setState((state) => {
    if (!(planKey in state.byPlan)) return state;
    const byPlan = { ...state.byPlan };
    delete byPlan[planKey];
    return { byPlan };
  });
}

/** Keeps one plan's session alive while the caller is mounted; `null` holds nothing. */
export function useHoldFactoryPlanCardSession(planKey: string | null) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fork: reference-counts this mount as a holder of the module-level plan session
  useEffect(() => {
    if (planKey === null) return;
    holdersByPlan.set(planKey, (holdersByPlan.get(planKey) ?? 0) + 1);
    return () => {
      const remaining = (holdersByPlan.get(planKey) ?? 1) - 1;
      if (remaining > 0) {
        holdersByPlan.set(planKey, remaining);
        return;
      }
      holdersByPlan.delete(planKey);
      dropSession(planKey);
    };
  }, [planKey]);
}

export function useFactoryPlanEditedRoutes(planKey: string): FactoryRouteSlots | null {
  return useFactoryPlanCardSessions((state) => state.byPlan[planKey]?.routes ?? null);
}

export function setFactoryPlanEditedRoutes(planKey: string, routes: FactoryRouteSlots) {
  updateSession(planKey, { routes });
}

/** Whether a decision on the plan was sent and its message is not yet in the thread. */
export function useFactoryPlanSending(
  planKey: string,
  arrived: (messageId: string) => boolean,
): boolean {
  const messageId = useFactoryPlanCardSessions((state) => state.byPlan[planKey]?.sendingMessageId);
  return messageId !== undefined && !arrived(messageId);
}

/** Marks a decision on the plan as sending; false when another one has not arrived yet. */
export function beginFactoryPlanSend(
  planKey: string,
  messageId: string,
  arrived: (messageId: string) => boolean,
): boolean {
  const sending = useFactoryPlanCardSessions.getState().byPlan[planKey]?.sendingMessageId;
  if (sending !== undefined && !arrived(sending)) return false;
  updateSession(planKey, { sendingMessageId: messageId });
  return true;
}

/** A send that failed: Approve and Deny are enabled again, unless a later send holds them. */
export function failFactoryPlanSend(planKey: string, messageId: string) {
  if (useFactoryPlanCardSessions.getState().byPlan[planKey]?.sendingMessageId !== messageId) return;
  updateSession(planKey, { sendingMessageId: undefined });
}

/** The Deny form's reason, or null while the form is closed. */
export function useFactoryPlanDenyReason(planKey: string): string | null {
  return useFactoryPlanCardSessions((state) => state.byPlan[planKey]?.denyReason ?? null);
}

/** A string opens the Deny form with that reason; null closes it and drops the reason. */
export function setFactoryPlanDenyReason(planKey: string, reason: string | null) {
  updateSession(planKey, { denyReason: reason ?? undefined });
}

/** Whether the declined card is open for the denial message that stands now. */
export function useFactoryPlanDeclinedOpen(planKey: string, denialId: string | null): boolean {
  return useFactoryPlanCardSessions(
    (state) => denialId !== null && state.byPlan[planKey]?.declinedOpenFor === denialId,
  );
}

/** A denial message id opens the declined card for that denial; null folds it. */
export function setFactoryPlanDeclinedOpen(planKey: string, denialId: string | null) {
  updateSession(planKey, { declinedOpenFor: denialId ?? undefined });
}
