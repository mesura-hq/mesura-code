import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { PendingUserInputDraftAnswer } from "@t3tools/client-runtime/state/pending-user-input";
import {
  onThreadRequestsResolved,
  pruneResolvedUserInputDrafts,
  resolvedQuestionDraftKeys,
  type ThreadRequestsResolved,
  userInputDraftKey,
} from "@t3tools/client-runtime/state/thread-requests";
import { PROVIDER_SEND_TURN_MAX_ATTACHMENTS } from "@t3tools/contracts";
import type {
  EnvironmentId,
  RuntimeRequestId,
  ScopedThreadRef,
  ThreadContextRecord,
  ThreadId,
} from "@t3tools/contracts";
import { create } from "zustand";
import {
  validateComposerAttachmentFile,
  prepareComposerImageAttachment,
} from "./components/chat/composerAttachmentFiles";
import { DraftId, useComposerDraftStore } from "./composerDraftStore";
import {
  cancelPreparingComposerImages,
  countPreparingComposerImages,
  movePreparingComposerImagesToThread,
} from "./components/chat/preparingComposerImages";
import { releaseDraftAttachments, startAttachmentUpload } from "./lib/attachmentUploadQueue";
import {
  carryDisplacedCustomAnswerIntoPrompt,
  threadContextsReferencedByAnswer,
} from "./pendingUserInput";

/** Edited question answers, keyed by `userInputDraftKey`; suggested answers are not stored. */
export const usePendingUserInputAnswers = create<
  Record<string, Record<string, PendingUserInputDraftAnswer>>
>(() => ({}));
export const usePendingUserInputQuestionIndex = create<Record<string, number>>(() => ({}));

/** Mesura: runs on each resolution before the question drafts are pruned, to keep their chips. */
let beforeQuestionDraftsPruned = (_event: ThreadRequestsResolved): void => {};
export function setBeforeQuestionDraftsPruned(run: (event: ThreadRequestsResolved) => void): void {
  beforeQuestionDraftsPruned = run;
}

export function questionAttachmentDraftPrefix(
  environmentId: EnvironmentId,
  threadId: ThreadId,
): string {
  return `${encodeURIComponent(JSON.stringify(environmentId))}:question-${encodeURIComponent(JSON.stringify(threadId))}-`;
}

export function questionAttachmentDraftId(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  requestId: string,
  questionId: string,
): DraftId {
  return DraftId.make(
    `${questionAttachmentDraftPrefix(environmentId, threadId)}${encodeURIComponent(JSON.stringify([requestId, questionId]))}`,
  );
}

type OpenQuestionAttachmentDraft = {
  readonly draftId: DraftId;
  readonly requestKeys: ReadonlyArray<DraftId>;
};

const openQuestionDrafts = new Map<string, OpenQuestionAttachmentDraft>();

export function openQuestionAttachmentDraft(
  threadRef: ScopedThreadRef,
): OpenQuestionAttachmentDraft | null {
  return openQuestionDrafts.get(scopedThreadKey(threadRef)) ?? null;
}

export function countQuestionRequestAttachments(draftId: DraftId): number | null {
  for (const draft of openQuestionDrafts.values()) {
    if (draft.draftId === draftId) return countQuestionAttachments(draft.requestKeys);
  }
  return null;
}

export function trackOpenQuestionAttachmentDraft(
  threadRef: ScopedThreadRef,
  draft: OpenQuestionAttachmentDraft,
): () => void {
  const key = scopedThreadKey(threadRef);
  openQuestionDrafts.set(key, draft);
  return () => {
    if (openQuestionDrafts.get(key) === draft) openQuestionDrafts.delete(key);
  };
}

export const useQuestionAttachmentPreparation = create<{ counts: Record<string, number> }>(() => ({
  counts: {},
}));

export function countQuestionAttachments(keys: ReadonlyArray<DraftId>): number {
  const store = useComposerDraftStore.getState();
  const { counts } = useQuestionAttachmentPreparation.getState();
  return keys.reduce((total, key) => {
    const draft = store.getComposerDraft(key);
    return total + (draft?.images.length ?? 0) + (draft?.files.length ?? 0) + (counts[key] ?? 0);
  }, 0);
}

export function changeQuestionAttachmentPreparation(key: DraftId, delta: number): void {
  useQuestionAttachmentPreparation.setState((state) =>
    delta < 0 && !(key in state.counts)
      ? state
      : {
          counts: { ...state.counts, [key]: Math.max(0, (state.counts[key] ?? 0) + delta) },
        },
  );
}

