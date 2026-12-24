// Server entry points: OrchestratorV2.dispatch, ScheduledTaskService and ProviderRuntimeRecoveryService.
import { assert, it } from "@effect/vitest";
import {
  IsoDateTime,
  type RunId,
  ScheduledTaskId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as ThreadLaunch from "../src/orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../src/orchestration-v2/ThreadManagementService.ts";
import * as ManagedPolicy from "../src/policy/ManagedPolicy.ts";
import * as ManagedProjectFolders from "../src/project/ManagedProjectFolders.ts";
import * as ScheduledTasks from "../src/scheduledTasks/ScheduledTaskService.ts";
import * as Scheduler from "../src/scheduling/Scheduler.ts";
import * as SecretRequests from "../src/secrets/SecretRequests.ts";
import { Provider, Thread } from "../testkit/story/Story.ts";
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
  updateLifecycle,
} from "../testkit/story/StableUpdate.testkit.ts";

const beginInput = { ...attempt, packageId };
type Runtime = Effect.Success<ReturnType<typeof makeRuntime>>;

const makeSchedule = Effect.fn("StableUpdateFence.makeSchedule")(function* (
  runtime: Runtime,
  threadId: ThreadId,
) {
  const due = yield* Ref.make<Effect.Effect<void> | undefined>(undefined);
  const unimplemented = (name: string): Effect.Effect<never> =>
    Effect.die(new Error(`Unexpected call to ${name} in stable update schedule fixture`));
  const threadLaunchLayer = Layer.succeed(ThreadLaunch.ThreadLaunchService, {
    launch: Effect.fn("StableUpdateFence.ThreadLaunch.launch")(() =>
      unimplemented("ThreadLaunch.launch"),
    ),
    checkWorktreeBase: Effect.fn("StableUpdateFence.ThreadLaunch.checkWorktreeBase")(
      () => Effect.void,
    ),
    isNonGitProject: Effect.fn("StableUpdateFence.ThreadLaunch.isNonGitProject")(() =>
      Effect.succeed(false),
    ),
    childWorktreeRepositories: Effect.fn(
      "StableUpdateFence.ThreadLaunch.childWorktreeRepositories",
    )(() => Effect.undefined),
    resolveClientWorkspaceStrategy: Effect.fn(
      "StableUpdateFence.ThreadLaunch.resolveClientWorkspaceStrategy",
    )((input) => Effect.succeed(input.workspaceStrategy)),
    retryPreparation: Effect.fn("StableUpdateFence.ThreadLaunch.retryPreparation")(() =>
      unimplemented("ThreadLaunch.retryPreparation"),
    ),
    prepareRun: Effect.fn("StableUpdateFence.ThreadLaunch.prepareRun")(() => Effect.void),
  });
  const managedFoldersLayer = Layer.succeed(ManagedProjectFolders.ManagedProjectFolders, {
    scratchRoot: Effect.succeedNone,
    settledScratchRoot: Effect.succeedNone,
    ensureScratchProject: unimplemented("ManagedProjectFolders.ensureScratchProject"),
    isScratchProject: Effect.fn("StableUpdateFence.ManagedProjectFolders.isScratchProject")(() =>
      Effect.succeed(false),
    ),
    folderForThread: Effect.fn("StableUpdateFence.ManagedProjectFolders.folderForThread")(
      () => Effect.succeedNone,
    ),
    namedProjectsRoot: "/stable-update-fixture",
    createNamedProject: Effect.fn("StableUpdateFence.ManagedProjectFolders.createNamedProject")(
      () => unimplemented("ManagedProjectFolders.createNamedProject"),
    ),
  });
  const secretRequestsLayer = Layer.succeed(SecretRequests.SecretRequests, {
    answer: Effect.fn("StableUpdateFence.SecretRequests.answer")(() => Effect.void),
    savedRef: Effect.fn("StableUpdateFence.SecretRequests.savedRef")(() => Effect.succeedNone),
    consume: Effect.fn("StableUpdateFence.SecretRequests.consume")(() =>
      unimplemented("SecretRequests.consume"),
    ),
    saveToFile: Effect.fn("StableUpdateFence.SecretRequests.saveToFile")(() =>
      unimplemented("SecretRequests.saveToFile"),
    ),
    savePasted: Effect.fn("StableUpdateFence.SecretRequests.savePasted")(() =>
      unimplemented("SecretRequests.savePasted"),
    ),
  });
  const context = yield* Layer.build(
    ScheduledTasks.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          ManagedPolicy.layerTest(),
          Layer.succeed(SqlClient.SqlClient, runtime.sql),
          Layer.succeed(ThreadManagement.ThreadManagementService, runtime.threadManagement),
          threadLaunchLayer,
          managedFoldersLayer,
          secretRequestsLayer,
          Layer.succeed(Scheduler.Scheduler, {
            register: Effect.fn("Scheduler.Scheduler.register")(function* <E, R>(
              name: string,
              work: Effect.Effect<void, E, R>,
            ) {
              if (name !== "scheduled-tasks") return;
              const ctx = yield* Effect.context<R>();
              yield* Ref.set(due, work.pipe(Effect.provideContext(ctx), Effect.orDie));
            }),
          }),
          nodeLayer,
        ),
      ),
    ),
  );
  return yield* Effect.gen(function* () {
    const schedule = yield* ScheduledTasks.ScheduledTaskService;
    const { task } = yield* schedule.upsert({
      id: ScheduledTaskId.make("task:stable-update-fence"),
      title: "Check progress",
      prompt: "Scheduled progress check",
      enabled: true,
      schedule: { type: "interval", everyMs: 60_000 },
      projectId,
      threadId,
      workspaceStrategy: { type: "root" },
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
    });
    const runDue = yield* Ref.get(due);
    assert.isDefined(runDue);
    return { schedule, task, runDue };
  }).pipe(Effect.provideContext(context));
});

