import { describe, expect, it } from "vite-plus/test";

import {
  addDictationWord,
  findDictationWord,
  isHeardAlike,
  formatDictationWord,
  parseDictationWord,
  parseDictationWords,
  spellDictationWords,
} from "./dictationVocabulary.ts";

describe("dictation words", () => {
  it("read a line with or without a meaning", () => {
    expect(parseDictationWord("Hyprland")).toEqual({ term: "Hyprland", meaning: "" });
    expect(parseDictationWord("Kosmos: agente central: corre en vigilia")).toEqual({
      term: "Kosmos",
      meaning: "agente central: corre en vigilia",
    });
    expect(parseDictationWord("localhost:3000").term).toBe("localhost:3000");
  });

  it("write one line whatever was typed", () => {
    expect(formatDictationWord({ term: " Juan  Cruz ", meaning: "socio\nde Mesura" })).toBe(
      "Juan Cruz: socio de Mesura",
    );
  });

  it("tell a misheard word from one that only means something close", () => {
    expect(isHeardAlike("Cosmos", "Kosmos")).toBe(true);
    expect(isHeardAlike("simetría", "Symmetria")).toBe(true);
    expect(isHeardAlike("Cosmos", "Vigilia")).toBe(false);
    expect(findDictationWord([{ term: "Garzón", meaning: "" }], "garzon")?.term).toBe("Garzón");
  });

  it("are written the user's way wherever they were heard right", () => {
    const words = parseDictationWords([
      "Vigilia: una empresa",
      "Juan Cruz",
      "ArchLinux",
      "kubectl",
    ]);
    expect(
      spellDictationWords("Pasale a juan  cruz lo de vigilia, y Arch Linux. Kubectl no.", words),
    ).toBe("Pasale a Juan Cruz lo de Vigilia, y ArchLinux. kubectl no.");
    const other = "Las vigilias de Juan. Cruz el río: vi, gilia.";
    expect(spellDictationWords(other, words)).toBe(other);
    expect(
      spellDictationWords("el net, c y sf team", parseDictationWords([".NET", "C++", "sf-team"])),
    ).toBe("el net, c y sf-team");
  });

  it("add a word once, and keep its meaning when only the spelling changes", () => {
    const words = addDictationWord(["Vigilia"], { term: "kosmos", meaning: "agente central" });
    expect(addDictationWord(words, { term: "Kosmos", meaning: "" })).toEqual([
      "Vigilia",
      "Kosmos: agente central",
    ]);
  });
});
