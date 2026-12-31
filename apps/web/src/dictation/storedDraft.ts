import { parseScopedThreadKey } from "@t3tools/client-runtime/environment";
import { findDictationSlots } from "@t3tools/shared/dictationSlots";
import { type Node as ProseMirrorNode, Schema } from "@tiptap/pm/model";

import { type ComposerThreadTarget, DraftId } from "~/composerDraftStore";

/**
 * A draft no editor shows, as a document of its lines: what follows a recording's words in an
 * editor then follows them in the stored text too. Chips and markdown are plain characters here,
 * so writing it back changes nothing else.
 */
const schema = new Schema({
  nodes: { doc: { content: "line+" }, line: { content: "text*" }, text: {} },
});

export const storedDraftDoc = (prompt: string): ProseMirrorNode =>
  schema.node(
    "doc",
    null,
    prompt.split("\n").map((line) => schema.node("line", null, line ? [schema.text(line)] : [])),
  );

export function storedDraftText(doc: ProseMirrorNode): string {
  const lines: string[] = [];
  doc.forEach((line) => void lines.push(line.textContent));
  return lines.join("\n");
}

/** The draft whose `composerTargetKey` this is. */
export const draftTargetOfKey = (draftKey: string): ComposerThreadTarget =>
  parseScopedThreadKey(draftKey) ?? DraftId.make(draftKey);

/** Where a job's marker is: a chip in an editor, its text in a stored draft. */
export function findMarker(
  doc: ProseMirrorNode,
  jobId: string,
): { readonly from: number; readonly to: number } | null {
  let marker: { from: number; to: number } | null = null;
  doc.descendants((node, position) => {
    if (marker) return false;
    if (node.attrs.contextId === jobId) marker = { from: position, to: position + node.nodeSize };
    if (!node.isText) return;
    const slot = findDictationSlots(node.text!).find((found) => found.jobId === jobId);
    if (slot) marker = { from: position + slot.start, to: position + slot.end };
  });
  return marker;
}
