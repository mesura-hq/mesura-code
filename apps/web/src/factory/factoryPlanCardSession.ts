import type { FactoryRouteSlots } from "@t3tools/client-runtime/factory/routes";
import { useEffect } from "react";
import { create } from "zustand";

/** The timeline retains each plan's routes, send and Deny state across virtualized card mounts. */
interface FactoryPlanCardSession {
  readonly routes?: FactoryRouteSlots;
  /**
   * How many Approve or Deny messages applied to the plan when a send began. The send counts until
   * its message adds one, so a decision sent later (Approve after Deny) is not blocked by it.
   */
  readonly sendingAt?: number | undefined;
  /** The Deny reason being typed; absent while the Deny form is closed. */
  readonly denyReason?: string | undefined;
  /** A declined plan's card, opened from its one collapsed line. */
  readonly declinedOpen?: boolean;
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

/** Whether a decision on the plan is being sent, or went out and has not come back yet. */
export function useFactoryPlanSending(planKey: string, decisionCount: number): boolean {
  return useFactoryPlanCardSessions((state) => state.byPlan[planKey]?.sendingAt === decisionCount);
}

/** Marks a decision on the plan as sending; false when another control already sends one. */
export function beginFactoryPlanSend(planKey: string, decisionCount: number): boolean {
  if (useFactoryPlanCardSessions.getState().byPlan[planKey]?.sendingAt === decisionCount) {
    return false;
  }
  updateSession(planKey, { sendingAt: decisionCount });
  return true;
}

/** A send that failed: Approve and Deny are enabled again on every control. */
export function failFactoryPlanSend(planKey: string) {
  updateSession(planKey, { sendingAt: undefined });
}

/** The Deny form's reason, or null while the form is closed. */
export function useFactoryPlanDenyReason(planKey: string): string | null {
  return useFactoryPlanCardSessions((state) => state.byPlan[planKey]?.denyReason ?? null);
}

/** A string opens the Deny form with that reason; null closes it and drops the reason. */
export function setFactoryPlanDenyReason(planKey: string, reason: string | null) {
  updateSession(planKey, { denyReason: reason ?? undefined });
}

export function useFactoryPlanDeclinedOpen(planKey: string): boolean {
  return useFactoryPlanCardSessions((state) => state.byPlan[planKey]?.declinedOpen === true);
}

export function setFactoryPlanDeclinedOpen(planKey: string, open: boolean) {
  updateSession(planKey, { declinedOpen: open });
}
