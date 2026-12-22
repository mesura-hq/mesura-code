import {
  type BoardAction,
  type BoardDraft,
  type BoardDraftContent,
  BoardId,
  BoardParticipantId,
  BoardVersionId,
  type BoardView,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, render } from "../../../test/render";
import { type BoardClient, BoardClientError } from "./boardClient";
import { boardDraftCopyKey, hasBoardDraftCopy } from "./boardDraftCopies";
import { BoardWorkspace } from "./BoardWorkspace";
import { useBoard } from "./useBoard";

const ANA = BoardParticipantId.make("ana");
const JUAN = BoardParticipantId.make("juan");
const J1 = BoardVersionId.make("j1");
const A1 = BoardVersionId.make("a1");

const juan = {
  id: JUAN,
  name: "Juan",
  role: "owner",
  access: "contribute",
  status: "active",
  expiresAt: null,
} as const;
const ana = { ...juan, id: ANA, name: "Ana", role: "guest" } as const;

const boardView = (overrides: Partial<BoardView> = {}): BoardView => ({
  id: BoardId.make("board"),
  title: "Architecture",
  me: ana,
  participants: [juan, ana],
  versions: [
    { id: J1, label: "J1", authorId: JUAN, parentVersionId: null, createdAt: "2026-01-01" },
  ],
  annotations: [],
  drafts: [],
  ...overrides,
});

const box = (id: string) => ({
  id,
  type: "rectangle",
  x: 0,
  y: 0,
  width: 10,
  height: 10,
});

function createClient(overrides: Partial<BoardClient> = {}) {
  const act = vi.fn(async (_action: BoardAction) => ({ versionId: null as BoardVersionId | null }));
  const boardClient: BoardClient = {
    view: async () => boardView(),
    version: async () => ({ elements: [box("web")], marks: [] }),
    draft: async () => null,
    act,
    subscribe: () => () => {},
    ...overrides,
  };
  return { boardClient, act };
}

const unreachable = () => Promise.reject(new BoardClientError({ reason: "unreachable" }));

it("takes no notes on a version it could not load, and recovers", async () => {
  localStorage.clear();
  let online = false;
  const { boardClient } = createClient({
    draft: () => (online ? Promise.resolve(null) : unreachable()),
  });
  await using screen = await render(
    <BoardWorkspace boardClient={boardClient} view={boardView()} refresh={async () => {}} />,
  );
  await userEvent.click(screen.getByRole("button", { name: "Add notes" }));
  await expect.element(screen.getByRole("alert")).toHaveTextContent("Could not reach the server.");
  await expect.element(screen.getByRole("button", { name: "Comment" })).toBeDisabled();
  await expect.element(screen.getByText("Saved", { exact: true })).not.toBeInTheDocument();
  online = true;
  await userEvent.click(screen.getByRole("button", { name: "Try again" }));
  await expect.element(screen.getByRole("button", { name: "Comment" })).toBeEnabled();
});

const reviewSaying = (text: string): BoardDraftContent => ({
  kind: "review",
  versionId: J1,
  marks: [],
  comments: [{ id: text, text, anchor: { elementId: null, x: 0, y: 0 } }],
});

const leaveCopy = (
  view: BoardView,
  tab: string,
  copy: {
    readonly replaces: ReadonlyArray<string | null>;
    readonly content: BoardDraftContent;
    readonly savedAt?: number;
  },
) =>
  localStorage.setItem(
    `${boardDraftCopyKey(view, J1)}${tab}`,
    JSON.stringify({ savedAt: 1, ...copy }),
  );

it("sends a review once and holds it still until the answer", async () => {
  localStorage.clear();
  const sending = Promise.withResolvers<{ versionId: null }>();
  const stored: BoardDraft = { revision: "one", content: reviewSaying("First") };
  const { boardClient, act: send } = createClient({ draft: async () => stored });
  send.mockImplementation(() => sending.promise);
  await using screen = await render(
    <BoardWorkspace boardClient={boardClient} view={boardView()} refresh={async () => {}} />,
  );
  await userEvent.click(screen.getByRole("button", { name: "Add notes" }));
  const remove = screen.getByRole("button", { name: "Remove comment" });
  await expect.element(remove).toBeVisible();
  const sendNotes = screen.getByRole("button", { name: "Send notes" });
  // Two clicks before React can disable the button.
  await act(() => {
    (sendNotes.element() as HTMLElement).click();
    (sendNotes.element() as HTMLElement).click();
  });
  await expect.element(sendNotes).toBeDisabled();
  const reachesRemove = () => {
    const bounds = remove.element().getBoundingClientRect();
    const hit = document.elementFromPoint(
      bounds.x + bounds.width / 2,
      bounds.y + bounds.height / 2,
    );
    return remove.element().contains(hit);
  };
  expect(reachesRemove()).toBe(false);
  expect(send).toHaveBeenCalledExactlyOnceWith({
    type: "review.send",
    versionId: J1,
    expectedRevision: "one",
  });
  await act(() => sending.reject(new BoardClientError({ reason: "storage" })));
  await expect.element(sendNotes).toBeEnabled();
  expect(reachesRemove()).toBe(true);
});

