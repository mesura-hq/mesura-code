import { assert, describe, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { AccountLimitsSnapshot } from "@t3tools/contracts/accountLimits";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { type UsageBucket, UsageDay, type UsageSummary } from "@t3tools/contracts/usage";
import type { UsageAllocationRecord } from "@t3tools/contracts/usageAllocation";
import type { UsageRecord } from "@t3tools/provider-core/server/usage";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as ClientTimeZone from "../orchestration-v2/ClientTimeZone.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as UsageService from "../usage/UsageService.ts";
import { makeRecordLimitReadings } from "./limitReadings.ts";
import * as UsageAllocationService from "./UsageAllocationService.ts";

const HOME = "/home/dev/.codex/sessions";
const totals = {
  uncachedInputTokens: 10,
  cachedInputTokens: 0,
  cacheCreationTokens: 0,
  outputTokens: 5,
  reasoningTokens: 0,
};

/** Answers one 1-dollar bucket per session, grouped as the service asks. */
const makeUsage = (sessions: { ids: readonly string[]; scans: number }) =>
  Layer.succeed(UsageService.UsageService, {
    readSummary: () => Effect.die("unused"),
    refreshRates: Effect.die("unused"),
    priceRecords: () => Effect.die("unused"),
    readGrouped: (input, groupOf) =>
      Effect.sync(() => {
        sessions.scans += 1;
        const buckets = sessions.ids.map((sessionId): UsageBucket => {
          const record: UsageRecord = {
            provider: "codex",
            timestampMs: Date.parse(`${input.sinceDay}T12:00:00Z`),
            model: "gpt",
            sessionId,
            totals,
            reportedCostUsd: null,
            speed: "standard",
            dedupeKey: null,
          };
          return {
            day: UsageDay.make(input.sinceDay),
            provider: "codex",
            model: "gpt",
            sourcePath: groupOf(record, `${HOME}/${sessionId}.jsonl`, HOME),
            totals,
            costUsd: 1,
            cacheSavingsUsd: 0,
            costSource: "modelPriced",
            records: 1,
            unpricedRecords: 0,
            unpricedTokens: 0,
            sessions: 1,
          };
        });
        return {
          contractVersion: 1,
          readAt: "2026-12-10T00:00:00.000Z",
          timeZone: input.timeZone,
          sinceDay: input.sinceDay,
          untilDay: input.untilDay,
          buckets,
          sources: [
            {
              fingerprint: {
                hostId: "host",
                provider: "codex",
                resolvedHomePath: HOME,
                volumeId: "1:1",
              },
              status: "ok",
              scannedFiles: 1,
              skippedFiles: 0,
              malformedRecords: 0,
              distinctSessions: 1,
              message: null,
            },
          ],
          pricing: { status: "fresh", source: "test", fetchedAt: null, knownModels: 1 },
          scanDurationMs: 0,
        } as unknown as UsageSummary;
      }),
  });

const layerTest = (sessions: { ids: readonly string[]; scans: number }) =>
  Layer.effect(UsageAllocationService.UsageAllocationService, UsageAllocationService.make).pipe(
    Layer.provide(
      Layer.succeed(ClientTimeZone.ClientTimeZone, {
        get: Effect.succeed("UTC"),
        report: () => Effect.void,
      }),
    ),
    Layer.provide(makeUsage(sessions)),
    Layer.provide(ServerSettings.layerTest({})),
    Layer.provideMerge(Sqlite.layerMemory),
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "usage-allocation" })),
    Layer.provideMerge(NodeServices.layer),
  );

