import type {
  BoardAnchor,
  BoardAnnotation,
  BoardDraftContent,
  BoardElement,
  BoardReviewComment,
  BoardVersion,
  BoardVersionId,
  BoardVersionScene,
  BoardView,
} from "@t3tools/contracts/board";
import {
  boardElementText,
  compareBoardScenes,
  repairBoardLinks,
  reviewMarks,
  sanitizeBoardElements,
  takeBoardChanges,
} from "@t3tools/shared/boardScene";
import { msg, type Msg, plural, part, T, useGT, useMessages } from "gt-react";
import {
  GitCompareArrowsIcon,
  MessageSquarePlusIcon,
  MessageSquareTextIcon,
  PencilIcon,
  PencilLineIcon,
  SendIcon,
} from "lucide-react";
import {
  lazy,
  Suspense,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
  type ReactNode,
  type Ref,
} from "react";

import { useStableCallback } from "~/hooks/useStableCallback";
import { cn, randomUUID } from "~/lib/utils";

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
import { Checkbox } from "../ui/checkbox";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { type BoardClient, boardFailureText } from "./boardClient";
import type { BoardViewport } from "./BoardCanvas";
import {
  type BoardDraftSaver,
  type BoardDraftStatus,
  createBoardDraftSaver,
} from "./boardDraftSaver";
import {
  boardDraftCopyKey,
  createBoardDraftCopyWriter,
  findBoardDraftCopies,
  type FoundCopy,
  openBoardDraft,
  type OpenedBoardDraft,
  removeBoardDraftCopies,
  useHasBoardDraftCopy,
} from "./boardDraftCopies";
import { BoardFailureNotice } from "./BoardFailureNotice";
import { BoardNoteNumber, BoardNotes, BoardTextForm } from "./BoardNotes";
import {
  anchorAt,
  annotationsOn,
  comparisonScene,
  markCountOn,
  participantColor,
  startingVersion,
} from "./boardScenes";
import { createVersionCache, type Loaded, useLoaded } from "./useBoard";

const BoardCanvas = lazy(() => import("./BoardCanvas"));

/** What fills the canvas. Editing modes save as they go; the others only read. */
type BoardMode =
  | { readonly kind: "draft" }
  | { readonly kind: "version"; readonly versionId: BoardVersionId }
  | { readonly kind: "review"; readonly versionId: BoardVersionId }
  | { readonly kind: "compare"; readonly versionId: BoardVersionId };

export interface BoardVersionAction {
  readonly label: string;
  readonly icon: ReactNode;
  /** Called during the click itself; `readScene` loads the drawing when it is asked for. */
  readonly run: (
    view: BoardView,
    version: BoardVersion,
    readScene: () => Promise<BoardVersionScene>,
  ) => Promise<void>;
}

/** Lets a screen that is about to go away wait for the last edit. False keeps it open. */
export interface BoardWorkspaceHandle {
  readonly settle: () => Promise<boolean>;
}

/** Outlives the screens that share it and never renders them. */
function createViewportHolder() {
  let current: BoardViewport | null = null;
  return {
    read: () => current,
    write: (viewport: BoardViewport) => {
      current = viewport;
    },
  };
}

