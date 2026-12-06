import { describe, expect, it } from "@effect/vitest";

import {
  FACTORY_PLAN_ALLOWANCES,
  factoryPlanAllowancesStale,
  factoryPlanUsdByTurn,
  factoryPlanUsdText,
  factoryRunPlanShares,
  factoryRunPricingRevision,
  factoryRunTurnSpendsNow,
  factoryRunUsageOutdated,
} from "./factoryPlanAllowance.ts";
import { emptyFactoryRunState, foldFactoryRunLine } from "./factoryRun.ts";

const line = (event: Record<string, unknown>) => JSON.stringify({ v: 1, ...event });

/** A one-phase run: a finished Claude turn, then a Codex turn still running. */
const RUN = [
  line({
    at: "2026-12-06T01:00:00.000Z",
    type: "run.started",
    runId: "plan-run",
    request: "Plan",
    phases: [{ index: 1, title: "One", acceptance: [] }],
  }),
  line({
    at: "2026-12-06T01:00:05.000Z",
    type: "dispatch.started",
    phase: 1,
    role: "implementer",
    turn: 1,
    harness: "claude",
    model: "claude-opus-5-5",
    promptFile: "p.md",
    outputFile: "o.jsonl",
  }),
  line({
    at: "2026-12-06T01:20:00.000Z",
    type: "dispatch.finished",
    phase: 1,
    role: "implementer",
    turn: 1,
    sessionId: "s1",
    stopReason: "end_turn",
    costUsd: 6.5,
    reportFile: "r.md",
  }),
  line({
    at: "2026-12-06T01:21:00.000Z",
    type: "dispatch.started",
    phase: 1,
    role: "verifier",
    turn: 1,
    harness: "codex",
    model: "gpt-6-luna",
    promptFile: "p2.md",
    outputFile: "o2.jsonl",
  }),
].reduce(foldFactoryRunLine, emptyFactoryRunState("/runs/plan-run"));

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

  it("counts a turn the server's answer does not know yet as unpriced", () => {
    const priced = [
      { key: "1:implementer:1:2026-12-06T01:00:05.000Z", provider: "claude" as const, apiUsd: 6.5 },
    ];

    expect(factoryRunTurnSpendsNow(RUN, priced)).toEqual([
      priced[0],
      { key: "1:verifier:1:2026-12-06T01:21:00.000Z", provider: "codex", apiUsd: null },
    ]);
  });

  it("calls an answer outdated when it priced a snapshot without the latest finish", () => {
    // The snapshot predates the implementer's finish although it was stamped after it.
    const snapshot = factoryRunPricingRevision(emptyFactoryRunState("/runs/plan-run"));
    expect(
      factoryRunUsageOutdated(RUN, { readAt: "2026-12-06T01:20:00.001Z", revision: snapshot }),
    ).toBe(true);
    expect(
      factoryRunUsageOutdated(RUN, {
        readAt: "2026-12-06T01:00:00.000Z",
        revision: factoryRunPricingRevision(RUN),
      }),
    ).toBe(false);
  });

  it("falls back to read times for an answer from an older server", () => {
    expect(factoryRunUsageOutdated(RUN, { readAt: "2026-12-06T01:19:59.000Z" })).toBe(true);
    expect(factoryRunUsageOutdated(RUN, { readAt: "2026-12-06T01:20:00.000Z" })).toBe(false);
  });

  it("rounds a lower bound down so it never claims more than was priced", () => {
    expect(factoryPlanUsdText(2.006696, true)).toBe("$2.00");
    expect(factoryPlanUsdText(0.004464, true)).toBe("$0.00");
    expect(factoryPlanUsdText(12.9, true)).toBe("$12");
    expect(factoryPlanUsdText(2.006696)).toBe("$2.01");
    expect(factoryPlanUsdText(0.004464)).toBe("<$0.01");
  });
});
