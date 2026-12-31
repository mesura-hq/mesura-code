/**
 * The developer's subscriptions and the inference each gives in a month, in API
 * list-price dollars. No provider publishes these figures: they are measured and
 * re-measured monthly, see docs/operations/factory-plan-allowances.md. A run's share
 * of a plan is its own spend at list price over that plan's monthly figure.
 */
import type {
  FactoryRunQuotaProvider,
  FactoryRunState,
  FactoryRunTurnSpend,
  FactoryRunUsage,
} from "@t3tools/contracts/factory";

import { factoryTraceTurnKey, factoryTraceUsdText } from "./factoryRunTrace.ts";
import { FACTORY_QUOTA_HARNESS } from "./factoryRunUsage.ts";

export type FactoryPlanProvider = FactoryRunTurnSpend["provider"] | "gemini";

export interface FactoryPlanAllowance {
  readonly provider: FactoryPlanProvider;
  readonly plan: string;
  readonly priceUsd: number;
  /** List-price dollars of inference in an ordinary month, for the reference model. */
  readonly monthlyApiUsd: number;
  readonly lowApiUsd: number;
  readonly highApiUsd: number;
  readonly referenceModel: string;
}

/** The day the figures below were measured; they go stale `FACTORY_PLAN_STALE_AFTER_DAYS` later. */
export const FACTORY_PLAN_ALLOWANCES_MEASURED_ON = "2026-12-05";
export const FACTORY_PLAN_STALE_AFTER_DAYS = 35;

export const FACTORY_PLAN_ALLOWANCES: ReadonlyArray<FactoryPlanAllowance> = [
  {
    provider: "claude",
    plan: "Claude Ultra",
    priceUsd: 200,
    monthlyApiUsd: 11_390,
    lowApiUsd: 8_830,
    highApiUsd: 12_700,
    referenceModel: "claude-opus-5-5",
  },
  {
    provider: "codex",
    plan: "ChatGPT Pro",
    priceUsd: 200,
    monthlyApiUsd: 4_480,
    lowApiUsd: 1_960,
    highApiUsd: 4_870,
    referenceModel: "gpt-6.2-sol",
  },
  {
    provider: "gemini",
    plan: "Google AI Ultra 5×",
    priceUsd: 100,
    monthlyApiUsd: 1_390,
    lowApiUsd: 870,
    highApiUsd: 2_610,
    referenceModel: "gemini-4-neon",
  },
];

const DAY_MS = 24 * 60 * 60 * 1000;

/** The instant the allowances above stop being current. */
export const FACTORY_PLAN_ALLOWANCES_STALE_AT_MS =
  Date.parse(`${FACTORY_PLAN_ALLOWANCES_MEASURED_ON}T00:00:00Z`) +
  FACTORY_PLAN_STALE_AFTER_DAYS * DAY_MS;

export const factoryPlanAllowancesStale = (nowMs: number) =>
  nowMs >= FACTORY_PLAN_ALLOWANCES_STALE_AT_MS;

const planOf = new Map(FACTORY_PLAN_ALLOWANCES.map((plan) => [plan.provider, plan]));

/** What `apiUsd` of list-price spend is worth in the plan's own dollars. */
const planUsdOf = (plan: FactoryPlanAllowance, apiUsd: number) =>
  (apiUsd / plan.monthlyApiUsd) * plan.priceUsd;

export interface FactoryRunPlanShare {
  readonly plan: FactoryPlanAllowance;
  readonly apiUsd: number;
  /** Percent of the plan's month. */
  readonly monthPercent: number;
  /** The same share in the plan's own dollars. */
  readonly planUsd: number;
  readonly pricedTurns: number;
  readonly unpricedTurns: number;
}

