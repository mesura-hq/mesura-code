import { toHtml } from "hast-util-to-html";
import { expect, it } from "vite-plus/test";

import { wordsHast } from "./wordsHast";

const html = (markdown: string) =>
  toHtml(
    wordsHast(markdown, {
      math: true,
      breaks: false,
      escapeHtml: false,
      insights: false,
      extensions: {},
    }),
  );

// Vim chat-object navigation (keys/chat/chatBuffer.ts) stops on formulas through this attribute.
it.each([
  ["inline", "Energy is $E = mc^2$ here."],
  ["display", "$$\nE = mc^2\n$$"],
])("marks %s math as a chat object", (kind, markdown) => {
  expect(html(markdown)).toMatch(
    new RegExp(`<span[^>]* data-mesura-chat-object="math"[^>]* data-markdown-math="${kind}"`),
  );
});
