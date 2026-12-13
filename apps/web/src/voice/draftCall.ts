import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { msg } from "gt-react";
import type { CreateThreadInput, SetThreadGroupInput } from "@t3tools/client-runtime/operations";
import {
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type {
  ModelSelection,
  ProjectId,
  RuntimeMode,
  ScopedThreadRef,
  ThreadGroup,
} from "@t3tools/contracts";

import {
  markPromotedDraftThreadByRef,
  restoreFailedDraftThread,
  type DraftId,
  type DraftSessionState,
} from "../composerDraftStore";
import { m, type MessageResolver } from "../i18n/messages";
import { DEFAULT_INTERACTION_MODE } from "../types";

/**
 * The server's title for a thread without messages. The first voice request seeds the real
 * title, so this one must stay the literal the server treats as untitled, never a translation.
 */
const UNTITLED_THREAD_TITLE = "New thread";

/** What a draft decides a call by: everything a typed first send would also check. */
export interface DraftCallReadiness {
  readonly canOperate: boolean;
  readonly hasProject: boolean;
  readonly multipleModels: boolean;
  /** The first send would create a new worktree, which only a turn can prepare. */
  readonly needsNewWorktree: boolean;
  /** A send already turns this draft into a thread. */
  readonly sending: boolean;
}

/** Why a draft cannot start a call yet, or null when the call can create the thread itself. */
export function draftCallUnavailableReason(
  readiness: DraftCallReadiness,
  resolve: MessageResolver = m,
): string | null {
  if (!readiness.canOperate)
    return resolve(msg("This connection cannot start threads on this environment."));
  if (readiness.sending) return resolve(msg("The thread is starting. Call once it opens."));
  if (!readiness.hasProject) return resolve(msg("Choose a project before you call."));
  if (readiness.multipleModels)
    return resolve(msg("A call talks to one agent. Choose a single model first."));
  if (readiness.needsNewWorktree)
    return resolve(msg("Send a first message to set up the new worktree, then call."));
  return null;
}

export interface DraftCallSelection {
  readonly providerAvailable: boolean;
  readonly selectedModelSelection: ModelSelection;
}

/** The draft a call turns into a thread, with the fields a typed first send would create it with. */
export interface DraftCallThread {
  readonly threadRef: ScopedThreadRef;
  readonly draftId: DraftId | null;
  readonly draftSession: DraftSessionState | null;
  readonly projectId: ProjectId;
  readonly runtimeMode: RuntimeMode;
  readonly branch: string | null;
  readonly worktreePath: string | null;
  readonly group: ThreadGroup | undefined;
  readonly readSelection: () => DraftCallSelection | undefined;
  readonly createThread: (input: CreateThreadInput) => Promise<AtomCommandResult<unknown, unknown>>;
  readonly setGroup: (input: SetThreadGroupInput) => Promise<AtomCommandResult<unknown, unknown>>;
}

/**
 * Creates the server thread a draft stands for, without a message, so a call can start in it.
 * The draft is marked as promoting first, as a typed send does, so no other flow reuses it; a
 * failure restores it. Throws an Error whose message the call shows.
 */
export async function createThreadForDraftCall(draft: DraftCallThread): Promise<void> {
  const selection = draft.readSelection();
  if (!selection?.providerAvailable) throw new Error("Select an available agent in the composer.");
  const threadId = draft.threadRef.threadId;
  markPromotedDraftThreadByRef(draft.threadRef);
  const result = await draft.createThread({
    threadId,
    projectId: draft.projectId,
    title: UNTITLED_THREAD_TITLE,
    modelSelection: selection.selectedModelSelection,
    runtimeMode: draft.runtimeMode,
    interactionMode: DEFAULT_INTERACTION_MODE,
    branch: draft.branch,
    worktreePath: draft.worktreePath,
  });
  if (result._tag === "Failure") {
    if (draft.draftId !== null && draft.draftSession !== null) {
      restoreFailedDraftThread(draft.draftId, draft.draftSession, threadId);
    }
    const error = squashAtomCommandFailure(result);
    throw new Error(thrownErrorMessage(error) ?? "Could not create the thread for this call.");
  }
  // The group is a placement, not the call's subject: a rejected group leaves the call running.
  if (draft.group) void draft.setGroup({ threadId, group: draft.group });
}
