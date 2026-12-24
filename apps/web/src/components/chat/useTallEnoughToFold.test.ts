import { expect, it } from "vite-plus/test";

import { isLikelyTallText } from "./useTallEnoughToFold";

it.each([
  ["many lines", "line\n".repeat(30), true],
  ["one long paragraph", "word ".repeat(1_500), true],
  ["blank lines inside a code block", `\`\`\`\na${"\n".repeat(400)}b\n\`\`\``, true],
  ["a few short lines", "one\n\ntwo\n\nthree", false],
  ["one ordinary paragraph", "word ".repeat(100), false],
])("guesses whether %s folds before the first layout", (_shape, text, tall) => {
  expect(isLikelyTallText(text)).toBe(tall);
});
