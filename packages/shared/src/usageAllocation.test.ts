import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  UsageAllocationMonth,
  UsageAllocationRecord,
  UsageLimitReading,
} from "@t3tools/contracts/usageAllocation";
import { describe, expect, it } from "vite-plus/test";

import {
  type AllocationEnvironment,
  buildUsageAllocation,
  mergeAllocationRecords,
  splitToCents,
  usageMonthBounds,
  usageMonthShift,
  weeklyCycles,
} from "./usageAllocation.ts";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const CLAUDE = "anthropic:me@example.com";
const at = (iso: string) => Math.floor(Date.parse(iso) / HOUR);
const sum = (values: readonly (number | null)[]) =>
  Math.round(values.reduce<number>((total, value) => total + (value ?? 0), 0) * 100) / 100;

type Use = readonly [owner: string, project: string | null, hour: string, costUsd: number];

function environment(
  id: string,
  uses: readonly Use[],
  extra: {
    readonly hostId?: string;
    readonly subscription?: string;
    readonly records?: readonly UsageAllocationRecord[];
    readonly readings?: readonly UsageLimitReading[];
    readonly kind?: "thread" | "folder";
  } = {},
): AllocationEnvironment {
  const data: UsageAllocationMonth = {
    storedAt: null,
    records: extra.records ?? [],
    readings: extra.readings ?? [],
    ledger: {
      month: "2026-11",
      timeZone: "UTC",
      readAt: "2026-12-01T00:00:00.000Z",
      sources: [
        {
          status: "ok",
          fingerprint: {
            hostId: extra.hostId ?? id,
            provider: "claude",
            resolvedHomePath: "/home/dev/.claude/projects",
            volumeId: "1:1",
          },
        },
      ],
      owners: uses.map(([owner, project]) => ({
        kind: extra.kind ?? "thread",
        id: owner,
        title: owner,
        project,
      })),
      sessions: uses.map(([owner], index) => ({ id: `${id}:${owner}`, owner: index })),
      accounts: [
        { provider: "claude", subscription: extra.subscription ?? CLAUDE, label: "me@example.com" },
      ],
      rows: uses.map(([, , hour, costUsd], session) => ({
        source: 0,
        session,
        account: 0,
        hour: at(hour),
        tokens: costUsd * 1000,
        costUsd,
        unpricedTokens: 0,
      })),
      unpriced: [],
    },
  };
  return { environmentId: EnvironmentId.make(id), label: id, data };
}

const price = (amount: number | null, updatedAt = "2026-12-01T00:00:00.000Z") =>
  ({
    kind: "price",
    month: "2026-11",
    subscription: CLAUDE,
    amount,
    currency: "USD",
    updatedAt,
  }) satisfies UsageAllocationRecord;

const reading = (
  resetsAt: string,
  usedPercent: number,
  observedAt: string,
  window = "primary:7d",
) =>
  ({
    subscription: CLAUDE,
    label: "me@example.com",
    providerInstanceId: null,
    window,
    windowMinutes: 7 * 24 * 60,
    usedPercent,
    resetsAt,
    observedAt,
  }) satisfies UsageLimitReading;

const build = (...environments: AllocationEnvironment[]) =>
  buildUsageAllocation("2026-11", environments, [{ id: "personal", name: "Personal" }]);

