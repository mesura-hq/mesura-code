// Entry points: draftCallUnavailableReason, which decides whether a draft's phone can call, and
// launchThreadForDraftCall, which the phone runs on a draft before the call starts.
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Cause from "effect/Cause";
import { mSource } from "gt-react";
import { describe, expect, it, vi } from "vite-plus/test";

import { DraftId, useComposerDraftStore } from "../composerDraftStore";
import {
  callThreadAwaitsTitle,
  draftCallUnavailableReason,
  draftCallWorkspaceStrategy,
  launchThreadForDraftCall,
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
  preparing: false,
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
    sendInFlight: { current: false },
    readSelection: () => ({ providerAvailable: true, selectedModelSelection: modelSelection }),
    launchThread: vi.fn(async () => ({ _tag: "Success", value: undefined }) as never),
    ...overrides,
  };
}

const promotedTo = () => useComposerDraftStore.getState().getDraftSession(draftId)?.promotedTo;

describe("draft call availability", () => {
  it("lets a plain draft call", () => {
    expect(draftCallUnavailableReason(ready, mSource)).toBeNull();
  });

  it("keeps the phone off with a reason for each draft a call cannot create", () => {
    // Each reason names what the user does next, so none of them may be empty.
    for (const blocked of [
      { canOperate: false },
      { sending: true },
      { preparing: true },
      { hasProject: false },
      { multipleModels: true },
      { needsNewWorktree: true },
    ]) {
      expect(draftCallUnavailableReason({ ...ready, ...blocked }, mSource)).toMatch(/\S/);
    }
    expect(draftCallUnavailableReason({ ...ready, needsNewWorktree: true }, mSource)).toContain(
      "worktree",
    );
  });
});

describe("creating a draft's thread for a call", () => {
  it("launches the thread the draft reserved, untitled, and keeps the draft promoting", async () => {
    setup();
    const call = draftCall();
    await launchThreadForDraftCall(call, mSource);
    expect(call.launchThread).toHaveBeenCalledWith(
      expect.objectContaining({
        threadId,
        projectId,
        creationSource: "web",
        // The literal the server treats as untitled, so the first voice request names the thread.
        title: "New thread",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        // A root launch: the server gives a Scratch project's thread its own folder from here.
        workspaceStrategy: { type: "root", branch: "main" },
      }),
    );
    expect(call.launchThread).toHaveBeenCalledWith(
      expect.not.objectContaining({ group: expect.anything() }),
    );
    // No initial message: the call's first request is the thread's first message.
    expect(call.launchThread).toHaveBeenCalledWith(
      expect.not.objectContaining({ initialMessage: expect.anything() }),
    );
    // Promoting keeps New thread from reusing this draft while the shell arrives.
    expect(promotedTo()).toEqual(threadRef);
    expect(callThreadAwaitsTitle(threadId)).toBe(true);
  });

  it("keeps typed send's claim after a launch, and refuses while a send holds it", async () => {
    setup();
    const sendInFlight = { current: false };
    let claimedDuringLaunch = false;
    const call = draftCall({
      sendInFlight,
      launchThread: vi.fn(async () => {
        claimedDuringLaunch = sendInFlight.current;
        return { _tag: "Success", value: undefined } as never;
      }),
    });
    await launchThreadForDraftCall(call, mSource);
    expect(claimedDuringLaunch).toBe(true);
    // Held until the draft turns into its thread, so a typed send cannot create it again.
    expect(sendInFlight.current).toBe(true);

    setup();
    const busy = draftCall({ sendInFlight: { current: true } });
    await expect(launchThreadForDraftCall(busy, mSource)).rejects.toThrow(/starting/);
    expect(busy.launchThread).not.toHaveBeenCalled();
    expect(promotedTo()).toBeFalsy();
  });

  it("launches the thread in the draft's group and existing worktree", async () => {
    setup();
    const group = { id: "group-1", name: "Study" };
    const call = draftCall({ group, worktreePath: "/repo/.worktrees/a" });
    await launchThreadForDraftCall(call, mSource);
    expect(call.launchThread).toHaveBeenCalledWith(
      expect.objectContaining({
        group,
        workspaceStrategy: draftCallWorkspaceStrategy("main", "/repo/.worktrees/a"),
      }),
    );
    expect(draftCallWorkspaceStrategy("main", "/repo/.worktrees/a")).toEqual({
      type: "existing_worktree",
      worktreePath: "/repo/.worktrees/a",
      branch: "main",
    });
  });

  it("restores the draft when the server refuses the thread", async () => {
    setup();
    const call = draftCall({
      launchThread: vi.fn(
        async () =>
          ({ _tag: "Failure", cause: Cause.fail(new Error("Project was deleted.")) }) as never,
      ),
    });
    // The call shows the server's reason.
    await expect(launchThreadForDraftCall(call, mSource)).rejects.toThrow("Project was deleted.");
    // One retry with the same command, then the claim is free again.
    expect(call.launchThread).toHaveBeenCalledTimes(2);
    const [first, second] = vi.mocked(call.launchThread).mock.calls;
    expect(second?.[0].commandId).toBe(first?.[0].commandId);
    expect(call.sendInFlight.current).toBe(false);
    // The draft is usable again: a later send or call may start it.
    expect(promotedTo()).toBeNull();
    expect(useComposerDraftStore.getState().getDraftSession(draftId)?.threadId).toBe(threadId);
  });

  it("treats a retried launch the server already committed as launched", async () => {
    setup();
    const launchThread = vi
      .fn()
      .mockResolvedValueOnce({ _tag: "Failure", cause: Cause.fail(new Error("Socket closed.")) })
      .mockResolvedValueOnce({ _tag: "Success", value: undefined });
    await launchThreadForDraftCall(draftCall({ launchThread }), mSource);
    expect(promotedTo()).toEqual(threadRef);
  });

  it("creates nothing without an available agent", async () => {
    setup();
    const call = draftCall({
      readSelection: () => ({ providerAvailable: false, selectedModelSelection: modelSelection }),
    });
    await expect(launchThreadForDraftCall(call, mSource)).rejects.toThrow(/available agent/);
    expect(call.launchThread).not.toHaveBeenCalled();
    expect(promotedTo()).toBeFalsy();
  });
});
