import { toHtml } from "hast-util-to-html";
import { expect, it } from "vite-plus/test";

import { agentReplyReferenceExtensions } from "../components/pullRequest/pullRequestMarkdown.logic";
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

// Agent replies once rewrote `/tmp/shot.png` to `https://github.com/tmp/shot.png`: the
// change-request extension resolves root-relative media on the repository host.
it("links an agent reply's issue references without moving its host images", () => {
  const extensions = agentReplyReferenceExtensions("https://github.com/mesura-hq/mesura-code");
  const html = toHtml(
    wordsHast("See #12.\n\n![Dark comparison](/tmp/claude-1000/session/scratchpad/shot.png)", {
      math: true,
      breaks: false,
      escapeHtml: false,
      insights: false,
      extensions,
    }),
  );
  expect(html).toContain('src="/tmp/claude-1000/session/scratchpad/shot.png"');
  expect(html).toContain(
    '<a href="https://github.com/mesura-hq/mesura-code/issues/12" data-pull-request-autolink="reference">#12</a>',
  );
});
