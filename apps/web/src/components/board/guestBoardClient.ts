import {
  BOARD_GUEST_PARAM,
  BOARD_GUEST_ROUTE_PREFIX,
  BoardActionResult,
  BoardDraft,
  BoardElement,
  type BoardRedeemRequest,
  BoardView,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { type BoardClient, BoardClientError, isBoardFailure } from "./boardClient";

const decodeView = Schema.decodeUnknownSync(Schema.toCodecJson(BoardView));
const decodeElements = Schema.decodeUnknownSync(Schema.toCodecJson(Schema.Array(BoardElement)));
const decodeDraft = Schema.decodeUnknownSync(Schema.toCodecJson(Schema.NullOr(BoardDraft)));
const decodeResult = Schema.decodeUnknownSync(Schema.toCodecJson(BoardActionResult));
const decodeFailure = Schema.decodeUnknownOption(Schema.Struct({ reason: Schema.String }));

async function request(path: string, body?: unknown): Promise<unknown> {
  let response: Response;
  try {
    response = await fetch(
      `${BOARD_GUEST_ROUTE_PREFIX}/${path}`,
      body === undefined
        ? undefined
        : {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          },
    );
  } catch (cause) {
    throw new BoardClientError({ reason: "unreachable", cause });
  }
  const json: unknown = await response.json().catch(() => null);
  if (response.ok) return json;
  const failure = decodeFailure(json);
  throw new BoardClientError({
    reason:
      failure._tag === "Some" && isBoardFailure(failure.value.reason)
        ? failure.value.reason
        : "unreachable",
  });
}

export const redeemBoardInvite = async (input: BoardRedeemRequest): Promise<void> => {
  await request("redeem", input);
};

/** The board this browser joined; its session is an HTTP-only cookie the server set. */
export function createGuestBoardClient(boardId: string): BoardClient {
  const query = (params: Record<string, string> = {}) =>
    new URLSearchParams({ [BOARD_GUEST_PARAM]: boardId, ...params }).toString();
  return {
    view: async () => decodeView(await request(`view?${query()}`)),
    version: async (version) => decodeElements(await request(`version?${query({ version })}`)),
    draft: async (reviewOf) =>
      decodeDraft(await request(`draft?${query(reviewOf === null ? {} : { review: reviewOf })}`)),
    act: async (action) => decodeResult(await request(`act?${query()}`, action)),
    subscribe: (onChange, onEnded) => {
      const source = new EventSource(`${BOARD_GUEST_ROUTE_PREFIX}/stream?${query()}`);
      source.addEventListener("message", onChange);
      // Network drops reconnect on their own; only a refused request closes the source for good.
      source.addEventListener("error", () => {
        if (source.readyState === EventSource.CLOSED) onEnded();
      });
      return () => source.close();
    },
  };
}
