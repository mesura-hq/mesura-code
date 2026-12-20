// oxlint-disable effecttsgo/node-builtin-import -- real fixture child process tests Linux /proc observation.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";

import { assert, describe, it } from "@effect/vitest";
import { ProjectId, type ProviderSessionId } from "@t3tools/contracts";
import * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import * as ProviderProcesses from "../process/providerProcesses.ts";
import { Provider, Thread } from "../orchestration-v2/story/Story.ts";
import {
  allExited,
  attempt,
  makeDatabase,
  makeRuntime,
  modelSelection,
  nodeLayer,
  packageId,
  previousOwner,
  previousProcess,
  projectId,
} from "../orchestration-v2/story/StableUpdate.testkit.ts";

const beginInput = { ...attempt, packageId };

describe("Stable update recovery invariants", () => {
  it.effect(
    "blocks active sessions when continueThreadsAfterServerUpdate is disabled globally or per project, and explicit stop clears the blocker",
    () =>
      Effect.gen(function* () {
        const database = yield* makeDatabase;
        const blockedProject = ProjectId.make("project:continuation-disabled");
        const enabledProject = ProjectId.make("project:continuation-enabled");
        const disabledThread = Thread.ref("su-settings-disabled");
        const enabledThread = Thread.ref("su-settings-enabled");

        const runtime = yield* makeRuntime(database, "settings-check", {
          continueThreadsAfterServerUpdate: false,
          projectOverrides: {
            [enabledProject]: { continueThreadsAfterServerUpdate: true },
          },
        });
        yield* runtime.start(disabledThread, blockedProject);
        yield* runtime.emit(Provider.turnRunning(disabledThread));
        yield* runtime.start(enabledThread, enabledProject);
        yield* runtime.emit(Provider.turnRunning(enabledThread));

        const updates = runtime.recovery.stableUpdates;
        yield* updates.begin(beginInput);
        const inventory = yield* updates.read(attempt);
        assert.deepEqual(inventory.blockers, [
          { kind: "unrecoverable-session", threadId: disabledThread },
        ]);
        assert.equal((yield* updates.sealCut(attempt, []).pipe(Effect.result))._tag, "Failure");

        // Explicit user stop wins and clears the blocker so the cut can proceed.
        yield* runtime.stopAndConfirm(disabledThread);
        assert.deepEqual((yield* updates.read(attempt)).blockers, []);
        yield* updates.sealCut(attempt, [
          {
            owner: previousOwner,
            process: previousProcess,
            sessionIds: [...new Set([...runtime.turns.values()].map((t) => t.providerSessionId))],
          },
        ]);
        const cut = yield* updates.read(attempt);
        assert.equal(cut.status, "cut");
        assert.equal(
          cut.turns.find((entry) => entry.threadId === disabledThread)?.outcome,
          "stopped",
        );
      }).pipe(Effect.provide(nodeLayer)),
  );

  it.effect(
    "refuses auto-continuation and retryTurn for a late uncertain external operation without an approval",
    () =>
      Effect.gen(function* () {
        const database = yield* makeDatabase;
        const uncertain = Thread.ref("su-uncertain-only");
        const originalRunId = yield* Effect.scoped(
          Effect.gen(function* () {
            const runtime = yield* makeRuntime(database, "uncertain-before");
            const turn = yield* runtime.start(uncertain);
            yield* runtime.emit(Provider.turnRunning(uncertain));
            yield* runtime.recovery.stableUpdates.begin(beginInput);
            yield* runtime.recovery.stableUpdates.sealCut(attempt, [
              {
                owner: previousOwner,
                process: previousProcess,
                sessionIds: [turn.providerSessionId],
              },
            ]);
            yield* runtime.emit(
              Provider.commandItem(uncertain, {
                id: "late-external-mutation",
                command: "deploy --force",
              }),
            );
            return turn.runId;
          }),
        );

        const runtime = yield* makeRuntime(database, "uncertain-after");
        const updates = runtime.recovery.stableUpdates;
        yield* updates.recover(attempt, allExited);
        yield* runtime.worker.drain();
        assert.lengthOf(
          runtime.providerCalls.filter((call) => call.op === "startTurn"),
          0,
        );
        const inventory = yield* updates.read(attempt);
        assert.equal(inventory.turns.find((e) => e.threadId === uncertain)?.outcome, "pending");
        const retry = yield* updates
          .retryTurn(attempt, { threadId: uncertain, originalRunId })
          .pipe(Effect.result);
        assert.equal(retry._tag, "Failure");
      }).pipe(Effect.provide(nodeLayer)),
  );

  it.effect(
    "blocks all threads on a shared session when the previous owner is live or ownership is missing",
    () =>
      Effect.gen(function* () {
        const database = yield* makeDatabase;
        const t1 = Thread.ref("su-shared-1");
        const t2 = Thread.ref("su-shared-2");
        const missing = Thread.ref("su-missing-owner");

        const sharedRunIds = yield* Effect.scoped(
          Effect.gen(function* () {
            const runtime = yield* makeRuntime(database, "shared-before", {
              sharedSession: true,
            });
            const turn1 = yield* runtime.start(t1);
            const turn2 = yield* runtime.start(t2);
            assert.equal(turn1.providerSessionId, turn2.providerSessionId);
            yield* runtime.emit(Provider.turnRunning(t1));
            yield* runtime.emit(Provider.turnRunning(t2));
            yield* runtime.recovery.stableUpdates.begin(beginInput);
            yield* runtime.recovery.stableUpdates.sealCut(attempt, [
              {
                owner: previousOwner,
                process: previousProcess,
                sessionIds: [turn1.providerSessionId],
              },
            ]);
            yield* runtime.recovery.prepareForShutdown;
            yield* runtime.recovery.reconcile("shutdown");
            return { r1: turn1.runId, r2: turn2.runId };
          }),
        );

        // Previous owner still matches identity -> both threads on the shared session are blocked.
        const runtime = yield* makeRuntime(database, "shared-after", {
          sharedSession: true,
        });
        const updates = runtime.recovery.stableUpdates;
        yield* updates.recover(attempt, (pid) =>
          Effect.succeed(pid === previousOwner.pid ? previousOwner : "exited"),
        );
        yield* runtime.worker.drain();
        assert.lengthOf(
          runtime.providerCalls.filter((call) => call.op === "startTurn"),
          0,
        );
        for (const blocked of [t1, t2]) {
          assert.equal(
            (yield* runtime.send(Thread.send(blocked, "Should be blocked")).pipe(Effect.result))
              ._tag,
            "Failure",
          );
        }
        assert.equal(
          (yield* updates
            .retryTurn(attempt, { threadId: t1, originalRunId: sharedRunIds.r1 })
            .pipe(Effect.result))._tag,
          "Failure",
        );

        // Missing process record on a fresh cut also blocks safely by default.
        const db2 = yield* makeDatabase;
        yield* Effect.scoped(
          Effect.gen(function* () {
            const rt = yield* makeRuntime(db2, "missing-before");
            yield* rt.start(missing);
            yield* rt.emit(Provider.turnRunning(missing));
            yield* rt.recovery.stableUpdates.begin(beginInput);
            yield* rt.recovery.stableUpdates.sealCut(attempt, []);
            yield* rt.recovery.prepareForShutdown;
            yield* rt.recovery.reconcile("shutdown");
          }),
        );
        const rt2 = yield* makeRuntime(db2, "missing-after");
        yield* rt2.recovery.stableUpdates.recover(attempt, allExited);
        yield* rt2.worker.drain();
        assert.lengthOf(
          rt2.providerCalls.filter((call) => call.op === "startTurn"),
          0,
        );
        assert.equal(
          (yield* rt2.send(Thread.send(missing, "Should be blocked")).pipe(Effect.result))._tag,
          "Failure",
        );
      }).pipe(Effect.provide(nodeLayer)),
  );

  it.effect(
    "startup recovery automatically recovers an active cut and defers abandoned draining attempts",
    () =>
      Effect.gen(function* () {
        const database = yield* makeDatabase;
        const threadId = Thread.ref("su-startup-auto");
        yield* Effect.scoped(
          Effect.gen(function* () {
            const rt = yield* makeRuntime(database, "startup-cut-before");
            const turn = yield* rt.start(threadId);
            yield* rt.emit(Provider.turnRunning(threadId));
            yield* rt.recovery.stableUpdates.begin(beginInput);
            yield* rt.recovery.stableUpdates.sealCut(attempt, [
              {
                owner: previousOwner,
                process: previousProcess,
                sessionIds: [turn.providerSessionId],
              },
            ]);
            yield* rt.recovery.prepareForShutdown;
            yield* rt.recovery.reconcile("shutdown");
          }),
        );

        const rtAfter = yield* makeRuntime(database, "startup-cut-after", {
          providerProcesses: {
            hasOtherLiveOwner: false,
            observeProcess: () => Effect.succeed("exited" as const),
          },
        });
        // Calling ordinary startup recovery automatically handles the active cut.
        yield* rtAfter.recovery.recover;
        yield* rtAfter.worker.drain();
        assert.equal((yield* rtAfter.recovery.stableUpdates.read(attempt)).status, "recovering");
        assert.lengthOf(
          rtAfter.providerCalls.filter(
            (call) => call.op === "startTurn" && call.threadId === threadId,
          ),
          1,
        );

        // An abandoned draining attempt from a crash before sealCut defers on startup so admission reopens.
        const dbAbandoned = yield* makeDatabase;
        const idle = Thread.ref("su-abandoned-idle");
        yield* Effect.scoped(
          Effect.gen(function* () {
            const rt = yield* makeRuntime(dbAbandoned, "abandoned-before");
            yield* rt.send(Thread.create(idle));
            yield* rt.recovery.stableUpdates.begin(beginInput);
          }),
        );
        const rtReopened = yield* makeRuntime(dbAbandoned, "abandoned-after");
        yield* rtReopened.recovery.recover;
        assert.equal((yield* rtReopened.recovery.stableUpdates.read(attempt)).status, "deferred");
        yield* rtReopened.send(
          Thread.send(idle, "Admitted after startup deferred abandoned drain"),
        );
      }).pipe(Effect.provide(nodeLayer)),
  );

  it.effect(
    "preserves the original five-minute deadline on repeated begin, rejects package changes and second active cuts, and keeps explicit retry working",
    () =>
      Effect.gen(function* () {
        const database = yield* makeDatabase;
        const blocked = Thread.ref("su-repeat-begin-blocked");
        const ready = Thread.ref("su-repeat-begin-ready");
        const runtime = yield* makeRuntime(database, "repeat-begin-regression");
        yield* runtime.start(blocked);
        yield* runtime.emit(Provider.turnRunning(blocked));
        yield* runtime.emit(Provider.approvalRequest(blocked, { id: "su-repeat-approval" }));
        yield* runtime.send(Thread.create(ready));

        const updates = runtime.recovery.stableUpdates;
        yield* updates.begin(beginInput);
        const initialRow = (yield* runtime.sql<{
          readonly started_at: string;
          readonly deadline_at: string;
          readonly package_id: string;
        }>`
          SELECT started_at, deadline_at, package_id
          FROM mesura_stable_update_attempts
          WHERE environment_id = ${attempt.environmentId} AND update_id = ${attempt.updateId}
        `)[0];
        assert.isDefined(initialRow);

        yield* TestClock.adjust("299 seconds");
        // Duplicate begin for the same attempt must not extend the original deadline.
        yield* updates.begin(beginInput);
        const repeatedRow = (yield* runtime.sql<{
          readonly started_at: string;
          readonly deadline_at: string;
          readonly package_id: string;
        }>`
          SELECT started_at, deadline_at, package_id
          FROM mesura_stable_update_attempts
          WHERE environment_id = ${attempt.environmentId} AND update_id = ${attempt.updateId}
        `)[0];
        assert.deepEqual(repeatedRow, initialRow);

        // A duplicate begin may not change the package, nor may another attempt open a second cut.
        assert.equal(
          (yield* updates
            .begin({ ...attempt, packageId: "different-prepared-package" })
            .pipe(Effect.result))._tag,
          "Failure",
        );
        assert.equal(
          (yield* updates
            .begin({
              environmentId: attempt.environmentId,
              updateId: "fixture-update-second-active",
              packageId,
            })
            .pipe(Effect.result))._tag,
          "Failure",
        );

        // At t=300s, admission reopens and the attempt is deferred with package and blocker retained.
        yield* TestClock.adjust("1 second");
        yield* runtime.send(Thread.send(ready, "Admitted at original 300s deadline"));
        const deferred = yield* updates.read(attempt);
        assert.include(deferred, { packageId, status: "deferred" });
        assert.deepEqual(deferred.blockers, [{ kind: "approval", threadId: blocked }]);

        // Waiting further does not auto-restart the cut.
        yield* TestClock.adjust("5 minutes");
        const stillDeferred = yield* updates.read(attempt);
        assert.include(stillDeferred, { packageId, status: "deferred" });
        assert.deepEqual(stillDeferred.blockers, deferred.blockers);

        // Explicit retry after deferral closes admission again; package change stays forbidden.
        assert.equal(
          (yield* updates
            .begin({ ...attempt, packageId: "different-after-defer" })
            .pipe(Effect.result))._tag,
          "Failure",
        );
        yield* updates.begin(beginInput);
        assert.equal(
          (yield* runtime
            .send(Thread.send(ready, "Blocked during explicit retry after deferral"))
            .pipe(Effect.result))._tag,
          "Failure",
        );
        yield* updates.cancel(attempt);
        yield* runtime.send(Thread.send(ready, "Admitted after cancel"));

        // Explicit retry after cancellation closes admission again.
        yield* updates.begin(beginInput);
        assert.equal(
          (yield* runtime
            .send(Thread.send(ready, "Blocked during explicit retry after cancel"))
            .pipe(Effect.result))._tag,
          "Failure",
        );
        yield* updates.cancel(attempt);

        // Concurrent begin calls for different attempts leave at most one active cut.
        const raceA = { ...attempt, updateId: "fixture-update-race-a" };
        const raceB = { ...attempt, updateId: "fixture-update-race-b" };
        const [resA, resB] = yield* Effect.all(
          [
            updates.begin({ ...raceA, packageId }).pipe(Effect.result),
            updates.begin({ ...raceB, packageId }).pipe(Effect.result),
          ],
          { concurrency: "unbounded" },
        );
        assert.equal([resA, resB].filter((res) => res._tag === "Success").length, 1);
        assert.equal([resA, resB].filter((res) => res._tag === "Failure").length, 1);
        const activeRows = yield* runtime.sql<{ readonly update_id: string }>`
          SELECT update_id FROM mesura_stable_update_attempts WHERE status IN ('draining', 'cut')
        `;
        assert.lengthOf(activeRows, 1);
        const winningKey = {
          environmentId: attempt.environmentId,
          updateId: activeRows[0]!.update_id,
        };

        // Stale sealCut racing with cancel (with a blocker present) must not overwrite cancellation.
        const [sealWithBlocker, cancelRace] = yield* Effect.all(
          [
            updates.sealCut(winningKey).pipe(Effect.result),
            updates.cancel(winningKey).pipe(Effect.result),
          ],
          { concurrency: "unbounded" },
        );
        assert.equal(sealWithBlocker._tag, "Failure");
        assert.equal(cancelRace._tag, "Success");
        assert.equal((yield* updates.read(winningKey)).status, "cancelled");

        // Stale sealCut against an expired draining attempt defers it and fails cleanly.
        const expiryKey = { ...attempt, updateId: "fixture-update-stale-seal-expiry" };
        yield* updates.begin({ ...expiryKey, packageId });
        yield* runtime.sql`
          UPDATE mesura_stable_update_attempts
          SET deadline_at = '1970-01-01T00:00:00.000Z'
          WHERE environment_id = ${expiryKey.environmentId} AND update_id = ${expiryKey.updateId}
        `;
        assert.equal((yield* updates.sealCut(expiryKey).pipe(Effect.result))._tag, "Failure");
        assert.equal((yield* updates.read(expiryKey)).status, "deferred");
      }).pipe(Effect.provide(nodeLayer)),
  );

  it.effect(
    "default sealCut ownership never lets one exited PID certify an unregistered session while keeping the known session recoverable",
    () =>
      Effect.gen(function* () {
        const database = yield* makeDatabase;
        const known = Thread.ref("su-default-own-known");
        const unregistered = Thread.ref("su-default-own-unregistered");
        const unregisteredRunId = yield* Effect.scoped(
          Effect.gen(function* () {
            let knownSessionId: ProviderSessionId | undefined;
            const before = yield* makeRuntime(database, "default-own-before", {
              providerProcesses: {
                hasOtherLiveOwner: false,
                snapshot: () => ({
                  owner: previousOwner,
                  processes:
                    knownSessionId === undefined
                      ? []
                      : [{ process: previousProcess, sessionIds: [knownSessionId] }],
                }),
                observeProcess: () => Effect.succeed("unknown" as const),
              },
            });
            const knownTurn = yield* before.start(known);
            knownSessionId = knownTurn.providerSessionId;
            const unregisteredTurn = yield* before.start(unregistered);
            assert.notEqual(knownTurn.providerSessionId, unregisteredTurn.providerSessionId);
            yield* before.emit(Provider.turnRunning(known));
            yield* before.emit(Provider.turnRunning(unregistered));
            yield* before.recovery.stableUpdates.begin(beginInput);
            // Omit explicit processes so sealCut uses default ProviderProcesses session ownership.
            yield* before.recovery.stableUpdates.sealCut(attempt);
            yield* before.recovery.prepareForShutdown;
            yield* before.recovery.reconcile("shutdown");
            return unregisteredTurn.runId;
          }),
        );

        const after = yield* makeRuntime(database, "default-own-after", {
          providerProcesses: {
            hasOtherLiveOwner: false,
            observeProcess: (pid) =>
              Effect.succeed(
                pid === previousOwner.pid || pid === previousProcess.pid
                  ? ("exited" as const)
                  : ("unknown" as const),
              ),
          },
        });
        yield* after.recovery.recover;
        yield* after.worker.drain();

        // The unregistered session must NOT resume based on the first session's exited PID.
        assert.lengthOf(
          after.providerCalls.filter(
            (call) => call.op === "startTurn" && call.threadId === unregistered,
          ),
          0,
        );
        assert.equal(
          (yield* after
            .send(Thread.send(unregistered, "Must remain blocked without ownership"))
            .pipe(Effect.result))._tag,
          "Failure",
        );
        assert.equal(
          (yield* after.recovery.stableUpdates
            .retryTurn(attempt, { threadId: unregistered, originalRunId: unregisteredRunId })
            .pipe(Effect.result))._tag,
          "Failure",
        );

        // The registered session remains independently recoverable.
        assert.lengthOf(
          after.providerCalls.filter((call) => call.op === "startTurn" && call.threadId === known),
          1,
        );
        yield* after.emit(Provider.turnRunning(known));
        const inventory = yield* after.recovery.stableUpdates.read(attempt);
        assert.equal(inventory.turns.find((entry) => entry.threadId === known)?.outcome, "resumed");
        assert.equal(
          inventory.turns.find((entry) => entry.threadId === unregistered)?.outcome,
          "pending",
        );
      }).pipe(Effect.provide(nodeLayer)),
  );

  it.effect(
    "shared Codex threads recover together on confirmed exit and block together when exit is unknown via default ownership",
    () =>
      Effect.gen(function* () {
        const runScenario = (processObservation: "exited" | "unknown") =>
          Effect.gen(function* () {
            const database = yield* makeDatabase;
            const first = Thread.ref(`su-shared-default-1-${processObservation}`);
            const second = Thread.ref(`su-shared-default-2-${processObservation}`);
            yield* Effect.scoped(
              Effect.gen(function* () {
                let sharedSessionId: ProviderSessionId | undefined;
                const before = yield* makeRuntime(
                  database,
                  `shared-default-before-${processObservation}`,
                  {
                    sharedSession: true,
                    providerProcesses: {
                      hasOtherLiveOwner: false,
                      snapshot: () => ({
                        owner: previousOwner,
                        processes:
                          sharedSessionId === undefined
                            ? []
                            : [{ process: previousProcess, sessionIds: [sharedSessionId] }],
                      }),
                      observeProcess: () => Effect.succeed("unknown" as const),
                    },
                  },
                );
                const t1 = yield* before.start(first);
                const t2 = yield* before.start(second);
                assert.equal(t1.providerSessionId, t2.providerSessionId);
                sharedSessionId = t1.providerSessionId;
                yield* before.emit(Provider.turnRunning(first));
                yield* before.emit(Provider.turnRunning(second));
                yield* before.recovery.stableUpdates.begin(beginInput);
                yield* before.recovery.stableUpdates.sealCut(attempt);
                yield* before.recovery.prepareForShutdown;
                yield* before.recovery.reconcile("shutdown");
              }),
            );

            const after = yield* makeRuntime(
              database,
              `shared-default-after-${processObservation}`,
              {
                sharedSession: true,
                providerProcesses: {
                  hasOtherLiveOwner: false,
                  observeProcess: (pid) =>
                    Effect.succeed(
                      pid === previousOwner.pid ? ("exited" as const) : processObservation,
                    ),
                },
              },
            );
            yield* after.recovery.recover;
            yield* after.worker.drain();
            return { after, first, second };
          });

        const confirmed = yield* runScenario("exited");
        assert.lengthOf(
          confirmed.after.providerCalls.filter(
            (call) => call.op === "startTurn" && call.threadId === confirmed.first,
          ),
          1,
        );
        assert.lengthOf(
          confirmed.after.providerCalls.filter(
            (call) => call.op === "startTurn" && call.threadId === confirmed.second,
          ),
          1,
        );
        yield* confirmed.after.emit(Provider.turnRunning(confirmed.first));
        yield* confirmed.after.emit(Provider.turnRunning(confirmed.second));
        const confirmedInventory = yield* confirmed.after.recovery.stableUpdates.read(attempt);
        assert.deepEqual(
          confirmedInventory.turns.map((entry) => entry.outcome),
          ["resumed", "resumed"],
        );

        const unknown = yield* runScenario("unknown");
        assert.lengthOf(
          unknown.after.providerCalls.filter((call) => call.op === "startTurn"),
          0,
        );
        for (const blocked of [unknown.first, unknown.second]) {
          assert.equal(
            (yield* unknown.after
              .send(Thread.send(blocked, "Shared session must remain blocked"))
              .pipe(Effect.result))._tag,
            "Failure",
          );
        }
      }).pipe(Effect.provide(nodeLayer)),
  );

  it.effect(
    "holds accepted-but-undispatched work across begin and sealCut, records it in inventory, and delivers original text once on recovery and ordinary startup",
    () =>
      Effect.gen(function* () {
        // 1. Same-runtime probe path: accepted before begin, sealed, drained during cut, then recovered.
        const probeDb = yield* makeDatabase;
        const probeThread = Thread.ref("su-accepted-undispatched-probe");
        const acceptedText = "Accepted before cut; provider delivery is still pending";
        const probeRuntime = yield* makeRuntime(probeDb, "undispatched-probe", {
          providerProcesses: {
            hasOtherLiveOwner: false,
            observeProcess: () => Effect.succeed("unknown" as const),
          },
        });
        yield* probeRuntime.send(Thread.create(probeThread));
        yield* probeRuntime.send(Thread.send(probeThread, acceptedText));
        const originalRunId = (yield* probeRuntime.projection(probeThread)).runs[0]?.id;
        assert.isDefined(originalRunId);

        const probeUpdates = probeRuntime.recovery.stableUpdates;
        yield* probeUpdates.begin(beginInput);
        yield* probeUpdates.sealCut(attempt);

        const sealedInventory = yield* probeUpdates.read(attempt);
        assert.deepEqual(sealedInventory.turns, [
          { threadId: probeThread, originalRunId, outcome: "pending" },
        ]);

        // Draining during the sealed cut must make zero provider starts and must not consume retries or spin.
        const cutDrained = yield* probeRuntime.worker.drain();
        assert.equal(cutDrained, 0);
        assert.lengthOf(
          probeRuntime.providerCalls.filter((call) => call.op === "startTurn"),
          0,
        );
        assert.isTrue(Option.isNone(yield* probeRuntime.worker.nextClaimableAt()));
        const heldRows = yield* probeRuntime.sql<{
          readonly status: string;
          readonly attempt_count: number;
        }>`
          SELECT status, attempt_count
          FROM orchestration_v2_effect_outbox
          WHERE thread_id = ${probeThread} AND effect_type = 'provider-turn.start'
        `;
        assert.deepEqual(heldRows, [{ status: "pending", attempt_count: 0 }]);

        // Recovery delivers the original message once on the original run with no continuation prompt.
        yield* probeUpdates.recover(attempt, allExited);
        yield* probeRuntime.worker.drain();
        const probeStarts = probeRuntime.providerCalls.filter((call) => call.op === "startTurn");
        assert.lengthOf(probeStarts, 1);
        assert.equal(probeStarts[0]?.threadId, probeThread);
        assert.equal(probeStarts[0]?.runId, originalRunId);
        assert.equal(probeStarts[0]?.text, acceptedText);
        assert.equal(
          (yield* probeUpdates.read(attempt)).turns.find((entry) => entry.threadId === probeThread)
            ?.outcome,
          "pending",
        );

        // Actual provider activity moves outcome to resumed, and stop moves it to stopped.
        yield* probeRuntime.emit(Provider.turnRunning(probeThread));
        assert.deepEqual((yield* probeUpdates.read(attempt)).turns, [
          { threadId: probeThread, originalRunId, outcome: "resumed" },
        ]);
        yield* probeRuntime.stopAndConfirm(probeThread);
        assert.deepEqual((yield* probeUpdates.read(attempt)).turns, [
          { threadId: probeThread, originalRunId, outcome: "stopped" },
        ]);

        // 2. Ordinary startup in a new runtime from the same SQLite file, including a second restart before drain.
        const restartDb = yield* makeDatabase;
        const restartThread = Thread.ref("su-accepted-undispatched-startup");
        const restartRunId = yield* Effect.scoped(
          Effect.gen(function* () {
            const before = yield* makeRuntime(restartDb, "undispatched-before", {
              providerProcesses: {
                hasOtherLiveOwner: false,
                observeProcess: () => Effect.succeed("unknown" as const),
              },
            });
            yield* before.send(Thread.create(restartThread));
            yield* before.send(Thread.send(restartThread, acceptedText));
            const runId = (yield* before.projection(restartThread)).runs[0]?.id;
            assert.isDefined(runId);
            yield* before.recovery.stableUpdates.begin(beginInput);
            yield* before.recovery.stableUpdates.sealCut(attempt);
            yield* before.worker.drain();
            assert.lengthOf(
              before.providerCalls.filter((call) => call.op === "startTurn"),
              0,
            );
            yield* before.recovery.prepareForShutdown;
            yield* before.recovery.reconcile("shutdown");
            return runId;
          }),
        );

        // Second restart happens right after startup recovery commits, before worker drains.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const firstRestart = yield* makeRuntime(restartDb, "undispatched-restart-1", {
              providerProcesses: {
                hasOtherLiveOwner: false,
                observeProcess: () => Effect.succeed("unknown" as const),
              },
            });
            yield* firstRestart.recovery.recover;
            assert.lengthOf(
              firstRestart.providerCalls.filter((call) => call.op === "startTurn"),
              0,
            );
          }),
        );

        const secondRestart = yield* makeRuntime(restartDb, "undispatched-restart-2", {
          providerProcesses: {
            hasOtherLiveOwner: false,
            observeProcess: () => Effect.succeed("unknown" as const),
          },
        });
        yield* secondRestart.recovery.recover;
        yield* secondRestart.worker.drain();
        const restartStarts = secondRestart.providerCalls.filter((call) => call.op === "startTurn");
        assert.lengthOf(restartStarts, 1);
        assert.equal(restartStarts[0]?.threadId, restartThread);
        assert.equal(restartStarts[0]?.runId, restartRunId);
        assert.equal(restartStarts[0]?.text, acceptedText);
        assert.lengthOf((yield* secondRestart.projection(restartThread)).runs, 1);
        yield* secondRestart.emit(Provider.turnRunning(restartThread));
        yield* secondRestart.emit(Provider.turnCompleted(restartThread));
        assert.deepEqual((yield* secondRestart.recovery.stableUpdates.read(attempt)).turns, [
          { threadId: restartThread, originalRunId: restartRunId, outcome: "completed" },
        ]);
      }).pipe(Effect.provide(nodeLayer)),
  );

  it.effect(
    "held provider-turn.start progresses on cancel and five-minute deferral without a new message and never blocks stop",
    () =>
      Effect.gen(function* () {
        // 1. Cancel reopens admission and held work progresses on drain without a new message.
        const cancelDb = yield* makeDatabase;
        const cancelThread = Thread.ref("su-held-cancel");
        const cancelText = "Accepted before draining; cancelled before cut";
        const cancelRt = yield* makeRuntime(cancelDb, "held-cancel");
        yield* cancelRt.send(Thread.create(cancelThread));
        yield* cancelRt.send(Thread.send(cancelThread, cancelText));
        yield* cancelRt.recovery.stableUpdates.begin(beginInput);
        assert.equal(yield* cancelRt.worker.drain(), 0);
        const nextDuringDrain = yield* cancelRt.worker.nextClaimableAt();
        assert(Option.isSome(nextDuringDrain));
        assert.isAbove(
          DateTime.toEpochMillis(nextDuringDrain.value),
          DateTime.toEpochMillis(yield* DateTime.now),
        );
        yield* cancelRt.recovery.stableUpdates.cancel(attempt);
        yield* cancelRt.worker.drain();
        const cancelStarts = cancelRt.providerCalls.filter((call) => call.op === "startTurn");
        assert.lengthOf(cancelStarts, 1);
        assert.equal(cancelStarts[0]?.text, cancelText);

        // 2. Five-minute deferral reopens admission and held work progresses on drain without a new message.
        const deferDb = yield* makeDatabase;
        const blockerThread = Thread.ref("su-held-defer-blocker");
        const deferThread = Thread.ref("su-held-defer-pending");
        const deferText = "Accepted before draining; deferred at five minutes";
        const deferRt = yield* makeRuntime(deferDb, "held-defer");
        yield* deferRt.start(blockerThread);
        yield* deferRt.emit(Provider.turnRunning(blockerThread));
        yield* deferRt.emit(Provider.approvalRequest(blockerThread, { id: "su-held-defer-appr" }));
        yield* deferRt.send(Thread.create(deferThread));
        yield* deferRt.send(Thread.send(deferThread, deferText));
        yield* deferRt.recovery.stableUpdates.begin(beginInput);
        yield* TestClock.adjust("299 seconds");
        assert.equal(yield* deferRt.worker.drain(), 0);
        assert.lengthOf(
          deferRt.providerCalls.filter(
            (call) => call.op === "startTurn" && call.threadId === deferThread,
          ),
          0,
        );
        yield* TestClock.adjust("1 second");
        yield* deferRt.worker.drain();
        const deferStarts = deferRt.providerCalls.filter(
          (call) => call.op === "startTurn" && call.threadId === deferThread,
        );
        assert.lengthOf(deferStarts, 1);
        assert.equal(deferStarts[0]?.text, deferText);

        // 3. Stop is never blocked by a held provider-turn.start and stays stopped through recovery.
        const stopDb = yield* makeDatabase;
        const stopThread = Thread.ref("su-held-stop");
        const stopRt = yield* makeRuntime(stopDb, "held-stop");
        yield* stopRt.send(Thread.create(stopThread));
        yield* stopRt.send(Thread.send(stopThread, "Stop me while held"));
        const stopRunId = (yield* stopRt.projection(stopThread)).runs[0]?.id;
        assert.isDefined(stopRunId);
        yield* stopRt.recovery.stableUpdates.begin(beginInput);
        yield* stopRt.send(Thread.stop(stopThread));
        yield* stopRt.worker.drain();
        yield* stopRt.recovery.stableUpdates.sealCut(attempt);
        assert.deepEqual((yield* stopRt.recovery.stableUpdates.read(attempt)).turns, [
          { threadId: stopThread, originalRunId: stopRunId, outcome: "stopped" },
        ]);
        yield* stopRt.recovery.stableUpdates.recover(attempt, allExited);
        yield* stopRt.worker.drain();
        assert.lengthOf(
          stopRt.providerCalls.filter((call) => call.op === "startTurn"),
          0,
        );
      }).pipe(Effect.provide(nodeLayer)),
  );

  it.effect(
    "blocks sealCut while an already-claimed provider-turn.start is in flight and rejects thread.create with initialMessage during cut",
    () =>
      Effect.gen(function* () {
        const database = yield* makeDatabase;
        const inflightThread = Thread.ref("su-inflight-start");
        const newThread = Thread.ref("su-create-with-initial");
        const enteredStart = yield* Deferred.make<void>();
        const releaseStart = yield* Deferred.make<void>();
        const runtime = yield* makeRuntime(database, "inflight-race", {
          onStartTurn: (view) =>
            view.threadId === inflightThread
              ? Deferred.succeed(enteredStart, undefined).pipe(
                  Effect.andThen(Deferred.await(releaseStart)),
                )
              : Effect.void,
        });
        yield* runtime.send(Thread.create(inflightThread));
        yield* runtime.send(Thread.send(inflightThread, "Already claimed before begin"));
        const drainFiber = yield* Effect.forkChild(runtime.worker.drain());
        yield* Deferred.await(enteredStart);

        const updates = runtime.recovery.stableUpdates;
        yield* updates.begin(beginInput);
        // thread.create carrying an initialMessage must be rejected during closed admission.
        const createWithInitial = yield* runtime.orchestrator
          .dispatch({
            type: "thread.create",
            commandId: runtime.commands.nextCommandId("create-with-initial"),
            threadId: newThread,
            projectId,
            title: "Blocked initial message",
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            createdBy: "user",
            creationSource: "web",
            initialMessage: {
              messageId: runtime.commands.nextMessageId("initial"),
              text: "Should not start during cut",
              attachments: [],
            },
          })
          .pipe(Effect.result);
        assert(createWithInitial._tag === "Failure");
        assert.include(
          String(
            "cause" in createWithInitial.failure
              ? createWithInitial.failure.cause
              : createWithInitial.failure,
          ),
          "stable update cut",
        );

        // sealCut must refuse while the already-claimed provider-turn.start is still running.
        assert.equal((yield* updates.sealCut(attempt, []).pipe(Effect.result))._tag, "Failure");
        assert.includeDeepMembers(
          [...(yield* updates.read(attempt)).blockers],
          [{ kind: "uncertain-operation", threadId: inflightThread }],
        );

        // Once the in-flight start finishes and the turn is running, sealCut sees its real session.
        yield* Deferred.succeed(releaseStart, undefined);
        yield* Fiber.join(drainFiber);
        yield* runtime.emit(Provider.turnRunning(inflightThread));
        const startedTurn = runtime.turns.get(inflightThread);
        assert.isDefined(startedTurn);
        yield* updates.sealCut(attempt, [
          {
            owner: previousOwner,
            process: previousProcess,
            sessionIds: [startedTurn.providerSessionId],
          },
        ]);
        const sealed = yield* updates.read(attempt);
        assert.equal(sealed.status, "cut");
        assert.deepEqual(sealed.turns, [
          { threadId: inflightThread, originalRunId: startedTurn.runId, outcome: "pending" },
        ]);
      }).pipe(Effect.provide(nodeLayer)),
  );

  it.effect(
    "blocks both started and unstarted recovery turns fail-closed when host slice cleanup is unconfirmed",
    () =>
      Effect.gen(function* () {
        const database = yield* makeDatabase;
        const startedThread = Thread.ref("su-slice-unconfirmed-started");
        const unstartedThread = Thread.ref("su-slice-unconfirmed-unstarted");
        const { startedRunId, unstartedRunId } = yield* Effect.scoped(
          Effect.gen(function* () {
            const before = yield* makeRuntime(database, "slice-unconfirmed-before");
            const turn = yield* before.start(startedThread);
            yield* before.emit(Provider.turnRunning(startedThread));
            yield* before.send(Thread.create(unstartedThread));
            const unstarted = yield* before.send(
              Thread.send(unstartedThread, "Accepted unstarted before slice failure"),
            );
            const unstartedRun = unstarted.storedEvents.find(
              ({ event }) => event.type === "run.created",
            );
            assert(unstartedRun?.event.type === "run.created");
            yield* before.recovery.stableUpdates.begin(beginInput);
            yield* before.recovery.stableUpdates.sealCut(attempt, [
              {
                owner: previousOwner,
                process: previousProcess,
                sessionIds: [turn.providerSessionId],
              },
            ]);
            yield* before.recovery.prepareForShutdown;
            yield* before.recovery.reconcile("shutdown");
            return { startedRunId: turn.runId, unstartedRunId: unstartedRun.event.payload.id };
          }),
        );

        const after = yield* makeRuntime(database, "slice-unconfirmed-after", {
          providerProcesses: {
            hasOtherLiveOwner: false,
            sliceCleanupUnconfirmed: true,
            observeProcess: () => Effect.succeed("exited" as const),
          },
        });
        yield* after.recovery.recover;
        yield* after.worker.drain();

        assert.lengthOf(
          after.providerCalls.filter((call) => call.op === "startTurn"),
          0,
          "unconfirmed host slice cleanup must block both started and unstarted recovery turns",
        );
        for (const [threadId, originalRunId] of [
          [startedThread, startedRunId],
          [unstartedThread, unstartedRunId],
        ] as const) {
          assert.equal(
            (yield* after.send(Thread.send(threadId, "Blocked by slice")).pipe(Effect.result))._tag,
            "Failure",
          );
          assert.equal(
            (yield* after.recovery.stableUpdates
              .retryTurn(attempt, { threadId, originalRunId })
              .pipe(Effect.result))._tag,
            "Failure",
          );
        }
        const blockedReasons = yield* after.sql<{
          readonly thread_id: string;
          readonly reason: string;
        }>`
          SELECT thread_id, reason
          FROM mesura_stable_update_blocked_threads
          WHERE thread_id IN (${startedThread}, ${unstartedThread})
          ORDER BY thread_id ASC
        `;
        assert.sameDeepMembers(
          [...blockedReasons],
          [
            { thread_id: startedThread, reason: "slice-cleanup-unconfirmed" },
            { thread_id: unstartedThread, reason: "slice-cleanup-unconfirmed" },
          ],
        );
      }).pipe(Effect.provide(nodeLayer)),
  );

  describe.runIf(HostProcess.Platform.defaultValue() === "linux")(
    "Linux process observation",
    () => {
      it.live("observes a fixture child process identity while running and exited after stop", () =>
        Effect.scoped(
          Effect.gen(function* () {
            const ready = yield* Deferred.make<void>();
            const exited = yield* Deferred.make<void>();
            const child = yield* Effect.acquireRelease(
              Effect.sync(() => {
                const spawned = NodeChildProcess.spawn(
                  process.execPath,
                  ["-e", 'process.stdin.resume(); process.send("ready");'],
                  { stdio: ["pipe", "ignore", "ignore", "ipc"] },
                );
                spawned.once("message", () => Deferred.doneUnsafe(ready, Effect.void));
                spawned.once("error", (error) => Deferred.doneUnsafe(ready, Effect.die(error)));
                spawned.once("exit", () => Deferred.doneUnsafe(exited, Effect.void));
                return spawned;
              }),
              (spawned) =>
                Effect.sync(() => spawned.kill("SIGKILL")).pipe(
                  Effect.andThen(Deferred.await(exited)),
                ),
            );
            yield* Deferred.await(ready);
            const pid = child.pid;
            assert.isDefined(pid);
            const boot = NodeFS.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
            const expected =
              AcpSessionRuntime.makePosixProcessTreeController("linux").identity(pid);
            assert.isDefined(expected);

            assert.deepEqual(ProviderProcesses.observeLinuxProcess(pid, boot), {
              pid,
              startTime: `${boot}:${expected.startTime}`,
            });
            assert.equal(ProviderProcesses.observeLinuxProcess(-1, boot), "unknown");

            child.kill("SIGKILL");
            yield* Deferred.await(exited);
            assert.equal(ProviderProcesses.observeLinuxProcess(pid, boot), "exited");
          }),
        ),
      );
    },
  );
});
