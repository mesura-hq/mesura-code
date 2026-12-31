import type { ProjectId } from "@t3tools/contracts/baseSchemas";
import type { ProviderOptionDescriptor } from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { resolveProjectProviderInstanceEnabled } from "@t3tools/contracts/settings";
import * as Effect from "effect/Effect";

import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import { providerOptionDescriptors, withoutAgentModePicks } from "./delegatedTaskModes.ts";
import { unavailable } from "./threadAccess.ts";

/**
 * A project's saved options can pick an agent's own mode, which T3 cannot rank against a runtime
 * mode. Kosmos Agent starts its threads from that selection (ADR-011), so below full access the
 * thread keeps only the options the provider's catalog shows not to be a mode. An option the
 * catalog does not list is dropped too: the adapter can still apply it as a mode.
 */
export function selectionWithinCallerMode(
  selection: ModelSelection,
  callerRuntimeMode: RuntimeMode,
  descriptors: ReadonlyArray<ProviderOptionDescriptor>,
): ModelSelection {
  if (callerRuntimeMode === "full-access" || !selection.options?.length) return selection;
  const options = (withoutAgentModePicks(selection.options, descriptors) ?? []).filter((option) =>
    descriptors.some((descriptor) => descriptor.id === option.id),
  );
  return options.length === selection.options.length ? selection : { ...selection, options };
}

/** `selectionWithinCallerMode` against the provider catalog of this environment. */
export const projectDefaultWithinCallerMode = Effect.fn(
  "mcp.kosmosLaunch.projectDefaultWithinCallerMode",
)(function* (selection: ModelSelection, callerRuntimeMode: RuntimeMode) {
  const providers = yield* (yield* ProviderRegistry.ProviderRegistry).getProviders;
  return selectionWithinCallerMode(
    selection,
    callerRuntimeMode,
    providerOptionDescriptors(
      providers.find((candidate) => candidate.instanceId === selection.instanceId),
    ),
  );
});

/**
 * Kosmos Agent's own model, for a launch into a project with no usable default model. A project
 * that disables that provider gets none, and the launch asks the caller for a model.
 */
export const callerModelAllowedInProject = Effect.fn(
  "mcp.kosmosLaunch.callerModelAllowedInProject",
)(function* (
  caller: { readonly modelSelection: ModelSelection } | undefined,
  projectId: ProjectId,
) {
  if (caller === undefined) return undefined;
  const settings = yield* (yield* ServerSettings.ServerSettingsService).getSettings.pipe(
    Effect.mapError(unavailable),
  );
  return resolveProjectProviderInstanceEnabled(
    settings,
    projectId,
    caller.modelSelection.instanceId,
  )
    ? caller.modelSelection
    : undefined;
});