describe("split by use", () => {
  it("splits the whole fee over every use, the unassigned one included", () => {
    const allocation = build(
      environment(
        "server",
        [
          ["a", "one", "2026-11-02T00:00:00Z", 1],
          ["b", "two", "2026-11-03T00:00:00Z", 1],
          ["c", null, "2026-11-04T00:00:00Z", 1],
        ],
        { records: [price(100)] },
      ),
    );
    const [subscription] = allocation.subscriptions;
    expect(subscription?.shares.map((share) => share.byUse)).toEqual([33.34, 33.33, 33.33]);
    expect(sum(subscription!.shares.map((share) => share.byUse))).toBe(100);
    expect(allocation.costUsd).toBe(3);
    expect(allocation.projects.reduce((total, entry) => total + entry.costUsd, 0)).toBe(3);
  });

  it("adds the use of two machines on one sign-in before splitting its fee", () => {
    const allocation = build(
      environment("server", [["a", "one", "2026-11-02T00:00:00Z", 3]], { records: [price(100)] }),
      environment("laptop", [["b", "two", "2026-11-02T00:00:00Z", 1]]),
    );
    expect(allocation.subscriptions).toHaveLength(1);
    expect(allocation.subscriptions[0]?.shares.map((share) => share.byUse)).toEqual([75, 25]);
  });

  it("counts a transcript folder two servers read once, as the server that knows its threads", () => {
    const uses: readonly Use[] = [["a", "one", "2026-11-02T00:00:00Z", 3]];
    const allocation = build(
      environment("dev", [["/tmp/x", null, "2026-11-02T00:00:00Z", 3]], {
        hostId: "host",
        kind: "folder",
      }),
      environment("stable", uses, { hostId: "host" }),
    );
    expect(allocation.costUsd).toBe(3);
    expect(allocation.projects.map((entry) => entry.project)).toEqual(["one"]);
  });

  it("counts a session copied to another machine once, with what each machine added", () => {
    const server = environment("server", [
      ["a", "one", "2026-11-02T00:00:00Z", 3],
      ["a", "one", "2026-11-02T05:00:00Z", 2],
    ]);
    const laptop = environment("laptop", [
      ["a", "one", "2026-11-02T00:00:00Z", 3],
      ["a", "one", "2026-11-03T00:00:00Z", 4],
    ]);
    const sameSession = ({ data, ...rest }: AllocationEnvironment): AllocationEnvironment => ({
      ...rest,
      data: {
        ...data,
        ledger: {
          ...data.ledger,
          sessions: data.ledger.sessions.map((session) => ({ ...session, id: "copied" })),
        },
      },
    });
    expect(build(sameSession(server), sameSession(laptop)).costUsd).toBe(9);
  });

  it("keeps sign-ins without a known account apart by machine", () => {
    const subscription = "#instance:codex";
    const allocation = build(
      environment("server", [["a", "one", "2026-11-02T00:00:00Z", 3]], { subscription }),
      environment("laptop", [["b", "two", "2026-11-02T00:00:00Z", 1]], { subscription }),
    );
    expect(allocation.subscriptions.map((entry) => entry.costUsd)).toEqual([3, 1]);
  });

  it("weighs tokens when no model of the subscription has a price", () => {
    const { data, ...rest } = environment(
      "server",
      [
        ["a", "one", "2026-11-02T00:00:00Z", 3],
        ["b", "two", "2026-11-02T00:00:00Z", 1],
      ],
      { records: [price(100)] },
    );
    const rows = data.ledger.rows.map((row) => ({
      ...row,
      costUsd: 0,
      unpricedTokens: row.tokens,
    }));
    const [subscription] = build({
      ...rest,
      data: { ...data, ledger: { ...data.ledger, rows } },
    }).subscriptions;
    expect(subscription?.shares.map((share) => share.byUse)).toEqual([75, 25]);
  });

  it("has no split without a fee", () => {
    const [subscription] = build(
      environment("server", [["a", "one", "2026-11-02T00:00:00Z", 3]]),
    ).subscriptions;
    expect(subscription?.fee).toBeNull();
    expect(subscription?.shares[0]?.byUse).toBeNull();
  });
});

describe("assignments", () => {
  const assign = (
    kind: "thread" | "project",
    id: string,
    client: string | null,
    project: string | null = null,
  ) =>
    ({
      kind: "assignment",
      target: { kind, id },
      client,
      project,
      updatedAt: "2026-12-01T00:00:00.000Z",
    }) satisfies UsageAllocationRecord;
  const client = (id: string, name: string | null, updatedAt = "2026-12-01T00:00:00.000Z") =>
    ({ kind: "client", id, name, updatedAt }) satisfies UsageAllocationRecord;

  it("takes a thread's client from its project unless the thread names its own", () => {
    const allocation = build(
      environment(
        "server",
        [
          ["a", "proposals", "2026-11-02T00:00:00Z", 3],
          ["b", "proposals", "2026-11-02T00:00:00Z", 2],
          ["c", null, "2026-11-02T00:00:00Z", 1],
        ],
        {
          records: [
            client("acme", "Acme"),
            assign("project", "proposals", "acme"),
            assign("thread", "b", "personal"),
            assign("thread", "c", null, "proposals"),
          ],
        },
      ),
    );
    expect(allocation.projects.map((p) => [p.project, p.clientId, p.costUsd])).toEqual([
      ["proposals", "acme", 4],
      ["proposals", "personal", 2],
    ]);
  });

  it("drops the assignments of a removed client, and lets the newest record win", () => {
    const uses: readonly Use[] = [["a", "one", "2026-11-02T00:00:00Z", 1]];
    const allocation = build(
      environment("server", uses, {
        records: [client("acme", "Acme"), assign("project", "one", "acme")],
      }),
      environment("laptop", [], { records: [client("acme", null, "2026-12-02T00:00:00.000Z")] }),
    );
    expect(allocation.projects[0]?.clientId).toBeNull();
    const merged = mergeAllocationRecords([
      [price(20, "2026-12-03T00:00:00.000Z")],
      [price(10, "2026-12-02T00:00:00.000Z")],
    ]);
    expect([...merged.values()]).toEqual([price(20, "2026-12-03T00:00:00.000Z")]);
  });
});

