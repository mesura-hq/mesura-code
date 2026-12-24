import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  isFoldableSubscriptionKey,
  type AccountLimitsAccount,
  type AccountLimitsNamespace,
} from "@t3tools/contracts/accountLimits";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import { ProviderDriverError } from "../provider/Errors.ts";
import { makeSubscriptionRegistry } from "./SubscriptionRegistry.ts";
import {
  listSubscriptionsFrom,
  makeAccountLimitsService,
  type PolledSubscription,
} from "./AccountLimitsService.ts";
import { SubscriptionReadError } from "./subscriptionReaders.ts";

function providerInstance(input: {
  readonly id: string;
  readonly driver: "claudeAgent" | "codex";
  readonly enabled?: boolean;
  readonly account?: AccountLimitsAccount;
  readonly read: () => Effect.Effect<unknown, ProviderDriverError>;
}): ProviderInstance {
  return {
    instanceId: ProviderInstanceId.make(input.id),
    driverKind: ProviderDriverKind.make(input.driver),
    enabled: input.enabled ?? true,
    readAccountLimits: () =>
      input.read().pipe(
        Effect.map((payload) => [
          {
            payload,
            ...(input.account ? { account: input.account } : {}),
          },
        ]),
      ),
    // Through `unknown` because a list-shaped `readAccountLimits` no longer
    // structurally overlaps `ProviderInstance` closely enough for one cast.
  } as unknown as ProviderInstance;
}

function claudePayload(usedPercent: number) {
  return {
    subscription_type: "max",
    rate_limits: {
      five_hour: { utilization: usedPercent, resets_at: "2026-08-22T18:00:00.000Z" },
    },
  };
}

function makeTestService(instances: Ref.Ref<ReadonlyArray<ProviderInstance>>, cachePath: string) {
  return makeAccountLimitsService({
    cachePath,
    listInstances: Ref.get(instances),
    refreshInterval: "1 minute",
    freshnessTtl: "5 minutes",
  });
}

