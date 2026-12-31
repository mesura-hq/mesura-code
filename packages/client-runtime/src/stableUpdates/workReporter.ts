import type { StableUpdateClientWorkReportInput } from "@t3tools/contracts/stableUpdates";

import type { NetworkStatus } from "../connection/model.ts";
import { buildStableUpdateClientWorkReport } from "../connection/stableUpdateConnection.ts";

/**
 * Idle timeout before a visible tab transitions from active use (`inUse: true`) back to safe idle
 * (`inUse: false`). Keeps interactive edits protected without permanently self-blocking updates.
 */
export const STABLE_UPDATE_CLIENT_IDLE_MS = 30_000;

/**
 * Heartbeat interval for refreshing client work reports before the server's 60 s staleness window
 * (`DEFAULT_CLIENT_WORK_EVIDENCE_MAX_AGE_MS`) expires.
 */
export const STABLE_UPDATE_WORK_HEARTBEAT_MS = 20_000;

export interface DraftPresenceEntry {
  readonly key: string;
  readonly environmentId: string | null;
  readonly hasUserContent: boolean;
}

/**
 * Produces an opaque, deterministic identifier for an unsaved draft key.
 * Never includes prompt contents, filenames, or thread titles on the wire.
 */
export function opaqueDraftIdentifier(draftKey: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  for (let index = 0; index < draftKey.length; index += 1) {
    const code = draftKey.charCodeAt(index);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= code + index;
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  const part1 = (h1 >>> 0).toString(16).padStart(8, "0");
  const part2 = (h2 >>> 0).toString(16).padStart(8, "0");
  return `draft:${part1}${part2}`;
}

/**
 * Groups unsaved drafts by their owning environment using opaque identifiers only.
 */
export function collectOpaqueDraftIdsByEnvironment(
  entries: ReadonlyArray<DraftPresenceEntry>,
): ReadonlyMap<string, ReadonlyArray<string>> {
  const byEnvironment = new Map<string, Set<string>>();
  for (const entry of entries) {
    if (
      !entry.hasUserContent ||
      entry.environmentId === null ||
      entry.environmentId.trim() === ""
    ) {
      continue;
    }
    let set = byEnvironment.get(entry.environmentId);
    if (set === undefined) {
      set = new Set<string>();
      byEnvironment.set(entry.environmentId, set);
    }
    set.add(opaqueDraftIdentifier(entry.key));
  }
  const result = new Map<string, ReadonlyArray<string>>();
  for (const [environmentId, ids] of byEnvironment) {
    result.set(environmentId, [...ids].sort());
  }
  return result;
}

export interface StableUpdateActivityState {
  readonly visible: boolean;
  readonly lastActivityAtMs: number | null;
  readonly idleTimeoutMs: number;
}

export function createStableUpdateActivityState(options?: {
  readonly visible?: boolean;
  readonly idleTimeoutMs?: number;
}): StableUpdateActivityState {
  return {
    visible: options?.visible ?? true,
    lastActivityAtMs: null,
    idleTimeoutMs: options?.idleTimeoutMs ?? STABLE_UPDATE_CLIENT_IDLE_MS,
  };
}

export function recordStableUpdateActivity(
  state: StableUpdateActivityState,
  nowMs: number,
  options?: { readonly fromStableUpdateControl?: boolean },
): StableUpdateActivityState {
  if (options?.fromStableUpdateControl === true) {
    return state;
  }
  return {
    ...state,
    lastActivityAtMs: nowMs,
  };
}

export function setStableUpdateActivityVisibility(
  state: StableUpdateActivityState,
  visible: boolean,
): StableUpdateActivityState {
  if (state.visible === visible) return state;
  return {
    ...state,
    visible,
  };
}

export function isStableUpdateClientInUse(
  state: StableUpdateActivityState,
  nowMs: number,
): boolean {
  if (!state.visible || state.lastActivityAtMs === null) {
    return false;
  }
  return nowMs - state.lastActivityAtMs < state.idleTimeoutMs;
}

export function msUntilStableUpdateClientIdle(
  state: StableUpdateActivityState,
  nowMs: number,
): number | null {
  if (!isStableUpdateClientInUse(state, nowMs) || state.lastActivityAtMs === null) {
    return null;
  }
  return Math.max(1, state.idleTimeoutMs - (nowMs - state.lastActivityAtMs));
}

export function buildHostClientWorkReport(input: {
  readonly environmentId: string;
  readonly draftsByEnvironment: ReadonlyMap<string, ReadonlyArray<string>>;
  readonly inUse: boolean;
  readonly network: NetworkStatus;
  readonly metered?: boolean | undefined;
}): StableUpdateClientWorkReportInput {
  return buildStableUpdateClientWorkReport({
    unsavedDrafts: input.draftsByEnvironment.get(input.environmentId) ?? [],
    inUse: input.inUse,
    network: input.network,
    metered: input.metered,
  });
}

export function sameClientWorkReport(
  left: StableUpdateClientWorkReportInput | null,
  right: StableUpdateClientWorkReportInput,
): boolean {
  if (left === null) return false;
  if (left.inUse !== right.inUse || left.connection !== right.connection) return false;
  if (left.unsavedDrafts.length !== right.unsavedDrafts.length) return false;
  for (let index = 0; index < left.unsavedDrafts.length; index += 1) {
    if (left.unsavedDrafts[index] !== right.unsavedDrafts[index]) return false;
  }
  return true;
}
