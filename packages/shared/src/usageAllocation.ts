/**
 * Mesura: splits each subscription's monthly fee between projects and clients. Pure, so the web
 * client can merge several environments and a script can check the same numbers.
 *
 * API-equivalent dollars are only weights here. They say how much of a subscription's use a
 * project made, never what was paid.
 */
import { isFoldableSubscriptionKey } from "@t3tools/contracts/accountLimits";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { UsageProviderKind } from "@t3tools/contracts/usage";
import {
  type UsageAllocationMonth,
  type UsageAllocationRecord,
  usageAllocationRecordKey,
  type UsageLimitReading,
  type UsageOwner,
} from "@t3tools/contracts/usageAllocation";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";

import { sourceIdentity } from "./usageMerge.ts";

const HOUR_MS = 60 * 60 * 1000;
const WEEK_MINUTES = 7 * 24 * 60;

export interface AllocationEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly data: UsageAllocationMonth;
}

export interface AllocationUse {
  readonly tokens: number;
  readonly costUsd: number;
  readonly unpricedTokens: number;
}

/** The parts of one fee. They add up to it to the cent. */
export interface AllocationShare extends AllocationUse {
  readonly project: string | null;
  readonly clientId: string | null;
  /** Of the subscription's API-equivalent cost, or of its tokens when none has a price. 0 to 1. */
  readonly useShare: number;
  /** Null without a fee. */
  readonly byUse: number | null;
  /** Null without a fee or a weekly reading. */
  readonly byCapacity: number | null;
}

export interface AllocationCycle {
  readonly startsAt: number;
  readonly endsAt: number;
  readonly usedPercent: number;
}

export interface AllocationSubscription extends AllocationUse {
  readonly key: string;
  readonly label: string;
  readonly provider: UsageProviderKind;
  readonly fee: { readonly amount: number; readonly currency: string } | null;
  readonly shares: readonly AllocationShare[];
  readonly capacity: {
    readonly cycles: readonly AllocationCycle[];
    /** Paid for and not used. */
    readonly idle: number;
    /** The part of the month no reading covers. */
    readonly unmeasured: number;
    /** Epoch ms the first cycle starts at: the split by capacity says nothing about earlier use. */
    readonly validFrom: number;
  } | null;
  /** Several weekly limits fill apart, so one fee cannot be spread over them. */
  readonly severalWeeklyLimits: boolean;
}

export interface AllocationThread extends AllocationUse {
  readonly environmentId: EnvironmentId;
  readonly environment: string;
  readonly owner: UsageOwner;
  readonly project: string | null;
  readonly clientId: string | null;
  /** The thread's own choice, which wins over its project's. */
  readonly ownClientId: string | null;
  readonly ownProject: string | null;
}

export interface AllocationProject extends AllocationUse {
  readonly project: string | null;
  readonly clientId: string | null;
  readonly daily: ReadonlyMap<string, AllocationUse>;
  readonly threads: readonly AllocationThread[];
}

export interface AllocationClient {
  readonly id: string;
  readonly name: string;
}

export interface UsageAllocation extends AllocationUse {
  readonly month: string;
  readonly timeZone: string;
  readonly clients: readonly AllocationClient[];
  /** The client each project's threads take unless they have their own. */
  readonly projectClients: ReadonlyMap<string, string>;
  readonly subscriptions: readonly AllocationSubscription[];
  /** One entry per project and client, the largest first; `project` null is unassigned use. */
  readonly projects: readonly AllocationProject[];
  readonly unpriced: readonly {
    readonly provider: UsageProviderKind;
    readonly model: string;
    readonly tokens: number;
  }[];
  readonly close: { readonly document: string; readonly closedAt: string } | null;
}

/** The newest record of each key across environments, removals included. */
export function mergeAllocationRecords(
  lists: Iterable<readonly UsageAllocationRecord[]>,
): ReadonlyMap<string, UsageAllocationRecord> {
  const merged = new Map<string, UsageAllocationRecord>();
  for (const records of lists) {
    for (const record of records) {
      const key = usageAllocationRecordKey(record);
      const held = merged.get(key);
      if (held === undefined || Date.parse(record.updatedAt) > Date.parse(held.updatedAt)) {
        merged.set(key, record);
      }
    }
  }
  return merged;
}

