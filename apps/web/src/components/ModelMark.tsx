import { useMessages } from "gt-react";
import { BotIcon } from "lucide-react";
import { memo, type CSSProperties } from "react";
import type { ProviderInstanceEntry } from "../providerInstances";
import { ClaudeAI, GoogleIcon, OpenAI } from "./Icons";
import { ProviderInstanceBadge, ProviderInstanceIcon } from "./chat/ProviderInstanceIcon";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";
import { resolveModelMark, type ModelLab } from "./modelMark";

const MODEL_MARK_HALO_SHADOW = [
  "0 0 2px var(--model-mark-halo)",
  "0 0 1px var(--model-mark-halo)",
  "0.5px 0 0 var(--model-mark-halo)",
  "-0.5px 0 0 var(--model-mark-halo)",
  "0 0.5px 0 var(--model-mark-halo)",
  "0 -0.5px 0 var(--model-mark-halo)",
].join(", ");

export type ModelMarkProvider = Pick<
  ProviderInstanceEntry,
  | "driverKind"
  | "displayName"
  | "accentColor"
  | "acpRegistryAgentId"
  | "acpRegistryIconUrl"
  | "models"
  | "enabled"
>;

function LabMarkIcon({ lab }: { lab: ModelLab }) {
  switch (lab) {
    case "anthropic":
      return <ClaudeAI aria-hidden className="size-4 shrink-0 opacity-42" />;
    case "openai":
      return <OpenAI aria-hidden className="size-4 shrink-0 text-foreground opacity-42" />;
    case "google":
      return <GoogleIcon aria-hidden className="size-4 shrink-0 opacity-42" />;
  }
}

export const ModelMark = memo(function ModelMark(props: {
  readonly modelId: string;
  readonly providerEntry?: ModelMarkProvider | null | undefined;
  readonly showBadge?: boolean | undefined;
  readonly halo?: "sidebar" | "card" | undefined;
  readonly showTooltip?: boolean | undefined;
}) {
  const messages = useMessages();
  const selectedModel = props.providerEntry?.models.find((model) => model.slug === props.modelId);
  const mark = resolveModelMark(
    {
      modelId: props.modelId,
      displayName: selectedModel?.name,
      providerDisplayName: props.providerEntry?.displayName,
    },
    messages,
  );
  const haloValue = props.halo === "card" ? "var(--card)" : "var(--sidebar)";
  const showInstanceBadge =
    props.showBadge === true &&
    props.providerEntry != null &&
    props.providerEntry.driverKind !== "openaiCompatible";
  const badge = (
    <span
      role="img"
      aria-label={mark.ariaLabel}
      className="relative inline-flex size-4 shrink-0 items-center justify-center"
      style={{ "--model-mark-halo": haloValue } as CSSProperties}
    >
      {mark.lab ? (
        <LabMarkIcon lab={mark.lab} />
      ) : props.providerEntry ? (
        <ProviderInstanceIcon
          driverKind={props.providerEntry.driverKind}
          displayName={props.providerEntry.displayName}
          accentColor={props.providerEntry.accentColor}
          acpRegistryAgentId={props.providerEntry.acpRegistryAgentId}
          acpRegistryIconUrl={props.providerEntry.acpRegistryIconUrl}
          showBadge={false}
          size="compact"
          className="z-auto"
          iconClassName="size-4 opacity-42"
        />
      ) : (
        <BotIcon aria-hidden className="size-4 shrink-0 text-muted-foreground opacity-42" />
      )}
      {showInstanceBadge ? (
        <ProviderInstanceBadge
          displayName={props.providerEntry.displayName}
          accentColor={props.providerEntry.accentColor}
          badgeContent="none"
          size="compact"
          position="top-right"
          // A dot, not initials: initials in a 16px mark cover the model letter.
          className="h-2 min-w-2 px-0"
          indicatorBackground={haloValue}
        />
      ) : null}
      <span
        aria-hidden
        className="pointer-events-none absolute right-0 bottom-0 text-caption leading-none font-bold text-foreground select-none"
        style={{ textShadow: MODEL_MARK_HALO_SHADOW }}
      >
        {mark.letter}
      </span>
    </span>
  );
  if (!props.showTooltip) return badge;
  return (
    <SharedTooltipTrigger label={mark.ariaLabel} render={<span className="inline-flex shrink-0" />}>
      {badge}
    </SharedTooltipTrigger>
  );
});
