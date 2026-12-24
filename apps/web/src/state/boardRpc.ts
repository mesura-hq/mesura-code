import { subscribe } from "@t3tools/client-runtime/rpc";
import {
  type AtomCommand,
  createEnvironmentRpcCommand,
  followStreamInEnvironment,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { BoardError, BoardId } from "@t3tools/contracts/board";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { type BoardClient, BoardClientError } from "~/components/board/boardClient";
import { appAtomRegistry } from "~/rpc/atomRegistry";

import { connectionAtomRuntime } from "../connection/runtime";

/** Mesura: the owner's side of boards, over the environment connection. */
const listBoards = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:boards:list",
  tag: WS_METHODS.boardsList,
});
const readBoard = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:boards:read",
  tag: WS_METHODS.boardsRead,
});
const readVersion = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:boards:read-version",
  tag: WS_METHODS.boardsReadVersion,
});
const readDraft = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:boards:read-draft",
  tag: WS_METHODS.boardsReadDraft,
});
const act = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:boards:act",
  tag: WS_METHODS.boardsAct,
});
const manage = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:boards:manage",
  tag: WS_METHODS.boardsManage,
});
const share = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:boards:share",
  tag: WS_METHODS.boardsShare,
});

export const boardsActPermissionAtom = act.permissionAtom;
export const boardsManagePermissionAtom = manage.permissionAtom;
export const boardsSharePermissionAtom = share.permissionAtom;

const isBoardError = Schema.is(BoardError);

async function run<W, A, E>(command: AtomCommand<W, A, E>, value: W): Promise<A> {
  const result = await runAtomCommand(appAtomRegistry, command, value, { reportFailure: false });
  if (result._tag === "Success") return result.value;
  const cause = squashAtomCommandFailure(result);
  throw new BoardClientError({
    reason: isBoardError(cause) ? cause.reason : "unreachable",
    cause,
  });
}

// Counted, because equal notices would otherwise read as one unchanged value.
const boardChanges = Atom.family((key: string) => {
  const [environmentId, boardId] = JSON.parse(key) as [EnvironmentId, string];
  return connectionAtomRuntime
    .atom(
      followStreamInEnvironment(
        environmentId,
        subscribe(WS_METHODS.subscribeBoard, { boardId: BoardId.make(boardId) }),
      ).pipe(
        Stream.zipWithIndex,
        Stream.map(([, index]) => index),
      ),
    )
    .pipe(Atom.withLabel(`environment-data:boards:changes:${key}`));
});

export const createOwnerBoardClient = (
  environmentId: EnvironmentId,
  boardId: BoardId,
): BoardClient => ({
  view: () => run(readBoard, { environmentId, input: { boardId } }),
  version: (versionId) => run(readVersion, { environmentId, input: { boardId, versionId } }),
  draft: (reviewOf) => run(readDraft, { environmentId, input: { boardId, reviewOf } }),
  act: (action) => run(act, { environmentId, input: { boardId, action } }),
  subscribe: (onChange, onEnded) =>
    appAtomRegistry.subscribe(
      boardChanges(JSON.stringify([environmentId, boardId])),
      (result) => {
        if (AsyncResult.isSuccess(result)) onChange();
        else if (AsyncResult.isFailure(result)) onEnded();
      },
      { immediate: true },
    ),
});

type InputOf<Command> =
  Command extends AtomCommand<infer W, infer _A, infer _E>
    ? W extends { readonly input: infer Input }
      ? Input
      : never
    : never;

export const boardsOf = (environmentId: EnvironmentId) => ({
  list: (input: InputOf<typeof listBoards>) => run(listBoards, { environmentId, input }),
  manage: (input: InputOf<typeof manage>) => run(manage, { environmentId, input }),
  share: (input: InputOf<typeof share>) => run(share, { environmentId, input }),
});
