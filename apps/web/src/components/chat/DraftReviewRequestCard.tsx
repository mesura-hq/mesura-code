import { msg, useMessages } from "gt-react";
import type { MessageResolver } from "../../i18n/messages";
import { useEffect, useRef } from "react";
import { RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import { PROVIDER_SEND_TURN_MAX_INPUT_CHARS } from "@t3tools/contracts/chatAttachment";
import { draftReviewReply, type DraftReviewDefinition } from "@t3tools/contracts/draftReview";
import type {
  OrchestrationV2TurnItem,
  OrchestrationV2ProjectedTurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { MailIcon } from "lucide-react";
import { DraftReviewCard, type ReviewDraftText } from "./DraftReviewCard";
import { SlackDraftIcon, WhatsAppDraftIcon } from "./DraftChannelIcons";
import type { InlinePendingUserInputContext } from "./InlinePendingUserInputCard";
import type { PendingUserInput } from "../../session-logic";
import {
  EMPTY_QUESTION_ANSWERS,
  pendingUserInputRequestKey,
  useDraftReviewStore,
} from "../../pendingUserInputDraftStore";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { newCommandId } from "../../lib/utils";

const channelLabels = new Map([
  ["email", msg("Email")],
  ["whatsapp", msg("WhatsApp")],
  ["slack", msg("Slack")],
  ["text", msg("Plain text")],
]);
function presentation(draft: DraftReviewDefinition, resolve: MessageResolver) {
  const label = channelLabels.get(draft.channel);
  return {
    label: draft.channelLabel ?? (label ? resolve(label) : draft.channel),
    icon:
      draft.channel === "email" ? (
        <MailIcon className="size-4" />
      ) : draft.channel === "slack" ? (
        <SlackDraftIcon className="size-4" />
      ) : draft.channel === "whatsapp" ? (
        <WhatsAppDraftIcon className="size-4" />
      ) : undefined,
    fields: draft.fields,
  };
}
function originalText(draft: DraftReviewDefinition): ReviewDraftText {
  return {
    body: draft.body,
    fields: Object.fromEntries(draft.fields.map((field) => [field.id, field.value])),
  };
}

export function PendingDraftReviewCard({
  request,
  context,
}: {
  request: PendingUserInput & { draftReview: DraftReviewDefinition };
  context: InlinePendingUserInputContext;
}) {
  const resolve = useMessages();
  const dispatch = useOrchestrationCommand(orchestrationEnvironment.v2.dispatchCommand, {
    reportFailure: false,
  });
  const key = pendingUserInputRequestKey(
    context.environmentId,
    context.threadId,
    request.requestId,
  );
  const answers = useDraftReviewStore(
    (state) => state.requests[key]?.answers ?? EMPTY_QUESTION_ANSWERS,
  );
  const container = useRef<HTMLDivElement>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- handles the timeline's imperative focus request after a virtualized card mounts
  useEffect(() => {
    if (context.focusRequestId !== request.requestId || context.unavailable) return;
    const field = container.current?.querySelector("textarea");
    if (!field) return;
    field.focus({ preventScroll: true });
    field.scrollIntoView({ block: "nearest" });
    context.onQuestionFocused?.();
  }, [context, request.requestId]);
  const draft = request.draftReview;
  const original = originalText(draft);
  const value = {
    body: answers.body?.customAnswer ?? original.body,
    fields: Object.fromEntries(
      draft.fields.map((field) => [
        field.id,
        answers[`field:${field.id}`]?.customAnswer ?? field.value,
      ]),
    ),
  };
  const reply = {
    body: value.body,
    ...Object.fromEntries(
      draft.fields.map((field) => [`field:${field.id}`, value.fields[field.id] ?? ""]),
    ),
  };
  const onChange = (next: ReviewDraftText) => {
    const store = useDraftReviewStore.getState();
    for (const question of request.questions) {
      const text = question.id === "body" ? next.body : (next.fields[question.id.slice(6)] ?? "");
      const current = question.id === "body" ? value.body : value.fields[question.id.slice(6)];
      if (text !== current) store.update(key, question, { text });
    }
  };
  return (
    <div ref={container} data-pending-user-input-request-id={request.requestId}>
      <DraftReviewCard
        title={draft.title}
        presentation={presentation(draft, resolve)}
        original={original}
        value={value}
        status="pending"
        oversized={
          draftReviewReply({
            ...draft,
            body: value.body,
            fields: draft.fields.map((field) => ({
              ...field,
              value: value.fields[field.id] ?? "",
            })),
          }).length > PROVIDER_SEND_TURN_MAX_INPUT_CHARS
        }
        unavailable={
          context.unavailable ||
          request.responseCapability === "not_resumable" ||
          context.respondingRequestIds.includes(request.requestId)
        }
        onChange={onChange}
        onConfirm={async () => {
          if (!(await context.onRespond(request.requestId, reply)))
            throw new Error("Draft delivery failed.");
        }}
        onDismiss={async () => {
          const result = await dispatch({
            environmentId: context.environmentId,
            input: {
              type: "runtime-request.respond",
              commandId: newCommandId(),
              threadId: context.threadId,
              requestId: request.requestId,
              decision: "cancel",
              answers: reply,
            },
          });
          if (result._tag !== "Success") throw new Error("Draft dismissal failed.");
        }}
        onReopen={() => {}}
      />
    </div>
  );
}

export function DraftReviewHistoryCard({
  item,
  context,
  visibility,
}: {
  item: Extract<OrchestrationV2TurnItem, { type: "user_input_request" }> & {
    draftReview: DraftReviewDefinition;
  };
  context: InlinePendingUserInputContext;
  visibility: OrchestrationV2ProjectedTurnItem["visibility"];
}) {
  const resolve = useMessages();
  const dispatch = useOrchestrationCommand(orchestrationEnvironment.v2.dispatchCommand, {
    reportFailure: false,
  });
  // Inherited history belongs to another thread. Reopening it would mutate its source.
  const canReopen = visibility === "local" && item.threadId === context.threadId;
  const original = originalText(item.draftReview);
  const answers = item.questionAnswer?.answers;
  const value = answers
    ? {
        body: typeof answers.body === "string" ? answers.body : original.body,
        fields: Object.fromEntries(
          item.draftReview.fields.map((field) => [
            field.id,
            typeof answers[`field:${field.id}`] === "string"
              ? (answers[`field:${field.id}`] as string)
              : field.value,
          ]),
        ),
      }
    : original;
  const key = pendingUserInputRequestKey(context.environmentId, context.threadId, item.requestId);
  const localAnswers = useDraftReviewStore(
    (state) => state.requests[key]?.answers ?? EMPTY_QUESTION_ANSWERS,
  );
  // A different tab can confirm while this tab has unsaved edits.
  const unconfirmed = canReopen
    ? item.questions.filter((question) => {
        const text = localAnswers[question.id]?.customAnswer;
        return text !== undefined && text !== answers?.[question.id];
      })
    : [];
  return (
    <>
      <DraftReviewCard
        title={item.draftReview.title}
        presentation={presentation(item.draftReview, resolve)}
        original={original}
        value={value}
        status={item.status === "completed" ? "confirmed" : "dismissed"}
        unavailable={context.unavailable}
        readOnly={!canReopen}
        revised={item.draftReviewRevisedBy !== undefined}
        onChange={() => {}}
        onConfirm={async () => {}}
        onDismiss={() => {}}
        onReopen={async () => {
          if (!canReopen) return;
          const result = await dispatch({
            environmentId: context.environmentId,
            input: {
              type: "draft-review.reopen",
              commandId: newCommandId(),
              threadId: context.threadId,
              requestId: item.requestId,
            },
          });
          if (result._tag !== "Success") throw new Error("Draft reopen failed.");
          context.onDraftReopened?.(RuntimeRequestId.make(`${item.requestId}:revision`));
        }}
      />
      {unconfirmed.length > 0 && (
        <details className="px-4 py-2 text-sm">
          <summary>{resolve(msg("Unconfirmed edits from this tab"))}</summary>
          {unconfirmed.map((question) => (
            <div key={question.id} className="py-2">
              <strong>
                {question.id === "body" ? resolve(msg("Draft text")) : question.header}
              </strong>
              <p className="whitespace-pre-wrap wrap-anywhere">
                {localAnswers[question.id]?.customAnswer}
              </p>
            </div>
          ))}
        </details>
      )}
    </>
  );
}
