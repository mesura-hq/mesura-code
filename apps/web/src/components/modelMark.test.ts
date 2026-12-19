import { describe, expect, it } from "vite-plus/test";
import { resolveModelMark } from "./modelMark";

describe("resolveModelMark", () => {
  it.each([
    ["claude-opus-5-5", "Claude Opus 5.5", "anthropic", "Anthropic", "O"],
    ["claude-sonnet-5-5", "Claude Sonnet 5.5", "anthropic", "Anthropic", "S"],
    ["claude-haiku-5-5", "Claude Haiku 5.5", "anthropic", "Anthropic", "H"],
    ["claude-fable-5-2", "Claude Fable 5.2", "anthropic", "Anthropic", "F"],
    ["gpt-6.3-astra", "GPT-6.3 Astra", "openai", "OpenAI", "A"],
    ["gpt-6.1-sol", "GPT-6.1 Sol", "openai", "OpenAI", "S"],
    ["gpt-5.6-terra", "GPT-5.6 Terra", "openai", "OpenAI", "T"],
    ["gpt-6-luna", "GPT-6 Luna", "openai", "OpenAI", "L"],
    ["gemini-4-neon", "Gemini 4 Neon", "google", "Google", "N"],
    ["gemini-4-carbon", "Gemini 4 Carbon", "google", "Google", "C"],
    ["gemini-4-hydrogen", "Gemini 4 Hydrogen", "google", "Google", "H"],
    ["gemini-4-helium", "Gemini 4 Helium", "google", "Google", "E"],
  ] as const)(
    "maps %s (%s) to %s / %s",
    (modelId, displayName, expectedLab, expectedLabLabel, expectedLetter) => {
      expect(resolveModelMark({ modelId, displayName })).toEqual({
        lab: expectedLab,
        labLabel: expectedLabLabel,
        letter: expectedLetter,
        modelName: displayName,
        ariaLabel: `${displayName} · ${expectedLabLabel}`,
      });
    },
  );

  it("derives the lab from the model even when hosted by another harness or decorated id", () => {
    expect(
      resolveModelMark({
        modelId: "us.anthropic.claude-opus-4-6-v1",
        providerDisplayName: "Antigravity",
      }),
    ).toMatchObject({ lab: "anthropic", labLabel: "Anthropic", letter: "O" });

    expect(
      resolveModelMark({
        modelId: "openai/gpt-6-astra",
        providerDisplayName: "OpenCode",
      }),
    ).toMatchObject({ lab: "openai", labLabel: "OpenAI", letter: "A" });

    expect(
      resolveModelMark({
        modelId: "gemini-pro-orchestrator-neon",
        displayName: "Orchestrator (Neon)",
        providerDisplayName: "Antigravity",
      }),
    ).toEqual({
      lab: "google",
      labLabel: "Google",
      letter: "N",
      modelName: "Orchestrator (Neon)",
      ariaLabel: "Orchestrator (Neon) · Google",
    });

    expect(
      resolveModelMark({
        modelId: "antigravity-default",
        displayName: "Gemini Helium (High)",
      }),
    ).toEqual({
      lab: "google",
      labLabel: "Google",
      letter: "E",
      modelName: "Gemini Helium (High)",
      ariaLabel: "Gemini Helium (High) · Google",
    });
  });

  it("formats known model ids when displayName is absent", () => {
    expect(resolveModelMark({ modelId: "claude-opus-5-5" })).toEqual({
      lab: "anthropic",
      labLabel: "Anthropic",
      letter: "O",
      modelName: "Claude Opus 5.5",
      ariaLabel: "Claude Opus 5.5 · Anthropic",
    });
  });

  it("falls back to harness icon and first letter for unknown models without matching substrings", () => {
    expect(
      resolveModelMark({
        modelId: "console-model",
        displayName: "Console Model",
        providerDisplayName: "OpenCode",
      }),
    ).toEqual({
      lab: null,
      labLabel: null,
      letter: "C",
      modelName: "Console Model",
      ariaLabel: "Console Model · OpenCode",
    });

    expect(
      resolveModelMark({
        modelId: "solar-subterranean-lunar",
        displayName: "Solar Model",
      }),
    ).toMatchObject({ lab: null, letter: "S" });

    expect(
      resolveModelMark({
        modelId: "composer-2.5",
        displayName: "Composer 2.5",
        providerDisplayName: "Cursor",
      }),
    ).toEqual({
      lab: null,
      labLabel: null,
      letter: "C",
      modelName: "Composer 2.5",
      ariaLabel: "Composer 2.5 · Cursor",
    });
  });

  it("never returns an empty letter even for empty or punctuation-only inputs", () => {
    expect(resolveModelMark({ modelId: "", displayName: "..." })).toEqual({
      lab: null,
      labLabel: null,
      letter: "?",
      modelName: "...",
      ariaLabel: "...",
    });
  });
});
