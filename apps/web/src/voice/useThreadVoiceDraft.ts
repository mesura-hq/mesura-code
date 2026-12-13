import type { ProjectId, RuntimeMode, ScopedThreadRef } from "@t3tools/contracts";
import { useMessages } from "gt-react";

import {
  finalizePromotedDraftThreadByRef,
  type DraftId,
  type DraftSessionState,
} from "../composerDraftStore";
import { draftSendGroup } from "../lib/draftThreadGroup";
import { threadEnvironment } from "../state/threads";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import {
  createThreadForDraftCall,
  draftCallUnavailableReason,
  type DraftCallReadiness,
  type DraftCallSelection,
} from "./draftCall";
import type { ThreadVoiceDraft } from "./ThreadVoicePanel";

/**
 * The draft side of a call for ChatView: null for a thread the server already has. A draft whose
 * first send needs more than a plain thread keeps the phone, disabled with the reason.
 */
export function useThreadVoiceDraft(input: {
  readonly threadRef: ScopedThreadRef | null;
  readonly isLocalDraft: boolean;
  readonly draftId: DraftId | null;
  readonly draftSession: DraftSessionState | null;
  readonly projectId: ProjectId | null;
  readonly readiness: Omit<DraftCallReadiness, "hasProject" | "sending">;
  readonly runtimeMode: RuntimeMode;
  readonly branch: string | null;
  readonly worktreePath: string | null;
  readonly readSelection: () => DraftCallSelection | undefined;
}): ThreadVoiceDraft | null {
  const createThread = useOrchestrationCommand(threadEnvironment.create, { reportFailure: false });
  const setGroup = useOrchestrationCommand(threadEnvironment.setGroup, { reportFailure: false });
  const resolve = useMessages();
  const { threadRef, projectId, draftSession } = input;
  if (!input.isLocalDraft || threadRef === null) return null;
  return {
    projectId,
    unavailableReason: draftCallUnavailableReason(
      {
        ...input.readiness,
        hasProject: projectId !== null,
        sending: draftSession?.promotedTo != null,
      },
      resolve,
    ),
    createThread: async () => {
      if (projectId === null) throw new Error("Choose a project before you call.");
      await createThreadForDraftCall({
        threadRef,
        draftId: input.draftId,
        draftSession,
        projectId,
        runtimeMode: input.runtimeMode,
        branch: input.branch,
        worktreePath: input.worktreePath,
        group: draftSendGroup(draftSession?.group, threadRef.environmentId),
        readSelection: input.readSelection,
        createThread: (create) =>
          createThread({ environmentId: threadRef.environmentId, input: create }),
        setGroup: (group) => setGroup({ environmentId: threadRef.environmentId, input: group }),
      });
    },
    onThreadReady: () => finalizePromotedDraftThreadByRef(threadRef),
  };
}