it.layer(NodeServices.layer)("AccountLimitsService", (it) => {
  it.effect("refreshes immediately, respects TTL, and persists per-instance snapshots", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "account-limits-service-" });
      const cachePath = path.join(tempDir, "account-limits.json");
      const reads = yield* Ref.make(0);
      const firstRead = yield* Deferred.make<void>();
      const instances = yield* Ref.make<ReadonlyArray<ProviderInstance>>([
        providerInstance({
          id: "claude_work",
          driver: "claudeAgent",
          read: () =>
            Ref.updateAndGet(reads, (count) => count + 1).pipe(
              Effect.tap(() => Deferred.succeed(firstRead, undefined)),
              Effect.as(claudePayload(20)),
            ),
        }),
      ]);
      const service = yield* makeTestService(instances, cachePath);
      const runFiber = yield* service.run.pipe(Effect.forkScoped);

      yield* Deferred.await(firstRead);
      assert.equal(yield* Ref.get(reads), 1);
      yield* Fiber.interrupt(runFiber);
      yield* service.refreshStale;
      assert.equal(yield* Ref.get(reads), 1);
      yield* TestClock.adjust("5 minutes");
      yield* service.refreshStale;
      assert.equal(yield* Ref.get(reads), 2);

      const summary = yield* service.readSummary();
      assert.equal(summary.snapshots[0]?.reader?.providerInstanceId, "claude_work");
      // A provider that named no account yields an unfoldable subscription, so
      // two machines running this same instance id stay two rows.
      assert.equal(summary.snapshots[0]?.subscription.key, "#instance:claude_work");
      assert.equal(isFoldableSubscriptionKey(summary.snapshots[0]!.subscription.key), false);
      assert.equal(summary.snapshots[0]?.observation?.windows[0]?.usedPercent, 20);
      assert.equal(yield* fs.exists(cachePath), true);
      assert.match(yield* fs.readFileString(cachePath), /"version":2/);
    }).pipe(Effect.scoped),
  );

  it.effect("polls immediately when an instance replaces another driver's cached reading", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "limits-replaced-reader-" });
      const cachePath = path.join(dir, "cache.json");
      yield* fs.writeFileString(
        cachePath,
        JSON.stringify({
          version: 2,
          snapshots: [
            {
              reader: { providerInstanceId: "work", driver: "antigravity" },
              subscription: { key: "antigravity:old", label: "Old profile" },
              observation: null,
              lastAttempt: {
                attemptedAt: "1970-01-01T00:00:00.000Z",
                status: "succeeded",
                error: null,
              },
            },
          ],
        }),
      );
      const instances = yield* Ref.make<ReadonlyArray<ProviderInstance>>([
        providerInstance({
          id: "work",
          driver: "claudeAgent",
          read: () => Effect.succeed(claudePayload(37)),
        }),
      ]);
      const service = yield* makeTestService(instances, cachePath);
      yield* service.refreshStale;
      const summary = yield* service.readSummary();
      assert.deepEqual(
        summary.snapshots.map((snapshot) => snapshot.subscription.key),
        ["#instance:work"],
      );
      assert.equal(summary.snapshots[0]?.observation?.windows[0]?.usedPercent, 37);
    }).pipe(Effect.scoped),
  );

  it.effect("restores persisted readings after restart", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "account-limits-restart-" });
      const cachePath = path.join(tempDir, "account-limits.json");
      const instances = yield* Ref.make<ReadonlyArray<ProviderInstance>>([
        providerInstance({
          id: "claude",
          driver: "claudeAgent",
          read: () => Effect.succeed(claudePayload(37)),
        }),
      ]);
      const first = yield* makeTestService(instances, cachePath);
      yield* first.refreshStale;

      const restarted = yield* makeTestService(instances, cachePath);
      const summary = yield* restarted.readSummary();
      assert.equal(summary.snapshots[0]?.observation?.windows[0]?.usedPercent, 37);
      assert.match(yield* fs.readFileString(cachePath), /"version":2/);
    }).pipe(Effect.scoped),
  );

  it.effect("refreshes a rebuilt instance with the same id without reusing its snapshot", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "account-limits-rebuild-" });
      const first = providerInstance({
        id: "claude",
        driver: "claudeAgent",
        read: () => Effect.succeed(claudePayload(22)),
      });
      const replacementReads = yield* Ref.make(0);
      const replacement = providerInstance({
        id: "claude",
        driver: "claudeAgent",
        read: () =>
          Ref.update(replacementReads, (count) => count + 1).pipe(Effect.as(claudePayload(73))),
      });
      const instances = yield* Ref.make<ReadonlyArray<ProviderInstance>>([first]);
      const service = yield* makeTestService(instances, path.join(tempDir, "cache.json"));
      yield* service.refreshStale;
      assert.equal(
        (yield* service.readSummary()).snapshots[0]?.observation?.windows[0]?.usedPercent,
        22,
      );

      yield* Ref.set(instances, [replacement]);
      assert.equal((yield* service.readSummary()).snapshots.length, 0);
      yield* service.refreshStale;

      assert.equal(yield* Ref.get(replacementReads), 1);
      assert.equal(
        (yield* service.readSummary()).snapshots[0]?.observation?.windows[0]?.usedPercent,
        73,
      );
    }).pipe(Effect.scoped),
  );

  it.effect("refreshes a rebuilt instance when the registry publishes a change", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "account-limits-change-" });
      const replacementRead = yield* Deferred.make<void>();
      const first = providerInstance({
        id: "claude",
        driver: "claudeAgent",
        read: () => Effect.succeed(claudePayload(22)),
      });
      const replacement = providerInstance({
        id: "claude",
        driver: "claudeAgent",
        read: () => Deferred.succeed(replacementRead, undefined).pipe(Effect.as(claudePayload(73))),
      });
      const instances = yield* Ref.make<ReadonlyArray<ProviderInstance>>([first]);
      const changes = yield* PubSub.unbounded<void>();
      const subscription = yield* PubSub.subscribe(changes);
      const service = yield* makeAccountLimitsService({
        cachePath: path.join(tempDir, "cache.json"),
        listInstances: Ref.get(instances),
        registryChanges: subscription,
      });
      yield* service.refreshStale;
      const scheduler = yield* service.run.pipe(Effect.forkScoped);

      yield* Ref.set(instances, [replacement]);
      yield* PubSub.publish(changes, undefined);
      yield* Deferred.await(replacementRead);

      yield* Fiber.interrupt(scheduler);
    }).pipe(Effect.scoped),
  );

  it.effect("rejects an old in-flight result after the same id is rebuilt", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "account-limits-race-" });
      const oldReadStarted = yield* Deferred.make<void>();
      const releaseOldRead = yield* Deferred.make<void>();
      const oldInstance = providerInstance({
        id: "claude",
        driver: "claudeAgent",
        read: () =>
          Deferred.succeed(oldReadStarted, undefined).pipe(
            Effect.andThen(Deferred.await(releaseOldRead)),
            Effect.as(claudePayload(11)),
          ),
      });
      const replacement = providerInstance({
        id: "claude",
        driver: "claudeAgent",
        read: () => Effect.succeed(claudePayload(79)),
      });
      const instances = yield* Ref.make<ReadonlyArray<ProviderInstance>>([oldInstance]);
      const service = yield* makeTestService(instances, path.join(tempDir, "cache.json"));
      const oldRefresh = yield* service.refreshStale.pipe(Effect.forkChild);
      yield* Deferred.await(oldReadStarted);

      yield* Ref.set(instances, [replacement]);
      const replacementRefresh = yield* service.refreshStale.pipe(Effect.forkChild);
      yield* Deferred.succeed(releaseOldRead, undefined);
      yield* Fiber.join(oldRefresh);
      yield* Fiber.join(replacementRefresh);

      const snapshot = (yield* service.readSummary()).snapshots[0];
      assert.equal(snapshot?.observation?.windows[0]?.usedPercent, 79);
    }).pipe(Effect.scoped),
  );

  it.effect("carries the account a reading came from, and keeps it across a failure", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "account-limits-account-" });
      const shouldFail = yield* Ref.make(false);
      const instances = yield* Ref.make<ReadonlyArray<ProviderInstance>>([
        providerInstance({
          id: "claude",
          driver: "claudeAgent",
          account: { key: "claudeAgent:dev@example.com", label: "dev@example.com" },
          read: () =>
            Ref.get(shouldFail).pipe(
              Effect.flatMap((fail) =>
                fail
                  ? Effect.fail(
                      new ProviderDriverError({
                        driver: ProviderDriverKind.make("claudeAgent"),
                        instanceId: ProviderInstanceId.make("claude"),
                        detail: "unreachable",
                      }),
                    )
                  : Effect.succeed(claudePayload(31)),
              ),
            ),
        }),
      ]);
      const service = yield* makeTestService(instances, path.join(tempDir, "cache.json"));
      yield* service.refreshStale;

      assert.deepEqual((yield* service.readSummary()).snapshots[0]?.subscription, {
        key: "claudeAgent:dev@example.com",
        label: "dev@example.com",
      });

      // The subscription a cached reading belongs to does not change because a
      // poll failed, and the client needs it to keep folding environments.
      yield* Ref.set(shouldFail, true);
      yield* TestClock.adjust("5 minutes");
      yield* service.refreshStale;

      const failed = (yield* service.readSummary()).snapshots[0];
      assert.equal(failed?.lastAttempt.status, "failed");
      assert.equal(failed?.subscription.key, "claudeAgent:dev@example.com");
    }).pipe(Effect.scoped),
  );

  it.effect("dates each window with the reading that produced it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "account-limits-window-age-" });
      const instances = yield* Ref.make<ReadonlyArray<ProviderInstance>>([
        providerInstance({
          id: "claude",
          driver: "claudeAgent",
          read: () =>
            Effect.succeed({
              subscription_type: "max",
              rate_limits: {
                five_hour: { utilization: 20, resets_at: "2026-08-22T18:00:00.000Z" },
                seven_day: { utilization: 40, resets_at: "2026-08-29T12:00:00.000Z" },
              },
            }),
        }),
      ]);
      const service = yield* makeTestService(instances, path.join(tempDir, "cache.json"));
      yield* service.refreshStale;

      const polled = (yield* service.readSummary()).snapshots[0]?.observation;
      const polledAt = polled?.observedAt;
      assert.equal(
        polled?.windows.every((window) => window.observedAt === polledAt),
        true,
      );

      // An event names one window. The windows it carries over keep their own
      // dates, so a stale number never claims the event's freshness.
      yield* service.ingest({
        providerInstanceId: ProviderInstanceId.make("claude"),
        driver: ProviderDriverKind.make("claudeAgent"),
        payload: {
          rate_limit_info: {
            rateLimitType: "five_hour",
            utilization: 0.55,
            resetsAt: 1_787_000_000,
          },
        },
        createdAt: "2026-09-01T10:00:00.000Z",
      });

      const merged = (yield* service.readSummary()).snapshots[0]?.observation;
      const fiveHour = merged?.windows.find((window) => window.id === "five_hour");
      const sevenDay = merged?.windows.find((window) => window.id === "seven_day");
      assert.equal(fiveHour?.usedPercent, 55);
      assert.equal(fiveHour?.observedAt, "2026-09-01T10:00:00.000Z");
      assert.equal(sevenDay?.usedPercent, 40);
      assert.equal(sevenDay?.observedAt, polledAt);
    }).pipe(Effect.scoped),
  );

  it.effect("keeps a newer passive event and rejects an older event", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "account-limits-ingest-" });
      const instances = yield* Ref.make<ReadonlyArray<ProviderInstance>>([
        providerInstance({
          id: "claude",
          driver: "claudeAgent",
          read: () => Effect.succeed(claudePayload(0)),
        }),
      ]);
      const service = yield* makeTestService(instances, path.join(tempDir, "cache.json"));

      yield* service.ingest({
        providerInstanceId: ProviderInstanceId.make("claude"),
        driver: ProviderDriverKind.make("claudeAgent"),
        payload: claudePayload(44),
        createdAt: "2026-08-22T12:00:00.000Z",
      });
      yield* service.ingest({
        providerInstanceId: ProviderInstanceId.make("claude"),
        driver: ProviderDriverKind.make("claudeAgent"),
        payload: claudePayload(10),
        createdAt: "2026-08-22T11:00:00.000Z",
      });

      const summary = yield* service.readSummary();
      assert.equal(summary.snapshots[0]?.observation?.windows[0]?.usedPercent, 44);
      assert.equal(summary.snapshots[0]?.observation?.source, "event");
    }).pipe(Effect.scoped),
  );

  it.effect("attributes a passive event to one instance and suppresses only its poll", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "account-limits-instance-" });
      const workReads = yield* Ref.make(0);
      const personalReads = yield* Ref.make(0);
      const instances = yield* Ref.make<ReadonlyArray<ProviderInstance>>([
        providerInstance({
          id: "codex_work",
          driver: "codex",
          read: () => Ref.update(workReads, (count) => count + 1).pipe(Effect.as({})),
        }),
        providerInstance({
          id: "codex_personal",
          driver: "codex",
          read: () =>
            Ref.update(personalReads, (count) => count + 1).pipe(
              Effect.as({
                rateLimits: {
                  limitId: "codex",
                  primary: { usedPercent: 12, windowDurationMins: 10_080 },
                },
              }),
            ),
        }),
      ]);
      const service = yield* makeTestService(instances, path.join(tempDir, "cache.json"));

      yield* service.ingest({
        providerInstanceId: ProviderInstanceId.make("codex_work"),
        driver: ProviderDriverKind.make("codex"),
        payload: {
          rateLimits: {
            limitId: "codex",
            primary: { usedPercent: 48, windowDurationMins: 10_080 },
          },
        },
        createdAt: "2026-08-22T12:00:00.000Z",
      });
      yield* TestClock.setTime(Date.parse("2026-08-22T12:01:00.000Z"));
      yield* service.refreshStale;

      assert.equal(yield* Ref.get(workReads), 0);
      assert.equal(yield* Ref.get(personalReads), 1);
      const summary = yield* service.readSummary();
      assert.equal(summary.snapshots.length, 2);
      assert.equal(summary.snapshots[0]?.reader?.providerInstanceId, "codex_personal");
      assert.equal(summary.snapshots[1]?.reader?.providerInstanceId, "codex_work");
      assert.equal(summary.snapshots[1]?.observation?.windows[0]?.usedPercent, 48);
    }).pipe(Effect.scoped),
  );

  it.effect("merges sparse Codex meter events without dropping prior windows", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "account-limits-meters-" });
      const instances = yield* Ref.make<ReadonlyArray<ProviderInstance>>([
        providerInstance({
          id: "codex",
          driver: "codex",
          read: () =>
            Effect.succeed({
              rateLimits: {
                limitId: "codex",
                primary: { usedPercent: 40, windowDurationMins: 10_080 },
              },
            }),
        }),
      ]);
      const service = yield* makeTestService(instances, path.join(tempDir, "cache.json"));

      yield* service.ingest({
        providerInstanceId: ProviderInstanceId.make("codex"),
        driver: ProviderDriverKind.make("codex"),
        payload: {
          limitId: "codex",
          primary: { usedPercent: 35, windowDurationMins: 10_080 },
        },
        createdAt: "2026-08-22T12:00:00.000Z",
      });
      yield* service.ingest({
        providerInstanceId: ProviderInstanceId.make("codex"),
        driver: ProviderDriverKind.make("codex"),
        payload: {
          limitId: "codex_spark",
          limitName: "GPT-5.3-Codex-Spark",
          primary: { usedPercent: 5, windowDurationMins: 300 },
        },
        createdAt: "2026-08-22T12:01:00.000Z",
      });

      yield* TestClock.setTime(Date.parse("2026-08-22T12:06:00.000Z"));
      yield* service.refreshStale;

      const windows = (yield* service.readSummary()).snapshots[0]?.observation?.windows ?? [];
      assert.equal(windows.find((window) => window.meter?.id === "codex")?.usedPercent, 40);
      assert.equal(windows.find((window) => window.meter?.id === "codex_spark")?.usedPercent, 5);
    }).pipe(Effect.scoped),
  );

  it.effect("preserves the last reading when refresh fails", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "account-limits-failure-" });
      const shouldFail = yield* Ref.make(false);
      const instances = yield* Ref.make<ReadonlyArray<ProviderInstance>>([
        providerInstance({
          id: "claude",
          driver: "claudeAgent",
          read: () =>
            Ref.get(shouldFail).pipe(
              Effect.flatMap((fail) =>
                fail
                  ? Effect.fail(
                      new ProviderDriverError({
                        driver: ProviderDriverKind.make("claudeAgent"),
                        instanceId: ProviderInstanceId.make("claude"),
                        detail: "secret-bearing provider error",
                      }),
                    )
                  : Effect.succeed(claudePayload(61)),
              ),
            ),
        }),
      ]);
      const service = yield* makeTestService(instances, path.join(tempDir, "cache.json"));
      yield* service.refreshStale;
      yield* Ref.set(shouldFail, true);
      yield* TestClock.adjust("5 minutes");
      yield* service.refreshStale;

      const snapshot = (yield* service.readSummary()).snapshots[0];
      assert.equal(snapshot?.observation?.windows[0]?.usedPercent, 61);
      assert.equal(snapshot?.lastAttempt.status, "failed");
      assert.equal(snapshot?.lastAttempt.error, "Account-limit refresh failed.");
    }).pipe(Effect.scoped),
  );

  it.effect("marks an unrecognized provider response as a bounded refresh failure", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "account-limits-malformed-" });
      const instances = yield* Ref.make<ReadonlyArray<ProviderInstance>>([
        providerInstance({
          id: "claude",
          driver: "claudeAgent",
          read: () => Effect.succeed({ unexpected: "provider schema" }),
        }),
      ]);
      const service = yield* makeTestService(instances, path.join(tempDir, "cache.json"));
      yield* service.refreshStale;

      const snapshot = (yield* service.readSummary()).snapshots[0];
      assert.equal(snapshot?.observation, null);
      assert.equal(snapshot?.lastAttempt.status, "failed");
      assert.equal(snapshot?.lastAttempt.error, "Account-limit refresh failed.");
    }).pipe(Effect.scoped),
  );

  it.effect("removes disabled or unsupported instances during reconciliation", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "account-limits-reconcile-" });
      const instance = providerInstance({
        id: "codex_work",
        driver: "codex",
        read: () =>
          Effect.succeed({
            rateLimits: {
              limitId: "codex",
              primary: { usedPercent: 18, windowDurationMins: 10_080, resetsAt: 1_786_677_720 },
            },
          }),
      });
      const instances = yield* Ref.make<ReadonlyArray<ProviderInstance>>([instance]);
      const service = yield* makeTestService(instances, path.join(tempDir, "cache.json"));
      yield* service.refreshStale;
      assert.equal((yield* service.readSummary()).snapshots.length, 1);

      yield* Ref.set(instances, [{ ...instance, enabled: false }]);
      assert.equal((yield* service.readSummary()).snapshots.length, 0);
      yield* service.refreshStale;
      assert.equal((yield* service.readSummary()).snapshots.length, 0);

      yield* Ref.set(instances, [instance]);
      yield* service.refreshStale;
      assert.equal((yield* service.readSummary()).snapshots.length, 1);
      const { readAccountLimits: _readAccountLimits, ...unsupportedInstance } = instance;
      yield* Ref.set(instances, [unsupportedInstance]);
      assert.equal((yield* service.readSummary()).snapshots.length, 0);
      yield* service.refreshStale;
      assert.equal((yield* service.readSummary()).snapshots.length, 0);
    }).pipe(Effect.scoped),
  );

  it.effect("hides a fresh reading while the user withholds usage access", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "account-limits-access-" });
      const allowed = yield* Ref.make(true);
      const reads = yield* Ref.make(0);
      const account = { key: "shared", label: "Shared" };
      const read = () =>
        Effect.as(
          Ref.update(reads, (count) => count + 1),
          claudePayload(12),
        );
      const withheld: ProviderInstance = {
        ...providerInstance({ id: "withheld", driver: "claudeAgent", account, read }),
        accountLimitsAllowed: Ref.get(allowed),
      };
      const instances = yield* Ref.make<ReadonlyArray<ProviderInstance>>([withheld]);
      const service = yield* makeTestService(instances, path.join(tempDir, "cache.json"));
      const shown = service
        .readSummary()
        .pipe(Effect.map((summary) => summary.snapshots.map((entry) => entry.subscription.key)));
      yield* service.refreshStale;
      assert.deepEqual(yield* shown, ["shared"]);

      yield* Ref.set(allowed, false);
      assert.deepEqual(yield* shown, []);
      yield* service.refreshStale;
      assert.equal(yield* Ref.get(reads), 1);

      // Another instance that may read the same subscription keeps showing it.
      yield* Ref.set(instances, [
        withheld,
        providerInstance({ id: "open", driver: "claudeAgent", account, read }),
      ]);
      yield* service.refreshStale;
      assert.deepEqual(yield* shown, ["shared"]);
    }).pipe(Effect.scoped),
  );

  it.effect("coalesces concurrent refreshes for one provider instance", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({
        prefix: "account-limits-single-flight-",
      });
      const reads = yield* Ref.make(0);
      const release = yield* Deferred.make<void>();
      const started = yield* Deferred.make<void>();
      const instances = yield* Ref.make<ReadonlyArray<ProviderInstance>>([
        providerInstance({
          id: "claude",
          driver: "claudeAgent",
          read: () =>
            Ref.update(reads, (count) => count + 1).pipe(
              Effect.tap(() => Deferred.succeed(started, undefined)),
              Effect.andThen(Deferred.await(release)),
              Effect.as(claudePayload(12)),
            ),
        }),
      ]);
      const service = yield* makeTestService(instances, path.join(tempDir, "cache.json"));
      const first = yield* service.refreshStale.pipe(Effect.forkChild);
      yield* Deferred.await(started);
      const second = yield* service.refreshStale.pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      assert.equal(yield* Ref.get(reads), 1);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(first);
      yield* Fiber.join(second);
    }).pipe(Effect.scoped),
  );

  it.effect("does not let an older in-flight poll overwrite a newer passive event", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "account-limits-ordering-" });
      const pollStarted = yield* Deferred.make<void>();
      const releasePoll = yield* Deferred.make<void>();
      const instances = yield* Ref.make<ReadonlyArray<ProviderInstance>>([
        providerInstance({
          id: "claude",
          driver: "claudeAgent",
          read: () =>
            Deferred.succeed(pollStarted, undefined).pipe(
              Effect.andThen(Deferred.await(releasePoll)),
              Effect.as(claudePayload(10)),
            ),
        }),
      ]);
      const service = yield* makeTestService(instances, path.join(tempDir, "cache.json"));
      yield* TestClock.setTime(Date.parse("2026-08-22T12:00:00.000Z"));
      const refresh = yield* service.refreshStale.pipe(Effect.forkChild);
      yield* Deferred.await(pollStarted);

      yield* service.ingest({
        providerInstanceId: ProviderInstanceId.make("claude"),
        driver: ProviderDriverKind.make("claudeAgent"),
        payload: claudePayload(55),
        createdAt: "2026-08-22T12:00:00.000Z",
      });
      yield* Deferred.succeed(releasePoll, undefined);
      yield* Fiber.join(refresh);

      const snapshot = (yield* service.readSummary()).snapshots[0];
      assert.equal(snapshot?.observation?.windows[0]?.usedPercent, 55);
      assert.equal(snapshot?.observation?.source, "event");
      assert.equal(snapshot?.lastAttempt.attemptedAt, "2026-08-22T12:00:00.000Z");
    }).pipe(Effect.scoped),
  );

  it.effect("does not resurrect an instance removed during an in-flight poll", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "account-limits-delete-" });
      const pollStarted = yield* Deferred.make<void>();
      const releasePoll = yield* Deferred.make<void>();
      const instance = providerInstance({
        id: "claude",
        driver: "claudeAgent",
        read: () =>
          Deferred.succeed(pollStarted, undefined).pipe(
            Effect.andThen(Deferred.await(releasePoll)),
            Effect.as(claudePayload(88)),
          ),
      });
      const instances = yield* Ref.make<ReadonlyArray<ProviderInstance>>([instance]);
      const service = yield* makeTestService(instances, path.join(tempDir, "cache.json"));
      const refresh = yield* service.refreshStale.pipe(Effect.forkChild);
      yield* Deferred.await(pollStarted);

      yield* Ref.set(instances, []);
      const removalRefresh = yield* service.refreshStale.pipe(Effect.forkChild);
      yield* Deferred.succeed(releasePoll, undefined);
      yield* Fiber.join(refresh);
      yield* Fiber.join(removalRefresh);

      assert.equal((yield* service.readSummary()).snapshots.length, 0);
    }).pipe(Effect.scoped),
  );

  it.effect("interrupts an active reader when the scheduler scope closes", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "account-limits-shutdown-" });
      const pollStarted = yield* Deferred.make<void>();
      const pollInterrupted = yield* Deferred.make<void>();
      const instances = yield* Ref.make<ReadonlyArray<ProviderInstance>>([
        providerInstance({
          id: "claude",
          driver: "claudeAgent",
          read: () =>
            Deferred.succeed(pollStarted, undefined).pipe(
              Effect.andThen(Effect.never),
              Effect.onInterrupt(() => Deferred.succeed(pollInterrupted, undefined)),
            ),
        }),
      ]);
      const cachePath = path.join(tempDir, "cache.json");
      const service = yield* makeTestService(instances, cachePath);
      const scheduler = yield* service.run.pipe(Effect.forkScoped);
      yield* Deferred.await(pollStarted);

      yield* Fiber.interrupt(scheduler);
      yield* Deferred.await(pollInterrupted);

      assert.equal(yield* fs.exists(cachePath), false);
    }).pipe(Effect.scoped),
  );
});