/** The same screen for the owner and for a guest; what each may do comes from `view.me`. */
export function BoardWorkspace({
  boardClient,
  view,
  refresh,
  versionAction,
  handleRef,
}: {
  readonly boardClient: BoardClient;
  readonly view: BoardView;
  readonly refresh: () => Promise<void>;
  /** The owner's extra action on a published version. */
  readonly versionAction?: BoardVersionAction | undefined;
  readonly handleRef?: Ref<BoardWorkspaceHandle> | undefined;
}) {
  const gt = useGT();
  const messages = useMessages();
  const showFailure = (error: unknown) =>
    toastManager.add({ type: "error", title: boardFailureText(error, messages) });
  const canContribute = view.me.access === "contribute";
  const canAnnotate = view.me.access !== "view";
  const [chosenMode, setMode] = useState<BoardMode>(() => {
    const version = startingVersion(view);
    return version ? { kind: "version", versionId: version.id } : { kind: "draft" };
  });
  // Access can narrow while the board is open.
  const mode: BoardMode =
    chosenMode.kind === "review" && !canAnnotate
      ? { kind: "version", versionId: chosenMode.versionId }
      : chosenMode;
  const [readVersion] = useState(() => createVersionCache(boardClient));
  const [notesOpen, setNotesOpen] = useState(true);
  const [replacing, setReplacing] = useState<(() => Promise<void>) | null>(null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  // One place on the drawing for every mode, so switching versions does not lose it.
  const [viewports] = useState(createViewportHolder);
  const saverRef = useRef<BoardDraftSaver | null>(null);
  const statusRef = useRef<BoardDraftStatus>("saved");

  const settle = async () => {
    try {
      await saverRef.current?.flush();
      return true;
    } catch (error) {
      // A conflict can never be saved; the editor already offered the other copy.
      if (statusRef.current === "conflict") return true;
      showFailure(error);
      return false;
    }
  };
  useImperativeHandle(handleRef, () => ({ settle }));

  /** One action at a time, with its failure said once. Nothing on the board changes meanwhile. */
  const perform = async (work: () => Promise<void>) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    await work().catch(showFailure);
    busyRef.current = false;
    setBusy(false);
  };
  const goTo = (next: BoardMode) =>
    perform(async () => {
      if (!(await settle())) return;
      await refresh();
      setMode(next);
    });

  const nextDraft = view.drafts.find((draft) => draft.reviewOf === null);
  const draftCopyKey = boardDraftCopyKey(view, null);
  // A first save that never arrived leaves its draft in this browser only.
  const hasLocalDraft = useHasBoardDraftCopy(draftCopyKey);
  const hasDraft = nextDraft !== undefined || hasLocalDraft;
  const version =
    mode.kind === "draft"
      ? null
      : (view.versions.find((candidate) => candidate.id === mode.versionId) ?? null);
  const parent = version?.parentVersionId
    ? (view.versions.find((candidate) => candidate.id === version.parentVersionId) ?? null)
    : null;

  const startDraft = async (
    content: BoardDraftContent,
    replaces: string | null,
    replacedCopies: ReadonlyArray<FoundCopy>,
  ) => {
    await boardClient.act({
      type: "draft.save",
      content,
      revision: randomUUID(),
      expectedRevision: replaces,
    });
    removeBoardDraftCopies(replacedCopies);
    await refresh();
    setMode({ kind: "draft" });
  };
  const makeOwnVersion = (from: BoardVersion) =>
    perform(async () => {
      const { elements } = await readVersion(from.id);
      const content = { kind: "version", parentVersionId: from.id, elements } as const;
      // Read at the click: another tab may have left its work here since this was drawn.
      const copies = findBoardDraftCopies(draftCopyKey);
      const start = () => startDraft(content, nextDraft?.revision ?? null, copies);
      if (nextDraft || copies.length > 0) setReplacing(() => start);
      else await start();
    });
  /** Adds the chosen changes to the draft already going, or starts one from the older version. */
  const takeChanges = (
    from: BoardVersion,
    source: ReadonlyArray<BoardElement>,
    changes: ReturnType<typeof compareBoardScenes>,
  ) =>
    perform(async () => {
      const { stored, content, recovered } = await openBoardDraft(boardClient, draftCopyKey, null);
      if (recovered?.conflict) {
        // The person has to choose between the two copies before anything is added to one.
        setMode({ kind: "draft" });
        return;
      }
      const base =
        content?.kind === "version"
          ? content
          : { parentVersionId: from.id, elements: (await readVersion(from.id)).elements };
      await startDraft(
        {
          kind: "version",
          parentVersionId: base.parentVersionId,
          elements: takeBoardChanges(base.elements, source, changes),
        },
        stored?.revision ?? null,
        recovered ? [recovered.from] : [],
      );
    });

  const respond = async (work: Promise<unknown>) => {
    try {
      await work;
      await refresh();
      return true;
    } catch (error) {
      showFailure(error);
      return false;
    }
  };

  const shared = {
    boardClient,
    view,
    readVersion,
    viewports,
    saverRef,
    statusRef,
    busy,
    notesOpen,
    onToggleNotes: () => setNotesOpen((open) => !open),
    onReply: (annotationId: BoardAnnotation["id"], text: string) =>
      respond(boardClient.act({ type: "annotation.reply", annotationId, text })),
    onResolve: (annotationId: BoardAnnotation["id"], resolved: boolean) =>
      respond(boardClient.act({ type: "annotation.resolve", annotationId, resolved })),
  };

  return (
    <div className="@container/board flex min-h-0 flex-1 flex-col">
      <nav
        aria-label={gt`Versions`}
        className="flex shrink-0 gap-1 overflow-x-auto border-b px-2 py-1.5"
      >
        {view.versions.map((candidate) => (
          <VersionTab
            key={candidate.id}
            view={view}
            version={candidate}
            selected={version?.id === candidate.id}
            onSelect={() => void goTo({ kind: "version", versionId: candidate.id })}
          />
        ))}
        {canContribute && (hasDraft || mode.kind === "draft" || view.versions.length === 0) ? (
          <TabButton selected={mode.kind === "draft"} onClick={() => void goTo({ kind: "draft" })}>
            <PencilLineIcon className="size-3.5" />
            <T context="noun, an unpublished drawing">Draft</T>
          </TabButton>
        ) : null}
      </nav>

      {mode.kind === "draft" ? (
        canContribute ? (
          <DraftScreen
            {...shared}
            onPublish={(save) =>
              perform(async () => {
                const revision = await save();
                if (revision === null) return;
                const { versionId } = await boardClient.act({
                  type: "version.publish",
                  expectedRevision: revision,
                });
                await refresh();
                if (versionId) setMode({ kind: "version", versionId });
              })
            }
          />
        ) : (
          <BoardMessage>{gt`Nothing published yet.`}</BoardMessage>
        )
      ) : version === null ? (
        <BoardMessage>{gt`This version is not available.`}</BoardMessage>
      ) : mode.kind === "review" ? (
        <ReviewScreen
          {...shared}
          version={version}
          onLeave={() => void goTo({ kind: "version", versionId: version.id })}
          onSend={(save) =>
            perform(async () => {
              const revision = await save();
              if (revision === null) return;
              await boardClient.act({
                type: "review.send",
                versionId: version.id,
                expectedRevision: revision,
              });
              await refresh();
              setMode({ kind: "version", versionId: version.id });
            })
          }
        />
      ) : mode.kind === "compare" && parent ? (
        <CompareScreen
          key={version.id}
          {...shared}
          from={parent}
          to={version}
          canTake={canContribute}
          onTake={(source, changes) => void takeChanges(parent, source, changes)}
          onLeave={() => void goTo({ kind: "version", versionId: version.id })}
        />
      ) : (
        <VersionScreen
          key={version.id}
          {...shared}
          version={version}
          canAnnotate={canAnnotate}
          actions={
            <>
              {parent ? (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => void goTo({ kind: "compare", versionId: version.id })}
                >
                  <GitCompareArrowsIcon />
                  {gt`Compare with ${{ label: parent.label }}`}
                </Button>
              ) : null}
              {canContribute ? (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => void makeOwnVersion(version)}
                >
                  <PencilLineIcon />
                  <T>Make my version</T>
                </Button>
              ) : null}
              {versionAction ? (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  onClick={() =>
                    void perform(() =>
                      versionAction.run(view, version, () =>
                        readVersion(version.id, markCountOn(view, version.id)),
                      ),
                    )
                  }
                >
                  {versionAction.icon}
                  {versionAction.label}
                </Button>
              ) : null}
              {canAnnotate ? (
                <Button
                  size="sm"
                  onClick={() => void goTo({ kind: "review", versionId: version.id })}
                >
                  <PencilIcon />
                  {view.drafts.some((draft) => draft.reviewOf === version.id)
                    ? gt`Continue notes`
                    : gt`Add notes`}
                </Button>
              ) : null}
            </>
          }
        />
      )}

      <AlertDialog open={replacing !== null} onOpenChange={(open) => !open && setReplacing(null)}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              <T>Replace your draft?</T>
            </AlertDialogTitle>
            <AlertDialogDescription>
              <T>
                You already have an unpublished draft on this board. Starting again discards it.
              </T>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>
              <T>Keep draft</T>
            </AlertDialogClose>
            <Button
              variant="destructive"
              onClick={() => {
                const replace = replacing;
                setReplacing(null);
                if (replace) void perform(replace);
              }}
            >
              <T>Replace draft</T>
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </div>
  );
}