/** The month's bounds in epoch ms, `[start, end)`, in its own time zone. */
export function usageMonthBounds(
  month: string,
  timeZone: string,
): { readonly startsAt: number; readonly endsAt: number } {
  const [year = 1970, number = 1] = month.split("-").map(Number);
  const startOf = (y: number, m: number) => {
    const at = { year: y, month: m, day: 1 };
    return DateTime.makeZoned(at, { timeZone, adjustForTimeZone: true }).pipe(
      Option.map(DateTime.toEpochMillis),
      Option.getOrElse(() => Date.UTC(y, m - 1, 1)),
    );
  };
  return {
    startsAt: startOf(year, number),
    endsAt: number === 12 ? startOf(year + 1, 1) : startOf(year, number + 1),
  };
}

export function usageMonthShift(month: string, by: number): string {
  const [year = 1970, number = 1] = month.split("-").map(Number);
  const index = year * 12 + (number - 1) + by;
  return `${Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, "0")}`;
}

/** The account's own weekly windows. The Codex Spark meter is a side allowance beside them. */
const mainWeekly = (readings: readonly UsageLimitReading[]) =>
  readings.filter(
    (reading) => reading.windowMinutes === WEEK_MINUTES && /^(primary|codex):/.test(reading.window),
  );
const hasSeveralLimits = (weekly: readonly UsageLimitReading[]) =>
  new Set(weekly.map((reading) => reading.window)).size > 1;

/**
 * The account's one weekly window, as cycles in time order. A cycle runs from its reset time less
 * a week, and an early reset ends the one before it. Null when the account has no weekly window or
 * several of them: one fee cannot be spread over meters that fill separately.
 */
export function weeklyCycles(
  readings: readonly UsageLimitReading[],
): readonly AllocationCycle[] | null {
  const main = mainWeekly(readings).sort(
    (a, b) => Date.parse(a.observedAt) - Date.parse(b.observedAt),
  );
  if (main.length === 0 || hasSeveralLimits(main)) return null;
  const cycles: { startsAt: number; endsAt: number; usedPercent: number }[] = [];
  for (const { resetsAt, usedPercent } of main) {
    const endsAt = Date.parse(resetsAt);
    if (!Number.isFinite(endsAt)) continue;
    const startsAt = endsAt - WEEK_MINUTES * 60_000;
    const current = cycles.at(-1);
    // Providers move a reset time by seconds between readings of one window. The highest reading
    // counts, not the last: sessions running at once deliver older percentages late.
    if (current !== undefined && Math.abs(endsAt - current.endsAt) < HOUR_MS) {
      current.usedPercent = Math.max(current.usedPercent, usedPercent);
      continue;
    }
    // A late answer about a window that has already been replaced.
    if (current !== undefined && endsAt < current.endsAt) continue;
    // An untouched window slides forward with the clock until its first use.
    if (current?.usedPercent === 0 && usedPercent === 0 && startsAt <= current.endsAt) {
      current.endsAt = endsAt;
      continue;
    }
    if (current !== undefined) current.endsAt = Math.min(current.endsAt, startsAt);
    cycles.push({ startsAt, endsAt, usedPercent });
  }
  return cycles.length === 0 ? null : cycles;
}

/** Rounds the parts to cents so they add up to `total` exactly: the largest remainders gain one. */
export function splitToCents(total: number, parts: readonly number[]): readonly number[] {
  const sum = parts.reduce((acc, part) => acc + part, 0);
  if (sum <= 0) return parts.map(() => 0);
  const cents = Math.round(total * 100);
  const exact = parts.map((part) => (part / sum) * cents);
  const floors = exact.map(Math.floor);
  let left = cents - floors.reduce((acc, value) => acc + value, 0);
  const byRemainder = exact
    .map((value, index) => ({ index, remainder: value - floors[index]! }))
    .sort((a, b) => b.remainder - a.remainder || a.index - b.index);
  for (const { index } of byRemainder) {
    if (left <= 0) break;
    floors[index]! += 1;
    left -= 1;
  }
  return floors.map((value) => value / 100);
}

