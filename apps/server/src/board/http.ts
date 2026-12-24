/**
 * Mesura: what a board's guest can reach. These routes hold no environment session and accept
 * none; the cookie names one participant of one board, which `BoardStore` checks on every call.
 */
import {
  BOARD_GUEST_PARAM,
  BOARD_GUEST_ROUTE_PREFIX,
  BOARD_SCENE_MAX_CHARS,
  BoardAction,
  BoardActionResult,
  BoardChange,
  BoardDraft,
  BoardError,
  BoardId,
  BoardRedeemRequest,
  BoardVersionId,
  BoardVersionScene,
  BoardView,
  boardGuestCookieName,
} from "@t3tools/contracts/board";
import * as ByteSize from "effect/ByteSize";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";

import { eventStreamResponse } from "../eventStreamResponse.ts";
import { requestUrl } from "../requestUrl.ts";
import * as BoardStore from "./BoardStore.ts";

const NO_STORE = { "cache-control": "no-store" };
/** A redeem body is a name and a code; anyone who can reach the server can post one. */
const REDEEM_MAX_BYTES = 8 * 1024;
/** UTF-8 can take three bytes per character, plus room for the comments beside the drawing. */
const ACTION_MAX_BYTES = BOARD_SCENE_MAX_CHARS * 3;

const STATUS: Record<BoardError["reason"], number> = {
  "not-found": 404,
  "access-ended": 403,
  "link-used": 409,
  "not-allowed": 403,
  "draft-changed": 409,
  "too-large": 413,
  "limit-reached": 409,
  empty: 400,
  storage: 500,
};

const errorResponse = (error: BoardError) =>
  HttpServerResponse.json(
    { reason: error.reason, message: error.message },
    { status: STATUS[error.reason], headers: NO_STORE },
  );

const badRequest = HttpServerResponse.json(
  { reason: "invalid", message: "The request was not valid." },
  { status: 400, headers: NO_STORE },
);

/**
 * Only a JSON content type is read. Another page on this host is same-site, so its form would
 * carry the cookie; asking for JSON makes the browser ask this server first, and CORS refuses.
 */
const readJson = Effect.fnUntraced(function* (maxBytes: number) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  if (!request.headers["content-type"]?.startsWith("application/json")) return null;
  if (Number(request.headers["content-length"] ?? "0") > maxBytes)
    return yield* new BoardError({ reason: "too-large" });
  return yield* request.json.pipe(
    Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(maxBytes)),
    Effect.orElseSucceed(() => null),
  );
});

const searchParams = (request: HttpServerRequest.HttpServerRequest) =>
  new URLSearchParams(request.url.split("?", 2)[1] ?? "");

/** The guest the request's cookie names, for the board in `?board=`. */
const guestCaller = Effect.map(
  HttpServerRequest.HttpServerRequest,
  (request): BoardStore.BoardCaller => {
    const boardId = BoardId.make(searchParams(request).get(BOARD_GUEST_PARAM) || "none");
    return {
      _tag: "guest",
      boardId,
      session: request.cookies[boardGuestCookieName(boardId)] ?? "",
    };
  },
);

const versionParam = (name: string) =>
  Effect.map(HttpServerRequest.HttpServerRequest, (request) => {
    const value = searchParams(request).get(name);
    return value ? BoardVersionId.make(value) : null;
  });

const respond =
  <A>(encode: (value: A) => Effect.Effect<unknown, Schema.SchemaError>) =>
  (value: A) =>
    encode(value).pipe(
      Effect.map((body) => HttpServerResponse.jsonUnsafe(body, { headers: NO_STORE })),
      Effect.catchTags({ SchemaError: () => Effect.fail(new BoardError({ reason: "storage" })) }),
    );

const respondView = respond(Schema.encodeEffect(Schema.toCodecJson(BoardView)));
const respondScene = respond(Schema.encodeEffect(Schema.toCodecJson(BoardVersionScene)));
const respondDraft = respond(Schema.encodeEffect(Schema.toCodecJson(Schema.NullOr(BoardDraft))));
const respondResult = respond(Schema.encodeEffect(Schema.toCodecJson(BoardActionResult)));