it.layer(NodeServices.layer)("AccountLimitsService keyed by subscription", (it) => {
  const account = (key: string, label?: string): AccountLimitsAccount => ({
    key,
    label: label ?? key,
  });

  it.effect("folds two readers of one subscription into a single entry", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "limits-fold-" });
      const cachePath = path.join(tempDir, "account-limits.json");
      const shared = account("openai:dev@example.com", "dev@example.com");
      const instances = yield* Ref.make<ReadonlyArray<ProviderInstance>>([
        providerInstance({
          id: "codex_a",
          driver: "claudeAgent",
          account: shared,
          read: () => Effect.succeed(claudePayload(10)),
        }),
        providerInstance({
          id: "codex_b",
          driver: "claudeAgent",
          account: shared,
          read: () => Effect.succeed(claudePayload(20)),
        }),
      ]);
      const service = yield* makeTestService(instances, cachePath);
      yield* service.refreshStale;

      const summary = yield* service.readSummary();
      assert.equal(summary.snapshots.length, 1);
      assert.equal(summary.snapshots[0]?.subscription.key, "openai:dev@example.com");
    }).pipe(Effect.scoped),
  );

  it.effect("marks only the subscription whose read failed", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "limits-partial-" });
      const cachePath = path.join(tempDir, "account-limits.json");
      const badReads = yield* Ref.make(0);
      const instances = yield* Ref.make<ReadonlyArray<ProviderInstance>>([
        providerInstance({
          id: "good",
          driver: "claudeAgent",
          account: account("openai:good@example.com"),
          read: () => Effect.succeed(claudePayload(30)),
        }),
        providerInstance({
          id: "bad",
          driver: "claudeAgent",
          account: account("anthropic:bad@example.com"),
          read: () =>
            Ref.updateAndGet(badReads, (count) => count + 1).pipe(
              Effect.flatMap((count) =>
                count === 1
                  ? Effect.succeed(claudePayload(60))
                  : Effect.fail(
                      new ProviderDriverError({
                        driver: ProviderDriverKind.make("claudeAgent"),
                        instanceId: ProviderInstanceId.make("bad"),
                        detail: "nope",
                      }),
                    ),
              ),
            ),
        }),
      ]);
      const service = yield* makeTestService(instances, cachePath);
      // The first pass establishes which subscription each instance reads, so
      // the second pass's failure has a subscription to be attributed to.
      yield* service.refreshStale;
      yield* TestClock.adjust("5 minutes");
      yield* service.refreshStale;

      const summary = yield* service.readSummary();
      const good = summary.snapshots.find((s) => s.subscription.key === "openai:good@example.com");
      const bad = summary.snapshots.find((s) => s.subscription.key === "anthropic:bad@example.com");
      assert.equal(good?.lastAttempt.status, "succeeded");
      assert.equal(bad?.lastAttempt.status, "failed");
    }).pipe(Effect.scoped),
  );

  it.effect("keeps a subscription whose read failed, and drops one a success omitted", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "limits-prune-" });
      const cachePath = path.join(tempDir, "account-limits.json");
      const failing = yield* Ref.make(false);
      const instances = yield* Ref.make<ReadonlyArray<ProviderInstance>>([
        providerInstance({
          id: "codex_a",
          driver: "claudeAgent",
          account: account("openai:dev@example.com"),
          read: () =>
            Ref.get(failing).pipe(
              Effect.flatMap((fails) =>
                fails
                  ? Effect.fail(
                      new ProviderDriverError({
                        driver: ProviderDriverKind.make("claudeAgent"),
                        instanceId: ProviderInstanceId.make("codex_a"),
                        detail: "nope",
                      }),
                    )
                  : Effect.succeed(claudePayload(40)),
              ),
            ),
        }),
      ]);
      const service = yield* makeTestService(instances, cachePath);
      yield* service.refreshStale;
      assert.equal((yield* service.readSummary()).snapshots.length, 1);

      // A failed read is not evidence that the subscription is gone.
      yield* Ref.set(failing, true);
      yield* TestClock.adjust("5 minutes");
      yield* service.refreshStale;
      const afterFailure = yield* service.readSummary();
      assert.equal(afterFailure.snapshots.length, 1);
      assert.equal(afterFailure.snapshots[0]?.lastAttempt.status, "failed");
      assert.equal(afterFailure.snapshots[0]?.observation !== null, true);
    }).pipe(Effect.scoped),
  );

  it.effect("persists a version 2 cache and reads a version 1 file as empty", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "limits-cache-" });
      const cachePath = path.join(tempDir, "account-limits.json");
      // A version 1 file keys its snapshots by provider instance, so every key
      // in it is wrong now. Reading it as empty is what stops those keys being
      // trusted; migrating them would invent subscriptions that were never read.
      yield* fs.writeFileString(
        cachePath,
        '{"version":1,"snapshots":[{"providerInstanceId":"codex_personal","driver":"codex",' +
          '"observation":null,"lastAttempt":{"attemptedAt":"2026-08-22T12:00:00.000Z",' +
          '"status":"succeeded","error":null}}]}',
      );
      const instances = yield* Ref.make<ReadonlyArray<ProviderInstance>>([
        providerInstance({
          id: "codex_a",
          driver: "claudeAgent",
          account: account("openai:dev@example.com"),
          read: () => Effect.succeed(claudePayload(50)),
        }),
      ]);
      const service = yield* makeTestService(instances, cachePath);
      yield* service.refreshStale;

      const summary = yield* service.readSummary();
      assert.equal(summary.snapshots.length, 1);
      assert.equal(summary.snapshots[0]?.subscription.key, "openai:dev@example.com");
      assert.match(yield* fs.readFileString(cachePath), /"version":2/);
    }).pipe(Effect.scoped),
  );
  it.effect("keeps a shared subscription visible when one of its readers is removed", () =>
    Effect.gen(function* () {
      // Two readers of one subscription share one entry, and `reader` records
      // only whichever wrote last. Removing that one must not hide a row the
      // other still maintains, and must not delete it either.
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "limits-shared-" });
      const cachePath = path.join(tempDir, "account-limits.json");
      const shared = account("anthropic:dev@example.com", "dev@example.com");
      const stays = providerInstance({
        id: "stays",
        driver: "claudeAgent",
        account: shared,
        read: () => Effect.succeed(claudePayload(11)),
      });
      const goes = providerInstance({
        id: "goes",
        driver: "claudeAgent",
        account: shared,
        read: () => Effect.succeed(claudePayload(12)),
      });
      const instances = yield* Ref.make<ReadonlyArray<ProviderInstance>>([stays, goes]);
      const service = yield* makeTestService(instances, cachePath);
      yield* service.refreshStale;
      assert.equal((yield* service.readSummary()).snapshots.length, 1);

      yield* Ref.set(instances, [stays]);
      yield* service.refreshStale;

      const summary = yield* service.readSummary();
      assert.equal(summary.snapshots.length, 1);
      assert.equal(summary.snapshots[0]?.subscription.key, "anthropic:dev@example.com");
    }).pipe(Effect.scoped),
  );
});

