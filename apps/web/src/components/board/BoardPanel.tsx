import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import {
  BOARD_NAME_MAX_LENGTH,
  BOARD_TITLE_MAX_LENGTH,
  type BoardId,
  type BoardSummary,
  type BoardVersion,
  type BoardVersionScene,
  type BoardView,
} from "@t3tools/contracts/board";
import * as Schema from "effect/Schema";
import { plural, part, T, useGT, useMessages } from "gt-react";
import {
  ArrowLeftIcon,
  EllipsisIcon,
  MessageSquareShareIcon,
  PlusIcon,
  UserPlusIcon,
} from "lucide-react";
import { useRef, useState, type FormEvent } from "react";

import { useLocalStorage } from "~/hooks/useLocalStorage";
import {
  boardsActPermissionAtom,
  boardsManagePermissionAtom,
  boardsOf,
  boardsSharePermissionAtom,
  createOwnerBoardClient,
} from "~/state/boardRpc";

import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Spinner } from "../ui/spinner";
import { boardFailureText } from "./boardClient";
import { BoardFailureNotice } from "./BoardFailureNotice";
import { BoardShareDialog } from "./BoardShareDialog";
import { BoardWorkspace, type BoardWorkspaceHandle } from "./BoardWorkspace";
import { useBoard, useLoaded } from "./useBoard";

const OWNER_NAME_KEY = "mesura:board-owner-name";
const openBoardKey = (projectId: ProjectId) => `mesura:open-board:${projectId}`;

/** The right panel's Boards surface: the project's boards, or the one that is open. */
export default function BoardPanel({
  environmentId,
  projectId,
  onAttachFile,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  /** Adds a file to the thread's message, where the thread takes one. */
  readonly onAttachFile?: ((readFile: () => Promise<File>) => Promise<void>) | undefined;
}) {
  const [openBoardId, setOpenBoardId] = useLocalStorage<string, string>(
    openBoardKey(projectId),
    "",
    Schema.String,
  );
  return openBoardId === "" ? (
    <BoardList
      environmentId={environmentId}
      projectId={projectId}
      onOpen={(boardId) => setOpenBoardId(boardId)}
    />
  ) : (
    <OpenBoard
      key={openBoardId}
      environmentId={environmentId}
      boardId={openBoardId as BoardId}
      onAttachFile={onAttachFile}
      onClose={() => setOpenBoardId("")}
    />
  );
}

