import { msg, useMessages } from "gt-react";
import { useId, useRef, useState, type ReactNode } from "react";
import { CheckIcon, FilePenLineIcon, RotateCcwIcon, XIcon } from "lucide-react";

import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";

export interface ReviewDraftText {
  readonly fields: Readonly<Record<string, string>>;
  readonly body: string;
}

export interface DraftReviewPresentation {
  readonly label: string;
  readonly icon?: ReactNode;
  readonly fields: ReadonlyArray<{
    readonly id: string;
    readonly label: string;
    readonly required?: boolean | undefined;
  }>;
}

export function DraftReviewCard({
  title,
  presentation,
  original,
  value,
  status,
  onChange,
  onConfirm,
  oversized = false,
  onDismiss,
  onReopen,
  unavailable = false,
  revised = false,
  readOnly = false,
}: {
  readonly title: string;
  readonly presentation: DraftReviewPresentation;
  readonly original: ReviewDraftText;
  readonly value: ReviewDraftText;
  readonly status: "pending" | "confirmed" | "dismissed";
  readonly onChange: (value: ReviewDraftText) => void;
  readonly oversized?: boolean;
  readonly onConfirm: () => Promise<void>;
  readonly onDismiss: () => void | Promise<void>;
  readonly onReopen: () => void | Promise<void>;
  readonly unavailable?: boolean;
  readonly revised?: boolean;
  readonly readOnly?: boolean;
}) {
  const resolve = useMessages();
  const id = useId();
  const busy = useRef(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<"confirm" | "dismiss" | "reopen" | null>(null);
  const pending = status === "pending";
  const changed =
    original.body !== value.body ||
    presentation.fields.some(
      (field) => (original.fields[field.id] ?? "") !== (value.fields[field.id] ?? ""),
    );
  const valid =
    value.body.trim().length > 0 &&
    presentation.fields.every(
      (field) => !field.required || (value.fields[field.id] ?? "").trim().length > 0,
    );
  const act = async (
    kind: "confirm" | "dismiss" | "reopen",
    action: () => void | Promise<void>,
  ) => {
    if (busy.current || unavailable) return;
    busy.current = true;
    setSaving(true);
    setError(null);
    // No `finally`: React Compiler skips a component with one, and the catch already covers every failure.
    try {
      await action();
    } catch {
      setError(kind);
    }
    busy.current = false;
    setSaving(false);
  };

  return (
    <section
      aria-label={resolve(msg("Draft: {title}", { title }))}
      className="overflow-hidden rounded-xl border border-border bg-card text-card-foreground shadow-sm"
      data-mesura-owns-keys
    >
      <header className="flex items-start gap-3 border-b border-border px-4 py-3 sm:px-5">
        <span className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg border border-border bg-muted/40 text-muted-foreground">
          {presentation.icon ?? <FilePenLineIcon className="size-4" />}
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <h2
              data-thread-find-text={pending ? undefined : true}
              className="text-sm font-semibold wrap-anywhere"
            >
              {title}
            </h2>
            <span className="rounded border border-border px-1.5 py-0.5 text-caption font-medium text-muted-foreground">
              {resolve(msg("Draft"))}
            </span>
          </div>
          <p className="mt-0.5 text-xs text-muted-foreground">
            <span className="font-medium wrap-anywhere">{presentation.label}</span> ·{" "}
            {pending
              ? resolve(msg("Edit the text before continuing."))
              : status === "confirmed"
                ? resolve(msg("Text confirmed for the agent."))
                : resolve(msg("Draft dismissed."))}
          </p>
        </div>
        {pending ? (
          <Button
            variant="ghost-muted"
            size="icon-sm"
            aria-label={resolve(msg("Dismiss {title}", { title }))}
            disabled={saving || unavailable}
            onClick={() => void act("dismiss", onDismiss)}
          >
            <XIcon />
          </Button>
        ) : (
          <CheckIcon className="mt-1 size-4 shrink-0 text-muted-foreground" />
        )}
      </header>

      {status !== "dismissed" ? (
        <div className="space-y-3 px-4 py-4 sm:px-5">
          {presentation.fields.length > 0 ? (
            <div className="space-y-2.5">
              {presentation.fields.map((field) => (
                <label
                  key={field.id}
                  className="grid grid-cols-[4.5rem_minmax(0,1fr)] items-center gap-2 text-xs text-muted-foreground wrap-anywhere"
                >
                  {field.label}
                  {pending ? (
                    <Input
                      aria-label={field.label}
                      required={field.required}
                      value={value.fields[field.id] ?? ""}
                      maxLength={4000}
                      disabled={!pending || saving || unavailable}
                      onChange={(event) =>
                        onChange({
                          ...value,
                          fields: { ...value.fields, [field.id]: event.target.value },
                        })
                      }
                    />
                  ) : (
                    <span
                      className="whitespace-pre-wrap wrap-anywhere text-foreground"
                      data-thread-find-text
                    >
                      {value.fields[field.id]}
                    </span>
                  )}
                </label>
              ))}
            </div>
          ) : null}
          <label htmlFor={id} className="sr-only">
            {resolve(msg("Draft text"))}
          </label>
          {pending ? (
            <Textarea
              id={id}
              value={value.body}
              maxLength={100000}
              disabled={saving || unavailable}
              onChange={(event) => onChange({ ...value, body: event.target.value })}
              className="[&_textarea]:min-h-44 [&_textarea]:max-h-[45dvh] [&_textarea]:resize-y"
            />
          ) : (
            <p
              data-thread-find-text
              className="max-h-64 overflow-y-auto whitespace-pre-wrap wrap-anywhere text-sm leading-7"
            >
              {value.body}
            </p>
          )}
          {pending && changed ? (
            <Button
              size="sm"
              variant="ghost-muted"
              disabled={saving || unavailable}
              onClick={() => {
                onChange(original);
                setError(null);
              }}
            >
              <RotateCcwIcon /> {resolve(msg("Restore original"))}
            </Button>
          ) : null}
        </div>
      ) : null}

      <footer className="flex flex-wrap items-center justify-between gap-3 border-t border-border bg-muted/20 px-4 py-3 sm:px-5">
        <div className="min-w-0 flex-1 basis-40 text-xs text-muted-foreground" aria-live="polite">
          {unavailable ? (
            <p>{resolve(msg("Connect with edit permission to continue."))}</p>
          ) : error ? (
            <p role="alert" className="text-destructive">
              {resolve(msg("Could not update the draft. Your edits are still here. Try again."))}
            </p>
          ) : oversized ? (
            <p role="alert">
              {resolve(
                msg(
                  "Shorten the draft before confirming. The formatted review exceeds the message limit.",
                ),
              )}
            </p>
          ) : pending ? (
            <p>
              {changed ? resolve(msg("Edited text")) : resolve(msg("Original text"))} ·{" "}
              {resolve(msg("Nothing is sent or published"))}
            </p>
          ) : (
            <p>
              {status === "confirmed"
                ? resolve(msg("The agent receives this exact version."))
                : resolve(msg("The agent does not receive the text."))}
            </p>
          )}
        </div>
        {pending ? (
          <Button
            disabled={(error !== "dismiss" && (!valid || oversized)) || saving || unavailable}
            onClick={() =>
              error === "dismiss" ? void act("dismiss", onDismiss) : void act("confirm", onConfirm)
            }
          >
            <CheckIcon />{" "}
            {saving
              ? resolve(msg("Confirming…"))
              : error === "dismiss"
                ? resolve(msg("Retry discard"))
                : error
                  ? resolve(msg("Retry"))
                  : resolve(msg("Use this text"))}
          </Button>
        ) : !readOnly ? (
          <Button
            variant="outline"
            size="sm"
            disabled={saving || unavailable || revised}
            onClick={() => void act("reopen", onReopen)}
          >
            <RotateCcwIcon />{" "}
            {revised ? resolve(msg("New revision created")) : resolve(msg("Edit again"))}
          </Button>
        ) : null}
      </footer>
    </section>
  );
}
