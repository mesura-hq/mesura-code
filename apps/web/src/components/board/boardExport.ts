import "./excalidrawAssetPath";

import { exportToBlob } from "@excalidraw/excalidraw";
import type { BoardElement, BoardVersion, BoardView } from "@t3tools/contracts";

import { toSceneElements } from "./BoardCanvas";
import { annotationsOn } from "./boardScenes";

/** The version with every review drawn over it, as the picture an agent gets. */
export async function exportBoardImage(
  view: BoardView,
  version: BoardVersion,
  elements: ReadonlyArray<BoardElement>,
): Promise<File> {
  const marks = annotationsOn(view, version.id).flatMap((annotation) => annotation.marks);
  const blob = await exportToBlob({
    elements: [...toSceneElements(elements), ...toSceneElements(marks)] as never,
    appState: { exportBackground: true, viewBackgroundColor: "#ffffff", exportWithDarkMode: false },
    files: null,
    mimeType: "image/png",
    exportPadding: 24,
  });
  return new File([blob], `${fileName(view.title)}-${version.label}.png`, { type: "image/png" });
}

const fileName = (title: string) =>
  title
    .normalize("NFKD")
    .replaceAll(/[^\p{L}\p{N}]+/gu, "-")
    .replaceAll(/^-+|-+$/g, "")
    .slice(0, 60) || "board";

/** The conversation around the version, in words. English, like everything written for an agent. */
export function boardNotesFile(view: BoardView, version: BoardVersion): File {
  const nameOf = (id: string) =>
    view.participants.find((participant) => participant.id === id)?.name ?? "Someone";
  const parent = view.versions.find((candidate) => candidate.id === version.parentVersionId);
  const lines = [
    `# Board "${view.title}", version ${version.label}`,
    "",
    `Drawn by ${nameOf(version.authorId)}${parent ? `, based on ${parent.label}` : ""}.`,
  ];
  for (const candidate of view.versions) {
    const notes = annotationsOn(view, candidate.id);
    if (notes.length === 0) continue;
    lines.push("", `## Notes on ${candidate.label}`, "");
    notes.forEach((note, index) => {
      const kind = note.marks.length > 0 ? " (drawn over the version)" : "";
      const state = note.resolvedBy === null ? "open" : "resolved";
      lines.push(
        `${index + 1}. ${nameOf(note.authorId)}${kind}, ${state}: ${note.text || "no text"}`,
        ...note.replies.map((reply) => `   - ${nameOf(reply.authorId)}: ${reply.text}`),
      );
    });
  }
  return new File([`${lines.join("\n")}\n`], `${fileName(view.title)}-${version.label}.md`, {
    type: "text/markdown",
  });
}
