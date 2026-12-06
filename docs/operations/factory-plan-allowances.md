# Factory plan allowances

The Factory's Run tab and report show a run's share of each subscription as
`run spend at API list price ÷ the plan's monthly allowance at API list price`. No
provider publishes that allowance in dollars, so `packages/shared/src/factoryPlanAllowance.ts`
holds measured figures with the day they were measured. The UI marks them stale
35 days later. Re-measure them about monthly, then update the table and
`FACTORY_PLAN_ALLOWANCES_MEASURED_ON` in one commit.

The run's own spend needs no refresh: Claude turns report dollars, and Codex turns are
priced from their tokens with the usage service's LiteLLM rates (`UsageService.priceRecords`).

## What a figure means

- A month is one ordinary weekly allowance × `30.44 / 7`. Five-hour windows limit when
  usage can happen and add nothing to the month.
- Each figure is for one reference model at Standard speed: Opus 5.5 for Claude,
  GPT-6.2 Sol for Codex, Gemini 4 Neon for Google. A run that mostly uses a model with a
  different quota weight per API dollar (Luna, Astra, Carbon) is a comparison, not a
  measurement.
- Leave out top-ups, one-time grants, bought or banked resets, API wallets and usage billed
  outside the subscription.

## Refresh procedure

1. **Check the account and the providers.** Plan name and price, the windows the account
   shows, and the provider's plan, pricing, model and release pages. Look for an
   entitlement, meter, price or model change since the last measurement; any of them makes
   the old figure stale at once.
2. **Measure ordinary work.** Read the weekly meter just before and just after sustained
   work: Claude `rate_limit_event` lines or the status line, Codex rollout `rate_limits`,
   Antigravity `/usage` JSON. One subscription, window and reference model at a time.
   Cover every machine on the account, or work only from this one during the interval.
   Collect at least three disjoint intervals from at least two weekly cycles, ideally
   10 points each and 30 in total.
3. **Price each interval.** `d = used_after − used_before` in points. `C` = the
   deduplicated requests completed in `(before, after]`, priced at Standard list rates:
   Claude from `~/.claude/projects/**.jsonl` by message and request id, Codex from
   `~/.codex/sessions/**` response records by response id. Leave out intervals with a
   reset, saturation or an unexplained meter drop.
4. **Pool.** `rate = ΣC / Σd`, `week = 100 × rate`, `month = week × 30.44 / 7`. Bracket
   each interval with `C / (d + 1)` and `C / (d − 1)` for the low and high figures. A
   run-only or machine-only slope is a lower bound on `rate`, never the figure itself.
5. **Compare with outside measurements** of the same tier and workload, and prefer your
   own when they disagree by less than the bracket.

The December 2026 calibration, with its sources and per-interval numbers, is in
`/home/dev/plans/factory-trace/research/plan-allowance-2026-12.md` on vigilia-home.
