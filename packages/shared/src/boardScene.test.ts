import type { BoardElement } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  compareBoardScenes,
  nextBoardVersionLabel,
  reviewMarks,
  sanitizeBoardElements,
  takeBoardChanges,
} from "./boardScene.ts";

const element = (id: string, extra: Record<string, unknown> = {}): BoardElement => ({
  id,
  type: "rectangle",
  x: 0,
  y: 0,
  width: 100,
  height: 50,
  ...extra,
});
const label = (id: string, containerId: string, text: string) =>
  element(id, { type: "text", containerId, text, originalText: text });
const arrow = (id: string, from: string, to: string) =>
  element(id, {
    type: "arrow",
    points: [
      [0, 0],
      [10, 0],
    ],
    startBinding: { elementId: from, focus: 0, gap: 1 },
    endBinding: { elementId: to, focus: 0, gap: 1 },
  });
const byId = (elements: ReadonlyArray<BoardElement>, id: string) =>
  elements.find((candidate) => candidate.id === id);

describe("sanitizeBoardElements", () => {
  it("keeps drawings and drops embeds, images, links, custom data and malformed figures", () => {
    const kept = sanitizeBoardElements([
      element("ok", { link: "javascript:alert(1)", customData: { a: 1 }, strokeColor: "#000" }),
      element("embed", { type: "embeddable", link: "https://example.com" }),
      element("image", { type: "image", fileId: "f" }),
      element("gone", { isDeleted: true }),
      element("nan", { x: Number.NaN }),
      element("far", { x: 1e12 }),
      element("ok", { x: 5 }),
      element("line", { type: "freedraw" }),
    ]);
    expect(kept.map((item) => item.id)).toEqual(["ok"]);
    expect(kept[0]).toMatchObject({ x: 0, strokeColor: "#000" });
    expect(kept[0]).not.toHaveProperty("link");
    expect(kept[0]).not.toHaveProperty("customData");
  });

  it("unties an arrow from a figure that is not there and ties the rest both ways", () => {
    const kept = sanitizeBoardElements([element("web"), arrow("a", "web", "missing")]);
    expect(byId(kept, "a")).toMatchObject({ endBinding: null });
    expect(byId(kept, "web")?.boundElements).toEqual([{ id: "a", type: "arrow" }]);
  });
});

it("a review keeps only what is not part of the version", () => {
  const version = [element("web")];
  expect(
    reviewMarks(version, [element("web", { x: 40 }), element("mark")]).map((mark) => mark.id),
  ).toEqual(["mark"]);
});

describe("comparing and taking changes", () => {
  const from = [element("web"), label("web-text", "web", "Web"), element("db"), element("old")];
  const to = [
    element("web", { version: 9, versionNonce: 4, boundElements: [] }),
    label("web-text", "web", "Site"),
    element("db", { x: 300 }),
    element("cache"),
    label("cache-text", "cache", "Cache"),
    arrow("link", "web", "cache"),
  ];

  it("reports one entry per figure and ignores editor bookkeeping", () => {
    expect(
      compareBoardScenes(from, to)
        .map(({ id, kind, text }) => [id, kind, text])
        .toSorted(),
    ).toEqual([
      ["cache", "added", "Cache"],
      ["db", "changed", ""],
      ["link", "added", ""],
      ["old", "removed", ""],
      ["web", "changed", "Site"],
    ]);
    expect(compareBoardScenes(from, from)).toEqual([]);
  });

  it("takes only the chosen figures and leaves the rest of the draft alone", () => {
    const draft = [...from, element("mine")];
    const changes = compareBoardScenes(from, to).filter(
      (change) => change.id === "cache" || change.id === "old",
    );
    const merged = takeBoardChanges(draft, to, changes);
    expect(merged.map((item) => item.id).toSorted()).toEqual(
      ["cache", "cache-text", "db", "mine", "web", "web-text"].toSorted(),
    );
    expect(byId(merged, "db")?.x).toBe(0);
    expect(byId(merged, "web-text")?.text).toBe("Web");
  });

  it("ties a taken arrow to the draft's own figures", () => {
    const changes = compareBoardScenes(from, to).filter((change) => change.id === "link");
    const merged = takeBoardChanges(from, to, changes);
    expect(byId(merged, "link")).toMatchObject({
      startBinding: { elementId: "web" },
      endBinding: null,
    });
    expect(byId(merged, "web")?.boundElements).toContainEqual({ id: "link", type: "arrow" });
  });
});

it("labels versions by initial, numbered across people who share it", () => {
  expect(nextBoardVersionLabel("Juan", [])).toBe("J1");
  expect(nextBoardVersionLabel("josé", ["J1", "A7", "J3"])).toBe("J4");
  expect(nextBoardVersionLabel("✨", ["V1"])).toBe("V2");
});