const providersOf = (runtime: Runtime) => [
  {
    owner: previousOwner,
    process: previousProcess,
    sessionIds: [...new Set([...runtime.turns.values()].map((turn) => turn.providerSessionId))],
  },
];

const sealCut = Effect.fn("StableUpdateFence.sealCut")(function* (runtime: Runtime) {
  yield* updateLifecycle(runtime.recovery).sealCut(attempt, providersOf(runtime));
  yield* runtime.recovery.prepareForShutdown;
  yield* runtime.recovery.reconcile("shutdown");
});

const startCalls = (runtime: Runtime, threadId: ThreadId) =>
  runtime.providerCalls.filter((call) => call.threadId === threadId && call.op === "startTurn");

const stopAndConfirmInterrupt = Effect.fn("StableUpdateFence.stopAndConfirmInterrupt")(function* (
  runtime: Runtime,
  threadId: ThreadId,
) {
  yield* runtime.send(Thread.stop(threadId));
  const drain = yield* Effect.forkChild(runtime.worker.drain());
  yield* runtime.awaitInterrupt(threadId);
  assert.includeDeepMembers(runtime.providerCalls, [{ op: "interruptTurn", threadId }]);
  yield* runtime.emit(Provider.turnInterrupted(threadId));
  yield* Fiber.join(drain);
});

