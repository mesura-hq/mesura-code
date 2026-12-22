import type { BoardDraftContent } from "@t3tools/contracts";

import { boardFailureOf } from "./boardClient";

export type BoardDraftStatus = "saved" | "saving" | "failed" | "conflict";

export const BOARD_SAVE_DELAY_MS = 800;
export const BOARD_SAVE_RETRY_MS = 5_000;

export interface BoardDraftSaver {
  readonly update: (content: BoardDraftContent) => void;
  /** Saves what is waiting. Resolves to the stored revision, or null when nothing was ever saved. */
  readonly flush: () => Promise<number | null>;
  /** Saves what is waiting without anyone left to tell, and stops retrying. */
  readonly dispose: () => void;
}

/**
 * Keeps one draft stored while it is edited. Saves run one at a time, each naming the revision it
 * replaces; when another device got there first, saving stops instead of overwriting its work.
 */
export function createBoardDraftSaver(options: {
  readonly revision: number | null;
  readonly save: (content: BoardDraftContent, expectedRevision: number | null) => Promise<number>;
  readonly onStatus: (status: BoardDraftStatus) => void;
}): BoardDraftSaver {
  let revision = options.revision;
  let waiting: BoardDraftContent | null = null;
  let running: Promise<number | null> | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let conflict = false;
  let disposed = false;

  const report = (status: BoardDraftStatus) => {
    if (!disposed) options.onStatus(status);
  };
  const schedule = (delay: number) => {
    clearTimeout(timer);
    if (!disposed) timer = setTimeout(() => void flush().catch(() => {}), delay);
  };

  const drain = async (): Promise<number | null> => {
    while (waiting !== null && !conflict) {
      const content = waiting;
      waiting = null;
      report("saving");
      try {
        revision = await options.save(content, revision);
      } catch (error) {
        // A newer edit made meanwhile already holds this one.
        waiting ??= content;
        conflict = boardFailureOf(error) === "draft-changed";
        report(conflict ? "conflict" : "failed");
        if (!conflict) schedule(BOARD_SAVE_RETRY_MS);
        throw error;
      }
    }
    if (!conflict) report("saved");
    return revision;
  };

  const flush = (): Promise<number | null> => {
    clearTimeout(timer);
    running ??= drain().finally(() => {
      running = null;
    });
    return running;
  };

  return {
    update: (content) => {
      waiting = content;
      if (conflict) return;
      report("saving");
      schedule(BOARD_SAVE_DELAY_MS);
    },
    flush,
    dispose: () => {
      const unsaved = waiting !== null || running !== null;
      disposed = true;
      clearTimeout(timer);
      if (unsaved) void flush().catch(() => {});
    },
  };
}