const decodeRedeem = Schema.decodeUnknownEffect(BoardRedeemRequest);
const decodeAction = Schema.decodeUnknownEffect(BoardAction);
const encodeChange = Schema.encodeEffect(Schema.fromJsonString(BoardChange));

const redeemRoute = HttpRouter.add(
  "POST",
  `${BOARD_GUEST_ROUTE_PREFIX}/redeem`,
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const body = yield* readJson(REDEEM_MAX_BYTES).pipe(
      Effect.flatMap(decodeRedeem),
      Effect.catchTags({ SchemaError: () => Effect.succeed(null) }),
    );
    if (body === null) return yield* badRequest;
    const boards = yield* BoardStore.BoardStore;
    const { session, expiresAt } = yield* boards.redeem(body);
    const url = requestUrl(request);
    return yield* HttpServerResponse.empty({ status: 204, headers: NO_STORE }).pipe(
      HttpServerResponse.setCookie(boardGuestCookieName(body.boardId), session, {
        httpOnly: true,
        // A tailnet server without TLS still needs the cookie, as its own sign-in does.
        secure: url._tag === "Some" && url.value.protocol === "https:",
        sameSite: "strict",
        path: BOARD_GUEST_ROUTE_PREFIX,
        expires: DateTime.toDate(expiresAt),
      }),
      Effect.orDie,
    );
  }).pipe(Effect.catchTags({ BoardError: errorResponse })),
);

const viewRoute = HttpRouter.add(
  "GET",
  `${BOARD_GUEST_ROUTE_PREFIX}/view`,
  Effect.gen(function* () {
    const boards = yield* BoardStore.BoardStore;
    return yield* boards.read(yield* guestCaller).pipe(Effect.flatMap(respondView));
  }).pipe(Effect.catchTags({ BoardError: errorResponse })),
);

const versionRoute = HttpRouter.add(
  "GET",
  `${BOARD_GUEST_ROUTE_PREFIX}/version`,
  Effect.gen(function* () {
    const boards = yield* BoardStore.BoardStore;
    const versionId = yield* versionParam("version");
    if (versionId === null) return yield* badRequest;
    return yield* boards
      .readVersion(yield* guestCaller, versionId)
      .pipe(Effect.flatMap(respondScene));
  }).pipe(Effect.catchTags({ BoardError: errorResponse })),
);

const draftRoute = HttpRouter.add(
  "GET",
  `${BOARD_GUEST_ROUTE_PREFIX}/draft`,
  Effect.gen(function* () {
    const boards = yield* BoardStore.BoardStore;
    return yield* boards
      .readDraft(yield* guestCaller, yield* versionParam("review"))
      .pipe(Effect.flatMap(respondDraft));
  }).pipe(Effect.catchTags({ BoardError: errorResponse })),
);

const actRoute = HttpRouter.add(
  "POST",
  `${BOARD_GUEST_ROUTE_PREFIX}/act`,
  Effect.gen(function* () {
    const boards = yield* BoardStore.BoardStore;
    const caller = yield* guestCaller;
    // Before the body is read, so only a guest can make the server parse a whole drawing.
    yield* boards.check(caller);
    const action = yield* readJson(ACTION_MAX_BYTES).pipe(
      Effect.flatMap(decodeAction),
      Effect.catchTags({ SchemaError: () => Effect.succeed(null) }),
    );
    if (action === null) return yield* badRequest;
    return yield* boards.act(caller, action).pipe(Effect.flatMap(respondResult));
  }).pipe(Effect.catchTags({ BoardError: errorResponse })),
);

const streamRoute = HttpRouter.add(
  "GET",
  `${BOARD_GUEST_ROUTE_PREFIX}/stream`,
  Effect.gen(function* () {
    const boards = yield* BoardStore.BoardStore;
    const changes = yield* boards.changesFor(yield* guestCaller);
    return eventStreamResponse(changes, encodeChange);
  }).pipe(Effect.catchTags({ BoardError: errorResponse })),
);

export const layer = Layer.mergeAll(
  redeemRoute,
  viewRoute,
  versionRoute,
  draftRoute,
  actRoute,
  streamRoute,
);
