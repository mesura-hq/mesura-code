/**
 * Mesura: boards, drawings two people review in turns. The one service behind the owner's RPCs
 * and a guest's HTTP routes, so both pass the same access checks. A caller says who it is as a
 * `BoardCaller`; every author, name and permission is read from the participant that resolves to.
 * The design is in `docs/mesura/adr-012-boards.md`.
 */
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  BOARD_INVITE_TTL_MS,
  BOARD_MAX_ANNOTATIONS,
  BOARD_MAX_PARTICIPANTS,
  BOARD_MAX_REPLIES,
  BOARD_MAX_VERSIONS,
  BOARD_MAX_STORED_CHARS,
  BOARD_MAX_TEXT_BYTES,
  BOARD_SCENE_MAX_CHARS,
  BOARD_TEXT_MAX_LENGTH,
  BoardAccess,
  type BoardAction,
  type BoardActionResult,
  BoardAnchor,
  BoardAnnotationId,
  type BoardDraft,
  BoardDraftContent,
  BoardElement,
  BoardError,
  BoardId,
  type BoardManageInput,
  type BoardParticipant,
  BoardParticipantId,
  type BoardRedeemRequest,
  type BoardShareInput,
  type BoardSummary,
  BoardVersionId,
  type BoardVersionScene,
  type BoardView,
} from "@t3tools/contracts/board";
import {
  boardElementId,
  boardElementText,
  nextBoardVersionLabel,
  reviewMarks,
  sanitizeBoardElements,
} from "@t3tools/shared/boardScene";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";

import { base64UrlEncode } from "../auth/utils.ts";

/** Who is asking: this server's own user, or the guest a session token belongs to. */
export type BoardCaller =
  | { readonly _tag: "owner"; readonly boardId: BoardId }
  | { readonly _tag: "guest"; readonly boardId: BoardId; readonly session: string };

export const asOwner = (boardId: BoardId): BoardCaller => ({ _tag: "owner", boardId });

export class BoardStore extends Context.Service<
  BoardStore,
  {
    readonly list: (projectId: ProjectId) => Effect.Effect<ReadonlyArray<BoardSummary>, BoardError>;
    /** Fails unless the caller is on the board. */
    readonly check: (caller: BoardCaller) => Effect.Effect<void, BoardError>;
    readonly read: (caller: BoardCaller) => Effect.Effect<BoardView, BoardError>;
    readonly readVersion: (
      caller: BoardCaller,
      versionId: BoardVersionId,
    ) => Effect.Effect<BoardVersionScene, BoardError>;
    readonly readDraft: (
      caller: BoardCaller,
      reviewOf: BoardVersionId | null,
    ) => Effect.Effect<BoardDraft | null, BoardError>;
    readonly act: (
      caller: BoardCaller,
      action: BoardAction,
    ) => Effect.Effect<BoardActionResult, BoardError>;
    /** Creates, renames or deletes a board. Answers the new board's id. */
    readonly manage: (input: BoardManageInput) => Effect.Effect<BoardId | null, BoardError>;
    readonly share: (
      input: BoardShareInput,
    ) => Effect.Effect<{ readonly credential: string | null }, BoardError>;
    /** Spends an invitation for a session token. */
    readonly redeem: (
      input: BoardRedeemRequest,
    ) => Effect.Effect<{ readonly session: string; readonly expiresAt: DateTime.Utc }, BoardError>;
    /**
     * One notice to start with, then one per change others can see. Saving a draft is not one.
     * Ends when the caller loses access to the board.
     */
    readonly changesFor: (
      caller: BoardCaller,
    ) => Effect.Effect<Stream.Stream<{ readonly boardId: BoardId }>, BoardError>;
  }
>()("t3/board/BoardStore") {}

interface ParticipantRow {
  readonly id: string;
  readonly role: "owner" | "guest";
  readonly access: string;
  readonly name: string | null;
  readonly inviteHash: string | null;
  readonly sessionHash: string | null;
  readonly expiresAt: string | null;
  readonly revokedAt: string | null;
}

interface VersionRow {
  readonly id: string;
  readonly label: string;
  readonly authorId: string;
  readonly parentId: string | null;
  readonly createdAt: string;
}