type MutableUse = { -readonly [K in keyof AllocationUse]: number };
const noUse = (): MutableUse => ({ tokens: 0, costUsd: 0, unpricedTokens: 0 });
function addUse(sum: MutableUse, use: AllocationUse): void {
  sum.tokens += use.tokens;
  sum.costUsd += use.costUsd;
  sum.unpricedTokens += use.unpricedTokens;
}
function getOrAdd<K, V>(map: Map<K, V>, key: K, make: () => V): V {
  let value = map.get(key);
  if (value === undefined) {
    value = make();
    map.set(key, value);
  }
  return value;
}
const byCost = (a: AllocationUse, b: AllocationUse) => b.costUsd - a.costUsd || b.tokens - a.tokens;
const pairKey = (project: string | null, clientId: string | null) =>
  JSON.stringify([project, clientId]);

const STATUS_RANK = { ok: 0, partial: 1, failed: 2, missing: 3 } as const;

/** Two servers can read one transcript folder. Only the one that knows most threads counts it. */
function claimSources(environments: readonly AllocationEnvironment[]): ReadonlySet<string> {
  const identity = sourceIdentity(
    environments.flatMap(({ data }) => data.ledger.sources.map((source) => source.fingerprint)),
  );
  const candidates = environments.flatMap(({ data: { ledger } }, environment) => {
    const threadTokens = ledger.sources.map(() => 0);
    for (const row of ledger.rows) {
      const owner = ledger.owners[ledger.sessions[row.session]?.owner ?? -1];
      if (owner?.kind === "thread") threadTokens[row.source]! += row.tokens;
    }
    return ledger.sources.map((source, index) => ({
      id: `${environment}:${index}`,
      key: identity(source.fingerprint),
      rank: STATUS_RANK[source.status],
      threadTokens: threadTokens[index]!,
      readAt: Date.parse(ledger.readAt) || 0,
    }));
  });
  candidates.sort(
    (a, b) => a.rank - b.rank || b.threadTokens - a.threadTokens || b.readAt - a.readAt,
  );
  const owners = new Map<string, string>();
  for (const { key, id } of candidates) if (!owners.has(key)) owners.set(key, id);
  return new Set(owners.values());
}

const copyKey = (provider: string, sessionId: string, hour: number) =>
  `${provider}\0${sessionId}\0${hour}`;

/**
 * A transcript copied to another machine is in both ledgers. Each hour of such a session counts
 * where it is most complete, so a session that went on after the copy keeps both of its parts.
 */
function largestCopies(
  environments: readonly AllocationEnvironment[],
  claimed: ReadonlySet<string>,
): ReadonlyMap<string, { readonly environment: number; readonly tokens: number }> {
  const largest = new Map<string, { environment: number; tokens: number }>();
  if (environments.length < 2) return largest;
  for (const [environment, { data }] of environments.entries()) {
    const { ledger } = data;
    const own = new Map<string, number>();
    for (const row of ledger.rows) {
      const session = ledger.sessions[row.session];
      const account = ledger.accounts[row.account];
      if (!session?.id || account === undefined) continue;
      if (!claimed.has(`${environment}:${row.source}`)) continue;
      const key = copyKey(account.provider, session.id, row.hour);
      own.set(key, (own.get(key) ?? 0) + row.tokens);
    }
    for (const [key, tokens] of own) {
      if (tokens > (largest.get(key)?.tokens ?? -1)) largest.set(key, { environment, tokens });
    }
  }
  return largest;
}

/** A sign-in the provider did not name is one machine's: two of them are two subscriptions. */
const scopedKey = (subscription: string, environmentId: string) =>
  isFoldableSubscriptionKey(subscription) ? subscription : `${subscription}@${environmentId}`;

