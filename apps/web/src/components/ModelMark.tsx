import { BotIcon } from "lucide-react";
import { memo, type CSSProperties } from "react";
import type { ProviderInstanceEntry } from "../providerInstances";
import { AntigravityIcon, ClaudeAI, OpenAI } from "./Icons";
import { ProviderInstanceIcon } from "./chat/ProviderInstanceIcon";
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
>;

function LabMarkIcon({ lab }: { lab: ModelLab }) {
  switch (lab) {
    case "anthropic":
      return <ClaudeAI aria-hidden className="size-4 shrink-0 opacity-42" />;
    case "openai":
      return <OpenAI aria-hidden className="size-4 shrink-0 text-foreground opacity-42" />;
    case "google":
      return <AntigravityIcon aria-hidden className="size-4 shrink-0 opacity-75" />;
  }
}

export const ModelMark = memo(function ModelMark(props: {
  readonly modelId: string;
  readonly providerEntry?: ModelMarkProvider | null | undefined;
  readonly halo?: "sidebar" | "card" | undefined;
  readonly showTooltip?: boolean | undefined;
}) {
  const selectedModel = props.providerEntry?.models.find((model) => model.slug === props.modelId);
  const mark = resolveModelMark({
    modelId: props.modelId,
    displayName: selectedModel?.name,
    providerDisplayName: props.providerEntry?.displayName,
  });
  const haloValue = props.halo === "card" ? "var(--card)" : "var(--sidebar)";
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