/** Every plan with the run's share of it; a plan the run did not use has no turns. */
export function factoryRunPlanShares(
  turns: ReadonlyArray<FactoryRunTurnSpend>,
): ReadonlyArray<FactoryRunPlanShare> {
  return FACTORY_PLAN_ALLOWANCES.map((plan) => {
    const own = turns.filter((turn) => turn.provider === plan.provider);
    const priced = own.flatMap((turn) => (turn.apiUsd === null ? [] : [turn.apiUsd]));
    const apiUsd = priced.reduce((sum, usd) => sum + usd, 0);
    return {
      plan,
      apiUsd,
      monthPercent: (apiUsd / plan.monthlyApiUsd) * 100,
      planUsd: planUsdOf(plan, apiUsd),
      pricedTurns: priced.length,
      unpricedTurns: own.length - priced.length,
    };
  });
}

/** Each priced turn's share in plan dollars, by `factoryTraceTurnKey`. */
export function factoryPlanUsdByTurn(
  turns: ReadonlyArray<FactoryRunTurnSpend>,
): ReadonlyMap<string, number> {
  const byTurn = new Map<string, number>();
  for (const turn of turns) {
    const plan = planOf.get(turn.provider);
    if (plan !== undefined && turn.apiUsd !== null) {
      byTurn.set(turn.key, planUsdOf(plan, turn.apiUsd));
    }
  }
  return byTurn;
}

/**
 * Plan dollars, which for one turn are often under a cent. A lower bound is rounded
 * down at the shown precision, so it never claims more than was priced.
 */
export function factoryPlanUsdText(usd: number, lowerBound = false): string {
  if (lowerBound)
    return usd < 10 ? `$${(Math.floor(usd * 100) / 100).toFixed(2)}` : `$${Math.floor(usd)}`;
  return usd > 0 && usd < 0.01 ? "<$0.01" : factoryTraceUsdText(usd);
}

const QUOTA_PROVIDERS = Object.keys(
  FACTORY_QUOTA_HARNESS,
) as ReadonlyArray<FactoryRunQuotaProvider>;

/**
 * The server's priced turns matched to the run as it stands now. A turn the answer does
 * not know yet, because it started after the read, counts as unpriced.
 */
export function factoryRunTurnSpendsNow(
  state: FactoryRunState,
  priced: ReadonlyArray<FactoryRunTurnSpend>,
): ReadonlyArray<FactoryRunTurnSpend> {
  const known = new Map(priced.map((turn) => [turn.key, turn]));
  return state.phases.flatMap((phase) =>
    phase.dispatches.flatMap((dispatch) => {
      const provider = QUOTA_PROVIDERS.find(
        (each) => FACTORY_QUOTA_HARNESS[each] === dispatch.harness,
      );
      if (provider === undefined) return [];
      const key = factoryTraceTurnKey(phase.index, dispatch);
      return [known.get(key) ?? { key, provider, apiUsd: null }];
    }),
  );
}

/**
 * What a run's prices depend on: how many turns finished and whether the run ended.
 * The server stamps it from the snapshot it priced, the client from the run it shows.
 */
export function factoryRunPricingRevision(state: FactoryRunState): string {
  const finished = state.phases.reduce(
    (count, phase) =>
      count + phase.dispatches.filter((dispatch) => dispatch.finishedAt !== null).length,
    0,
  );
  return `${finished}:${state.finishedAt ?? ""}`;
}

/** When the run last finished a turn or ended; compared with `readAt` only for older servers. */
function lastPricingEventMs(state: FactoryRunState): number | null {
  const instants = [
    state.finishedAt,
    ...state.phases.flatMap((phase) => phase.dispatches.map((dispatch) => dispatch.finishedAt)),
  ].flatMap((at) => (at === null ? [] : [Date.parse(at)]));
  return instants.length === 0 ? null : Math.max(...instants);
}

/**
 * Whether a usage answer priced a different snapshot of the run than `state`. Read
 * times prove nothing: the server can stamp `readAt` after a turn's finish while its
 * snapshot still predates it, and event times come from another clock.
 */
export function factoryRunUsageOutdated(
  state: FactoryRunState,
  usage: Pick<FactoryRunUsage, "readAt" | "revision">,
): boolean {
  if (usage.revision !== undefined) return usage.revision !== factoryRunPricingRevision(state);
  const lastMs = lastPricingEventMs(state);
  return lastMs !== null && lastMs > Date.parse(usage.readAt);
}