const ACCESS_RANK: Record<BoardAccess, number> = { view: 0, annotate: 1, contribute: 2 };
const NOTHING: BoardActionResult = { versionId: null };
/** How soon an open guest page notices that its link expired or its project was deleted. */
const ACCESS_RECHECK_INTERVAL = Duration.seconds(30);

const isAccess = Schema.is(BoardAccess);
const ElementsJson = Schema.fromJsonString(Schema.Array(BoardElement));
const decodeElements = Schema.decodeUnknownEffect(ElementsJson);
const encodeElements = Schema.encodeEffect(ElementsJson);
const AnchorJson = Schema.fromJsonString(BoardAnchor);
const decodeAnchor = Schema.decodeUnknownEffect(AnchorJson);
const encodeAnchor = Schema.encodeEffect(AnchorJson);
const ContentJson = Schema.fromJsonString(BoardDraftContent);
const decodeContent = Schema.decodeUnknownEffect(ContentJson);
const encodeContent = Schema.encodeEffect(ContentJson);

const fail = (reason: BoardError["reason"]) => Effect.fail(new BoardError({ reason }));

const draftKey = (reviewOf: BoardVersionId | null) => reviewOf ?? "";

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;
  const hub = yield* PubSub.sliding<{ readonly boardId: BoardId }>(256);

  /** Storage and stored-JSON failures reach the caller as one reason; the cause goes to the log. */
  const stored = <A, R>(
    effect: Effect.Effect<A, BoardError | SqlError.SqlError | Schema.SchemaError, R>,
  ): Effect.Effect<A, BoardError, R> =>
    effect.pipe(
      Effect.catchIf(
        (error) => error._tag !== "BoardError",
        (cause) =>
          Effect.logError("Boards: storage failed", cause).pipe(Effect.andThen(fail("storage"))),
      ),
    );

  const nowIso = Effect.map(DateTime.now, DateTime.formatIso);
  const newId = random.uuidV4().pipe(Effect.orDie);
  const newSecret = random.randomBytes(32).pipe(Effect.orDie, Effect.map(base64UrlEncode));
  const hash = (value: string) =>
    digest
      .digest(Digest.sha256, new TextEncoder().encode(value))
      .pipe(Effect.orDie, Effect.map(base64UrlEncode));
  const announce = (boardId: BoardId) => PubSub.publish(hub, { boardId }).pipe(Effect.asVoid);

  /** A board goes with its project: once that is deleted, the board and its links stop answering. */
  const requireBoard = Effect.fnUntraced(function* (boardId: BoardId) {
    const [board] = yield* sql<{ readonly title: string }>`
      SELECT board.title FROM mesura_boards board
      JOIN projection_projects project ON project.project_id = board.project_id
      WHERE board.id = ${boardId} AND project.deleted_at IS NULL
    `;
    return board ?? (yield* fail("not-found"));
  });

  const participantRows = (boardId: BoardId) => sql<ParticipantRow>`
    SELECT id, role, access, name, invite_hash AS "inviteHash", session_hash AS "sessionHash",
      expires_at AS "expiresAt", revoked_at AS "revokedAt"
    FROM mesura_board_participants WHERE board_id = ${boardId} ORDER BY created_at, id
  `;

  const toParticipant = (row: ParticipantRow): BoardParticipant => ({
    id: BoardParticipantId.make(row.id),
    name: row.name,
    role: row.role,
    access: isAccess(row.access) ? row.access : "view",
    status: row.revokedAt !== null ? "revoked" : row.name === null ? "invited" : "active",
    expiresAt: row.expiresAt,
  });

  const isLive = (row: ParticipantRow, now: string) =>
    row.revokedAt === null && (row.expiresAt === null || row.expiresAt > now);

  /** The participant behind a caller, checked on every call so a revoked link stops at once. */
  const resolveCaller = Effect.fnUntraced(function* (caller: BoardCaller) {
    // A guest learns nothing about which boards exist.
    const board = yield* requireBoard(caller.boardId).pipe(
      Effect.catchTags({
        BoardError: (error) =>
          caller._tag === "guest" ? fail("access-ended") : Effect.fail(error),
      }),
    );
    const rows = yield* participantRows(caller.boardId);
    if (caller._tag === "owner") {
      const owner = rows.find((row) => row.role === "owner");
      return owner ? { board, rows, me: toParticipant(owner) } : yield* fail("not-found");
    }
    const sessionHash = yield* hash(caller.session);
    const now = yield* nowIso;
    const guest = rows.find((row) => row.role === "guest" && row.sessionHash === sessionHash);
    if (!guest || !isLive(guest, now)) return yield* fail("access-ended");
    return { board, rows, me: toParticipant(guest) };
  });

  const requireAccess = (me: BoardParticipant, needed: BoardAccess) =>
    ACCESS_RANK[me.access] >= ACCESS_RANK[needed] ? Effect.void : fail("not-allowed");

  const versionRows = (boardId: BoardId) => sql<VersionRow>`
    SELECT id, label, author_id AS "authorId", parent_id AS "parentId", created_at AS "createdAt"
    FROM mesura_board_versions WHERE board_id = ${boardId} ORDER BY created_at, rowid
  `;

  const versionElements = Effect.fnUntraced(function* (
    boardId: BoardId,
    versionId: BoardVersionId,
  ) {
    const [row] = yield* sql<{ readonly elements: string }>`
      SELECT elements_json AS "elements" FROM mesura_board_versions
      WHERE id = ${versionId} AND board_id = ${boardId}
    `;
    return row ? yield* decodeElements(row.elements) : yield* fail("not-found");
  });

  const findDraft = Effect.fnUntraced(function* (
    boardId: BoardId,
    participantId: BoardParticipantId,
    reviewOf: BoardVersionId | null,
  ) {
    const [row] = yield* sql<{ readonly revision: string; readonly content: string }>`
      SELECT revision, content_json AS "content" FROM mesura_board_drafts
      WHERE board_id = ${boardId} AND participant_id = ${participantId}
        AND review_of = ${draftKey(reviewOf)}
    `;
    return row ? { revision: row.revision, content: yield* decodeContent(row.content) } : null;
  });

  const deleteDraft = (
    boardId: BoardId,
    participantId: BoardParticipantId,
    reviewOf: BoardVersionId | null,
  ) => sql`
    DELETE FROM mesura_board_drafts
    WHERE board_id = ${boardId} AND participant_id = ${participantId}
      AND review_of = ${draftKey(reviewOf)}
  `;

  const countOf = (rows: ReadonlyArray<{ readonly count: number }>) => rows[0]?.count ?? 0;

  const list = Effect.fn("BoardStore.list")(function* (projectId: ProjectId) {
    const rows = yield* sql<{
      readonly id: string;
      readonly title: string;
      readonly updatedAt: string;
      readonly versionCount: number;
      readonly openAnnotationCount: number;
    }>`
      SELECT board.id, board.title, board.updated_at AS "updatedAt",
        (SELECT COUNT(*) FROM mesura_board_versions WHERE board_id = board.id) AS "versionCount",
        (SELECT COUNT(*) FROM mesura_board_annotations
          WHERE board_id = board.id AND resolved_by IS NULL) AS "openAnnotationCount"
      FROM mesura_boards board WHERE board.project_id = ${projectId}
      ORDER BY board.updated_at DESC, board.id
    `;
    return rows.map((row) => ({ ...row, id: BoardId.make(row.id), projectId }));
  }, stored);

  const read = Effect.fn("BoardStore.read")(function* (caller: BoardCaller) {
    const { board, rows, me } = yield* resolveCaller(caller);
    const { boardId } = caller;
    const versions = yield* versionRows(boardId);
    const annotations = yield* sql<{
      readonly id: string;
      readonly versionId: string;
      readonly authorId: string;
      readonly text: string;
      readonly anchor: string;
      readonly markCount: number;
      readonly createdAt: string;
      readonly resolvedBy: string | null;
    }>`
      SELECT id, version_id AS "versionId", author_id AS "authorId", text, anchor_json AS "anchor",
        mark_count AS "markCount", created_at AS "createdAt", resolved_by AS "resolvedBy"
      FROM mesura_board_annotations WHERE board_id = ${boardId} ORDER BY created_at, rowid
    `;
    const replies = yield* sql<{
      readonly id: string;
      readonly annotationId: string;
      readonly authorId: string;
      readonly text: string;
      readonly createdAt: string;
    }>`
      SELECT id, annotation_id AS "annotationId", author_id AS "authorId", text,
        created_at AS "createdAt"
      FROM mesura_board_replies WHERE board_id = ${boardId} ORDER BY created_at, rowid
    `;
    const drafts = yield* sql<{
      readonly reviewOf: string;
      readonly revision: string;
      readonly updatedAt: string;
    }>`
      SELECT review_of AS "reviewOf", revision, updated_at AS "updatedAt"
      FROM mesura_board_drafts WHERE board_id = ${boardId} AND participant_id = ${me.id}
    `;
    const decodedAnnotations = yield* Effect.forEach(annotations, (row) =>
      decodeAnchor(row.anchor).pipe(
        Effect.map((anchor) => ({
          id: BoardAnnotationId.make(row.id),
          versionId: BoardVersionId.make(row.versionId),
          authorId: BoardParticipantId.make(row.authorId),
          text: row.text,
          anchor,
          markCount: row.markCount,
          createdAt: row.createdAt,
          resolvedBy: row.resolvedBy === null ? null : BoardParticipantId.make(row.resolvedBy),
          replies: replies
            .filter((reply) => reply.annotationId === row.id)
            .map((reply) => ({
              id: reply.id,
              authorId: BoardParticipantId.make(reply.authorId),
              text: reply.text,
              createdAt: reply.createdAt,
            })),
        })),
      ),
    );
    const participants = rows.map(toParticipant);
    return {
      id: boardId,
      title: board.title,
      me,
      // Pending and ended invitations are the owner's business; authors stay so names resolve.
      participants:
        me.role === "owner"
          ? participants
          : participants.filter((participant) => participant.name !== null),
      versions: versions.map((row) => ({
        id: BoardVersionId.make(row.id),
        label: row.label,
        authorId: BoardParticipantId.make(row.authorId),
        parentVersionId: row.parentId === null ? null : BoardVersionId.make(row.parentId),
        createdAt: row.createdAt,
      })),
      annotations: decodedAnnotations,
      drafts: drafts.map((row) => ({
        reviewOf: row.reviewOf === "" ? null : BoardVersionId.make(row.reviewOf),
        revision: row.revision,
        updatedAt: row.updatedAt,
      })),
    } satisfies BoardView;
  }, stored);

  const check = Effect.fn("BoardStore.check")(function* (caller: BoardCaller) {
    yield* resolveCaller(caller);
  }, stored);

  const readVersion = Effect.fn("BoardStore.readVersion")(function* (
    caller: BoardCaller,
    versionId: BoardVersionId,
  ) {
    yield* resolveCaller(caller);
    const elements = yield* versionElements(caller.boardId, versionId);
    const reviews = yield* sql<{ readonly marks: string }>`
      SELECT marks_json AS "marks" FROM mesura_board_annotations
      WHERE board_id = ${caller.boardId} AND version_id = ${versionId} AND mark_count > 0
      ORDER BY created_at, rowid
    `;
    const marks = yield* Effect.forEach(reviews, (row) => decodeElements(row.marks));
    return { elements, marks: marks.flat() };
  }, stored);

  const readDraft = Effect.fn("BoardStore.readDraft")(function* (
    caller: BoardCaller,
    reviewOf: BoardVersionId | null,
  ) {
    const { me } = yield* resolveCaller(caller);
    return yield* findDraft(caller.boardId, me.id, reviewOf);
  }, stored);

  /** Refuses a drawing the board has no room left for. `replaced` is what it takes the place of. */
  const requireRoom = Effect.fnUntraced(function* (
    boardId: BoardId,
    size: number,
    replaced: number,
  ) {
    const stored = countOf(
      yield* sql<{ readonly count: number }>`
        SELECT
          (SELECT COALESCE(SUM(size), 0) FROM mesura_board_versions WHERE board_id = ${boardId})
          + (SELECT COALESCE(SUM(size), 0) FROM mesura_board_drafts WHERE board_id = ${boardId})
          + (SELECT COALESCE(SUM(size), 0) FROM mesura_board_annotations
              WHERE board_id = ${boardId}) AS count
      `,
    );
    // Shrinking a drawing always goes through, so a full board can still be worked on.
    if (size > replaced && stored - replaced + size > BOARD_MAX_STORED_CHARS)
      return yield* fail("limit-reached");
  });

  // Bytes on both sides: SQLite and JavaScript count the characters of one text differently.
  const requireTextRoom = Effect.fnUntraced(function* (
    boardId: BoardId,
    added: ReadonlyArray<string>,
  ) {
    const stored = countOf(
      yield* sql<{ readonly count: number }>`
        SELECT
          (SELECT COALESCE(SUM(LENGTH(CAST(text AS BLOB))), 0) FROM mesura_board_annotations
            WHERE board_id = ${boardId})
          + (SELECT COALESCE(SUM(LENGTH(CAST(text AS BLOB))), 0) FROM mesura_board_replies
              WHERE board_id = ${boardId}) AS count
      `,
    );
    if (
      stored + added.reduce((total, text) => total + Buffer.byteLength(text), 0) >
      BOARD_MAX_TEXT_BYTES
    )
      return yield* fail("limit-reached");
  });

  const touch = Effect.fnUntraced(function* (boardId: BoardId, now: string) {
    yield* sql`UPDATE mesura_boards SET updated_at = ${now} WHERE id = ${boardId}`;
  });

  const saveDraft = Effect.fnUntraced(function* (
    boardId: BoardId,
    me: BoardParticipant,
    action: Extract<BoardAction, { readonly type: "draft.save" }>,
  ) {
    const { content } = action;
    yield* requireAccess(me, content.kind === "version" ? "contribute" : "annotate");
    let clean: BoardDraftContent;
    if (content.kind === "version") {
      if (content.parentVersionId !== null)
        yield* versionElements(boardId, content.parentVersionId);
      clean = { ...content, elements: sanitizeBoardElements(content.elements) };
    } else {
      const version = yield* versionElements(boardId, content.versionId);
      clean = { ...content, marks: reviewMarks(version, content.marks) };
    }
    const json = yield* encodeContent(clean);
    if (json.length > BOARD_SCENE_MAX_CHARS) return yield* fail("too-large");
    const reviewOf = content.kind === "version" ? null : content.versionId;
    const [existing] = yield* sql<{ readonly revision: string; readonly size: number }>`
      SELECT revision, size FROM mesura_board_drafts
      WHERE board_id = ${boardId} AND participant_id = ${me.id}
        AND review_of = ${draftKey(reviewOf)}
    `;
    // The same save again: its first answer was lost on the way.
    if (existing?.revision === action.revision) return NOTHING;
    if ((existing?.revision ?? null) !== action.expectedRevision)
      return yield* fail("draft-changed");
    yield* requireRoom(boardId, json.length, existing?.size ?? 0);
    yield* sql`
      INSERT INTO mesura_board_drafts
        (board_id, participant_id, review_of, revision, content_json, size, updated_at)
      VALUES (${boardId}, ${me.id}, ${draftKey(reviewOf)}, ${action.revision}, ${json},
        ${json.length}, ${yield* nowIso})
      ON CONFLICT (board_id, participant_id, review_of) DO UPDATE SET
        revision = excluded.revision, content_json = excluded.content_json, size = excluded.size,
        updated_at = excluded.updated_at
    `;
    return NOTHING;
  });

  const publish = Effect.fnUntraced(function* (
    boardId: BoardId,
    me: BoardParticipant,
    expectedRevision: string,
  ) {
    yield* requireAccess(me, "contribute");
    const draft = yield* findDraft(boardId, me.id, null);
    if (draft?.revision !== expectedRevision || draft.content.kind !== "version")
      return yield* fail("draft-changed");
    if (draft.content.elements.length === 0) return yield* fail("empty");
    const versions = yield* versionRows(boardId);
    if (versions.length >= BOARD_MAX_VERSIONS) return yield* fail("limit-reached");
    const id = BoardVersionId.make(yield* newId);
    const now = yield* nowIso;
    // It takes the place of the draft, whose size the board already carries.
    const elementsJson = yield* encodeElements(draft.content.elements);
    yield* sql`
      INSERT INTO mesura_board_versions
        (id, board_id, label, author_id, parent_id, elements_json, size, created_at)
      VALUES (${id}, ${boardId}, ${nextBoardVersionLabel(
        me.name ?? "",
        versions.map((version) => version.label),
      )}, ${me.id}, ${draft.content.parentVersionId},
        ${elementsJson}, ${elementsJson.length}, ${now})
    `;
    yield* deleteDraft(boardId, me.id, null);
    yield* touch(boardId, now);
    return { versionId: id };
  });

  const sendReview = Effect.fnUntraced(function* (
    boardId: BoardId,
    me: BoardParticipant,
    action: Extract<BoardAction, { readonly type: "review.send" }>,
  ) {
    yield* requireAccess(me, "annotate");
    const draft = yield* findDraft(boardId, me.id, action.versionId);
    if (draft?.revision !== action.expectedRevision || draft.content.kind !== "review")
      return yield* fail("draft-changed");
    const { marks, comments } = draft.content;
    const [firstMark] = marks;
    if (!firstMark && comments.length === 0) return yield* fail("empty");
    const count = countOf(
      yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM mesura_board_annotations WHERE board_id = ${boardId}
      `,
    );
    if (count + comments.length + 1 > BOARD_MAX_ANNOTATIONS) return yield* fail("limit-reached");
    const drawnText = marks
      .filter((mark) => mark.type === "text")
      .map((mark) => boardElementText(boardElementId(mark), marks))
      .join("\n")
      .trim()
      .slice(0, BOARD_TEXT_MAX_LENGTH);
    yield* requireTextRoom(boardId, [drawnText, ...comments.map((comment) => comment.text)]);
    const now = yield* nowIso;
    const insert = Effect.fnUntraced(function* (
      text: string,
      anchor: BoardAnchor,
      drawn: ReadonlyArray<BoardElement>,
    ) {
      const marksJson = yield* encodeElements(drawn);
      yield* sql`
        INSERT INTO mesura_board_annotations
          (id, board_id, version_id, author_id, text, anchor_json, marks_json, mark_count, size,
            created_at)
        VALUES (${yield* newId}, ${boardId}, ${action.versionId}, ${me.id}, ${text},
          ${yield* encodeAnchor(anchor)}, ${marksJson}, ${drawn.length}, ${marksJson.length}, ${now})
      `;
    });
    if (firstMark) {
      // One annotation for the whole drawing, reading as whatever was written in it.
      yield* insert(
        drawnText,
        {
          elementId: null,
          x: Number(firstMark.x) + Number(firstMark.width),
          y: Number(firstMark.y),
        },
        marks,
      );
    }
    yield* Effect.forEach(comments, (comment) => insert(comment.text, comment.anchor, []), {
      discard: true,
    });
    yield* deleteDraft(boardId, me.id, action.versionId);
    yield* touch(boardId, now);
    return NOTHING;
  });

  const requireAnnotation = Effect.fnUntraced(function* (
    boardId: BoardId,
    annotationId: BoardAnnotationId,
  ) {
    const rows = yield* sql`
      SELECT 1 FROM mesura_board_annotations WHERE id = ${annotationId} AND board_id = ${boardId}
    `;
    if (rows.length === 0) return yield* fail("not-found");
  });

  const reply = Effect.fnUntraced(function* (
    boardId: BoardId,
    me: BoardParticipant,
    action: Extract<BoardAction, { readonly type: "annotation.reply" }>,
  ) {
    yield* requireAccess(me, "annotate");
    yield* requireAnnotation(boardId, action.annotationId);
    const count = countOf(
      yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM mesura_board_replies
        WHERE annotation_id = ${action.annotationId}
      `,
    );
    if (count >= BOARD_MAX_REPLIES) return yield* fail("limit-reached");
    yield* requireTextRoom(boardId, [action.text]);
    const now = yield* nowIso;
    yield* sql`
      INSERT INTO mesura_board_replies (id, board_id, annotation_id, author_id, text, created_at)
      VALUES (${yield* newId}, ${boardId}, ${action.annotationId}, ${me.id}, ${action.text}, ${now})
    `;
    yield* touch(boardId, now);
    return NOTHING;
  });

  const resolve = Effect.fnUntraced(function* (
    boardId: BoardId,
    me: BoardParticipant,
    action: Extract<BoardAction, { readonly type: "annotation.resolve" }>,
  ) {
    yield* requireAccess(me, "annotate");
    yield* requireAnnotation(boardId, action.annotationId);
    yield* sql`
      UPDATE mesura_board_annotations SET resolved_by = ${action.resolved ? me.id : null}
      WHERE id = ${action.annotationId}
    `;
    yield* touch(boardId, yield* nowIso);
    return NOTHING;
  });

  const applyAction = Effect.fnUntraced(function* (caller: BoardCaller, action: BoardAction) {
    const { boardId } = caller;
    const { me } = yield* resolveCaller(caller);
    switch (action.type) {
      case "draft.save":
        return yield* saveDraft(boardId, me, action);
      case "version.publish":
        return yield* publish(boardId, me, action.expectedRevision);
      case "review.send":
        return yield* sendReview(boardId, me, action);
      case "annotation.reply":
        return yield* reply(boardId, me, action);
      case "annotation.resolve":
        return yield* resolve(boardId, me, action);
    }
  });

  const act = Effect.fn("BoardStore.act")(function* (caller: BoardCaller, action: BoardAction) {
    const result = yield* sql.withTransaction(applyAction(caller, action));
    if (action.type !== "draft.save") yield* announce(caller.boardId);
    return result;
  }, stored);

  const applyManage = Effect.fnUntraced(function* (input: BoardManageInput) {
    const now = yield* nowIso;
    switch (input.type) {
      case "create": {
        const projects = yield* sql`
          SELECT 1 FROM projection_projects
          WHERE project_id = ${input.projectId} AND deleted_at IS NULL
        `;
        if (projects.length === 0) return yield* fail("not-found");
        const boardId = BoardId.make(yield* newId);
        yield* sql`
          INSERT INTO mesura_boards (id, project_id, title, created_at, updated_at)
          VALUES (${boardId}, ${input.projectId}, ${input.title}, ${now}, ${now})
        `;
        yield* sql`
          INSERT INTO mesura_board_participants (id, board_id, role, access, name, created_at)
          VALUES (${yield* newId}, ${boardId}, 'owner', 'contribute', ${input.ownerName}, ${now})
        `;
        return boardId;
      }
      case "rename":
        yield* requireBoard(input.boardId);
        yield* sql`
          UPDATE mesura_boards SET title = ${input.title}, updated_at = ${now}
          WHERE id = ${input.boardId}
        `;
        return input.boardId;
      case "delete":
        for (const table of [
          "mesura_board_replies",
          "mesura_board_annotations",
          "mesura_board_drafts",
          "mesura_board_versions",
          "mesura_board_participants",
        ])
          yield* sql`DELETE FROM ${sql(table)} WHERE board_id = ${input.boardId}`;
        yield* sql`DELETE FROM mesura_boards WHERE id = ${input.boardId}`;
        return null;
    }
  });

  const manage = Effect.fn("BoardStore.manage")(function* (input: BoardManageInput) {
    const boardId = yield* sql.withTransaction(applyManage(input));
    const changed = input.type === "create" ? boardId : input.boardId;
    if (changed !== null) yield* announce(changed);
    return boardId;
  }, stored);

  const inviteExpiry = Effect.map(DateTime.now, (now) =>
    DateTime.formatIso(DateTime.add(now, { milliseconds: BOARD_INVITE_TTL_MS })),
  );

  const applyShare = Effect.fnUntraced(function* (input: BoardShareInput) {
    yield* requireBoard(input.boardId);
    const rows = yield* participantRows(input.boardId);
    if (input.type === "invite") {
      const now = yield* nowIso;
      const live = rows.filter((row) => isLive(row, now));
      if (live.length >= BOARD_MAX_PARTICIPANTS) return yield* fail("limit-reached");
      const credential = yield* newSecret;
      yield* sql`
        INSERT INTO mesura_board_participants
          (id, board_id, role, access, invite_hash, created_at, expires_at)
        VALUES (${yield* newId}, ${input.boardId}, 'guest', ${input.access},
          ${yield* hash(credential)}, ${now}, ${yield* inviteExpiry})
      `;
      return { credential };
    }
    // The owner's own row is never shared, narrowed or revoked.
    const guest = rows.find((row) => row.id === input.participantId && row.role === "guest");
    if (!guest) return yield* fail("not-found");
    switch (input.type) {
      case "renew": {
        const credential = yield* newSecret;
        yield* sql`
          UPDATE mesura_board_participants
          SET invite_hash = ${yield* hash(credential)}, session_hash = NULL, revoked_at = NULL,
            expires_at = ${yield* inviteExpiry}
          WHERE id = ${guest.id}
        `;
        return { credential };
      }
      case "set-access":
        yield* sql`
          UPDATE mesura_board_participants SET access = ${input.access} WHERE id = ${guest.id}
        `;
        return { credential: null };
      case "revoke":
        yield* sql`
          UPDATE mesura_board_participants
          SET revoked_at = ${yield* nowIso}, invite_hash = NULL, session_hash = NULL
          WHERE id = ${guest.id}
        `;
        return { credential: null };
    }
  });

  const share = Effect.fn("BoardStore.share")(function* (input: BoardShareInput) {
    const result = yield* sql.withTransaction(applyShare(input));
    yield* announce(input.boardId);
    return result;
  }, stored);

  const applyRedeem = Effect.fnUntraced(function* (input: BoardRedeemRequest) {
    yield* requireBoard(input.boardId).pipe(
      Effect.catchTags({ BoardError: () => fail("access-ended") }),
    );
    const inviteHash = yield* hash(input.credential);
    const now = yield* nowIso;
    const guest = (yield* participantRows(input.boardId)).find(
      (row) => row.role === "guest" && row.inviteHash === inviteHash,
    );
    if (!guest || guest.expiresAt === null || !isLive(guest, now))
      return yield* fail("access-ended");
    if (guest.sessionHash !== null) return yield* fail("link-used");
    const session = yield* newSecret;
    // Someone returning on a renewed link keeps the name their earlier work carries.
    yield* sql`
      UPDATE mesura_board_participants
      SET session_hash = ${yield* hash(session)}, name = ${guest.name ?? input.name}
      WHERE id = ${guest.id}
    `;
    return { session, expiresAt: DateTime.makeUnsafe(guest.expiresAt) };
  });

  const redeem = Effect.fn("BoardStore.redeem")(function* (input: BoardRedeemRequest) {
    const result = yield* sql.withTransaction(applyRedeem(input));
    yield* announce(input.boardId);
    return result;
  }, stored);

  const changesFor = Effect.fn("BoardStore.changesFor")(function* (caller: BoardCaller) {
    yield* resolveCaller(caller);
    const notice = { boardId: caller.boardId };
    const notices = Stream.unwrap(
      // Subscribed before the first notice, so a reader that loads on it misses nothing after.
      Effect.map(PubSub.subscribe(hub), (subscription) =>
        Stream.concat(Stream.make(notice), Stream.fromSubscription(subscription)),
      ),
    ).pipe(Stream.filter((change) => change.boardId === caller.boardId));
    // An expiry and a deleted project announce nothing, so access is also checked on a clock.
    const rechecks = Stream.tick(ACCESS_RECHECK_INTERVAL).pipe(Stream.map(() => null));
    return notices.pipe(
      Stream.merge(rechecks),
      Stream.mapEffect((change) =>
        resolveCaller(caller).pipe(
          Effect.match({
            onSuccess: () => ({ allowed: true, change }),
            onFailure: () => ({ allowed: false, change }),
          }),
        ),
      ),
      Stream.takeWhile(({ allowed }) => allowed),
      Stream.flatMap(({ change }) => (change === null ? Stream.empty : Stream.make(change))),
    );
  }, stored);

  return BoardStore.of({
    list,
    check,
    read,
    readVersion,
    readDraft,
    act,
    manage,
    share,
    redeem,
    changesFor,
  });
});

export const layer = Layer.effect(BoardStore, make);
