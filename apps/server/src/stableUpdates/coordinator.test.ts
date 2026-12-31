// Entry points: the stable coordinator reconcile cycle and WsRpcGroupMesura via layerWsRpcMesura.
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthEnvironmentMaintainScope,
  AuthOrchestrationReadScope,
  mcpClientScopes,
} from "@t3tools/contracts/auth";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import {
  candidate,
  click,
  history,
  laptop,
  laptopRun,
  laptopStart,
  laterMerge,
  makeStableFixture,
  superseded,
  vigilia,
  vigiliaStart,
} from "./coordinator.testkit.ts";

const start = Date.parse("2026-12-20T10:00:00Z");
const priorPr = {
  number: 42,
  title: "Keep the complete title when the laptop started before the earlier merge",
  url: "https://code.example.invalid/fixture/mesura/pull/42",
};
const sharedPr = {
  number: 43,
  title: "Record who authorized the stable revision and when each host completed the update",
  url: "https://code.example.invalid/fixture/mesura/pull/43",
};
const quietPeriod = "15 minutes";

it.effect(
  "stable distribution coalesces main changes for fifteen quiet minutes and prepares immediately on click",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(start);
      const fixture = yield* makeStableFixture();
      const coordinator = yield* fixture.boot();
      const user = yield* coordinator.connect();

      fixture.facts.main = vigiliaStart;
      yield* coordinator.reconcile;
      yield* TestClock.adjust("6 minutes");
      fixture.facts.main = superseded;
      yield* coordinator.reconcile;
      yield* TestClock.adjust("7 minutes");
      fixture.facts.main = candidate;
      yield* coordinator.reconcile;
      yield* TestClock.adjust("899 seconds");
      yield* coordinator.reconcile;
      expect(fixture.builds).toEqual([]);

      yield* TestClock.adjust("1 second");
      yield* coordinator.reconcile;
      yield* coordinator.reconcile;
      expect(fixture.builds).toEqual([{ revision: candidate, priority: "background" }]);
      expect(fixture.handoffs).toEqual([]);
      expect(yield* history(user)).toEqual([]);
      expect(fixture.hosts[vigilia].installedRevision).toBe(vigiliaStart);

      const authorized = yield* click(user, candidate);
      yield* coordinator.reconcile;
      expect(fixture.builds).toHaveLength(1);
      expect(fixture.handoffs).toMatchObject([
        { updateId: authorized.updateId, revision: candidate },
      ]);

      const immediate = yield* makeStableFixture();
      const next = yield* immediate.boot();
      const otherUser = yield* next.connect();
      yield* next.reconcile;
      yield* TestClock.adjust("1 minute");
      immediate.facts.main = candidate;
      yield* next.reconcile;
      expect(immediate.builds).toEqual([]);
      immediate.facts.duringBuild = () => {
        immediate.facts.main = laterMerge;
      };
      const pinned = yield* click(otherUser, candidate);
      yield* next.reconcile;
      expect(immediate.builds).toEqual([{ revision: candidate, priority: "interactive" }]);
      expect(pinned.revision).toBe(candidate);
      expect(immediate.handoffs).toMatchObject([
        { updateId: pinned.updateId, revision: candidate },
      ]);
      expect(yield* history(otherUser)).toMatchObject([
        { updateId: pinned.updateId, revision: candidate },
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "stable distribution requires the user's maintenance grant and rejects unverified release evidence before the cut",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(start);
      const fixture = yield* makeStableFixture();
      fixture.facts.main = candidate;
      const coordinator = yield* fixture.boot();
      yield* coordinator.reconcile;
      const user = yield* coordinator.connect();
      const reader = yield* coordinator.connect([AuthOrchestrationReadScope], "web");
      const peer = yield* coordinator.connect(mcpClientScopes("full-access"), null);
      const unidentified = yield* coordinator.connect([AuthEnvironmentMaintainScope], null);

      for (const rpc of [reader, peer]) {
        expect(yield* click(rpc, candidate).pipe(Effect.flip)).toMatchObject({
          _tag: "EnvironmentAuthorizationError",
          requiredPermission: AuthEnvironmentMaintainScope,
        });
      }
      expect((yield* click(unidentified, candidate).pipe(Effect.result))._tag).toBe("Failure");
      expect((yield* click(user, superseded).pipe(Effect.result))._tag).toBe("Failure");
      expect(fixture.builds).toEqual([]);
      expect(fixture.handoffs).toEqual([]);
      expect(yield* history(user)).toEqual([]);

      const invalidEvidence: ReadonlyArray<
        readonly [string, (facts: typeof fixture.facts) => void]
      > = [
        [
          "missing checks",
          (facts) => {
            facts.checks = () => Effect.undefined;
          },
        ],
        [
          "failed checks",
          (facts) => {
            facts.checks = (revision) => Effect.succeed({ revision, status: "failed" });
          },
        ],
        [
          "passed checks for another revision",
          (facts) => {
            facts.checks = () => Effect.succeed({ revision: superseded, status: "passed" });
          },
        ],
        [
          "another repository",
          (facts) => {
            facts.source = "https://code.example.invalid/fixture/other";
          },
        ],
        [
          "another product",
          (facts) => {
            facts.packageProblem = "foreign";
          },
        ],
        [
          "altered package bytes",
          (facts) => {
            facts.packageProblem = "altered";
          },
        ],
        [
          "wrong artifact revision",
          (facts) => {
            facts.packageProblem = "wrong-revision";
          },
        ],
        [
          "wrong artifact host role",
          (facts) => {
            facts.packageProblem = "wrong-host";
          },
        ],
        [
          "incompatible architecture",
          (facts) => {
            facts.packageProblem = "wrong-arch";
          },
        ],
      ];
      for (const [description, change] of invalidEvidence) {
        yield* Effect.scoped(
          Effect.gen(function* () {
            const rejected = yield* makeStableFixture();
            rejected.facts.main = candidate;
            rejected.hosts[laptop] = { ...rejected.hosts[laptop], connection: "unmetered" };
            change(rejected.facts);
            const isolated = yield* rejected.boot();
            yield* isolated.reconcile;
            const owner = yield* isolated.connect();
            yield* click(owner, candidate).pipe(Effect.result);
            yield* isolated.reconcile;
            expect(rejected.handoffs, description).toEqual([]);
            expect(rejected.hosts[vigilia].installedRevision, description).toBe(vigiliaStart);
            expect(rejected.hosts[laptop].installedRevision, description).toBe(laptopStart);
          }),
        );
      }

      const attempt = yield* click(user, candidate);
      yield* coordinator.reconcile;
      expect(attempt.revision).toBe(candidate);
      expect(fixture.handoffs).toMatchObject([
        { environmentId: vigilia, revision: candidate, updateId: attempt.updateId },
      ]);
      expect(fixture.handoffs[0]?.packageId).toBeTruthy();
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "stable distribution preloads only on unmetered links and holds the authorized revision for a busy reconnecting laptop",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(start);
      const fixture = yield* makeStableFixture();
      fixture.facts.main = candidate;
      fixture.hosts[laptop] = { ...fixture.hosts[laptop], connection: "metered" };
      const coordinator = yield* fixture.boot();
      const user = yield* coordinator.connect();
      yield* coordinator.reconcile;
      yield* TestClock.adjust(quietPeriod);
      yield* coordinator.reconcile;
      expect(fixture.downloads).toEqual([]);
      expect(fixture.handoffs).toEqual([]);

      fixture.hosts[laptop] = { ...fixture.hosts[laptop], connection: "unmetered" };
      yield* coordinator.reconcile;
      expect(fixture.downloads).toEqual([{ environmentId: laptop, revision: candidate }]);
      expect(fixture.handoffs).toEqual([]);
      expect(yield* history(user)).toEqual([]);

      fixture.hosts[laptop] = { ...fixture.hosts[laptop], connection: "offline" };
      const attempt = yield* click(user, candidate);
      yield* coordinator.reconcile;
      const vigiliaReceipt = yield* fixture.finish(vigilia);
      yield* coordinator.reconcile;
      expect(yield* coordinator.peerEvidence(attempt.updateId)).toBeUndefined();
      expect(yield* history(user)).toMatchObject([
        {
          updateId: attempt.updateId,
          revision: candidate,
          hosts: expect.arrayContaining([
            expect.objectContaining({
              environmentId: vigilia,
              status: "committed",
              installedRevision: vigiliaReceipt.installedRevision,
            }),
            expect.objectContaining({
              environmentId: laptop,
              status: "pending",
              installedRevision: laptopStart,
            }),
          ]),
        },
      ]);

      fixture.facts.main = laterMerge;
      yield* coordinator.reconcile;
      yield* TestClock.adjust(quietPeriod);
      yield* coordinator.reconcile;
      expect(fixture.builds.map(({ revision }) => revision)).toEqual([candidate, laterMerge]);

      const idleWork = fixture.hosts[laptop].work;
      fixture.hosts[laptop] = {
        ...fixture.hosts[laptop],
        connection: "unmetered",
        work: { ...idleWork, inUse: true },
      };
      yield* coordinator.reconcile;
      expect(fixture.hosts[laptop].installedRevision).toBe(laptopStart);
      expect(fixture.handoffs.map(({ environmentId }) => environmentId)).toEqual([vigilia]);
      expect(
        (yield* history(user))[0]?.hosts.find(({ environmentId }) => environmentId === laptop),
      ).toMatchObject({ status: "pending", installedRevision: laptopStart });

      fixture.hosts[laptop] = { ...fixture.hosts[laptop], work: idleWork };
      yield* coordinator.reconcile;
      expect(fixture.handoffs).toMatchObject([
        { environmentId: vigilia, updateId: attempt.updateId, revision: candidate },
        { environmentId: laptop, updateId: attempt.updateId, revision: candidate },
      ]);
      expect(fixture.downloads.filter(({ revision }) => revision === candidate)).toHaveLength(1);

      const key = laptop + attempt.updateId;
      const receipt = yield* fixture.finish(laptop);
      fixture.receipts.set(key, { ...receipt, requestedRevision: laterMerge });
      yield* coordinator.reconcile;
      expect(yield* coordinator.peerEvidence(attempt.updateId)).toBeUndefined();
      fixture.receipts.set(key, {
        ...receipt,
        inventory: { ...receipt.inventory, environmentId: vigilia },
      });
      yield* coordinator.reconcile;
      expect(yield* coordinator.peerEvidence(attempt.updateId)).toBeUndefined();

      fixture.receipts.set(key, receipt);
      yield* coordinator.reconcile;
      expect(yield* coordinator.peerEvidence(attempt.updateId)).toMatchObject({
        revision: candidate,
        inventory: {
          environmentId: laptop,
          updateId: attempt.updateId,
          packageId: fixture.handoffs[1]?.packageId,
          turns: [expect.objectContaining({ originalRunId: laptopRun, outcome: "resumed" })],
        },
      });
      expect(fixture.hosts[laptop].installedRevision).toBe(candidate);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "stable distribution replays one authorized attempt after restart and backfills each host's PR interval",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(start);
      const fixture = yield* makeStableFixture();
      fixture.facts.main = candidate;
      fixture.pullRequests.set(vigiliaStart + candidate, [sharedPr]);

      const updateId = yield* Effect.scoped(
        Effect.gen(function* () {
          const coordinator = yield* fixture.boot();
          yield* coordinator.reconcile;
          const firstConnection = yield* coordinator.connect();
          const secondConnection = yield* coordinator.connect();
          const [first, second] = yield* Effect.all(
            [
              click(firstConnection, candidate).pipe(Effect.result),
              click(secondConnection, candidate).pipe(Effect.result),
            ],
            { concurrency: 2 },
          );
          expect(first).toMatchObject({ _tag: "Success", success: { revision: candidate } });
          if (first._tag !== "Success") return yield* Effect.die("No authorized update");
          expect(second).toMatchObject({
            _tag: "Success",
            success: { updateId: first.success.updateId },
          });
          yield* coordinator.reconcile;
          expect(fixture.handoffs).toHaveLength(1);
          yield* TestClock.adjust("13 seconds");
          yield* fixture.finish(vigilia);
          // End the coordinator scope before it can consume the detached installer's receipt.
          return first.success.updateId;
        }),
      );

      fixture.facts.main = laterMerge;
      fixture.hosts[laptop] = { ...fixture.hosts[laptop], connection: "unmetered" };
      const recovered = yield* fixture.boot();
      const reconnected = yield* recovered.connect();
      yield* recovered.reconcile;
      yield* recovered.reconcile;
      expect(fixture.handoffs).toMatchObject([
        { environmentId: vigilia, revision: candidate, updateId },
        { environmentId: laptop, revision: candidate, updateId },
      ]);
      yield* TestClock.adjust("8 seconds");
      yield* fixture.finish(laptop, "rolled-back");
      yield* recovered.reconcile;

      const expectedVigilia = {
        environmentId: vigilia,
        previousRevision: vigiliaStart,
        installedRevision: candidate,
        status: "committed",
        startedAt: "2026-12-20T10:00:00.000Z",
        finishedAt: "2026-12-20T10:00:13.000Z",
        pullRequests: { complete: true, entries: [sharedPr] },
      };
      const expectedLaptop = {
        environmentId: laptop,
        previousRevision: laptopStart,
        installedRevision: laptopStart,
        status: "rolled-back",
        startedAt: "2026-12-20T10:00:13.000Z",
        finishedAt: "2026-12-20T10:00:21.000Z",
      };
      const beforeBackfill = yield* history(reconnected);
      expect(beforeBackfill).toMatchObject([
        {
          updateId,
          revision: candidate,
          hosts: expect.arrayContaining([
            expect.objectContaining(expectedVigilia),
            expect.objectContaining({
              ...expectedLaptop,
              pullRequests: { complete: false, entries: [] },
            }),
          ]),
        },
      ]);

      fixture.pullRequests.set(laptopStart + candidate, [priorPr, sharedPr]);
      yield* recovered.reconcile;
      expect(yield* history(reconnected)).toMatchObject([
        {
          updateId,
          revision: candidate,
          hosts: expect.arrayContaining([
            expect.objectContaining(expectedVigilia),
            expect.objectContaining({
              ...expectedLaptop,
              pullRequests: { complete: true, entries: [priorPr, sharedPr] },
            }),
          ]),
        },
      ]);
      expect(fixture.handoffs).toHaveLength(2);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