it.layer(NodeServices.layer)("AccountLimitsService reading many subscriptions", (it) => {
  it.effect("records one snapshot per reading when an instance reports several", () =>
    Effect.gen(function* () {
      // A reader reports the subscriptions it can see, which is a list. One
      // OpenCode instance drives two paid plans, and each is its own row.
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "limits-many-" });
      const many = {
        instanceId: ProviderInstanceId.make("opencode"),
        driverKind: ProviderDriverKind.make("claudeAgent"),
        enabled: true,
        readAccountLimits: () =>
          Effect.succeed([
            {
              payload: claudePayload(21),
              account: { key: "opencode-go:aaa", label: "OpenCode Go" },
            },
            {
              payload: claudePayload(22),
              account: { key: "zai:bbb", label: "GLM Coding Plan" },
            },
          ]),
      } as unknown as ProviderInstance;
      const instances = yield* Ref.make<ReadonlyArray<ProviderInstance>>([many]);
      const service = yield* makeTestService(instances, path.join(tempDir, "cache.json"));
      yield* service.refreshStale;

      const keys = (yield* service.readSummary()).snapshots.map((s) => s.subscription.key).sort();
      assert.deepEqual(keys, ["opencode-go:aaa", "zai:bbb"]);
    }).pipe(Effect.scoped),
  );
  it.effect("marks every subscription an instance was reading when its read fails", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "limits-manyfail-" });
      const reads = yield* Ref.make(0);
      const instance = {
        instanceId: ProviderInstanceId.make("opencode"),
        driverKind: ProviderDriverKind.make("claudeAgent"),
        enabled: true,
        readAccountLimits: () =>
          Ref.updateAndGet(reads, (count) => count + 1).pipe(
            Effect.flatMap((count) =>
              count === 1
                ? Effect.succeed([
                    { payload: claudePayload(31), account: { key: "opencode-go:a", label: "Go" } },
                    { payload: claudePayload(32), account: { key: "zai:b", label: "GLM" } },
                  ])
                : Effect.fail(
                    new ProviderDriverError({
                      driver: ProviderDriverKind.make("claudeAgent"),
                      instanceId: ProviderInstanceId.make("opencode"),
                      detail: "nope",
                    }),
                  ),
            ),
          ),
      } as unknown as ProviderInstance;
      const instances = yield* Ref.make<ReadonlyArray<ProviderInstance>>([instance]);
      const service = yield* makeTestService(instances, path.join(tempDir, "cache.json"));
      yield* service.refreshStale;
      yield* TestClock.adjust("5 minutes");
      yield* service.refreshStale;

      const snapshots = (yield* service.readSummary()).snapshots;
      assert.equal(snapshots.length, 2);
      // Both were being read, so both are marked — and both keep the numbers
      // the successful pass gave them.
      for (const snapshot of snapshots) {
        assert.equal(snapshot.lastAttempt.status, "failed");
        assert.equal(snapshot.observation !== null, true);
      }
    }).pipe(Effect.scoped),
  );

  it.effect("drops a subscription an instance stopped reporting, and keeps the rest", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "limits-shrink-" });
      const reads = yield* Ref.make(0);
      const instance = {
        instanceId: ProviderInstanceId.make("opencode"),
        driverKind: ProviderDriverKind.make("claudeAgent"),
        enabled: true,
        readAccountLimits: () =>
          Ref.updateAndGet(reads, (count) => count + 1).pipe(
            Effect.map((count) =>
              count === 1
                ? [
                    { payload: claudePayload(41), account: { key: "opencode-go:a", label: "Go" } },
                    { payload: claudePayload(42), account: { key: "zai:b", label: "GLM" } },
                  ]
                : [{ payload: claudePayload(43), account: { key: "opencode-go:a", label: "Go" } }],
            ),
          ),
      } as unknown as ProviderInstance;
      const instances = yield* Ref.make<ReadonlyArray<ProviderInstance>>([instance]);
      const service = yield* makeTestService(instances, path.join(tempDir, "cache.json"));
      yield* service.refreshStale;
      assert.equal((yield* service.readSummary()).snapshots.length, 2);

      // Logging out of one plan drops that row, and only that one.
      yield* TestClock.adjust("5 minutes");
      yield* service.refreshStale;

      const keys = (yield* service.readSummary()).snapshots.map((s) => s.subscription.key);
      assert.deepEqual(keys, ["opencode-go:a"]);
    }).pipe(Effect.scoped),
  );
});

