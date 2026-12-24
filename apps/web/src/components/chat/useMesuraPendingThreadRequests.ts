import { runWithCleanup } from "../../lib/runWithCleanup";
import { useEffect, useRef, useState } from "react";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  ProviderApprovalDecision,
  UserInputAttachments,
} from "@t3tools/contracts/providerPolicy";
import type { PendingThreadRequests } from "@t3tools/client-runtime/state/thread-requests";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { msg, useMessages } from "gt-react";
import { useStableCallback } from "../../hooks/useStableCallback";
import { createPendingUserInputProjection } from "../../pendingUserInput";
import { derivePendingApprovals, derivePendingUserInputs } from "../../session-logic";
import { readEnvironmentScope } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import { collectQuestionAttachments } from "../../pendingUserInputResponse";
import { registerQuestionResponder } from "../../dictation/questionSendWhenReady";

const NO_PENDING_REQUESTS: PendingThreadRequests = { approvals: [], userInputs: [] };

/** Questions keep their drafts in the feed while the composer remains a message draft. */
export function useMesuraPendingThreadRequests(input: {
  environmentId: EnvironmentId;
  activeThreadId: ThreadId | null;
  pendingRequests: PendingThreadRequests | null;
  supportsQuestionAttachments: boolean;
  maxFileAttachmentBytes: number | null;
  activeEnvironmentUnavailable: boolean;
  canOperateThread: boolean;
  setThreadError: (threadId: ThreadId, message: string | null) => void;
}) {
  const {
    environmentId,
    activeThreadId,
    supportsQuestionAttachments,
    maxFileAttachmentBytes,
    activeEnvironmentUnavailable,
    canOperateThread,
    setThreadError,
  } = input;
  const m = useMessages();
  const respondToThreadApproval = useOrchestrationCommand(threadEnvironment.respondToApproval, {
    reportFailure: false,
  });
  const respondToThreadUserInput = useOrchestrationCommand(threadEnvironment.respondToUserInput, {
    reportFailure: false,
  });
  const dismissThreadUserInput = useAtomCommand(threadEnvironment.dismissUserInput, {
    reportFailure: false,
  });
  const userInputResponsesInFlight = useRef(new Set<string>());
  const [respondingRequestIds, setRespondingRequestIds] = useState<RuntimeRequestId[]>([]);
  const [respondingUserInputRequestKeys, setRespondingUserInputRequestKeys] = useState<string[]>(
    [],
  );
  const pendingRequests = input.pendingRequests ?? NO_PENDING_REQUESTS;
  const pendingApprovals = derivePendingApprovals(pendingRequests.approvals);
  const [projectPendingUserInputs] = useState(createPendingUserInputProjection);
  const pendingUserInputs = projectPendingUserInputs(
    derivePendingUserInputs(pendingRequests.userInputs),
  );
  const activePendingApproval = pendingApprovals[0] ?? null;
  const activePendingUserInput = pendingUserInputs[0] ?? null;
  // Stable: every timeline row reads it from the row context.
  const onRespondToApproval = useStableCallback(
    async (requestId: RuntimeRequestId, decision: ProviderApprovalDecision) => {
      if (!activeThreadId || !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope))
        return;
      if (
        pendingApprovals.find((approval) => approval.requestId === requestId)
          ?.responseCapability !== "live"
      )
        return;

      setRespondingRequestIds((existing) =>
        existing.includes(requestId) ? existing : [...existing, requestId],
      );
      const result = await respondToThreadApproval({
        environmentId,
        input: {
          threadId: activeThreadId,
          requestId,
          decision,
        },
      });
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        setThreadError(
          activeThreadId,
          thrownErrorMessage(error, m) ?? m(msg("Failed to submit approval decision.")),
        );
      }
      setRespondingRequestIds((existing) => existing.filter((id) => id !== requestId));
      return result;
    },
  );

  // One respond, shared by an answer and by a dismissed answer; `describeFailure` words
  // the thread error for each.
  const sendUserInputResponse = async (
    requestId: RuntimeRequestId,
    answers: Record<string, unknown>,
    attachmentsByQuestionId: UserInputAttachments,
    describeFailure: (message: string) => string,
  ) => {
    if (!activeThreadId) return false;
    const responseKey = JSON.stringify([environmentId, activeThreadId, requestId]);
    if (userInputResponsesInFlight.current.has(responseKey)) return false;
    userInputResponsesInFlight.current.add(responseKey);
    setRespondingUserInputRequestKeys((existing) =>
      existing.includes(responseKey) ? existing : [...existing, responseKey],
    );
    return runWithCleanup(
      async () => {
        try {
          const result = await respondToThreadUserInput({
            environmentId,
            input: {
              threadId: activeThreadId,
              requestId,
              answers,
              ...(Object.keys(attachmentsByQuestionId).length > 0
                ? { attachmentsByQuestionId }
                : {}),
            },
          });
          if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
            const error = squashAtomCommandFailure(result);
            setThreadError(
              activeThreadId,
              describeFailure(
                error instanceof Error ? error.message : "Failed to submit user input.",
              ),
            );
          }
          return result._tag === "Success";
        } catch (error) {
          setThreadError(
            activeThreadId,
            describeFailure(
              error instanceof Error ? error.message : "Failed to submit user input.",
            ),
          );
          return false;
        }
      },
      () => {
        userInputResponsesInFlight.current.delete(responseKey);
        setRespondingUserInputRequestKeys((existing) =>
          existing.filter((id) => id !== responseKey),
        );
      },
    );
  };

  const onRespondToUserInput = async (
    requestId: RuntimeRequestId,
    answers: Record<string, unknown>,
  ) => {
    if (!activeThreadId || !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope))
      return false;
    const request = pendingUserInputs.find((entry) => entry.requestId === requestId);
    if (!request || request.responseCapability === "not_resumable" || activeEnvironmentUnavailable)
      return false;
    const attachments = collectQuestionAttachments({
      environmentId,
      threadId: activeThreadId,
      requestId,
      questions: request.questions,
    });
    if (attachments.status === "preparing") return false;
    if (attachments.status === "not-uploaded") {
      setThreadError(
        activeThreadId,
        "Wait for attachments to finish uploading, or remove failed uploads.",
      );
      return false;
    }
    return sendUserInputResponse(
      requestId,
      answers,
      attachments.attachmentsByQuestionId,
      (message) => message,
    );
  };

  // Mesura: the inline card's X on a question the provider cannot dismiss. It answers "dismissed"
  // through the same respond, without the draft's attachments, which the developer chose not to
  // send; one still preparing or failed therefore cannot hold the question open.
  const onDismissWithAnswer = async (
    requestId: RuntimeRequestId,
    answers: Record<string, unknown>,
  ) => {
    if (!activeThreadId || !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope))
      return false;
    const describeFailure = (message: string) => `Could not dismiss the question: ${message}`;
    const request = pendingUserInputs.find((entry) => entry.requestId === requestId);
    if (!request) return false;
    if (request.responseCapability === "not_resumable" || activeEnvironmentUnavailable) {
      setThreadError(activeThreadId, describeFailure("the agent can no longer receive answers."));
      return false;
    }
    return sendUserInputResponse(requestId, answers, {}, describeFailure);
  };

  // A dictated answer that submits itself goes through this thread's own respond while shown.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers with an external registry for the thread's lifetime and unregisters on cleanup
  useEffect(
    () =>
      activeThreadId
        ? registerQuestionResponder(environmentId, activeThreadId, onRespondToUserInput)
        : undefined,
    [activeThreadId, environmentId, onRespondToUserInput],
  );

  // Closes an async question without messaging the agent. The server records
  // the dismissal so every client removes the pending card.
  const onDismissUserInput = async (requestId: RuntimeRequestId) => {
    if (
      !activeThreadId ||
      activeEnvironmentUnavailable ||
      !readEnvironmentScope(environmentId, AuthOrchestrationOperateScope)
    )
      return false;
    const responseKey = JSON.stringify([environmentId, activeThreadId, requestId]);
    if (userInputResponsesInFlight.current.has(responseKey)) return false;
    userInputResponsesInFlight.current.add(responseKey);
    setRespondingUserInputRequestKeys((existing) =>
      existing.includes(responseKey) ? existing : [...existing, responseKey],
    );
    return runWithCleanup(
      async () => {
        try {
          const result = await dismissThreadUserInput({
            environmentId,
            input: { threadId: activeThreadId, requestId },
          });
          if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
            const error = squashAtomCommandFailure(result);
            setThreadError(
              activeThreadId,
              error instanceof Error ? error.message : "Failed to dismiss the question.",
            );
          }
          return result._tag === "Success";
        } catch (error) {
          setThreadError(
            activeThreadId,
            error instanceof Error ? error.message : "Failed to dismiss the question.",
          );
          return false;
        }
      },
      () => {
        userInputResponsesInFlight.current.delete(responseKey);
        setRespondingUserInputRequestKeys((existing) =>
          existing.filter((id) => id !== responseKey),
        );
      },
    );
  };

  // Mesura: the in-feed question cards' shared state (ADR-007). A request that cannot be
  // resumed, or a scope that no longer allows operating the thread, makes them read-only.
  const inlinePendingUserInput = (() =>
    activeThreadId
      ? {
          environmentId,
          threadId: activeThreadId,
          requests: pendingUserInputs,
          supportsAttachments: supportsQuestionAttachments,
          maxFileBytes: maxFileAttachmentBytes,
          unavailable: activeEnvironmentUnavailable || !canOperateThread,
          respondingRequestIds: pendingUserInputs
            .filter(
              (request) =>
                request.responseCapability === "not_resumable" ||
                respondingUserInputRequestKeys.includes(
                  JSON.stringify([environmentId, activeThreadId, request.requestId]),
                ),
            )
            .map((request) => request.requestId),
          onRespond: onRespondToUserInput,
          onDismiss: onDismissUserInput,
          onDismissWithAnswer,
        }
      : null)();

  return {
    pendingApprovals,
    pendingUserInputs,
    activePendingApproval,
    activePendingUserInput,
    respondingRequestIds,
    onRespondToApproval,
    onDismissUserInput,
    inlinePendingUserInput,
  };
}