function TabButton({
  selected,
  onClick,
  children,
}: {
  readonly selected: boolean;
  readonly onClick: () => void;
  readonly children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-current={selected ? "page" : undefined}
      onClick={onClick}
      className={cn(
        "flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-md px-2.5 text-muted-foreground text-sm outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
        selected && "bg-accent text-foreground",
      )}
    >
      {children}
    </button>
  );
}

function VersionTab({
  view,
  version,
  selected,
  onSelect,
}: {
  readonly view: BoardView;
  readonly version: BoardVersion;
  readonly selected: boolean;
  readonly onSelect: () => void;
}) {
  const gt = useGT();
  const author = view.participants.find((participant) => participant.id === version.authorId);
  const open = annotationsOn(view, version.id).filter((note) => note.resolvedBy === null).length;
  return (
    <TabButton selected={selected} onClick={onSelect}>
      <span
        aria-hidden
        className="size-2 rounded-full"
        style={{ backgroundColor: participantColor(view, version.authorId) }}
      />
      <span className="font-medium">{version.label}</span>
      <span>{author?.name}</span>
      {open > 0 ? (
        <span
          className="text-xs tabular-nums"
          aria-label={gt`${plural({ count: open }, { one: part`${{ count: open }} open note`, other: part`${{ count: open }} open notes` })}`}
        >
          {open}
        </span>
      ) : null}
    </TabButton>
  );
}

function BoardMessage({ children }: { readonly children: ReactNode }) {
  return (
    <div className="flex flex-1 items-center justify-center p-6 text-center text-muted-foreground text-sm">
      {children}
    </div>
  );
}