it.layer(NodeServices.layer)("AccountLimitsService polling subscriptions", (it) => {
  const goSubscription = {
    key: "opencode-go:abc",
    subscription: { key: "opencode-go:abc", label: "OpenCode Go" },
  };

  function polled(read: PolledSubscription["read"]): PolledSubscription {
    return { ...goSubscription, read };
  }

  const goReading = {
    plan: "Go",
    windows: [
      {
        id: "five_hour",
        label: "5h",
        usedPercent: 40,
        resetsAt: "2026-09-02T08:00:00.000Z",
        windowMinutes: 300,
      },
    ],
  };

  it.effect("polls a subscription that no provider instance reads", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "limits-sub-poll-" });
      const service = yield* makeAccountLimitsService({
        cachePath: path.join(dir, "cache.json"),
        listInstances: Effect.succeed([]),
        listSubscriptions: Effect.succeed([polled(() => Effect.succeed(goReading))]),
        refreshInterval: "1 minute",
        freshnessTtl: "5 minutes",
      });
      yield* service.refreshStale;

      const summary = yield* service.readSummary();
      assert.equal(summary.snapshots.length, 1);
      assert.equal(summary.snapshots[0]?.subscription.key, "opencode-go:abc");
      // Nothing read it through an agent, so it names no reader at all.
      assert.equal(summary.snapshots[0]?.reader, undefined);
      assert.equal(summary.snapshots[0]?.observation?.plan, "Go");
    }).pipe(Effect.scoped),
  );

  it.effect("records why a subscription read failed", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "limits-sub-reason-" });
      const service = yield* makeAccountLimitsService({
        cachePath: path.join(dir, "cache.json"),
        listInstances: Effect.succeed([]),
        listSubscriptions: Effect.succeed([
          polled(() =>
            Effect.fail(
              new SubscriptionReadError({ reason: "unrecognized", detail: "not understood" }),
            ),
          ),
        ]),
        refreshInterval: "1 minute",
        freshnessTtl: "5 minutes",
      });
      yield* service.refreshStale;

      const snapshot = (yield* service.readSummary()).snapshots[0];
      assert.equal(snapshot?.lastAttempt.status, "failed");
      // "We could not understand it" is our bug, and the panel says so.
      assert.equal(snapshot?.lastAttempt.reason, "unrecognized");
    }).pipe(Effect.scoped),
  );

  it.effect("keeps each failure reason apart", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "limits-sub-reasons-" });
      const service = yield* makeAccountLimitsService({
        cachePath: path.join(dir, "cache.json"),
        listInstances: Effect.succeed([]),
        listSubscriptions: Effect.succeed([
          {
            key: "opencode-go:a",
            subscription: { key: "opencode-go:a", label: "Go" },
            read: () =>
              Effect.fail(new SubscriptionReadError({ reason: "unreachable", detail: "down" })),
          },
          {
            key: "zai:b",
            subscription: { key: "zai:b", label: "GLM" },
            read: () =>
              Effect.fail(new SubscriptionReadError({ reason: "unauthorized", detail: "no" })),
          },
        ]),
        refreshInterval: "1 minute",
        freshnessTtl: "5 minutes",
      });
      yield* service.refreshStale;

      const summary = yield* service.readSummary();
      assert.deepEqual(
        summary.snapshots.map((s) => [s.subscription.key, s.lastAttempt.reason]),
        [
          ["opencode-go:a", "unreachable"],
          ["zai:b", "unauthorized"],
        ],
      );
    }).pipe(Effect.scoped),
  );

  it.effect("respects the same freshness window as a provider instance", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "limits-sub-ttl-" });
      const reads = yield* Ref.make(0);
      const service = yield* makeAccountLimitsService({
        cachePath: path.join(dir, "cache.json"),
        listInstances: Effect.succeed([]),
        listSubscriptions: Effect.succeed([
          polled(() => Ref.update(reads, (count) => count + 1).pipe(Effect.as(goReading))),
        ]),
        refreshInterval: "1 minute",
        freshnessTtl: "5 minutes",
      });

      yield* service.refreshStale;
      assert.equal(yield* Ref.get(reads), 1);
      yield* service.refreshStale;
      assert.equal(yield* Ref.get(reads), 1);
      yield* TestClock.adjust("5 minutes");
      yield* service.refreshStale;
      assert.equal(yield* Ref.get(reads), 2);
    }).pipe(Effect.scoped),
  );

  it.effect("keeps a subscription's last reading when a later one fails", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "limits-sub-keep-" });
      const reads = yield* Ref.make(0);
      const service = yield* makeAccountLimitsService({
        cachePath: path.join(dir, "cache.json"),
        listInstances: Effect.succeed([]),
        listSubscriptions: Effect.succeed([
          polled(() =>
            Ref.updateAndGet(reads, (count) => count + 1).pipe(
              Effect.flatMap((count) =>
                count === 1
                  ? Effect.succeed(goReading)
                  : Effect.fail(
                      new SubscriptionReadError({ reason: "unreachable", detail: "down" }),
                    ),
              ),
            ),
          ),
        ]),
        refreshInterval: "1 minute",
        freshnessTtl: "5 minutes",
      });

      yield* service.refreshStale;
      yield* TestClock.adjust("5 minutes");
      yield* service.refreshStale;

      const snapshot = (yield* service.readSummary()).snapshots[0];
      assert.equal(snapshot?.lastAttempt.status, "failed");
      assert.equal(snapshot?.observation?.windows[0]?.usedPercent, 40);
    }).pipe(Effect.scoped),
  );
});

