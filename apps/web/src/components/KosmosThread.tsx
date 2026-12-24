import { useRouter, useCanGoBack } from "@tanstack/react-router";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  createEnvironmentRpcCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  KOSMOS_AGENT_TITLE,
  OPEN_KOSMOS_THREAD,
  isKosmosThread,
} from "@t3tools/contracts/kosmosThread";
import { assistantRowNeedsAttention } from "./sidebarThreadAttention";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import * as Atom from "effect/reactivity/Atom";
import { msg, useGT, useMessages } from "gt-react";
import { ArrowLeftIcon } from "lucide-react";
import { useRef } from "react";

import { runRegisteredCommand } from "~/commands/commandRegistry";
import { useComposerDraftStore } from "~/composerDraftStore";
import { connectionAtomRuntime } from "~/connection/runtime";
import { startDictationWhenComposerMounts } from "~/dictation/dictationController";
import { cn } from "~/lib/utils";
import { useThreadRouteTarget } from "~/hooks/useThreadRouteTarget";
import { onLeavingPath } from "~/lib/historyVisit";
import { resolveProjectDefaultProviderModelSelection } from "~/providerInstances";
import {
  readEnvironment,
  readEnvironmentProviders,
  usePrimaryEnvironmentId,
} from "~/state/environments";
import { useAtomValue } from "@effect/atom-react";
import { environmentThreadShells } from "~/state/threads";
import { isResolvedSubthread } from "~/subthreads/subthreadPresentation";
import { useUiStateStore } from "../uiStateStore";
import { useAtomCommand } from "~/state/use-atom-command";
import { isThreadPoppedOut } from "~/threadPopoutStore";
import { buildThreadRouteParams } from "~/threadRoutes";
import { Button } from "./ui/button";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";

export function useKosmosTarget() {
  const route = useThreadRouteTarget();
  const primary = usePrimaryEnvironmentId();
  const draftId = route?.kind === "draft" ? route.draftId : null;
  const draftEnvironment = useComposerDraftStore((state) =>
    draftId ? state.getDraftSession(draftId)?.environmentId : undefined,
  );
  const thread = route?.kind === "server" ? route.threadRef : null;
  const environmentId = thread?.environmentId ?? draftEnvironment ?? primary;
  const canOpenKosmos = useAtomValue(openKosmos.permissionAtom(environmentId));
  return {
    environmentId,
    canOpenKosmos,
    inKosmos: thread !== null && isKosmosThread(thread.threadId),
  };
}

// Hiding the idle Kosmos Agent row also hid the only sidebar control for its subthreads.
// Read the same visible children as the row, even while that row is unmounted.
const hiddenKosmosRows = Atom.family((idle: readonly EnvironmentThreadShell[]) =>
  Atom.make((get) =>
    idle.filter((thread) => {
      const ref = scopeThreadRef(thread.environmentId, thread.id);
      return get(environmentThreadShells.subthreadsAtom(ref)).every(isResolvedSubthread);
    }),
  ),
);

// The shortcut replaces the idle row only in its own environment. Search still includes it.
export function useActiveSidebarRows(rows: readonly EnvironmentThreadShell[], now: string) {
  const { environmentId, canOpenKosmos } = useKosmosTarget();
  const visits = useUiStateStore((state) => state.threadLastVisitedAtById);
  const idle = rows.filter((thread) => {
    if (thread.environmentId !== environmentId) return false;
    return (
      canOpenKosmos &&
      isKosmosThread(thread.id) &&
      !assistantRowNeedsAttention(
        thread,
        now,
        visits[scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id))],
      )
    );
  });
  const hidden = useAtomValue(hiddenKosmosRows(idle));
  return hidden.length === 0 ? rows : rows.filter((row) => !hidden.includes(row));
}

const NO_SHORTCUT_ROWS: ReadonlySet<string> = new Set();

/** Keys of the rows that `useActiveSidebarRows` gave way to the shortcut. */
export function kosmosShortcutRowKeys(
  rows: readonly EnvironmentThreadShell[],
  activeRows: readonly EnvironmentThreadShell[],
): ReadonlySet<string> {
  if (activeRows.length === rows.length) return NO_SHORTCUT_ROWS;
  return new Set(
    rows
      .filter((row) => !activeRows.includes(row))
      .map((row) => scopedThreadKey(scopeThreadRef(row.environmentId, row.id))),
  );
}

const openKosmos = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "kosmos:open",
  tag: OPEN_KOSMOS_THREAD,
});

