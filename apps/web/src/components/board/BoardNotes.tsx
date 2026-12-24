import type {
  BoardAnnotation,
  BoardAnnotationId,
  BoardReviewComment,
  BoardView,
} from "@t3tools/contracts/board";
import { T, useGT } from "gt-react";
import { XIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import { cn } from "~/lib/utils";

import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";
import { participantColor } from "./boardScenes";

/** The numbered marker that ties a note to its spot in the drawing. */
export function BoardNoteNumber({
  number,
  color,
  resolved = false,
}: {
  readonly number: number;
  readonly color: string;
  readonly resolved?: boolean;
}) {
  return (
    <span
      className={cn(
        "flex size-5 shrink-0 items-center justify-center rounded-full font-semibold text-search-label text-white tabular-nums shadow-sm",
        resolved && "opacity-50",
      )}
      style={{ backgroundColor: color }}
    >
      {number}
    </span>
  );
}

function NoteFrame({
  number,
  color,
  author,
  hint,
  resolved = false,
  selected = false,
  children,
}: {
  readonly number: number;
  readonly color: string;
  readonly author: string;
  readonly hint?: string | undefined;
  readonly resolved?: boolean;
  readonly selected?: boolean;
  readonly children: ReactNode;
}) {
  return (
    <li
      ref={(element) => {
        if (selected) element?.scrollIntoView({ block: "nearest" });
      }}
      className={cn("flex gap-2 rounded-md px-2 py-2.5 text-sm", selected && "bg-accent")}
    >
      <BoardNoteNumber number={number} color={color} resolved={resolved} />
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
        <p className="flex flex-wrap items-baseline gap-x-1.5">
          <span className="font-medium">{author}</span>
          {hint ? <span className="text-muted-foreground text-xs">{hint}</span> : null}
        </p>
        {children}
      </div>
    </li>
  );
}

/** A field that sends one text and closes; used for a reply and for a comment on a figure. */
export function BoardTextForm({
  label,
  submitLabel,
  onSubmit,
  onCancel,
}: {
  readonly label: string;
  readonly submitLabel: string;
  readonly onSubmit: (text: string) => Promise<boolean> | boolean;
  readonly onCancel: () => void;
}) {
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const submit = async () => {
    if (text.trim() === "" || sending) return;
    setSending(true);
    const sent = await onSubmit(text.trim());
    setSending(false);
    if (sent) onCancel();
  };
  return (
    <form
      className="flex flex-col gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.stopPropagation();
          onCancel();
        } else if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
          event.preventDefault();
          void submit();
        }
      }}
    >
      <Textarea
        autoFocus
        size="sm"
        aria-label={label}
        placeholder={label}
        maxLength={4_000}
        value={text}
        onChange={(event) => setText(event.target.value)}
      />
      <div className="flex justify-end gap-2">
        <Button type="button" size="xs" variant="ghost" onClick={onCancel}>
          <T>Cancel</T>
        </Button>
        <Button type="submit" size="xs" disabled={sending || text.trim() === ""}>
          {submitLabel}
        </Button>
      </div>
    </form>
  );
}

function SentNote({
  view,
  note,
  number,
  selected,
  canRespond,
  onReply,
  onResolve,
}: {
  readonly view: BoardView;
  readonly note: BoardAnnotation;
  readonly number: number;
  readonly selected: boolean;
  readonly canRespond: boolean;
  readonly onReply: (id: BoardAnnotationId, text: string) => Promise<boolean>;
  readonly onResolve: (id: BoardAnnotationId, resolved: boolean) => Promise<boolean>;
}) {
  const gt = useGT();
  const [replying, setReplying] = useState(false);
  const nameOf = (id: string | null) =>
    view.participants.find((participant) => participant.id === id)?.name ?? gt`Someone`;
  const resolved = note.resolvedBy !== null;
  return (
    <NoteFrame
      number={number}
      color={participantColor(view, note.authorId)}
      author={nameOf(note.authorId)}
      hint={
        resolved
          ? gt`Resolved by ${{ name: nameOf(note.resolvedBy) }}`
          : note.markCount > 0
            ? gt`Drawn over the version`
            : undefined
      }
      resolved={resolved}
      selected={selected}
    >
      {note.text ? <p className="whitespace-pre-wrap break-words">{note.text}</p> : null}
      {note.replies.map((reply) => (
        <p key={reply.id} className="whitespace-pre-wrap break-words text-muted-foreground">
          <span className="font-medium text-foreground">{nameOf(reply.authorId)}</span> {reply.text}
        </p>
      ))}
      {!canRespond ? null : replying ? (
        <BoardTextForm
          label={gt`Your reply`}
          submitLabel={gt({ context: "verb, send a reply" })`Reply`}
          onSubmit={(text) => onReply(note.id, text)}
          onCancel={() => setReplying(false)}
        />
      ) : (
        <div className="-ml-2 flex gap-1">
          <Button size="xs" variant="ghost-muted" onClick={() => setReplying(true)}>
            <T context="verb, answer a note">Reply</T>
          </Button>
          <Button
            size="xs"
            variant="ghost-muted"
            onClick={() => void onResolve(note.id, !resolved)}
          >
            {resolved ? gt`Reopen` : gt({ context: "verb, mark a note as done" })`Resolve`}
          </Button>
        </div>
      )}
    </NoteFrame>
  );
}

/** Everything said about a version, then the comments the reader has not sent yet. */
export function BoardNotes({
  view,
  notes,
  unsent,
  selectedNumber,
  canRespond,
  onReply,
  onResolve,
  onRemoveUnsent,
}: {
  readonly view: BoardView;
  readonly notes: ReadonlyArray<BoardAnnotation>;
  readonly unsent: ReadonlyArray<BoardReviewComment>;
  readonly selectedNumber: number | null;
  readonly canRespond: boolean;
  readonly onReply: (id: BoardAnnotationId, text: string) => Promise<boolean>;
  readonly onResolve: (id: BoardAnnotationId, resolved: boolean) => Promise<boolean>;
  readonly onRemoveUnsent: (id: string) => void;
}) {
  const gt = useGT();
  return (
    <ul className="flex flex-col gap-1 p-1">
      {notes.map((note, index) => (
        <SentNote
          key={note.id}
          view={view}
          note={note}
          number={index + 1}
          selected={selectedNumber === index + 1}
          canRespond={canRespond}
          onReply={onReply}
          onResolve={onResolve}
        />
      ))}
      {unsent.map((comment, index) => (
        <NoteFrame
          key={comment.id}
          number={notes.length + index + 1}
          color={participantColor(view, view.me.id)}
          author={view.me.name ?? ""}
          hint={gt`Not sent yet`}
          selected={selectedNumber === notes.length + index + 1}
        >
          <div className="flex items-start gap-1">
            <p className="min-w-0 flex-1 whitespace-pre-wrap break-words">{comment.text}</p>
            <Button
              size="icon-xs"
              variant="ghost-muted"
              aria-label={gt`Remove comment`}
              onClick={() => onRemoveUnsent(comment.id)}
            >
              <XIcon />
            </Button>
          </div>
        </NoteFrame>
      ))}
    </ul>
  );
}
