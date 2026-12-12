import { useRouter, useCanGoBack } from "@tanstack/react-router";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { createEnvironmentRpcCommand } from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  GENERAL_THREAD_PREFIX,
  OPEN_GENERAL_THREAD,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { ArrowLeftIcon, SendIcon } from "lucide-react";
import { useRef } from "react";

import { runRegisteredCommand } from "~/commands/commandRegistry";
import { useComposerDraftStore } from "~/composerDraftStore";
import { connectionAtomRuntime } from "~/connection/runtime";
import { useThreadRouteTarget } from "~/hooks/useThreadRouteTarget";
import { resolveProjectDefaultProviderModelSelection } from "~/providerInstances";
import {
  readEnvironment,
  readEnvironmentProviders,
  usePrimaryEnvironmentId,
} from "~/state/environments";
import { useEnvironmentScopeDenied } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";
import { buildThreadRouteParams } from "~/threadRoutes";
import { Button } from "./ui/button";
import { SharedTooltipTrigger } from "./ui/shared-tooltip";

export function useGeneralTarget() {
  const route = useThreadRouteTarget();
  const primary = usePrimaryEnvironmentId();
  const draftId = route?.kind === "draft" ? route.draftId : null;
  const draftEnvironment = useComposerDraftStore((state) =>
    draftId ? state.getDraftSession(draftId)?.environmentId : undefined,
  );
  const thread = route?.kind === "server" ? route.threadRef : null;
  const environmentId = thread?.environmentId ?? draftEnvironment ?? primary;
  const denied = useEnvironmentScopeDenied(environmentId, AuthOrchestrationOperateScope);
  return {
    environmentId: denied ? null : environmentId,
    inGeneral: thread?.threadId.startsWith(GENERAL_THREAD_PREFIX) === true,
  };
}

const openGeneral = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "general:open",
  tag: OPEN_GENERAL_THREAD,
});

export function useOpenGeneralThread(onOpened: () => void) {
  const router = useRouter();
  const { environmentId } = useGeneralTarget();
  const open = useAtomCommand(openGeneral);
  const pending = useRef(false);
  return async () => {
    if (!environmentId || pending.current) return;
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

export function GeneralThreadButton({ header = false }: { header?: boolean }) {
  const { environmentId, inGeneral } = useGeneralTarget();
  const router = useRouter();
  const canGoBack = useCanGoBack();
  const gt = useGT();
  const back = header && inGeneral;
  if (!environmentId || (back && !canGoBack)) return null;
  const label = back ? gt("Go back") : gt("General");
  return (
    <SharedTooltipTrigger
      label={label}
      render={
        <Button
          variant="ghost-muted"
          size="icon"
          aria-label={label}
          className={header ? "size-10 shrink-0 md:hidden" : "size-7 shrink-0"}
          onClick={() => {
            if (back) router.history.back();
            else runRegisteredCommand("thread.openGeneral");
          }}
        />
      }
    >
      {back ? <ArrowLeftIcon /> : <SendIcon />}
    </SharedTooltipTrigger>
  );
}
