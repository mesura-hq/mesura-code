import { expect, it } from "@effect/vitest";

import { htmlToVisibleText } from "./spokenOverviewPrompt.ts";

it("keeps a page's visible text and drops its head, scripts, styles and markup", () => {
  const html =
    "<html><head><title>Hidden</title><style>h1{color:red}</style></head><body><script>alert(1)</script>" +
    "<h1>Plan &amp; cost</h1><p>Three options</p><ul><li>A</li><li>B &#x2713;</li></ul></body></html>";
  expect(htmlToVisibleText(html, 200)).toBe("Plan & cost. Three options. A. B ✓.");
});

it("cuts long text and leaves an impossible character reference as written", () => {
  expect(htmlToVisibleText(`<p>${"word ".repeat(50)}</p>`, 10)).toBe("word word …");
  expect(htmlToVisibleText("<b>&#99999999;</b>", 50)).toBe("&#99999999;");
});
