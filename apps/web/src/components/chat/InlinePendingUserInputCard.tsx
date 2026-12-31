import type { PendingUserInputError } from "../../pendingUserInputDraftStore";
import { memo, useEffect, useId, useRef, useState } from "react";
import { CheckIcon, PaperclipIcon, XIcon } from "lucide-react";
import type { RuntimeRequestId, EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { UserInputQuestion } from "@t3tools/contracts/providerRuntime";
import type { PendingUserInput } from "../../session-logic";
import { useShallow } from "zustand/react/shallow";
import {
  buildPendingUserInputAnswers,
  pendingUserInputDismissAction,
  resolvePendingUserInputAnswer,
  type PendingUserInputDraftAnswer,
} from "../../pendingUserInput";
import {
  editPendingUserInputAnswerText,
  EMPTY_QUESTION_ANSWERS,
  pendingUserInputRequestKey,
  usePendingUserInputDraftStore,
} from "../../pendingUserInputDraftStore";

const EMPTY_VOICED_QUESTION_IDS: ReadonlyArray<string> = [];
import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import {
  questionAttachmentDraftId,
  stageQuestionAttachments,
  useQuestionAttachmentPreparation,
} from "../../questionAttachments";
import {
  releaseDraftAttachment,
  retryAttachmentUpload,
  startAttachmentUpload,
  useAttachmentUploadStore,
} from "../../lib/attachmentUploadQueue";
import { AttachmentPicker } from "./AttachmentPicker";
import { QuestionAnswerEditor, type QuestionAnswerFieldHandle } from "./QuestionAnswerEditor";
import { DictationStartButton } from "../../dictation/DictationControls";
import { registerDictationComposer } from "../../dictation/dictationController";
import { MaterialDictationModeIcon } from "../../dictation/MaterialDictationModeIcon";
import {
  armQuestionSendWhenReady,
  disarmQuestionSendWhenReady,
  useQuestionSendWhenReadyArmed,
} from "../../dictation/sendWhenReady";
import { countPendingDictationSlots } from "@t3tools/shared/dictationSlots";
import { insertDictationSlotAt } from "../../dictation/dictationSlotEdits";
import { completeQuestionDraftAnswers } from "../../pendingUserInputResponse";
import { cn } from "../../lib/utils";
import { useThreadStatus } from "../../state/entities";

export interface InlinePendingUserInputContext {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  requests: ReadonlyArray<PendingUserInput>;
  supportsAttachments: boolean;
  maxFileBytes: number | null;
  focusRequestId?: RuntimeRequestId | null;
  onQuestionFocused?: () => void;
  onDraftReopened?: (requestId: RuntimeRequestId) => void;
  unavailable: boolean;
  respondingRequestIds: ReadonlyArray<RuntimeRequestId>;
  onRespond: (requestId: RuntimeRequestId, answers: Record<string, unknown>) => Promise<boolean>;
  onDismiss: (requestId: RuntimeRequestId) => Promise<boolean>;
  /** Answers "dismissed" without the draft's attachments, for a question no dismiss can close. */
  onDismissWithAnswer: (
    requestId: RuntimeRequestId,
    answers: Record<string, unknown>,
  ) => Promise<boolean>;
}

export const InlinePendingUserInputCard = memo(function InlinePendingUserInputCard({
  request,
  context,
}: {
  request: PendingUserInput;
  context: InlinePendingUserInputContext;
}) {
  const { environmentId, threadId } = context;
  const key = pendingUserInputRequestKey(environmentId, threadId, request.requestId);
  const answers = usePendingUserInputDraftStore(
    (state) => state.requests[key]?.answers ?? EMPTY_QUESTION_ANSWERS,
  );
  const error = usePendingUserInputDraftStore((state) => state.requests[key]?.error ?? null);
  // A prefilled editor answer (`initialAnswer`) seeds its field once; an edit or a cleared
  // answer afterwards wins, because the draft then exists.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fork: seeds the draft store once per request; a later edit must win over the prefill
  useEffect(() => {
    const store = usePendingUserInputDraftStore.getState();
    const current = store.requests[key]?.answers ?? EMPTY_QUESTION_ANSWERS;
    for (const question of request.questions) {
      if (
        question.initialAnswer === undefined ||
        question.allowCustomAnswer === false ||
        current[question.id] !== undefined
      ) {
        continue;
      }
      store.update(key, question, { text: question.initialAnswer });
    }
  }, [key, request.questions]);
  const setError = (value: PendingUserInputError | null) =>
    usePendingUserInputDraftStore.getState().setError(key, value);
  const [missingQuestionId, setMissingQuestionId] = useState<string | null>(null);
  const fields = useRef(new Map<string, QuestionAnswerFieldHandle>());
  const unregisterDictation = useRef<(() => void) | null>(null);
  const responding = context.respondingRequestIds.includes(request.requestId);
  const targets = request.questions.map((question) =>
    questionAttachmentDraftId(environmentId, threadId, request.requestId, question.id),
  );
  const drafts = useComposerDraftStore(
    useShallow((state) => targets.map((target) => state.draftsByThreadKey[target])),
  );
  const preparations = useQuestionAttachmentPreparation(
    useShallow((state) => targets.map((target) => state.counts[target] ?? 0)),
  );
  const uploads = useAttachmentUploadStore(
    useShallow((state) =>
      Object.fromEntries(
        drafts
          .flatMap((draft) => [...(draft?.images ?? []), ...(draft?.files ?? [])])
          .map((attachment) => [attachment.id, state.uploadsByImageId[attachment.id]]),
      ),
    ),
  );
  const voicedQuestionIds = usePendingUserInputDraftStore(
    (state) => state.requests[key]?.voicedQuestionIds ?? EMPTY_VOICED_QUESTION_IDS,
  );
  const completeDrafts = completeQuestionDraftAnswers({
    questions: request.questions,
    answers,
    attachments: drafts.map((draft) => (draft ? [...draft.images, ...draft.files] : [])),
    preparations,
    uploads,
    supportsAttachments: context.supportsAttachments,
    environmentId,
    voicedQuestionIds,
  });
  const answerCount = request.questions.filter(
    (question) => resolvePendingUserInputAnswer(question, completeDrafts[question.id]) !== null,
  ).length;
  const blockedUploads = Object.values(completeDrafts).some((draft) => draft.attachmentsBlocked);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fork: unregisters the focused answer's dictation target on unmount
  useEffect(() => () => unregisterDictation.current?.(), []);

  const focusQuestion = (question: UserInputQuestion) => {
    unregisterDictation.current?.();
    unregisterDictation.current = null;
    if (question.allowCustomAnswer === false) return;
    const draftId = questionAttachmentDraftId(
      environmentId,
      threadId,
      request.requestId,
      question.id,
    );
    // A recording drops its marker into this answer while the question has focus.
    unregisterDictation.current = registerDictationComposer({
      environmentId,
      target: { kind: "draft", draftId },
      draftTarget: DraftId.make(draftId),
      // At the field's caret, read when the recording stops; at the end once it is gone.
      insertSlot: (slot) => {
        const field = fields.current.get(question.id);
        if (!field?.isConnected()) return false;
        const caret = field.caret();
        return editPendingUserInputAnswerText(key, question.id, (text) =>
          insertDictationSlotAt(text, caret, slot),
        );
      },
      question: { requestKey: key, questionId: question.id },
      thread: { kind: "thread", environmentId, threadId },
    });
  };

  const focusAnswerField = (questionId: string | undefined) => {
    const field = questionId ? fields.current.get(questionId) : undefined;
    if (field?.disabled) {
      const button = field
        .element()
        ?.closest("[data-question-id]")
        ?.querySelector<HTMLButtonElement>("button:not(:disabled)");
      button?.focus({ preventScroll: true });
      return button ?? field.element();
    }
    field?.focus();
    return field?.element();
  };
  // A deferred focus callback used stale completeness after an option changed.
  // Read this render's answers so the shortcut reaches the first missing answer.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fork: answers the parent's focus request after the render that has the current answers
  useEffect(() => {
    if (context.focusRequestId !== request.requestId) return;
    const question =
      request.questions.find(
        (entry) => resolvePendingUserInputAnswer(entry, completeDrafts[entry.id]) === null,
      ) ?? request.questions[0];
    // `nearest` leaves a card the list already scrolled to in place, and brings one in otherwise.
    focusAnswerField(question?.id)?.scrollIntoView?.({ block: "nearest" });
    context.onQuestionFocused?.();
  }, [context, request, completeDrafts, focusAnswerField]);
  const pendingTranscriptions = request.questions.reduce(
    (count, question) =>
      count + countPendingDictationSlots(answers[question.id]?.customAnswer ?? ""),
    0,
  );
  // Armed by send mode or by Submit: the answers go by themselves once the transcripts land.
  // An armed answer also waits for the thread's live detail, and stays cancellable meanwhile.
  const threadLive = useThreadStatus({ environmentId, threadId }) === "live";
  const submitsWhenReady =
    useQuestionSendWhenReadyArmed(key) && (pendingTranscriptions > 0 || !threadLive);
  const submit = async () => {
    if (responding || context.unavailable || blockedUploads || submitsWhenReady) return;
    // A transcription still pending in an answer: submit once it lands.
    if (pendingTranscriptions > 0) {
      armQuestionSendWhenReady(key);
      return;
    }
    const built = buildPendingUserInputAnswers(request.questions, completeDrafts);
    if (!built) {
      const missing = request.questions.find(
        (question) =>
          question.required !== false &&
          resolvePendingUserInputAnswer(question, completeDrafts[question.id]) === null,
      );
      setMissingQuestionId(missing?.id ?? null);
      focusAnswerField(missing?.id)?.scrollIntoView?.({ block: "nearest" });
      return;
    }
    setMissingQuestionId(null);
    setError(null);
    try {
      if (!(await context.onRespond(request.requestId, built)))
        setError({ kind: "respond", message: "Could not send answers. Your draft is saved." });
    } catch {
      setError({ kind: "respond", message: "Could not send answers. Your draft is saved." });
    }
  };

  const advanceOrSubmit = (index: number) => {
    const next = request.questions[index + 1];
    if (next) {
      focusAnswerField(next.id)?.scrollIntoView?.({ block: "nearest" });
      return;
    }
    void submit();
  };

  const dismiss = async () => {
    if (responding || context.unavailable) return;
    setError(null);
    try {
      const action = pendingUserInputDismissAction(request);
      const ok = await (action.type === "dismiss"
        ? context.onDismiss(action.requestId)
        : context.onDismissWithAnswer(action.requestId, action.answers));
      if (ok) return;
    } catch {
      // A rejected handler and a refused dismissal keep the card and its draft available.
    }
    setError({ kind: "dismiss", message: "Could not dismiss the request. Try again." });
  };

  return (
    <section
      data-pending-user-input-request-id={request.requestId}
      aria-label="Questions from the agent"
      className="my-2 overflow-hidden rounded-xl border border-border bg-card text-card-foreground shadow-sm"
    >
      <header className="flex items-center justify-between gap-3 border-b border-border px-4 py-3 sm:px-5">
        <div>
          <h2 className="text-sm font-semibold">Your input</h2>
          <p className="text-xs text-muted-foreground">
            Answer the questions below, then submit together.
          </p>
        </div>
        <div>
          <button
            type="button"
            aria-label="Dismiss question without answering"
            disabled={responding || context.unavailable}
            onClick={() => void dismiss()}
            className="rounded p-1.5 text-muted-foreground hover:bg-muted"
          >
            <XIcon className="size-4" />
          </button>
          {error?.kind === "dismiss" ? (
            <p role="alert" className="text-xs text-destructive">
              {error.message}
            </p>
          ) : null}
        </div>
      </header>
      <div className="divide-y divide-border">
        {request.questions.map((question, index) => (
          <QuestionField
            key={question.id}
            question={question}
            number={index + 1}
            answer={answers[question.id]}
            invalid={
              missingQuestionId === question.id &&
              resolvePendingUserInputAnswer(question, completeDrafts[question.id]) === null
            }
            disabled={responding}
            onFocus={() => focusQuestion(question)}
            onText={(text) =>
              usePendingUserInputDraftStore.getState().update(key, question, { text })
            }
            onOption={(option) =>
              usePendingUserInputDraftStore.getState().update(key, question, { option })
            }
            onEnter={() => advanceOrSubmit(index)}
            fieldRef={(handle) => {
              if (handle) fields.current.set(question.id, handle);
              else fields.current.delete(question.id);
            }}
            context={context}
            request={request}
          />
        ))}
      </div>
      <footer className="flex flex-wrap items-center justify-between gap-3 border-t border-border bg-muted/20 px-4 py-3 sm:px-5">
        <div className="text-xs text-muted-foreground" aria-live="polite">
          {context.unavailable
            ? "Reconnecting. Your answers are saved."
            : `${answerCount} of ${request.questions.length} answered`}
          {error?.kind === "respond" ? (
            <p role="alert" className="mt-1 text-destructive">
              {error.message}
            </p>
          ) : null}
        </div>
        {submitsWhenReady ? (
          <button
            type="button"
            aria-label={
              pendingTranscriptions > 0
                ? "Don't submit when the transcription lands"
                : "Don't submit when the thread is back in sync"
            }
            onClick={() => disarmQuestionSendWhenReady(key)}
            className="inline-flex items-center gap-2 rounded-md border border-primary/45 bg-primary/10 px-4 py-2 text-sm font-medium text-primary hover:bg-primary/15"
          >
            <MaterialDictationModeIcon mode="submit" className="size-3.5" />
            Submits when ready
            <XIcon className="size-3.5 opacity-70" />
          </button>
        ) : (
          <button
            type="button"
            disabled={responding || context.unavailable || blockedUploads}
            onClick={() => void submit()}
            className="rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
          >
            {responding ? "Sending…" : error?.kind === "respond" ? "Retry" : "Submit"}
          </button>
        )}
      </footer>
    </section>
  );
});

function QuestionField({
  question,
  number,
  answer,
  invalid,
  disabled,
  onFocus,
  onText,
  onOption,
  onEnter,
  fieldRef,
  context,
  request,
}: {
  question: UserInputQuestion;
  number: number;
  answer: PendingUserInputDraftAnswer | undefined;
  invalid: boolean;
  disabled: boolean;
  onFocus: () => void;
  onText: (text: string) => void;
  onOption: (value: string) => void;
  onEnter: () => void;
  fieldRef: (handle: QuestionAnswerFieldHandle | null) => void;
  context: InlinePendingUserInputContext;
  request: PendingUserInput;
}) {
  const id = useId();
  const answerField = useRef<QuestionAnswerFieldHandle | null>(null);
  const [attachmentError, setAttachmentError] = useState<string | null>(null);
  const target = questionAttachmentDraftId(
    context.environmentId,
    context.threadId,
    request.requestId,
    question.id,
  );
  const draft = useComposerDraftStore((state) => state.draftsByThreadKey[target]);
  const preparing = useQuestionAttachmentPreparation((state) => state.counts[target] ?? 0);
  const uploads = useAttachmentUploadStore(
    useShallow((state) =>
      Object.fromEntries(
        [...(draft?.images ?? []), ...(draft?.files ?? [])].map((attachment) => [
          attachment.id,
          state.uploadsByImageId[attachment.id],
        ]),
      ),
    ),
  );
  const attachments = [...(draft?.images ?? []), ...(draft?.files ?? [])];
  const canAttach =
    context.supportsAttachments && question.allowCustomAnswer !== false && !disabled;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fork: starts the upload of each attachment staged in this answer's draft
  useEffect(() => {
    if (!context.supportsAttachments) return;
    for (const image of [...(draft?.images ?? []), ...(draft?.files ?? [])]) {
      startAttachmentUpload({ environmentId: context.environmentId, image, draftTarget: target });
    }
  }, [draft?.images, draft?.files, context.environmentId, context.supportsAttachments, target]);
  const addFiles = async (files: File[]) => {
    if (!canAttach || files.length === 0) return;
    try {
      setAttachmentError(
        await stageQuestionAttachments({
          environmentId: context.environmentId,
          target,
          requestTargets: request.questions.map((item) =>
            questionAttachmentDraftId(
              context.environmentId,
              context.threadId,
              request.requestId,
              item.id,
            ),
          ),
          files,
          maxFileBytes: context.maxFileBytes,
          // Resolution removes this reservation; virtual unmount keeps it.
          isPending: () => (useQuestionAttachmentPreparation.getState().counts[target] ?? 0) > 0,
        }),
      );
    } catch {
      setAttachmentError("The attachment could not be prepared. Try again.");
    }
  };
  return (
    <div
      data-question-id={question.id}
      className="px-4 py-4 sm:px-5 sm:py-5"
      onFocusCapture={onFocus}
      onKeyDown={(event) => {
        if (
          disabled ||
          event.ctrlKey ||
          event.metaKey ||
          event.altKey ||
          event.target instanceof HTMLTextAreaElement ||
          event.target instanceof HTMLInputElement ||
          (event.target instanceof HTMLElement && event.target.isContentEditable)
        )
          return;
        if (!/^[1-9]$/.test(event.key)) return;
        const option = question.options[Number(event.key) - 1];
        if (option) {
          event.preventDefault();
          event.stopPropagation();
          onOption(option.value ?? option.label);
        }
      }}
      onDragOver={(event) => {
        if (canAttach) event.preventDefault();
      }}
      onDrop={(event) => {
        if (!canAttach) return;
        event.preventDefault();
        void addFiles(Array.from(event.dataTransfer.files));
      }}
    >
      <div className="mb-3 flex gap-3">
        <span className="flex size-6 shrink-0 items-center justify-center rounded-full bg-muted text-xs font-medium tabular-nums">
          {number}
        </span>
        <div>
          <p className="text-xs font-medium text-muted-foreground">{question.header}</p>
          <h3 id={`${id}-question`} className="mt-0.5 whitespace-pre-wrap text-sm font-medium">
            {question.question}
          </h3>
        </div>
      </div>
      <div
        className="space-y-1.5"
        data-mesura-owns-keys
        role="group"
        aria-labelledby={`${id}-question`}
      >
        {question.options.map((option, index) => {
          const value = option.value ?? option.label;
          const selected = answer?.selectedOptionValues?.includes(value) ?? false;
          return (
            <button
              type="button"
              key={value}
              aria-pressed={selected}
              disabled={disabled}
              onClick={() => onOption(value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && event.repeat) event.preventDefault();
              }}
              className={cn(
                "flex w-full items-center gap-3 rounded-lg border px-3 py-2.5 text-left focus-visible:outline-2 focus-visible:outline-primary",
                selected ? "border-primary/45 bg-primary/10" : "border-border hover:bg-muted/40",
              )}
            >
              <span
                className={cn(
                  "flex size-4 shrink-0 items-center justify-center border",
                  question.multiSelect ? "rounded" : "rounded-full",
                  selected
                    ? "border-primary bg-primary text-primary-foreground"
                    : "border-muted-foreground/50",
                )}
              >
                {selected ? <CheckIcon className="size-3" /> : null}
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-sm font-medium">{option.label}</span>
                {option.description && option.description !== option.label ? (
                  <span className="mt-0.5 block text-xs text-muted-foreground">
                    {option.description}
                  </span>
                ) : null}
              </span>
              {index < 9 ? <kbd className="text-3xs text-muted-foreground">{index + 1}</kbd> : null}
            </button>
          );
        })}
      </div>
      <div className="mb-1.5 mt-3 flex items-center justify-between gap-2">
        <label
          className="text-xs font-medium text-muted-foreground"
          onClick={() => answerField.current?.focus()}
        >
          {question.options.length ? "Additional detail" : "Your answer"}
        </label>
        {question.allowCustomAnswer !== false ? (
          <div className="flex items-center gap-1">
            {context.supportsAttachments ? (
              <AttachmentPicker
                label={`Attach files to ${question.question}`}
                // A video stages as a file attachment, which needs a file limit.
                includeVideos={context.maxFileBytes !== null}
                disabled={!canAttach || context.unavailable}
                trigger={
                  <button
                    type="button"
                    className="flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-primary disabled:opacity-50"
                  />
                }
                onFilesPicked={(files) => void addFiles(files)}
              >
                <PaperclipIcon className="size-4" />
              </AttachmentPicker>
            ) : null}
            <DictationStartButton
              compact
              disabled={disabled || context.unavailable}
              targetLabel={question.header || question.question}
              onBeforeStart={onFocus}
            />
          </div>
        ) : null}
      </div>
      <div>
        <QuestionAnswerEditor
          handleRef={(handle) => {
            answerField.current = handle;
            fieldRef(handle);
          }}
          describedBy={
            invalid
              ? `${id}-missing`
              : question.allowCustomAnswer === false
                ? `${id}-choice-only`
                : undefined
          }
          value={answer?.customAnswer ?? ""}
          disabled={disabled || question.allowCustomAnswer === false}
          ariaLabel={question.question}
          invalid={invalid}
          onChange={onText}
          onEnter={onEnter}
          onPaste={(event) => {
            if (event.clipboardData.files.length && canAttach) {
              event.preventDefault();
              void addFiles(Array.from(event.clipboardData.files));
            }
          }}
          placeholder={
            question.options.length ? "Add context to your selection…" : "Type your answer…"
          }
        />
        {question.allowCustomAnswer === false ? (
          <p id={`${id}-choice-only`} className="mt-1 text-xs text-muted-foreground">
            This provider accepts only a listed choice.
          </p>
        ) : null}
        {invalid ? (
          <p id={`${id}-missing`} role="alert" className="mt-1 text-xs text-destructive">
            Answer this question before submitting.
          </p>
        ) : null}
        {preparing > 0 ? (
          <p role="status" className="mt-2 text-xs text-muted-foreground">
            Preparing attachments…
          </p>
        ) : null}
        {attachments.map((attachment) => {
          const upload = uploads[attachment.id];
          return (
            <div
              key={attachment.id}
              className="mt-2 flex flex-wrap items-center gap-2 rounded-md border border-border px-2 py-1.5 text-xs"
            >
              <span className="min-w-0 flex-1 truncate">{attachment.name}</span>
              <span role="status">
                {upload?.status === "ready"
                  ? "Ready"
                  : upload?.status === "failed"
                    ? upload.reason
                    : `Uploading ${Math.round((upload?.progress ?? 0) * 100)}%`}
              </span>
              {upload?.status === "failed" ? (
                <button
                  type="button"
                  disabled={disabled || context.unavailable}
                  onClick={() =>
                    retryAttachmentUpload({
                      environmentId: context.environmentId,
                      image: attachment,
                      draftTarget: target,
                    })
                  }
                >
                  Retry upload
                </button>
              ) : null}
              <button
                type="button"
                disabled={disabled}
                aria-label={`Remove ${attachment.name}`}
                onClick={() => {
                  releaseDraftAttachment(attachment);
                  const store = useComposerDraftStore.getState();
                  if (attachment.type === "image") {
                    store.removeImage(target, attachment.id);
                    URL.revokeObjectURL(attachment.previewUrl);
                  } else store.removeFile(target, attachment.id);
                }}
              >
                <XIcon className="size-3.5" />
              </button>
            </div>
          );
        })}
        {attachmentError ? (
          <p role="alert" className="mt-1 text-xs text-destructive">
            {attachmentError}
          </p>
        ) : null}
      </div>
    </div>
  );
}
