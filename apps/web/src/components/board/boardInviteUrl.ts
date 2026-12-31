import { BOARD_GUEST_PARAM, BOARD_PAGE_PATH } from "@t3tools/contracts/board";

import { isLoopbackHostname } from "~/environments/primary/target";

export interface BoardInviteUrl {
  readonly url: string;
  /** The address names this computer only, so nobody else can open it. */
  readonly localOnly: boolean;
}

/** The credential travels in the fragment, which browsers never send to a server. */
export function boardInviteUrl(
  baseUrl: string,
  boardId: string,
  credential: string,
): BoardInviteUrl {
  const url = new URL(BOARD_PAGE_PATH, baseUrl);
  url.searchParams.set(BOARD_GUEST_PARAM, boardId);
  url.hash = encodeURIComponent(credential);
  return { url: url.href, localOnly: isLoopbackHostname(url.hostname) };
}
