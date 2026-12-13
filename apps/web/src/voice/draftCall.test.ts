// Entry points: draftCallUnavailableReason, which decides whether a draft's phone can call, and
// createThreadForDraftCall, which the phone runs on a draft before the call starts.
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { describe, expect, it, vi } from "vite-plus/test";

import { DraftId, useComposerDraftStore } from "../composerDraftStore";
import {
  createThreadForDraftCall,
  draftCallUnavailableReason,
  type DraftCallReadiness,
  type DraftCallThread,
} from "./draftCall";

const environmentId = EnvironmentId.make("environment-local");
const projectId = ProjectId.make("project-1");
const threadId = ThreadId.make("thread-draft-1");
const draftId = DraftId.make("draft-1");
const threadRef = scopeThreadRef(environmentId, threadId);
const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.5" };

const ready: DraftCallReadiness = {
  canOperate: true,
  hasProject: true,
  multipleModels: false,
  needsNewWorktree: false,
  sending: false,
};

/** A fresh store holding one ordinary draft for the project, as New thread leaves it. */
function setup() {
  useComposerDraftStore.setState({
    draftsByThreadKey: {},
    draftThreadsByThreadKey: {},
    logicalProjectDraftThreadKeyByLogicalProjectKey: {},
    backgroundSubmissionThreadKeys: {},
    promotedDraftRedirects: {},
  });
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(scopeProjectRef(environmentId, projectId), draftId, { threadId });
}

function draftCall(overrides: Partial<DraftCallThread> = {}): DraftCallThread {
  return {
    threadRef,
    draftId,
    draftSession: useComposerDraftStore.getState().getDraftSession(draftId),
    projectId,
    runtimeMode: "full-access",
    branch: "main",
    worktreePath: null,
    group: undefined,
    readSelection: () => ({ providerAvailable: true, selectedModelSelection: modelSelection }),
    createThread: vi.fn(async () => ({ _tag: "Success", value: undefined }) as never),
    setGroup: vi.fn(async () => ({ _tag: "Success", value: undefined }) as never),
    ...overrides,
  };
}

const promotedTo = () => useComposerDraftStore.getState().getDraftSession(draftId)?.promotedTo;

describe("draft call availability", () => {
  it("lets a plain draft call", () => {
    expect(draftCallUnavailableReason(ready)).toBeNull();
  });

  it("keeps the phone off with a reason for each draft a call cannot create", () => {
    // Each reason names what the user does next, so none of them may be empty.
    for (const blocked of [
      { canOperate: false },
      { sending: true },
      { hasProject: false },
      { multipleModels: true },
      { needsNewWorktree: true },
    ]) {
      expect(draftCallUnavailableReason({ ...ready, ...blocked })).toMatch(/\S/);
    }
    expect(draftCallUnavailableReason({ ...ready, needsNewWorktree: true })).toContain("worktree");
  });
});

describe("creating a draft's thread for a call", () => {
  it("creates the thread the draft reserved, untitled, and keeps the draft promoting", async () => {
    setup();
    const call = draftCall();
    await createThreadForDraftCall(call);
    expect(call.createThread).toHaveBeenCalledWith({
      threadId,
      projectId,
      // The literal the server treats as untitled, so the first voice request names the thread.
      title: "New thread",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: "main",
      worktreePath: null,
    });
    // Promoting keeps New thread from reusing this draft while the shell arrives.
    expect(promotedTo()).toEqual(threadRef);
    expect(call.setGroup).not.toHaveBeenCalled();
  });

  it("puts the thread in the draft's group", async () => {
    setup();
    const group = { id: "group-1", name: "Study" };
    const call = draftCall({ group });
    await createThreadForDraftCall(call);
    expect(call.setGroup).toHaveBeenCalledWith({ threadId, group });
  });

  it("restores the draft when the server refuses the thread", async () => {
    setup();
    const call = draftCall({
      createThread: vi.fn(
        async () =>
          ({ _tag: "Failure", cause: Cause.fail(new Error("Project was deleted.")) }) as never,
      ),
    });
    // The call shows the server's reason.
    await expect(createThreadForDraftCall(call)).rejects.toThrow("Project was deleted.");
    // The draft is usable again: a later send or call may start it.
    expect(promotedTo()).toBeNull();
    expect(useComposerDraftStore.getState().getDraftSession(draftId)?.threadId).toBe(threadId);
  });

  it("creates nothing without an available agent", async () => {
    setup();
    const call = draftCall({
      readSelection: () => ({ providerAvailable: false, selectedModelSelection: modelSelection }),
    });
    await expect(createThreadForDraftCall(call)).rejects.toThrow(/available agent/);
    expect(call.createThread).not.toHaveBeenCalled();
    expect(promotedTo()).toBeFalsy();
  });
});