interface ScreenProps {
  readonly boardClient: BoardClient;
  readonly view: BoardView;
  readonly readVersion: ReturnType<typeof createVersionCache>;
  readonly viewports: ReturnType<typeof createViewportHolder>;
  readonly saverRef: { current: BoardDraftSaver | null };
  readonly statusRef: { current: BoardDraftStatus };
  readonly busy: boolean;
  readonly notesOpen: boolean;
  readonly onToggleNotes: () => void;
  readonly onReply: (id: BoardAnnotation["id"], text: string) => Promise<boolean>;
  readonly onResolve: (id: BoardAnnotation["id"], resolved: boolean) => Promise<boolean>;
}

/** A row of what this mode is and does, the drawing, and what is said about it beside or below. */
function BoardLayout({
  heading,
  actions,
  side,
  busy,
  children,
}: {
  /** Holds the drawing and its notes still while an action is under way. */
  readonly busy: boolean;
  readonly heading: ReactNode;
  readonly actions: ReactNode;
  readonly side?: ReactNode;
  readonly children: ReactNode;
}) {
  return (
    <>
      <div className="flex min-h-11 shrink-0 flex-wrap items-center gap-1.5 border-b px-3 py-1.5">
        <div className="mr-auto min-w-0 text-muted-foreground text-sm">{heading}</div>
        {actions}
      </div>
      <div inert={busy} className="flex min-h-0 flex-1 flex-col @2xl/board:flex-row">
        <div className="relative min-h-0 min-w-0 flex-1 overflow-hidden">{children}</div>
        {side ? (
          <aside className="h-2/5 shrink-0 overflow-y-auto border-t @2xl/board:h-auto @2xl/board:w-68 @2xl/board:border-t-0 @2xl/board:border-l">
            {side}
          </aside>
        ) : null}
      </div>
    </>
  );
}

function NotesToggle({
  count,
  open,
  onToggle,
}: {
  readonly count: number;
  readonly open: boolean;
  readonly onToggle: () => void;
}) {
  const gt = useGT();
  return (
    <Button
      size="sm"
      variant="ghost"
      aria-pressed={open}
      aria-label={open ? gt`Hide notes` : gt`Show notes`}
      onClick={onToggle}
    >
      <MessageSquareTextIcon />
      <span className="tabular-nums">{count}</span>
    </Button>
  );
}

const canvasLoading = (
  <div className="flex size-full items-center justify-center">
    <Spinner />
  </div>
);

function SceneGate<A>({
  loaded,
  children,
}: {
  readonly loaded: Loaded<A>;
  readonly children: (value: A) => ReactNode;
}) {
  if (loaded.status === "loading") return canvasLoading;
  if (loaded.status === "failed")
    return (
      <div className="flex size-full">
        <BoardFailureNotice error={loaded.error} onRetry={loaded.retry} />
      </div>
    );
  return <Suspense fallback={canvasLoading}>{children(loaded.value)}</Suspense>;
}

interface Pin {
  readonly number: number;
  readonly anchor: BoardAnchor;
  readonly color: string;
  readonly resolved: boolean;
}

const notePins = (
  view: BoardView,
  notes: ReadonlyArray<BoardAnnotation>,
  unsent: ReadonlyArray<BoardReviewComment> = [],
): ReadonlyArray<Pin> => [
  ...notes.map((note, index) => ({
    number: index + 1,
    anchor: note.anchor,
    color: participantColor(view, note.authorId),
    resolved: note.resolvedBy !== null,
  })),
  ...unsent.map((comment, index) => ({
    number: notes.length + index + 1,
    anchor: comment.anchor,
    color: participantColor(view, view.me.id),
    resolved: false,
  })),
];

const onScreen = (anchor: Pick<BoardAnchor, "x" | "y">, viewport: BoardViewport) => ({
  left: (anchor.x + viewport.scrollX) * viewport.zoom,
  top: (anchor.y + viewport.scrollY) * viewport.zoom,
});

/** Numbers over the drawing. Excalidraw's own interface stays above them. */
function BoardPins({
  pins,
  viewport,
  onSelect,
}: {
  readonly pins: ReadonlyArray<Pin>;
  readonly viewport: BoardViewport;
  readonly onSelect: (number: number) => void;
}) {
  const gt = useGT();
  return pins.map((pin) => (
    <button
      key={pin.number}
      type="button"
      aria-label={gt`Note ${{ number: pin.number }}`}
      onClick={() => onSelect(pin.number)}
      className="absolute z-1 -translate-1/2 cursor-pointer rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
      style={onScreen(pin.anchor, viewport)}
    >
      <BoardNoteNumber number={pin.number} color={pin.color} resolved={pin.resolved} />
    </button>
  ));
}

/**
 * The viewport for the pins, which follow it, and for editing, which starts where reading left off.
 * A reading mode fits its whole drawing instead: another version can reach outside the last view.
 */
