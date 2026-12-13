import type { HistoryLocation, RouterHistory } from "@tanstack/react-router";

/**
 * Runs `onLeave` once, when the history moves off `pathname` after being on it. Moves made before
 * it gets there do not count, so a watch can start ahead of the navigation it guards. `pathname`
 * is the router's, as `buildLocation` gives it: a raw history location keeps a base path and
 * encoded params, so each one is read through the router before it is compared.
 */
export function onLeavingPath(
  router: {
    readonly history: RouterHistory;
    readonly parseLocation: (location: HistoryLocation) => { readonly pathname: string };
  },
  pathname: string,
  onLeave: () => void,
): () => void {
  const isOnPath = (location: HistoryLocation) =>
    router.parseLocation(location).pathname === pathname;
  let arrived = isOnPath(router.history.location);
  const unsubscribe = router.history.subscribe(({ location }) => {
    if (isOnPath(location)) {
      arrived = true;
      return;
    }
    if (!arrived) return;
    unsubscribe();
    onLeave();
  });
  return unsubscribe;
}
