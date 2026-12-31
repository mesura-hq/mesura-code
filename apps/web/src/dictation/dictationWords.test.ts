import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { expect, it, vi } from "vite-plus/test";

import { saveDictationWord } from "./dictationWords";

const HOME = EnvironmentId.make("home");
const word = (term: string) => ({ term, meaning: "" });

it("keeps every word when the server's settings arrive late, or not in time for all of them", () => {
  using _timers = { [Symbol.dispose]: () => void vi.useRealTimers() };
  vi.useFakeTimers();

  const first = saveDictationWord(HOME, [], word("Nimbus"));
  const second = saveDictationWord(HOME, [], word("Vigilia"));
  const third = saveDictationWord(HOME, ["Nimbus"], word("Symmetria"));
  expect(third.lines).toEqual(["Nimbus", "Vigilia", "Symmetria"]);

  for (const save of [first, second, third]) save.onSaved();
  vi.runAllTimers();
  // "Vigilia" was removed in Settings since: a later word does not bring it back.
  const later = saveDictationWord(HOME, ["Nimbus", "Symmetria"], word("Luna"));
  expect(later.lines).toEqual(["Nimbus", "Symmetria", "Luna"]);
  later.onFailed();
  expect(saveDictationWord(HOME, ["Nimbus"], word("Terra")).lines).toEqual(["Nimbus", "Terra"]);
});
