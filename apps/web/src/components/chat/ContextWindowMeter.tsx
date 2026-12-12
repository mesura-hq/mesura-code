import { useFormattingLocale } from "../../i18n/I18nProvider";
import { Button } from "../ui/button";
import {
  type ContextWindowSnapshot,
  contextWindowLimitTokens,
  deriveContextWindowPressureColor,
  deriveContextWindowSegments,
  formatContextWindowAccessibilityLabel,
  formatContextWindowIndicatorLabels,
  formatContextWindowTokens,
  formatContextWindowUsedPercentage,
} from "~/lib/contextWindow";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { formatContextWindowCompactionMessage } from "./compaction.logic";
import { Minimize2Icon } from "lucide-react";
import { composerFloatingLayerProps } from "./composerEventScope";
import { ContextWindowRequestBreakdown } from "./ContextWindowRequestBreakdown";
import { ContextWindowSegmentedBar, ContextWindowSegmentedRing } from "./ContextWindowSegments";

export function ContextWindowMeter(props: {
  usage: ContextWindowSnapshot;
  modelDisplayName?: string | null;
  onCompact?: (() => void) | undefined;
  compactDisabled?: boolean | undefined;
  compactDisabledReason?: string | null | undefined;
}) {
  const formattingLocale = useFormattingLocale();
  const { usage, modelDisplayName, onCompact, compactDisabled, compactDisabledReason } = props;
  const usedPercentage = formatContextWindowUsedPercentage(usage.usedPercentage);
  const normalizedPercentage = Math.max(0, Math.min(100, usage.usedPercentage ?? 0));
  const radius = 9.75;
  const circumference = 2 * Math.PI * radius;
  const dashOffset = circumference * (1 - normalizedPercentage / 100);
  const totalProcessedTokens = usage.totalProcessedTokens ?? null;
  const showTotalProcessed = totalProcessedTokens !== null && totalProcessedTokens > 0;
  const labels = formatContextWindowIndicatorLabels(usage);
  const limitTokens = contextWindowLimitTokens(usage);
  // Mesura: with a compaction limit below the model's window, the window moves to its own row.
  const maxTokens = usage.maxTokens ?? null;
  const modelWindowTokens = maxTokens !== limitTokens ? maxTokens : null;
  const segments = deriveContextWindowSegments(usage);
  // mesura: from half full the ring alone takes one pressure colour, yellow to
  // red; the token labels stay muted.
  const usageColor =
    deriveContextWindowPressureColor(usage.usedPercentage) ??
    "color-mix(in oklab, var(--color-muted-foreground) 72%, transparent)";

  return (
    <Popover>
      <PopoverTrigger
        openOnHover
        delay={150}
        closeDelay={onCompact ? 150 : 0}
        render={
          // Mesura: the `65k ◯ 1M` pill is wider than a Button size allows, so it is a plain
          // button with the ghost-muted colors and an inset focus ring.
          <button
            type="button"
            className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-full px-1.5 text-2xs text-muted-foreground tabular-nums outline-none hover:bg-accent data-pressed:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            aria-label={formatContextWindowAccessibilityLabel(usage)}
          >
            <span className="font-medium">{labels.used}</span>
            <span className="relative flex size-4 shrink-0 items-center justify-center">
              {segments.length > 0 ? (
                <ContextWindowSegmentedRing
                  segments={segments}
                  usedPercentage={usage.usedPercentage}
                />
              ) : (
                <svg
                  viewBox="0 0 24 24"
                  className="-rotate-90 absolute inset-0 size-full transform-gpu mx-0!"
                  aria-hidden="true"
                >
                  <circle
                    cx="12"
                    cy="12"
                    r={radius}
                    fill="none"
                    className="stroke-muted-foreground/24"
                    strokeWidth="3"
                  />
                  <circle
                    cx="12"
                    cy="12"
                    r={radius}
                    fill="none"
                    stroke={usageColor}
                    strokeWidth="3"
                    strokeLinecap="round"
                    strokeDasharray={circumference}
                    strokeDashoffset={dashOffset}
                    className="transition-[stroke-dashoffset,stroke] duration-500 ease-out motion-reduce:transition-none"
                  />
                </svg>
              )}
            </span>
            {labels.max !== null ? <span>{labels.max}</span> : null}
          </button>
        }
      />
      <PopoverPopup
        {...composerFloatingLayerProps}
        tooltipStyle
        side="top"
        align="end"
        padding="none"
        width="sm"
        className="text-left whitespace-normal"
      >
        <div className="flex flex-col gap-2 p-(--floating-content-inset)">
          <div className="flex items-center justify-between gap-3">
            <div className="font-medium text-muted-foreground text-xs">
              {modelDisplayName ?? "Context Window"}
            </div>
            {limitTokens !== null && usedPercentage ? (
              <div className="text-secondary-label text-2xs tabular-nums">
                <span>{usedPercentage}</span>
                <span className="mx-1">·</span>
                <span>
                  {formatContextWindowTokens(usage.usedTokens, formattingLocale)}/
                  {formatContextWindowTokens(limitTokens, formattingLocale)}
                </span>
              </div>
            ) : (
              <div className="text-secondary-label text-2xs tabular-nums">
                {formatContextWindowTokens(usage.usedTokens, formattingLocale)}
              </div>
            )}
          </div>
          {segments.length > 0 ? (
            <ContextWindowSegmentedBar segments={segments} scale="window" />
          ) : null}
          {segments.length === 0 && limitTokens !== null ? (
            <div
              className="h-1.5 w-full overflow-hidden rounded-full bg-muted/60"
              role="progressbar"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(normalizedPercentage)}
              aria-label="Context window usage"
            >
              <div
                className="h-full rounded-full transition-[width,background-color] duration-500 ease-out motion-reduce:transition-none"
                style={{ width: `${normalizedPercentage}%`, backgroundColor: usageColor }}
              />
            </div>
          ) : null}
          <ContextWindowRequestBreakdown usage={usage} />
          {showTotalProcessed ? (
            <div className="flex items-center justify-between gap-3 text-2xs leading-4">
              <span className="text-secondary-label">Total processed</span>
              <span className="font-medium tabular-nums text-secondary-label">
                {formatContextWindowTokens(totalProcessedTokens, formattingLocale)}
              </span>
            </div>
          ) : null}
          {modelWindowTokens !== null ? (
            <div className="flex items-center justify-between gap-3 text-2xs leading-4">
              <span className="text-secondary-label">Model window</span>
              <span className="font-medium tabular-nums text-secondary-label">
                {formatContextWindowTokens(modelWindowTokens, formattingLocale)}
              </span>
            </div>
          ) : null}
          {usage.cost != null ? (
            <div className="flex items-center justify-between gap-3 text-2xs leading-4">
              <span className="text-secondary-label">Cost</span>
              <span className="font-medium tabular-nums text-secondary-label">
                {`${usage.cost.currency} ${usage.cost.amount.toFixed(Math.abs(usage.cost.amount) > 0 && Math.abs(usage.cost.amount) < 0.01 ? 4 : 2)}`}
              </span>
            </div>
          ) : null}
          {usage.compactsAutomatically ? (
            <div className="mt-1 text-pretty text-secondary-label text-2xs font-medium">
              {formatContextWindowCompactionMessage(usage.autoCompactThreshold)}
            </div>
          ) : null}
          {onCompact ? (
            <>
              <Button
                size="xs"
                variant="outline"
                className="mt-1 w-full justify-center"
                disabled={compactDisabled}
                onClick={onCompact}
              >
                <Minimize2Icon aria-hidden="true" />
                Compact context
              </Button>
              {compactDisabled && compactDisabledReason ? (
                <div className="text-pretty text-secondary-label text-2xs">
                  {compactDisabledReason}
                </div>
              ) : null}
            </>
          ) : null}
        </div>
      </PopoverPopup>
    </Popover>
  );
}

export function ContextWindowMeterPlaceholder() {
  return <span aria-hidden="true" className="h-7 w-[4.75rem] shrink-0" />;
}
