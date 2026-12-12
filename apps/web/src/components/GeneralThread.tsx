import { useRouter, useCanGoBack } from "@tanstack/react-router";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { createEnvironmentRpcCommand } from "@t3tools/client-runtime/state/runtime";
import {
  KOSMOS_AGENT_TITLE,
  KOSMOS_THREAD_PREFIX,
  OPEN_KOSMOS_THREAD,
  GENERAL_THREAD_PREFIX,
  OPEN_GENERAL_THREAD,
} from "@t3tools/contracts";
import { assistantRowNeedsAttention } from "./sidebarThreadAttention";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { Atom } from "effect/reactivity";
import { useGT } from "gt-react";
import { ArrowLeftIcon, SendIcon } from "lucide-react";
import { useRef } from "react";

import { runRegisteredCommand } from "~/commands/commandRegistry";
import { useComposerDraftStore } from "~/composerDraftStore";
import { connectionAtomRuntime } from "~/connection/runtime";
import { cn } from "~/lib/utils";
import { useThreadRouteTarget } from "~/hooks/useThreadRouteTarget";
import { resolveProjectDefaultProviderModelSelection } from "~/providerInstances";
import {
  readEnvironment,
  readEnvironmentProviders,
  usePrimaryEnvironmentId,
} from "~/state/environments";
import { useAtomValue } from "@effect/atom-react";
import { environmentThreadShells } from "~/state/threads";
import { useUiStateStore } from "../uiStateStore";
import { useAtomCommand } from "~/state/use-atom-command";
import { buildThreadRouteParams } from "~/threadRoutes";
import { Button } from "./ui/button";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";

export function useAssistantTarget() {
  const route = useThreadRouteTarget();
  const primary = usePrimaryEnvironmentId();
  const draftId = route?.kind === "draft" ? route.draftId : null;
  const draftEnvironment = useComposerDraftStore((state) =>
    draftId ? state.getDraftSession(draftId)?.environmentId : undefined,
  );
  const thread = route?.kind === "server" ? route.threadRef : null;
  const environmentId = thread?.environmentId ?? draftEnvironment ?? primary;
  const canOpenGeneral = useAtomValue(openGeneral.permissionAtom(environmentId));
  const canOpenKosmos = useAtomValue(openKosmos.permissionAtom(environmentId));
  return {
    environmentId,
    canOpenGeneral,
    canOpenKosmos,
    inKosmos: thread?.threadId.startsWith(KOSMOS_THREAD_PREFIX) === true,
    inGeneral: thread?.threadId.startsWith(GENERAL_THREAD_PREFIX) === true,
  };
}

// Hiding every idle assistant also hid the only sidebar control for its subthreads.
// Read the same visible children as the row, even while that row is unmounted.
const hiddenAssistantRows = Atom.family((idle: readonly EnvironmentThreadShell[]) =>
  Atom.make((get) =>
    idle.filter((thread) => {
      const ref = scopeThreadRef(thread.environmentId, thread.id);
      return get(environmentThreadShells.subthreadsAtom(ref)).length === 0;
    }),
  ),
);

// The shortcuts replace idle rows only in their own environment. Search still includes both.
export function useActiveSidebarRows(rows: readonly EnvironmentThreadShell[], now: string) {
  const { environmentId, canOpenGeneral, canOpenKosmos } = useAssistantTarget();
  const visits = useUiStateStore((state) => state.threadLastVisitedAtById);
  const idle = rows.filter((thread) => {
    if (thread.environmentId !== environmentId) return false;
    const hasShortcut =
      (canOpenKosmos && thread.id.startsWith(KOSMOS_THREAD_PREFIX)) ||
      (canOpenGeneral && thread.id.startsWith(GENERAL_THREAD_PREFIX));
    return (
      hasShortcut &&
      !assistantRowNeedsAttention(
        thread,
        now,
        visits[scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id))],
      )
    );
  });
  const hidden = useAtomValue(hiddenAssistantRows(idle));
  return hidden.length === 0 ? rows : rows.filter((row) => !hidden.includes(row));
}

const openGeneral = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "general:open",
  tag: OPEN_GENERAL_THREAD,
});

const openKosmos = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "kosmos:open",
  tag: OPEN_KOSMOS_THREAD,
});

export function useOpenAssistantThread(onOpened: () => void) {
  const router = useRouter();
  const { environmentId, canOpenGeneral, canOpenKosmos } = useAssistantTarget();
  const general = useAtomCommand(openGeneral);
  const kosmos = useAtomCommand(openKosmos);
  const pending = useRef(false);
  return async (assistant: "general" | "kosmos") => {
    if (
      !environmentId ||
      pending.current ||
      !(assistant === "kosmos" ? canOpenKosmos : canOpenGeneral)
    )
      return;
    const open = assistant === "kosmos" ? kosmos : general;
    const origin = router.state.location.href;
    const openAndNavigate = async () => {
      const settings = readEnvironment(environmentId)?.serverConfig?.settings;
      const suggestedModel = settings
        ? resolveProjectDefaultProviderModelSelection(
            readEnvironmentProviders(environmentId) ?? [],
            settings,
            null,
          )
        : null;
      const result = await open({ environmentId, input: { suggestedModel } });
      if (result._tag !== "Success" || router.state.location.href !== origin) return;
      onOpened();
      await router.navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(scopeThreadRef(environmentId, result.value.threadId)),
      });
    };
    pending.current = true;
    return openAndNavigate().finally(() => {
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

export function AssistantThreadButton({
  header = false,
  kosmos = false,
}: {
  header?: boolean;
  kosmos?: boolean;
}) {
  const { environmentId, canOpenGeneral, canOpenKosmos, inGeneral, inKosmos } =
    useAssistantTarget();
  const router = useRouter();
  const canGoBack = useCanGoBack();
  const gt = useGT();
  const back = header && (inGeneral || inKosmos);
  if (!(kosmos ? canOpenKosmos : canOpenGeneral)) return null;
  if (!environmentId || (back && !canGoBack)) return null;
  const label = back ? gt`Go back` : kosmos ? KOSMOS_AGENT_TITLE : gt`General`;
  return (
    <SharedTooltipTrigger
      label={label}
      render={
        <Button
          variant="ghost-muted"
          size="icon"
          aria-label={label}
          aria-current={!header && (kosmos ? inKosmos : inGeneral) ? "page" : undefined}
          className={header ? "size-10 shrink-0 md:hidden" : "size-7 shrink-0"}
          onClick={() => {
            if (back) router.history.back();
            else runRegisteredCommand(kosmos ? "thread.openKosmos" : "thread.openGeneral");
          }}
        />
      }
    >
      {back ? <ArrowLeftIcon /> : kosmos ? <KosmosDot active={inKosmos} /> : <SendIcon />}
    </SharedTooltipTrigger>
  );
}
