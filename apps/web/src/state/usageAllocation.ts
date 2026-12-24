import { useAtomValue } from "@effect/atom-react";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  runAtomCommand,
} from "@t3tools/client-runtime/state/runtime";
import { AuthDiagnosticsReadScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import {
  USAGE_CLIENT_MESURA,
  USAGE_CLIENT_PERSONAL,
  type UsageAllocationRecord,
  usageAllocationRecordKey,
} from "@t3tools/contracts/usageAllocation";
import {
  type AllocationEnvironment,
  buildUsageAllocation,
  mergeAllocationRecords,
} from "@t3tools/shared/usageAllocation";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useGT } from "gt-react";

import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentPresentations } from "./presentation";
import { environmentSession, sessionHasScope } from "./session";

/** Mesura: a month's usage by thread from every connected environment, and the split of its fees. */
const readMonth = createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
  label: "environment-data:usage-allocation:read",
  tag: WS_METHODS.usageAllocationRead,
  staleTimeMs: 5 * 60_000,
  idleTtlMs: 5 * 60_000,
});
const saveRecords = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:usage-allocation:save",
  tag: WS_METHODS.usageAllocationSave,
});

const rescanMonth = createEnvironmentRpcCommand(connectionAtomRuntime, {
  label: "environment-data:usage-allocation:rescan",
  tag: WS_METHODS.usageAllocationRead,
});

/** Decisions made in this window. They win by date over what an environment answered before. */
const decidedAtom = Atom.make<readonly UsageAllocationRecord[]>([]).pipe(
  Atom.keepAlive,
  Atom.withLabel("web-usage-allocation:decided"),
);

export interface AllocationSource {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  /** `partial` answered but could not read some of its history. */
  readonly state: "loading" | "ready" | "partial" | "offline" | "denied" | "failed";
}

const monthInput = (month: string) => ({
  month,
  timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
});

const monthAtom = Atom.family((month: string) =>
  Atom.make((get) => {
    const sources: AllocationSource[] = [];
    const environments: AllocationEnvironment[] = [];
    for (const [environmentId, presentation] of get(environmentPresentations.presentationsAtom)) {
      const { label } = presentation.entry.target;
      const add = (state: AllocationSource["state"]) =>
        sources.push({ environmentId, label, state });
      if (presentation.connection.phase !== "connected") {
        add("offline");
        continue;
      }
      const session = get(environmentSession.sessionStateAtom(environmentId));
      if (!sessionHasScope(session, AuthDiagnosticsReadScope)) {
        add(session.waiting ? "loading" : "denied");
        continue;
      }
      const result = get(readMonth({ environmentId, input: monthInput(month) }));
      const data = AsyncResult.getOrElse(result, () => null);
      if (data !== null) environments.push({ environmentId, label, data });
      // An answer from before a failed refresh is still shown, but it is not this month's state.
      add(
        result.waiting
          ? "loading"
          : result._tag === "Failure"
            ? "failed"
            : data === null
              ? "loading"
              : data.ledger.sources.some(
                    ({ status }) => status === "partial" || status === "failed",
                  )
                ? "partial"
                : "ready",
      );
    }
    return { sources, environments };
  }).pipe(Atom.withLabel(`web-usage-allocation:month:${month}`)),
);

export function useUsageAllocation(month: string) {
  const gt = useGT();
  const { sources, environments } = useAtomValue(monthAtom(month));
  const decided = useAtomValue(decidedAtom);
  const allocation =
    environments.length === 0
      ? null
      : buildUsageAllocation(
          month,
          environments,
          [
            { id: USAGE_CLIENT_MESURA, name: gt`Mesura (general)` },
            { id: USAGE_CLIENT_PERSONAL, name: gt`Personal / outside Mesura` },
          ],
          decided,
        );
  return { allocation, sources, environments };
}

/** Reads the month again. A stored month is scanned again too, while its history still exists. */
export async function refreshUsageAllocation(
  month: string,
  environments: readonly AllocationEnvironment[],
): Promise<void> {
  await Promise.all(
    environments.map(async ({ environmentId, data }) => {
      if (data.storedAt !== null) {
        const target = { environmentId, input: { ...monthInput(month), rescan: true } };
        await runAtomCommand(appAtomRegistry, rescanMonth, target, { reportFailure: false });
      }
      appAtomRegistry.refresh(readMonth({ environmentId, input: monthInput(month) }));
    }),
  );
}

type Undated<Record> = Record extends unknown ? Omit<Record, "updatedAt"> : never;
export type UsageAllocationDecision = Undated<UsageAllocationRecord>;

/** What this window already stored in each environment since its last answer. */
const storedHere = new Set<string>();
const storedKey = (environmentId: EnvironmentId, record: UsageAllocationRecord) =>
  JSON.stringify([environmentId, usageAllocationRecordKey(record), record.updatedAt]);

/** The records each environment lacks, or has only in an older version, removals included. */
function missingRecords(environments: readonly AllocationEnvironment[]) {
  const merged = mergeAllocationRecords([
    ...environments.map(({ data }) => data.records),
    appAtomRegistry.get(decidedAtom),
  ]);
  return environments.map((environment) => {
    const own = new Map(
      environment.data.records.map((record) => [
        usageAllocationRecordKey(record),
        record.updatedAt,
      ]),
    );
    const missing = [...merged].flatMap(([key, record]) =>
      own.get(key) === record.updatedAt ||
      storedHere.has(storedKey(environment.environmentId, record))
        ? []
        : [record],
    );
    return { environment, missing };
  });
}

/**
 * Gives every environment the records it lacks, so one that was offline catches up with what was
 * decided meanwhile. Answers the labels of those that did not save.
 */
export async function syncUsageAllocation(
  environments: readonly AllocationEnvironment[],
): Promise<readonly string[]> {
  const results = await Promise.all(
    missingRecords(environments).map(async ({ environment: { environmentId, label }, missing }) => {
      if (missing.length === 0) return null;
      const result = await runAtomCommand(
        appAtomRegistry,
        saveRecords,
        { environmentId, input: { records: missing } },
        { reportFailure: false },
      );
      if (result._tag !== "Success") return label;
      for (const record of missing) storedHere.add(storedKey(environmentId, record));
      return null;
    }),
  );
  return results.filter((label) => label !== null);
}

/** Saves the decisions in every given environment. Answers the labels of those that did not. */
export async function saveUsageAllocation(
  environments: readonly AllocationEnvironment[],
  decisions: readonly UsageAllocationDecision[],
): Promise<readonly string[]> {
  const updatedAt = new Date().toISOString();
  const records = decisions.map(
    (decision) => ({ ...decision, updatedAt }) as UsageAllocationRecord,
  );
  const before = mergeAllocationRecords([appAtomRegistry.get(decidedAtom)]);
  appAtomRegistry.set(decidedAtom, [
    ...mergeAllocationRecords([appAtomRegistry.get(decidedAtom), records]).values(),
  ]);
  const failed = await syncUsageAllocation(environments);
  if (failed.length === environments.length) {
    // Kept nowhere, these decisions must not look saved. Later ones stay.
    const own = new Set(records);
    appAtomRegistry.set(
      decidedAtom,
      appAtomRegistry.get(decidedAtom).flatMap((record) => {
        if (!own.has(record)) return [record];
        const earlier = before.get(usageAllocationRecordKey(record));
        return earlier === undefined ? [] : [earlier];
      }),
    );
  }
  return failed;
}

export const usageAllocationSavePermissionAtom = saveRecords.permissionAtom;