function useViewport(viewports: ScreenProps["viewports"]) {
  const [viewport, setViewport] = useState<BoardViewport>(
    () => viewports.read() ?? { scrollX: 0, scrollY: 0, zoom: 1 },
  );
  const [initial] = useState(viewports.read);
  const onViewport = (next: BoardViewport) => {
    viewports.write(next);
    setViewport(next);
  };
  return { viewport, initial, onViewport };
}

/** A drawing to look at. It stays fitted until the reader moves it, which `onMove` reports. */
function ReadingCanvas({
  elements,
  viewport,
  onViewport,
  onMove,
}: {
  readonly elements: ReadonlyArray<BoardElement>;
  readonly viewport: BoardViewport | null;
  readonly onViewport: (viewport: BoardViewport) => void;
  readonly onMove: () => void;
}) {
  return (
    <div className="absolute inset-0" onPointerDownCapture={onMove} onWheelCapture={onMove}>
      <BoardCanvas
        elements={elements}
        editable={false}
        viewport={viewport}
        onViewport={onViewport}
      />
    </div>
  );
}

function VersionScreen({
  version,
  canAnnotate,
  actions,
  ...props
}: ScreenProps & {
  readonly version: BoardVersion;
  readonly canAnnotate: boolean;
  readonly actions: ReactNode;
}) {
  const gt = useGT();
  const { view } = props;
  const { viewport, onViewport } = useViewport(props.viewports);
  const [moved, setMoved] = useState(false);
  const [selected, setSelected] = useState<number | null>(null);
  const notes = annotationsOn(view, version.id);
  // Marks others send while this is open redraw it.
  const sceneKey = `${version.id}:${markCountOn(view, version.id)}`;
  const loaded = useLoaded(sceneKey, () =>
    props.readVersion(version.id, markCountOn(view, version.id)),
  );
  const author = view.participants.find((participant) => participant.id === version.authorId);
  const parent = view.versions.find((candidate) => candidate.id === version.parentVersionId);
  return (
    <BoardLayout
      busy={props.busy}
      heading={
        parent
          ? gt`${{ label: version.label }} by ${{ name: author?.name ?? "" }}, based on ${{ parent: parent.label }}`
          : gt`${{ label: version.label }} by ${{ name: author?.name ?? "" }}`
      }
      actions={
        <>
          {notes.length > 0 ? (
            <NotesToggle
              count={notes.length}
              open={props.notesOpen}
              onToggle={props.onToggleNotes}
            />
          ) : null}
          {actions}
        </>
      }
      side={
        props.notesOpen && notes.length > 0 ? (
          <BoardNotes
            view={view}
            notes={notes}
            unsent={[]}
            selectedNumber={selected}
            canRespond={canAnnotate}
            onReply={props.onReply}
            onResolve={props.onResolve}
            onRemoveUnsent={() => {}}
          />
        ) : null
      }
    >
      <SceneGate loaded={loaded}>
        {({ elements, marks }) => (
          <ReadingCanvas
            key={sceneKey}
            elements={[...elements, ...marks]}
            viewport={moved ? viewport : null}
            onViewport={onViewport}
            onMove={() => setMoved(true)}
          />
        )}
      </SceneGate>
      <BoardPins
        pins={notePins(view, notes)}
        viewport={viewport}
        onSelect={(number) => {
          setSelected(number);
          if (!props.notesOpen) props.onToggleNotes();
        }}
      />
    </BoardLayout>
  );
}

/** One draft's saver for as long as its editor is open. */
function useDraftSaver(
  { boardClient, saverRef, statusRef }: Pick<ScreenProps, "boardClient" | "saverRef" | "statusRef">,
  copyKey: string,
  opened: OpenedBoardDraft | null,
) {
  const [status, setStatus] = useState<BoardDraftStatus>("saved");
  const [saver, setSaver] = useState<BoardDraftSaver | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- owns the saver's timers, keeps its last edit when the page goes away and sends it on unmount
  useEffect(() => {
    if (opened === null) return;
    const onStatus = (next: BoardDraftStatus) => {
      statusRef.current = next;
      setStatus(next);
    };
    onStatus("saved");
    const writeCopy = createBoardDraftCopyWriter(copyKey, opened.recovered?.from ?? null);
    const created = createBoardDraftSaver({
      revision: opened.stored?.revision ?? null,
      recovered: opened.recovered,
      save: async ({ content, revision }, expectedRevision) => {
        await boardClient.act({
          type: "draft.save",
          content: plainContent(content),
          revision,
          expectedRevision,
        });
      },
      copy: (copy) => writeCopy(copy && { ...copy, content: plainContent(copy.content) }),
      onStatus,
    });
    saverRef.current = created;
    setSaver(created);
    const onHidden = () => {
      if (document.visibilityState === "hidden") created.keepCopy();
    };
    window.addEventListener("pagehide", created.keepCopy);
    document.addEventListener("visibilitychange", onHidden);
    return () => {
      window.removeEventListener("pagehide", created.keepCopy);
      document.removeEventListener("visibilitychange", onHidden);
      created.dispose();
      if (saverRef.current === created) saverRef.current = null;
    };
  }, [boardClient, copyKey, opened, saverRef, statusRef]);
  return { saver, status };
}

