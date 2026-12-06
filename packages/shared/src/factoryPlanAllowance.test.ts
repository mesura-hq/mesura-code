import { describe, expect, it } from "@effect/vitest";

import {
  FACTORY_PLAN_ALLOWANCES,
  factoryPlanAllowancesStale,
  factoryPlanUsdByTurn,
  factoryRunPlanShares,
} from "./factoryPlanAllowance.ts";

const planOf = (provider: string) =>
  FACTORY_PLAN_ALLOWANCES.find((plan) => plan.provider === provider)!;

describe("factory plan allowance", () => {
  it("prices a run in each plan's own dollars and lists the plans it did not use", () => {
    const claude = planOf("claude");
    const turns = [
      { key: "a", provider: "claude" as const, apiUsd: claude.monthlyApiUsd / 100 },
      { key: "b", provider: "codex" as const, apiUsd: null },
    ];

    const shares = factoryRunPlanShares(turns);

    expect(shares.find((share) => share.plan.provider === "claude")).toMatchObject({
      monthPercent: 1,
      planUsd: claude.priceUsd / 100,
      pricedTurns: 1,
      unpricedTurns: 0,
    });
    expect(shares.find((share) => share.plan.provider === "codex")).toMatchObject({
      apiUsd: 0,
      pricedTurns: 0,
      unpricedTurns: 1,
    });
    expect(shares.find((share) => share.plan.provider === "gemini")).toMatchObject({
      pricedTurns: 0,
      unpricedTurns: 0,
    });
    expect([...factoryPlanUsdByTurn(turns).keys()]).toEqual(["a"]);
  });

  it("goes stale 35 days after the allowances were measured", () => {
    expect(factoryPlanAllowancesStale(Date.parse("2027-01-08T23:59:59Z"))).toBe(false);
    expect(factoryPlanAllowancesStale(Date.parse("2027-01-09T00:00:00Z"))).toBe(true);
  });
});