function splitByCapacity(
  fee: number,
  cycles: readonly AllocationCycle[],
  bounds: { readonly startsAt: number; readonly endsAt: number },
  costByHour: readonly ReadonlyMap<number, number>[],
) {
  const perMs = fee / (bounds.endsAt - bounds.startsAt);
  const inMonth = (at: number) => Math.min(Math.max(at, bounds.startsAt), bounds.endsAt);
  const parts = costByHour.map(() => 0);
  let used = 0;
  let measured = 0;
  for (const cycle of cycles) {
    const from = inMonth(cycle.startsAt);
    const to = inMonth(cycle.endsAt);
    if (to <= from) continue;
    measured += (to - from) * perMs;
    const costs = costByHour.map((hours) => {
      let cost = 0;
      for (const [hour, value] of hours) {
        if (hour * HOUR_MS >= from && hour * HOUR_MS < to) cost += value;
      }
      return cost;
    });
    const total = costs.reduce((sum, cost) => sum + cost, 0);
    // Use nothing here explains (another machine, the provider's own apps) stays idle, not billed.
    if (total <= 0) continue;
    const spent = (to - from) * perMs * (cycle.usedPercent / 100);
    used += spent;
    for (const [index, cost] of costs.entries()) parts[index]! += (cost / total) * spent;
  }
  const cents = splitToCents(fee, [...parts, measured - used, Math.max(0, fee - measured)]);
  return {
    parts: cents.slice(0, parts.length),
    idle: cents[parts.length]!,
    unmeasured: cents[parts.length + 1]!,
  };
}

