import {
  ACCOUNT_LIMITS_CONTRACT_VERSION,
  type AccountLimitsNamespace,
  type AccountLimitsSnapshot,
  type AccountLimitsSummary,
  type AccountLimitsWindow,
} from "@t3tools/contracts/accountLimits";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProviderResetCredits } from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider, ServerProviderState } from "@t3tools/contracts/server";
import { describe, expect, it } from "vite-plus/test";

import {
  accountLimitsWindowPacePercent,
  projectAccountLimits,
  selectVisibleAccountLimitWindows,
  type AccountLimitsRow,
  type EnvironmentAccountLimitsInput,
} from "./accountLimits";

const NOW = Date.parse("2026-08-22T12:10:00.000Z");

function provider(input: {
  readonly instanceId: string;
  readonly driver: "claudeAgent" | "codex" | "cursor";
  readonly displayName?: string;
  readonly accentColor?: string;
  readonly installed?: boolean;
  readonly status?: ServerProviderState;
  readonly resetCredits?: ServerProviderResetCredits;
  readonly resetCreditsCheckedAt?: string;
}): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(input.instanceId),
    driver: ProviderDriverKind.make(input.driver),
    ...(input.displayName ? { displayName: input.displayName } : {}),
    ...(input.accentColor ? { accentColor: input.accentColor } : {}),
    enabled: true,
    installed: input.installed ?? true,
    version: null,
    status: input.status ?? "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-08-22T12:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    ...(input.resetCredits
      ? {
          usageLimits: {
            checkedAt: input.resetCreditsCheckedAt ?? "2026-08-22T12:00:00.000Z",
            windows: [],
            resetCredits: input.resetCredits,
          },
        }
      : {}),
  };
}

function snapshot(input: {
  readonly instanceId: string;
  readonly driver: "claudeAgent" | "codex";
  readonly usedPercent: number;
  readonly observedAt?: string;
  readonly attemptedAt?: string;
  readonly failed?: boolean;
  readonly accountKey?: string;
  readonly accountLabel?: string;
  readonly windows?: readonly AccountLimitsWindow[];
}): AccountLimitsSnapshot {
  const observedAt = input.observedAt ?? "2026-08-22T12:09:00.000Z";
  return {
    subscription: input.accountKey
      ? { key: input.accountKey, label: input.accountLabel ?? input.accountKey }
      : { key: `#instance:${input.instanceId}`, label: input.instanceId },
    reader: {
      providerInstanceId: ProviderInstanceId.make(input.instanceId),
      driver: ProviderDriverKind.make(input.driver),
    },
    observation: {
      plan: "pro",
      observedAt,
      source: "poll",
      windows: input.windows ?? [
        {
          id: "seven_day",
          label: "7d",
          usedPercent: input.usedPercent,
          resetsAt: "2026-08-29T12:00:00.000Z",
          windowMinutes: 10_080,
        },
      ],
    },
    lastAttempt: {
      attemptedAt: input.attemptedAt ?? observedAt,
      status: input.failed ? "failed" : "succeeded",
      error: input.failed ? "Account-limit refresh failed." : null,
    },
  };
}

function summary(
  snapshots: readonly AccountLimitsSnapshot[],
  readAt = "2026-08-22T12:10:00.000Z",
): AccountLimitsSummary {
  return {
    contractVersion: ACCOUNT_LIMITS_CONTRACT_VERSION,
    readAt,
    snapshots,
  };
}

function environment(input: {
  readonly id: string;
  readonly label: string;
  readonly providers: readonly ServerProvider[];
  readonly summary: AccountLimitsSummary | null;
  readonly phase?: EnvironmentAccountLimitsInput["connectionPhase"];
  readonly isPending?: boolean;
  readonly error?: string | null;
}): EnvironmentAccountLimitsInput {
  return {
    environmentId: EnvironmentId.make(input.id),
    label: input.label,
    connectionPhase: input.phase ?? "connected",
    providers: input.providers,
    summary: input.summary,
    isPending: input.isPending ?? false,
    error: input.error ?? null,
    receivedAtMs: NOW,
  };
}

function percentOf(row: AccountLimitsRow | undefined, windowId = "seven_day"): number | undefined {
  return row?.windows.find((entry) => entry.window.id === windowId)?.window.usedPercent;
}

