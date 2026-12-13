import type { RouterHistory } from "@tanstack/react-router";

/** Runs `onLeave` once, when the history moves off the path it is on now. */
export function onLeavingCurrentPath(history: RouterHistory, onLeave: () => void): () => void {
  const { pathname } = history.location;
  const unsubscribe = history.subscribe(({ location }) => {
    if (location.pathname === pathname) return;
    unsubscribe();
    onLeave();
  });
  return unsubscribe;
}