export function buildUsageAllocation(
  month: string,
  environments: readonly AllocationEnvironment[],
  builtInClients: readonly AllocationClient[],
  /** Decisions still on their way to the environments. */
  pending: readonly UsageAllocationRecord[] = [],
): UsageAllocation {
  const records = mergeAllocationRecords([
    ...environments.map(({ data }) => data.records),
    pending,
  ]);
  const timeZone = environments[0]?.data.ledger.timeZone ?? "UTC";
  const bounds = usageMonthBounds(month, timeZone);
  const claimed = claimSources(environments);
  const dayOf = new Intl.DateTimeFormat("en-CA", { timeZone, dateStyle: "short" });
  const days = new Map<number, string>();

  const assignmentOf = (kind: UsageOwner["kind"], id: string) => {
    const record = records.get(`assignment:${kind}:${id}`);
    return record?.kind === "assignment" ? record : undefined;
  };
  const clients = new Map(builtInClients.map((client) => [client.id, client]));
  for (const record of records.values()) {
    if (record.kind === "client" && record.name !== null) {
      clients.set(record.id, { id: record.id, name: record.name });
    }
  }
  const knownClient = (id: string | null | undefined) =>
    id !== null && id !== undefined && clients.has(id) ? id : null;

  const total = noUse();
  const threads = new Map<string, MutableUse & Omit<AllocationThread, keyof AllocationUse>>();
  const projects = new Map<
    string,
    MutableUse & {
      project: string | null;
      clientId: string | null;
      daily: Map<string, MutableUse>;
      threads: AllocationThread[];
    }
  >();
  const subscriptions = new Map<
    string,
    MutableUse & {
      label: string;
      provider: UsageProviderKind;
      lines: Map<
        string,
        MutableUse & { project: string | null; clientId: string | null; hours: Map<number, number> }
      >;
    }
  >();
  const unpriced = new Map<string, UsageAllocation["unpriced"][number]>();

  const copies = largestCopies(environments, claimed);

  for (const [environmentIndex, { environmentId, label, data }] of environments.entries()) {
    const { ledger } = data;
    const counted = ledger.sources.map((_, index) => claimed.has(`${environmentIndex}:${index}`));
    const owners = ledger.owners.map((owner) => {
      const own = owner.kind === "project" ? undefined : assignmentOf(owner.kind, owner.id);
      const project = own?.project ?? owner.project;
      const ownClientId = knownClient(own?.client);
      return {
        owner,
        project,
        clientId:
          ownClientId ??
          (project === null ? null : knownClient(assignmentOf("project", project)?.client)),
        ownClientId,
        ownProject: own?.project ?? null,
      };
    });
    for (const row of ledger.rows) {
      const session = ledger.sessions[row.session];
      const owner = owners[session?.owner ?? -1];
      const account = ledger.accounts[row.account];
      if (!counted[row.source] || owner === undefined || account === undefined) continue;
      const copy = copies.get(copyKey(account.provider, session!.id, row.hour));
      if (copy !== undefined && copy.environment !== environmentIndex) continue;
      addUse(total, row);
      addUse(
        getOrAdd(threads, `${environmentId}:${owner.owner.kind}:${owner.owner.id}`, () => ({
          ...noUse(),
          environmentId,
          environment: label,
          ...owner,
        })),
        row,
      );
      const key = pairKey(owner.project, owner.clientId);
      const { project, clientId } = owner;
      const group = getOrAdd(projects, key, () => ({
        ...noUse(),
        project,
        clientId,
        daily: new Map(),
        threads: [],
      }));
      addUse(group, row);
      const day = getOrAdd(days, row.hour, () => dayOf.format(row.hour * HOUR_MS));
      addUse(getOrAdd(group.daily, day, noUse), row);
      const subscription = getOrAdd(
        subscriptions,
        scopedKey(account.subscription, environmentId),
        () => ({
          ...noUse(),
          label: account.label,
          provider: account.provider,
          lines: new Map(),
        }),
      );
      addUse(subscription, row);
      const line = getOrAdd(subscription.lines, key, () => ({
        ...noUse(),
        project,
        clientId,
        hours: new Map<number, number>(),
      }));
      addUse(line, row);
      line.hours.set(row.hour, (line.hours.get(row.hour) ?? 0) + row.costUsd);
    }
    for (const { source, provider, model, tokens } of ledger.unpriced) {
      if (!counted[source]) continue;
      const key = `${provider}\0${model}`;
      const held = unpriced.get(key)?.tokens ?? 0;
      unpriced.set(key, { provider, model, tokens: held + tokens });
    }
  }
  for (const thread of threads.values()) {
    projects.get(pairKey(thread.project, thread.clientId))?.threads.push(thread);
  }

  const readings = environments.flatMap(({ environmentId, data }) =>
    data.readings.map((reading) => ({
      ...reading,
      subscription: scopedKey(reading.subscription, environmentId),
    })),
  );
  const close = records.get(`close:${month}`);
  return {
    ...total,
    month,
    timeZone,
    clients: [...clients.values()].sort((a, b) => a.name.localeCompare(b.name)),
    projectClients: new Map(
      [...records.values()].flatMap((record) =>
        record.kind === "assignment" &&
        record.target.kind === "project" &&
        knownClient(record.client) !== null
          ? [[record.target.id, record.client!]]
          : [],
      ),
    ),
    subscriptions: [...subscriptions]
      .map(([key, { label, provider, lines, ...use }]): AllocationSubscription => {
        const price = records.get(`price:${month}:${key}`);
        const fee =
          price?.kind === "price" && price.amount !== null
            ? { amount: price.amount, currency: price.currency }
            : null;
        const ordered = [...lines.values()].sort(byCost);
        // Without any known price, tokens are the only weight left.
        const weigh = (part: AllocationUse) => (use.costUsd > 0 ? part.costUsd : part.tokens);
        const byUse =
          fee === null || weigh(use) <= 0 ? null : splitToCents(fee.amount, ordered.map(weigh));
        const own = readings.filter((reading) => reading.subscription === key);
        const cycles = weeklyCycles(own);
        const overlaps = cycles?.filter(
          (cycle) => cycle.endsAt > bounds.startsAt && cycle.startsAt < bounds.endsAt,
        );
        const capacity =
          overlaps === undefined || overlaps.length === 0
            ? null
            : splitByCapacity(
                fee?.amount ?? 0,
                overlaps,
                bounds,
                ordered.map((line) => line.hours),
              );
        return {
          ...use,
          key,
          label,
          provider,
          fee,
          shares: ordered.map(({ hours: _hours, ...line }, index) => ({
            ...line,
            useShare: weigh(use) > 0 ? weigh(line) / weigh(use) : 0,
            byUse: byUse?.[index] ?? null,
            byCapacity: fee === null ? null : (capacity?.parts[index] ?? null),
          })),
          capacity:
            capacity === null
              ? null
              : {
                  cycles: overlaps!,
                  idle: capacity.idle,
                  unmeasured: capacity.unmeasured,
                  validFrom: Math.max(overlaps![0]!.startsAt, bounds.startsAt),
                },
          severalWeeklyLimits: hasSeveralLimits(mainWeekly(own)),
        };
      })
      .sort(byCost),
    projects: [...projects.values()]
      .map((group) => ({ ...group, threads: [...group.threads].sort(byCost) }))
      .sort(byCost),
    unpriced: [...unpriced.values()].sort((a, b) => b.tokens - a.tokens),
    close:
      close?.kind === "close" && close.document !== null
        ? { document: close.document, closedAt: close.updatedAt }
        : null,
  };
}
