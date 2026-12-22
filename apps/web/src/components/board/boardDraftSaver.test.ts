import type { BoardDraftContent } from "@t3tools/contracts";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { BoardClientError } from "./boardClient";
import {
  BOARD_SAVE_DELAY_MS,
  BOARD_SAVE_RETRY_MS,
  type BoardDraftStatus,
  createBoardDraftSaver,
} from "./boardDraftSaver";

const drawing = (id: string): BoardDraftContent => ({
  kind: "version",
  parentVersionId: null,
  elements: [{ id }],
});

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

function setup(save: (content: BoardDraftContent, revision: number | null) => Promise<number>) {
  const statuses: BoardDraftStatus[] = [];
  const spy = vi.fn(save);
  const saver = createBoardDraftSaver({
    revision: null,
    save: spy,
    onStatus: (status) => statuses.push(status),
  });
  return { saver, statuses, save: spy };
}

it("stores the newest edit once the drawing rests, on top of the last revision", async () => {
  const { saver, save } = setup(async (_content, revision) => (revision ?? 0) + 1);
  saver.update(drawing("a"));
  saver.update(drawing("b"));
  await vi.advanceTimersByTimeAsync(BOARD_SAVE_DELAY_MS);
  saver.update(drawing("c"));
  expect(await saver.flush()).toBe(2);
  expect(save.mock.calls).toEqual([
    [drawing("b"), null],
    [drawing("c"), 1],
  ]);
});

it("an edit made during a save goes out after it, never beside it", async () => {
  let finish: (revision: number) => void = () => {};
  const { saver, save } = setup(
    (_content, revision) =>
      new Promise((resolve) => {
        finish = () => resolve((revision ?? 0) + 1);
      }),
  );
  saver.update(drawing("a"));
  const flushed = saver.flush();
  saver.update(drawing("b"));
  expect(save).toHaveBeenCalledTimes(1);
  finish(1);
  await vi.advanceTimersByTimeAsync(0);
  expect(save).toHaveBeenLastCalledWith(drawing("b"), 1);
  finish(2);
  expect(await flushed).toBe(2);
});

it("retries a lost connection with the edit intact", async () => {
  let online = false;
  const { saver, statuses, save } = setup(async () => {
    if (!online) throw new BoardClientError({ reason: "unreachable" });
    return 1;
  });
  saver.update(drawing("a"));
  await expect(saver.flush()).rejects.toThrow();
  expect(statuses.at(-1)).toBe("failed");
  online = true;
  await vi.advanceTimersByTimeAsync(BOARD_SAVE_RETRY_MS);
  expect(statuses.at(-1)).toBe("saved");
  expect(save).toHaveBeenLastCalledWith(drawing("a"), null);
});

it("stops saving once another device changed the draft", async () => {
  const { saver, statuses, save } = setup(async () => {
    throw new BoardClientError({ reason: "draft-changed" });
  });
  saver.update(drawing("a"));
  await expect(saver.flush()).rejects.toThrow();
  saver.update(drawing("b"));
  await vi.advanceTimersByTimeAsync(BOARD_SAVE_RETRY_MS);
  expect(statuses.at(-1)).toBe("conflict");
  expect(save).toHaveBeenCalledTimes(1);
});

it("closing the board sends the edit that was still waiting", async () => {
  const { saver, save } = setup(async () => 1);
  saver.update(drawing("a"));
  saver.dispose();
  await vi.advanceTimersByTimeAsync(0);
  expect(save).toHaveBeenCalledOnce();
});
