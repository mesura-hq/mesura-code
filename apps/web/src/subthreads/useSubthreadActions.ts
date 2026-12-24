import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { SideThreadOpenIntent } from "@t3tools/client-runtime/side-thread";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useNavigate } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import { openSideThread } from "../lib/sideChatPane";
import { newThreadId } from "../lib/utils";
import { buildThreadRouteParams } from "../threadRoutes";
import { threadEnvironment } from "../state/threads";
import { useOrchestrationCommand } from "../state/use-orchestration-command";
import { useEnvironmentScope } from "../state/session";
import {
  useQuietThreadShell,
  useServerConfigs,
  waitForThreadShell,
  readThreadShell,
} from "../state/entities";
import { readEnvironmentProviders } from "../state/environments";
import { resolveCompatibleRuntimeMode } from "../components/chat/runtimeModeConfig";
import { toastManager } from "../components/ui/toast";
import { canStartSideChat, SUBTHREAD_ACCESS_REQUIRED } from "./subthreadEligibility";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { MessageResolver } from "../i18n/messages";
import { useState } from "react";

function useNavigateToChild() {
  const navigate = useNavigate();
  return (threadRef: ScopedThreadRef) =>
    navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(threadRef),
    });
}

export function useOpenChild(parent: ScopedThreadRef) {
  const navigate = useNavigateToChild();
  return (threadId: ThreadId, intent: SideThreadOpenIntent) => {
    openSideThread({
      threadRef: scopeThreadRef(parent.environmentId, threadId),
      panelRef: parent,
      intent,
      navigate: (threadRef) => void navigate(threadRef),
    });
  };
}

function reportFailure(
  result: Extract<AtomCommandResult<unknown, unknown>, { _tag: "Failure" }>,
  title: string,
  resolve: MessageResolver,
) {
  if (isAtomCommandInterrupted(result)) return;
  const description = thrownErrorMessage(squashAtomCommandFailure(result), resolve);
  toastManager.add({ type: "error", title, ...(description ? { description } : {}) });
}

export function useSubthreadAccess(parent: ScopedThreadRef | null) {
  const canOperate = useEnvironmentScope(
    parent?.environmentId ?? null,
    AuthOrchestrationOperateScope,
  );
  const configs = useServerConfigs();
  return (
    parent !== null &&
    canOperate &&
    configs.get(parent.environmentId)?.environment.capabilities.subthreads === true
  );
}

function rejectIncompatibleMode(ref: ScopedThreadRef, resolve: MessageResolver) {
  const thread = readThreadShell(ref);
  if (!thread) return false;
  const provider = readEnvironmentProviders(ref.environmentId)?.find(
    (entry) => entry.instanceId === thread.modelSelection.instanceId,
  );
  if (
    !resolveCompatibleRuntimeMode(thread.runtimeMode, provider?.supportedRuntimeModes, true).blocked
  )
    return false;
  toastManager.add({ type: "error", title: resolve(SUBTHREAD_ACCESS_REQUIRED) });
  return true;
}

function useSubthreadMutation() {
  const [pending, setPending] = useState(false);
  const run = async (action: () => Promise<void>) => {
    if (pending) return;
    setPending(true);
    await action().finally(() => setPending(false));
  };
  return { pending, run };
}

export function useChangeSubthread() {
  const gt = useGT();
  const messages = useMessages();
  const { pending, run } = useSubthreadMutation();
  const update = useOrchestrationCommand(threadEnvironment.updateMetadata, {
    reportFailure: false,
  });
  const change = (child: ScopedThreadRef, subthread: boolean) =>
    run(async () => {
      if (subthread && rejectIncompatibleMode(child, messages)) return;
      const result = await update({
        environmentId: child.environmentId,
        input: { threadId: child.threadId, subthread },
      });
      if (result._tag === "Failure")
        reportFailure(result, gt`Could not synchronize the thread.`, messages);
    });
  return { change, pending };
}

export function useNewSubthread(parent: ScopedThreadRef | null) {
  const gt = useGT();
  const messages = useMessages();
  const fork = useOrchestrationCommand(threadEnvironment.forkSideChat, { reportFailure: false });
  const navigate = useNavigateToChild();
  const allowed = useSubthreadAccess(parent);
  const thread = useQuietThreadShell(parent);
  const { pending, run } = useSubthreadMutation();
  if (!parent || !thread || !allowed || thread.archivedAt || !canStartSideChat(thread)) return null;
  const create = () =>
    run(async () => {
      if (rejectIncompatibleMode(parent, messages)) return;
      const targetThreadId = newThreadId();
      const result = await fork({
        environmentId: parent.environmentId,
        input: {
          sourceThreadId: parent.threadId,
          targetThreadId,
          title: gt`New sub-thread`,
          subthread: true,
        },
      });
      if (result._tag === "Failure") {
        reportFailure(result, gt`Could not create thread`, messages);
        return;
      }
      const child = scopeThreadRef(parent.environmentId, targetThreadId);
      if (
        !(await waitForThreadShell(child)) ||
        readThreadShell(child)?.lineage.subthread !== true
      ) {
        toastManager.add({ type: "error", title: gt`Could not synchronize the thread.` });
        return;
      }
      try {
        await navigate(child);
      } catch {
        toastManager.add({ type: "error", title: gt`Could not open a thread` });
      }
    });
  return { create, pending };
}
