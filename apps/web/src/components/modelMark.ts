import { formatModelSlugName } from "@t3tools/shared/model";
import { msg } from "gt-react";
import { m, type MessageResolver } from "../i18n/messages";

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

// Anchored at the start of the model segment: a family name elsewhere in an id
// (`gpt4all`, `llama-o3-distill`, a `claude-router/` namespace) is not that lab's model.
const LAB_PATTERNS: ReadonlyArray<{ readonly lab: ModelLab; readonly pattern: RegExp }> = [
  { lab: "anthropic", pattern: /^claude(?:[-\s]|$)/i },
  { lab: "openai", pattern: /^(?:gpt-\d|o[1-9](?:[-\s]|$))/i },
  { lab: "google", pattern: /^gemini(?:[-\s]|$)/i },
];

export interface ModelMarkResolution {
  readonly lab: ModelLab | null;
  readonly labLabel: string | null;
  readonly letter: string;
  readonly modelName: string;
  readonly ariaLabel: string;
}

function stripModelNamespace(text: string): string {
  const slashIndex = text.lastIndexOf("/");
  const afterSlash = slashIndex >= 0 ? text.slice(slashIndex + 1).trim() : text.trim();
  const colonMatch = /^[A-Za-z0-9._\- ]+:\s+(.+)$/.exec(afterSlash);
  return (colonMatch?.[1] ?? afterSlash).trim();
}

function matchLab(text: string | null | undefined): ModelLab | null {
  if (!text) return null;
  for (const entry of LAB_PATTERNS) {
    if (entry.pattern.test(text)) return entry.lab;
  }
  return null;
}

function matchModelEntry(
  text: string | null | undefined,
  lab: ModelLab | null,
): ModelMarkEntry | null {
  if (!text) return null;
  for (const entry of MODEL_MARK_TABLE) {
    if (lab !== null && entry.lab !== lab) continue;
    if (entry.pattern.test(text)) return entry;
  }
  return null;
}

function fallbackLetter(text: string): string {
  const segment = stripModelNamespace(text) || text;
  const match = /[a-z0-9]/i.exec(segment);
  return match ? match[0].toUpperCase() : "?";
}

export function resolveModelMark(
  input: {
    readonly modelId: string;
    readonly displayName?: string | null | undefined;
    readonly providerDisplayName?: string | null | undefined;
  },
  resolve: MessageResolver = m,
): ModelMarkResolution {
  const trimmedDisplay = input.displayName?.trim() || "";
  const trimmedId = input.modelId.trim();
  const formattedId = trimmedId ? formatModelSlugName(trimmedId) : "";
  const modelName = trimmedDisplay || formattedId || trimmedId || resolve(msg("Model"));

  const idSegment = trimmedId ? stripModelNamespace(trimmedId) : "";
  const detectedLab = matchLab(idSegment) ?? matchLab(trimmedDisplay);
  const matchedVariant =
    matchModelEntry(idSegment, detectedLab) ??
    matchModelEntry(trimmedId, detectedLab) ??
    matchModelEntry(trimmedDisplay, detectedLab);
  const lab = detectedLab ?? matchedVariant?.lab ?? null;
  const letter = matchedVariant?.letter ?? fallbackLetter(trimmedDisplay || modelName);

  if (lab) {
    const labLabel = MODEL_LAB_LABELS[lab];
    return {
      lab,
      labLabel,
      letter,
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
    letter,
    modelName,
    ariaLabel,
  };
}
