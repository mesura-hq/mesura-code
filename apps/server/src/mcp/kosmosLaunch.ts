import type { ModelSelection, RuntimeMode } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { providerOptionDescriptors, withoutAgentModePicks } from "./delegatedTaskModes.ts";

/**
 * A project's saved options can pick an agent's own mode, which T3 cannot rank against a runtime
 * mode. Kosmos Agent starts its threads from that selection (ADR-011), so it loses the mode
 * unless Kosmos Agent runs with full access, the rule for a selection a caller passes itself.
 */
export const projectDefaultWithinCallerMode = Effect.fn(
  "mcp.kosmosLaunch.projectDefaultWithinCallerMode",
)(function* (selection: ModelSelection, callerRuntimeMode: RuntimeMode) {
  if (callerRuntimeMode === "full-access" || !selection.options?.length) return selection;
  const providers = yield* (yield* ProviderRegistry.ProviderRegistry).getProviders;
  const provider = providers.find((candidate) => candidate.instanceId === selection.instanceId);
  const options = withoutAgentModePicks(selection.options, providerOptionDescriptors(provider));
  return options === undefined || options.length === selection.options.length
    ? selection
    : { ...selection, options };
});
