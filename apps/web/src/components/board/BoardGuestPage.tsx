import {
  BOARD_GUEST_PARAM,
  BOARD_NAME_MAX_LENGTH,
  BOARD_PAGE_PATH,
  BoardId,
  type BoardView,
} from "@t3tools/contracts/board";
import { T, useGT, useMessages } from "gt-react";
import { useEffect, useState, type FormEvent, type ReactNode } from "react";

import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Spinner } from "../ui/spinner";
import { type BoardClient, boardFailureOf, boardFailureText } from "./boardClient";
import { BoardFailureNotice } from "./BoardFailureNotice";
import { BoardWorkspace } from "./BoardWorkspace";
import { createGuestBoardClient, redeemBoardInvite } from "./guestBoardClient";
import { useBoard } from "./useBoard";

interface GuestEntry {
  readonly boardId: BoardId | null;
  /** The unspent invitation, when this load came from a link. */
  readonly credential: string | null;
}

let capturedEntry: GuestEntry | null = null;

/**
 * The invitation is read once and taken out of the address and the history, so it lives only in
 * memory. Opening the page does not spend it: only giving a name does.
 */
function takeGuestEntry(): GuestEntry {
  if (capturedEntry === null) {
    const boardId = new URLSearchParams(window.location.search).get(BOARD_GUEST_PARAM);
    let credential = "";
    try {
      credential = decodeURIComponent(window.location.hash.slice(1)).trim();
    } catch {
      // A malformed fragment is an invalid link, not a crash.
    }
    if (window.location.hash !== "")
      window.history.replaceState(
        window.history.state,
        "",
        `${BOARD_PAGE_PATH}${window.location.search}`,
      );
    capturedEntry = {
      boardId: boardId ? BoardId.make(boardId) : null,
      credential: credential === "" ? null : credential,
    };
  }
  return capturedEntry;
}

/** The page a board invitation opens: one board, in a browser with no session on this server. */
export function BoardGuestPage() {
  const gt = useGT();
  const [{ boardId, credential }] = useState(takeGuestEntry);
  // Pasting another invitation into this tab changes only the hash, which does not reload it.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reloads the page when another invitation is pasted into this tab
  useEffect(() => {
    const onHashChange = () => {
      if (window.location.hash !== "") window.location.reload();
    };
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);
  return (
    <div className="flex h-dvh flex-col bg-background text-foreground">
      {boardId === null ? (
        <GuestNotice title={gt`This link has ended or is not valid`} />
      ) : (
        <GuestBoard boardId={boardId} credential={credential} />
      )}
    </div>
  );
}

function GuestBoard({
  boardId,
  credential,
}: {
  readonly boardId: BoardId;
  readonly credential: string | null;
}) {
  const [joined, setJoined] = useState(false);
  return (
    <GuestSession
      // Joining gives this browser a session, so the board is asked for again from the start.
      key={joined ? "joined" : "arrived"}
      boardId={boardId}
      joinForm={
        credential === null || joined ? null : (
          <JoinForm
            boardId={boardId}
            credential={credential}
            onJoined={() => {
              capturedEntry = { boardId, credential: null };
              setJoined(true);
            }}
          />
        )
      }
    />
  );
}

function GuestSession({
  boardId,
  joinForm,
}: {
  readonly boardId: BoardId;
  readonly joinForm: ReactNode;
}) {
  const gt = useGT();
  const [client] = useState(() => createGuestBoardClient(boardId));
  const { view, error, opened, refresh } = useBoard(client);
  if (view) return <GuestWorkspace client={client} view={view} refresh={refresh} />;
  if (error === null)
    return (
      <div className="flex flex-1 items-center justify-center">
        <Spinner />
      </div>
    );
  if (boardFailureOf(error) !== "access-ended")
    return <BoardFailureNotice error={error} onRetry={() => void refresh()} />;
  // A browser that already joined goes straight in; only one without a session needs the form.
  if (joinForm && !opened) return joinForm;
  return (
    <GuestNotice
      title={gt`This link has ended or is not valid`}
      detail={gt`Ask the board's owner for a new link. Each link works in one browser.`}
    />
  );
}

function GuestWorkspace({
  client,
  view,
  refresh,
}: {
  readonly client: BoardClient;
  readonly view: BoardView;
  readonly refresh: () => Promise<void>;
}) {
  const gt = useGT();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- names the browser tab after the board
  useEffect(() => {
    document.title = view.title;
  }, [view.title]);
  return (
    <>
      <header className="flex h-11 shrink-0 items-center gap-2 border-b px-3">
        <h1 className="min-w-0 flex-1 truncate font-medium text-sm">{view.title}</h1>
        <p className="max-w-1/2 truncate text-muted-foreground text-sm">
          {gt`You are ${{ name: view.me.name ?? "" }}`}
        </p>
      </header>
      <BoardWorkspace boardClient={client} view={view} refresh={refresh} />
    </>
  );
}

function GuestNotice({
  title,
  detail,
}: {
  readonly title: string;
  readonly detail?: string | undefined;
}) {
  return (
    <div className="m-auto flex max-w-sm flex-col gap-2 p-6 text-center">
      <h1 className="font-medium text-base">{title}</h1>
      {detail ? <p className="text-muted-foreground text-sm">{detail}</p> : null}
    </div>
  );
}

function JoinForm({
  boardId,
  credential,
  onJoined,
}: {
  readonly boardId: BoardId;
  readonly credential: string;
  readonly onJoined: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const [name, setName] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (name.trim() === "" || submitting) return;
    setSubmitting(true);
    try {
      await redeemBoardInvite({ boardId, credential, name: name.trim() });
      onJoined();
    } catch (error) {
      setFailure(boardFailureText(error, messages));
      setSubmitting(false);
    }
  };
  return (
    <form
      className="m-auto flex w-full max-w-xs flex-col gap-3 p-6"
      onSubmit={(event) => void submit(event)}
    >
      <h1 className="font-medium text-base">
        <T>Join a shared board</T>
      </h1>
      <label className="flex flex-col gap-1.5 text-sm">
        {gt`Your name`}
        <Input
          autoFocus
          autoComplete="name"
          maxLength={BOARD_NAME_MAX_LENGTH}
          value={name}
          onChange={(event) => setName(event.target.value)}
        />
      </label>
      {failure ? (
        <p role="alert" className="text-destructive text-sm">
          {failure}
        </p>
      ) : null}
      <Button type="submit" disabled={submitting || name.trim() === ""}>
        <T context="verb, join a shared board">Join</T>
      </Button>
      <p className="text-muted-foreground text-xs">
        <T>Your name signs the notes and versions you share here.</T>
      </p>
    </form>
  );
}
