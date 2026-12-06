import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import type { FactoryRunState, FactoryRunUsage, ScopedThreadRef } from "@t3tools/contracts";
import {
  readFactoryRunUsageState,
  type FactoryRunUsageState,
} from "@t3tools/client-runtime/state/factory";
import {
  FACTORY_PLAN_ALLOWANCES_MEASURED_ON,
  FACTORY_PLAN_ALLOWANCES_STALE_AT_MS,
  factoryPlanAllowancesStale,
  factoryPlanUsdText,
  factoryRunPricingRevision,
  factoryRunPlanShares,
  factoryRunTurnSpendsNow,
  factoryRunUsageOutdated,
  type FactoryRunPlanShare,
} from "@t3tools/shared/factoryPlanAllowance";
import { factoryTraceUsdText } from "@t3tools/shared/factoryRunTrace";
import { T, useGT, Var } from "gt-react";
import { memo, useEffect, useRef, useSyncExternalStore } from "react";

import { Badge } from "../components/ui/badge";
import { Skeleton } from "../components/ui/skeleton";
import { factoryEnvironment } from "../state/factory";

/**
 * The run's usage, read again whenever the cached answer priced another snapshot of the
 * run than the one shown, including after the reader was unmounted. A refresh keeps the last
 * answer on screen until the new one arrives.
 */
export function useFactoryRunUsage(
  threadRef: ScopedThreadRef,
  runId: string,
  run: FactoryRunState | null,
): FactoryRunUsageState {
  const atom = factoryEnvironment.factoryRunUsage({
    environmentId: threadRef.environmentId,
    input: { threadId: threadRef.threadId, runId },
  });
  const refresh = useAtomRefresh(atom);
  const usage = readFactoryRunUsageState(useAtomValue(atom));
  const revision = run === null ? null : factoryRunPricingRevision(run);
  const outdated =
    run !== null && usage.status === "ready" && factoryRunUsageOutdated(run, usage.usage);
  // One refresh per state of the run: a server snapshot ahead of the stream must not loop.
  const refreshedFor = useRef<string | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fork: re-reads the server's prices when the cached answer predates the run's last finished turn; the query lives outside React
  useEffect(() => {
    if (!outdated || refreshedFor.current === revision) return;
    refreshedFor.current = revision;
    refresh();
  }, [outdated, revision, refresh]);
  return usage;
}

/** Whether the server priced any turn: until then the harnesses' own figures stay on show. */
export function factoryRunUsageHasPrices(state: FactoryRunUsageState): boolean {
  return state.status === "ready" && (state.usage.turns ?? []).some((turn) => turn.apiUsd !== null);
}

/** setTimeout fires at once past this delay, so longer waits are taken in steps. */
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

const subscribeStaleDeadline = (onChange: () => void) => {
  let timer: number | undefined;
  const arm = () => {
    const delayMs = FACTORY_PLAN_ALLOWANCES_STALE_AT_MS - Date.now();
    if (delayMs <= 0) {
      onChange();
      return;
    }
    timer = window.setTimeout(arm, Math.min(delayMs, MAX_TIMER_DELAY_MS));
  };
  if (!factoryPlanAllowancesStale(Date.now())) arm();
  return () => window.clearTimeout(timer);
};

/** Turns true at the allowances' deadline, even on a finished run nothing else re-renders. */
const useAllowancesStale = () =>
  useSyncExternalStore(
    subscribeStaleDeadline,
    () => factoryPlanAllowancesStale(Date.now()),
    () => factoryPlanAllowancesStale(Date.now()),
  );

/** A lower bound is rounded down at the shown precision, so it never claims more than was priced. */
function percentText(percent: number, lowerBound = false): string {
  if (lowerBound) {
    return `${percent < 10 ? (Math.floor(percent * 10) / 10).toFixed(1) : Math.floor(percent)}%`;
  }
  return percent > 0 && percent < 0.1
    ? "<0.1%"
    : `${percent < 10 ? percent.toFixed(1) : Math.round(percent)}%`;
}

/** Bars span 0 to this share of the month, so one run reads at a glance. */
const BAR_SCALE_PERCENT = 5;

/** The calibration day is a UTC calendar date; formatting it in local time can shift it. */
const MEASURED_ON_TEXT = new Date(
  `${FACTORY_PLAN_ALLOWANCES_MEASURED_ON}T00:00:00Z`,
).toLocaleDateString(undefined, {
  month: "short",
  day: "numeric",
  year: "numeric",
  timeZone: "UTC",
});

/** The weekly meter's climb between two readings taken during the run, or null without two. */
function weekMovedPercent(
  usage: FactoryRunUsage,
  provider: FactoryRunPlanShare["plan"]["provider"],
): number | null {
  const week = usage.providers
    .find((entry) => entry.provider === provider)
    ?.windows.find((window) => window.window === "seven_day");
  return week === undefined || week.samples < 2 || week.firstAt === week.lastAt
    ? null
    : week.movedPercent;
}

