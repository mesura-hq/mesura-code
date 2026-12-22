/**
 * Mesura: what a board's drawing is once it leaves the editor. The server stores only what
 * `sanitizeBoardElements` rebuilds, and both sides compare and combine versions with the rest.
 */
import type { BoardElement } from "@t3tools/contracts";

const ELEMENT_TYPES = new Set([
  "rectangle",
  "diamond",
  "ellipse",
  "arrow",
  "line",
  "freedraw",
  "text",
  "frame",
]);
const REQUIRED_NUMBERS = ["x", "y", "width", "height"] as const;
const MAX_COORDINATE = 10_000_000;
const MAX_POINTS = 20_000;
const MAX_STRING = 20_000;
const MAX_DEPTH = 4;

/** Links, images, embeds and custom data are absent on purpose: a guest's drawing carries none. */
const ELEMENT_KEYS = [
  "angle",
  "strokeColor",
  "backgroundColor",
  "fillStyle",
  "strokeWidth",
  "strokeStyle",
  "roughness",
  "opacity",
  "roundness",
  "seed",
  "version",
  "versionNonce",
  "index",
  "groupIds",
  "frameId",
  "boundElements",
  "updated",
  "points",
  "pressures",
  "simulatePressure",
  "lastCommittedPoint",
  "startBinding",
  "endBinding",
  "startArrowhead",
  "endArrowhead",
  "elbowed",
  "fixedSegments",
  "startIsSpecial",
  "endIsSpecial",
  "polygon",
  "text",
  "originalText",
  "fontSize",
  "fontFamily",
  "textAlign",
  "verticalAlign",
  "containerId",
  "autoResize",
  "lineHeight",
  "name",
] as const;

type Json =
  | null
  | boolean
  | number
  | string
  | ReadonlyArray<Json>
  | { readonly [key: string]: Json };

/** A bounded copy, or undefined when the value has no place in a drawing. */
function boundedJson(value: unknown, depth = 0): Json | undefined {
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value === "string") return value.length <= MAX_STRING ? value : undefined;
  if (depth >= MAX_DEPTH) return undefined;
  if (Array.isArray(value)) {
    if (value.length > MAX_POINTS) return undefined;
    const items: Json[] = [];
    for (const item of value) {
      const copy = boundedJson(item, depth + 1);
      if (copy === undefined) return undefined;
      items.push(copy);
    }
    return items;
  }
  if (typeof value === "object") {
    const entries = Object.entries(value).slice(0, 20);
    return Object.fromEntries(
      entries.flatMap(([key, item]) => {
        const copy = boundedJson(item, depth + 1);
        return copy === undefined || key === "__proto__" ? [] : [[key, copy]];
      }),
    );
  }
  return undefined;
}

const isElementId = (id: unknown): id is string =>
  typeof id === "string" && id.length > 0 && id.length <= 128;

export const boardElementId = (element: BoardElement): string => String(element.id);

/** Rebuilds the drawing from known fields. Deleted, malformed and repeated elements drop out. */
export function sanitizeBoardElements(
  elements: ReadonlyArray<BoardElement>,
): ReadonlyArray<BoardElement> {
  const byId = new Map<string, BoardElement>();
  for (const element of elements) {
    const { id, type } = element;
    if (!isElementId(id) || byId.has(id)) continue;
    if (typeof type !== "string" || !ELEMENT_TYPES.has(type) || element.isDeleted === true)
      continue;
    const position = REQUIRED_NUMBERS.map((key) => element[key]);
    if (!position.every((value) => typeof value === "number" && Math.abs(value) <= MAX_COORDINATE))
      continue;
    const drawnByPoints = type === "arrow" || type === "line" || type === "freedraw";
    if (drawnByPoints && !Array.isArray(boundedJson(element.points))) continue;
    const copy: Record<string, unknown> = { id, type, isDeleted: false, locked: false };
    for (const key of REQUIRED_NUMBERS) copy[key] = element[key];
    for (const key of ELEMENT_KEYS) {
      const value = boundedJson(element[key]);
      if (value !== undefined) copy[key] = value;
    }
    byId.set(id, copy);
  }
  return repairBoardLinks([...byId.values()]);
}

const linkedId = (binding: unknown): string | null =>
  typeof binding === "object" && binding !== null && "elementId" in binding
    ? String(binding.elementId)
    : null;

/**
 * Elements name each other: a label its box, an arrow its two ends, and the box lists both back.
 * Dropping or adding elements breaks those pairs, and Excalidraw then moves a box without its
 * arrows, so both directions are rebuilt from the label and arrow side.
 */
export function repairBoardLinks(
  elements: ReadonlyArray<BoardElement>,
): ReadonlyArray<BoardElement> {
  const ids = new Set(elements.map(boardElementId));
  const boundTo = new Map<string, Array<{ readonly id: string; readonly type: string }>>();
  const bind = (target: string, element: BoardElement, type: string) => {
    const list = boundTo.get(target) ?? [];
    if (!list.some((bound) => bound.id === element.id))
      list.push({ id: boardElementId(element), type });
    boundTo.set(target, list);
  };
  const repaired = elements.map((element) => {
    const next: Record<string, unknown> = { ...element };
    if (next.frameId != null && !ids.has(String(next.frameId))) next.frameId = null;
    if (element.type === "text" && element.containerId != null) {
      const container = String(element.containerId);
      if (ids.has(container)) bind(container, element, "text");
      else next.containerId = null;
    }
    for (const key of ["startBinding", "endBinding"] as const) {
      const target = linkedId(element[key]);
      if (target === null) continue;
      if (ids.has(target)) bind(target, element, "arrow");
      else next[key] = null;
    }
    return next;
  });
  return repaired.map((element) => ({
    ...element,
    boundElements: boundTo.get(boardElementId(element)) ?? null,
  }));
}