describe("split by capacity", () => {
  it("bills the used part of each week and leaves the rest idle, to the cent", () => {
    // The first cycle covers Nov 1 to 8 at 50 %, the second Nov 8 to 15 at 100 %.
    const allocation = build(
      environment(
        "server",
        [
          ["a", "one", "2026-11-02T00:00:00Z", 3],
          ["b", "two", "2026-11-03T00:00:00Z", 1],
          ["c", "two", "2026-11-09T00:00:00Z", 5],
        ],
        {
          records: [price(300)],
          readings: [
            reading("2026-11-08T00:00:00Z", 20, "2026-11-02T00:00:00Z"),
            reading("2026-11-08T00:00:02Z", 50, "2026-11-07T00:00:00Z"),
            reading("2026-11-15T00:00:00Z", 100, "2026-11-14T00:00:00Z"),
          ],
        },
      ),
    );
    // USD 300 over 30 days is USD 70 a week.
    const [subscription] = allocation.subscriptions;
    const byProject = Object.fromEntries(
      subscription!.shares.map((share) => [share.project, share.byCapacity]),
    );
    expect(byProject).toEqual({ one: 26.25, two: 78.75 });
    expect(subscription?.capacity).toMatchObject({
      idle: 35,
      unmeasured: 160,
      validFrom: Date.parse("2026-11-01T00:00:00Z"),
    });
  });

  it("ends a cycle at an early reset and ignores a late answer about it", () => {
    const cycles = weeklyCycles([
      reading("2026-11-08T00:00:00Z", 77, "2026-11-04T00:00:00Z"),
      reading("2026-11-11T00:00:00Z", 1, "2026-11-04T00:10:00Z"),
      reading("2026-11-08T00:00:00Z", 78, "2026-11-04T00:11:00Z"),
      reading("2026-11-11T00:00:00Z", 9, "2026-11-05T00:00:00Z"),
    ]);
    expect(cycles).toEqual([
      {
        startsAt: Date.parse("2026-11-01T00:00:00Z"),
        endsAt: Date.parse("2026-11-04T00:00:00Z"),
        usedPercent: 77,
      },
      {
        startsAt: Date.parse("2026-11-04T00:00:00Z"),
        endsAt: Date.parse("2026-11-11T00:00:00Z"),
        usedPercent: 9,
      },
    ]);
  });

  it("does not call a week without any reading idle", () => {
    const allocation = build(
      environment("server", [["a", "one", "2026-11-02T00:00:00Z", 1]], {
        records: [price(300)],
        readings: [
          reading("2026-11-08T00:00:00Z", 100, "2026-11-07T00:00:00Z"),
          reading("2026-11-22T00:00:00Z", 100, "2026-11-21T00:00:00Z"),
        ],
      }),
    );
    // Nov 8 to 15 and Nov 22 to 30 have no reading; Nov 15 to 22 was used by something unseen.
    expect(allocation.subscriptions[0]?.capacity).toMatchObject({ idle: 70, unmeasured: 160 });
  });

  it("keeps the untouched time before a window's first use as an idle cycle", () => {
    const cycles = weeklyCycles([
      reading("2026-11-08T00:00:00Z", 0, "2026-11-01T00:00:00Z"),
      reading("2026-11-10T00:00:00Z", 0, "2026-11-03T00:00:00Z"),
      reading("2026-11-11T00:00:00Z", 4, "2026-11-04T01:00:00Z"),
    ]);
    expect(cycles).toEqual([
      {
        startsAt: Date.parse("2026-11-01T00:00:00Z"),
        endsAt: Date.parse("2026-11-04T00:00:00Z"),
        usedPercent: 0,
      },
      {
        startsAt: Date.parse("2026-11-04T00:00:00Z"),
        endsAt: Date.parse("2026-11-11T00:00:00Z"),
        usedPercent: 4,
      },
    ]);
  });

  it("refuses an account with several weekly meters", () => {
    expect(
      weeklyCycles([
        reading("2026-11-08T00:00:00Z", 10, "2026-11-02T00:00:00Z", "primary:gemini-weekly"),
        reading("2026-11-08T00:00:00Z", 90, "2026-11-02T00:00:00Z", "primary:3p-weekly"),
      ]),
    ).toBeNull();
  });
});

it("rounds to cents without losing one", () => {
  const parts = splitToCents(200, [1, 1, 1, 1, 1, 1, 1]);
  expect(sum(parts)).toBe(200);
  expect(splitToCents(10, [0, 0])).toEqual([0, 0]);
});

it("bounds a month in its own time zone", () => {
  const { startsAt, endsAt } = usageMonthBounds("2026-12", "America/Argentina/Buenos_Aires");
  expect(startsAt).toBe(Date.parse("2026-12-01T03:00:00Z"));
  expect(endsAt - startsAt).toBe(31 * DAY);
  expect(usageMonthShift("2026-01", -1)).toBe("2025-12");
  expect(usageMonthShift("2026-12", 1)).toBe("2027-01");
});