describe("projectAccountLimits", () => {
  it("keeps several accounts in one environment and titles each by its subscription", () => {
    const result = projectAccountLimits(
      [
        environment({
          id: "local",
          label: "Laptop",
          providers: [
            provider({ instanceId: "codex", driver: "codex" }),
            provider({
              instanceId: "codex_work",
              driver: "codex",
              displayName: "Work account",
              accentColor: "#4ade80",
            }),
          ],
          summary: summary([
            snapshot({
              instanceId: "codex",
              driver: "codex",
              usedPercent: 20,
              accountKey: "codex:home@example.com",
              accountLabel: "home@example.com",
            }),
            snapshot({
              instanceId: "codex_work",
              driver: "codex",
              usedPercent: 70,
              accountKey: "codex:work@example.com",
              accountLabel: "work@example.com",
            }),
          ]),
        }),
      ],
      NOW,
    );

    // A row is titled by the subscription it shows, not by the agent that read
    // it: two plans behind one agent would otherwise share a title.
    expect(result.rows.map((row) => row.providerLabel)).toEqual([
      "home@example.com",
      "work@example.com",
    ]);
    // The accent still comes from the instance that read it.
    expect(result.rows[1]?.accentColor).toBe("#4ade80");
    // Two titles that already differ tell themselves apart; a subtitle under
    // each would be noise.
    expect(result.rows.map((row) => row.subtitle)).toEqual([null, null]);
  });

  it("folds one subscription read from two environments into one row", () => {
    const providers = [provider({ instanceId: "claudeAgent", driver: "claudeAgent" })];
    const result = projectAccountLimits(
      [
        environment({
          id: "arch",
          label: "arch",
          providers,
          summary: summary(
            [
              snapshot({
                instanceId: "claudeAgent",
                driver: "claudeAgent",
                usedPercent: 0,
                accountKey: "claudeAgent:dev@example.com",
                accountLabel: "dev@example.com",
                observedAt: "2026-08-22T12:04:00.000Z",
                windows: [
                  {
                    id: "five_hour",
                    label: "5h",
                    usedPercent: 13,
                    resetsAt: "2026-08-22T16:00:00.000Z",
                    windowMinutes: 300,
                    // Carried over by a merge: older than the reading around it.
                    observedAt: "2026-08-22T11:40:00.000Z",
                  },
                  {
                    id: "seven_day",
                    label: "7d",
                    usedPercent: 17,
                    resetsAt: "2026-08-29T12:00:00.000Z",
                    windowMinutes: 10_080,
                    observedAt: "2026-08-22T12:04:00.000Z",
                  },
                ],
              }),
            ],
            "2026-08-22T12:10:00.000Z",
          ),
        }),
        environment({
          id: "vigilia",
          label: "vigilia-home",
          providers,
          summary: summary(
            [
              snapshot({
                instanceId: "claudeAgent",
                driver: "claudeAgent",
                usedPercent: 0,
                accountKey: "claudeAgent:dev@example.com",
                accountLabel: "dev@example.com",
                observedAt: "2026-08-22T12:06:00.000Z",
                windows: [
                  {
                    id: "five_hour",
                    label: "5h",
                    usedPercent: 18,
                    resetsAt: "2026-08-22T16:00:00.000Z",
                    windowMinutes: 300,
                    observedAt: "2026-08-22T12:06:00.000Z",
                  },
                  {
                    id: "seven_day",
                    label: "7d",
                    usedPercent: 17,
                    resetsAt: "2026-08-29T12:00:00.000Z",
                    windowMinutes: 10_080,
                    observedAt: "2026-08-22T11:20:00.000Z",
                  },
                ],
              }),
            ],
            "2026-08-22T12:10:00.000Z",
          ),
        }),
      ],
      NOW,
    );

    expect(result.rows).toHaveLength(1);
    // Each window takes the freshest of the two environments, not one whole
    // environment's reading.
    expect(percentOf(result.rows[0], "five_hour")).toBe(18);
    expect(percentOf(result.rows[0], "seven_day")).toBe(17);
    expect(result.rows[0]?.windows.find((entry) => entry.window.id === "seven_day")?.ageMs).toBe(
      6 * 60_000,
    );
    expect(result.rows[0]?.readingAgeMs).toBe(4 * 60_000);
    // One subscription needs nothing to tell it apart.
    expect(result.rows[0]?.subtitle).toBeNull();
    expect(result.rows[0]?.environments.map((entry) => entry.label)).toEqual([
      "arch",
      "vigilia-home",
    ]);
  });

  it("dates a window from the observation when the environment reports no window date", () => {
    const providers = [provider({ instanceId: "codex", driver: "codex" })];
    const result = projectAccountLimits(
      [
        environment({
          id: "old",
          label: "Old server",
          providers,
          summary: summary(
            [
              snapshot({
                instanceId: "codex",
                driver: "codex",
                usedPercent: 40,
                accountKey: "codex:dev@example.com",
                observedAt: "2026-08-22T12:08:00.000Z",
              }),
            ],
            "2026-08-22T12:10:00.000Z",
          ),
        }),
      ],
      NOW,
    );

    expect(result.rows[0]?.readingAgeMs).toBe(2 * 60_000);
  });

  it("keeps equal instance ids apart when no environment names an account", () => {
    const providers = [provider({ instanceId: "codex", driver: "codex" })];
    const result = projectAccountLimits(
      [
        environment({
          id: "laptop",
          label: "Laptop",
          providers,
          summary: summary(
            [
              snapshot({
                instanceId: "codex",
                driver: "codex",
                usedPercent: 15,
                observedAt: "2026-08-22T12:30:00.000Z",
              }),
            ],
            "2026-08-22T12:31:00.000Z",
          ),
        }),
        environment({
          id: "server",
          label: "Server",
          providers,
          summary: summary(
            [
              snapshot({
                instanceId: "codex",
                driver: "codex",
                usedPercent: 65,
                observedAt: "2026-08-22T11:30:00.000Z",
              }),
            ],
            "2026-08-22T11:31:00.000Z",
          ),
        }),
      ],
      NOW,
    );

    expect(result.rows).toHaveLength(2);
    expect(result.rows.map((row) => row.subtitle)).toEqual(["Laptop", "Server"]);
    expect(result.rows.map((row) => row.state)).toEqual(["current", "current"]);
    expect(result.rows.map((row) => percentOf(row))).toEqual([15, 65]);
  });

  it("leaves out an errored provider that never produced a reading", () => {
    // The case this exists for: a machine without the Codex CLI installed
    // answers every read with a failure, and a permanent "Refresh failed" row
    // reads as a broken subscription rather than as an absent provider.
    const result = projectAccountLimits(
      [
        environment({
          id: "server",
          label: "Server",
          providers: [
            provider({ instanceId: "claudeAgent", driver: "claudeAgent" }),
            provider({
              instanceId: "codex",
              driver: "codex",
              installed: false,
              status: "error",
            }),
          ],
          summary: summary([
            snapshot({ instanceId: "claudeAgent", driver: "claudeAgent", usedPercent: 10 }),
            {
              subscription: { key: "#instance:codex", label: "codex" },
              reader: {
                providerInstanceId: ProviderInstanceId.make("codex"),
                driver: ProviderDriverKind.make("codex"),
              },
              observation: null,
              lastAttempt: {
                attemptedAt: "2026-08-22T12:09:00.000Z",
                status: "failed",
                error: "Account-limit refresh failed.",
              },
            },
          ]),
        }),
      ],
      NOW,
    );

    expect(result.rows.map((row) => row.driver)).toEqual(["claudeAgent"]);
  });

  it("keeps a degraded provider that already reported a reading", () => {
    // `ready` is a narrow bar. An instance can sit at `warning` and still be the
    // one metering the account, so a reading already in hand keeps its row.
    const result = projectAccountLimits(
      [
        environment({
          id: "server",
          label: "Server",
          providers: [provider({ instanceId: "codex", driver: "codex", status: "warning" })],
          summary: summary([snapshot({ instanceId: "codex", driver: "codex", usedPercent: 44 })]),
        }),
      ],
      NOW,
    );

    expect(percentOf(result.rows[0])).toBe(44);
  });

  it("does not read `installed` as the gate", () => {
    // The probe reports both, and only `status` says whether a read can answer.
    const result = projectAccountLimits(
      [
        environment({
          id: "server",
          label: "Server",
          providers: [provider({ instanceId: "codex", driver: "codex", installed: false })],
          summary: summary([snapshot({ instanceId: "codex", driver: "codex", usedPercent: 12 })]),
        }),
      ],
      NOW,
    );

    expect(percentOf(result.rows[0])).toBe(12);
  });

  it("keeps one address on two providers apart", () => {
    const result = projectAccountLimits(
      [
        environment({
          id: "local",
          label: "Laptop",
          providers: [
            provider({ instanceId: "claudeAgent", driver: "claudeAgent" }),
            provider({ instanceId: "codex", driver: "codex" }),
          ],
          summary: summary([
            snapshot({
              instanceId: "claudeAgent",
              driver: "claudeAgent",
              usedPercent: 30,
              accountKey: "claudeAgent:dev@example.com",
            }),
            snapshot({
              instanceId: "codex",
              driver: "codex",
              usedPercent: 70,
              accountKey: "codex:dev@example.com",
            }),
          ]),
        }),
      ],
      NOW,
    );

    expect(result.rows).toHaveLength(2);
    expect(result.rows.map((row) => percentOf(row))).toEqual([30, 70]);
  });

  it("does not fold an environment that reports no account into one that does", () => {
    // The mixed-build case the optional contract fields exist for: an
    // environment on an older build sends no account key and must keep its own
    // row rather than inheriting another machine's numbers.
    const providers = [provider({ instanceId: "codex", driver: "codex" })];
    const result = projectAccountLimits(
      [
        environment({
          id: "new",
          label: "Updated",
          providers,
          summary: summary([
            snapshot({
              instanceId: "codex",
              driver: "codex",
              usedPercent: 30,
              accountKey: "codex:dev@example.com",
              accountLabel: "dev@example.com",
            }),
          ]),
        }),
        environment({
          id: "old",
          label: "Older build",
          providers,
          summary: summary([snapshot({ instanceId: "codex", driver: "codex", usedPercent: 55 })]),
        }),
      ],
      NOW,
    );

    expect(result.rows).toHaveLength(2);
    expect(result.rows.map((row) => percentOf(row))).toEqual([30, 55]);
    expect(result.rows[1]?.key.startsWith("#env:")).toBe(true);
    // Two rows, two keys: the environment that named no account keeps its own
    // rather than inheriting the other machine's numbers.
    expect(new Set(result.rows.map((row) => row.key)).size).toBe(2);
  });

  it("chooses the newest duplicate only inside one environment and instance", () => {
    const result = projectAccountLimits(
      [
        environment({
          id: "local",
          label: "Laptop",
          providers: [provider({ instanceId: "claude", driver: "claudeAgent" })],
          summary: summary([
            snapshot({
              instanceId: "claude",
              driver: "claudeAgent",
              usedPercent: 80,
              attemptedAt: "2026-08-22T12:08:00.000Z",
            }),
            snapshot({
              instanceId: "claude",
              driver: "claudeAgent",
              usedPercent: 25,
              attemptedAt: "2026-08-22T12:09:00.000Z",
            }),
          ]),
        }),
      ],
      NOW,
    );

    expect(percentOf(result.rows[0])).toBe(25);
  });

  it("hides meters that are presentation-only", () => {
    const result = projectAccountLimits(
      [
        environment({
          id: "local",
          label: "Laptop",
          providers: [provider({ instanceId: "codex", driver: "codex" })],
          summary: summary([
            snapshot({
              instanceId: "codex",
              driver: "codex",
              usedPercent: 0,
              windows: [
                {
                  id: "seven_day",
                  label: "7d",
                  usedPercent: 20,
                  resetsAt: null,
                  windowMinutes: 10_080,
                  meter: { id: "codex", label: "Codex" },
                },
                {
                  id: "seven_day",
                  label: "7d Spark",
                  usedPercent: 5,
                  resetsAt: null,
                  windowMinutes: 10_080,
                  meter: { id: "codex_spark", label: "GPT-5.3-Codex-Spark" },
                },
              ],
            }),
          ]),
        }),
      ],
      NOW,
    );

    expect(result.rows[0]?.windows.map((entry) => entry.window.label)).toEqual(["7d"]);
  });

  it("reports unsupported contracts, disconnected environments, and missing snapshots", () => {
    const oldSummary = { ...summary([]), contractVersion: 0 };
    const result = projectAccountLimits(
      [
        environment({
          id: "old",
          label: "Old server",
          providers: [],
          summary: oldSummary,
        }),
        environment({
          id: "offline",
          label: "Offline server",
          providers: [],
          summary: null,
          phase: "offline",
        }),
        environment({
          id: "empty",
          label: "Empty",
          providers: [provider({ instanceId: "codex", driver: "codex" })],
          summary: summary([]),
        }),
      ],
      NOW,
    );

    expect(result.environments.map((entry) => entry.state)).toEqual([
      "unsupported-contract",
      "disconnected",
      "ready",
    ]);
    expect(result.rows[0]?.state).toBe("missing");
  });

  it("reports initial loading and partial environment coverage", () => {
    const pending = environment({
      id: "pending",
      label: "Pending",
      providers: [],
      summary: null,
      isPending: true,
    });
    expect(projectAccountLimits([pending], NOW).isPending).toBe(true);

    const partial = projectAccountLimits(
      [
        pending,
        environment({
          id: "ready",
          label: "Ready",
          providers: [],
          summary: summary([]),
        }),
      ],
      NOW,
    );
    expect(partial.isPending).toBe(false);
    expect(partial.isPartial).toBe(true);
  });

  it("distinguishes current, stale, failed, and stale-failed readings", () => {
    const result = projectAccountLimits(
      [
        environment({
          id: "local",
          label: "Laptop",
          providers: [
            provider({ instanceId: "claude_current", driver: "claudeAgent" }),
            provider({ instanceId: "claude_stale", driver: "claudeAgent" }),
            provider({ instanceId: "claude_failed", driver: "claudeAgent" }),
            provider({ instanceId: "claude_stale_failed", driver: "claudeAgent" }),
          ],
          summary: summary([
            snapshot({
              instanceId: "claude_current",
              driver: "claudeAgent",
              usedPercent: 10,
              observedAt: "2026-08-22T12:06:00.000Z",
            }),
            snapshot({
              instanceId: "claude_stale",
              driver: "claudeAgent",
              usedPercent: 20,
              observedAt: "2026-08-22T12:05:00.000Z",
            }),
            snapshot({
              instanceId: "claude_failed",
              driver: "claudeAgent",
              usedPercent: 30,
              observedAt: "2026-08-22T12:09:00.000Z",
              attemptedAt: "2026-08-22T12:10:00.000Z",
              failed: true,
            }),
            snapshot({
              instanceId: "claude_stale_failed",
              driver: "claudeAgent",
              usedPercent: 50,
              observedAt: "2026-08-22T11:00:00.000Z",
              attemptedAt: "2026-08-22T12:09:00.000Z",
              failed: true,
            }),
          ]),
        }),
      ],
      NOW,
    );

    expect(result.rows.map((row) => row.state)).toEqual([
      "current",
      "stale",
      "refresh-failed",
      "stale-refresh-failed",
    ]);
  });

  it("reports a folded subscription as healthy when one environment refreshed it", () => {
    const providers = [provider({ instanceId: "claudeAgent", driver: "claudeAgent" })];
    const result = projectAccountLimits(
      [
        environment({
          id: "arch",
          label: "arch",
          providers,
          summary: summary([
            snapshot({
              instanceId: "claudeAgent",
              driver: "claudeAgent",
              usedPercent: 12,
              accountKey: "claudeAgent:dev@example.com",
              observedAt: "2026-08-22T11:00:00.000Z",
              attemptedAt: "2026-08-22T12:09:00.000Z",
              failed: true,
            }),
          ]),
        }),
        environment({
          id: "vigilia",
          label: "vigilia-home",
          providers,
          summary: summary([
            snapshot({
              instanceId: "claudeAgent",
              driver: "claudeAgent",
              usedPercent: 21,
              accountKey: "claudeAgent:dev@example.com",
              observedAt: "2026-08-22T12:09:00.000Z",
            }),
          ]),
        }),
      ],
      NOW,
    );

    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]?.state).toBe("current");
    expect(percentOf(result.rows[0])).toBe(21);
  });
});