/** Excalidraw leaves undefined fields in its elements, which JSON and the RPC refuse. */
const plainContent = (content: BoardDraftContent): BoardDraftContent =>
  content.kind === "version"
    ? { ...content, elements: sanitizeBoardElements(content.elements) }
    : content;

const STATUS_TEXT = {
  saved: msg("Saved"),
  saving: msg("Saving…"),
  failed: msg("Not saved. Retrying…"),
  conflict: msg("Changed on another device"),
} as const;

function DraftStatus({
  status,
  onReload,
}: {
  readonly status: BoardDraftStatus;
  readonly onReload: () => void;
}) {
  const messages = useMessages();
  return (
    <span className="flex items-center gap-2" role="status">
      <span className={cn(status !== "saved" && status !== "saving" && "text-destructive")}>
        {messages(STATUS_TEXT[status])}
      </span>
      {status === "conflict" ? (
        <Button size="xs" variant="outline" onClick={onReload}>
          <T>Load that copy</T>
        </Button>
      ) : null}
    </span>
  );
}

function DraftScreen({
  onPublish,
  ...props
}: ScreenProps & {
  readonly onPublish: (save: () => Promise<string | null>) => Promise<void>;
}) {
  const gt = useGT();
  const { view, boardClient } = props;
  const { initial, onViewport } = useViewport(props.viewports);
  const [reloads, setReloads] = useState(0);
  const copyKey = boardDraftCopyKey(view, null);
  const loaded = useLoaded(`draft:${reloads}`, () => openBoardDraft(boardClient, copyKey, null));
  const opened = loaded.status === "ready" ? loaded.value : null;
  const content = opened?.content?.kind === "version" ? opened.content : null;
  const { saver, status } = useDraftSaver(props, copyKey, opened);
  const [drawn, setDrawn] = useState<boolean | null>(null);
  const hasDrawing = drawn ?? (content?.elements.length ?? 0) > 0;
  const parent = view.versions.find((version) => version.id === content?.parentVersionId);
  return (
    <BoardLayout
      busy={props.busy}
      heading={
        <span className="flex flex-wrap items-center gap-x-2">
          {parent
            ? gt`Your draft, based on ${{ parent: parent.label }}. Only you see it.`
            : gt`Your draft. Only you see it.`}
          {opened ? (
            <DraftStatus
              status={status}
              onReload={() => {
                saver?.discard();
                setDrawn(null);
                setReloads((count) => count + 1);
              }}
            />
          ) : null}
        </span>
      }
      actions={
        <Button
          size="sm"
          disabled={!saver || !opened || !hasDrawing || props.busy || status === "conflict"}
          onClick={() => saver && void onPublish(saver.flush)}
        >
          <SendIcon />
          <T context="verb, share a version of a drawing">Publish</T>
        </Button>
      }
    >
      <SceneGate loaded={loaded}>
        {() => (
          <BoardCanvas
            key={reloads}
            elements={content?.elements ?? []}
            editable
            viewport={initial}
            onViewport={onViewport}
            // Without a listener the canvas reports a change made meanwhile once there is one again.
            onElements={
              props.busy
                ? undefined
                : (elements) => {
                    setDrawn(elements.length > 0);
                    saver?.update({
                      kind: "version",
                      parentVersionId: content?.parentVersionId ?? null,
                      elements,
                    });
                  }
            }
          />
        )}
      </SceneGate>
    </BoardLayout>
  );
}

