import type { AllocationSubscription, UsageAllocation } from "@t3tools/shared/usageAllocation";
import { formatDayShort, formatTokens, formatUsd } from "@t3tools/shared/usageFormat";
import { T, useGT, useLocale } from "gt-react";
import { useState } from "react";

import type { UsageAllocationDecision } from "../../state/usageAllocation";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { formatAmounts } from "./usageAllocationExport";
import { PROVIDER_PRESENTATION } from "./usageProviders";

const CURRENCIES = ["USD", "ARS", "EUR"];

/** `1234.5` or `1234,5`; empty is no fee. */
export function parseFee(text: string): number | null | undefined {
  const value = text.trim().replace(",", ".");
  if (value === "") return null;
  return /^\d+(\.\d{1,2})?$/.test(value) ? Number(value) : undefined;
}

export function UsageSubscriptionFees({
  allocation,
  onSave,
}: {
  readonly allocation: UsageAllocation;
  readonly onSave: (...decisions: readonly UsageAllocationDecision[]) => Promise<void>;
}) {
  return (
    <section className="flex flex-col gap-3">
      <h3 className="text-sm font-medium text-foreground">
        <T>Subscriptions</T>
      </h3>
      <ul className="flex flex-col divide-y divide-border/50">
        {allocation.subscriptions.map((subscription) => (
          <SubscriptionFee
            key={subscription.key}
            subscription={subscription}
            onChange={(amount, currency) =>
              void onSave({
                kind: "price",
                month: allocation.month,
                subscription: subscription.key,
                amount,
                currency,
              })
            }
          />
        ))}
      </ul>
    </section>
  );
}

function SubscriptionFee({
  subscription,
  onChange,
}: {
  readonly subscription: AllocationSubscription;
  readonly onChange: (amount: number | null, currency: string) => void;
}) {
  const gt = useGT();
  const locale = useLocale();
  const { fee, capacity } = subscription;
  const provider = PROVIDER_PRESENTATION[subscription.provider];
  const [draft, setDraft] = useState(fee === null ? "" : String(fee.amount));
  const [currency, setCurrency] = useState(fee?.currency ?? "USD");
  const amount = parseFee(draft);
  const commit = (nextCurrency = currency) => {
    if (amount === undefined) return;
    if (amount === (fee?.amount ?? null) && nextCurrency === (fee?.currency ?? nextCurrency))
      return;
    onChange(amount, nextCurrency);
  };
  const money = (value: number) =>
    formatAmounts(new Map([[fee?.currency ?? "USD", value]]), locale);

  return (
    <li className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2 py-3">
      <div className="flex min-w-0 flex-col gap-0.5">
        <p className="flex min-w-0 items-center gap-2 text-sm text-foreground">
          <span
            aria-hidden
            className="size-2 shrink-0 rounded-full"
            style={{ backgroundColor: provider.color }}
          />
          <span className="shrink-0">{provider.label}</span>
          <span className="truncate text-muted-foreground">{subscription.label}</span>
        </p>
        <p className="text-xs text-muted-foreground tabular-nums">
          {gt`${{ cost: formatUsd(subscription.costUsd, locale) }} at API prices · ${{ tokens: formatTokens(subscription.tokens, locale) }} tokens`}
        </p>
        <p className="text-xs text-muted-foreground tabular-nums">
          {capacity === null
            ? subscription.severalWeeklyLimits
              ? gt`It has several weekly limits that fill apart, so it cannot be split by capacity.`
              : gt`No weekly readings for this month, so it cannot be split by capacity.`
            : fee === null
              ? gt`Weekly readings since ${{ date: formatDayShort(new Date(capacity.validFrom).toISOString().slice(0, 10), locale) }}.`
              : gt`Idle: ${{ idle: money(capacity.idle) }} · Without a reading: ${{ unmeasured: money(capacity.unmeasured) }} · Readings since ${{ date: formatDayShort(new Date(capacity.validFrom).toISOString().slice(0, 10), locale) }}`}
        </p>
      </div>
      <div className="flex items-center gap-2">
        <div className="w-28">
          <Input
            size="sm"
            inputMode="decimal"
            placeholder={gt`Monthly fee`}
            aria-label={gt`Monthly fee of ${{ provider: provider.label }}`}
            aria-invalid={amount === undefined}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onBlur={() => commit()}
            onKeyDown={(event) => {
              if (event.key === "Enter") commit();
            }}
          />
        </div>
        <Select
          value={currency}
          onValueChange={(next) => {
            if (next === null) return;
            setCurrency(next);
            commit(next);
          }}
        >
          <SelectTrigger size="xs" variant="ghost" aria-label={gt`Currency`}>
            <SelectValue />
          </SelectTrigger>
          <SelectPopup align="end">
            {CURRENCIES.map((code) => (
              <SelectItem key={code} value={code}>
                {code}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      </div>
    </li>
  );
}
