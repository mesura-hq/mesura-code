import {
  type BoardDraft,
  BoardDraftContent,
  type BoardVersionId,
  type BoardView,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { BoardClient } from "./boardClient";

/** Unsaved work kept in this browser while no page is left to send it. */
const BoardDraftCopy = Schema.Struct({
  /** The stored revisions this work continues, null for "no draft yet". */
  replaces: Schema.Array(Schema.NullOr(Schema.String)),
  content: BoardDraftContent,
});
export type BoardDraftCopy = typeof BoardDraftCopy.Type;

const copyJson = Schema.fromJsonString(Schema.toCodecJson(BoardDraftCopy));
const decodeCopy = Schema.decodeUnknownOption(copyJson);
const encodeCopy = Schema.encodeSync(copyJson);

export const boardDraftCopyKey = (view: BoardView, reviewOf: BoardVersionId | null): string =>
  `mesura:board-draft:${view.id}:${view.me.id}:${reviewOf ?? ""}`;

/** A browser without storage, or a full one, only loses the safety net. */
function attempt<A>(work: () => A): A | null {
  try {
    return work();
  } catch {
    return null;
  }
}

export const removeBoardDraftCopy = (key: string): void =>
  void attempt(() => window.localStorage.removeItem(key));

/** Writes one page's copies under `key`, and removes only a copy that is still its own. */
export function createBoardDraftCopyWriter(key: string) {
  let own = attempt(() => window.localStorage.getItem(key));
  return (copy: BoardDraftCopy | null): void => {
    attempt(() => {
      if (copy) {
        const json = encodeCopy(copy);
        window.localStorage.setItem(key, json);
        own = json;
      } else if (own !== null && window.localStorage.getItem(key) === own) {
        window.localStorage.removeItem(key);
        own = null;
      }
    });
  };
}

export interface OpenedBoardDraft {
  readonly stored: BoardDraft | null;
  /** What to edit: the work left in this browser, or else the stored draft. */
  readonly content: BoardDraftContent | null;
  readonly recovered: { readonly content: BoardDraftContent; readonly conflict: boolean } | null;
}

export async function openBoardDraft(
  boardClient: BoardClient,
  key: string,
  reviewOf: BoardVersionId | null,
): Promise<OpenedBoardDraft> {
  const stored = await boardClient.draft(reviewOf);
  const copy = Option.getOrNull(decodeCopy(attempt(() => window.localStorage.getItem(key))));
  if (copy === null) return { stored, content: stored?.content ?? null, recovered: null };
  const conflict = !copy.replaces.includes(stored?.revision ?? null);
  return { stored, content: copy.content, recovered: { content: copy.content, conflict } };
}
