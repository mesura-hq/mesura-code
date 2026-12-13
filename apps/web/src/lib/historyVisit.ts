import type { RouterHistory } from "@tanstack/react-router";

/**
 * Runs `onLeave` once, when the history moves off `pathname` after being on it. Moves made before
 * it gets there do not count, so a watch can start ahead of the navigation it guards.
 */
export function onLeavingPath(
  history: RouterHistory,
  pathname: string,
  onLeave: () => void,
): () => void {
  let arrived = history.location.pathname === pathname;
  const unsubscribe = history.subscribe(({ location }) => {
    if (location.pathname === pathname) {
      arrived = true;
      return;
    }
    if (!arrived) return;
    unsubscribe();
    onLeave();
  });
  return unsubscribe;
}
