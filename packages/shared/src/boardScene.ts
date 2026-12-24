/**
 * Mesura: what a board's drawing is once it leaves the editor. The server stores only what
 * `sanitizeBoardElements` rebuilds, and both sides compare and combine versions with the rest.
 */
import { BOARD_SCENE_MAX_CHARS, type BoardElement } from "@t3tools/contracts/board";

type Rule = (value: unknown) => unknown;

/** Each rule answers the value, or undefined to leave the field out for the editor to default. */
const number =
  (min: number, max: number): Rule =>
  (value) =>
    typeof value === "number" && value >= min && value <= max ? value : undefined;
const boolean: Rule = (value) => (typeof value === "boolean" ? value : undefined);
const string =
  (maxLength: number): Rule =>
  (value) =>
    typeof value === "string" && value.length <= maxLength ? value : undefined;
const oneOf =
  (...allowed: ReadonlyArray<string | null>): Rule =>
  (value) =>
    allowed.includes(value as string | null) ? value : undefined;
const orNull =
  (rule: Rule): Rule =>
  (value) =>
    value === null ? null : rule(value);
const list =
  (rule: Rule, maxLength: number): Rule =>
  (value) => {
    if (!Array.isArray(value) || value.length > maxLength) return undefined;
    const items = value.map(rule);
    return items.includes(undefined) ? undefined : items;
  };
/** An object with exactly these fields, or nothing. `optional` ones may be missing. */
const record =
  (fields: Readonly<Record<string, Rule>>, optional: ReadonlyArray<string> = []): Rule =>
  (value) => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
    const copy: Record<string, unknown> = {};
    for (const [key, rule] of Object.entries(fields)) {
      const field = rule((value as Record<string, unknown>)[key]);
      if (field !== undefined) copy[key] = field;
      else if (!optional.includes(key)) return undefined;
    }
    return copy;
  };

const MAX_COORDINATE = 1_000_000;
/** What a scene of the largest allowed size can hold, so no real stroke is ever dropped for it. */
const MAX_POINTS = BOARD_SCENE_MAX_CHARS / 5;
const coordinate = number(-MAX_COORDINATE, MAX_COORDINATE);
const integer: Rule = (value) => (Number.isSafeInteger(value) ? value : undefined);
const elementId: Rule = (value) => (isElementId(value) ? value : undefined);
const point: Rule = (value) =>
  Array.isArray(value) && value.length === 2 && value.every((item) => coordinate(item) === item)
    ? [value[0], value[1]]
    : undefined;
const ratio: Rule = (value) =>
  Array.isArray(value) &&
  value.length === 2 &&
  value.every((item) => number(-10, 10)(item) === item)
    ? [value[0], value[1]]
    : undefined;
const binding = orNull(
  record({ elementId, focus: number(-1_000, 1_000), gap: coordinate, fixedPoint: orNull(ratio) }, [
    "fixedPoint",
  ]),
);
const arrowhead = oneOf(
  null,
  "arrow",
  "bar",
  "dot",
  "circle",
  "circle_outline",
  "triangle",
  "triangle_outline",
  "diamond",
  "diamond_outline",
  "crowfoot_one",
  "crowfoot_many",
  "crowfoot_one_or_many",
);

/**
 * Links, images, embeds and custom data are absent on purpose: a guest's drawing carries none.
 * `index` is absent because the array's own order is the stacking order, and `boundElements`
 * because `repairBoardLinks` rebuilds it.
 */
const SHARED_FIELDS: Readonly<Record<string, Rule>> = {
  angle: number(-100, 100),
  strokeColor: string(64),
  backgroundColor: string(64),
  fillStyle: oneOf("hachure", "cross-hatch", "solid", "zigzag"),
  strokeWidth: number(0, 100),
  strokeStyle: oneOf("solid", "dashed", "dotted"),
  roughness: number(0, 10),
  opacity: number(0, 100),
  roundness: orNull(record({ type: number(1, 3), value: number(0, MAX_COORDINATE) }, ["value"])),
  seed: integer,
  version: integer,
  versionNonce: integer,
  updated: integer,
  groupIds: list(elementId, 100),
  frameId: orNull(elementId),
};
const LINEAR_FIELDS: Readonly<Record<string, Rule>> = {
  points: (value) => {
    const points = list(point, MAX_POINTS)(value);
    return Array.isArray(points) && points.length >= 2 ? points : undefined;
  },
  lastCommittedPoint: orNull(point),
  startBinding: binding,
  endBinding: binding,
  startArrowhead: arrowhead,
  endArrowhead: arrowhead,
};
const TYPE_FIELDS: Readonly<Record<string, Readonly<Record<string, Rule>>>> = {
  rectangle: {},
  diamond: {},
  ellipse: {},
  frame: { name: orNull(string(200)) },
  line: { ...LINEAR_FIELDS, polygon: boolean },
  arrow: {
    ...LINEAR_FIELDS,
    elbowed: boolean,
    fixedSegments: orNull(
      list(record({ start: point, end: point, index: number(0, MAX_POINTS) }), 1_000),
    ),
    startIsSpecial: orNull(boolean),
    endIsSpecial: orNull(boolean),
  },
  freedraw: {
    points: (value) => {
      const points = list(point, MAX_POINTS)(value);
      return Array.isArray(points) && points.length >= 1 ? points : undefined;
    },
    pressures: list(number(0, 1), MAX_POINTS),
    simulatePressure: boolean,
    lastCommittedPoint: orNull(point),
  },
  text: {
    // The size of the whole drawing is the limit here: a figure dropped alone would go unnoticed.
    text: string(BOARD_SCENE_MAX_CHARS),
    originalText: string(BOARD_SCENE_MAX_CHARS),
    fontSize: number(0.1, MAX_COORDINATE),
    fontFamily: number(1, 100),
    textAlign: oneOf("left", "center", "right"),
    verticalAlign: oneOf("top", "middle", "bottom"),
    containerId: orNull(elementId),
    autoResize: boolean,
    lineHeight: number(0.1, 10),
  },
};
/** Without these the editor has nothing to draw. */
const REQUIRED_FIELDS: Readonly<Record<string, ReadonlyArray<string>>> = {
  line: ["points"],
  arrow: ["points"],
  freedraw: ["points"],
  text: ["text", "fontSize"],
};

