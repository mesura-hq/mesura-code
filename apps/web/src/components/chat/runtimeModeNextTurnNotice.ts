import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { msg } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";
import { toastManager } from "../ui/toast";
import { runtimeModeConfig } from "./runtimeModeConfig";

/**
 * Providers take permissions when a turn starts, so a mid-turn pick mostly misses the running turn.
 * MCP calls and steer restarts can read the saved mode sooner, so the notice does not promise more.
 */
export function noticeRuntimeModeChangeDuringTurn(input: {
  readonly activeRunId: string | null | undefined;
  readonly nextMode: RuntimeMode;
  readonly resolve: MessageResolver;
}): void {
  if (input.activeRunId == null) return;
  const { resolve } = input;
  toastManager.add({
    type: "info",
    title: resolve(
      msg`${{ mode: resolve(runtimeModeConfig[input.nextMode].label) }} may not reach the running turn`,
    ),
    description: resolve(
      msg("A turn usually keeps the permissions it started with until it ends."),
    ),
  });
}
