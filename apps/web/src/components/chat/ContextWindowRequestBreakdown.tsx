import { useFormattingLocale } from "../../i18n/I18nProvider";
import {
  CONTEXT_WINDOW_COLD_CACHE_MESSAGE,
  type ContextWindowSegmentKind,
  type ContextWindowSnapshot,
  deriveContextWindowCacheSplit,
  deriveContextWindowRequestBreakdown,
  deriveContextWindowRequestSegments,
  formatContextWindowCachedPercentage,
  formatContextWindowTokens,
  isContextWindowCacheCold,
} from "~/lib/contextWindow";
import { ContextWindowSegmentDot, ContextWindowSegmentedBar } from "./ContextWindowSegments";

function BreakdownRow(props: {
  label: string;
  dotKind?: ContextWindowSegmentKind;
  children: React.ReactNode;
}) {
  return (
    <div className="flex items-baseline justify-between gap-3 text-search-label leading-4">
      <span className="text-secondary-label">
        {props.dotKind ? <ContextWindowSegmentDot kind={props.dotKind} /> : null}
        {props.label}
      </span>
      <span className="font-medium tabular-nums text-secondary-label">{props.children}</span>
    </div>
  );
}

/**
 * Input, output and prompt-cache split of the latest request, shown in the
 * context window popover. The full-width bar stretches the request's parts so
 * their proportions stay readable when the window is mostly empty. Renders
 * nothing when the provider reports no input.
 */
export function ContextWindowRequestBreakdown(props: { usage: ContextWindowSnapshot }) {
  const formattingLocale = useFormattingLocale();
  const breakdown = deriveContextWindowRequestBreakdown(props.usage);
  if (!breakdown) {
    return null;
  }
  const requestSegments = deriveContextWindowRequestSegments(props.usage);
  const isCacheCold = isContextWindowCacheCold(breakdown);
  const cacheParts = deriveContextWindowCacheSplit(breakdown);

  return (
    <div className="mt-1 flex flex-col gap-1 border-t border-border/60 pt-2">
      <div className="font-medium text-muted-foreground text-search-label">Last request</div>
      {requestSegments.length > 1 ? (
        <ContextWindowSegmentedBar segments={requestSegments} scale="request" className="h-2" />
      ) : null}
      <BreakdownRow label="Input" {...(cacheParts.length === 0 ? { dotKind: "input" } : {})}>
        {formatContextWindowTokens(breakdown.inputTokens, formattingLocale)}
        {breakdown.cachedPercentage !== null ? (
          <>
            <span className="mx-1">·</span>
            <span style={isCacheCold ? { color: "var(--color-warning)" } : undefined}>
              {formatContextWindowCachedPercentage(breakdown.cachedPercentage)} cached
            </span>
          </>
        ) : null}
      </BreakdownRow>
      {cacheParts.length > 0 ? (
        <div className="flex justify-end gap-2 text-caption-plus leading-4 tabular-nums text-secondary-label/80">
          {cacheParts.map((part) => (
            <span key={part.kind} className="whitespace-nowrap">
              <ContextWindowSegmentDot kind={part.kind} />
              {part.text}
            </span>
          ))}
        </div>
      ) : null}
      {breakdown.outputTokens !== null ? (
        <BreakdownRow label="Output" dotKind="output">
          {formatContextWindowTokens(breakdown.outputTokens, formattingLocale)}
          {breakdown.reasoningTokens !== null && breakdown.reasoningTokens > 0 ? (
            <>
              <span className="mx-1">·</span>
              thinking {formatContextWindowTokens(breakdown.reasoningTokens, formattingLocale)}
            </>
          ) : null}
        </BreakdownRow>
      ) : null}
      {isCacheCold ? (
        <div
          className="text-pretty text-search-label leading-4"
          style={{ color: "var(--color-warning)" }}
        >
          {CONTEXT_WINDOW_COLD_CACHE_MESSAGE}
        </div>
      ) : null}
    </div>
  );
}