const seedThread = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO orchestration_v2_projection_threads
      (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
       created_at, updated_at, payload_json)
    VALUES ('t', 'p', 'Thread', 'codex', 'full-access', 'default', '', '', '{}')
  `;
  yield* sql`
    INSERT INTO orchestration_v2_projection_provider_threads
      (provider_thread_id, thread_id, provider, status, updated_at, provider_instance_id, payload_json)
    VALUES ('pt', 't', 'codex', 'idle', '', 'codex', '{"nativeThreadRef":{"nativeId":"s1"}}')
  `;
});

const snapshot = (
  usedPercent: number,
  observedAt: string,
  account = "me@example.com",
): AccountLimitsSnapshot => ({
  subscription: { key: `openai:${account}`, label: account },
  reader: {
    providerInstanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
  },
  observation: {
    plan: "pro",
    windows: [
      {
        id: "seven_day",
        label: "7d",
        usedPercent,
        resetsAt: "2026-11-08T00:00:00.000Z",
        windowMinutes: 10_080,
        meter: { id: "codex", label: "Codex" },
      },
    ],
    observedAt,
    source: "poll",
  },
  lastAttempt: { attemptedAt: observedAt, status: "succeeded", error: null },
});

describe("UsageAllocationService", () => {
  it.effect("keeps a finished month after its history is gone", () => {
    const sessions = { ids: ["s1", "s2"] as readonly string[], scans: 0 };
    return Effect.gen(function* () {
      yield* seedThread;
      yield* TestClock.setTime(Date.parse("2026-12-10T00:00:00Z"));
      const service = yield* UsageAllocationService.UsageAllocationService;

      const running = yield* service.read({ timeZone: "UTC", month: "2026-12" });
      assert.isNull(running.storedAt);

      yield* service.storeFinishedMonths;
      const scans = sessions.scans;
      sessions.ids = [];
      const november = yield* service.read({ timeZone: "UTC", month: "2026-11" });
      assert.isNotNull(november.storedAt);
      assert.strictEqual(sessions.scans, scans);
      assert.deepStrictEqual(
        november.ledger.owners.map((owner) => [owner.kind, owner.id]),
        [
          ["thread", "t"],
          ["folder", "unknown"],
        ],
      );
      assert.strictEqual(
        november.ledger.rows.reduce((total, row) => total + row.costUsd, 0),
        2,
      );

      // The providers delete transcripts of their own accord, so a smaller scan has lost history.
      sessions.ids = ["s1"];
      const smaller = yield* service.read({ timeZone: "UTC", month: "2026-11", rescan: true });
      assert.lengthOf(smaller.ledger.rows, 2);
      sessions.ids = ["s1", "s2", "s3"];
      const larger = yield* service.read({ timeZone: "UTC", month: "2026-11", rescan: true });
      assert.lengthOf(larger.ledger.rows, 3);

      // September began before the 92 days that are kept, so a total of it would be partial.
      assert.isNull((yield* service.read({ timeZone: "UTC", month: "2026-08" })).storedAt);

      // Once November's own history starts being pruned, a new scan may not replace it.
      sessions.ids = ["s1", "s2", "s3", "s4"];
      yield* TestClock.setTime(Date.parse("2027-03-01T00:00:00Z"));
      const later = yield* service.read({ timeZone: "UTC", month: "2026-11", rescan: true });
      assert.strictEqual(later.ledger.rows.length, 3);
    }).pipe(Effect.provide(layerTest(sessions)));
  });

  it.effect("keeps the newest record of a key whatever order they arrive in", () =>
    Effect.gen(function* () {
      const service = yield* UsageAllocationService.UsageAllocationService;
      const client = (name: string | null, updatedAt: string): UsageAllocationRecord => ({
        kind: "client",
        id: "acme",
        name,
        updatedAt,
      });
      yield* service.save({ records: [client("New", "2026-12-02T00:00:00.000Z")] });
      yield* service.save({ records: [client("Old", "2026-12-01T00:00:00.000Z")] });
      const { records } = yield* service.read({ timeZone: "UTC", month: "2026-12" });
      assert.deepStrictEqual(records, [client("New", "2026-12-02T00:00:00.000Z")]);
    }).pipe(Effect.provide(layerTest({ ids: [], scans: 0 }))),
  );

  it.effect("stores a limit reading when it changes, and names the sign-in with it", () =>
    Effect.gen(function* () {
      yield* seedThread;
      yield* TestClock.setTime(Date.parse("2026-11-10T00:00:00Z"));
      const record = yield* makeRecordLimitReadings;
      yield* record([snapshot(10, "2026-11-02T00:00:00.000Z")]);
      yield* record([snapshot(10, "2026-11-02T00:05:00.000Z")]);
      yield* record([snapshot(12, "2026-11-02T00:10:00.000Z")]);
      const service = yield* UsageAllocationService.UsageAllocationService;
      const { readings, ledger } = yield* service.read({ timeZone: "UTC", month: "2026-11" });
      assert.deepStrictEqual(
        readings.map((reading) => [reading.window, reading.usedPercent, reading.observedAt]),
        [
          ["codex:seven_day", 10, "2026-11-02T00:00:00.000Z"],
          ["codex:seven_day", 12, "2026-11-02T00:10:00.000Z"],
        ],
      );
      assert.strictEqual(ledger.accounts[0]?.subscription, "openai:me@example.com");

      // The instance signs in as someone else in December, which leaves November's use alone.
      yield* record([snapshot(1, "2026-12-01T09:00:00.000Z", "other@example.com")]);
      const signIn = (month: string) =>
        service
          .read({ timeZone: "UTC", month, rescan: true })
          .pipe(Effect.map((answer) => answer.ledger.accounts[0]?.subscription));
      assert.strictEqual(yield* signIn("2026-11"), "openai:me@example.com");
      assert.strictEqual(yield* signIn("2026-12"), "openai:other@example.com");
      assert.lengthOf((yield* service.read({ timeZone: "UTC", month: "2026-12" })).readings, 0);
    }).pipe(Effect.provide(layerTest({ ids: ["s1"], scans: 0 }))),
  );
});
