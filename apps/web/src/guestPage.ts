import { BOARD_PAGE_PATH } from "@t3tools/contracts/board";

/** The page a guest link opens. It shows one shared thread to a browser with no T3 session. */
export const GUEST_PAGE_PATH = "/guest";

/** Pages for a browser with no session here: a shared thread, and this fork's shared board. */
const SESSIONLESS_PAGE_PATHS: ReadonlyArray<string> = [GUEST_PAGE_PATH, BOARD_PAGE_PATH];

export const isGuestPagePath = (pathname: string): boolean =>
  SESSIONLESS_PAGE_PATHS.includes(pathname);

export function isGuestPage(): boolean {
  return isGuestPagePath(window.location.pathname);
}
