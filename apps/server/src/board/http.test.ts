import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { BOARD_GUEST_ROUTE_PREFIX, boardGuestCookieName } from "@t3tools/contracts/board";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as HttpRouter from "effect/http/HttpRouter";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as BoardStore from "./BoardStore.ts";
import * as BoardHttp from "./http.ts";

const PROJECT = ProjectId.make("project-1");

const layerServices = Layer.fresh(
  BoardStore.layer.pipe(
    Layer.provideMerge(SqlitePersistence.layerMemory),
    Layer.provideMerge(NodeCrypto.layer),
    Layer.provideMerge(NodeServices.layer),
    Layer.provideMerge(NodeHttpPlatform.layer),
  ),
);

/** A board with one published version, an invitation to it, and the guest routes. */
const setup = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO projection_projects
      (project_id, title, workspace_root, scripts_json, created_at, updated_at)
    VALUES (${PROJECT}, 'Project', '/tmp/project', '[]', '2026-01-01', '2026-01-01')
  `;
  const boards = yield* BoardStore.BoardStore;
  const boardId = (yield* boards.manage({
    type: "create",
    projectId: PROJECT,
    title: "Architecture",
    ownerName: "Juan",
  }))!;
  const owner = BoardStore.asOwner(boardId);
  yield* boards.act(owner, {
    type: "draft.save",
    content: {
      kind: "version",
      parentVersionId: null,
      elements: [{ id: "a", type: "rectangle", x: 0, y: 0, width: 9, height: 9 }],
    },
    revision: "first",
    expectedRevision: null,
  });
  yield* boards.act(owner, { type: "version.publish", expectedRevision: "first" });
  const { credential } = yield* boards.share({ type: "invite", boardId, access: "annotate" });
  const context = yield* Effect.context<BoardStore.BoardStore>();
  const { handler, dispose } = HttpRouter.toWebHandler(
    BoardHttp.layer.pipe(
      Layer.provideMerge(Layer.succeedContext(context)),
      Layer.provideMerge(NodeHttpPlatform.layer),
      Layer.provideMerge(NodeServices.layer),
    ),
    { disableLogger: true },
  );
  yield* Effect.addFinalizer(() => Effect.promise(dispose));
  const request = (path: string, init?: RequestInit) =>
    Effect.promise(() =>
      handler(new Request(`http://host.test${BOARD_GUEST_ROUTE_PREFIX}/${path}`, init)),
    );
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    request(path, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
  return { boards, boardId, credential: credential!, request, post };
});

it.effect("an invitation opens its board and nothing the cookie does not name", () =>
  Effect.gen(function* () {
    const { boardId, credential, request, post } = yield* setup;
    const wrong = yield* post("redeem", { boardId, credential: "guess", name: "Eve" });
    assert.strictEqual(wrong.status, 403);

    const joined = yield* post("redeem", { boardId, credential, name: "Ana" });
    assert.strictEqual(joined.status, 204);
    const setCookie = joined.headers.get("set-cookie") ?? "";
    assert.match(setCookie, /HttpOnly/);
    assert.match(setCookie, /SameSite=Strict/);
    assert.notInclude(setCookie, credential);
    const cookie = setCookie.split(";", 1)[0]!;

    const view = yield* request(`view?board=${boardId}`, { headers: { cookie } });
    assert.strictEqual(view.status, 200);
    const body = (yield* Effect.promise(() => view.json())) as { me: { name: string } };
    assert.strictEqual(body.me.name, "Ana");

    for (const path of [
      `view?board=${boardId}`,
      `version?board=${boardId}&version=any`,
      `draft?board=${boardId}`,
      `stream?board=${boardId}`,
    ])
      assert.strictEqual((yield* request(path)).status, 403, path);
    const elsewhere = yield* request("view?board=another", {
      headers: { cookie: cookie.replace(boardGuestCookieName(boardId), "mesura_board_another") },
    });
    assert.strictEqual(elsewhere.status, 403);
  }).pipe(Effect.scoped, Effect.provide(layerServices)),
);

it.effect("another page's form cannot act with a guest's cookie", () =>
  Effect.gen(function* () {
    const { boards, boardId, credential, request, post } = yield* setup;
    const joined = yield* post("redeem", { boardId, credential, name: "Ana" });
    const cookie = joined.headers.get("set-cookie")!.split(";", 1)[0]!;
    const [version] = (yield* boards.read(BoardStore.asOwner(boardId))).versions;
    const action = {
      type: "draft.save",
      content: { kind: "review", versionId: version!.id, marks: [], comments: [] },
      revision: "one",
      expectedRevision: null,
    };
    const forged = yield* request(`act?board=${boardId}`, {
      method: "POST",
      headers: { "content-type": "text/plain", cookie },
      body: JSON.stringify(action),
    });
    assert.strictEqual(forged.status, 400);
    assert.strictEqual((yield* post(`act?board=${boardId}`, action, { cookie })).status, 200);

    // Owner actions have no route here, whatever the body says.
    const manage = yield* post(`act?board=${boardId}`, { type: "delete", boardId }, { cookie });
    assert.strictEqual(manage.status, 400);
    assert.lengthOf(yield* boards.list(PROJECT), 1);
  }).pipe(Effect.scoped, Effect.provide(layerServices)),
);
