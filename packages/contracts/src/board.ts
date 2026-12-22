import * as Schema from "effect/Schema";

import { IsoDateTime, ProjectId, TrimmedNonEmptyString } from "./baseSchemas.ts";

/**
 * Mesura: boards, drawings two people review in turns (`docs/mesura/adr-012-boards.md`). A
 * published version never changes; what someone else says about it lives beside it.
 */
export const BOARD_TITLE_MAX_LENGTH = 120;
export const BOARD_NAME_MAX_LENGTH = 40;
export const BOARD_TEXT_MAX_LENGTH = 4_000;
export const BOARD_SCENE_MAX_ELEMENTS = 5_000;
/** The JSON size of one drawing. Boards keep no images, so real drawings stay far below it. */
export const BOARD_SCENE_MAX_CHARS = 1_000_000;
/** Every version, draft and mark of a board together, so nobody on it can fill the disk. */
export const BOARD_MAX_STORED_CHARS = 20_000_000;
/** Notes and replies together: every read of the board carries them. */
export const BOARD_MAX_TEXT_BYTES = 1_000_000;
export const BOARD_MAX_VERSIONS = 100;
export const BOARD_MAX_ANNOTATIONS = 1_000;
export const BOARD_MAX_REPLIES = 100;
export const BOARD_MAX_PARTICIPANTS = 20;
export const BOARD_REVIEW_MAX_COMMENTS = 100;
export const BOARD_INVITE_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export const BoardId = TrimmedNonEmptyString.pipe(Schema.brand("BoardId"));
export type BoardId = typeof BoardId.Type;
export const BoardVersionId = TrimmedNonEmptyString.pipe(Schema.brand("BoardVersionId"));
export type BoardVersionId = typeof BoardVersionId.Type;
export const BoardAnnotationId = TrimmedNonEmptyString.pipe(Schema.brand("BoardAnnotationId"));
export type BoardAnnotationId = typeof BoardAnnotationId.Type;
export const BoardParticipantId = TrimmedNonEmptyString.pipe(Schema.brand("BoardParticipantId"));
export type BoardParticipantId = typeof BoardParticipantId.Type;

/** Each level includes the one before it. The owner holds `contribute` and manages the board. */
export const BoardAccess = Schema.Literals(["view", "annotate", "contribute"]);
export type BoardAccess = typeof BoardAccess.Type;

// Names sit beside comments, so one may not carry line breaks or direction overrides.
const NAME_BREAKING_CHARACTER = /[\p{Cc}\p{Zl}\p{Zp}\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/u;
export const BoardParticipantName = TrimmedNonEmptyString.check(
  Schema.isMaxLength(BOARD_NAME_MAX_LENGTH),
  Schema.makeFilter((name) => !NAME_BREAKING_CHARACTER.test(name), {
    description: "a single line of text",
  }),
);
const BoardTitle = TrimmedNonEmptyString.check(Schema.isMaxLength(BOARD_TITLE_MAX_LENGTH));
const BoardText = TrimmedNonEmptyString.check(Schema.isMaxLength(BOARD_TEXT_MAX_LENGTH));

/** An Excalidraw element. The server rebuilds each one from an allowlist before storing it. */
export const BoardElement = Schema.Record(Schema.String, Schema.Unknown);
export type BoardElement = typeof BoardElement.Type;
const BoardElements = Schema.Array(BoardElement).check(
  Schema.isMaxLength(BOARD_SCENE_MAX_ELEMENTS),
);

/** Where a comment points: a spot in the drawing and, when it landed on one, the figure there. */
export const BoardAnchor = Schema.Struct({
  elementId: Schema.NullOr(Schema.String.check(Schema.isMaxLength(128))),
  x: Schema.Finite,
  y: Schema.Finite,
});
export type BoardAnchor = typeof BoardAnchor.Type;

export const BoardReviewComment = Schema.Struct({
  id: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
  text: BoardText,
  anchor: BoardAnchor,
});
export type BoardReviewComment = typeof BoardReviewComment.Type;

/**
 * Names one save of a draft. The client makes it up, unique, before sending: a save whose answer
 * was lost can be sent again, and a published draft's name never comes round again.
 */
export const BoardDraftRevision = TrimmedNonEmptyString.check(Schema.isMaxLength(64));

/**
 * What a participant has not shared yet: their next version, or their review of one version.
 * Only its author can read it.
 */
export const BoardDraftContent = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("version"),
    parentVersionId: Schema.NullOr(BoardVersionId),
    elements: BoardElements,
  }),
  Schema.Struct({
    kind: Schema.Literal("review"),
    versionId: BoardVersionId,
    marks: BoardElements,
    comments: Schema.Array(BoardReviewComment).check(Schema.isMaxLength(BOARD_REVIEW_MAX_COMMENTS)),
  }),
]);
export type BoardDraftContent = typeof BoardDraftContent.Type;

