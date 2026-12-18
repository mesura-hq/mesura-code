import { expect, it } from "vite-plus/test";

import { beginFactoryPlanSend, releaseFactoryPlanSend } from "./factoryPlanCardSession";

it("keeps a later decision's send held when an earlier send to the same plan fails", () => {
  const planKey = "session-test-plan";
  const arrivedIds = new Set<string>();
  const arrived = (messageId: string) => arrivedIds.has(messageId);

  expect(beginFactoryPlanSend(planKey, "deny-1", arrived)).toBe(true);
  // Another control cannot send while the first decision has not arrived.
  expect(beginFactoryPlanSend(planKey, "approve-1", arrived)).toBe(false);
  // Another client's decision arrives as the local denial: the next send may go.
  arrivedIds.add("deny-1");
  expect(beginFactoryPlanSend(planKey, "approve-1", arrived)).toBe(true);
  // The earlier send failing late does not release the approval still on its way.
  releaseFactoryPlanSend(planKey, "deny-1");
  expect(beginFactoryPlanSend(planKey, "approve-2", arrived)).toBe(false);
  releaseFactoryPlanSend(planKey, "approve-1");
  expect(beginFactoryPlanSend(planKey, "approve-2", arrived)).toBe(true);
});
