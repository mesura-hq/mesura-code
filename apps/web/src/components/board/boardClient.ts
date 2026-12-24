import {
  type BoardAction,
  type BoardActionResult,
  type BoardDraft,
  BoardError,
  type BoardVersionId,
  type BoardVersionScene,
  type BoardView,
} from "@t3tools/contracts/board";
import * as Schema from "effect/Schema";
import { msg, mSource } from "gt-react";

import type { MessageResolver } from "~/i18n/messages";

/**
 * Mesura: a board as its screen uses it. The owner's runs over the environment connection and a
 * guest's over the guest routes; both reject with `BoardClientError`.
 */
export interface BoardClient {
  readonly view: () => Promise<BoardView>;
  readonly version: (versionId: BoardVersionId) => Promise<BoardVersionScene>;
  readonly draft: (reviewOf: BoardVersionId | null) => Promise<BoardDraft | null>;
  readonly act: (action: BoardAction) => Promise<BoardActionResult>;
  /** Calls `onChange` once connected, after every reconnection and on every change. */
  readonly subscribe: (onChange: () => void, onEnded: () => void) => () => void;
}

export type BoardFailure = BoardError["reason"] | "unreachable";

const FAILURE_TEXT = {
  "not-found": msg("This board, or something in it, no longer exists."),
  "access-ended": msg("This link has ended or is not valid."),
  "link-used": msg("This link was already opened in another browser."),
  "not-allowed": msg("Your access to this board does not allow that."),
  "draft-changed": msg("This draft changed on another device."),
  "too-large": msg("This drawing is too large."),
  "limit-reached": msg("This board reached its limit."),
  empty: msg("There is nothing to send yet."),
  storage: msg("The board could not be read or saved."),
  unreachable: msg("Could not reach the server."),
} as const satisfies Record<BoardFailure, string>;

export class BoardClientError extends Schema.TaggedError<BoardClientError>()("BoardClientError", {
  reason: Schema.Literals([...BoardError.fields.reason.literals, "unreachable"]),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return mSource(FAILURE_TEXT[this.reason]);
  }
}

const isBoardClientError = Schema.is(BoardClientError);

export const isBoardFailure = (reason: unknown): reason is BoardFailure =>
  typeof reason === "string" && Object.hasOwn(FAILURE_TEXT, reason);

export const boardFailureOf = (error: unknown): BoardFailure =>
  isBoardClientError(error) ? error.reason : "unreachable";

export const boardFailureText = (error: unknown, resolve: MessageResolver): string =>
  resolve(FAILURE_TEXT[boardFailureOf(error)]);