it.effect(
  "stable cut rejects new client, MCP, delegated and scheduled work and keeps accepted work",
  () =>
    Effect.gen(function* () {
      const database = yield* makeDatabase;
      const parent = Thread.ref("stable-update-admission-parent");
      const finishing = Thread.ref("stable-update-admission-finishing");
      const accepted = yield* Effect.scoped(
        Effect.gen(function* () {
          const runtime = yield* makeRuntime(database, "admission-before");
          const parentTurn = yield* runtime.start(parent);
          const finishingTurn = yield* runtime.start(finishing);
          yield* runtime.emit(Provider.turnRunning(parent));
          yield* runtime.emit(Provider.turnRunning(finishing));
          yield* runtime.send(Thread.queue(parent, "Previously accepted client message"));
          yield* TestClock.adjust("1 millis");
          const { schedule, task, runDue } = yield* makeSchedule(runtime, parent);
          assert.equal((yield* schedule.runNow({ id: task.id })).threadId, parent);
          const before = yield* schedule.find(task.id);
          assert.isNotNull(before);

          const updates = updateLifecycle(runtime.recovery);
          yield* updates.begin(beginInput);
          for (const command of [
            Thread.send(parent, "New client message"),
            Thread.send(parent, "New MCP message", { createdBy: "agent", creationSource: "mcp" }),
            Thread.delegate(parent, "New delegated task"),
          ]) {
            assert.equal(
              (yield* runtime.send(command).pipe(Effect.result))._tag,
              "Failure",
              command.label,
            );
          }
          const manual = yield* schedule.runNow({ id: task.id }).pipe(Effect.result);
          if (manual._tag === "Success") assert.isNull(manual.success.threadId);
          yield* TestClock.adjust("1 minute");
          yield* runDue;
          const after = yield* schedule.find(task.id);
          assert.equal(after?.runCount, before.runCount);
          assert.equal(after?.nextRunAt, before.nextRunAt);

          yield* stopAndConfirmInterrupt(runtime, parent);
          yield* runtime.emit(Provider.turnCompleted(finishing));
          yield* sealCut(runtime);
          return { parentRunId: parentTurn.runId, finishingRunId: finishingTurn.runId };
        }),
      );
      const runtime = yield* makeRuntime(database, "admission-after");
      const updates = updateLifecycle(runtime.recovery);
      const inventory = yield* updates.read(attempt);
      assert.include(inventory, { ...attempt, packageId });
      assert.include(
        inventory.turns.find((entry) => entry.originalRunId === accepted.finishingRunId),
        {
          threadId: finishing,
          outcome: "completed",
        },
      );
      assert.include(
        inventory.turns.find((entry) => entry.originalRunId === accepted.parentRunId),
        {
          threadId: parent,
          outcome: "stopped",
        },
      );
      const projection = yield* runtime.projection(parent);
      assert.lengthOf(projection.subagents, 0);
      assert.deepEqual(
        projection.messages
          .filter((message) => message.role === "user")
          .map((message) => message.text),
        [
          `Original task on ${parent}`,
          "Previously accepted client message",
          "Scheduled progress check",
        ],
      );
      assert.deepEqual(
        projection.messages.flatMap((message) => message.scheduledTaskId ?? []),
        [ScheduledTaskId.make("task:stable-update-fence")],
      );
    }).pipe(Effect.provide(nodeLayer)),
);