export const BoardDraft = Schema.Struct({
  revision: BoardDraftRevision,
  content: BoardDraftContent,
});
export type BoardDraft = typeof BoardDraft.Type;

/** A draft as the board view lists it: which one it is, without the drawing. */
export const BoardDraftSummary = Schema.Struct({
  /** Null for the next version; otherwise the version under review. */
  reviewOf: Schema.NullOr(BoardVersionId),
  revision: BoardDraftRevision,
  updatedAt: IsoDateTime,
});
export type BoardDraftSummary = typeof BoardDraftSummary.Type;

export const BoardParticipant = Schema.Struct({
  id: BoardParticipantId,
  /** Null until an invited person opens the link and says who they are. */
  name: Schema.NullOr(Schema.String),
  role: Schema.Literals(["owner", "guest"]),
  access: BoardAccess,
  status: Schema.Literals(["invited", "active", "revoked"]),
  /** When a guest's link and session stop working. Null for the owner. */
  expiresAt: Schema.NullOr(IsoDateTime),
});
export type BoardParticipant = typeof BoardParticipant.Type;

export const BoardVersion = Schema.Struct({
  id: BoardVersionId,
  /** The author's initial and a number, such as J1. Unique in the board. */
  label: Schema.String,
  authorId: BoardParticipantId,
  parentVersionId: Schema.NullOr(BoardVersionId),
  createdAt: IsoDateTime,
});
export type BoardVersion = typeof BoardVersion.Type;

export const BoardReply = Schema.Struct({
  id: Schema.String,
  authorId: BoardParticipantId,
  text: Schema.String,
  createdAt: IsoDateTime,
});
export type BoardReply = typeof BoardReply.Type;

export const BoardAnnotation = Schema.Struct({
  id: BoardAnnotationId,
  versionId: BoardVersionId,
  authorId: BoardParticipantId,
  /** Empty when the annotation is only a drawing. */
  text: Schema.String,
  anchor: BoardAnchor,
  /** How many elements the reviewer drew over the version. `BoardVersionScene` carries them. */
  markCount: Schema.Int,
  createdAt: IsoDateTime,
  resolvedBy: Schema.NullOr(BoardParticipantId),
  replies: Schema.Array(BoardReply),
});
export type BoardAnnotation = typeof BoardAnnotation.Type;

/** A version's drawing, and what every review sent so far drew over it. */
export const BoardVersionScene = Schema.Struct({
  elements: Schema.Array(BoardElement),
  marks: Schema.Array(BoardElement),
});
export type BoardVersionScene = typeof BoardVersionScene.Type;

export const BoardSummary = Schema.Struct({
  id: BoardId,
  projectId: ProjectId,
  title: Schema.String,
  updatedAt: IsoDateTime,
  versionCount: Schema.Int,
  openAnnotationCount: Schema.Int,
});
export type BoardSummary = typeof BoardSummary.Type;

export const BoardView = Schema.Struct({
  id: BoardId,
  title: Schema.String,
  /** The participant this view was read as. */
  me: BoardParticipant,
  participants: Schema.Array(BoardParticipant),
  versions: Schema.Array(BoardVersion),
  annotations: Schema.Array(BoardAnnotation),
  drafts: Schema.Array(BoardDraftSummary),
});
export type BoardView = typeof BoardView.Type;