/** What a reviewer drew: everything that is not part of the version underneath. */
export function reviewMarks(
  version: ReadonlyArray<BoardElement>,
  elements: ReadonlyArray<BoardElement>,
): ReadonlyArray<BoardElement> {
  const ids = new Set(version.map(boardElementId));
  return sanitizeBoardElements(elements.filter((element) => !ids.has(String(element.id))));
}

const COMPARED_KEYS = [
  "type",
  "x",
  "y",
  "width",
  "height",
  "angle",
  "strokeColor",
  "backgroundColor",
  "fillStyle",
  "strokeWidth",
  "strokeStyle",
  "roughness",
  "opacity",
  "roundness",
  "points",
  "startArrowhead",
  "endArrowhead",
  "originalText",
  "fontSize",
  "fontFamily",
  "textAlign",
  "name",
] as const;

/** Text measures differently in each browser, so a label compares by what it says and its style. */
const LABEL_KEYS = COMPARED_KEYS.filter((key) => !["x", "y", "width", "height"].includes(key));

const appearance = (element: BoardElement): string =>
  JSON.stringify(
    (element.type === "text" && element.containerId != null ? LABEL_KEYS : COMPARED_KEYS).map(
      (key) => element[key] ?? null,
    ),
    (_key, value: unknown) => (typeof value === "number" ? Math.round(value * 100) / 100 : value),
  );

export interface BoardSceneChange {
  /** The figure the change is about: a label's change belongs to its box. */
  readonly id: string;
  readonly kind: "added" | "removed" | "changed";
  readonly type: string;
  /** What the figure says, or an empty string. */
  readonly text: string;
  /** Every element to carry over, the figure and its label. */
  readonly elementIds: ReadonlyArray<string>;
}

export const boardElementText = (id: string, elements: ReadonlyArray<BoardElement>): string => {
  const label = elements.find(
    (element) => element.type === "text" && (element.id === id || element.containerId === id),
  );
  return typeof label?.text === "string" ? label.text : "";
};

/** What `to` does differently from `from`, one entry per figure, matched by element id. */
export function compareBoardScenes(
  from: ReadonlyArray<BoardElement>,
  to: ReadonlyArray<BoardElement>,
): ReadonlyArray<BoardSceneChange> {
  const before = new Map(from.map((element) => [boardElementId(element), element]));
  const after = new Map(to.map((element) => [boardElementId(element), element]));
  const touched = new Map<string, string[]>();
  for (const id of new Set([...after.keys(), ...before.keys()])) {
    const old = before.get(id);
    const current = after.get(id);
    if (old && current && appearance(old) === appearance(current)) continue;
    const element = (current ?? old)!;
    const container = element.type === "text" ? element.containerId : null;
    const root =
      typeof container === "string" && (before.has(container) || after.has(container))
        ? container
        : id;
    touched.set(root, [...(touched.get(root) ?? []), id]);
  }
  return [...touched].map(([id, elementIds]) => {
    const kind = !before.has(id) ? "added" : !after.has(id) ? "removed" : "changed";
    const scene = kind === "removed" ? from : to;
    return {
      id,
      kind,
      type: String((after.get(id) ?? before.get(id))?.type),
      text: boardElementText(id, scene),
      elementIds: elementIds.includes(id) ? elementIds : [id, ...elementIds],
    };
  });
}

/** `target` with the named changes of `source` applied; everything else in it stays. */
export function takeBoardChanges(
  target: ReadonlyArray<BoardElement>,
  source: ReadonlyArray<BoardElement>,
  changes: ReadonlyArray<BoardSceneChange>,
): ReadonlyArray<BoardElement> {
  const taken = new Set(changes.flatMap((change) => change.elementIds));
  const incoming = new Map(
    source.flatMap((element) =>
      taken.has(boardElementId(element)) ? [[boardElementId(element), element] as const] : [],
    ),
  );
  const kept = target.flatMap((element) => {
    const id = boardElementId(element);
    if (!taken.has(id)) return [element];
    const replacement = incoming.get(id);
    incoming.delete(id);
    return replacement ? [replacement] : [];
  });
  // Excalidraw orders by `index`, and two versions reuse the same ones; null makes it assign anew.
  return repairBoardLinks([...kept, ...incoming.values()]).map((element) => ({
    ...element,
    index: null,
  }));
}

/** J1, J2, A1: the author's initial, numbered across everyone who shares it. */
export function nextBoardVersionLabel(authorName: string, existing: ReadonlyArray<string>): string {
  const initial = /\p{L}|\p{N}/u.exec(authorName)?.[0].toLocaleUpperCase("en") ?? "V";
  const used = existing.flatMap((label) => {
    const number = label.startsWith(initial) ? Number(label.slice(initial.length)) : Number.NaN;
    return Number.isInteger(number) ? [number] : [];
  });
  return `${initial}${Math.max(0, ...used) + 1}`;
}