describe("selectVisibleAccountLimitWindows", () => {
  it("hides Spark only in presentation and leaves source data unchanged", () => {
    const windows = [
      {
        id: "seven_day",
        label: "7d",
        usedPercent: 20,
        resetsAt: null,
        windowMinutes: 10_080,
        meter: { id: "codex", label: "Codex" },
      },
      {
        id: "seven_day",
        label: "7d Spark",
        usedPercent: 5,
        resetsAt: null,
        windowMinutes: 10_080,
        meter: { id: "codex_bengalfox", label: "GPT-5.3-Codex-Spark" },
      },
      {
        id: "five_hour",
        label: "5h Spark",
        usedPercent: 8,
        resetsAt: null,
        windowMinutes: 300,
        meter: { id: "codex_spark", label: "GPT-5.3-Codex-Spark" },
      },
      {
        id: "nimbus_quill",
        label: "Nimbus quill",
        usedPercent: 0,
        resetsAt: null,
        windowMinutes: null,
        meter: { id: "nimbus_quill", label: "Nimbus quill" },
      },
    ] as const;

    expect(selectVisibleAccountLimitWindows(windows)).toEqual([windows[0]]);
    expect(windows).toHaveLength(4);
  });
});

/** Generic behaviour tests use the paused vendors' keys; the pause has tests of its own. */
const NOTHING_PAUSED: ReadonlySet<AccountLimitsNamespace> = new Set();

