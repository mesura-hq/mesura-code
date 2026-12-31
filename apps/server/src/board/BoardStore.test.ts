import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  type BoardDraftContent,
  type BoardElement,
  type BoardError,
  type BoardId,
  type BoardVersionId,
  BOARD_MAX_STORED_CHARS,
  BOARD_INVITE_TTL_MS,
  BOARD_SCENE_MAX_CHARS,
} from "@t3tools/contracts/board";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as BoardStore from "./BoardStore.ts";

const layerTest = Layer.fresh(
  BoardStore.layer.pipe(
    Layer.provideMerge(SqlitePersistence.layerMemory),
    Layer.provideMerge(NodeCrypto.layer),
    Layer.provideMerge(NodeServices.layer),
  ),
);

const PROJECT = ProjectId.make("project-1");
const box = (id: string, extra: Record<string, unknown> = {}): BoardElement => ({
  id,
  type: "rectangle",
  x: 0,
  y: 0,
  width: 100,
  height: 50,
  ...extra,
});

const insertProject = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO projection_projects
      (project_id, title, workspace_root, scripts_json, created_at, updated_at)
    VALUES (${PROJECT}, 'Project', '/tmp/project', '[]', '2026-01-01', '2026-01-01')
  `;
});

const createBoard = Effect.gen(function* () {
  yield* insertProject;
  const boards = yield* BoardStore.BoardStore;
  const boardId = yield* boards.manage({
    type: "create",
    projectId: PROJECT,
    title: "Architecture",
    ownerName: "Juan",
  });
  if (boardId === null) return yield* Effect.die("no board id");
  return { boards, boardId, owner: BoardStore.asOwner(boardId) };
});

const join = Effect.fn("join")(function* (
  boardId: BoardId,
  access: "view" | "annotate" | "contribute",
  name = "Ana",
) {
  const boards = yield* BoardStore.BoardStore;
  const { credential } = yield* boards.share({ type: "invite", boardId, access });
  const { session } = yield* boards.redeem({ boardId, credential: credential ?? "", name });
  return { caller: { _tag: "guest", boardId, session } as const, credential: credential ?? "" };
});

let saves = 0;
/** Saves a draft the way a client does, answering the revision it chose. */
const save = Effect.fn("save")(function* (
  caller: BoardStore.BoardCaller,
  content: BoardDraftContent,
  expectedRevision: string | null = null,
) {
  const boards = yield* BoardStore.BoardStore;
  const revision = `save-${(saves += 1)}`;
  yield* boards.act(caller, { type: "draft.save", content, revision, expectedRevision });
  return revision;
});

const publish = Effect.fn("publish")(function* (
  caller: BoardStore.BoardCaller,
  elements: ReadonlyArray<BoardElement>,
  parentVersionId: BoardVersionId | null = null,
) {
  const boards = yield* BoardStore.BoardStore;
  const { versionId } = yield* boards.act(caller, {
    type: "version.publish",
    expectedRevision: yield* save(caller, { kind: "version", parentVersionId, elements }),
  });
  if (versionId === null) return yield* Effect.die("no version id");
  return versionId;
});

const reasonOf = <A, R>(effect: Effect.Effect<A, BoardError, R>) =>
  effect.pipe(
    Effect.flip,
    Effect.map((error) => error.reason),
  );

it.layer(layerTest)("a review between two people", (it) => {
  it.effect("keeps drafts private, versions unchanged, and authors from the session", () =>
    Effect.gen(function* () {
      const { boards, boardId, owner } = yield* createBoard;
      const { caller: ana } = yield* join(boardId, "contribute");

      const saved = yield* save(owner, {
        kind: "version",
        parentVersionId: null,
        elements: [box("web")],
      });
      assert.deepStrictEqual((yield* boards.read(ana)).drafts, []);
      assert.isNull(yield* boards.readDraft(ana, null));
      const { versionId } = yield* boards.act(owner, {
        type: "version.publish",
        expectedRevision: saved,
      });
      const j1 = versionId!;

      const review = yield* save(ana, {
        kind: "review",
        versionId: j1,
        // A tampered copy of the version's own figure comes along with the new mark.
        marks: [box("web", { x: 999 }), box("circle", { type: "ellipse", x: 10 })],
        comments: [
          { id: "c1", text: "What if it fails?", anchor: { elementId: "web", x: 5, y: 5 } },
        ],
      });
      assert.deepStrictEqual((yield* boards.read(owner)).annotations, []);
      yield* boards.act(ana, {
        type: "review.send",
        versionId: j1,
        expectedRevision: review,
      });

      const view = yield* boards.read(owner);
      const anaId = view.participants.find((participant) => participant.name === "Ana")?.id;
      assert.deepStrictEqual(
        view.annotations.map((note) => [note.authorId === anaId, note.text, note.markCount]),
        [
          [true, "", 1],
          [true, "What if it fails?", 0],
        ],
      );
      const scene = yield* boards.readVersion(ana, j1);
      assert.deepStrictEqual(
        [scene.elements.map((item) => [item.id, item.x]), scene.marks.map((mark) => mark.id)],
        [[["web", 0]], ["circle"]],
      );

      const a1 = yield* publish(ana, [box("web"), box("cache", { y: 200 })], j1);
      yield* boards.act(owner, {
        type: "annotation.reply",
        annotationId: view.annotations[1]!.id,
        text: "I will add a replica.",
      });
      yield* boards.act(owner, {
        type: "annotation.resolve",
        annotationId: view.annotations[1]!.id,
        resolved: true,
      });
      yield* publish(owner, [box("web"), box("cache", { y: 200 })], a1);

      const after = yield* boards.read(ana);
      assert.deepStrictEqual(
        after.versions.map((version) => [version.label, version.parentVersionId]),
        [
          ["J1", null],
          ["A1", j1],
          ["J2", a1],
        ],
      );
      const ownerId = view.me.id;
      assert.strictEqual(after.annotations[1]?.resolvedBy, ownerId);
      assert.strictEqual(after.annotations[1]?.replies[0]?.authorId, ownerId);
      const [summary] = yield* boards.list(PROJECT);
      assert.deepStrictEqual([summary?.versionCount, summary?.openAnnotationCount], [3, 1]);
    }),
  );
});

it.layer(layerTest)("access levels", (it) => {
  it.effect("stop a viewer from annotating and a reviewer from publishing", () =>
    Effect.gen(function* () {
      const { boards, boardId, owner } = yield* createBoard;
      const j1 = yield* publish(owner, [box("web")]);
      const { caller: viewer } = yield* join(boardId, "view", "Vera");
      const { caller: reviewer } = yield* join(boardId, "annotate", "Rita");
      const review = { kind: "review", versionId: j1, marks: [box("m")], comments: [] } as const;
      assert.strictEqual(yield* reasonOf(save(viewer, review)), "not-allowed");
      const revision = yield* save(reviewer, review);
      assert.strictEqual(
        yield* reasonOf(
          save(reviewer, { kind: "version", parentVersionId: j1, elements: [box("web")] }),
        ),
        "not-allowed",
      );

      // Narrowing applies to what the reviewer already drafted.
      const reviewerId = (yield* boards.read(reviewer)).me.id;
      yield* boards.share({
        type: "set-access",
        boardId,
        participantId: reviewerId,
        access: "view",
      });
      assert.strictEqual(
        yield* reasonOf(
          boards.act(reviewer, {
            type: "review.send",
            versionId: j1,
            expectedRevision: revision,
          }),
        ),
        "not-allowed",
      );
      const ownerId = (yield* boards.read(owner)).me.id;
      assert.strictEqual(
        yield* reasonOf(boards.share({ type: "revoke", boardId, participantId: ownerId })),
        "not-found",
      );
    }),
  );
});

it.layer(layerTest)("a guest link", (it) => {
  it.effect("opens one board, in one browser, until it is revoked, renewed or expires", () =>
    Effect.gen(function* () {
      const { boards, boardId, owner } = yield* createBoard;
      const j1 = yield* publish(owner, [box("web")]);
      const other = yield* boards.manage({
        type: "create",
        projectId: PROJECT,
        title: "Other",
        ownerName: "Juan",
      });
      const { caller: ana, credential } = yield* join(boardId, "contribute");
      const elsewhere = { ...ana, boardId: other! };
      assert.strictEqual(yield* reasonOf(boards.read(elsewhere)), "access-ended");
      assert.strictEqual(yield* reasonOf(boards.readVersion(elsewhere, j1)), "access-ended");
      // The owner of another board cannot reach this board's version through it either.
      assert.strictEqual(
        yield* reasonOf(boards.readVersion(BoardStore.asOwner(other!), j1)),
        "not-found",
      );
      assert.strictEqual(
        yield* reasonOf(boards.redeem({ boardId, credential, name: "Eve" })),
        "link-used",
      );
      assert.strictEqual(
        yield* reasonOf(boards.read({ ...ana, session: credential })),
        "access-ended",
      );
      assert.strictEqual(yield* reasonOf(boards.read({ ...ana, session: "" })), "access-ended");

      const anaId = (yield* boards.read(ana)).me.id;
      const renewed = yield* boards.share({ type: "renew", boardId, participantId: anaId });
      assert.strictEqual(yield* reasonOf(boards.read(ana)), "access-ended");
      const back = yield* boards.redeem({
        boardId,
        credential: renewed.credential ?? "",
        name: "Someone else",
      });
      const again = { ...ana, session: back.session };
      const me = (yield* boards.read(again)).me;
      assert.deepStrictEqual([me.id, me.name], [anaId, "Ana"]);

      yield* boards.share({ type: "revoke", boardId, participantId: anaId });
      assert.strictEqual(yield* reasonOf(boards.read(again)), "access-ended");

      const { caller: late } = yield* join(boardId, "view", "Lola");
      yield* boards.read(late);
      yield* TestClock.adjust(BOARD_INVITE_TTL_MS + 1);
      assert.strictEqual(yield* reasonOf(boards.read(late)), "access-ended");
    }),
  );

  it.effect("ends an open page when it expires, with nothing else happening", () =>
    Effect.gen(function* () {
      const boards = yield* BoardStore.BoardStore;
      const [board] = yield* boards.list(PROJECT);
      const { caller } = yield* join(board!.id, "view", "Ada");
      const open = yield* (yield* boards.changesFor(caller)).pipe(
        Stream.runCount,
        Effect.forkChild({ startImmediately: true }),
      );
      yield* TestClock.adjust(BOARD_INVITE_TTL_MS + 60_000);
      assert.strictEqual(yield* Fiber.join(open), 1);
    }),
  );

  it.effect("stops when the project is deleted", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const boards = yield* BoardStore.BoardStore;
      const [board] = yield* boards.list(PROJECT);
      const { caller } = yield* join(board!.id, "view", "Pia");
      yield* boards.read(caller);
      yield* sql`UPDATE projection_projects SET deleted_at = '2026-02-02'`;
      assert.strictEqual(yield* reasonOf(boards.read(caller)), "access-ended");
      assert.strictEqual(yield* reasonOf(boards.read(BoardStore.asOwner(board!.id))), "not-found");
    }),
  );
});

it.layer(layerTest)("drafts and change notices", (it) => {
  it.effect("refuse a stale save, an oversized drawing and an empty version", () =>
    Effect.gen(function* () {
      const { boards, owner } = yield* createBoard;
      const draw = (elements: ReadonlyArray<BoardElement>) =>
        ({ kind: "version", parentVersionId: null, elements }) as const;
      const first = yield* save(owner, draw([box("a")]));
      assert.strictEqual(yield* reasonOf(save(owner, draw([box("b")]))), "draft-changed");
      const second = yield* save(owner, draw([]), first);
      assert.strictEqual(yield* reasonOf(save(owner, draw([box("b")]), first)), "draft-changed");
      const huge = Array.from({ length: 60 }, (_, index) =>
        box(`t${index}`, {
          type: "text",
          fontSize: 20,
          text: "x".repeat(BOARD_SCENE_MAX_CHARS / 55),
        }),
      );
      assert.strictEqual(yield* reasonOf(save(owner, draw(huge), second)), "too-large");
      assert.strictEqual(
        yield* reasonOf(boards.act(owner, { type: "version.publish", expectedRevision: second })),
        "empty",
      );
    }),
  );

  it.effect("tell a guest about their board only, and end once they are out", () =>
    Effect.gen(function* () {
      const boards = yield* BoardStore.BoardStore;
      const [board] = yield* boards.list(PROJECT);
      const other = yield* boards.manage({
        type: "create",
        projectId: PROJECT,
        title: "Other",
        ownerName: "Juan",
      });
      const { caller } = yield* join(board!.id, "view");
      const changes = yield* boards.changesFor(caller);
      const seen = yield* changes.pipe(
        Stream.runCollect,
        Effect.forkChild({ startImmediately: true }),
      );
      yield* boards.manage({ type: "rename", boardId: other!, title: "Elsewhere" });
      yield* boards.manage({ type: "rename", boardId: board!.id, title: "Renamed" });
      const guestId = (yield* boards.read(caller)).me.id;
      yield* boards.share({ type: "revoke", boardId: board!.id, participantId: guestId });
      const collected = yield* Fiber.join(seen);
      assert.isTrue(collected.every((change) => change.boardId === board!.id));
      assert.isAtLeast(collected.length, 1);
    }),
  );
});

it.layer(layerTest)("a save whose answer was lost", (it) => {
  it.effect("accept a save again when its answer was lost, and the edit that followed it", () =>
    Effect.gen(function* () {
      const { boards, owner } = yield* createBoard;
      const content = { kind: "version", parentVersionId: null, elements: [box("a")] } as const;
      const lost = {
        type: "draft.save",
        content,
        revision: "lost",
        expectedRevision: null,
      } as const;
      yield* boards.act(owner, lost);
      yield* boards.act(owner, lost);
      yield* save(owner, { ...content, elements: [box("b")] }, "lost");
      // An editor still holding the published draft cannot start over the next one.
      const revision = yield* save(
        owner,
        content,
        (yield* boards.readDraft(owner, null))!.revision,
      );
      yield* boards.act(owner, { type: "version.publish", expectedRevision: revision });
      yield* save(owner, { ...content, elements: [box("next")] });
      assert.strictEqual(yield* reasonOf(save(owner, content, revision)), "draft-changed");
    }),
  );
});

it.layer(layerTest)("a board's storage", (it) => {
  it.effect("stop a guest from filling the host", () =>
    Effect.gen(function* () {
      const { boardId, owner } = yield* createBoard;
      const big = Array.from({ length: 50 }, (_, index) =>
        box(`t${index}`, { type: "text", fontSize: 20, text: "x".repeat(19_000) }),
      );
      const { caller: guest } = yield* join(boardId, "contribute");
      const fits = Math.floor(BOARD_MAX_STORED_CHARS / 1_000_000);
      const versions = yield* Effect.forEach(Array.from({ length: fits }), () =>
        publish(guest, big),
      );
      assert.lengthOf(versions, fits);
      const review = { kind: "review", versionId: versions[0]!, marks: big, comments: [] } as const;
      const sameIds = { ...review, marks: big.map((mark) => ({ ...mark, id: `m-${mark.id}` })) };
      assert.strictEqual(
        yield* reasonOf(Effect.andThen(save(guest, sameIds), publish(guest, big))),
        "limit-reached",
      );
      // The owner can still say something small about it.
      yield* save(owner, { ...review, marks: [box("ok")] });
    }),
  );
});