function isElementId(id: unknown): id is string {
  return typeof id === "string" && id.length > 0 && id.length <= 128;
}

export const boardElementId = (element: BoardElement): string => String(element.id);

/**
 * Rebuilds the drawing field by field, each checked for what Excalidraw expects there: the editor
 * trusts a stored scene, so one wrong type would break the screen of whoever opens it. Deleted,
 * malformed and repeated elements drop out.
 */
export function sanitizeBoardElements(
  elements: ReadonlyArray<BoardElement>,
): ReadonlyArray<BoardElement> {
  const byId = new Map<string, BoardElement>();
  for (const element of elements) {
    const { id, type } = element;
    if (!isElementId(id) || byId.has(id) || element.isDeleted === true) continue;
    if (typeof type !== "string" || !Object.hasOwn(TYPE_FIELDS, type)) continue;
    const copy: Record<string, unknown> = { id, type, isDeleted: false, locked: false };
    for (const key of ["x", "y", "width", "height"]) copy[key] = coordinate(element[key]);
    for (const [key, rule] of [
      ...Object.entries(SHARED_FIELDS),
      ...Object.entries(TYPE_FIELDS[type]!),
    ]) {
      const value = rule(element[key]);
      if (value !== undefined) copy[key] = value;
    }
    const required = ["x", "y", "width", "height", ...(REQUIRED_FIELDS[type] ?? [])];
    if (required.some((key) => copy[key] === undefined)) continue;
    // The editor reads one pressure per point unless it simulates them.
    if (
      type === "freedraw" &&
      copy.simulatePressure !== true &&
      (copy.pressures as ReadonlyArray<number> | undefined)?.length !==
        (copy.points as ReadonlyArray<unknown>).length
    ) {
      copy.pressures = [];
      copy.simulatePressure = true;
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
  const typeOf = new Map(elements.map((element) => [boardElementId(element), element.type]));
  /** Only a shape or an arrow holds a label, and an arrow never ends on another line. */
  const holds = (target: string, bound: "text" | "arrow") => {
    const type = typeOf.get(target);
    if (type === undefined || type === "freedraw" || type === "line") return false;
    return bound === "text" ? type !== "text" && type !== "frame" : type !== "arrow";
  };
  const boundTo = new Map<string, Array<{ readonly id: string; readonly type: string }>>();
  const bind = (target: string, element: BoardElement, type: string) => {
    const list = boundTo.get(target) ?? [];
    if (!list.some((bound) => bound.id === element.id))
      list.push({ id: boardElementId(element), type });
    boundTo.set(target, list);
  };
  const repaired = elements.map((element) => {
    const next: Record<string, unknown> = { ...element };
    if (next.frameId != null && typeOf.get(String(next.frameId)) !== "frame") next.frameId = null;
    if (element.type === "text" && element.containerId != null) {
      const container = String(element.containerId);
      if (holds(container, "text")) bind(container, element, "text");
      else next.containerId = null;
    }
    for (const key of ["startBinding", "endBinding"] as const) {
      const target = linkedId(element[key]);
      if (target === null) continue;
      if (holds(target, "arrow")) bind(target, element, "arrow");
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
  /** Whether it moved in front of or behind something, beyond how it looks. */
  readonly restacked: boolean;
}

export const boardElementText = (id: string, elements: ReadonlyArray<BoardElement>): string => {
  const label = elements.find(
    (element) => element.type === "text" && (element.id === id || element.containerId === id),
  );
  return typeof label?.text === "string" ? label.text : "";
};

/** How far from its path a freehand stroke reaches at full pressure, per unit of stroke width. */
const FREEHAND_REACH = 3.4;

/** The upright box around a figure as drawn: turned about its middle, with its stroke. */
function drawnBounds(element: BoardElement) {
  const [width, height] = [Number(element.width), Number(element.height)];
  const path = Array.isArray(element.points)
    ? (element.points as ReadonlyArray<readonly [number, number]>)
    : ([
        [0, 0],
        [width, 0],
        [width, height],
        [0, height],
      ] as const);
  const middle = middleOf(path);
  const angle = Number(element.angle ?? 0);
  const [cos, sin] = [Math.cos(angle), Math.sin(angle)];
  const turned = middleOf(
    path.map(([x, y]) => {
      const [right, down] = [x - middle.x, y - middle.y];
      return [middle.x + right * cos - down * sin, middle.y + right * sin + down * cos] as const;
    }),
  );
  const reach =
    Number(element.strokeWidth ?? 0) * (element.type === "freedraw" ? FREEHAND_REACH : 0.5);
  return {
    x: Number(element.x) + turned.x,
    y: Number(element.y) + turned.y,
    halfWidth: turned.halfWidth + reach,
    halfHeight: turned.halfHeight + reach,
  };
}

function middleOf(path: ReadonlyArray<readonly [number, number]>) {
  let [left, top, right, bottom] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const [x, y] of path) {
    left = Math.min(left, x);
    top = Math.min(top, y);
    right = Math.max(right, x);
    bottom = Math.max(bottom, y);
  }
  return {
    x: (left + right) / 2,
    y: (top + bottom) / 2,
    halfWidth: (right - left) / 2,
    halfHeight: (bottom - top) / 2,
  };
}

const overlap = (
  one: ReturnType<typeof drawnBounds>,
  other: ReturnType<typeof drawnBounds>,
): boolean =>
  Math.abs(one.x - other.x) < one.halfWidth + other.halfWidth &&
  Math.abs(one.y - other.y) < one.halfHeight + other.halfHeight;

/**
 * Figures that moved in front of or behind one they touch. The longest run that kept its order is
 * what stayed; only the figures outside it moved, so sending one back does not mark them all.
 */
function restackedFigures(
  from: ReadonlyArray<BoardElement>,
  to: ReadonlyArray<BoardElement>,
): ReadonlyArray<string> {
  const isFigure = (element: BoardElement) => element.containerId == null;
  const oldPlace = new Map(from.filter(isFigure).map((element, place) => [element.id, place]));
  const common = to.filter((element) => isFigure(element) && oldPlace.has(element.id));
  const places = common.map((element) => oldPlace.get(element.id)!);
  if (places.every((place, index) => index === 0 || place > places[index - 1]!)) return [];
  // Longest increasing run: `tails[n]` ends the best run of length n + 1.
  const tails: number[] = [];
  const previous: number[] = [];
  places.forEach((place, index) => {
    let low = 0;
    let high = tails.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (places[tails[middle]!]! < place) low = middle + 1;
      else high = middle;
    }
    previous[index] = low > 0 ? tails[low - 1]! : -1;
    tails[low] = index;
  });
  const stayed = new Set<number>();
  for (let index = tails.at(-1) ?? -1; index >= 0; index = previous[index]!) stayed.add(index);
  const bounds = common.map(drawnBounds);
  return common.flatMap((element, index) => {
    if (stayed.has(index)) return [];
    const crossed = common.some(
      (_other, otherIndex) =>
        otherIndex !== index &&
        otherIndex < index !== places[otherIndex]! < places[index]! &&
        overlap(bounds[index]!, bounds[otherIndex]!),
    );
    return crossed ? [boardElementId(element)] : [];
  });
}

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
  const restacked = new Set(restackedFigures(from, to));
  for (const id of restacked) {
    const label = to.find((element) => element.type === "text" && element.containerId === id);
    const known = touched.get(id) ?? [];
    touched.set(id, [...new Set([...known, id, ...(label ? [boardElementId(label)] : [])])]);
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
      restacked: restacked.has(id),
    };
  });
}