/** Releases the draft's attachments except `keepIds`, which have moved to another draft. */
export function clearQuestionAttachmentDraft(
  key: DraftId,
  keepIds: ReadonlySet<string> = new Set(),
): void {
  const store = useComposerDraftStore.getState();
  const draft = store.getComposerDraft(key);
  if (draft) {
    releaseDraftAttachments([...draft.images, ...draft.files].filter(({ id }) => !keepIds.has(id)));
    for (const image of draft.images) {
      if (!keepIds.has(image.id) && image.previewUrl.startsWith("blob:")) {
        URL.revokeObjectURL(image.previewUrl);
      }
    }
  }
  store.clearComposerContent(key);
  if (countPreparingComposerImages(key) > 0) cancelPreparingComposerImages(key);
  useQuestionAttachmentPreparation.setState(({ counts }) => {
    const next = { ...counts };
    delete next[key];
    return { counts: next };
  });
}

/** Clears the thread's question attachment drafts for explicitly resolved requests or a deleted thread. */
function pruneResolvedQuestionAttachmentDrafts(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  resolvedRequestIds: ReadonlyArray<string> | "deleted",
): void {
  const keys = new Set([
    ...Object.keys(useComposerDraftStore.getState().draftsByThreadKey),
    ...Object.keys(useQuestionAttachmentPreparation.getState().counts),
  ]);
  const prefix = questionAttachmentDraftPrefix(environmentId, threadId);
  for (const key of resolvedQuestionDraftKeys(keys, prefix, resolvedRequestIds)) {
    clearQuestionAttachmentDraft(DraftId.make(key));
  }
}

/** Stage question files in the same drafts and upload queue as composer attachments. */
export async function stageQuestionAttachments(input: {
  environmentId: EnvironmentId;
  target: DraftId;
  requestTargets: ReadonlyArray<DraftId>;
  files: ReadonlyArray<File>;
  maxFileBytes: number | null;
  isPending: () => boolean;
}): Promise<string | null> {
  let error: string | null = null;
  const accepted: Array<Extract<ReturnType<typeof validateComposerAttachmentFile>, { ok: true }>> =
    [];
  let reserved = countQuestionAttachments(input.requestTargets);
  for (const file of input.files) {
    if (reserved >= PROVIDER_SEND_TURN_MAX_ATTACHMENTS) {
      error = `You can attach up to ${PROVIDER_SEND_TURN_MAX_ATTACHMENTS} files per request.`;
      continue;
    }
    const validated = validateComposerAttachmentFile(file, input.maxFileBytes);
    if (!validated.ok) {
      error = validated.error;
      continue;
    }
    accepted.push(validated);
    reserved += 1;
  }
  changeQuestionAttachmentPreparation(input.target, accepted.length);
  try {
    for (const item of accepted) {
      if (!input.isPending()) break;
      const prepared =
        item.kind === "image"
          ? await prepareComposerImageAttachment(item.file)
          : { ok: true as const, attachment: item.attachment };
      if (!prepared.ok) {
        error = prepared.error;
        continue;
      }
      const attachment = prepared.attachment;
      if (!input.isPending()) {
        if (attachment.type === "image") URL.revokeObjectURL(attachment.previewUrl);
        break;
      }
      const store = useComposerDraftStore.getState();
      const ids =
        attachment.type === "image"
          ? store.addImages(input.target, [attachment])
          : store.addFiles(input.target, [attachment], { appendReference: false });
      if (ids.includes(attachment.id))
        startAttachmentUpload({
          environmentId: input.environmentId,
          image: attachment,
          draftTarget: input.target,
        });
      else if (attachment.type === "image") URL.revokeObjectURL(attachment.previewUrl);
    }
  } finally {
    changeQuestionAttachmentPreparation(input.target, -accepted.length);
  }
  return error;
}
/**
 * Stop cancels an open question and a provider timeout expires it; neither sent
 * the typed answers, so they move to the thread's own draft (not a queued-message
 * edit the composer may be showing) with the thread chips they reference and
 * every file or image attached to them.
 */
