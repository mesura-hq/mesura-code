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
    expect(parseDictationWord("Nimbus: agente central: corre en vigilia")).toEqual({
      term: "Nimbus",
      meaning: "agente central: corre en vigilia",
    });
    expect(parseDictationWord("localhost:3000").term).toBe("localhost:3000");
  });

  it("write one line whatever was typed", () => {
    expect(formatDictationWord({ term: " Ana  Paz ", meaning: "clienta\nde siempre" })).toBe(
      "Ana Paz: clienta de siempre",
    );
  });

  it("tell a misheard word from one that only means something close", () => {
    expect(isHeardAlike("Nimbos", "Nimbus")).toBe(true);
    expect(isHeardAlike("simetría", "Symmetria")).toBe(true);
    expect(isHeardAlike("Nimbos", "Vigilia")).toBe(false);
    expect(findDictationWord([{ term: "Martínez", meaning: "" }], "martinez")?.term).toBe(
      "Martínez",
    );
  });

  it("are written the user's way wherever they were heard right", () => {
    const words = parseDictationWords(["Vigilia: una empresa", "Ana Paz", "ArchLinux", "kubectl"]);
    expect(
      spellDictationWords("Pasale a ana  paz lo de vigilia, y Arch Linux. Kubectl no.", words),
    ).toBe("Pasale a Ana Paz lo de Vigilia, y ArchLinux. kubectl no.");
    const other = "Las vigilias de Ana. Paz el río: vi, gilia.";
    expect(spellDictationWords(other, words)).toBe(other);
    expect(
      spellDictationWords("el net, c y sf team", parseDictationWords([".NET", "C++", "sf-team"])),
    ).toBe("el net, c y sf-team");
  });

  it("never join words that only sound like one together, or change part of another name", () => {
    const words = parseDictationWords(["Ana Paz", "Vigilia", "Nimbus", "ArchLinux", "Peña"]);
    const text =
      "Vi a Na Paz. No vi gilia en nimbus-api, @nimbus, .nimbus, ./nimbus ni src/nimbus.ts, ar chlinux. Qué pena.";
    expect(spellDictationWords(text, words)).toBe(text);
    expect(spellDictationWords("Es de anapaz, y de nimbus.", words)).toBe(
      "Es de Ana Paz, y de Nimbus.",
    );
  });

  it("add a word once, and keep its meaning when only the spelling changes", () => {
    const words = addDictationWord(["Vigilia"], { term: "nimbus", meaning: "agente central" });
    expect(addDictationWord(words, { term: "Nimbus", meaning: "" })).toEqual([
      "Vigilia",
      "Nimbus: agente central",
    ]);
  });
});
