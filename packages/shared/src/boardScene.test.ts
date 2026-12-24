import type { BoardElement } from "@t3tools/contracts/board";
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
  element(id, { type: "text", containerId, text, originalText: text, fontSize: 20 });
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

  it("keeps no field Excalidraw could not work with", () => {
    const [box, text, stroke, ...rest] = sanitizeBoardElements([
      element("box", {
        groupIds: "not-a-list",
        roundness: { type: "x" },
        opacity: 9_000,
        strokeWidth: "2",
        boundElements: 7,
        index: {},
      }),
      element("text", { type: "text", text: "Hi", fontSize: 20, lineHeight: -1, containerId: 3 }),
      element("stroke", { type: "freedraw", points: [[0, 0]], pressures: ["a"] }),
      element("bad-points", { type: "line", points: [[0, 0], [1]] }),
      element("one-point", { type: "arrow", points: [[0, 0]] }),
      element("no-size", { type: "text", text: "Hi" }),
    ]);
    expect(rest).toEqual([]);
    expect(Object.keys(box!).toSorted()).toEqual(
      [
        "boundElements",
        "height",
        "id",
        "isDeleted",
        "locked",
        "type",
        "width",
        "x",
        "y",
      ].toSorted(),
    );
    expect(text).not.toHaveProperty("lineHeight");
    expect(text).not.toHaveProperty("containerId");
    expect(stroke).toMatchObject({ pressures: [], simulatePressure: true });
  });

  it("does not let a label or an arrow end on something that cannot hold it", () => {
    const kept = sanitizeBoardElements([
      element("a", { type: "text", text: "a", fontSize: 20, containerId: "b" }),
      element("b", { type: "text", text: "b", fontSize: 20, containerId: "a" }),
      arrow("one", "two", "one"),
      arrow("two", "one", "two"),
    ]);
    expect(kept.every((item) => item.boundElements === null)).toBe(true);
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

describe("stacking", () => {
  const front = [element("back"), element("middle"), element("front")];

  it("reports the one figure that moved, and only when it touches what it passed", () => {
    const sentBack = [element("front"), element("back"), element("middle")];
    expect(compareBoardScenes(front, sentBack).map((change) => change.id)).toEqual(["front"]);
    const apart = [element("back"), element("far", { x: 900 })];
    expect(compareBoardScenes(apart, apart.toReversed())).toEqual([]);
  });

  it("takes the new order into a draft with figures of its own", () => {
    const sentBack = [element("front"), element("back"), element("middle")];
    const draft = [...front, element("mine")];
    expect(
      takeBoardChanges(draft, sentBack, compareBoardScenes(front, sentBack)).map((item) => item.id),
    ).toEqual(["front", "back", "middle", "mine"]);
  });
});

describe("what the editor itself can produce", () => {
  it("keeps a very large heading and a long text", () => {
    const drawn = [
      element("heading", { type: "text", text: "Big", fontSize: 2_100 }),
      element("notes", { type: "text", text: "x".repeat(50_000), fontSize: 20 }),
    ];
    expect(sanitizeBoardElements(drawn)).toHaveLength(2);
  });

  it("simulates the pressure of a stroke that does not bring one per point", () => {
    const stroke = (id: string, extra: Record<string, unknown>) =>
      element(id, {
        type: "freedraw",
        points: [
          [0, 0],
          [5, 5],
        ],
        ...extra,
      });
    const [full, short, none] = sanitizeBoardElements([
      stroke("full", { pressures: [0.2, 0.4], simulatePressure: false }),
      stroke("short", { pressures: [0.2], simulatePressure: false }),
      stroke("none", {}),
    ]);
    expect(full).toMatchObject({ pressures: [0.2, 0.4], simulatePressure: false });
    expect(short).toMatchObject({ pressures: [], simulatePressure: true });
    expect(none).toMatchObject({ pressures: [], simulatePressure: true });
  });
});

describe("stacking of turned and restyled figures", () => {
  it("counts a figure that only touches another once it is turned", () => {
    const bar = (angle: number) => element("bar", { width: 200, height: 10, angle });
    const below = element("below", { x: 80, y: 60, width: 40, height: 20 });
    const reversed = (angle: number) =>
      compareBoardScenes([bar(angle), below], [below, bar(angle)]).map((change) => change.id);
    expect(reversed(0)).toEqual([]);
    expect(reversed(Math.PI / 2)).toHaveLength(1);
  });

  it("follows a turned line and the width of a freehand stroke", () => {
    const crosses = (one: BoardElement, other: BoardElement) =>
      compareBoardScenes([one, other], [other, one]).length > 0;
    const diagonal = {
      type: "line",
      points: [
        [0, 0],
        [100, 100],
      ],
      height: 100,
      angle: -Math.PI / 4,
      strokeWidth: 2,
    };
    // Turned flat, it runs along y = 50 and never comes near the lower corner it had before.
    expect(crosses(element("line", diagonal), element("low", { x: 110, y: 90 }))).toBe(false);
    expect(crosses(element("line", diagonal), element("on", { x: 40, y: 45 }))).toBe(true);
    const stroke = {
      points: [
        [0, 0],
        [100, 0],
      ],
      height: 0,
      strokeWidth: 4,
    };
    const near = element("near", { y: 5 });
    expect(crosses(element("pen", { ...stroke, type: "freedraw" }), near)).toBe(true);
    expect(crosses(element("thin", { ...stroke, type: "line" }), near)).toBe(false);
  });

  it("takes a new colour without moving the figure in the draft's own stack", () => {
    const from = [element("a"), element("b")];
    const to = [element("a"), element("b", { backgroundColor: "#ff0000" })];
    const draft = [element("a"), element("b"), element("mine")];
    const merged = takeBoardChanges(draft, to, compareBoardScenes(from, to));
    expect(merged.map((item) => item.id)).toEqual(["a", "b", "mine"]);
    expect(byId(merged, "b")?.backgroundColor).toBe("#ff0000");
  });
});

it("labels versions by initial, numbered across people who share it", () => {
  expect(nextBoardVersionLabel("Juan", [])).toBe("J1");
  expect(nextBoardVersionLabel("josé", ["J1", "A7", "J3"])).toBe("J4");
  expect(nextBoardVersionLabel("✨", ["V1"])).toBe("V2");
});