function PlanRow({ share, usage }: { share: FactoryRunPlanShare; usage: FactoryRunUsage }) {
  const gt = useGT();
  const { plan } = share;
  const price = `$${plan.priceUsd}`;
  if (share.pricedTurns + share.unpricedTurns === 0) {
    return (
      <div className="grid grid-cols-[7.5rem_1fr] gap-x-3 text-xs">
        <span className="text-foreground">{plan.plan}</span>
        <span className="text-muted-foreground">
          {gt("{price} plan · not used in this run", { price })}
        </span>
      </div>
    );
  }
  if (share.pricedTurns === 0) {
    return (
      <div className="grid grid-cols-[7.5rem_1fr] gap-x-3 text-xs">
        <span className="text-foreground">{plan.plan}</span>
        <span className="text-muted-foreground">
          {gt(
            "{price} plan · {count, plural, =1 {its 1 turn has no price} other {its {count} turns have no price}}",
            { price, count: share.unpricedTurns },
          )}
        </span>
      </div>
    );
  }
  const moved = weekMovedPercent(usage, plan.provider);
  const partial = share.unpricedTurns > 0;
  const basis = [
    gt("{price} plan", { price }),
    gt("API {spend} of ≈ {allowance} a month", {
      spend: factoryTraceUsdText(share.apiUsd),
      allowance: `$${plan.monthlyApiUsd.toLocaleString("en-US")}`,
    }),
    moved === null
      ? null
      : gt("weekly meter +{moved} during the run", { moved: `${Number(moved.toFixed(2))}%` }),
    partial
      ? gt("{count, plural, =1 {1 turn unpriced} other {{count} turns unpriced}}", {
          count: share.unpricedTurns,
        })
      : null,
  ].filter((part) => part !== null);
  return (
    <div className="grid grid-cols-[7.5rem_1fr_auto] items-center gap-x-3 gap-y-0.5 text-xs">
      <span className="text-foreground">{plan.plan}</span>
      <div
        className="relative h-1.5 overflow-hidden rounded-full bg-muted"
        role="img"
        aria-label={gt("{plan}: about {percent} of the month", {
          plan: plan.plan,
          percent: percentText(share.monthPercent),
        })}
      >
        <div
          className="absolute inset-y-0 left-0 rounded-full bg-foreground/70"
          style={{ width: `${Math.min(100, (share.monthPercent / BAR_SCALE_PERCENT) * 100)}%` }}
        />
      </div>
      <span className="text-right text-foreground tabular-nums">
        {partial ? "≥ " : null}
        {percentText(share.monthPercent, partial)}{" "}
        <span className="text-muted-foreground">
          {partial ? "≥" : "≈"} {factoryPlanUsdText(share.planUsd, partial)}
        </span>
      </span>
      <span className="col-start-2 col-end-4 text-search-label text-muted-foreground tabular-nums">
        {basis.join(" · ")}
      </span>
    </div>
  );
}

/**
 * What the run used of each plan: its spend at API list price over the inference the
 * plan gives in a month. Renders nothing until the server has priced a turn.
 */
export const FactoryPlanShareBlock = memo(function FactoryPlanShareBlock({
  state,
  run,
}: {
  state: FactoryRunUsageState;
  /** The run as it stands now: turns the answer predates count as unpriced. */
  run: FactoryRunState;
}) {
  const gt = useGT();
  const stale = useAllowancesStale();
  if (state.status === "failed") return null;
  if (state.status === "loading") {
    return (
      <div
        className="flex flex-col gap-2 rounded-xl border border-border/70 p-3"
        aria-label={gt("Loading the plan share")}
      >
        <Skeleton className="h-3 w-2/3" />
        <Skeleton className="h-1.5 w-full" />
      </div>
    );
  }
  if (!factoryRunUsageHasPrices(state)) return null;
  const { usage } = state;
  const shares = factoryRunPlanShares(factoryRunTurnSpendsNow(run, usage.turns ?? []));
  const planUsd = shares.reduce((sum, share) => sum + share.planUsd, 0);
  const planPrice = shares.reduce((sum, share) => sum + share.plan.priceUsd, 0);
  const partial = shares.some((share) => share.unpricedTurns > 0);
  const total = `${partial ? "≥" : "≈"} ${factoryPlanUsdText(planUsd, partial)}`;
  return (
    <section
      className="flex flex-col gap-2.5 rounded-xl border border-border/70 p-3"
      aria-label={gt("Share of your plans")}
    >
      <div className="flex items-baseline justify-between gap-2">
        <p className="text-xs text-muted-foreground">
          <T>
            <span className="text-sm font-medium text-foreground tabular-nums">
              <Var>{total}</Var>
            </span>{" "}
            of your <Var>{`$${planPrice}`}</Var> a month in plans
          </T>
        </p>
        <Badge variant={stale ? "warning" : "outline"}>
          {stale
            ? gt("stale estimate")
            : partial
              ? gt("partial estimate")
              : gt("estimate", { $context: "label: the figures are approximate" })}
        </Badge>
      </div>
      {shares.map((share) => (
        <PlanRow key={share.plan.provider} share={share} usage={usage} />
      ))}
      <p className="text-search-label text-muted-foreground">
        {stale
          ? gt("Monthly allowances measured {date}; re-measure them before trusting this.", {
              date: MEASURED_ON_TEXT,
            })
          : gt("Monthly allowances measured {date}, re-measured monthly.", {
              date: MEASURED_ON_TEXT,
            })}
      </p>
    </section>
  );
});

/** The plan share of a run, read on its own: the report's copy of the Run tab's header. */
export function FactoryRunUsageBlock({
  threadRef,
  state,
}: {
  threadRef: ScopedThreadRef;
  state: FactoryRunState;
}) {
  return (
    <FactoryPlanShareBlock state={useFactoryRunUsage(threadRef, state.runId, state)} run={state} />
  );
}