function returnUnsentAnswersToThreadDraft(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  unansweredRequestIds: ReadonlyArray<RuntimeRequestId>,
): void {
  const answers = usePendingUserInputAnswers.getState();
  const store = useComposerDraftStore.getState();
  appendUnsentAnswersToThreadDraft(
    environmentId,
    threadId,
    unansweredRequestIds.flatMap((requestId) =>
      Object.entries(answers[userInputDraftKey(environmentId, threadId, requestId)] ?? {}).map(
        ([questionId, { customAnswer }]) => ({
          customAnswer,
          threadContexts:
            store.getComposerDraft(
              questionAttachmentDraftId(environmentId, threadId, requestId, questionId),
            )?.threadContexts ?? [],
        }),
      ),
    ),
  );
  const target = scopeThreadRef(environmentId, threadId);
  const threadPrefix = questionAttachmentDraftPrefix(environmentId, threadId);
  const preparingKeys = Object.keys(useQuestionAttachmentPreparation.getState().counts);
  const unansweredKeys = new Set(
    resolvedQuestionDraftKeys(
      [...preparingKeys, ...Object.keys(store.draftsByThreadKey)],
      threadPrefix,
      unansweredRequestIds,
    ),
  );
  const wasUnanswered = (key: string) => unansweredKeys.has(key);
  for (const key of preparingKeys.filter(wasUnanswered)) {
    movePreparingComposerImagesToThread(key, target);
  }
  const questionDrafts = Object.entries(store.draftsByThreadKey).filter(([key]) =>
    wasUnanswered(key),
  );
  const images = questionDrafts.flatMap(([, draft]) => draft.images);
  const files = questionDrafts.flatMap(([, draft]) => draft.files);
  if (images.length === 0 && files.length === 0) return;
  store.addImages(target, images);
  store.addFiles(target, files);
  const moved = useComposerDraftStore.getState().getComposerDraft(target);
  const movedIds = new Set([...(moved?.images ?? []), ...(moved?.files ?? [])].map(({ id }) => id));
  // Only a mounted composer re-serializes images, so carry their saved copies for a reload.
  void store.appendPersistedAttachments(
    target,
    images,
    questionDrafts.flatMap(([, draft]) => draft.persistedAttachments),
  );
  for (const [key] of questionDrafts) clearQuestionAttachmentDraft(DraftId.make(key), movedIds);
}

/** Appends unsent answers to the thread's own draft, with the thread chips each one references. */
export function appendUnsentAnswersToThreadDraft(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  unsent: ReadonlyArray<{
    readonly customAnswer: string | undefined;
    readonly threadContexts: ReadonlyArray<ThreadContextRecord>;
  }>,
): void {
  const store = useComposerDraftStore.getState();
  const target = scopeThreadRef(environmentId, threadId);
  const currentPrompt = store.getComposerDraft(target)?.prompt ?? "";
  let prompt = currentPrompt;
  const threadContexts: ThreadContextRecord[] = [];
  for (const answer of unsent) {
    const nextPrompt = carryDisplacedCustomAnswerIntoPrompt(prompt, answer.customAnswer);
    if (nextPrompt === prompt) continue;
    prompt = nextPrompt;
    threadContexts.push(
      ...threadContextsReferencedByAnswer(answer.customAnswer ?? "", answer.threadContexts),
    );
  }
  if (prompt !== currentPrompt) {
    store.setPrompt(target, prompt);
    store.addThreadContexts(target, threadContexts, { appendReference: false });
  }
}

// Resolution can come from anywhere: another device, an interrupt, the turn
// ending, or a reload over drafts for requests resolved meanwhile. One listener,
// so unsent answers and their chips are read before their drafts are pruned.
onThreadRequestsResolved((event) => {
  const { environmentId, threadId, unansweredRequestIds } = event;
  const resolvedRequestIds = event.deleted ? "deleted" : event.resolvedRequestIds;
  beforeQuestionDraftsPruned(event);
  returnUnsentAnswersToThreadDraft(environmentId, threadId, unansweredRequestIds);
  usePendingUserInputAnswers.setState(
    (existing) =>
      pruneResolvedUserInputDrafts(existing, environmentId, threadId, resolvedRequestIds),
    true,
  );
  usePendingUserInputQuestionIndex.setState(
    (existing) =>
      pruneResolvedUserInputDrafts(existing, environmentId, threadId, resolvedRequestIds),
    true,
  );
  pruneResolvedQuestionAttachmentDrafts(environmentId, threadId, resolvedRequestIds);
});
