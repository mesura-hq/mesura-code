import type { BoardDraftContent } from "@t3tools/contracts/board";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { BoardClientError } from "./boardClient";
import type { BoardDraftCopy } from "./boardDraftCopies";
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

type Options = Parameters<typeof createBoardDraftSaver>[0];

/** A server that keeps one draft by the same rules as the real one, and what the page showed. */
function setup(overrides: Partial<Pick<Options, "revision" | "recovered">> = {}) {
  const server = {
    revision: (overrides.revision ?? null) as string | null,
    content: null as BoardDraftContent | null,
    /** What the network does to the next requests; "answers" when empty. */
    network: [] as Array<"drops-request" | "drops-answer" | "refuses">,
  };
  const saves: Array<BoardDraftContent> = [];
  const statuses: BoardDraftStatus[] = [];
  const page = { copy: null as BoardDraftCopy | null };
  const saver = createBoardDraftSaver({
    revision: null,
    recovered: null,
    ...overrides,
    save: async ({ revision, content }, expectedRevision) => {
      const fault = server.network.shift();
      if (fault === "drops-request") throw new BoardClientError({ reason: "unreachable" });
      if (fault === "refuses") throw new BoardClientError({ reason: "too-large" });
      saves.push(content);
      if (server.revision !== revision) {
        if (server.revision !== expectedRevision)
          throw new BoardClientError({ reason: "draft-changed" });
        server.revision = revision;
        server.content = content;
      }
      if (fault === "drops-answer") throw new BoardClientError({ reason: "unreachable" });
    },
    copy: (copy) => {
      page.copy = copy;
    },
    onStatus: (status) => statuses.push(status),
  });
  return { saver, server, saves, statuses, page };
}

it("stores the newest edit once the drawing rests, on top of the last revision", async () => {
  const { saver, server, saves } = setup();
  saver.update(drawing("a"));
  saver.update(drawing("b"));
  await vi.advanceTimersByTimeAsync(BOARD_SAVE_DELAY_MS);
  saver.update(drawing("c"));
  expect(await saver.flush()).toBe(server.revision);
  expect(saves).toEqual([drawing("b"), drawing("c")]);
});

it("an edit made during a save goes out after it, never beside it", async () => {
  const { saver, saves } = setup();
  saver.update(drawing("a"));
  const flushed = saver.flush();
  saver.update(drawing("b"));
  expect(saves).toEqual([drawing("a")]);
  await flushed;
  expect(saves).toEqual([drawing("a"), drawing("b")]);
});

it.each(["drops-request", "drops-answer"] as const)(
  "a network that %s loses nothing and is not another device",
  async (fault) => {
    const { saver, server, statuses } = setup();
    server.network.push(fault);
    saver.update(drawing("a"));
    await expect(saver.flush()).rejects.toThrow();
    expect(statuses.at(-1)).toBe("failed");
    saver.update(drawing("b"));
    await vi.advanceTimersByTimeAsync(BOARD_SAVE_RETRY_MS);
    expect(statuses.at(-1)).toBe("saved");
    expect(server.content).toEqual(drawing("b"));
  },
);

it("a drawing the server refused is not sent again once a newer one exists", async () => {
  const { saver, server, saves } = setup();
  server.network.push("refuses");
  saver.update(drawing("huge"));
  await expect(saver.flush()).rejects.toThrow();
  saver.update(drawing("smaller"));
  await saver.flush();
  expect(saves).toEqual([drawing("smaller")]);
});

it("stops saving once another device changed the draft, and keeps the work here", async () => {
  const { saver, server, statuses, saves, page } = setup();
  server.revision = "elsewhere";
  saver.update(drawing("a"));
  await expect(saver.flush()).rejects.toThrow();
  saver.update(drawing("b"));
  await vi.advanceTimersByTimeAsync(BOARD_SAVE_RETRY_MS);
  saver.dispose();
  expect(statuses.at(-1)).toBe("conflict");
  expect(saves).toHaveLength(1);
  expect(page.copy?.content).toEqual(drawing("b"));
});

it("closing the board sends the edit that was still waiting", async () => {
  const { saver, server, page } = setup();
  saver.update(drawing("a"));
  saver.dispose();
  expect(page.copy?.content).toEqual(drawing("a"));
  await vi.advanceTimersByTimeAsync(0);
  expect(server.content).toEqual(drawing("a"));
  expect(page.copy).toBeNull();
});

it("a page that goes away leaves its unsaved edit, naming every revision it may follow", async () => {
  const { saver, server, page } = setup({ revision: "one" });
  saver.keepCopy();
  expect(page.copy).toBeNull();
  server.network.push("drops-answer");
  saver.update(drawing("a"));
  await expect(saver.flush()).rejects.toThrow();
  saver.update(drawing("b"));
  saver.keepCopy();
  expect(page.copy).toEqual({ content: drawing("b"), replaces: ["one", server.revision] });
});

it("saves recovered work at once, unless the draft moved on meanwhile", async () => {
  const content = drawing("left behind");
  const resumed = setup({
    revision: "one",
    recovered: { content, replaces: ["one"], conflict: false },
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(resumed.server.content).toEqual(content);

  const late = setup({
    revision: "two",
    recovered: { content, replaces: ["one"], conflict: true },
  });
  await vi.advanceTimersByTimeAsync(BOARD_SAVE_RETRY_MS);
  expect([late.statuses, late.saves]).toEqual([["conflict"], []]);
  // Leaving it unresolved must not make it look like a continuation of the other copy.
  late.saver.update(drawing("edited"));
  late.saver.keepCopy();
  expect(late.page.copy).toEqual({ content: drawing("edited"), replaces: ["one"] });
  late.saver.discard();
  late.saver.dispose();
  expect(late.page.copy).toBeNull();
});