it.layer(NodeServices.layer)("AccountLimitsService retiring rotated credentials", (it) => {
  const reading = {
    plan: "Go",
    windows: [{ id: "five_hour", label: "5h", usedPercent: 1, resetsAt: null, windowMinutes: 300 }],
  };
  const rejected = () =>
    Effect.fail(new SubscriptionReadError({ reason: "unauthorized", detail: "rejected" }));
  const DAY_MS = 24 * 60 * 60_000;
  /** An ISO time relative to the test clock, which every test in this block shares. */
  const at = (offsetMs: number) =>
    Clock.currentTimeMillis.pipe(
      Effect.map((now) => DateTime.formatIso(DateTime.makeUnsafe(now + offsetMs))),
    );

  function subscription(
    key: string,
    read: PolledSubscription["read"],
    retired: Ref.Ref<ReadonlyArray<string>>,
  ): PolledSubscription {
    return {
      key,
      subscription: { key, label: key },
      read,
      retire: Ref.update(retired, (keys) => [...keys, key]),
    };
  }

  /** A cached snapshot whose last good reading and last attempt are given. */
  function cached(
    key: string,
    lastGoodAt: string | null,
    attempt: { readonly at: string; readonly failed: boolean },
  ) {
    return {
      subscription: { key, label: key },
      observation:
        lastGoodAt === null
          ? null
          : { plan: "Go", windows: [], observedAt: lastGoodAt, source: "poll" },
      lastAttempt: attempt.failed
        ? { attemptedAt: attempt.at, status: "failed", error: "x", reason: "unauthorized" }
        : { attemptedAt: attempt.at, status: "succeeded", error: null },
    };
  }

  const makeService = Effect.fn(function* (
    snapshots: ReadonlyArray<unknown>,
    subscriptions: ReadonlyArray<PolledSubscription>,
  ) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "limits-rotated-" });
    const cachePath = path.join(dir, "cache.json");
    yield* fs.writeFileString(cachePath, JSON.stringify({ version: 2, snapshots }));
    return yield* makeAccountLimitsService({
      cachePath,
      listInstances: Effect.succeed([]),
      listSubscriptions: Effect.succeed(subscriptions),
      refreshInterval: "1 minute",
      freshnessTtl: "5 minutes",
    });
  });

  it.effect("retires a key rejected for an hour, silent for a week, while a sibling reads", () =>
    Effect.gen(function* () {
      const retired = yield* Ref.make<ReadonlyArray<string>>([]);
      const longAgo = yield* at(-8 * DAY_MS);
      const anHourAgo = yield* at(-60 * 60_000);
      const service = yield* makeService(
        [
          // No good reading for more than a week.
          cached("opencode-go:old", longAgo, { at: longAgo, failed: true }),
          // Read well an hour ago: a rejection now is an outage, not a revocation.
          cached("opencode-go:recent", anHourAgo, { at: anHourAgo, failed: false }),
          cached("zai:only", longAgo, { at: longAgo, failed: true }),
          cached("opencode-go:down", longAgo, { at: longAgo, failed: true }),
        ],
        [
          subscription("opencode-go:old", rejected, retired),
          subscription("opencode-go:recent", rejected, retired),
          subscription("opencode-go:new", () => Effect.succeed(reading), retired),
          // Another vendor's rejection is not explained by an OpenCode Go rotation.
          subscription("zai:only", rejected, retired),
          // An outage is not a rejection.
          subscription(
            "opencode-go:down",
            () => Effect.fail(new SubscriptionReadError({ reason: "unreachable", detail: "down" })),
            retired,
          ),
        ],
      );
      // One rejection can be an outage, even after a long absence.
      yield* service.refreshStale;
      assert.deepEqual(yield* Ref.get(retired), []);

      // Still rejected an hour later, under the same process: a revocation.
      yield* TestClock.adjust("1 hour");
      yield* service.refreshStale;
      assert.deepEqual(yield* Ref.get(retired), ["opencode-go:old"]);
    }).pipe(Effect.scoped),
  );

  it.effect("does not retire on cached readings alone", () =>
    Effect.gen(function* () {
      const now = yield* at(0);
      const longAgo = yield* at(-8 * DAY_MS);
      const retired = yield* Ref.make<ReadonlyArray<string>>([]);
      const reads = yield* Ref.make(0);
      const counted =
        (read: PolledSubscription["read"]): PolledSubscription["read"] =>
        (nowMs) =>
          Ref.update(reads, (count) => count + 1).pipe(Effect.andThen(read(nowMs)));
      // Both readings are fresh, so this pass reads neither; the rejection may predate a recovery.
      const service = yield* makeService(
        [
          cached("opencode-go:old", longAgo, { at: now, failed: true }),
          cached("opencode-go:new", now, { at: now, failed: false }),
        ],
        [
          subscription("opencode-go:old", counted(rejected), retired),
          subscription(
            "opencode-go:new",
            counted(() => Effect.succeed(reading)),
            retired,
          ),
        ],
      );
      yield* service.refreshStale;

      assert.equal(yield* Ref.get(reads), 0);
      assert.deepEqual(yield* Ref.get(retired), []);
    }).pipe(Effect.scoped),
  );

  it.effect("judges a key by this pass's read even when a clock step shadows it", () =>
    Effect.gen(function* () {
      const retired = yield* Ref.make<ReadonlyArray<string>>([]);
      const longAgo = yield* at(-8 * DAY_MS);
      const later = yield* at(DAY_MS);
      // The cached rejection is dated after this pass, as after the clock moved back: the
      // pass reads the key, succeeds, and the commit keeps the newer-looking failure.
      const service = yield* makeService(
        [cached("opencode-go:old", longAgo, { at: later, failed: true })],
        [
          subscription("opencode-go:old", () => Effect.succeed(reading), retired),
          subscription("opencode-go:new", () => Effect.succeed(reading), retired),
        ],
      );
      yield* service.refreshStale;

      assert.deepEqual(yield* Ref.get(retired), []);
    }).pipe(Effect.scoped),
  );

  it.effect("keeps a rejected credential when it is its vendor's only one", () =>
    Effect.gen(function* () {
      const retired = yield* Ref.make<ReadonlyArray<string>>([]);
      const longAgo = yield* at(-8 * DAY_MS);
      const service = yield* makeService(
        [cached("opencode-go:old", longAgo, { at: longAgo, failed: true })],
        [subscription("opencode-go:old", rejected, retired)],
      );
      yield* service.refreshStale;

      assert.deepEqual(yield* Ref.get(retired), []);
      // The row stays and says why, so the user can log in again.
      const snapshot = (yield* service.readSummary()).snapshots[0];
      assert.equal(snapshot?.lastAttempt.reason, "unauthorized");
    }).pipe(Effect.scoped),
  );
});

