import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { useRouter } from "@tanstack/react-router";
import { create } from "zustand";

import type { DraftId } from "../composerDraftStore";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentServerConfigsAtom } from "../state/server";
import { buildThreadRouteParams } from "../threadRoutes";

type Router = ReturnType<typeof useRouter>;

/**
 * Voice navigation for every entry point: both thread menus and the phone without a key.
 * Opening saved history only reads: no audio, request or turn change. The settings detour
 * remembers the thread, and returning never starts the microphone.
 */
interface VoiceNavigationState {
  /** The thread whose saved voice conversations are open, by scoped key. */
  readonly historyThreadKey: string | null;
  /** The thread to return to from voice settings. */
  readonly settingsReturn: ScopedThreadRef | null;
  /** Set when that thread was still a draft, which lives on its draft route. */
  readonly settingsReturnDraftId: DraftId | null;
}

const useVoiceNavigationStore = create<VoiceNavigationState>(() => ({
  historyThreadKey: null,
  settingsReturn: null,
  settingsReturnDraftId: null,
}));

/** Environments from before saved voice history never get the entry or its requests. */
export function readEnvironmentSupportsVoiceHistory(environmentId: EnvironmentId): boolean {
  return (
    appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId)?.environment.capabilities
      .voiceHistory === true
  );
}

export function useEnvironmentSupportsVoiceHistory(environmentId: EnvironmentId): boolean {
  return (
    useAtomValue(environmentServerConfigsAtom).get(environmentId)?.environment.capabilities
      .voiceHistory === true
  );
}

export function openVoiceHistory(router: Router, threadRef: ScopedThreadRef): void {
  useVoiceNavigationStore.setState({ historyThreadKey: scopedThreadKey(threadRef) });
  void router.navigate({
    to: "/$environmentId/$threadId",
    params: buildThreadRouteParams(threadRef),
  });
}

export function closeVoiceHistory(): void {
  useVoiceNavigationStore.setState({ historyThreadKey: null });
}

export function useVoiceHistoryOpen(threadRef: ScopedThreadRef | null): boolean {
  const key = threadRef ? scopedThreadKey(threadRef) : null;
  return useVoiceNavigationStore((state) => key !== null && state.historyThreadKey === key);
}

/** Opens the environment's voice settings and remembers the thread to come back to. */
export function openVoiceSettings(
  router: Router,
  returnTo: ScopedThreadRef,
  returnDraftId: DraftId | null = null,
): void {
  useVoiceNavigationStore.setState({
    settingsReturn: returnTo,
    settingsReturnDraftId: returnDraftId,
  });
  void router.navigate({
    // Voice calls sit with Devices since upstream split Settings; "/settings/integrations" now
    // redirects to Browser, which has no voice section and no way back to the thread.
    to: "/settings/devices",
    search: { machine: returnTo.environmentId },
    hash: "voice",
  });
}

export function useVoiceSettingsReturn(): ScopedThreadRef | null {
  return useVoiceNavigationStore((state) => state.settingsReturn);
}

/** Returns to the thread that opened voice settings. The call is not started again. */
export function returnFromVoiceSettings(router: Router): void {
  const { settingsReturn: returnTo, settingsReturnDraftId: draftId } =
    useVoiceNavigationStore.getState();
  useVoiceNavigationStore.setState({ settingsReturn: null, settingsReturnDraftId: null });
  // The draft route also follows a draft that became its thread meanwhile.
  if (draftId) void router.navigate({ to: "/draft/$draftId", params: { draftId } });
  else if (returnTo)
    void router.navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(returnTo),
    });
}
