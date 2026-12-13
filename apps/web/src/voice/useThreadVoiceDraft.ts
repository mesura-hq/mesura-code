import { createEnvironmentRpcCommand } from "@t3tools/client-runtime/state/runtime";
import {
  ORCHESTRATION_V2_WS_METHODS,
  type ProjectId,
  type RuntimeMode,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { useMessages } from "gt-react";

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
import { m } from "../i18n/messages";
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

/** How long a launched thread may take to reach this client before its draft stops waiting. */
const LAUNCHED_THREAD_ARRIVAL_TIMEOUT_MS = 5 * 60_000;

/**
 * Turns the draft into its launched thread once the thread's shell reaches this client, whatever
 * the call does meanwhile: the route swap needs the shell, and an empty thread never meets the
 * promotion subscriber's message-or-run condition. It runs outside React, so a panel that
 * unmounts or gives up waiting still leaves no draft promoting forever.
 */
function finalizeWhenThreadArrives(
  threadRef: ScopedThreadRef,
  draftId: DraftId,
  linkCheckoutPullRequest: (threadRef: ScopedThreadRef, url: string) => void,
): void {
  const shellAtom = environmentThreadShells.quietThreadShellAtom(threadRef);
  const finalize = () => {
    const session = useComposerDraftStore.getState().getDraftSession(draftId);
    const pullRequestUrl = checkoutPullRequestUrlToLink(session);
    if (pullRequestUrl) linkCheckoutPullRequest(threadRef, pullRequestUrl);
    // Images still compressing follow the text, which finalization moves to the thread.
    movePreparingComposerImagesToThread(composerTargetKey(draftId), threadRef);
    finalizePromotedDraftThreadByRef(threadRef);
  };
  if (appAtomRegistry.get(shellAtom) !== null) {
    finalize();
    return;
  }
  const timeout = setTimeout(() => unsubscribe(), LAUNCHED_THREAD_ARRIVAL_TIMEOUT_MS);
  const unsubscribe = appAtomRegistry.subscribe(shellAtom, (shell) => {
    if (shell === null) return;
    clearTimeout(timeout);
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
    launchThread: async () => {
      const reason = draftCallUnavailableReason(readLiveReadiness(), m);
      // A draft without a project always has a reason, so the second test only narrows the type.
      if (reason !== null || projectId === null) throw new Error(reason ?? "");
      const session = useComposerDraftStore.getState().getDraftSession(draftId);
      await launchThreadForDraftCall({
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
      });
      finalizeWhenThreadArrives(threadRef, draftId, input.linkCheckoutPullRequest);
    },
  };
}
