import { formatModelSlugName } from "@t3tools/shared/model";

export type ModelLab = "anthropic" | "openai" | "google";

export const MODEL_LAB_LABELS: Readonly<Record<ModelLab, string>> = {
  anthropic: "Anthropic",
  openai: "OpenAI",
  google: "Google",
};

interface ModelMarkEntry {
  readonly lab: ModelLab;
  readonly letter: string;
  readonly pattern: RegExp;
}

const word = (token: string) => new RegExp(`(?:^|[^a-z])${token}(?:$|[^a-z])`, "i");

const MODEL_MARK_TABLE: ReadonlyArray<ModelMarkEntry> = [
  { lab: "anthropic", letter: "O", pattern: word("opus") },
  { lab: "anthropic", letter: "S", pattern: word("sonnet") },
  { lab: "anthropic", letter: "H", pattern: word("haiku") },
  { lab: "anthropic", letter: "F", pattern: word("fable") },
  { lab: "openai", letter: "A", pattern: word("astra") },
  { lab: "openai", letter: "S", pattern: word("sol") },
  { lab: "openai", letter: "T", pattern: word("terra") },
  { lab: "openai", letter: "L", pattern: word("luna") },
  { lab: "google", letter: "N", pattern: word("neon") },
  { lab: "google", letter: "C", pattern: word("carbon") },
  { lab: "google", letter: "H", pattern: word("hydrogen") },
  { lab: "google", letter: "E", pattern: word("helium") },
];

export interface ModelMarkResolution {
  readonly lab: ModelLab | null;
  readonly labLabel: string | null;
  readonly letter: string;
  readonly modelName: string;
  readonly ariaLabel: string;
}

function matchModelEntry(text: string | null | undefined): ModelMarkEntry | null {
  if (!text) return null;
  for (const entry of MODEL_MARK_TABLE) {
    if (entry.pattern.test(text)) return entry;
  }
  return null;
}

function fallbackLetter(text: string): string {
  const match = /[a-z0-9]/i.exec(text);
  return match ? match[0].toUpperCase() : "?";
}

export function resolveModelMark(input: {
  readonly modelId: string;
  readonly displayName?: string | null | undefined;
  readonly providerDisplayName?: string | null | undefined;
}): ModelMarkResolution {
  const trimmedDisplay = input.displayName?.trim() || "";
  const trimmedId = input.modelId.trim();
  const formattedId = trimmedId ? formatModelSlugName(trimmedId) : "";
  const modelName = trimmedDisplay || formattedId || trimmedId || "Model";

  const matched = matchModelEntry(trimmedId) ?? matchModelEntry(trimmedDisplay);
  if (matched) {
    const labLabel = MODEL_LAB_LABELS[matched.lab];
    return {
      lab: matched.lab,
      labLabel,
      letter: matched.letter,
      modelName,
      ariaLabel: `${modelName} · ${labLabel}`,
    };
  }

  const providerLabel = input.providerDisplayName?.trim() || null;
  const ariaLabel =
    providerLabel && providerLabel !== modelName ? `${modelName} · ${providerLabel}` : modelName;
  return {
    lab: null,
    labLabel: null,
    letter: fallbackLetter(trimmedDisplay || modelName),
    modelName,
    ariaLabel,
  };
}