it.effect(
  "stable cut defers at five minutes and cancellation reopens admission without losing blockers",
  () =>
    Effect.gen(function* () {
      const database = yield* makeDatabase;
      const approval = Thread.ref("stable-update-deadline-approval");
      const secret = Thread.ref("stable-update-deadline-secret");
      const operation = Thread.ref("stable-update-deadline-operation");
      const unrecoverable = Thread.ref("stable-update-deadline-no-resume");
      const readyForNewWork = Thread.ref("stable-update-deadline-client");
      const runtime = yield* makeRuntime(database, "deadline", { unrecoverableFor: unrecoverable });
      for (const thread of [approval, secret, operation, unrecoverable]) {
        yield* runtime.start(thread);
        yield* runtime.emit(Provider.turnRunning(thread));
      }
      yield* runtime.send(Thread.create(readyForNewWork));
      yield* runtime.emit(Provider.approvalRequest(approval, { id: "stable-update-approval" }));
      yield* runtime.emit(
        Provider.turnItem(secret, {
          id: "stable-update-secret",
          type: "secret_request",
          status: "pending",
          label: "Fixture secret",
          reason: "The synthetic provider is waiting for the user",
          secretStatus: "pending",
        }),
      );
      yield* runtime.emit(
        Provider.commandItem(operation, {
          id: "stable-update-operation",
          command: "synthetic external write",
        }),
      );

      const updates = updateLifecycle(runtime.recovery);
      const message = () => runtime.send(Thread.send(readyForNewWork, "Next client message"));
      yield* updates.begin(beginInput);
      assert.sameDeepMembers(
        (yield* updates.read(attempt)).blockers.map(({ kind, threadId }) => ({ kind, threadId })),
        [
          { kind: "approval", threadId: approval },
          { kind: "secret", threadId: secret },
          { kind: "uncertain-operation", threadId: operation },
          { kind: "unrecoverable-session", threadId: unrecoverable },
        ],
      );
      const unsafe = yield* updates.sealCut(attempt, providersOf(runtime)).pipe(Effect.result);
      assert.equal(
        unsafe._tag,
        "Failure",
        "an update with unresolved blockers cannot seal the cut",
      );
      yield* TestClock.adjust("299 seconds");
      assert.equal((yield* message().pipe(Effect.result))._tag, "Failure");
      yield* TestClock.adjust("1 second");
      yield* message();
      const deferred = yield* updates.read(attempt);
      assert.include(deferred, { packageId, status: "deferred" });
      assert.isNotEmpty(deferred.blockers);
      yield* TestClock.adjust("5 minutes");
      const stillDeferred = yield* updates.read(attempt);
      assert.include(stillDeferred, { packageId, status: "deferred" });
      assert.deepEqual(stillDeferred.blockers, deferred.blockers);

      yield* updates.begin(beginInput);
      assert.equal((yield* message().pipe(Effect.result))._tag, "Failure");
      yield* updates.cancel(attempt);
      yield* message();
      const cancelled = yield* updates.read(attempt);
      assert.include(cancelled, { packageId, status: "cancelled" });
      assert.sameDeepMembers([...cancelled.blockers], [...deferred.blockers]);
      assert.isFalse(runtime.providerCalls.some((call) => call.op === "respondToRuntimeRequest"));
    }).pipe(Effect.provide(nodeLayer)),
);

it.effect(
  "stable recovery blocks every session on a shared prior process whose exit is unknown",
  () =>
    Effect.gen(function* () {
      const database = yield* makeDatabase;
      const first = Thread.ref("stable-update-process-first");
      const second = Thread.ref("stable-update-process-second");
      const independent = Thread.ref("stable-update-process-independent");
      const independentProcess = { ...previousProcess, pid: previousProcess.pid + 1 };
      const foreignProcess = { ...independentProcess, startTime: "other-owner:reused-pid" };
      yield* Effect.scoped(
        Effect.gen(function* () {
          const runtime = yield* makeRuntime(database, "ownership-before");
          const firstTurn = yield* runtime.start(first);
          const secondTurn = yield* runtime.start(second);
          const independentTurn = yield* runtime.start(independent);
          for (const threadId of [first, second, independent]) {
            yield* runtime.emit(Provider.turnRunning(threadId));
          }
          const updates = updateLifecycle(runtime.recovery);
          yield* updates.begin(beginInput);
          yield* updates.sealCut(attempt, [
            {
              owner: previousOwner,
              process: previousProcess,
              sessionIds: [firstTurn.providerSessionId, secondTurn.providerSessionId],
            },
            {
              owner: previousOwner,
              process: independentProcess,
              sessionIds: [independentTurn.providerSessionId],
            },
          ]);
          yield* runtime.recovery.prepareForShutdown;
          yield* runtime.recovery.reconcile("shutdown");
        }),
      );
      const runtime = yield* makeRuntime(database, "ownership-after");
      const updates = updateLifecycle(runtime.recovery);
      const inspected = new Set<number>();
      yield* updates.recover(attempt, (pid) =>
        Effect.sync(() => {
          inspected.add(pid);
          if (pid === previousProcess.pid) return "unknown";
          if (pid === foreignProcess.pid) return foreignProcess;
          assert.equal(pid, previousOwner.pid);
          return "exited";
        }),
      );
      yield* runtime.worker.drain();
      assert.sameMembers(
        [...inspected],
        [previousOwner.pid, previousProcess.pid, foreignProcess.pid],
      );
      assert.lengthOf(startCalls(runtime, first), 0);
      assert.lengthOf(startCalls(runtime, second), 0);
      assert.lengthOf(startCalls(runtime, independent), 1);
      for (const blocked of [first, second]) {
        assert.equal(
          (yield* runtime
            .send(Thread.send(blocked, "Try to bypass the blocked session"))
            .pipe(Effect.result))._tag,
          "Failure",
        );
      }
      assert.sameMembers(
        (yield* updates.read(attempt)).turns
          .filter((entry) => entry.outcome === "pending")
          .map((entry) => entry.threadId),
        [first, second, independent],
        "an unconfirmed continuation is pending even if the provider start returned",
      );
    }).pipe(Effect.provide(nodeLayer)),
);