it("recovers work a closed page never sent, and offers the other copy after a conflict", async () => {
  localStorage.clear();
  const view = boardView();
  const stored: BoardDraft = { revision: "two", content: reviewSaying("Stored") };
  const { boardClient, act: send } = createClient({ draft: async () => stored });
  const open = async (replaces: string) => {
    leaveCopy(view, "closed", { replaces: [replaces], content: reviewSaying("Unsent") });
    await using stack = new AsyncDisposableStack();
    const screen = stack.use(
      await render(
        <BoardWorkspace boardClient={boardClient} view={view} refresh={async () => {}} />,
      ),
    );
    await userEvent.click(screen.getByRole("button", { name: "Add notes" }));
    await expect.element(screen.getByText("Unsent", { exact: true })).toBeVisible();
    return { screen, cleanup: stack.move() };
  };
  {
    await using resumed = (await open("two")).cleanup;
    await vi.waitFor(() =>
      expect(send).toHaveBeenCalledWith(
        expect.objectContaining({ type: "draft.save", expectedRevision: "two" }),
      ),
    );
    await vi.waitFor(() => expect(hasBoardDraftCopy(boardDraftCopyKey(view, J1))).toBe(false));
    expect(resumed.disposed).toBe(false);
  }
  const { screen, cleanup } = await open("one");
  await using _cleanup = cleanup;
  await userEvent.click(screen.getByRole("button", { name: "Load that copy" }));
  await expect.element(screen.getByText("Stored", { exact: true })).toBeVisible();
  expect(send).toHaveBeenCalledTimes(1);
  expect(hasBoardDraftCopy(boardDraftCopyKey(view, J1))).toBe(false);
});

it("offers the work of two closed tabs one after the other", async () => {
  localStorage.clear();
  const view = boardView();
  let revision = "one";
  const { boardClient, act: send } = createClient({
    draft: async () => ({ revision, content: reviewSaying("Stored") }),
  });
  send.mockImplementation(async (action) => {
    if (action.type === "draft.save") ({ revision } = action);
    return { versionId: null };
  });
  leaveCopy(view, "a", { replaces: ["one"], content: reviewSaying("First tab"), savedAt: 1 });
  leaveCopy(view, "b", { replaces: ["one"], content: reviewSaying("Second tab"), savedAt: 2 });
  await using screen = await render(
    <BoardWorkspace boardClient={boardClient} view={view} refresh={async () => {}} />,
  );
  const review = screen.getByRole("button", { name: "Add notes" });
  await userEvent.click(review);
  await expect.element(screen.getByText("Second tab", { exact: true })).toBeVisible();
  await vi.waitFor(() => expect(revision).not.toBe("one"));
  await userEvent.click(screen.getByRole("button", { name: "Finish later" }));
  await userEvent.click(review);
  await expect.element(screen.getByText("First tab", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("Changed on another device")).toBeVisible();
});

it("shows a draft that only this browser has, and asks before replacing it", async () => {
  localStorage.clear();
  const view = boardView();
  localStorage.setItem(
    `${boardDraftCopyKey(view, null)}closed`,
    JSON.stringify({
      savedAt: 1,
      replaces: [null],
      content: { kind: "version", parentVersionId: null, elements: [box("unsent")] },
    }),
  );
  const { boardClient, act: send } = createClient();
  await using screen = await render(
    <BoardWorkspace boardClient={boardClient} view={view} refresh={async () => {}} />,
  );
  await expect.element(screen.getByRole("button", { name: "Draft" })).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Make my version" }));
  await userEvent.click(page.getByRole("button", { name: "Keep draft" }));
  expect(send).not.toHaveBeenCalled();
  expect(hasBoardDraftCopy(boardDraftCopyKey(view, null))).toBe(true);
});

function BoardProbe({ client }: { readonly client: BoardClient }) {
  const { view, error, opened, refresh } = useBoard(client);
  return (
    <button type="button" onClick={() => void refresh()}>
      {view ? view.versions.map((version) => version.label).join(" ") : error ? "gone" : "loading"}
      {opened ? " opened" : ""}
    </button>
  );
}

it("never goes back to an older read, nor back in once access is lost", async () => {
  const reads: Array<PromiseWithResolvers<BoardView>> = [];
  const { boardClient } = createClient({
    view: () => {
      const read = Promise.withResolvers<BoardView>();
      reads.push(read);
      return read.promise;
    },
  });
  await using _screen = await render(<BoardProbe client={boardClient} />);
  const probe = page.getByRole("button");
  for (let read = 0; read < 4; read += 1) await userEvent.click(probe);
  const newer = boardView({
    versions: [
      ...boardView().versions,
      { id: A1, label: "A1", authorId: ANA, parentVersionId: J1, createdAt: "2026-01-02" },
    ],
  });
  await act(() => reads[1]!.resolve(newer));
  await expect.element(probe).toHaveTextContent("J1 A1 opened");
  await act(() => reads[0]!.resolve(boardView()));
  await expect.element(probe).toHaveTextContent("J1 A1 opened");
  await act(() => reads[2]!.reject(new BoardClientError({ reason: "access-ended" })));
  await act(() => reads[3]!.resolve(newer));
  await expect.element(probe).toHaveTextContent("gone opened");
});
