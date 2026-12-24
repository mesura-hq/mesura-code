import {
  ORCHESTRATION_PROTOCOL_VERSION,
  type ExecutionEnvironmentDescriptor,
} from "@t3tools/contracts/environment";
import type {
  StableUpdateClientWorkReportInput,
  StableUpdateConnectionKind,
} from "@t3tools/contracts/stableUpdates";

import type { NetworkStatus } from "./model.ts";

/**
 * Classifies whether a client or host link is eligible for background stable-update preloading.
 * Preloading runs ONLY on confirmed unmetered online links; offline, metered, and unknown links
 * never preload.
 */
export function classifyStableUpdateConnection(input: {
  readonly network: NetworkStatus;
  readonly metered?: boolean | undefined;
}): StableUpdateConnectionKind {
  if (input.network === "offline") return "offline";
  if (input.metered === true) return "metered";
  if (input.metered === false) return "unmetered";
  return "unknown";
}

export function shouldPreloadStableUpdate(connection: StableUpdateConnectionKind): boolean {
  return connection === "unmetered";
}

/**
 * Builds the bounded work/network evidence payload clients report via
 * `stableUpdates.reportClientWork` so Vigilia and desktop hosts can distinguish idle vs busy
 * sessions without assuming idle when evidence is absent. Phase 5 mounts this producer in the UI.
 */
export function buildStableUpdateClientWorkReport(input: {
  readonly unsavedDrafts: ReadonlyArray<string>;
  readonly inUse: boolean;
  readonly network: NetworkStatus;
  readonly metered?: boolean | undefined;
}): StableUpdateClientWorkReportInput {
  return {
    unsavedDrafts: [...input.unsavedDrafts],
    inUse: input.inUse,
    connection: classifyStableUpdateConnection({
      network: input.network,
      metered: input.metered,
    }),
  };
}

/**
 * Checks whether a remote environment descriptor can reconnect cleanly after a stable update
 * without dropping protocol compatibility.
 */
export function isStableUpdateReconnectCompatible(
  descriptor: Pick<ExecutionEnvironmentDescriptor, "orchestrationProtocolVersion">,
): boolean {
  return (descriptor.orchestrationProtocolVersion ?? 1) === ORCHESTRATION_PROTOCOL_VERSION;
}