function BoardList({
  environmentId,
  projectId,
  onOpen,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly onOpen: (boardId: BoardId) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const canManage = useAtomValue(boardsManagePermissionAtom(environmentId));
  const loaded = useLoaded(projectId, () => boardsOf(environmentId).list({ projectId }));
  const [ownerName, setOwnerName] = useLocalStorage(OWNER_NAME_KEY, "", Schema.String);
  const [title, setTitle] = useState("");
  const [failure, setFailure] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const create = async (event: FormEvent) => {
    event.preventDefault();
    if (title.trim() === "" || ownerName.trim() === "" || creating) return;
    setCreating(true);
    setFailure(null);
    try {
      const boardId = await boardsOf(environmentId).manage({
        type: "create",
        projectId,
        title: title.trim(),
        ownerName: ownerName.trim(),
      });
      if (boardId) onOpen(boardId);
    } catch (error) {
      setFailure(boardFailureText(error, messages));
      setCreating(false);
    }
  };
  return (
    <div className="flex h-full flex-col gap-6 overflow-y-auto p-4" data-pane-entry>
      {canManage ? (
        <form className="flex max-w-md flex-col gap-3" onSubmit={(event) => void create(event)}>
          <h2 className="font-medium text-base">
            <T>New board</T>
          </h2>
          <label className="flex flex-col gap-1.5 text-sm">
            {gt`What it is about`}
            <Input
              value={title}
              maxLength={BOARD_TITLE_MAX_LENGTH}
              onChange={(event) => setTitle(event.target.value)}
            />
          </label>
          <label className="flex flex-col gap-1.5 text-sm">
            {gt`Your name, as others see it`}
            <Input
              value={ownerName}
              autoComplete="name"
              maxLength={BOARD_NAME_MAX_LENGTH}
              onChange={(event) => setOwnerName(event.target.value)}
            />
          </label>
          {failure ? (
            <p role="alert" className="text-destructive text-sm">
              {failure}
            </p>
          ) : null}
          <div>
            <Button
              type="submit"
              size="sm"
              disabled={creating || title.trim() === "" || ownerName.trim() === ""}
            >
              <PlusIcon />
              <T>Create board</T>
            </Button>
          </div>
        </form>
      ) : null}
      {loaded.status === "loading" ? (
        <Spinner />
      ) : loaded.status === "failed" ? (
        <BoardFailureNotice error={loaded.error} onRetry={loaded.retry} />
      ) : loaded.value.length === 0 ? (
        <p className="max-w-md text-muted-foreground text-sm">
          <T>
            A board is a drawing you review in turns. Publish a version, send someone a link, and
            they add notes or draw their own version.
          </T>
        </p>
      ) : (
        <ul className="-mx-2 flex flex-col">
          {loaded.value.map((board) => (
            <BoardRow key={board.id} board={board} onOpen={() => onOpen(board.id)} />
          ))}
        </ul>
      )}
    </div>
  );
}

function BoardRow({
  board,
  onOpen,
}: {
  readonly board: BoardSummary;
  readonly onOpen: () => void;
}) {
  const gt = useGT();
  const versions = gt`${plural({ count: board.versionCount }, { one: part`${{ count: board.versionCount }} version`, other: part`${{ count: board.versionCount }} versions` })}`;
  const notes = gt`${plural({ count: board.openAnnotationCount }, { one: part`${{ count: board.openAnnotationCount }} open note`, other: part`${{ count: board.openAnnotationCount }} open notes` })}`;
  return (
    <li>
      <button
        type="button"
        onClick={onOpen}
        className="flex w-full cursor-pointer flex-col gap-0.5 rounded-md px-2 py-2 text-left outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
      >
        <span className="truncate text-sm">{board.title}</span>
        <span className="text-muted-foreground text-xs">
          {board.openAnnotationCount > 0 ? `${versions} · ${notes}` : versions}
        </span>
      </button>
    </li>
  );
}

/**
 * Both files at the click: each claims the message that is open right now. The notes need no
 * drawing, so they arrive even when the picture cannot be made.
 */
async function addVersionToMessage(
  attachFile: (readFile: () => Promise<File>) => Promise<void>,
  view: BoardView,
  version: BoardVersion,
  readScene: () => Promise<BoardVersionScene>,
): Promise<void> {
  const files = import("./boardExport");
  await Promise.all([
    attachFile(async () => {
      const [{ exportBoardImage }, scene] = await Promise.all([files, readScene()]);
      return exportBoardImage(view, version, scene);
    }),
    attachFile(async () => (await files).boardNotesFile(view, version)),
  ]);
}

function OpenBoard({
  environmentId,
  boardId,
  onAttachFile,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly boardId: BoardId;
  readonly onAttachFile?: ((readFile: () => Promise<File>) => Promise<void>) | undefined;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const [client] = useState(() => createOwnerBoardClient(environmentId, boardId));
  const { view: ownerView, error, refresh } = useBoard(client);
  // A session that may only read this environment gets the owner's board without its actions.
  const canAct = useAtomValue(boardsActPermissionAtom(environmentId));
  const view: BoardView | null =
    ownerView && !canAct ? { ...ownerView, me: { ...ownerView.me, access: "view" } } : ownerView;
  const canShare = useAtomValue(boardsSharePermissionAtom(environmentId));
  const canManage = useAtomValue(boardsManagePermissionAtom(environmentId));
  const workspaceRef = useRef<BoardWorkspaceHandle>(null);
  const [dialog, setDialog] = useState<"share" | "rename" | "delete" | null>(null);
  const leave = async () => {
    if ((await workspaceRef.current?.settle()) ?? true) onClose();
  };
  return (
    <div className="flex h-full min-h-0 flex-col">
      <header className="flex h-11 shrink-0 items-center gap-1 border-b px-2">
        <Button
          size="icon-sm"
          variant="ghost-muted"
          aria-label={gt`All boards`}
          onClick={() => void leave()}
        >
          <ArrowLeftIcon />
        </Button>
        <h2 className="min-w-0 flex-1 truncate font-medium text-sm">{view?.title}</h2>
        {view ? (
          <Button size="sm" variant="ghost" onClick={() => setDialog("share")}>
            <UserPlusIcon />
            <T context="verb, invite someone to a board">Share</T>
          </Button>
        ) : null}
        {view && canManage ? (
          <Menu>
            <MenuTrigger
              render={
                <Button size="icon-sm" variant="ghost-muted" aria-label={gt`Board options`} />
              }
            >
              <EllipsisIcon />
            </MenuTrigger>
            <MenuPopup align="end">
              <MenuItem onClick={() => setDialog("rename")}>
                <T>Rename board</T>
              </MenuItem>
              <MenuItem variant="destructive" onClick={() => setDialog("delete")}>
                <T>Delete board</T>
              </MenuItem>
            </MenuPopup>
          </Menu>
        ) : null}
      </header>
      {view ? (
        <BoardWorkspace
          boardClient={client}
          view={view}
          refresh={refresh}
          handleRef={workspaceRef}
          versionAction={
            onAttachFile
              ? {
                  label: gt`Add to message`,
                  icon: <MessageSquareShareIcon />,
                  run: async (current, version, readScene) => {
                    await addVersionToMessage(onAttachFile, current, version, readScene);
                  },
                }
              : undefined
          }
        />
      ) : error ? (
        <BoardFailureNotice error={error} onRetry={() => void refresh()} />
      ) : (
        <div className="flex flex-1 items-center justify-center">
          <Spinner />
        </div>
      )}
      {view && dialog === "share" ? (
        <BoardShareDialog
          environmentId={environmentId}
          view={view}
          canShare={canShare}
          onChanged={refresh}
          onClose={() => setDialog(null)}
        />
      ) : null}
      {view && (dialog === "rename" || dialog === "delete") ? (
        <ManageDialog
          key={dialog}
          kind={dialog}
          environmentId={environmentId}
          view={view}
          onDone={async () => {
            setDialog(null);
            if (dialog === "delete") onClose();
            else await refresh();
          }}
          onClose={() => setDialog(null)}
        />
      ) : null}
    </div>
  );
}

function ManageDialog({
  kind,
  environmentId,
  view,
  onDone,
  onClose,
}: {
  readonly kind: "rename" | "delete";
  readonly environmentId: EnvironmentId;
  readonly view: BoardView;
  readonly onDone: () => Promise<void>;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const [title, setTitle] = useState(view.title);
  const [failure, setFailure] = useState<string | null>(null);
  const confirm = async () => {
    try {
      await boardsOf(environmentId).manage(
        kind === "delete"
          ? { type: "delete", boardId: view.id }
          : { type: "rename", boardId: view.id, title: title.trim() },
      );
      await onDone();
    } catch (error) {
      setFailure(boardFailureText(error, messages));
    }
  };
  return (
    <AlertDialog open onOpenChange={(open) => !open && onClose()}>
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {kind === "delete" ? gt`Delete “${{ title: view.title }}”?` : gt`Rename board`}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {kind === "delete"
              ? gt`Every version, note and draft goes with it, for everyone. This cannot be undone.`
              : gt`Everyone on the board sees the new name.`}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {kind === "rename" ? (
          <div className="px-6 pb-4">
            <Input
              autoFocus
              aria-label={gt`Board name`}
              value={title}
              maxLength={BOARD_TITLE_MAX_LENGTH}
              onChange={(event) => setTitle(event.target.value)}
            />
          </div>
        ) : null}
        {failure ? (
          <p role="alert" className="px-6 pb-4 text-destructive text-sm">
            {failure}
          </p>
        ) : null}
        <AlertDialogFooter>
          <AlertDialogClose render={<Button variant="outline" />}>
            <T>Cancel</T>
          </AlertDialogClose>
          <Button
            variant={kind === "delete" ? "destructive" : "default"}
            disabled={title.trim() === ""}
            onClick={() => void confirm()}
          >
            {kind === "delete" ? gt`Delete board` : gt({ context: "verb" })`Rename`}
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}