describe("projectAccountLimits, one row per subscription", () => {
  function subscriptionSnapshot(input: {
    readonly key: string;
    readonly label: string;
    readonly reader?: {
      readonly instanceId: string;
      readonly driver: "claudeAgent" | "codex" | "antigravity";
    };
    readonly usedPercent?: number;
    readonly reason?: "unreachable" | "unauthorized" | "unrecognized" | "unknown";
  }): AccountLimitsSnapshot {
    const failed = input.reason !== undefined;
    return {
      subscription: { key: input.key, label: input.label },
      ...(input.reader
        ? {
            reader: {
              providerInstanceId: ProviderInstanceId.make(input.reader.instanceId),
              driver: ProviderDriverKind.make(input.reader.driver),
            },
          }
        : {}),
      observation: {
        plan: "pro",
        observedAt: "2026-08-22T12:09:00.000Z",
        source: "poll",
        windows: [
          {
            id: "five_hour",
            label: "5h",
            usedPercent: input.usedPercent ?? 10,
            resetsAt: "2026-08-22T18:00:00.000Z",
            windowMinutes: 300,
            observedAt: "2026-08-22T12:09:00.000Z",
          },
        ],
      },
      lastAttempt: {
        attemptedAt: "2026-08-22T12:09:00.000Z",
        status: failed ? "failed" : "succeeded",
        error: failed ? "Account-limit refresh failed." : null,
        ...(input.reason ? { reason: input.reason } : {}),
      },
    };
  }

  it("shows a subscription no provider instance read", () => {
    // The whole point of a directly polled subscription: it has no agent
    // behind it, and dropping it for that would hide the new rows entirely.
    const view = projectAccountLimits(
      [
        environment({
          id: "local",
          label: "Local",
          providers: [],
          summary: summary([subscriptionSnapshot({ key: "opencode-go:a", label: "OpenCode Go" })]),
        }),
      ],
      NOW,
      NOTHING_PAUSED,
    );

    expect(view.rows.map((row) => row.providerLabel)).toEqual(["OpenCode Go"]);
    expect(view.rows[0]?.driver).toBeUndefined();
  });

  it("labels a row by its subscription, not by the agent that read it", () => {
    // Two plans read through one OpenCode instance would otherwise render as
    // two rows both titled "OpenCode".
    const view = projectAccountLimits(
      [
        environment({
          id: "local",
          label: "Local",
          providers: [provider({ instanceId: "opencode", driver: "codex" })],
          summary: summary([
            // Both read through ONE instance. Keying the dedup by instance
            // collapsed these into one row, which is the whole point of the
            // feature lost — so the reader must be present here.
            subscriptionSnapshot({
              key: "opencode-go:a",
              label: "OpenCode Go",
              reader: { instanceId: "opencode", driver: "codex" },
            }),
            subscriptionSnapshot({
              key: "zai:b",
              label: "GLM Coding Plan",
              reader: { instanceId: "opencode", driver: "codex" },
            }),
          ]),
        }),
      ],
      NOW,
      NOTHING_PAUSED,
    );

    expect(view.rows.map((row) => row.providerLabel).sort()).toEqual([
      "GLM Coding Plan",
      "OpenCode Go",
    ]);
  });

  it("folds one subscription read through two different agents into one row", () => {
    // A ChatGPT plan reached through Codex and through another agent is one
    // plan with one allowance, however many agents report it.
    const view = projectAccountLimits(
      [
        environment({
          id: "local",
          label: "Local",
          providers: [
            provider({ instanceId: "codex", driver: "codex" }),
            provider({ instanceId: "other", driver: "claudeAgent" }),
          ],
          summary: summary([
            subscriptionSnapshot({
              key: "openai:dev@example.com",
              label: "dev@example.com",
              reader: { instanceId: "codex", driver: "codex" },
              usedPercent: 30,
            }),
            subscriptionSnapshot({
              key: "openai:dev@example.com",
              label: "dev@example.com",
              reader: { instanceId: "other", driver: "claudeAgent" },
              usedPercent: 30,
            }),
          ]),
        }),
      ],
      NOW,
    );

    expect(view.rows.length).toBe(1);
    expect(view.rows[0]?.key).toBe("openai:dev@example.com");
  });

  it("keeps the reader on a row an agent did report", () => {
    const view = projectAccountLimits(
      [
        environment({
          id: "local",
          label: "Local",
          providers: [provider({ instanceId: "codex", driver: "codex" })],
          summary: summary([
            subscriptionSnapshot({
              key: "openai:dev@example.com",
              label: "dev@example.com",
              reader: { instanceId: "codex", driver: "codex" },
            }),
          ]),
        }),
      ],
      NOW,
    );

    expect(view.rows[0]?.driver).toBe("codex");
  });

  it("names a reading it could not understand as our bug", () => {
    const view = projectAccountLimits(
      [
        environment({
          id: "local",
          label: "Local",
          providers: [],
          summary: summary([
            subscriptionSnapshot({
              key: "zai:b",
              label: "GLM Coding Plan",
              reason: "unrecognized",
            }),
          ]),
        }),
      ],
      NOW,
      NOTHING_PAUSED,
    );

    expect(view.rows[0]?.state).toBe("not-understood");
  });

  it("keeps an endpoint it could not reach apart from one it could not parse", () => {
    const view = projectAccountLimits(
      [
        environment({
          id: "local",
          label: "Local",
          providers: [],
          summary: summary([
            subscriptionSnapshot({ key: "zai:b", label: "GLM", reason: "unreachable" }),
          ]),
        }),
      ],
      NOW,
      NOTHING_PAUSED,
    );

    expect(view.rows[0]?.state).toBe("refresh-failed");
  });
  it("keeps two unnamed subscriptions from one agent apart, with unmixed windows", () => {
    // The same collision as the named case, on the branch the first fix did not
    // touch. Keying on the instance merged both plans' windows under one label,
    // which shows one plan's numbers beside the other's name.
    const view = projectAccountLimits(
      [
        environment({
          id: "local",
          label: "Local",
          providers: [provider({ instanceId: "opencode", driver: "codex" })],
          summary: summary([
            {
              ...subscriptionSnapshot({
                key: "#instance:opencode",
                label: "OpenCode",
                reader: { instanceId: "opencode", driver: "codex" },
                usedPercent: 11,
              }),
            },
            {
              ...subscriptionSnapshot({
                key: "#instance:opencode:1",
                label: "OpenCode",
                reader: { instanceId: "opencode", driver: "codex" },
                usedPercent: 77,
              }),
            },
          ]),
        }),
      ],
      NOW,
    );

    expect(view.rows).toHaveLength(2);
    expect(view.rows.map((row) => row.windows[0]?.window.usedPercent).sort()).toEqual([11, 77]);
  });

  it("shows no row for an agent that never reports limits", () => {
    // A ready Cursor or Grok instance would otherwise hold a "No reading yet"
    // row for ever, because the thing that clears one is a reading arriving.
    const view = projectAccountLimits(
      [
        environment({
          id: "local",
          label: "Local",
          providers: [provider({ instanceId: "cursor", driver: "cursor" })],
          summary: summary([]),
        }),
      ],
      NOW,
    );

    expect(view.rows).toEqual([]);
  });
  it("titles a vendor's subscription by the vendor, not by the address", () => {
    // "Claude" is what a person recognises at a glance; the address is a
    // disambiguator, and only earns space when something needs disambiguating.
    const view = projectAccountLimits(
      [
        environment({
          id: "local",
          label: "Local",
          providers: [provider({ instanceId: "claude", driver: "claudeAgent" })],
          summary: summary([
            subscriptionSnapshot({
              key: "anthropic:dev@example.com",
              label: "dev@example.com",
              reader: { instanceId: "claude", driver: "claudeAgent" },
            }),
          ]),
        }),
      ],
      NOW,
    );

    expect(view.rows[0]?.providerLabel).toBe("Claude");
    expect(view.rows[0]?.subtitle).toBeNull();
  });

  it("names ChatGPT and the two plans by their vendor too", () => {
    const view = projectAccountLimits(
      [
        environment({
          id: "local",
          label: "Local",
          providers: [],
          summary: summary([
            subscriptionSnapshot({ key: "openai:dev@example.com", label: "dev@example.com" }),
            subscriptionSnapshot({ key: "opencode-go:a", label: "OpenCode Go" }),
            subscriptionSnapshot({ key: "zai:b", label: "GLM Coding Plan" }),
          ]),
        }),
      ],
      NOW,
      NOTHING_PAUSED,
    );

    expect(view.rows.map((row) => row.providerLabel).sort()).toEqual([
      "ChatGPT",
      "GLM Coding Plan",
      "OpenCode Go",
    ]);
  });

  it("hides a paused vendor's subscription, from any environment, and keeps the rest", () => {
    // An environment on an older build keeps polling a paused vendor, so the
    // client hides it too rather than trusting every server to stop.
    const view = projectAccountLimits(
      [
        environment({
          id: "laptop",
          label: "Laptop",
          providers: [],
          summary: summary([
            subscriptionSnapshot({ key: "opencode-go:a", label: "OpenCode Go" }),
            subscriptionSnapshot({ key: "zai:b", label: "GLM Coding Plan" }),
            subscriptionSnapshot({ key: "openai:dev@example.com", label: "dev@example.com" }),
          ]),
        }),
      ],
      NOW,
    );

    // The shipped pause covers GLM only; OpenCode Go stays.
    expect(view.rows.map((row) => row.providerLabel)).toEqual(["ChatGPT", "OpenCode Go"]);
  });

  it("orders visible vendors, Antigravity after ChatGPT, before unnamed rows", () => {
    const view = projectAccountLimits(
      [
        environment({
          id: "local",
          label: "Local",
          // A Claude agent with no reading yet still ranks as Claude, by its driver.
          providers: [provider({ instanceId: "claude", driver: "claudeAgent" })],
          summary: summary([
            subscriptionSnapshot({ key: "#instance:mystery", label: "Mystery" }),
            subscriptionSnapshot({ key: "zai:b", label: "GLM Coding Plan" }),
            subscriptionSnapshot({ key: "antigravity:dev@example.com", label: "dev@example.com" }),
            subscriptionSnapshot({ key: "openai:dev@example.com", label: "dev@example.com" }),
          ]),
        }),
      ],
      NOW,
      NOTHING_PAUSED,
    );

    expect(view.rows.map((row) => row.providerLabel)).toEqual([
      "Claude",
      "ChatGPT",
      "Antigravity",
      "GLM Coding Plan",
      "Mystery",
    ]);
  });

  it("shows the address only when two of one vendor would read alike", () => {
    const view = projectAccountLimits(
      [
        environment({
          id: "local",
          label: "Local",
          providers: [provider({ instanceId: "claude", driver: "claudeAgent" })],
          summary: summary([
            subscriptionSnapshot({
              key: "anthropic:home@example.com",
              label: "home@example.com",
              reader: { instanceId: "claude", driver: "claudeAgent" },
            }),
            subscriptionSnapshot({
              key: "anthropic:work@example.com",
              label: "work@example.com",
              reader: { instanceId: "claude", driver: "claudeAgent" },
            }),
          ]),
        }),
      ],
      NOW,
    );

    expect(view.rows.map((row) => row.providerLabel)).toEqual(["Claude", "Claude"]);
    expect(view.rows.map((row) => row.subtitle).sort()).toEqual([
      "home@example.com",
      "work@example.com",
    ]);
  });

  it("takes banked resets from the agent that read the subscription, on any environment", () => {
    const credits: ServerProviderResetCredits = {
      availableCount: 2,
      nextExpiresAt: "2026-08-25T00:00:00.000Z",
      expiries: ["2026-08-25T00:00:00.000Z", "2026-09-20T00:00:00.000Z"],
    };
    const view = projectAccountLimits(
      [
        environment({
          id: "laptop",
          label: "Laptop",
          providers: [provider({ instanceId: "codex", driver: "codex", resetCredits: credits })],
          summary: summary([
            snapshot({
              instanceId: "codex",
              driver: "codex",
              usedPercent: 40,
              observedAt: "2026-08-22T12:00:00.000Z",
              accountKey: "openai:me@example.com",
            }),
          ]),
        }),
        // Fresher, so it leads the row, but its agent reports no banked resets.
        environment({
          id: "server",
          label: "Server",
          providers: [provider({ instanceId: "codex", driver: "codex" })],
          summary: summary([
            snapshot({
              instanceId: "codex",
              driver: "codex",
              usedPercent: 41,
              observedAt: "2026-08-22T12:09:30.000Z",
              accountKey: "openai:me@example.com",
            }),
          ]),
        }),
        environment({
          id: "other",
          label: "Other",
          providers: [provider({ instanceId: "claude", driver: "claudeAgent" })],
          summary: summary([
            snapshot({
              instanceId: "claude",
              driver: "claudeAgent",
              usedPercent: 10,
              accountKey: "anthropic:me@example.com",
            }),
          ]),
        }),
      ],
      NOW,
    );

    const chatGpt = view.rows.find((row) => row.key === "openai:me@example.com");
    expect(percentOf(chatGpt)).toBe(41);
    expect(chatGpt?.resetCredits).toEqual({ credits, environmentNowMs: NOW });
    expect(
      view.rows.find((row) => row.key === "anthropic:me@example.com")?.resetCredits,
    ).toBeNull();
  });

  it("dates banked resets by the probe that read them, not by the freshest window", () => {
    const reading = (input: {
      readonly id: string;
      readonly observedAt: string;
      readonly credits: ServerProviderResetCredits;
      readonly checkedAt: string;
    }) =>
      environment({
        id: input.id,
        label: input.id,
        providers: [
          provider({
            instanceId: "codex",
            driver: "codex",
            resetCredits: input.credits,
            resetCreditsCheckedAt: input.checkedAt,
          }),
        ],
        summary: summary([
          snapshot({
            instanceId: "codex",
            driver: "codex",
            usedPercent: 40,
            observedAt: input.observedAt,
            accountKey: "openai:me@example.com",
          }),
        ]),
      });
    const view = projectAccountLimits(
      [
        // The freshest window, beside a count read an hour ago.
        reading({
          id: "laptop",
          observedAt: "2026-08-22T12:09:59.000Z",
          credits: { availableCount: 1 },
          checkedAt: "2026-08-22T11:10:00.000Z",
        }),
        // An older window, beside a count read just now: the reset was spent.
        reading({
          id: "server",
          observedAt: "2026-08-22T12:09:00.000Z",
          credits: { availableCount: 0 },
          checkedAt: "2026-08-22T12:09:50.000Z",
        }),
      ],
      NOW,
    );

    expect(view.rows[0]?.resetCredits?.credits).toEqual({ availableCount: 0 });
  });

  it("dates banked resets by their own read time when a window event advanced the probe", () => {
    const reading = (input: {
      readonly id: string;
      readonly credits: ServerProviderResetCredits;
      readonly checkedAt: string;
    }) =>
      environment({
        id: input.id,
        label: input.id,
        providers: [
          provider({
            instanceId: "codex",
            driver: "codex",
            resetCredits: input.credits,
            resetCreditsCheckedAt: input.checkedAt,
          }),
        ],
        summary: summary([
          snapshot({
            instanceId: "codex",
            driver: "codex",
            usedPercent: 40,
            accountKey: "openai:me@example.com",
          }),
        ]),
      });
    const view = projectAccountLimits(
      [
        // A window event just advanced this probe, carrying an hour-old count forward.
        reading({
          id: "laptop",
          credits: { availableCount: 1, readAt: "2026-08-22T11:10:00.000Z" },
          checkedAt: "2026-08-22T12:09:59.000Z",
        }),
        reading({
          id: "server",
          credits: { availableCount: 0, readAt: "2026-08-22T12:09:50.000Z" },
          checkedAt: "2026-08-22T12:09:50.000Z",
        }),
      ],
      NOW,
    );

    expect(view.rows[0]?.resetCredits?.credits.availableCount).toBe(0);
  });
});

