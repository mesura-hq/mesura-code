import type {
  BoardAnchor,
  BoardAnnotation,
  BoardElement,
  BoardParticipantId,
  BoardVersion,
  BoardVersionId,
  BoardView,
} from "@t3tools/contracts/board";
import { type BoardSceneChange, boardElementId } from "@t3tools/shared/boardScene";

/** Marks are drawn on a light or dark canvas, so these are Excalidraw's own mid tones. */
const PARTICIPANT_COLORS = ["#1971c2", "#c2255c", "#2f9e44", "#e8590c", "#6741d9", "#0c8599"];

export function participantColor(view: BoardView, id: BoardParticipantId): string {
  const index = view.participants.findIndex((participant) => participant.id === id);
  return PARTICIPANT_COLORS[Math.max(0, index) % PARTICIPANT_COLORS.length]!;
}

export const annotationsOn = (
  view: BoardView,
  versionId: BoardVersionId,
): ReadonlyArray<BoardAnnotation> =>
  view.annotations.filter((annotation) => annotation.versionId === versionId);

export const markCountOn = (view: BoardView, versionId: BoardVersionId): number =>
  annotationsOn(view, versionId).reduce((total, annotation) => total + annotation.markCount, 0);

/** The version a person most likely came to see: the newest by someone else, or the newest. */
export const startingVersion = (view: BoardView): BoardVersion | null =>
  view.versions.findLast((version) => version.authorId !== view.me.id) ??
  view.versions.at(-1) ??
  null;

const CHANGE_COLORS = { added: "#2f9e44", removed: "#e03131", changed: "#e8590c" } as const;
const UNCHANGED_OPACITY = 35;

/** Both versions in one drawing: what changed in colour, everything else faded behind it. */
export function comparisonScene(
  from: ReadonlyArray<BoardElement>,
  to: ReadonlyArray<BoardElement>,
  changes: ReadonlyArray<BoardSceneChange>,
): ReadonlyArray<BoardElement> {
  const colors = new Map(
    changes.flatMap((change) =>
      change.elementIds.map((id) => [id, CHANGE_COLORS[change.kind]] as const),
    ),
  );
  const present = new Set(to.map(boardElementId));
  const removed = from.filter((element) => !present.has(boardElementId(element)));
  return [...removed, ...to].map((element) => {
    const color = colors.get(boardElementId(element));
    return color
      ? { ...element, strokeColor: color, opacity: 100 }
      : { ...element, opacity: UNCHANGED_OPACITY };
  });
}

/** The figure drawn last at a point, or the bare point. A frame only counts when nothing else is. */
export function anchorAt(elements: ReadonlyArray<BoardElement>, x: number, y: number): BoardAnchor {
  const under = elements.filter((element) => {
    const [left, top, width, height] = [element.x, element.y, element.width, element.height].map(
      Number,
    ) as [number, number, number, number];
    return (
      element.containerId == null && x >= left && x <= left + width && y >= top && y <= top + height
    );
  });
  const figure = under.findLast((element) => element.type !== "frame") ?? under.at(-1);
  return figure
    ? {
        elementId: boardElementId(figure),
        x: Number(figure.x) + Number(figure.width),
        y: Number(figure.y),
      }
    : { elementId: null, x, y };
}