/**
 * `target` with the named changes of `source` applied; everything else in it stays. A figure that
 * only looks different keeps its place in the stack. One that is new or was restacked goes in front
 * of whatever it follows in `source`.
 */
export function takeBoardChanges(
  target: ReadonlyArray<BoardElement>,
  source: ReadonlyArray<BoardElement>,
  changes: ReadonlyArray<BoardSceneChange>,
): ReadonlyArray<BoardElement> {
  const taken = new Set(changes.flatMap((change) => change.elementIds));
  const restacked = new Set(
    changes.flatMap((change) => (change.restacked ? change.elementIds : [])),
  );
  const sourceById = new Map(source.map((element) => [boardElementId(element), element]));
  const result = target.flatMap((element) => {
    const id = boardElementId(element);
    if (!taken.has(id)) return [element];
    const current = sourceById.get(id);
    return current && !restacked.has(id) ? [current] : [];
  });
  const present = new Set(result.map(boardElementId));
  source.forEach((element, index) => {
    const id = boardElementId(element);
    if (!taken.has(id) || present.has(id)) return;
    const below = source.slice(0, index).findLast((other) => present.has(boardElementId(other)));
    const place = below ? result.findIndex((other) => other.id === below.id) + 1 : 0;
    result.splice(place, 0, element);
    present.add(id);
  });
  return repairBoardLinks(result);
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
