import { expect, it } from "@effect/vitest";

import { injectHtmlRenderBootstrap } from "@t3tools/shared/htmlRender";

import { htmlToInlineScripts, htmlToVisibleText } from "./spokenOverviewPrompt.ts";

it("keeps a page's visible text and drops its head, scripts, styles and markup", () => {
  const html =
    "<html><head><title>Hidden</title><style>h1{color:red}</style></head><body><script>alert(1)</script>" +
    "<h1>Plan &amp; cost</h1><p>Three options</p><ul><li>A</li><li>B &#x2713;</li></ul></body></html>";
  expect(htmlToVisibleText(html, 200)).toBe("Plan & cost. Three options. A. B ✓.");
});

it("keeps the labels of a chart drawn in SVG", () => {
  const html =
    '<body><svg><path d="M0 0L9 9"/><text x="1">Enero 40%</text><text x="2">Febrero 60%</text></svg></body>';
  expect(htmlToVisibleText(html, 200)).toBe("Enero 40%. Febrero 60%.");
});

it("keeps the data a page draws from its inline scripts", () => {
  // As `html_render` stores it, with the app's own script and style in front.
  const html = injectHtmlRenderBootstrap(
    '<head><script src="chart.js"></script></head><body><canvas></canvas><script type="module">\nnew Chart({ labels: ["Enero"], data: [40] });\n</script></body>',
  );
  expect(htmlToVisibleText(html, 200)).toBe("");
  expect(htmlToInlineScripts(html, 200)).toBe('new Chart({ labels: ["Enero"], data: [40] });');
  expect(htmlToInlineScripts(html, 9)).toBe("new Chart");
});

it("cuts long text and leaves an impossible character reference as written", () => {
  expect(htmlToVisibleText(`<p>${"word ".repeat(50)}</p>`, 10)).toBe("word word …");
  expect(htmlToVisibleText("<b>&#99999999;</b>", 50)).toBe("&#99999999;");
});
