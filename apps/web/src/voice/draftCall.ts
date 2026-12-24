import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  OrchestrationV2ThreadLaunchInput,
  OrchestrationV2ThreadLaunchWorkspaceStrategy,
  ThreadGroup,
} from "@t3tools/contracts/orchestrationV2";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { msg } from "gt-react";

import {
  markPromotedDraftThreadByRef,
  restoreFailedDraftThread,
  type DraftId,
  type DraftSessionState,
} from "../composerDraftStore";
import type { MessageResolver } from "../i18n/messages";
import { newCommandId } from "../lib/utils";
import { DEFAULT_INTERACTION_MODE } from "../types";

/**
 * The server's title for a thread without messages. The first voice request seeds the real
 * title, so this one must stay the literal the server treats as untitled, never a translation.
 */
const UNTITLED_THREAD_TITLE = "New thread";

/** What a draft decides a call by: everything a typed first send would also wait for or refuse. */
export interface DraftCallReadiness {
  readonly canOperate: boolean;
  /** A typed send holds this draft, or already turns it into a thread. */
  readonly sending: boolean;
  /** Images, the workspace default or the machine choice are still settling. */
  readonly preparing: boolean;
  readonly hasProject: boolean;
  readonly multipleModels: boolean;
  /** The first send would create a new worktree, which needs the send's base and approval flow. */
  readonly needsNewWorktree: boolean;
}

/** Why a draft cannot start a call now, or null when the call can create the thread itself. */
export function draftCallUnavailableReason(
  readiness: DraftCallReadiness,
  resolve: MessageResolver,
): string | null {
  if (!readiness.canOperate)
    return resolve(msg("This connection cannot start threads on this environment."));
  if (readiness.sending) return resolve(msg("The thread is starting. Call once it opens."));
  if (readiness.preparing)
    return resolve(msg("This draft is still getting ready. Call again in a moment."));
  if (!readiness.hasProject) return resolve(msg("Choose a project before you call."));
  if (readiness.multipleModels)
    return resolve(msg("A call talks to one agent. Choose a single model first."));
  if (readiness.needsNewWorktree)
    return resolve(msg("Send a first message to set up the new worktree, then call."));
  return null;
}

/** The workspace a typed first send would launch a draft into, when it needs no new worktree. */
export function draftCallWorkspaceStrategy(
  branch: string | null,
  worktreePath: string | null,
): OrchestrationV2ThreadLaunchWorkspaceStrategy {
  const branchField = branch === null ? {} : { branch };
  return worktreePath
    ? { type: "existing_worktree", worktreePath, ...branchField }
    : { type: "root", ...branchField };
}

export interface DraftCallSelection {
  readonly providerAvailable: boolean;
  readonly selectedModelSelection: ModelSelection;
}

/** The draft a call turns into a thread, with the fields a typed first send would launch it with. */
export interface DraftCallThread {
  readonly threadRef: ScopedThreadRef;
  readonly draftId: DraftId | null;
  readonly draftSession: DraftSessionState | null;
  readonly projectId: ProjectId;
  readonly runtimeMode: RuntimeMode;
  readonly branch: string | null;
  readonly worktreePath: string | null;
  readonly group: ThreadGroup | undefined;
  /**
   * Typed send's claim on the draft. A launch takes it and keeps it on success: the caller
   * releases it once the draft has turned into its thread, so no typed send creates it again.
   */
  readonly sendInFlight: { current: boolean };
  readonly readSelection: () => DraftCallSelection | undefined;
  readonly launchThread: (
    input: OrchestrationV2ThreadLaunchInput,
  ) => Promise<AtomCommandResult<unknown, unknown>>;
}

/**
 * Launches the draft's thread with no message through typed send's server launch (Scratch folder,
 * group). Retries a failure once with the same command, which the server's receipt answers if only
 * the reply was lost; a final failure restores the draft and releases the claim. Outside React,
 * because it mutates the claim ref. Throws an Error whose message the call shows.
 */
export async function launchThreadForDraftCall(
  draft: DraftCallThread,
  resolve: MessageResolver,
): Promise<void> {
  const selection = draft.readSelection();
  if (!selection?.providerAvailable)
    throw new Error(resolve(msg("Select an available agent in the composer.")));
  if (draft.sendInFlight.current)
    throw new Error(resolve(msg("The thread is starting. Call once it opens.")));
  const threadId = draft.threadRef.threadId;
  markPromotedDraftThreadByRef(draft.threadRef);
  draft.sendInFlight.current = true;
  const launch: OrchestrationV2ThreadLaunchInput = {
    commandId: newCommandId(),
    creationSource: "web",
    threadId,
    projectId: draft.projectId,
    title: UNTITLED_THREAD_TITLE,
    modelSelection: selection.selectedModelSelection,
    runtimeMode: draft.runtimeMode,
    interactionMode: DEFAULT_INTERACTION_MODE,
    workspaceStrategy: draftCallWorkspaceStrategy(draft.branch, draft.worktreePath),
    ...(draft.group ? { group: draft.group } : {}),
  };
  let result = await draft.launchThread(launch);
  if (result._tag === "Failure") result = await draft.launchThread(launch);
  if (result._tag === "Failure") {
    draft.sendInFlight.current = false;
    if (draft.draftId !== null && draft.draftSession !== null) {
      restoreFailedDraftThread(draft.draftId, draft.draftSession, threadId);
    }
    throw new Error(
      thrownErrorMessage(squashAtomCommandFailure(result), resolve) ??
        resolve(msg("Could not start the thread for this call.")),
    );
  }
  untitledCallThreads.add(threadId);
}

/** Threads a call launched empty: their first voice request names them. */
const untitledCallThreads = new Set<ThreadId>();

/** Whether the next voice request in this thread should seed its title. */
export function callThreadAwaitsTitle(threadId: ThreadId): boolean {
  return untitledCallThreads.has(threadId);
}

/** The thread's first voice request was accepted, and with it the title seed. */
export function callThreadTitled(threadId: ThreadId): void {
  untitledCallThreads.delete(threadId);
}
