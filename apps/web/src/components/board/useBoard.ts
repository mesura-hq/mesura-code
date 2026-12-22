import type { BoardElement, BoardVersionId, BoardView } from "@t3tools/contracts";
import { useEffect, useState } from "react";

import { useStableCallback } from "~/hooks/useStableCallback";

import { type BoardClient, boardFailureOf } from "./boardClient";

export interface BoardState {
  readonly view: BoardView | null;
  readonly error: unknown;
}

/** The board, read again after every change someone else makes and every reconnection. */
export function useBoard(
  client: BoardClient,
): BoardState & { readonly refresh: () => Promise<void> } {
  const [state, setState] = useState<BoardState>({ view: null, error: null });
  const refresh = useStableCallback(async () => {
    try {
      const view = await client.view();
      setState({ view, error: null });
    } catch (error) {
      // Losing the network keeps the board on screen; losing access does not.
      const lost = ["access-ended", "not-found"].includes(boardFailureOf(error));
      setState((current) => ({ view: lost ? null : current.view, error }));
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
  | { readonly status: "failed"; readonly error: unknown };

/** Runs `load` once per `key` and ignores an answer that arrives after the key moved on. */
export function useLoaded<A>(key: string, load: () => Promise<A>): Loaded<A> {
  const [result, setResult] = useState<{ readonly key: string; readonly loaded: Loaded<A> }>({
    key: "",
    loaded: { status: "loading" },
  });
  const run = useStableCallback(load);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches the drawing the key names and drops a late answer
  useEffect(() => {
    let current = true;
    run().then(
      (value) => {
        if (current) setResult({ key, loaded: { status: "ready", value } });
      },
      (error: unknown) => {
        if (current) setResult({ key, loaded: { status: "failed", error } });
      },
    );
    return () => {
      current = false;
    };
  }, [key, run]);
  return result.key === key ? result.loaded : { status: "loading" };
}

/** Versions never change, so each is fetched once per open board. */
export function createVersionCache(client: BoardClient) {
  const versions = new Map<BoardVersionId, Promise<ReadonlyArray<BoardElement>>>();
  return (id: BoardVersionId): Promise<ReadonlyArray<BoardElement>> => {
    const known = versions.get(id);
    if (known) return known;
    const loading = client.version(id);
    versions.set(id, loading);
    loading.catch(() => versions.delete(id));
    return loading;
  };
}
