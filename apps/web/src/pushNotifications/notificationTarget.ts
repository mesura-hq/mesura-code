import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";

import { openAgentSearch } from "../components/searches/agentSearchNotification";
import { resolveThreadOpenRoute } from "../lib/sideChatPane";
import type { AppRouter } from "../router";
import { readThreadShell, waitForThreadShell } from "../state/entities";
import { buildThreadRouteParams, isThreadRoutePathname } from "../threadRoutes";
import { listenForPushOpen, threadRoutePath } from "./pushRegistration";

/**
 * Mesura: where a tapped thread notification leads, for both the page
 * notification's own click and the push worker's `mesura-push-open` message.
 * An agent search opens in its popup, which also handles archived results,
 * rather than on the thread route.
 */
export interface NotificationTarget {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly agentSearch: boolean;
}

/** `push-sw.js` also sets it, to `notification`, on the URL of a window it opens for a tap. */
const OPEN_PARAM = "open";
const AGENT_SEARCH_VALUE = "agent-search";
/** How long a tapped thread may take to load on a cold start before its own route stays. */
const THREAD_LOAD_TIMEOUT_MS = 60_000;

/** The URL path a worker notification carries: the thread route, marked for a search. */
export function notificationTargetPath(target: NotificationTarget): string {
  const path = threadRoutePath(target.environmentId, target.threadId);
  return target.agentSearch ? `${path}?${OPEN_PARAM}=${AGENT_SEARCH_VALUE}` : path;
}

/** The target a thread route path names, or null for any other path. */
export function parseNotificationTargetPath(path: string): NotificationTarget | null {
  const url = new URL(path, "https://notification-target.invalid");
  const segments = url.pathname.split("/").slice(1);
  if (segments.length !== 2 || segments.some((segment) => segment.length === 0)) return null;
  try {
    const [environmentId, threadId] = segments.map((segment) => decodeURIComponent(segment));
    return {
      environmentId: EnvironmentId.make(environmentId!),
      threadId: ThreadId.make(threadId!),
      agentSearch: url.searchParams.get(OPEN_PARAM) === AGENT_SEARCH_VALUE,
    };
  } catch {
    return null;
  }
}

export function openNotificationTarget(
  target: NotificationTarget,
  openThread: (threadRef: ScopedThreadRef) => void,
): void {
  const threadRef = scopeThreadRef(target.environmentId, target.threadId);
  if (target.agentSearch) openAgentSearch(threadRef);
  else openThread(threadRef);
}

/**
 * Opens a tapped thread where its toast does: a side chat as a tab of its parent. Returns the
 * cancel for a thread that is not loaded yet, whose move to the parent is still pending.
 */
function openTappedThread(router: AppRouter, threadRef: ScopedThreadRef): () => void {
  const isShown = () => isThreadRoutePathname(router.latestLocation.pathname, threadRef);
  const show = (thread: ReturnType<typeof readThreadShell>) => {
    const route = resolveThreadOpenRoute(threadRef, thread, false);
    if (route === threadRef && isShown()) return;
    void router.navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(route),
      replace: isShown(),
    });
  };
  const thread = readThreadShell(threadRef);
  show(thread);
  if (thread !== null) return () => {};
  // Not loaded yet, so it could be a side chat. Move it unless the user went elsewhere meanwhile,
  // even if they came back: that entry is theirs, not the tap's.
  let cancelled = false;
  const cancel = () => {
    cancelled = true;
    stopWatching();
  };
  const stopWatching = router.history.subscribe(({ location }) => {
    if (!isThreadRoutePathname(location.pathname, threadRef)) cancel();
  });
  void waitForThreadShell(threadRef, THREAD_LOAD_TIMEOUT_MS).then((loaded) => {
    if (cancelled) return;
    stopWatching();
    if (loaded && isShown()) show(readThreadShell(threadRef));
  });
  return cancel;
}

/** Opens what the push worker asks this window to open; returns the cleanup. */
export function openPushTargets(router: AppRouter): () => void {
  let cancelPending = () => {};
  const openThread = (threadRef: ScopedThreadRef) => {
    cancelPending();
    cancelPending = openTappedThread(router, threadRef);
  };
  // A tap with no window open loads the target's URL. A reload or a link does not carry the
  // parameter: a side chat the user opened in the main view stays there.
  const { href } = router.state.location;
  const initial = parseNotificationTargetPath(href);
  if (initial && new URL(href, window.location.origin).searchParams.has(OPEN_PARAM)) {
    openNotificationTarget(initial, openThread);
  }
  const stopListening = listenForPushOpen((path) => {
    const target = parseNotificationTargetPath(path);
    if (target === null) void router.navigate({ href: path });
    else openNotificationTarget(target, openThread);
  });
  return () => {
    stopListening();
    cancelPending();
  };
}