/** What anyone on a board can do, each within their access. The author is never an input. */
export const BoardAction = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("draft.save"),
    content: BoardDraftContent,
    revision: BoardDraftRevision,
    /** The revision being replaced, or null to start a draft that must not exist yet. */
    expectedRevision: Schema.NullOr(BoardDraftRevision),
  }),
  Schema.Struct({ type: Schema.Literal("version.publish"), expectedRevision: BoardDraftRevision }),
  Schema.Struct({
    type: Schema.Literal("review.send"),
    versionId: BoardVersionId,
    expectedRevision: BoardDraftRevision,
  }),
  Schema.Struct({
    type: Schema.Literal("annotation.reply"),
    annotationId: BoardAnnotationId,
    text: BoardText,
  }),
  Schema.Struct({
    type: Schema.Literal("annotation.resolve"),
    annotationId: BoardAnnotationId,
    resolved: Schema.Boolean,
  }),
]);
export type BoardAction = typeof BoardAction.Type;

export const BoardActionResult = Schema.Struct({
  /** The new version, for `version.publish`. */
  versionId: Schema.NullOr(BoardVersionId),
});
export type BoardActionResult = typeof BoardActionResult.Type;

const BOARD_ERROR_MESSAGES = {
  "not-found": "This board, or something in it, no longer exists.",
  "access-ended": "This link has ended or is not valid.",
  "link-used": "This link was already opened in another browser.",
  "not-allowed": "Your access to this board does not allow that.",
  "draft-changed": "This draft changed somewhere else.",
  "too-large": "This drawing is too large.",
  "limit-reached": "This board reached its limit.",
  empty: "There is nothing to send yet.",
  storage: "The board could not be read or saved.",
} as const;

export class BoardError extends Schema.TaggedError<BoardError>()("BoardError", {
  reason: Schema.Literals([
    "not-found",
    "access-ended",
    "link-used",
    "not-allowed",
    "draft-changed",
    "too-large",
    "limit-reached",
    "empty",
    "storage",
  ]),
}) {
  override get message(): string {
    return BOARD_ERROR_MESSAGES[this.reason];
  }
}

export const BoardRef = Schema.Struct({ boardId: BoardId });
export const BoardListInput = Schema.Struct({ projectId: ProjectId });
export const BoardVersionRef = Schema.Struct({ boardId: BoardId, versionId: BoardVersionId });
export const BoardDraftRef = Schema.Struct({
  boardId: BoardId,
  reviewOf: Schema.NullOr(BoardVersionId),
});
export const BoardActInput = Schema.Struct({ boardId: BoardId, action: BoardAction });

export const BoardManageInput = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("create"),
    projectId: ProjectId,
    title: BoardTitle,
    ownerName: BoardParticipantName,
  }),
  Schema.Struct({ type: Schema.Literal("rename"), boardId: BoardId, title: BoardTitle }),
  Schema.Struct({ type: Schema.Literal("delete"), boardId: BoardId }),
]);
export type BoardManageInput = typeof BoardManageInput.Type;

/** Who else gets in. Apart from the rest because it hands out a credential. */
export const BoardShareInput = Schema.Union([
  Schema.Struct({ type: Schema.Literal("invite"), boardId: BoardId, access: BoardAccess }),
  /** A fresh link for someone already on the board; the old link and session stop working. */
  Schema.Struct({
    type: Schema.Literal("renew"),
    boardId: BoardId,
    participantId: BoardParticipantId,
  }),
  Schema.Struct({
    type: Schema.Literal("set-access"),
    boardId: BoardId,
    participantId: BoardParticipantId,
    access: BoardAccess,
  }),
  Schema.Struct({
    type: Schema.Literal("revoke"),
    boardId: BoardId,
    participantId: BoardParticipantId,
  }),
]);
export type BoardShareInput = typeof BoardShareInput.Type;

/** The credential is returned once, for `invite` and `renew`, and stored only as a hash. */
export const BoardShareResult = Schema.Struct({ credential: Schema.NullOr(Schema.String) });

export const BoardChange = Schema.Struct({ boardId: BoardId });

/** The page a board invitation opens, and the routes behind it. */
export const BOARD_PAGE_PATH = "/board";
export const BOARD_GUEST_ROUTE_PREFIX = "/api/board-guest";
export const BOARD_GUEST_PARAM = "board";
/** One session cookie per board, so a guest of two boards on a host keeps both. */
export const boardGuestCookieName = (boardId: string) => `mesura_board_${boardId}`;

export const BoardRedeemRequest = Schema.Struct({
  boardId: BoardId,
  credential: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
  name: BoardParticipantName,
});
export type BoardRedeemRequest = typeof BoardRedeemRequest.Type;