it.layer(NodeServices.layer)("AccountLimitsService bounding a hung subscription", (it) => {
  it.effect("does not let one unbounded subscription wedge the loop", () =>
    Effect.gen(function* () {
      // Observed, not imagined: a read that never settles held refreshLock, so
      // the next scheduled tick blocked forever and Claude and Codex stopped
      // refreshing too. One row's vendor must not stop every other reader.
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "limits-hung-" });
      const instanceReads = yield* Ref.make(0);
      const hungStarted = yield* Deferred.make<void>();
      const service = yield* makeAccountLimitsService({
        cachePath: path.join(dir, "cache.json"),
        listInstances: Effect.succeed([
          providerInstance({
            id: "claude",
            driver: "claudeAgent",
            read: () =>
              Ref.update(instanceReads, (count) => count + 1).pipe(Effect.as(claudePayload(20))),
          }),
        ]),
        listSubscriptions: Effect.succeed([
          {
            key: "opencode-go:hung",
            subscription: { key: "opencode-go:hung", label: "Go" },
            read: () => Deferred.succeed(hungStarted, undefined).pipe(Effect.andThen(Effect.never)),
          },
        ]),
        refreshInterval: "1 minute",
        freshnessTtl: "5 minutes",
        subscriptionReadTimeout: "30 seconds",
      });

      const first = yield* service.refreshStale.pipe(Effect.forkScoped);
      yield* Deferred.await(hungStarted);
      yield* TestClock.adjust("30 seconds");
      yield* Fiber.join(first);
      assert.equal(yield* Ref.get(instanceReads), 1);

      // The next tick must be able to run at all, which is what the wedge stopped.
      yield* TestClock.adjust("5 minutes");
      const second = yield* service.refreshStale.pipe(Effect.forkScoped);
      yield* TestClock.adjust("30 seconds");
      yield* Fiber.join(second);
      assert.equal(yield* Ref.get(instanceReads), 2);

      const hung = (yield* service.readSummary()).snapshots.find(
        (snapshot) => snapshot.subscription.key === "opencode-go:hung",
      );
      assert.equal(hung?.lastAttempt.reason, "unreachable");
    }).pipe(Effect.scoped),
  );
  it.effect("drops a subscription the registry no longer holds", () =>
    Effect.gen(function* () {
      // Removing a subscription must take its row with it. A reader-less
      // snapshot has no instance to prune it, so this is the only path that can.
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "limits-sub-drop-" });
      const configured = yield* Ref.make<ReadonlyArray<PolledSubscription>>([
        {
          key: "zai:gone",
          subscription: { key: "zai:gone", label: "GLM" },
          read: () =>
            Effect.succeed({
              plan: "Lite",
              windows: [
                {
                  id: "five_hour",
                  label: "5h",
                  usedPercent: 10,
                  resetsAt: null,
                  windowMinutes: 300,
                },
              ],
            }),
        },
      ]);
      const service = yield* makeAccountLimitsService({
        cachePath: path.join(dir, "cache.json"),
        listInstances: Effect.succeed([]),
        listSubscriptions: Ref.get(configured),
        refreshInterval: "1 minute",
        freshnessTtl: "5 minutes",
      });
      yield* service.refreshStale;
      assert.equal((yield* service.readSummary()).snapshots.length, 1);

      yield* Ref.set(configured, []);
      yield* service.refreshStale;
      assert.deepEqual((yield* service.readSummary()).snapshots, []);
    }).pipe(Effect.scoped),
  );
});

