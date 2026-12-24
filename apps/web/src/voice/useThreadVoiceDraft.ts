import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { createEnvironmentRpcCommand } from "@t3tools/client-runtime/state/runtime";
import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { msg, useMessages } from "gt-react";

import {
  countPreparingComposerImages,
  movePreparingComposerImagesToThread,
  usePreparingComposerImages,
} from "../components/chat/preparingComposerImages";
import {
  checkoutPullRequestUrlToLink,
  composerTargetKey,
  finalizePromotedDraftThreadByRef,
  useComposerDraftStore,
  type DraftId,
} from "../composerDraftStore";
import { connectionAtomRuntime } from "../connection/runtime";
import { draftSendGroup } from "../lib/draftThreadGroup";
import { readPendingWorkspaceDefault } from "../lib/draftWorkspaceDefaults";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentThreadShells } from "../state/threads";
import { useAtomCommand } from "../state/use-atom-command";
import {
  draftCallUnavailableReason,
  launchThreadForDraftCall,
  type DraftCallReadiness,
  type DraftCallSelection,
} from "./draftCall";
import type { ThreadVoiceDraft } from "./ThreadVoicePanel";

const launchThread = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "voice:launch-draft-thread",
  tag: ORCHESTRATION_V2_WS_METHODS.launchThread,
});

/**
 * Turns the draft into its thread when the shell arrives, outside React so an unmounted panel
 * still finalizes: the store's own promotion waits for a message or run an empty thread lacks.
 * No deadline, since the launch committed. Releases typed send's claim, which the launch kept.
 */
function finalizeWhenThreadArrives(
  threadRef: ScopedThreadRef,
  draftId: DraftId,
  sendInFlight: { current: boolean },
  linkCheckoutPullRequest: (threadRef: ScopedThreadRef, url: string) => void,
): void {
  const shellAtom = environmentThreadShells.quietThreadShellAtom(threadRef);
  const finalize = () => {
    const session = useComposerDraftStore.getState().getDraftSession(draftId);
    // Only the promotion this call started; otherwise another flow owns the draft's state.
    const promotedTo = session?.promotedTo;
    if (promotedTo && scopedThreadKey(promotedTo) === scopedThreadKey(threadRef)) {
      const pullRequestUrl = checkoutPullRequestUrlToLink(session);
      if (pullRequestUrl) linkCheckoutPullRequest(threadRef, pullRequestUrl);
      // Images still compressing follow the text, which finalization moves to the thread.
      movePreparingComposerImagesToThread(composerTargetKey(draftId), threadRef);
      finalizePromotedDraftThreadByRef(threadRef);
    }
    sendInFlight.current = false;
  };
  if (appAtomRegistry.get(shellAtom) !== null) {
    finalize();
    return;
  }
  const unsubscribe = appAtomRegistry.subscribe(shellAtom, (shell) => {
    if (shell === null) return;
    unsubscribe();
    finalize();
  });
}

/**
 * The draft side of a call for ChatView: null for a thread the server already has. A draft whose
 * first send needs more than a plain thread keeps the phone, disabled with the reason.
 */
export function useThreadVoiceDraft(input: {
  readonly threadRef: ScopedThreadRef | null;
  readonly isLocalDraft: boolean;
  /** The draft route's id. Only a draft on its own route can call: settings return there. */
  readonly routeDraftId: DraftId | null;
  readonly projectId: ProjectId | null;
  readonly canOperate: boolean;
  readonly multipleModels: boolean;
  readonly needsNewWorktree: boolean;
  readonly isSendBusy: boolean;
  readonly needsLoadBalancing: boolean;
  /** Typed send's claim on this draft; a call takes the same one while it launches the thread. */
  readonly sendInFlight: { current: boolean };
  readonly readPendingEnvironmentChange: () => unknown;
  readonly runtimeMode: RuntimeMode;
  readonly branch: string | null;
  readonly worktreePath: string | null;
  readonly readSelection: () => DraftCallSelection | undefined;
  readonly linkCheckoutPullRequest: (threadRef: ScopedThreadRef, url: string) => void;
}): ThreadVoiceDraft | null {
  const launch = useAtomCommand(launchThread, { reportFailure: false });
  const resolve = useMessages();
  const { threadRef, routeDraftId: draftId, projectId } = input;
  const draftSession = useComposerDraftStore((store) =>
    draftId === null ? null : store.getDraftSession(draftId),
  );
  const preparingImages = usePreparingComposerImages(
    draftId === null ? "" : composerTargetKey(draftId),
  );
  if (!input.isLocalDraft || threadRef === null || draftId === null) return null;

  const fixedReadiness = {
    canOperate: input.canOperate,
    hasProject: projectId !== null,
    multipleModels: input.multipleModels,
    needsNewWorktree: input.needsNewWorktree,
  };
  // Read again right before the launch: a typed send or a setting can change across the call's
  // history check, and refs and stores are only current at that moment.
  const readLiveReadiness = (): DraftCallReadiness => {
    const liveSession = useComposerDraftStore.getState().getDraftSession(draftId);
    return {
      ...fixedReadiness,
      sending: input.isSendBusy || input.sendInFlight.current || liveSession?.promotedTo != null,
      preparing:
        input.needsLoadBalancing ||
        input.readPendingEnvironmentChange() !== null ||
        readPendingWorkspaceDefault(draftId) !== null ||
        countPreparingComposerImages(composerTargetKey(draftId)) > 0,
    };
  };

  return {
    draftId,
    projectId,
    unavailableReason: draftCallUnavailableReason(
      {
        ...fixedReadiness,
        sending: input.isSendBusy || draftSession?.promotedTo != null,
        preparing: input.needsLoadBalancing || preparingImages.length > 0,
      },
      resolve,
    ),
    launchThread: async (expectedProjectId) => {
      // React Compiler cannot compile a throw inside the panel's try, so the check lives here.
      if (projectId !== expectedProjectId)
        throw new Error(resolve(msg("This draft moved to another project. Call again.")));
      const reason = draftCallUnavailableReason(readLiveReadiness(), resolve);
      // A draft without a project always has a reason, so the second test only narrows the type.
      if (reason !== null || projectId === null) throw new Error(reason ?? "");
      const session = useComposerDraftStore.getState().getDraftSession(draftId);
      await launchThreadForDraftCall(
        {
          threadRef,
          draftId,
          draftSession: session,
          projectId,
          runtimeMode: input.runtimeMode,
          branch: input.branch,
          worktreePath: input.worktreePath,
          group: draftSendGroup(session?.group, threadRef.environmentId),
          sendInFlight: input.sendInFlight,
          readSelection: input.readSelection,
          launchThread: (launchInput) =>
            launch({ environmentId: threadRef.environmentId, input: launchInput }),
        },
        resolve,
      );
      finalizeWhenThreadArrives(
        threadRef,
        draftId,
        input.sendInFlight,
        input.linkCheckoutPullRequest,
      );
    },
  };
}