it.effect(
  "stable inventory verifies twenty original turns through two restarts and one provider failure",
  () =>
    Effect.gen(function* () {
      const database = yield* makeDatabase;
      const roots = Array.from({ length: 18 }, (_, index) =>
        Thread.ref(`stable-update-fleet-${index}`),
      );
      const failed = roots[2]!;
      const stopAfterRecovery = roots[3]!;
      const original = new Map<ThreadId, RunId>();
      yield* Effect.scoped(
        Effect.gen(function* () {
          const runtime = yield* makeRuntime(database, "fleet-original");
          for (const root of roots) {
            original.set(root, (yield* runtime.start(root)).runId);
            yield* runtime.emit(Provider.turnRunning(root));
          }
          for (const parent of roots.slice(0, 2)) {
            const result = yield* runtime.send(Thread.delegate(parent, `Delegate from ${parent}`));
            const child = result.storedEvents.find(
              ({ event }) => event.type === "subagent.updated",
            );
            assert(
              child?.event.type === "subagent.updated" &&
                child.event.payload.childThreadId !== null,
            );
            const childId = child.event.payload.childThreadId;
            yield* runtime.worker.drain();
            const accepted = runtime.turns.get(childId);
            assert.isDefined(accepted);
            original.set(childId, accepted.runId);
            yield* runtime.emit(Provider.turnRunning(childId));
          }
          yield* updateLifecycle(runtime.recovery).begin(beginInput);
          yield* sealCut(runtime);
        }),
      );
      yield* Effect.scoped(
        Effect.gen(function* () {
          const runtime = yield* makeRuntime(database, "fleet-restart-one");
          const updates = updateLifecycle(runtime.recovery);
          yield* updates.recover(attempt, allExited);
          assert.lengthOf(runtime.providerCalls, 0);
          const entries = (yield* updates.read(attempt)).turns;
          assert.lengthOf(entries, 20);
          assert.isTrue(entries.every((entry) => entry.outcome === "pending"));
          // The second restart happens after intents commit and before a worker can claim them.
        }),
      );
      const runtime = yield* makeRuntime(database, "fleet-restart-two", { failStartFor: failed });
      const updates = updateLifecycle(runtime.recovery);
      yield* updates.recover(attempt, allExited);
      yield* runtime.worker.drain();
      assert.isTrue(
        (yield* updates.read(attempt)).turns.every((entry) => entry.outcome === "pending"),
      );
      for (const [threadId, runId] of original) {
        assert.lengthOf(startCalls(runtime, threadId), 1);
        if (threadId === failed) {
          assert.isFalse(runtime.turns.has(threadId));
          continue;
        }
        const accepted = runtime.turns.get(threadId);
        assert.isDefined(accepted);
        const projection = yield* runtime.projection(threadId);
        assert.equal(
          projection.runs.find((run) => run.id === accepted.runId)?.restartContinuationOfRunId,
          runId,
        );
        yield* runtime.emit(Provider.turnRunning(threadId));
      }
      const inventory = yield* updates.read(attempt);
      assert.lengthOf(inventory.turns, 20);
      assert.deepEqual(
        new Map(inventory.turns.map((entry) => [entry.threadId, entry.originalRunId])),
        original,
      );
      for (const entry of inventory.turns) {
        assert.equal(
          entry.outcome,
          entry.threadId === failed ? "pending" : "resumed",
          entry.threadId,
        );
        if (entry.threadId !== failed)
          assert.equal(entry.continuationRunId, runtime.turns.get(entry.threadId)?.runId);
      }
      yield* stopAndConfirmInterrupt(runtime, stopAfterRecovery);
      assert.equal(
        (yield* updates.read(attempt)).turns.find((entry) => entry.threadId === stopAfterRecovery)
          ?.outcome,
        "stopped",
      );
    }).pipe(Effect.provide(nodeLayer)),
);