it.layer(NodeServices.layer)("paused subscription vendors", (it) => {
  const unusedHttpClient = HttpClient.make((request) =>
    Effect.succeed(HttpClientResponse.fromWeb(request, new Response(null, { status: 500 }))),
  );

  it.effect("stops polling a paused vendor but keeps its record and credential", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "subs-paused-" });
      const store = yield* Ref.make<ReadonlyMap<string, string>>(new Map());
      const registry = yield* makeSubscriptionRegistry({
        recordPath: path.join(dir, "subscriptions.json"),
        secrets: {
          get: (name) =>
            Ref.get(store).pipe(Effect.map((map) => Option.fromNullishOr(map.get(name)))),
          set: (name, value) => Ref.update(store, (map) => new Map([...map, [name, value]])),
          remove: (name) =>
            Ref.update(store, (map) => new Map([...map].filter(([key]) => key !== name))),
        },
      });
      yield* registry.upsert({ namespace: "zai", label: "GLM Coding Plan", credential: "zai-key" });
      yield* registry.upsert({
        namespace: "opencode-go",
        label: "OpenCode Go",
        credential: "go-key",
      });

      const nothingPaused = yield* listSubscriptionsFrom(
        registry,
        unusedHttpClient,
        new Set<AccountLimitsNamespace>(),
      );
      assert.equal(nothingPaused.length, 2);

      const glmPaused = yield* listSubscriptionsFrom(
        registry,
        unusedHttpClient,
        new Set<AccountLimitsNamespace>(["zai"]),
      );
      assert.deepEqual(
        glmPaused.map((subscription) => subscription.subscription.label),
        ["OpenCode Go"],
      );

      // The shipped defaults pause GLM only, and pausing removes nothing.
      const shipped = yield* listSubscriptionsFrom(registry, unusedHttpClient);
      assert.deepEqual(
        shipped.map((subscription) => subscription.subscription.label),
        ["OpenCode Go"],
      );
      assert.equal((yield* registry.list).length, 2);
      assert.equal((yield* Ref.get(store)).size, 2);

      // Retiring a polled subscription forgets its record and its credential.
      yield* shipped[0]!.retire!;
      assert.deepEqual(
        (yield* registry.list).map((record) => record.namespace),
        ["zai"],
      );
      assert.equal((yield* Ref.get(store)).size, 1);
    }).pipe(Effect.scoped),
  );
});