/** The model the server falls back to when its own choice for Kosmos Agent is unavailable. */
function suggestedKosmosModel(environmentId: EnvironmentId) {
  const settings = readEnvironment(environmentId)?.serverConfig?.settings;
  return settings
    ? resolveProjectDefaultProviderModelSelection(
        readEnvironmentProviders(environmentId) ?? [],
        settings,
        null,
      )
    : null;
}

export interface KosmosLaunchOptions {
  /** Start a dictation in Kosmos Agent's composer as it mounts. */
  readonly dictate?: boolean;
  /** Take the current history entry, for a launch page nobody should return to. */
  readonly replace?: boolean;
}

/**
 * Opens Kosmos Agent and navigates to it. Resolves to the reason when the server refuses, and to
 * null when it opened, when the user left meanwhile, or when this connection may not open it.
 */
export function useOpenKosmosThread(onOpened?: () => void) {
  const router = useRouter();
  const messages = useMessages();
  const { environmentId, canOpenKosmos } = useKosmosTarget();
  const open = useAtomCommand(openKosmos);
  const pending = useRef(false);
  const openAndNavigate = async (
    environmentId: EnvironmentId,
    launch: KosmosLaunchOptions,
  ): Promise<string | null> => {
    const origin = router.state.location.href;
    const result = await open({
      environmentId,
      input: { suggestedModel: suggestedKosmosModel(environmentId) },
    });
    if (result._tag === "Failure") {
      return (
        thrownErrorMessage(squashAtomCommandFailure(result), messages) ??
        messages(msg("Kosmos Agent could not be opened."))
      );
    }
    if (router.state.location.href !== origin) return null;
    onOpened?.();
    const { threadId } = result.value;
    const threadRef = scopeThreadRef(environmentId, threadId);
    const destination = {
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(threadRef),
    } as const;
    // A thread shown in its own window has no composer here to dictate into.
    const withdrawDictation =
      launch.dictate && !isThreadPoppedOut(threadRef)
        ? startDictationWhenComposerMounts({ kind: "thread", environmentId, threadId })
        : null;
    const path = router.buildLocation(destination).pathname;
    // The request belongs to this visit: leaving the thread before its composer mounts
    // withdraws it, so the microphone never opens on a later visit. The watch starts before
    // the navigation, which can settle after the user already left and came back.
    const stopWatching = withdrawDictation ? onLeavingPath(router, path, withdrawDictation) : null;
    // A failed navigation or a redirect never shows the composer the request waits for.
    const abandon = () => {
      stopWatching?.();
      withdrawDictation?.();
    };
    try {
      await router.navigate({ ...destination, replace: launch.replace === true });
    } catch (cause) {
      abandon();
      throw cause;
    }
    if (router.state.location.pathname !== path) abandon();
    return null;
  };
  // `.finally`, not a `finally` block: React Compiler does not compile `try`/`finally`.
  return (launch: KosmosLaunchOptions = {}): Promise<string | null> => {
    if (!environmentId || pending.current || !canOpenKosmos) return Promise.resolve(null);
    pending.current = true;
    return openAndNavigate(environmentId, launch).finally(() => {
      pending.current = false;
    });
  };
}

export function KosmosDot({ active = false }: { active?: boolean }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "size-3 shrink-0 rounded-full bg-linear-to-br from-info to-key-pane",
        active && "ring-2 ring-info/40 ring-offset-2 ring-offset-sidebar",
      )}
    />
  );
}

export function KosmosThreadButton({ header = false }: { header?: boolean }) {
  const { environmentId, canOpenKosmos, inKosmos } = useKosmosTarget();
  const router = useRouter();
  const canGoBack = useCanGoBack();
  const gt = useGT();
  const back = header && inKosmos;
  if (!canOpenKosmos || !environmentId || (back && !canGoBack)) return null;
  const label = back ? gt`Go back` : KOSMOS_AGENT_TITLE;
  return (
    <SharedTooltipTrigger
      label={label}
      render={
        <Button
          variant="ghost-muted"
          size="icon"
          aria-label={label}
          aria-current={!header && inKosmos ? "page" : undefined}
          className={header ? "size-10 shrink-0 md:hidden" : "size-7 shrink-0"}
          onClick={() => {
            if (back) router.history.back();
            else runRegisteredCommand("thread.openKosmos");
          }}
        />
      }
    >
      {back ? <ArrowLeftIcon /> : <KosmosDot active={inKosmos} />}
    </SharedTooltipTrigger>
  );
}