function ReviewScreen({
  version,
  onSend,
  onLeave,
  ...props
}: ScreenProps & {
  readonly version: BoardVersion;
  readonly onSend: (save: () => Promise<string | null>) => Promise<void>;
  readonly onLeave: () => void;
}) {
  const gt = useGT();
  const { view, boardClient } = props;
  const { viewport, initial, onViewport } = useViewport(props.viewports);
  const [reloads, setReloads] = useState(0);
  const copyKey = boardDraftCopyKey(view, version.id);
  const loaded = useLoaded(`review:${version.id}:${reloads}`, async () => {
    // Reviews sent earlier stay in view, but only the new marks belong to this one.
    const [{ elements, marks }, opened] = await Promise.all([
      props.readVersion(version.id, markCountOn(view, version.id)),
      openBoardDraft(boardClient, copyKey, version.id),
    ]);
    return {
      elements,
      backdrop: [...elements, ...marks],
      opened,
      content: opened.content?.kind === "review" ? opened.content : null,
    };
  });
  const ready = loaded.status === "ready" ? loaded.value : null;
  const { saver, status } = useDraftSaver(props, copyKey, ready?.opened ?? null);
  // What was typed or drawn since the draft loaded; null while it is still what was loaded.
  const [editedComments, setEditedComments] = useState<ReadonlyArray<BoardReviewComment> | null>(
    null,
  );
  const [editedMarks, setEditedMarks] = useState<ReadonlyArray<BoardElement> | null>(null);
  const comments = editedComments ?? ready?.content?.comments ?? [];
  const marks = editedMarks ?? ready?.content?.marks ?? [];
  const [picking, setPicking] = useState(false);
  const [commentAt, setCommentAt] = useState<BoardAnchor | null>(null);
  const [selected, setSelected] = useState<number | null>(null);
  const notes = annotationsOn(view, version.id);
  const backdrop = ready?.backdrop ?? [];
  const save = (next: {
    readonly marks?: ReadonlyArray<BoardElement>;
    readonly comments?: ReadonlyArray<BoardReviewComment>;
  }) =>
    saver?.update({
      kind: "review",
      versionId: version.id,
      marks: next.marks ?? marks,
      comments: next.comments ?? comments,
    });
  const setComments = (next: ReadonlyArray<BoardReviewComment>) => {
    setEditedComments(next);
    save({ comments: next });
  };
  // Excalidraw calls it from its own update, after this render's values may have moved on.
  const handleElements = useStableCallback((elements: ReadonlyArray<BoardElement>) => {
    const next = reviewMarks(backdrop, elements);
    setEditedMarks(next);
    save({ marks: next });
  });
  const commentedText = commentAt?.elementId
    ? boardElementText(commentAt.elementId, ready?.elements ?? [])
    : "";
  return (
    <BoardLayout
      busy={props.busy}
      heading={
        <span className="flex flex-wrap items-center gap-x-2">
          {gt`Your notes on ${{ label: version.label }}. The version itself does not change.`}
          {ready ? (
            <DraftStatus
              status={status}
              onReload={() => {
                saver?.discard();
                setEditedComments(null);
                setEditedMarks(null);
                setReloads((count) => count + 1);
              }}
            />
          ) : null}
        </span>
      }
      actions={
        <>
          {notes.length + comments.length > 0 ? (
            <NotesToggle
              count={notes.length + comments.length}
              open={props.notesOpen}
              onToggle={props.onToggleNotes}
            />
          ) : null}
          <Button size="sm" variant="ghost" onClick={onLeave}>
            <T context="verb, stop adding notes and keep them for later">Finish later</T>
          </Button>
          <Button
            size="sm"
            variant="outline"
            aria-pressed={picking}
            disabled={!saver || !ready || props.busy}
            onClick={() => {
              setCommentAt(null);
              setPicking(!picking);
            }}
          >
            <MessageSquarePlusIcon />
            {picking ? gt`Pick a spot` : gt({ context: "verb" })`Comment`}
          </Button>
          <Button
            size="sm"
            disabled={
              !saver ||
              !ready ||
              (marks.length === 0 && comments.length === 0) ||
              // A comment still being written would be left behind.
              commentAt !== null ||
              props.busy ||
              status === "conflict"
            }
            onClick={() => saver && void onSend(saver.flush)}
          >
            <SendIcon />
            <T>Send notes</T>
          </Button>
        </>
      }
      side={
        props.notesOpen && notes.length + comments.length > 0 ? (
          <BoardNotes
            view={view}
            notes={notes}
            unsent={comments}
            selectedNumber={selected}
            canRespond
            onReply={props.onReply}
            onResolve={props.onResolve}
            onRemoveUnsent={(id) => setComments(comments.filter((comment) => comment.id !== id))}
          />
        ) : null
      }
    >
      <SceneGate loaded={loaded}>
        {() => (
          <BoardCanvas
            key={reloads}
            elements={ready?.content?.marks ?? []}
            backdrop={backdrop}
            editable
            strokeColor={participantColor(view, view.me.id)}
            viewport={initial}
            onViewport={onViewport}
            onElements={props.busy ? undefined : handleElements}
          />
        )}
      </SceneGate>
      <BoardPins
        pins={notePins(view, notes, comments)}
        viewport={viewport}
        onSelect={(number) => {
          setSelected(number);
          if (!props.notesOpen) props.onToggleNotes();
        }}
      />
      {picking ? (
        <button
          type="button"
          aria-label={gt`Pick where the comment goes`}
          className="absolute inset-0 z-10 cursor-crosshair"
          onClick={(event) => {
            const bounds = event.currentTarget.getBoundingClientRect();
            setPicking(false);
            setCommentAt(
              anchorAt(
                backdrop,
                (event.clientX - bounds.left) / viewport.zoom - viewport.scrollX,
                (event.clientY - bounds.top) / viewport.zoom - viewport.scrollY,
              ),
            );
          }}
        />
      ) : null}
      {commentAt ? (
        <div className="absolute inset-x-3 bottom-16 z-20 mx-auto max-w-sm rounded-lg border bg-popover p-3 shadow-lg">
          <BoardTextForm
            label={
              commentedText
                ? gt`Comment on “${{ figure: commentedText }}”`
                : gt`Comment on this spot`
            }
            submitLabel={gt({ context: "verb, add a comment" })`Add`}
            onSubmit={(text) => {
              setComments([...comments, { id: randomUUID(), text, anchor: commentAt }]);
              return true;
            }}
            onCancel={() => setCommentAt(null)}
          />
        </div>
      ) : null}
    </BoardLayout>
  );
}

