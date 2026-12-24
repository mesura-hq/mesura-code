import type { BoardDraftContent } from "@t3tools/contracts/board";

import { randomUUID } from "~/lib/utils";

import { boardFailureOf } from "./boardClient";
import type { BoardDraftCopy, RecoveredBoardDraft } from "./boardDraftCopies";

export type BoardDraftStatus = "saved" | "saving" | "failed" | "conflict";

export const BOARD_SAVE_DELAY_MS = 800;
export const BOARD_SAVE_RETRY_MS = 5_000;

export interface BoardDraftSaver {
  readonly update: (content: BoardDraftContent) => void;
  /** Saves what is waiting. Resolves to the stored revision, or null when nothing was ever saved. */
  readonly flush: () => Promise<string | null>;
  /** Copies what the server has not confirmed into this browser, for a page about to go away. */
  readonly keepCopy: () => void;
  /** Gives up what is unsaved, for a person who chose the stored draft instead. */
  readonly discard: () => void;
  /** Saves what is waiting without anyone left to tell, and stops retrying. */
  readonly dispose: () => void;
}

interface Save {
  readonly revision: string;
  readonly content: BoardDraftContent;
}

/**
 * Keeps one draft stored while it is edited. Saves run one at a time, each naming the revision it
 * replaces; when another device got there first, saving stops instead of overwriting its work.
 */
export function createBoardDraftSaver(options: {
  readonly revision: string | null;
  /** Work a former page left in this browser. It is saved first unless the draft moved on. */
  readonly recovered: Omit<RecoveredBoardDraft, "from"> | null;
  readonly save: (save: Save, expectedRevision: string | null) => Promise<void>;
  /** Stores the unsaved work in this browser, or removes it once there is none. */
  readonly copy: (copy: BoardDraftCopy | null) => void;
  readonly onStatus: (status: BoardDraftStatus) => void;
}): BoardDraftSaver {
  let revision = options.revision;
  let waiting: BoardDraftContent | null = options.recovered?.content ?? null;
  // Sent without an answer, so it may be stored. Only the same save again can tell.
  let unanswered: Save | null = null;
  let running: Promise<string | null> | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let conflict = options.recovered?.conflict ?? false;
  let disposed = false;

  const report = (status: BoardDraftStatus) => {
    if (!disposed) options.onStatus(status);
  };
  const schedule = (delay: number) => {
    clearTimeout(timer);
    if (!disposed) timer = setTimeout(() => void flush().catch(() => {}), delay);
  };
  const keepCopy = () => {
    const content = waiting ?? unanswered?.content;
    if (content)
      options.copy({
        content,
        // Work in conflict still continues what it always did, never the draft it conflicts with.
        replaces: options.recovered?.conflict
          ? options.recovered.replaces
          : unanswered
            ? [revision, unanswered.revision]
            : [revision],
      });
  };

  const drain = async (): Promise<string | null> => {
    while (!conflict && (unanswered !== null || waiting !== null)) {
      if (unanswered === null) {
        unanswered = { revision: randomUUID(), content: waiting! };
        waiting = null;
      }
      const sent = unanswered;
      report("saving");
      try {
        await options.save(sent, revision);
        revision = sent.revision;
        unanswered = null;
      } catch (error) {
        const reason = boardFailureOf(error);
        conflict = reason === "draft-changed";
        if (reason !== "unreachable") {
          // A refusal stored nothing. A newer edit made meanwhile already holds this one.
          waiting ??= sent.content;
          unanswered = null;
        }
        keepCopy();
        report(conflict ? "conflict" : "failed");
        if (!conflict) schedule(BOARD_SAVE_RETRY_MS);
        throw error;
      }
    }
    if (!conflict) {
      options.copy(null);
      report("saved");
    }
    return revision;
  };

  const flush = (): Promise<string | null> => {
    clearTimeout(timer);
    running ??= drain().finally(() => {
      running = null;
    });
    return running;
  };

  if (conflict) report("conflict");
  else if (waiting !== null) schedule(0);

  return {
    update: (content) => {
      waiting = content;
      if (conflict) return;
      report("saving");
      schedule(BOARD_SAVE_DELAY_MS);
    },
    flush,
    keepCopy,
    discard: () => {
      clearTimeout(timer);
      waiting = null;
      unanswered = null;
      options.copy(null);
    },
    dispose: () => {
      keepCopy();
      const unsaved = !conflict && (waiting !== null || unanswered !== null);
      disposed = true;
      clearTimeout(timer);
      if (unsaved) void flush().catch(() => {});
    },
  };
}
