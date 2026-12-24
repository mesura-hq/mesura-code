import type { BoardVersionId, BoardVersionScene, BoardView } from "@t3tools/contracts/board";
import { useEffect, useRef, useState } from "react";

import { useStableCallback } from "~/hooks/useStableCallback";

import { type BoardClient, boardFailureOf } from "./boardClient";

export interface BoardState {
  readonly view: BoardView | null;
  readonly error: unknown;
  /** Whether it was ever on screen, which tells a link that ended from one never opened here. */
  readonly opened: boolean;
}

const lostAccess = (error: unknown) =>
  ["access-ended", "not-found"].includes(boardFailureOf(error));

/**
 * The board, read again after every change someone else makes and every reconnection. Reads can
 * answer out of order, so an older one never replaces a newer one. Lost access is final for a
 * client; joining again needs a new one, and `client` must not change while this is mounted.
 */
export function useBoard(
  client: BoardClient,
): BoardState & { readonly refresh: () => Promise<void> } {
  const [state, setState] = useState<BoardState>({ view: null, error: null, opened: false });
  const reads = useRef({ started: 0, shown: 0, ended: false });
  const refresh = useStableCallback(async () => {
    if (reads.current.ended) return;
    const read = (reads.current.started += 1);
    const isStale = () => reads.current.ended || read < reads.current.shown;
    try {
      const view = await client.view();
      if (isStale()) return;
      reads.current.shown = read;
      setState({ view, error: null, opened: true });
    } catch (error) {
      const lost = lostAccess(error);
      if (!lost && isStale()) return;
      if (lost) reads.current.ended = true;
      // Losing the network keeps the board on screen; losing access does not.
      setState((current) => ({ ...current, view: lost ? null : current.view, error }));
    }
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- follows the board's change stream and closes it on unmount
  useEffect(
    () =>
      client.subscribe(
        () => void refresh(),
        () => void refresh(),
      ),
    [client, refresh],
  );
  return { ...state, refresh };
}

export type Loaded<A> =
  | { readonly status: "loading" }
  | { readonly status: "ready"; readonly value: A }
  | { readonly status: "failed"; readonly error: unknown; readonly retry: () => void };

/** Runs `load` once per `key` and ignores an answer that arrives after the key moved on. */
export function useLoaded<A>(key: string, load: () => Promise<A>): Loaded<A> {
  const [attempts, setAttempts] = useState(0);
  const attempt = `${attempts}:${key}`;
  const [result, setResult] = useState<{ readonly attempt: string; readonly loaded: Loaded<A> }>({
    attempt: "",
    loaded: { status: "loading" },
  });
  const run = useStableCallback(load);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches the drawing the key names and drops a late answer
  useEffect(() => {
    let current = true;
    run().then(
      (value) => {
        if (current) setResult({ attempt, loaded: { status: "ready", value } });
      },
      (error: unknown) => {
        const retry = () => setAttempts((count) => count + 1);
        if (current) setResult({ attempt, loaded: { status: "failed", error, retry } });
      },
    );
    return () => {
      current = false;
    };
  }, [attempt, run]);
  return result.attempt === attempt ? result.loaded : { status: "loading" };
}

/**
 * A version's drawing never changes, but reviews keep adding marks over it. So each version is
 * fetched once, and again only for someone who needs more marks than that copy has.
 */
export function createVersionCache(client: BoardClient) {
  const versions = new Map<
    BoardVersionId,
    { readonly markCount: number; readonly scene: Promise<BoardVersionScene> }
  >();
  return (id: BoardVersionId, markCount = 0): Promise<BoardVersionScene> => {
    const known = versions.get(id);
    if (known && known.markCount >= markCount) return known.scene;
    const loading = { markCount, scene: client.version(id) };
    versions.set(id, loading);
    loading.scene.catch(() => {
      if (versions.get(id) === loading) versions.delete(id);
    });
    return loading.scene;
  };
}