it.effect(
  "stable recovery never reactivates excluded turns and a targeted retry preserves other outcomes",
  () =>
    Effect.gen(function* () {
      const database = yield* makeDatabase;
      const completed = Thread.ref("stable-update-excluded-completed");
      const stopped = Thread.ref("stable-update-excluded-stopped");
      const closed = Thread.ref("stable-update-excluded-closed");
      const archived = Thread.ref("stable-update-excluded-archived");
      const snoozed = Thread.ref("stable-update-excluded-snoozed");
      const waiting = Thread.ref("stable-update-excluded-user");
      const retryable = Thread.ref("stable-update-excluded-retryable");
      const healthy = Thread.ref("stable-update-excluded-healthy");
      const excluded = [completed, stopped, closed, archived, snoozed, waiting];
      yield* Effect.scoped(
        Effect.gen(function* () {
          const runtime = yield* makeRuntime(database, "exclusions-original");
          for (const thread of [...excluded, retryable, healthy]) {
            yield* runtime.start(thread);
            yield* runtime.emit(Provider.turnRunning(thread));
          }
          const updates = updateLifecycle(runtime.recovery);
          yield* updates.begin(beginInput);
          yield* runtime.emit(Provider.turnCompleted(completed));
          yield* stopAndConfirmInterrupt(runtime, stopped);
          // Snooze while actively running (NOT completed) so exclusion alone prevents continuation.
          const now = yield* DateTime.now;
          yield* runtime.orchestrator.dispatch({
            type: "thread.snooze",
            commandId: runtime.commands.nextCommandId("snooze"),
            threadId: snoozed,
            snoozedUntil: IsoDateTime.make(DateTime.formatIso(DateTime.add(now, { hours: 1 }))),
          });
          yield* updates.sealCut(attempt, providersOf(runtime));
          // The old provider delivered a final approval and a possibly applied external operation
          // after the cut was recorded. Startup must classify the latest durable events.
          yield* runtime.emit(
            Provider.approvalRequest(waiting, { id: "stable-update-late-approval" }),
          );
          yield* runtime.emit(
            Provider.commandItem(waiting, {
              id: "stable-update-uncertain-write",
              command: "synthetic external write",
            }),
          );
          // Reconcile shutdown so closed and archived hold interrupted/cancelled (otherwise
          // continuation-eligible) turns rather than completed turns, then apply settle/archive.
          yield* runtime.recovery.prepareForShutdown;
          yield* runtime.recovery.reconcile("shutdown");
          yield* runtime.send(Thread.settle(closed));
          yield* runtime.send(Thread.archive(archived));
        }),
      );
      yield* Effect.scoped(
        Effect.gen(function* () {
          const runtime = yield* makeRuntime(database, "exclusions-failure", {
            failStartFor: retryable,
          });
          const updates = updateLifecycle(runtime.recovery);
          yield* updates.recover(attempt, allExited);
          yield* runtime.worker.drain();
          yield* runtime.emit(Provider.turnRunning(healthy));
          yield* runtime.emit(Provider.turnCompleted(healthy));
          for (const thread of excluded) assert.lengthOf(startCalls(runtime, thread), 0, thread);
          assert.isFalse(
            runtime.providerCalls.some((call) => call.op === "respondToRuntimeRequest"),
          );
        }),
      );
      const runtime = yield* makeRuntime(database, "exclusions-retry");
      const updates = updateLifecycle(runtime.recovery);
      const before = (yield* updates.read(attempt)).turns;
      const pending = before.find((entry) => entry.threadId === retryable);
      assert.isDefined(pending);
      assert.equal(pending.outcome, "pending");
      assert.equal(before.find((entry) => entry.threadId === completed)?.outcome, "completed");
      assert.equal(before.find((entry) => entry.threadId === stopped)?.outcome, "stopped");
      assert.equal(before.find((entry) => entry.threadId === closed)?.outcome, "skipped");
      assert.equal(before.find((entry) => entry.threadId === archived)?.outcome, "skipped");
      assert.equal(before.find((entry) => entry.threadId === snoozed)?.outcome, "skipped");
      assert.equal(before.find((entry) => entry.threadId === waiting)?.outcome, "pending");
      // Targeted retry must refuse every excluded/non-retryable turn with zero provider starts.
      for (const thread of excluded) {
        const entry = before.find((candidate) => candidate.threadId === thread);
        assert.isDefined(entry, thread);
        assert.equal(
          (yield* updates.retryTurn(attempt, entry).pipe(Effect.result))._tag,
          "Failure",
          `retryTurn must refuse excluded thread ${thread}`,
        );
      }
      yield* updates.retryTurn(attempt, pending);
      yield* updates.retryTurn(attempt, pending).pipe(Effect.ignore);
      yield* runtime.worker.drain();
      assert.lengthOf(startCalls(runtime, retryable), 1);
      yield* runtime.emit(Provider.turnRunning(retryable));
      const after = (yield* updates.read(attempt)).turns;
      assert.equal(after.find((entry) => entry.threadId === retryable)?.outcome, "resumed");
      assert.sameDeepMembers(
        after.filter((entry) => entry.threadId !== retryable),
        before.filter((entry) => entry.threadId !== retryable),
      );
      assert.deepEqual(
        runtime.providerCalls
          .filter((call) => call.op === "startTurn")
          .map((call) => call.threadId),
        [retryable],
      );
    }).pipe(Effect.provide(nodeLayer)),
);