const FIGURE_NAMES: Record<string, string | Msg> = {
  rectangle: msg("Rectangle"),
  diamond: msg("Diamond"),
  ellipse: msg("Ellipse"),
  arrow: msg({ context: "a drawn arrow" })`Arrow`,
  line: msg({ context: "a drawn line" })`Line`,
  freedraw: msg("Freehand stroke"),
  text: msg({ context: "text in a drawing" })`Text`,
  frame: msg({ context: "a frame in a drawing" })`Frame`,
};

const CHANGE_STYLE = {
  added: { sign: "+", className: "text-success-foreground", label: msg("Added") },
  removed: { sign: "−", className: "text-destructive-foreground", label: msg("Removed") },
  changed: { sign: "~", className: "text-warning-foreground", label: msg("Changed") },
} as const;

function CompareScreen({
  from,
  to,
  canTake,
  onTake,
  onLeave,
  ...props
}: ScreenProps & {
  readonly from: BoardVersion;
  readonly to: BoardVersion;
  readonly canTake: boolean;
  readonly onTake: (
    source: ReadonlyArray<BoardElement>,
    changes: ReturnType<typeof compareBoardScenes>,
  ) => void;
  readonly onLeave: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const { viewport, onViewport } = useViewport(props.viewports);
  const [moved, setMoved] = useState(false);
  const [skipped, setSkipped] = useState<ReadonlySet<string>>(new Set());
  const loaded = useLoaded(`${from.id}:${to.id}`, async () => {
    const [{ elements: before }, { elements: after }] = await Promise.all([
      props.readVersion(from.id),
      props.readVersion(to.id),
    ]);
    const changes = compareBoardScenes(before, after);
    return { after, changes, scene: comparisonScene(before, after, changes) };
  });
  const ready = loaded.status === "ready" ? loaded.value : null;
  const chosen = ready?.changes.filter((change) => !skipped.has(change.id)) ?? [];
  return (
    <BoardLayout
      busy={props.busy}
      heading={gt`What ${{ to: to.label }} changes in ${{ from: from.label }}`}
      actions={
        <>
          <Button size="sm" variant="ghost" onClick={onLeave}>
            <T context="verb, leave the comparison">Close comparison</T>
          </Button>
          {canTake ? (
            <Button
              size="sm"
              disabled={props.busy || chosen.length === 0}
              onClick={() => ready && onTake(ready.after, chosen)}
            >
              <T>Add to my draft</T>
            </Button>
          ) : null}
        </>
      }
      side={
        ready ? (
          ready.changes.length === 0 ? (
            <p className="p-3 text-muted-foreground text-sm">
              <T>These versions look the same.</T>
            </p>
          ) : (
            <ul className="flex flex-col p-2">
              {ready.changes.map((change) => {
                const style = CHANGE_STYLE[change.kind];
                const name = change.text || messages(FIGURE_NAMES[change.type] ?? msg("Figure"));
                const row = (
                  <>
                    <span
                      aria-hidden
                      className={cn("w-3 text-center font-medium", style.className)}
                    >
                      {style.sign}
                    </span>
                    <span className="min-w-0 flex-1 truncate">{name}</span>
                    <span className="text-muted-foreground text-xs">{messages(style.label)}</span>
                  </>
                );
                return (
                  <li key={change.id}>
                    {canTake ? (
                      <label className="flex min-h-8 cursor-pointer items-center gap-2 rounded-md px-1.5 text-sm hover:bg-accent">
                        <Checkbox
                          checked={!skipped.has(change.id)}
                          onCheckedChange={(checked) => {
                            const next = new Set(skipped);
                            if (checked) next.delete(change.id);
                            else next.add(change.id);
                            setSkipped(next);
                          }}
                        />
                        {row}
                      </label>
                    ) : (
                      <div className="flex min-h-8 items-center gap-2 px-1.5 text-sm">{row}</div>
                    )}
                  </li>
                );
              })}
            </ul>
          )
        ) : null
      }
    >
      <SceneGate loaded={loaded}>
        {({ scene }) => (
          <ReadingCanvas
            elements={repairBoardLinks(scene)}
            viewport={moved ? viewport : null}
            onViewport={onViewport}
            onMove={() => setMoved(true)}
          />
        )}
      </SceneGate>
    </BoardLayout>
  );
}