describe("accountLimitsWindowPacePercent", () => {
  const paceWindow = (
    resetsAt: string | null,
    windowMinutes: number | null,
  ): AccountLimitsWindow => ({
    id: "five-hour",
    label: "5h",
    usedPercent: 72,
    resetsAt,
    windowMinutes,
  });

  it("places even pace at the share of the window already elapsed", () => {
    // Two of five hours left: three have elapsed, so 60% would be used at an even pace.
    const resetsAt = new Date(NOW + 2 * 60 * 60 * 1000).toISOString();
    expect(accountLimitsWindowPacePercent(paceWindow(resetsAt, 300), NOW)).toBeCloseTo(60);
  });

  it("stays within the bar when the reading's reset is due or not yet started", () => {
    const due = new Date(NOW - 60_000).toISOString();
    const beyondLength = new Date(NOW + 6 * 60 * 60 * 1000).toISOString();
    expect(accountLimitsWindowPacePercent(paceWindow(due, 300), NOW)).toBe(100);
    expect(accountLimitsWindowPacePercent(paceWindow(beyondLength, 300), NOW)).toBe(0);
  });

  it("draws no pace without a reset time, a window length or the environment's clock", () => {
    const resetsAt = new Date(NOW + 60_000).toISOString();
    expect(accountLimitsWindowPacePercent(paceWindow(null, 300), NOW)).toBeNull();
    expect(accountLimitsWindowPacePercent(paceWindow(resetsAt, null), NOW)).toBeNull();
    expect(accountLimitsWindowPacePercent(paceWindow(resetsAt, 0), NOW)).toBeNull();
    expect(accountLimitsWindowPacePercent(paceWindow(resetsAt, 300), null)).toBeNull();
  });
});
