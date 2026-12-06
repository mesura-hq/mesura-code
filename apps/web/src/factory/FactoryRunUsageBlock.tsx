import { useAtomValue } from "@effect/atom-react";
import type { FactoryRunUsage, ScopedThreadRef } from "@t3tools/contracts";
import {
  readFactoryRunUsageState,
  type FactoryRunUsageState,
} from "@t3tools/client-runtime/state/factory";
import {
  FACTORY_PLAN_ALLOWANCES_MEASURED_ON,
  factoryPlanAllowancesStale,
  factoryPlanUsdText,
  factoryRunPlanShares,
  type FactoryRunPlanShare,
} from "@t3tools/shared/factoryPlanAllowance";
import { factoryTraceUsdText } from "@t3tools/shared/factoryRunTrace";
import { T, useGT, Var } from "gt-react";
import { memo } from "react";

import { Badge } from "../components/ui/badge";
import { Skeleton } from "../components/ui/skeleton";
import { factoryEnvironment } from "../state/factory";

export function useFactoryRunUsage(
  threadRef: ScopedThreadRef,
  runId: string,
): FactoryRunUsageState {
  return readFactoryRunUsageState(
    useAtomValue(
      factoryEnvironment.factoryRunUsage({
        environmentId: threadRef.environmentId,
        input: { threadId: threadRef.threadId, runId },
      }),
    ),
  );
}

const percentText = (percent: number) =>
  percent > 0 && percent < 0.1
    ? "<0.1%"
    : `${percent < 10 ? percent.toFixed(1) : Math.round(percent)}%`;

/** Bars span 0 to this share of the month, so one run reads at a glance. */
const BAR_SCALE_PERCENT = 5;

const MEASURED_ON_TEXT = new Date(
  `${FACTORY_PLAN_ALLOWANCES_MEASURED_ON}T12:00:00Z`,
).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });

/** The account's measured climb this week, beside the estimate it should roughly agree with. */
function weekMovedPercent(
  usage: FactoryRunUsage,
  provider: FactoryRunPlanShare["plan"]["provider"],
): number | null {
  const moved = usage.providers
    .find((entry) => entry.provider === provider)
    ?.windows.find((window) => window.window === "seven_day")?.movedPercent;
  return moved === undefined ? null : Math.round(moved);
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
  const moved = weekMovedPercent(usage, plan.provider);
  const basis = [
    gt("{price} plan", { price }),
    gt("API {spend} of ≈ {allowance} a month", {
      spend: factoryTraceUsdText(share.apiUsd),
      allowance: `$${plan.monthlyApiUsd.toLocaleString("en-US")}`,
    }),
    moved === null ? null : gt("account moved +{moved}% this week", { moved }),
    share.unpricedTurns === 0
      ? null
      : gt("{count, plural, =1 {1 turn unpriced} other {{count} turns unpriced}}", {
          count: share.unpricedTurns,
        }),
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
        {percentText(share.monthPercent)}{" "}
        <span className="text-muted-foreground">≈ {factoryPlanUsdText(share.planUsd)}</span>
      </span>
      <span className="col-start-2 col-end-4 text-search-label text-muted-foreground tabular-nums">
        {basis.join(" · ")}
      </span>
    </div>
  );
}

/**
 * What the run used of each plan: its spend at API list price over the inference the
 * plan gives in a month. Renders nothing for a server that predates per-turn prices.
 */
export const FactoryPlanShareBlock = memo(function FactoryPlanShareBlock({
  state,
  nowMs,
}: {
  state: FactoryRunUsageState;
  nowMs: number;
}) {
  const gt = useGT();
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
  const { usage } = state;
  const turns = usage.turns ?? [];
  if (turns.length === 0) return null;
  const shares = factoryRunPlanShares(turns);
  const planUsd = shares.reduce((sum, share) => sum + share.planUsd, 0);
  const planPrice = shares.reduce((sum, share) => sum + share.plan.priceUsd, 0);
  const stale = factoryPlanAllowancesStale(nowMs);
  return (
    <section
      className="flex flex-col gap-2.5 rounded-xl border border-border/70 p-3"
      aria-label={gt("Share of your plans")}
    >
      <div className="flex items-baseline justify-between gap-2">
        <p className="text-xs text-muted-foreground">
          <T>
            <span className="text-sm font-medium text-foreground tabular-nums">
              ≈ <Var>{factoryPlanUsdText(planUsd)}</Var>
            </span>{" "}
            of your <Var>{`$${planPrice}`}</Var> a month in plans
          </T>
        </p>
        <Badge variant={stale ? "warning" : "outline"}>
          {stale
            ? gt("stale estimate")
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
  runId,
  nowMs,
}: {
  threadRef: ScopedThreadRef;
  runId: string;
  nowMs: number;
}) {
  return <FactoryPlanShareBlock state={useFactoryRunUsage(threadRef, runId)} nowMs={nowMs} />;
}
