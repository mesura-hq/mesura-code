import {
  type BoardDraft,
  BoardDraftContent,
  type BoardVersionId,
  type BoardView,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { randomUUID } from "~/lib/utils";

import type { BoardClient } from "./boardClient";

/** Unsaved work kept in this browser while no page is left to send it. */
const BoardDraftCopy = Schema.Struct({
  /** The stored revisions this work continues, null for "no draft yet". */
  replaces: Schema.Array(Schema.NullOr(Schema.String)),
  content: BoardDraftContent,
});
export type BoardDraftCopy = typeof BoardDraftCopy.Type;

const StoredCopy = Schema.Struct({ ...BoardDraftCopy.fields, savedAt: Schema.Number });
const copyJson = Schema.fromJsonString(Schema.toCodecJson(StoredCopy));
const decodeCopy = Schema.decodeUnknownOption(copyJson);
const encodeCopy = Schema.encodeSync(copyJson);

/** The draft's prefix; every open editor keeps a copy of its own below it, so tabs never collide. */
export const boardDraftCopyKey = (view: BoardView, reviewOf: BoardVersionId | null): string =>
  `mesura:board-draft:${view.id}:${view.me.id}:${reviewOf ?? ""}:`;

/** A browser without storage, or a full one, only loses the safety net. */
function attempt<A>(work: () => A): A | null {
  try {
    return work();
  } catch {
    return null;
  }
}

const copyKeysOf = (draftKey: string): ReadonlyArray<string> =>
  attempt(() => Object.keys(window.localStorage).filter((key) => key.startsWith(draftKey))) ?? [];

export const hasBoardDraftCopy = (draftKey: string): boolean => copyKeysOf(draftKey).length > 0;

export const removeBoardDraftCopies = (draftKey: string): void => {
  for (const key of copyKeysOf(draftKey)) attempt(() => window.localStorage.removeItem(key));
};

interface FoundCopy {
  readonly key: string;
  readonly json: string;
}

/** Another page may have written its newer work there since. */
const removeUnchanged = ({ key, json }: FoundCopy) => {
  if (window.localStorage.getItem(key) === json) window.localStorage.removeItem(key);
};

/** Writes one editor's copy, which from then on stands in for the one it recovered. */
export function createBoardDraftCopyWriter(draftKey: string, recovered: FoundCopy | null) {
  const key = `${draftKey}${randomUUID()}`;
  let replaced = recovered;
  return (copy: BoardDraftCopy | null): void => {
    attempt(() => {
      if (copy) window.localStorage.setItem(key, encodeCopy({ ...copy, savedAt: Date.now() }));
      else window.localStorage.removeItem(key);
      if (replaced) removeUnchanged(replaced);
      replaced = null;
    });
  };
}

export interface RecoveredBoardDraft extends BoardDraftCopy {
  /** Someone changed the draft since, so saving this would overwrite their work. */
  readonly conflict: boolean;
  readonly from: FoundCopy;
}

export interface OpenedBoardDraft {
  readonly stored: BoardDraft | null;
  /** What to edit: the work left in this browser, or else the stored draft. */
  readonly content: BoardDraftContent | null;
  readonly recovered: RecoveredBoardDraft | null;
}

/**
 * The newest copy that continues the stored draft wins, then the newest of any. The rest stay
 * where they are and are offered one by one the next times the draft is opened.
 */
export async function openBoardDraft(
  boardClient: BoardClient,
  draftKey: string,
  reviewOf: BoardVersionId | null,
): Promise<OpenedBoardDraft> {
  const stored = await boardClient.draft(reviewOf);
  const revision = stored?.revision ?? null;
  const [recovered = null] = copyKeysOf(draftKey)
    .flatMap((key) => {
      const json = attempt(() => window.localStorage.getItem(key));
      const copy = Option.getOrNull(decodeCopy(json));
      if (json === null || copy === null) return [];
      return [{ ...copy, conflict: !copy.replaces.includes(revision), from: { key, json } }];
    })
    .toSorted(
      (one, other) => Number(one.conflict) - Number(other.conflict) || other.savedAt - one.savedAt,
    );
  return { stored, content: recovered?.content ?? stored?.content ?? null, recovered };
}