it.effect(
  "ordinary startup reopens an interrupted turn from disk with its queued follow-up held",
  () =>
    Effect.gen(function* () {
      const database = yield* makeDatabase;
      const threadId = Thread.ref("stable-update-ordinary-restart-guard");
      const originalRunId = yield* Effect.scoped(
        Effect.gen(function* () {
          const runtime = yield* makeRuntime(database, "ordinary-before");
          const original = yield* runtime.start(threadId);
          yield* runtime.emit(Provider.turnRunning(threadId));
          yield* runtime.send(Thread.queue(threadId, "Hold this follow-up"));
          yield* runtime.recovery.prepareForShutdown;
          yield* runtime.recovery.reconcile("shutdown");
          return original.runId;
        }),
      );

      const runtime = yield* makeRuntime(database, "ordinary-after");
      yield* runtime.recovery.recover;
      yield* runtime.worker.drain();
      yield* runtime.emit(Provider.turnRunning(threadId));
      yield* runtime.emit(Provider.turnCompleted(threadId));
      const { runs } = yield* runtime.projection(threadId);
      assert.sameMembers(
        runs.map((run) => run.status),
        ["cancelled", "queued", "completed"],
      );
      assert.equal(
        runs.find((run) => run.status === "completed")?.restartContinuationOfRunId,
        originalRunId,
      );
      assert.isTrue(runs.find((run) => run.status === "queued")?.queueHeld);
    }).pipe(Effect.provide(nodeLayer)),
);
