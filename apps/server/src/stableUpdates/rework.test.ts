// Focused rework regression tests for stable-update Phase 1 review findings.
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  IsoDateTime,
  MessageId,
  ProviderDriverKind,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  type RunId,
  ScheduledTaskId,
  type ThreadId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Quiescence from "@t3tools/shared/Quiescence";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { FetchHttpClient } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";
import { vi } from "vite-plus/test";

import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../config.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as McpSessionRegistryTestkit from "../mcp/McpSessionRegistry.testkit.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import { layerNoTaskFolders } from "../orchestration-v2/ProviderTurnStartService.testkit.ts";
import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as Calls from "../orchestration-v2/story/Calls.ts";
import { Provider, Thread } from "../orchestration-v2/story/Story.ts";
import * as StubAdapter from "../orchestration-v2/story/StubAdapter.ts";
import {
  allExited,
  attempt,
  makeDatabase,
  makeDatabaseWithPath,
  makeRuntime,
  modelSelection,
  nodeLayer,
  packageId,
  previousOwner,
  previousProcess,
  projectId,
} from "../orchestration-v2/story/StableUpdate.testkit.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as ModelManifest from "../provider/ModelManifest.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ScheduledTasks from "../scheduledTasks/ScheduledTaskService.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as Admission from "./admission.ts";
import * as OriginalRunDelivery from "./originalRunDelivery.ts";

const beginInput = { ...attempt, packageId };

const readDeliveryIntentsFromSeparateConnection = (dbPath: string, runId: RunId) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql<{ readonly run_id: string; readonly status: string }>`
      SELECT run_id, status
      FROM mesura_stable_update_delivery_intents
      WHERE run_id = ${runId}
      ORDER BY attempt_id ASC
    `;
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath, readonly: true })));

describe("Stable update rework Group 1: start eligibility, ownership, delivery state", () => {
  it.effect(
    "P1-4 allows accepted workspace preparation to release during cut and never bypasses release on retry",
    () =>
      Effect.gen(function* () {
        const database = yield* makeDatabase;
        const prepThread = Thread.ref("su-p1-4-prep");
        const failedPrepThread = Thread.ref("su-p1-4-failed-prep");

        const { failedRunId } = yield* Effect.scoped(
          Effect.gen(function* () {
            const runtime = yield* makeRuntime(database, "p1-4-before");
            yield* runtime.send(Thread.create(prepThread));
            yield* runtime.send(Thread.create(failedPrepThread));

            // Accepted workspace preparation before begin().
            const prepDispatch = yield* runtime.orchestrator.dispatch({
              type: "message.dispatch",
              commandId: runtime.commands.nextCommandId("prep-dispatch"),
              threadId: prepThread,
              messageId: runtime.commands.nextMessageId("prep-msg"),
              text: "Prepare worktree then run",
              attachments: [],
              modelSelection,
              dispatchMode: {
                type: "defer_start",
                workspaceStrategy: { type: "worktree", baseRef: "main" },
              },
              createdBy: "user",
              creationSource: "web",
            });
            const prepRun = prepDispatch.storedEvents.find(
              ({ event }) => event.type === "run.created",
            );
            assert(prepRun?.event.type === "run.created");
            const prepRunId = prepRun.event.payload.id;

            const failedPrepDispatch = yield* runtime.orchestrator.dispatch({
              type: "message.dispatch",
              commandId: runtime.commands.nextCommandId("failed-prep-dispatch"),
              threadId: failedPrepThread,
              messageId: runtime.commands.nextMessageId("failed-prep-msg"),
              text: "Failed worktree setup",
              attachments: [],
              modelSelection,
              dispatchMode: {
                type: "defer_start",
                workspaceStrategy: { type: "worktree", baseRef: "main" },
              },
              createdBy: "user",
              creationSource: "web",
            });
            const failedPrepRun = failedPrepDispatch.storedEvents.find(
              ({ event }) => event.type === "run.created",
            );
            assert(failedPrepRun?.event.type === "run.created");
            const failedRunId = failedPrepRun.event.payload.id;

            const updates = runtime.recovery.stableUpdates;
            yield* updates.begin(beginInput);

            // While setup is still preparing, sealCut must be blocked.
            const blockedSeal = yield* updates.sealCut(attempt, []).pipe(Effect.result);
            assert.equal(blockedSeal._tag, "Failure");

            // Accepted setup must be allowed to complete via prepared-run.release during draining.
            const released = yield* runtime.orchestrator
              .dispatch({
                type: "prepared-run.release",
                commandId: runtime.commands.nextCommandId("prep-release"),
                threadId: prepThread,
                runId: prepRunId,
              })
              .pipe(Effect.result);
            assert.equal(
              released._tag,
              "Success",
              "prepared-run.release for already-accepted setup must succeed during draining",
            );

            // Fail the second preparing run (setup failed before release).
            yield* runtime.orchestrator.dispatch({
              type: "prepared-run.fail",
              commandId: runtime.commands.nextCommandId("prep-fail"),
              threadId: failedPrepThread,
              runId: failedRunId,
              failure: {
                class: "unknown",
                message: "Setup script exited 1",
                code: null,
                retryable: false,
              },
            });

            // Now sealCut can succeed (prepThread released to starting with held start effect; failedPrepThread failed).
            yield* updates.sealCut(attempt, []);
            yield* runtime.recovery.prepareForShutdown;
            yield* runtime.recovery.reconcile("shutdown");
            return { failedRunId };
          }),
        );

        const after = yield* makeRuntime(database, "p1-4-after");
        const updates = after.recovery.stableUpdates;
        yield* updates.recover(attempt, allExited);
        yield* after.worker.drain();

        // prepThread had a valid checkpoint scope and released properly; it delivers once.
        assert.lengthOf(
          after.providerCalls.filter(
            (call) => call.op === "startTurn" && call.threadId === prepThread,
          ),
          1,
        );
        // failedPrepThread never ran prepared-run.release; retryTurn must refuse and never start it.
        const retryResult = yield* updates
          .retryTurn(attempt, { threadId: failedPrepThread, originalRunId: failedRunId })
          .pipe(Effect.result);
        assert.equal(retryResult._tag, "Failure");
        yield* after.worker.drain();
        assert.lengthOf(
          after.providerCalls.filter(
            (call) => call.op === "startTurn" && call.threadId === failedPrepThread,
          ),
          0,
        );
      }).pipe(Effect.provide(nodeLayer)),
  );

  it.effect(
    "P1-5 missing process registration blocks idle threads sharing the same provider session",
    () =>
      Effect.gen(function* () {
        const database = yield* makeDatabase;
        const activeShared = Thread.ref("su-p1-5-active");
        const idleShared = Thread.ref("su-p1-5-idle");

        yield* Effect.scoped(
          Effect.gen(function* () {
            const before = yield* makeRuntime(database, "p1-5-before", { sharedSession: true });
            const activeTurn = yield* before.start(activeShared);
            const idleTurn = yield* before.start(idleShared);
            assert.equal(activeTurn.providerSessionId, idleTurn.providerSessionId);

            // idleShared finishes before begin(), so only activeShared enters the turn inventory.
            yield* before.emit(Provider.turnRunning(activeShared));
            yield* before.emit(Provider.turnRunning(idleShared));
            yield* before.emit(Provider.turnCompleted(idleShared));

            const updates = before.recovery.stableUpdates;
            yield* updates.begin(beginInput);
            // Omit process registration for the shared session.
            yield* updates.sealCut(attempt, []);
            yield* before.recovery.prepareForShutdown;
            yield* before.recovery.reconcile("shutdown");
          }),
        );

        const after = yield* makeRuntime(database, "p1-5-after", { sharedSession: true });
        yield* after.recovery.stableUpdates.recover(attempt, allExited);
        yield* after.worker.drain();

        // Both the inventoried active thread and the idle thread on the same session must be blocked.
        const activeSend = yield* after
          .send(Thread.send(activeShared, "Try active"))
          .pipe(Effect.result);
        assert.equal(activeSend._tag, "Failure");
        const idleSend = yield* after.send(Thread.send(idleShared, "Try idle")).pipe(Effect.result);
        assert.equal(
          idleSend._tag,
          "Failure",
          "idle thread sharing a session with missing process ownership must be blocked",
        );
      }).pipe(Effect.provide(nodeLayer)),
  );

  it.effect(
    "P1-6 never resends a prompt with uncertain delivery on second restart or retryTurn, while unclaimed starts still run once",
    () =>
      Effect.gen(function* () {
        const database = yield* makeDatabase;
        const uncertainThread = Thread.ref("su-p1-6-uncertain");
        const unclaimedThread = Thread.ref("su-p1-6-unclaimed");

        const { uncertainRunId, unclaimedRunId } = yield* Effect.scoped(
          Effect.gen(function* () {
            const before = yield* makeRuntime(database, "p1-6-before");
            yield* before.send(Thread.create(uncertainThread));
            yield* before.send(Thread.create(unclaimedThread));
            const r1 = yield* before.send(Thread.send(uncertainThread, "Side-effecting prompt"));
            const r2 = yield* before.send(Thread.send(unclaimedThread, "Unclaimed prompt"));
            const run1 = r1.storedEvents.find(({ event }) => event.type === "run.created");
            const run2 = r2.storedEvents.find(({ event }) => event.type === "run.created");
            assert(run1?.event.type === "run.created" && run2?.event.type === "run.created");

            const updates = before.recovery.stableUpdates;
            yield* updates.begin(beginInput);
            yield* updates.sealCut(attempt, []);
            yield* before.recovery.prepareForShutdown;
            yield* before.recovery.reconcile("shutdown");
            return { uncertainRunId: run1.event.payload.id, unclaimedRunId: run2.event.payload.id };
          }),
        );

        // Restart 1: provider receives uncertainThread's startTurn, but server dies before any
        // provider turn event is durably recorded. unclaimedThread is never claimed.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const deliveredUncertain = yield* Deferred.make<void>();
            const blockUnclaimed = yield* Deferred.make<void>();
            const r1 = yield* makeRuntime(database, "p1-6-restart-1", {
              onStartTurn: (view) =>
                view.threadId === uncertainThread
                  ? Deferred.succeed(deliveredUncertain, undefined).pipe(Effect.asVoid)
                  : Deferred.await(blockUnclaimed),
            });
            yield* r1.recovery.stableUpdates.recover(attempt, allExited);
            // Claim and deliver only uncertainThread by holding unclaimedThread's effect in the future.
            const futureIso = DateTime.formatIso(DateTime.add(yield* DateTime.now, { hours: 1 }));
            yield* r1.sql`
              UPDATE orchestration_v2_effect_outbox
              SET available_at = ${futureIso}
              WHERE thread_id = ${unclaimedThread} AND effect_type = 'provider-turn.start' AND status = 'pending'
            `;
            yield* r1.worker.drain();
            assert.lengthOf(
              r1.providerCalls.filter(
                (call) => call.op === "startTurn" && call.threadId === uncertainThread,
              ),
              1,
            );
            assert.lengthOf(
              r1.providerCalls.filter(
                (call) => call.op === "startTurn" && call.threadId === unclaimedThread,
              ),
              0,
            );
            // Crash before emitting Provider.turnRunning(uncertainThread)!
          }),
        );

        // Restart 2: must NOT resend uncertainThread, must keep it visibly pending, must refuse retryTurn,
        // and MUST still deliver unclaimedThread once.
        const r2 = yield* makeRuntime(database, "p1-6-restart-2");
        yield* r2.recovery.recover;
        yield* r2.worker.drain();

        assert.lengthOf(
          r2.providerCalls.filter(
            (call) => call.op === "startTurn" && call.threadId === uncertainThread,
          ),
          0,
          "prompt with uncertain delivery must not be automatically resent",
        );
        assert.lengthOf(
          r2.providerCalls.filter(
            (call) => call.op === "startTurn" && call.threadId === unclaimedThread,
          ),
          1,
          "unclaimed original prompt must still deliver once",
        );

        const inventory = yield* r2.recovery.stableUpdates.read(attempt);
        assert.equal(
          inventory.turns.find((entry) => entry.originalRunId === uncertainRunId)?.outcome,
          "pending",
          "uncertain delivery must remain visibly pending",
        );

        const retryUncertain = yield* r2.recovery.stableUpdates
          .retryTurn(attempt, { threadId: uncertainThread, originalRunId: uncertainRunId })
          .pipe(Effect.result);
        assert.equal(
          retryUncertain._tag,
          "Failure",
          "retryTurn must refuse prompt with uncertain delivery",
        );
        yield* r2.worker.drain();
        assert.lengthOf(
          r2.providerCalls.filter(
            (call) => call.op === "startTurn" && call.threadId === uncertainThread,
          ),
          0,
        );
        assert.isDefined(unclaimedRunId);
      }).pipe(Effect.provide(nodeLayer)),
  );

  it.effect(
    "P1-6 in-flight provider send writes durable sending intent visible across connections and blocks resend while keeping refusal and unclaimed controls",
    () =>
      Effect.gen(function* () {
        const database = yield* makeDatabaseWithPath;
        const inFlightThread = Thread.ref("su-p1-6-inflight");
        const refusedThread = Thread.ref("su-p1-6-refused");
        const unclaimedThread = Thread.ref("su-p1-6-unclaimed-ctrl");

        const { inFlightRunId, refusedRunId, unclaimedRunId } = yield* Effect.scoped(
          Effect.gen(function* () {
            const before = yield* makeRuntime(database.layer, "p1-6-inflight-before");
            for (const threadId of [inFlightThread, refusedThread, unclaimedThread]) {
              yield* before.send(Thread.create(threadId));
            }
            const d1 = yield* before.send(Thread.send(inFlightThread, "In-flight external prompt"));
            const d2 = yield* before.send(Thread.send(refusedThread, "Refused-before-prompt"));
            const d3 = yield* before.send(Thread.send(unclaimedThread, "Unclaimed prompt"));
            const r1 = d1.storedEvents.find(({ event }) => event.type === "run.created");
            const r2 = d2.storedEvents.find(({ event }) => event.type === "run.created");
            const r3 = d3.storedEvents.find(({ event }) => event.type === "run.created");
            assert(
              r1?.event.type === "run.created" &&
                r2?.event.type === "run.created" &&
                r3?.event.type === "run.created",
            );
            const updates = before.recovery.stableUpdates;
            yield* updates.begin(beginInput);
            yield* updates.sealCut(attempt, []);
            yield* before.recovery.prepareForShutdown;
            yield* before.recovery.reconcile("shutdown");
            return {
              inFlightRunId: r1.event.payload.id,
              refusedRunId: r2.event.payload.id,
              unclaimedRunId: r3.event.payload.id,
            };
          }),
        );

        // Restart 1:
        // - refusedThread fails with refusedBeforePrompt: true -> confirmed_refused
        // - inFlightThread reaches the provider and stalls before startTurn returns -> sending
        // - unclaimedThread is never claimed -> no delivery intent row
        yield* Effect.scoped(
          Effect.gen(function* () {
            const providerReceived = yield* Deferred.make<void>();
            const neverReturn = yield* Deferred.make<void>();
            const r1 = yield* makeRuntime(database.layer, "p1-6-inflight-r1", {
              failStartFor: refusedThread,
              onStartTurn: (view) =>
                view.threadId === inFlightThread
                  ? Deferred.succeed(providerReceived, undefined).pipe(
                      Effect.andThen(Deferred.await(neverReturn)),
                    )
                  : Effect.void,
            });
            yield* r1.recovery.stableUpdates.recover(attempt, allExited);

            // Delay inFlightThread and unclaimedThread so only refusedThread runs first.
            const now = yield* DateTime.now;
            const futureIso = DateTime.formatIso(DateTime.add(now, { hours: 1 }));
            yield* r1.sql`
              UPDATE orchestration_v2_effect_outbox
              SET available_at = ${futureIso}
              WHERE thread_id IN (${inFlightThread}, ${unclaimedThread})
                AND effect_type = 'provider-turn.start'
                AND status = 'pending'
            `;
            yield* r1.worker.drain();
            assert.deepEqual(
              yield* readDeliveryIntentsFromSeparateConnection(database.dbPath, refusedRunId),
              [{ run_id: refusedRunId, status: "confirmed_refused" }],
              "confirmed pre-prompt refusal must record confirmed_refused",
            );

            // Release only inFlightThread, start draining, and pause AFTER provider receipt,
            // BEFORE startTurn returns.
            const nowIso = DateTime.formatIso(now);
            yield* r1.sql`
              UPDATE orchestration_v2_effect_outbox
              SET available_at = ${nowIso}
              WHERE thread_id = ${inFlightThread}
                AND effect_type = 'provider-turn.start'
                AND status = 'pending'
            `;
            yield* Effect.forkScoped(r1.worker.drain());
            yield* Deferred.await(providerReceived);

            // While the provider call is still in flight, a DIFFERENT SQLite connection must
            // already see the durable 'sending' delivery intent.
            assert.deepEqual(
              yield* readDeliveryIntentsFromSeparateConnection(database.dbPath, inFlightRunId),
              [{ run_id: inFlightRunId, status: "sending" }],
              "sending intent must be durably visible from a separate connection while startTurn is in flight",
            );
            assert.deepEqual(
              yield* readDeliveryIntentsFromSeparateConnection(database.dbPath, unclaimedRunId),
              [],
              "unclaimed work must have no delivery intent row",
            );
            // Closing this scope aborts the in-flight worker before startTurn ever returns.
          }),
        );

        // Fresh runtime on the same SQLite database.
        const r2 = yield* makeRuntime(database.layer, "p1-6-inflight-r2");
        yield* r2.recovery.recover;
        yield* r2.worker.drain();

        assert.lengthOf(
          r2.providerCalls.filter(
            (call) => call.op === "startTurn" && call.threadId === inFlightThread,
          ),
          0,
          "automatic recovery must not resend a prompt whose provider call was interrupted in flight",
        );
        assert.deepEqual(
          yield* readDeliveryIntentsFromSeparateConnection(database.dbPath, inFlightRunId),
          [{ run_id: inFlightRunId, status: "sending" }],
        );
        assert.equal(
          (yield* r2.recovery.stableUpdates.read(attempt)).turns.find(
            (entry) => entry.originalRunId === inFlightRunId,
          )?.outcome,
          "pending",
          "in-flight uncertain prompt must stay visibly pending",
        );
        assert.lengthOf(
          r2.providerCalls.filter(
            (call) => call.op === "startTurn" && call.threadId === unclaimedThread,
          ),
          1,
          "unclaimed work must still deliver once on automatic recovery",
        );

        // Targeted retry must refuse the in-flight uncertain prompt with zero provider starts.
        const retryInFlight = yield* r2.recovery.stableUpdates
          .retryTurn(attempt, { threadId: inFlightThread, originalRunId: inFlightRunId })
          .pipe(Effect.result);
        assert.equal(
          retryInFlight._tag,
          "Failure",
          "targeted retryTurn must refuse a prompt left in sending state",
        );

        // Control: confirmed pre-prompt refusal IS retryable and delivers exactly once.
        yield* r2.recovery.stableUpdates.retryTurn(attempt, {
          threadId: refusedThread,
          originalRunId: refusedRunId,
        });
        yield* r2.worker.drain();
        assert.lengthOf(
          r2.providerCalls.filter(
            (call) => call.op === "startTurn" && call.threadId === inFlightThread,
          ),
          0,
        );
        assert.lengthOf(
          r2.providerCalls.filter(
            (call) => call.op === "startTurn" && call.threadId === refusedThread,
          ),
          1,
          "confirmed pre-prompt refusal must remain retryable and deliver once",
        );
      }).pipe(Effect.provide(nodeLayer)),
  );

  it.effect(
    "P1-6 production RuntimeLayer supplies the delivery intent store on the normal provider send path alongside the configured test layer",
    () =>
      Effect.gen(function* () {
        // 1. Production RuntimeLayer.layer (ProviderAdapterRegistry.layerFromProviderInstanceRegistry
        //    + ProviderTurnStartService.layer + SqlitePersistence.layerFromPath) on normal sends.
        const prodDb = yield* makeDatabaseWithPath;
        const workspaceRoot = yield* checkpointWorkspace("su-prod-delivery-intent");
        const prodAcceptedThread = Thread.ref("su-p1-6-prod-accepted");
        const prodRefusedThread = Thread.ref("su-p1-6-prod-refused");
        const prodInFlight = yield* Deferred.make<void>();
        const releaseProd = yield* Deferred.make<void>();
        const prodTurns = new Map<ThreadId, StubAdapter.StubTurn>();
        const prodCalls = Calls.make(Quiescence.makeController().tracker);
        const prodAdapter = StubAdapter.make({
          key: modelSelection.instanceId,
          config: {},
          turns: prodTurns,
          calls: {
            ...prodCalls,
            suspend: (op, view) =>
              Effect.gen(function* () {
                if (op === "startTurn" && view.threadId === prodAcceptedThread) {
                  yield* Deferred.succeed(prodInFlight, undefined);
                  yield* Deferred.await(releaseProd);
                }
                if (
                  op === "startTurn" &&
                  view.threadId === prodRefusedThread &&
                  "providerThreadId" in view &&
                  "runId" in view
                ) {
                  return yield* new ProviderAdapter.ProviderAdapterTurnStartError({
                    driver: view.driver,
                    threadId: view.threadId,
                    providerThreadId: view.providerThreadId,
                    runId: view.runId,
                    refusedBeforePrompt: true,
                    cause: "synthetic pre-prompt refusal on production layer",
                  });
                }
                return undefined;
              }),
          },
        });
        const driver = ProviderDriverKind.make("codex");
        const prodInstance = {
          instanceId: modelSelection.instanceId,
          driverKind: driver,
          continuationIdentity: { driverKind: driver, continuationKey: "codex:prod-intent-test" },
          displayName: "Synthetic Codex",
          enabled: true,
          snapshot: { getSnapshot: Effect.succeed({}) } as unknown as ProviderInstance["snapshot"],
          orchestrationAdapter: prodAdapter,
          textGeneration: {} as ProviderInstance["textGeneration"],
        } satisfies ProviderInstance;
        const unusedEnrichment = {
          repositoryIdentity: null,
          faviconPath: null,
          repositoryIdentityResolved: false,
        };
        const layerServerConfig = ServerConfig.layerTest(process.cwd(), {
          prefix: "t3-su-prod-intent-",
        });
        const layerVcsProcess = VcsProcess.layer.pipe(Layer.provide(nodeLayer));
        const layerGitVcsDriver = GitVcsDriver.layer.pipe(
          Layer.provide(layerVcsProcess),
          Layer.provide(nodeLayer),
        );
        const layerVcsDriverRegistry = VcsDriverRegistry.layer.pipe(
          Layer.provide(layerVcsProcess),
          Layer.provide(layerServerConfig),
          Layer.provide(nodeLayer),
        );
        const layerCheckpointStore = CheckpointStore.layer.pipe(
          Layer.provide(layerVcsDriverRegistry),
        );
        const layerProjectEnrichment = Layer.succeed(
          ProjectEnrichmentService.ProjectEnrichmentService,
          {
            peek: () => Effect.succeed(unusedEnrichment),
            request: () => Effect.void,
            readRepositoryIdentity: () => Effect.succeed(null),
            getAvailable: () => Effect.succeed(unusedEnrichment),
            invalidate: () => Effect.void,
            refreshRepositoryIdentity: () => Effect.void,
            subscribeChanges: Effect.never,
          },
        );
        const layerWorkspacePaths = Layer.succeed(WorkspacePaths.WorkspacePaths, {
          normalizeWorkspaceRoot: (root) => Effect.succeed(root),
          resolveRelativePathWithinRoot: ({ workspaceRoot: root, relativePath }) =>
            Effect.succeed({ absolutePath: `${root}/${relativePath}`, relativePath }),
        });
        const layerProjectService = RuntimeLayer.layerProjectService.pipe(
          Layer.provide(layerProjectEnrichment),
          Layer.provide(layerWorkspacePaths),
          Layer.provide(layerGitVcsDriver),
        );
        const layerGitWorkflow = Layer.merge(
          GitWorkflow.layerGitOnly.pipe(
            Layer.provide(layerGitVcsDriver),
            Layer.provide(layerVcsDriverRegistry),
            Layer.provide(nodeLayer),
          ),
          layerNoTaskFolders,
        );
        const layerProdRuntime = Layer.mergeAll(RuntimeLayer.layer, ProjectStore.layer).pipe(
          Layer.provide(layerGitWorkflow),
          Layer.provide(layerProjectService),
          Layer.provide(
            Layer.succeed(ProjectSetupScriptRunner.ProjectSetupScriptRunner, {
              runForThread: () => Effect.succeed({ status: "no-script" as const }),
            }),
          ),
          Layer.provide(
            Layer.succeed(SourceControlProviderRegistry.SourceControlProviderRegistry, {
              resolveLink: () => Effect.undefined,
              get: () => Effect.die("unused SourceControlProviderRegistry.get"),
              resolveHandle: () => Effect.die("unused SourceControlProviderRegistry.resolveHandle"),
              resolve: () => Effect.die("unused SourceControlProviderRegistry.resolve"),
              discover: Effect.succeed([]),
            }),
          ),
          Layer.provide(McpSessionRegistryTestkit.layer),
          Layer.provide(McpProviderSessions.layer),
          Layer.provide(prodDb.layer),
          Layer.provide(layerCheckpointStore),
          Layer.provide(layerServerConfig),
          Layer.provide(ServerSettings.layerTest({ promptSuggestionsEnabled: false })),
          Layer.provide(ModelManifest.layerTest),
          Layer.provide(
            Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
              getInstance: (instanceId) =>
                Effect.succeed(instanceId === prodInstance.instanceId ? prodInstance : undefined),
              listInstances: Effect.succeed([prodInstance]),
              listUnavailable: Effect.succeed([]),
              streamChanges: Stream.empty,
              subscribeChanges: Effect.never,
            }),
          ),
          Layer.provide(Layer.mergeAll(nodeLayer, FetchHttpClient.layer)),
        );

        yield* Effect.scoped(
          Effect.gen(function* () {
            const context = yield* Layer.build(layerProdRuntime);
            yield* Effect.gen(function* () {
              const projects = yield* ProjectStore.ProjectStoreV2;
              const orchestrator = yield* Orchestrator.OrchestratorV2;
              const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
              const nowIso = DateTime.formatIso(yield* DateTime.now);
              yield* projects.apply({
                sequence: 0,
                eventId: EventId.make("seed:su-prod-project"),
                aggregateKind: "project",
                aggregateId: projectId,
                occurredAt: nowIso,
                commandId: null,
                causationEventId: null,
                correlationId: null,
                metadata: {},
                type: "project.created",
                payload: {
                  projectId,
                  title: "Prod intent fixture",
                  workspaceRoot,
                  defaultModelSelection: modelSelection,
                  scripts: [],
                  createdAt: nowIso,
                  updatedAt: nowIso,
                },
              });

              for (const threadId of [prodAcceptedThread, prodRefusedThread]) {
                yield* orchestrator.dispatch({
                  type: "thread.create",
                  commandId: CommandId.make(`prod-create:${threadId}`),
                  createdBy: "user",
                  creationSource: "web",
                  threadId,
                  projectId,
                  title: `Prod intent ${threadId}`,
                  modelSelection,
                  runtimeMode: "full-access",
                  interactionMode: "default",
                  branch: null,
                  worktreePath: null,
                });
              }

              const acceptedDispatch = yield* orchestrator.dispatch({
                type: "message.dispatch",
                commandId: CommandId.make("prod-send-accepted"),
                threadId: prodAcceptedThread,
                messageId: MessageId.make("prod-msg-accepted"),
                text: "Normal user prompt on production layer",
                attachments: [],
                modelSelection,
                dispatchMode: { type: "start_immediately" },
                createdBy: "user",
                creationSource: "web",
              });
              const acceptedRun = acceptedDispatch.storedEvents.find(
                ({ event }) => event.type === "run.created",
              );
              assert(acceptedRun?.event.type === "run.created");
              const acceptedRunId = acceptedRun.event.payload.id;

              const drainFiber = yield* Effect.forkChild(worker.drain());
              yield* Deferred.await(prodInFlight);
              // Confirm from a separate DB connection that the production runtime recorded 'sending'
              // while the normal provider send is still in flight.
              assert.deepEqual(
                yield* readDeliveryIntentsFromSeparateConnection(prodDb.dbPath, acceptedRunId),
                [{ run_id: acceptedRunId, status: "sending" }],
                "production RuntimeLayer.layer must record durable sending intent before startTurn returns",
              );
              yield* Deferred.succeed(releaseProd, undefined);
              yield* Fiber.join(drainFiber);
              assert.deepEqual(
                yield* readDeliveryIntentsFromSeparateConnection(prodDb.dbPath, acceptedRunId),
                [{ run_id: acceptedRunId, status: "accepted" }],
                "production RuntimeLayer.layer must update delivery intent to accepted on return",
              );

              const refusedDispatch = yield* orchestrator.dispatch({
                type: "message.dispatch",
                commandId: CommandId.make("prod-send-refused"),
                threadId: prodRefusedThread,
                messageId: MessageId.make("prod-msg-refused"),
                text: "Normal prompt refused before provider read",
                attachments: [],
                modelSelection,
                dispatchMode: { type: "start_immediately" },
                createdBy: "user",
                creationSource: "web",
              });
              const refusedRun = refusedDispatch.storedEvents.find(
                ({ event }) => event.type === "run.created",
              );
              assert(refusedRun?.event.type === "run.created");
              const refusedRunId = refusedRun.event.payload.id;
              yield* worker.drain();
              assert.deepEqual(
                yield* readDeliveryIntentsFromSeparateConnection(prodDb.dbPath, refusedRunId),
                [{ run_id: refusedRunId, status: "confirmed_refused" }],
                "production RuntimeLayer.layer must record confirmed_refused on pre-prompt refusal",
              );
            }).pipe(Effect.provideContext(context));
          }),
        );

        // 2. Configured test layer (StableUpdate.testkit makeRuntime) on the same normal send path.
        const testDb = yield* makeDatabaseWithPath;
        const testAcceptedThread = Thread.ref("su-p1-6-test-accepted");
        const testRefusedThread = Thread.ref("su-p1-6-test-refused");
        const testInFlight = yield* Deferred.make<void>();
        const releaseTest = yield* Deferred.make<void>();
        const testRuntime = yield* makeRuntime(testDb.layer, "p1-6-test-layer-normal", {
          failStartFor: testRefusedThread,
          onStartTurn: (view) =>
            view.threadId === testAcceptedThread
              ? Deferred.succeed(testInFlight, undefined).pipe(
                  Effect.andThen(Deferred.await(releaseTest)),
                )
              : Effect.void,
        });
        yield* testRuntime.send(Thread.create(testAcceptedThread));
        yield* testRuntime.send(Thread.create(testRefusedThread));
        const testAccepted = yield* testRuntime.send(
          Thread.send(testAcceptedThread, "Normal user prompt on test layer"),
        );
        const testAcceptedRun = testAccepted.storedEvents.find(
          ({ event }) => event.type === "run.created",
        );
        assert(testAcceptedRun?.event.type === "run.created");
        const testDrain = yield* Effect.forkChild(testRuntime.worker.drain());
        yield* Deferred.await(testInFlight);
        assert.deepEqual(
          yield* readDeliveryIntentsFromSeparateConnection(
            testDb.dbPath,
            testAcceptedRun.event.payload.id,
          ),
          [{ run_id: testAcceptedRun.event.payload.id, status: "sending" }],
        );
        yield* Deferred.succeed(releaseTest, undefined);
        yield* Fiber.join(testDrain);
        assert.deepEqual(
          yield* readDeliveryIntentsFromSeparateConnection(
            testDb.dbPath,
            testAcceptedRun.event.payload.id,
          ),
          [{ run_id: testAcceptedRun.event.payload.id, status: "accepted" }],
        );

        const testRefused = yield* testRuntime.send(
          Thread.send(testRefusedThread, "Normal refused prompt on test layer"),
        );
        const testRefusedRun = testRefused.storedEvents.find(
          ({ event }) => event.type === "run.created",
        );
        assert(testRefusedRun?.event.type === "run.created");
        yield* testRuntime.worker.drain();
        assert.deepEqual(
          yield* readDeliveryIntentsFromSeparateConnection(
            testDb.dbPath,
            testRefusedRun.event.payload.id,
          ),
          [{ run_id: testRefusedRun.event.payload.id, status: "confirmed_refused" }],
        );
      }).pipe(Effect.provide(nodeLayer)),
  );

  it.effect(
    "P1-7 later ordinary restart after snooze expiry never revives an unstarted turn skipped during update",
    () =>
      Effect.gen(function* () {
        const database = yield* makeDatabase;
        const snoozedThread = Thread.ref("su-p1-7-snoozed");

        yield* Effect.scoped(
          Effect.gen(function* () {
            const before = yield* makeRuntime(database, "p1-7-before");
            yield* before.send(Thread.create(snoozedThread));
            yield* before.send(Thread.send(snoozedThread, "Accepted before snooze"));
            const updates = before.recovery.stableUpdates;
            yield* updates.begin(beginInput);
            const now = yield* DateTime.now;
            yield* before.orchestrator.dispatch({
              type: "thread.snooze",
              commandId: before.commands.nextCommandId("snooze"),
              threadId: snoozedThread,
              snoozedUntil: IsoDateTime.make(DateTime.formatIso(DateTime.add(now, { hours: 1 }))),
            });
            yield* updates.sealCut(attempt, []);
            yield* before.recovery.prepareForShutdown;
            yield* before.recovery.reconcile("shutdown");
          }),
        );

        // Update recovery skips the snoozed thread.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const r1 = yield* makeRuntime(database, "p1-7-update-recover");
            yield* r1.recovery.stableUpdates.recover(attempt, allExited);
            yield* r1.worker.drain();
            assert.lengthOf(
              r1.providerCalls.filter((call) => call.op === "startTurn"),
              0,
            );
            assert.equal(
              (yield* r1.recovery.stableUpdates.read(attempt)).turns[0]?.outcome,
              "skipped",
            );
          }),
        );

        // Advance past snooze expiry and perform an ordinary restart.
        yield* TestClock.adjust("2 hours");
        const r2 = yield* makeRuntime(database, "p1-7-ordinary-restart");
        yield* r2.recovery.recover;
        yield* r2.worker.drain();
        assert.lengthOf(
          r2.providerCalls.filter(
            (call) => call.op === "startTurn" && call.threadId === snoozedThread,
          ),
          0,
          "a later ordinary restart must not revive a turn skipped during update recovery",
        );
      }).pipe(Effect.provide(nodeLayer)),
  );

  it.effect(
    "P1-8 concurrent retryTurn on unstarted run is idempotent and cannot overwrite Stop",
    () =>
      Effect.gen(function* () {
        const database = yield* makeDatabase;
        const concurrentThread = Thread.ref("su-p1-8-concurrent");
        const stoppedThread = Thread.ref("su-p1-8-stopped");

        const { concurrentRunId, stoppedRunId } = yield* Effect.scoped(
          Effect.gen(function* () {
            const before = yield* makeRuntime(database, "p1-8-before");
            yield* before.send(Thread.create(concurrentThread));
            yield* before.send(Thread.create(stoppedThread));
            const r1 = yield* before.send(Thread.send(concurrentThread, "Concurrent retry task"));
            const r2 = yield* before.send(Thread.send(stoppedThread, "Stopped held task"));
            const run1 = r1.storedEvents.find(({ event }) => event.type === "run.created");
            const run2 = r2.storedEvents.find(({ event }) => event.type === "run.created");
            assert(run1?.event.type === "run.created" && run2?.event.type === "run.created");
            const updates = before.recovery.stableUpdates;
            yield* updates.begin(beginInput);
            yield* updates.sealCut(attempt, []);
            yield* before.recovery.prepareForShutdown;
            yield* before.recovery.reconcile("shutdown");
            return {
              concurrentRunId: run1.event.payload.id as RunId,
              stoppedRunId: run2.event.payload.id as RunId,
            };
          }),
        );

        // First recovery fails both with refusedBeforePrompt so both stay pending & retryable.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const r1 = yield* makeRuntime(database, "p1-8-fail-first", {
              failStartFor: concurrentThread,
            });
            yield* r1.recovery.stableUpdates.recover(attempt, allExited);
            // Cancel stoppedThread's start effect so stoppedThread stays queued/held as pending,
            // and let concurrentThread fail cleanly with refusedBeforePrompt.
            yield* r1.sql`
              UPDATE orchestration_v2_effect_outbox
              SET status = 'cancelled'
              WHERE thread_id = ${stoppedThread} AND effect_type = 'provider-turn.start'
            `;
            yield* r1.worker.drain();
          }),
        );

        const r2 = yield* makeRuntime(database, "p1-8-retry");
        const updates = r2.recovery.stableUpdates;

        // Two concurrent retryTurn calls on concurrentThread must enqueue at most one provider-turn.start.
        yield* Effect.all(
          [
            updates.retryTurn(attempt, {
              threadId: concurrentThread,
              originalRunId: concurrentRunId,
            }),
            updates.retryTurn(attempt, {
              threadId: concurrentThread,
              originalRunId: concurrentRunId,
            }),
          ],
          { concurrency: "unbounded" },
        );
        const pendingEffects = yield* r2.sql<{ readonly effect_id: string }>`
          SELECT effect_id
          FROM orchestration_v2_effect_outbox
          WHERE thread_id = ${concurrentThread}
            AND effect_type = 'provider-turn.start'
            AND status = 'pending'
        `;
        assert.lengthOf(
          pendingEffects,
          1,
          "concurrent retryTurn calls must enqueue only one deterministic provider-turn.start effect",
        );

        // Stop on stoppedThread followed by retryTurn must never overwrite Stop.
        yield* r2.send(Thread.stop(stoppedThread));
        const retryStopped = yield* updates
          .retryTurn(attempt, { threadId: stoppedThread, originalRunId: stoppedRunId })
          .pipe(Effect.result);
        assert.equal(retryStopped._tag, "Failure");
        yield* r2.worker.drain();
        assert.lengthOf(
          r2.providerCalls.filter(
            (call) => call.op === "startTurn" && call.threadId === concurrentThread,
          ),
          1,
          "two concurrent retryTurn calls must produce exactly one provider startTurn after drain",
        );
        assert.lengthOf(
          r2.providerCalls.filter(
            (call) => call.op === "startTurn" && call.threadId === stoppedThread,
          ),
          0,
        );
        assert.equal(
          (yield* updates.read(attempt)).turns.find((entry) => entry.threadId === stoppedThread)
            ?.outcome,
          "stopped",
          "stopped thread must retain durable stopped outcome",
        );
      }).pipe(Effect.provide(nodeLayer)),
  );

  it.effect(
    "P1-8 deterministic Stop vs retryTurn ordering enforces thread serialization and conditional write guard",
    () =>
      Effect.gen(function* () {
        const database = yield* makeDatabase;
        const stopFirstThread = Thread.ref("su-p1-8-order-stop-first");
        const retryFirstThread = Thread.ref("su-p1-8-order-retry-first");
        const staleWriteThread = Thread.ref("su-p1-8-stale-onlyif");

        // Prepare three originally-unstarted runs that failed with refusedBeforePrompt so each
        // retryTurn goes through deliverUnstartedOriginalRun (resetFailed: true).
        const { stopFirstRunId, retryFirstRunId, staleWriteRunId } = yield* Effect.scoped(
          Effect.gen(function* () {
            const before = yield* makeRuntime(database, "p1-8-barriers-before");
            for (const threadId of [stopFirstThread, retryFirstThread, staleWriteThread]) {
              yield* before.send(Thread.create(threadId));
            }
            const d1 = yield* before.send(Thread.send(stopFirstThread, "Stop first task"));
            const d2 = yield* before.send(Thread.send(retryFirstThread, "Retry first task"));
            const d3 = yield* before.send(Thread.send(staleWriteThread, "Stale onlyIf task"));
            const r1 = d1.storedEvents.find(({ event }) => event.type === "run.created");
            const r2 = d2.storedEvents.find(({ event }) => event.type === "run.created");
            const r3 = d3.storedEvents.find(({ event }) => event.type === "run.created");
            assert(
              r1?.event.type === "run.created" &&
                r2?.event.type === "run.created" &&
                r3?.event.type === "run.created",
            );
            const updates = before.recovery.stableUpdates;
            yield* updates.begin(beginInput);
            yield* updates.sealCut(attempt, []);
            yield* before.recovery.prepareForShutdown;
            yield* before.recovery.reconcile("shutdown");
            return {
              stopFirstRunId: r1.event.payload.id,
              retryFirstRunId: r2.event.payload.id,
              staleWriteRunId: r3.event.payload.id,
            };
          }),
        );

        // Fail all three cleanly with refusedBeforePrompt during initial recovery so each is
        // status='failed', outcome='pending', and confirmed_refused (retryable).
        yield* Effect.scoped(
          Effect.gen(function* () {
            const failRefused = (threadId: ThreadId, runId: string | undefined) =>
              Effect.fail(
                new ProviderAdapter.ProviderAdapterTurnStartError({
                  driver: ProviderDriverKind.make("codex"),
                  threadId,
                  providerThreadId: ProviderThreadId.make(`pthread:${threadId}`),
                  runId: (runId ?? "") as RunId,
                  refusedBeforePrompt: true,
                  cause: "synthetic pre-prompt refusal for barrier fixture",
                }),
              );
            const r1 = yield* makeRuntime(database, "p1-8-barriers-fail", {
              onStartTurn: (view) => failRefused(view.threadId, view.runId),
            });
            yield* r1.recovery.stableUpdates.recover(attempt, allExited);
            yield* r1.worker.drain();
          }),
        );

        // Barriers on getThreadRecords inside ThreadCommandExecutor prove both serialized orders:
        // Stop-first blocks retryTurn until Stop commits; retryTurn-first blocks Stop until retry
        // commits, then Stop commits before worker drains.
        const orderATrace: Array<string> = [];
        const stopInsideLock = yield* Deferred.make<void>();
        const releaseStop = yield* Deferred.make<void>();
        let armedOrderA = true;

        const orderBTrace: Array<string> = [];
        const retryInsideLock = yield* Deferred.make<void>();
        const releaseRetry = yield* Deferred.make<void>();
        let armedOrderB = true;

        const runtime = yield* makeRuntime(database, "p1-8-barriers-run", {
          wrapProjectionStore: (store) => ({
            ...store,
            getThreadRecords: ((threadId, fields, filter) =>
              Effect.gen(function* () {
                if (threadId === stopFirstThread && armedOrderA) {
                  armedOrderA = false;
                  orderATrace.push("stop-read-start");
                  yield* Deferred.succeed(stopInsideLock, undefined);
                  yield* Deferred.await(releaseStop);
                  orderATrace.push("stop-read-end");
                } else if (threadId === stopFirstThread) {
                  orderATrace.push("after-stop-read");
                }
                if (threadId === retryFirstThread && armedOrderB) {
                  armedOrderB = false;
                  orderBTrace.push("retry-read-start");
                  yield* Deferred.succeed(retryInsideLock, undefined);
                  yield* Deferred.await(releaseRetry);
                  orderBTrace.push("retry-read-end");
                } else if (threadId === retryFirstThread) {
                  orderBTrace.push("after-retry-read");
                }
                return yield* store.getThreadRecords(threadId, fields, filter);
              })) as typeof store.getThreadRecords,
          }),
        });
        const updates = runtime.recovery.stableUpdates;

        // Order A: Stop enters lock first; retryTurn is forked concurrently while Stop holds the lock.
        const stopAFiber = yield* Effect.forkChild(runtime.send(Thread.stop(stopFirstThread)));
        yield* Deferred.await(stopInsideLock);
        const retryAStarted = yield* Deferred.make<void>();
        const retryAFiber = yield* Effect.forkChild(
          Deferred.succeed(retryAStarted, undefined).pipe(
            Effect.andThen(
              updates
                .retryTurn(attempt, { threadId: stopFirstThread, originalRunId: stopFirstRunId })
                .pipe(Effect.result),
            ),
          ),
        );
        yield* Deferred.await(retryAStarted);
        yield* Effect.yieldNow;
        assert.deepEqual(
          orderATrace,
          ["stop-read-start"],
          "ThreadCommandExecutor must block retryTurn from reading while Stop holds the thread lock",
        );
        yield* Deferred.succeed(releaseStop, undefined);
        yield* Fiber.join(stopAFiber);
        const retryAResult = yield* Fiber.join(retryAFiber);
        assert.equal(retryAResult._tag, "Failure", "retryTurn after Stop must refuse");
        assert.equal(orderATrace[0], "stop-read-start");
        assert.equal(orderATrace[1], "stop-read-end");

        // Order B: retryTurn enters lock first; Stop is forked concurrently while retryTurn holds lock.
        const retryBFiber = yield* Effect.forkChild(
          updates
            .retryTurn(attempt, { threadId: retryFirstThread, originalRunId: retryFirstRunId })
            .pipe(Effect.result),
        );
        yield* Deferred.await(retryInsideLock);
        const stopBStarted = yield* Deferred.make<void>();
        const stopBFiber = yield* Effect.forkChild(
          Deferred.succeed(stopBStarted, undefined).pipe(
            Effect.andThen(runtime.send(Thread.stop(retryFirstThread))),
          ),
        );
        yield* Deferred.await(stopBStarted);
        yield* Effect.yieldNow;
        assert.deepEqual(
          orderBTrace,
          ["retry-read-start"],
          "ThreadCommandExecutor must block Stop from reading while retryTurn holds the thread lock",
        );
        yield* Deferred.succeed(releaseRetry, undefined);
        const retryBResult = yield* Fiber.join(retryBFiber);
        assert.equal(retryBResult._tag, "Success");
        yield* Fiber.join(stopBFiber);
        assert.equal(orderBTrace[0], "retry-read-start");
        assert.equal(orderBTrace[1], "retry-read-end");

        // Order C (defense in depth): bypass in-process lock to exercise the exact stale-read ->
        // Stop commits -> conditional write (`onlyIf`) ordering in deliverUnstartedOriginalRun.
        const reachedConditionalWrite = yield* Deferred.make<void>();
        const stopCommitted = yield* Deferred.make<void>();
        const idsContext = yield* Layer.build(IdAllocator.layer);
        const ids = yield* Effect.provideContext(IdAllocator.IdAllocatorV2, idsContext);
        const deliverFiber = yield* Effect.forkChild(
          OriginalRunDelivery.deliverUnstartedOriginalRun(
            {
              sql: runtime.sql,
              projections: runtime.projections,
              ids,
              threadCommandExecutor: Option.none(),
              eventSink: {
                ...runtime.eventSink,
                writeWithEffects: (input) =>
                  Deferred.succeed(reachedConditionalWrite, undefined).pipe(
                    Effect.andThen(Deferred.await(stopCommitted)),
                    Effect.andThen(runtime.eventSink.writeWithEffects(input)),
                  ),
              },
            },
            {
              threadId: staleWriteThread,
              originalRunId: staleWriteRunId,
              resetFailed: true,
            },
          ),
        );
        // deliverUnstartedOriginalRun has read stale 'failed' state and passed pre-commit Stop
        // checks; now Stop commits on the real Orchestrator before onlyIf executes.
        yield* Deferred.await(reachedConditionalWrite);
        yield* runtime.send(Thread.stop(staleWriteThread));
        yield* Deferred.succeed(stopCommitted, undefined);
        const deliverResult = yield* Fiber.join(deliverFiber);
        assert.equal(
          deliverResult._tag,
          "refused",
          "conditional write onlyIf must refuse when Stop committed after stale read",
        );
        if (deliverResult._tag === "refused") {
          assert.include(["run-changed", "stop-requested"], deliverResult.reason);
        }

        // Drain worker across all three threads: zero provider starts and durable 'stopped' outcomes.
        yield* runtime.worker.drain();
        for (const threadId of [stopFirstThread, retryFirstThread, staleWriteThread]) {
          assert.lengthOf(
            runtime.providerCalls.filter(
              (call) => call.op === "startTurn" && call.threadId === threadId,
            ),
            0,
            `zero provider starts allowed for stopped thread ${threadId}`,
          );
          const pending = yield* runtime.sql<{ readonly effect_id: string }>`
            SELECT effect_id
            FROM orchestration_v2_effect_outbox
            WHERE thread_id = ${threadId}
              AND effect_type = 'provider-turn.start'
              AND status IN ('pending', 'running')
          `;
          assert.lengthOf(
            pending,
            0,
            `no active provider-turn.start effect may remain on ${threadId}`,
          );
        }
        const finalInventory = yield* updates.read(attempt);
        for (const threadId of [stopFirstThread, retryFirstThread, staleWriteThread]) {
          assert.equal(
            finalInventory.turns.find((entry) => entry.threadId === threadId)?.outcome,
            "stopped",
            `durable inventory outcome must be stopped for ${threadId}`,
          );
        }
      }).pipe(Effect.provide(nodeLayer)),
  );

  it.effect("P1-10 snoozing a thread does not hide its live cut blockers", () =>
    Effect.gen(function* () {
      const database = yield* makeDatabase;
      const snoozedBlocker = Thread.ref("su-p1-10-snoozed-blocker");
      const runtime = yield* makeRuntime(database, "p1-10");
      yield* runtime.start(snoozedBlocker);
      yield* runtime.emit(Provider.turnRunning(snoozedBlocker));
      yield* runtime.emit(
        Provider.commandItem(snoozedBlocker, {
          id: "p1-10-live-cmd",
          command: "terraform apply",
        }),
      );
      yield* runtime.emit(
        Provider.turnItem(snoozedBlocker, {
          id: "p1-10-live-secret",
          type: "secret_request",
          status: "pending",
          label: "Prod token",
          reason: "Waiting for user secret",
          secretStatus: "pending",
        }),
      );

      // Snoozing an active thread with no pending approval/queued user run succeeds in Orchestrator.
      const now = yield* DateTime.now;
      yield* runtime.orchestrator.dispatch({
        type: "thread.snooze",
        commandId: runtime.commands.nextCommandId("snooze"),
        threadId: snoozedBlocker,
        snoozedUntil: IsoDateTime.make(DateTime.formatIso(DateTime.add(now, { hours: 1 }))),
      });

      const updates = runtime.recovery.stableUpdates;
      yield* updates.begin(beginInput);
      const inv = yield* updates.read(attempt);
      assert.includeDeepMembers(
        [...inv.blockers],
        [
          { kind: "secret", threadId: snoozedBlocker },
          { kind: "uncertain-operation", threadId: snoozedBlocker },
        ],
      );
      const sealResult = yield* updates.sealCut(attempt, []).pipe(Effect.result);
      assert.equal(
        sealResult._tag,
        "Failure",
        "sealCut must refuse while a snoozed thread holds live blockers",
      );
    }).pipe(Effect.provide(nodeLayer)),
  );

  it.effect(
    "P1-11 repeating recover on a recovering attempt never reconciles unrelated live work",
    () =>
      Effect.gen(function* () {
        const database = yield* makeDatabase;
        const cutThread = Thread.ref("su-p1-11-cut");
        const unrelatedLive = Thread.ref("su-p1-11-unrelated-live");

        yield* Effect.scoped(
          Effect.gen(function* () {
            const before = yield* makeRuntime(database, "p1-11-before");
            const turn = yield* before.start(cutThread);
            yield* before.emit(Provider.turnRunning(cutThread));
            const updates = before.recovery.stableUpdates;
            yield* updates.begin(beginInput);
            yield* updates.sealCut(attempt, [
              {
                owner: previousOwner,
                process: previousProcess,
                sessionIds: [turn.providerSessionId],
              },
            ]);
            yield* before.recovery.prepareForShutdown;
            yield* before.recovery.reconcile("shutdown");
          }),
        );

        const after = yield* makeRuntime(database, "p1-11-after");
        const updates = after.recovery.stableUpdates;
        yield* updates.recover(attempt, allExited);
        yield* after.worker.drain();
        yield* after.emit(Provider.turnRunning(cutThread));

        // Admission is now open; unrelated live work starts and runs.
        const unrelatedTurn = yield* after.start(unrelatedLive);
        yield* after.emit(Provider.turnRunning(unrelatedLive));

        // Duplicate recover call must NOT run global startup reconciliation or disturb unrelated live work.
        yield* updates.recover(attempt, allExited);

        const unrelatedProj = yield* after.projection(unrelatedLive);
        const liveRun = unrelatedProj.runs.find((run) => run.id === unrelatedTurn.runId);
        assert.equal(
          liveRun?.status,
          "running",
          "duplicate recover must not cancel unrelated live runs",
        );
        const liveSession = unrelatedProj.providerSessions.find(
          (session) => session.id === unrelatedTurn.providerSessionId,
        );
        assert.notEqual(
          liveSession?.status,
          "stopped",
          "duplicate recover must not mark unrelated live sessions stopped",
        );
      }).pipe(Effect.provide(nodeLayer)),
  );
});

// A terminal event and an empty worker outbox can both precede the async run-end
// reaction. Closing the fixture then cancelled the second wake before its INSERT.
// Wait for each distinct thread's real write before simulating the next crash.
const completeWithDeferredWakes = (runtime: ReworkRuntime, ...threads: [ThreadId, ...ThreadId[]]) =>
  Effect.gen(function* () {
    const outstanding = new Set(threads);
    const written = yield* Deferred.make<void>();
    // Exercise the ordering seen in CI even when the reactions normally finish first.
    const drained = yield* Deferred.make<void>();
    const record = Admission.recordDeferredQueueWake;
    using _observeWrites = vi
      .spyOn(Admission, "recordDeferredQueueWake")
      .mockImplementation((sql, wake, now) =>
        Effect.gen(function* () {
          if (threads.length > 1 && wake.threadId === threads.at(-1))
            yield* Deferred.await(drained);
          yield* record(sql, wake, now);
          outstanding.delete(wake.threadId);
          if (outstanding.size === 0) yield* Deferred.succeed(written, undefined);
        }),
      );
    for (const thread of threads) yield* runtime.emit(Provider.turnCompleted(thread));
    yield* runtime.worker.drain();
    yield* Deferred.succeed(drained, undefined);
    yield* Deferred.await(written);
  });

describe("Stable update rework Group 2: transactional admission, queue wakeups, deadline expiry", () => {
  it.effect(
    "P1-1 validates admission inside the committing transaction and respects duplicate receipts",
    () =>
      Effect.gen(function* () {
        const database = yield* makeDatabase;
        const thread = Thread.ref("su-p1-1-tx-admission");
        const runtime = yield* makeRuntime(database, "p1-1");
        yield* runtime.send(Thread.create(thread));

        // Commit one command before the cut so we can verify duplicate-receipt replay during the cut.
        const replayCommandId = runtime.commands.nextCommandId("replay-before-cut");
        yield* runtime.orchestrator.dispatch({
          type: "message.dispatch",
          commandId: replayCommandId,
          threadId: thread,
          messageId: runtime.commands.nextMessageId("replay-msg"),
          text: "Committed before cut",
          attachments: [],
          modelSelection,
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });

        // Seed a draining cut row only when commitCommand opens its writer transaction,
        // after Orchestrator's pre-planning admission check has already passed.
        const racingCommandId = runtime.commands.nextCommandId("race-with-cut");
        const nowIso = DateTime.formatIso(yield* DateTime.now);
        const deadlineIso = DateTime.formatIso(DateTime.add(yield* DateTime.now, { minutes: 5 }));
        yield* runtime.sql.unsafe(`
          CREATE TRIGGER tr_p1_1_open_cut_before_commit
          BEFORE INSERT ON orchestration_command_receipts
          WHEN NEW.command_id = '${racingCommandId}'
            AND NOT EXISTS (SELECT 1 FROM mesura_stable_update_attempts WHERE status IN ('draining', 'cut'))
          BEGIN
            INSERT INTO mesura_stable_update_attempts (
              environment_id, update_id, package_id, status, started_at, deadline_at, updated_at, blockers_json, processes_json
            ) VALUES (
              '${attempt.environmentId}', '${attempt.updateId}', '${packageId}', 'draining', '${nowIso}', '${deadlineIso}', '${nowIso}', '[]', '[]'
            );
          END;
        `);

        const raced = yield* runtime.orchestrator
          .dispatch({
            type: "message.dispatch",
            commandId: racingCommandId,
            threadId: thread,
            messageId: runtime.commands.nextMessageId("raced-msg"),
            text: "Must not commit after cut opens",
            attachments: [],
            modelSelection,
            dispatchMode: { type: "queue_after_active" },
            createdBy: "user",
            creationSource: "web",
          })
          .pipe(Effect.result);

        yield* runtime.sql.unsafe(`DROP TRIGGER IF EXISTS tr_p1_1_open_cut_before_commit`);

        assert.equal(
          raced._tag,
          "Failure",
          "command that passed pre-check before cut must be rejected inside commitCommand transaction",
        );

        // No receipt or message from the rejected racing command may exist.
        const racedReceipts = yield* runtime.sql<{ readonly command_id: string }>`
          SELECT command_id FROM orchestration_command_receipts WHERE command_id = ${racingCommandId}
        `;
        assert.lengthOf(racedReceipts, 0, "rejected command must not persist a receipt");
        const proj = yield* runtime.projection(thread);
        assert.isFalse(
          proj.messages.some((m) => m.text === "Must not commit after cut opens"),
          "rejected command must not persist events",
        );

        // Now begin the real cut and verify that replaying the ALREADY-committed commandId still succeeds.
        yield* runtime.recovery.stableUpdates.begin(beginInput);
        const replayed = yield* runtime.orchestrator
          .dispatch({
            type: "message.dispatch",
            commandId: replayCommandId,
            threadId: thread,
            messageId: runtime.commands.nextMessageId("replay-msg-2"),
            text: "Committed before cut",
            attachments: [],
            modelSelection,
            dispatchMode: { type: "start_immediately" },
            createdBy: "user",
            creationSource: "web",
          })
          .pipe(Effect.result);
        assert.equal(
          replayed._tag,
          "Success",
          "duplicate command receipt must still replay during a cut",
        );
      }).pipe(Effect.provide(nodeLayer)),
  );

  it.effect(
    "P1-3 cancelling or expiring a cut wakes accepted queued runs deferred when an active turn finished during draining",
    () =>
      Effect.gen(function* () {
        // Case A: cancel() wakes deferred queued run.
        const cancelDb = yield* makeDatabase;
        const cancelThread = Thread.ref("su-p1-3-cancel");
        const cancelRt = yield* makeRuntime(cancelDb, "p1-3-cancel");
        yield* cancelRt.start(cancelThread);
        yield* cancelRt.emit(Provider.turnRunning(cancelThread));
        yield* cancelRt.send(Thread.queue(cancelThread, "Follow-up after cancel"));

        const cancelUpdates = cancelRt.recovery.stableUpdates;
        yield* cancelUpdates.begin(beginInput);

        // Active turn finishes during draining -> run-end handler defers startNextQueuedRun.
        yield* completeWithDeferredWakes(cancelRt, cancelThread);
        assert.lengthOf(
          cancelRt.providerCalls.filter(
            (call) => call.op === "startTurn" && call.threadId === cancelThread,
          ),
          1,
          "queued follow-up must stay held while draining",
        );

        // Cancel the cut -> deferred queue wake must start the follow-up without any extra command.
        yield* cancelUpdates.cancel(attempt);
        yield* cancelRt.worker.drain();
        const cancelStarts = cancelRt.providerCalls.filter(
          (call) => call.op === "startTurn" && call.threadId === cancelThread,
        );
        assert.lengthOf(
          cancelStarts,
          2,
          "cancelling the cut must wake the accepted queued follow-up",
        );
        assert.include(cancelStarts[1]?.text ?? "", "Follow-up after cancel");

        // Case B: five-minute deadline expiry also wakes deferred queued run.
        const expiryDb = yield* makeDatabase;
        const expiryThread = Thread.ref("su-p1-3-expiry");
        const expiryRt = yield* makeRuntime(expiryDb, "p1-3-expiry");
        yield* expiryRt.start(expiryThread);
        yield* expiryRt.emit(Provider.turnRunning(expiryThread));
        yield* expiryRt.send(Thread.queue(expiryThread, "Follow-up after deadline"));

        const expiryUpdates = expiryRt.recovery.stableUpdates;
        yield* expiryUpdates.begin(beginInput);
        yield* completeWithDeferredWakes(expiryRt, expiryThread);
        assert.lengthOf(
          expiryRt.providerCalls.filter(
            (call) => call.op === "startTurn" && call.threadId === expiryThread,
          ),
          1,
        );

        yield* TestClock.adjust("5 minutes");
        assert.equal((yield* expiryUpdates.read(attempt)).status, "deferred");
        yield* expiryRt.worker.drain();
        const expiryStarts = expiryRt.providerCalls.filter(
          (call) => call.op === "startTurn" && call.threadId === expiryThread,
        );
        assert.lengthOf(expiryStarts, 2, "deadline expiry must wake the accepted queued follow-up");
        assert.include(expiryStarts[1]?.text ?? "", "Follow-up after deadline");
      }).pipe(Effect.provide(nodeLayer)),
  );

  it.effect(
    "P1-3 startup recovery after an abandoned draining cut wakes deferred queued runs without reconcile rewinding them",
    () =>
      Effect.gen(function* () {
        const startupDb = yield* makeDatabase;
        const startupThread = Thread.ref("su-p1-3-startup");
        yield* Effect.scoped(
          Effect.gen(function* () {
            const before = yield* makeRuntime(startupDb, "p1-3-startup-before");
            yield* before.start(startupThread);
            yield* before.emit(Provider.turnRunning(startupThread));
            yield* before.send(Thread.queue(startupThread, "Follow-up after abandoned drain"));
            yield* before.recovery.stableUpdates.begin(beginInput);
            yield* completeWithDeferredWakes(before, startupThread);
            assert.lengthOf(
              before.providerCalls.filter(
                (call) => call.op === "startTurn" && call.threadId === startupThread,
              ),
              1,
            );
          }),
        );
        const afterStartup = yield* makeRuntime(startupDb, "p1-3-startup-after");
        yield* afterStartup.recovery.recover;
        assert.equal((yield* afterStartup.recovery.stableUpdates.read(attempt)).status, "deferred");
        yield* afterStartup.worker.drain();
        const startupStarts = afterStartup.providerCalls.filter(
          (call) => call.op === "startTurn" && call.threadId === startupThread,
        );
        assert.lengthOf(
          startupStarts,
          1,
          "startup recovery after abandoned draining cut must flush deferred queue wakes",
        );
        assert.include(startupStarts[0]?.text ?? "", "Follow-up after abandoned drain");
      }).pipe(Effect.provide(nodeLayer)),
  );

  it.effect(
    "P1-3 sealed cut recovery flushes deferred follow-ups after reconciliation and admission reopening while preserving holds, Stop, and blocked ownership",
    () =>
      Effect.gen(function* () {
        const database = yield* makeDatabase;
        const wakeThread = Thread.ref("su-p1-3-sealed-wake");
        const blockedThread = Thread.ref("su-p1-3-sealed-blocked");
        const stoppedThread = Thread.ref("su-p1-3-sealed-stopped");
        const failedHoldThread = Thread.ref("su-p1-3-sealed-failed-hold");
        const continuedThread = Thread.ref("su-p1-3-sealed-continued");
        const blockedProcess = { pid: 4_194_319, startTime: "fixture-boot:119" };

        let wakeSessionId: ProviderSessionId | undefined;
        let blockedSessionId: ProviderSessionId | undefined;
        let stoppedSessionId: ProviderSessionId | undefined;
        let failedHoldSessionId: ProviderSessionId | undefined;
        let continuedSessionId: ProviderSessionId | undefined;

        yield* Effect.scoped(
          Effect.gen(function* () {
            const before = yield* makeRuntime(database, "p1-3-sealed-before");
            for (const [thread, followUp] of [
              [wakeThread, "Follow-up across sealed cut"],
              [blockedThread, "Blocked thread follow-up"],
              [stoppedThread, "Stopped thread follow-up"],
              [failedHoldThread, "Held after failure follow-up"],
            ] as const) {
              yield* before.start(thread);
              yield* before.emit(Provider.turnRunning(thread));
              yield* before.send(Thread.queue(thread, followUp));
            }
            yield* before.start(continuedThread);
            yield* before.emit(Provider.turnRunning(continuedThread));

            wakeSessionId = (yield* before.projection(wakeThread)).providerSessions[0]?.id;
            blockedSessionId = (yield* before.projection(blockedThread)).providerSessions[0]?.id;
            stoppedSessionId = (yield* before.projection(stoppedThread)).providerSessions[0]?.id;
            failedHoldSessionId = (yield* before.projection(failedHoldThread)).providerSessions[0]
              ?.id;
            continuedSessionId = (yield* before.projection(continuedThread)).providerSessions[0]
              ?.id;
            assert.isDefined(wakeSessionId);
            assert.isDefined(blockedSessionId);
            assert.isDefined(stoppedSessionId);
            assert.isDefined(failedHoldSessionId);
            assert.isDefined(continuedSessionId);

            yield* before.recovery.stableUpdates.begin(beginInput);
            yield* before.emit(Provider.turnCompleted(wakeThread));
            yield* before.emit(Provider.turnCompleted(blockedThread));
            yield* before.stopAndConfirm(stoppedThread);
            yield* before.emit(Provider.turnFailed(failedHoldThread, { message: "transient 502" }));
            yield* before.worker.drain();

            yield* before.recovery.stableUpdates.sealCut(attempt, [
              {
                owner: previousOwner,
                process: previousProcess,
                sessionIds: [
                  wakeSessionId!,
                  stoppedSessionId!,
                  failedHoldSessionId!,
                  continuedSessionId!,
                ],
              },
              {
                owner: previousOwner,
                process: blockedProcess,
                sessionIds: [blockedSessionId!],
              },
            ]);
            yield* before.recovery.reconcile("shutdown");
          }),
        );

        let runtimeReconcileScans = 0;
        const after = yield* makeRuntime(database, "p1-3-sealed-after", {
          providerProcesses: {
            hasOtherLiveOwner: false,
            observeProcess: (pid) =>
              Effect.succeed(pid === blockedProcess.pid ? blockedProcess : ("exited" as const)),
          },
          wrapProjectionStore: (store) => ({
            ...store,
            getRecoveryThreadIds: (kind, filter) => {
              if (kind === "runtime") runtimeReconcileScans += 1;
              return store.getRecoveryThreadIds(kind, filter);
            },
          }),
        });
        yield* after.recovery.recover;
        assert.equal(runtimeReconcileScans, 1, "real startup must reconcile runtime exactly once");
        assert.equal((yield* after.recovery.stableUpdates.read(attempt)).status, "recovering");
        yield* after.worker.drain();

        const wakeStarts = after.providerCalls.filter(
          (call) => call.op === "startTurn" && call.threadId === wakeThread,
        );
        assert.lengthOf(
          wakeStarts,
          1,
          "sealed cut recovery must flush deferred follow-ups after admission reopens",
        );
        assert.include(wakeStarts[0]?.text ?? "", "Follow-up across sealed cut");
        assert.lengthOf(
          after.providerCalls.filter(
            (call) => call.op === "startTurn" && call.threadId === continuedThread,
          ),
          1,
          "active cut turn must continue normally",
        );
        assert.lengthOf(
          after.providerCalls.filter(
            (call) => call.op === "startTurn" && call.threadId === blockedThread,
          ),
          0,
          "blocked ownership must prevent flushing deferred follow-ups for that thread",
        );
        assert.lengthOf(
          after.providerCalls.filter(
            (call) => call.op === "startTurn" && call.threadId === stoppedThread,
          ),
          0,
          "Stop must keep its queued follow-up held across cut recovery",
        );
        assert.lengthOf(
          after.providerCalls.filter(
            (call) => call.op === "startTurn" && call.threadId === failedHoldThread,
          ),
          0,
          "failure queue hold must be preserved when flushing deferred wakes",
        );
        const failedProjection = yield* after.projection(failedHoldThread);
        assert.isTrue(
          failedProjection.runs.some((run) => run.status === "queued" && run.queueHeld),
          "failed run follow-up must remain queued with queueHeld",
        );
        const remainingWakeRows = yield* after.sql<{ readonly thread_id: string }>`
          SELECT thread_id FROM mesura_stable_update_deferred_queue_wakes
        `;
        assert.deepEqual(
          remainingWakeRows.map((row) => row.thread_id),
          [blockedThread],
          "only the still-blocked thread wake may remain unacknowledged",
        );

        // Repeating direct recover() stays idempotent and starts no duplicate turns.
        yield* after.recovery.stableUpdates.recover(attempt, (pid) =>
          Effect.succeed(pid === blockedProcess.pid ? blockedProcess : ("exited" as const)),
        );
        yield* after.worker.drain();
        assert.lengthOf(
          after.providerCalls.filter(
            (call) => call.op === "startTurn" && call.threadId === wakeThread,
          ),
          1,
        );

        // Direct stableUpdates.recover(key, observe) must also flush deferred follow-ups.
        const directDb = yield* makeDatabase;
        const directThread = Thread.ref("su-p1-3-direct-recover");
        yield* Effect.scoped(
          Effect.gen(function* () {
            const before = yield* makeRuntime(directDb, "p1-3-direct-before");
            yield* before.start(directThread);
            yield* before.emit(Provider.turnRunning(directThread));
            yield* before.send(Thread.queue(directThread, "Follow-up via direct recover"));
            const sessionId = (yield* before.projection(directThread)).providerSessions[0]?.id;
            assert.isDefined(sessionId);
            yield* before.recovery.stableUpdates.begin(beginInput);
            yield* completeWithDeferredWakes(before, directThread);
            yield* before.recovery.stableUpdates.sealCut(attempt, [
              { owner: previousOwner, process: previousProcess, sessionIds: [sessionId!] },
            ]);
            yield* before.recovery.reconcile("shutdown");
          }),
        );
        const afterDirect = yield* makeRuntime(directDb, "p1-3-direct-after");
        yield* afterDirect.recovery.stableUpdates.recover(attempt, allExited);
        yield* afterDirect.worker.drain();
        const directStarts = afterDirect.providerCalls.filter(
          (call) => call.op === "startTurn" && call.threadId === directThread,
        );
        assert.lengthOf(
          directStarts,
          1,
          "direct stableUpdates.recover must flush deferred queue wakes after admission reopens",
        );
        assert.include(directStarts[0]?.text ?? "", "Follow-up via direct recover");
      }).pipe(Effect.provide(nodeLayer)),
  );

  it.effect(
    "P1-3 second restart on recovering attempt with pending originals also flushes remaining deferred queue wakes",
    () =>
      Effect.gen(function* () {
        const database = yield* makeDatabase;
        const originalThread = Thread.ref("su-p1-3-second-restart-original");
        const deferredThread = Thread.ref("su-p1-3-second-restart-deferred");

        yield* Effect.scoped(
          Effect.gen(function* () {
            const before = yield* makeRuntime(database, "p1-3-second-before");
            yield* before.start(deferredThread);
            yield* before.emit(Provider.turnRunning(deferredThread));
            yield* before.send(
              Thread.queue(deferredThread, "Deferred follow-up across pending-original restart"),
            );
            const deferredSessionId = (yield* before.projection(deferredThread)).providerSessions[0]
              ?.id;
            assert.isDefined(deferredSessionId);

            // Create originalThread with an accepted unstarted run without draining it.
            yield* before.send(Thread.create(originalThread));
            yield* before.send(Thread.send(originalThread, "Pending original across restarts"));

            yield* before.recovery.stableUpdates.begin(beginInput);
            yield* completeWithDeferredWakes(before, deferredThread);
            assert.lengthOf(
              before.providerCalls.filter(
                (call) => call.op === "startTurn" && call.threadId === originalThread,
              ),
              0,
              "draining must hold originalThread unstarted while draining deferredThread completion",
            );
            yield* before.recovery.stableUpdates.sealCut(attempt, [
              {
                owner: previousOwner,
                process: previousProcess,
                sessionIds: [deferredSessionId!],
              },
            ]);
            yield* before.recovery.reconcile("shutdown");
          }),
        );

        // First recovery transitions cut -> recovering with originalThread still unclaimed,
        // and is interrupted right before deferredThread's wake executes.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const enteredDeferredWake = yield* Deferred.make<void>();
            const recoverDone = yield* Deferred.make<void>();
            const middle = yield* makeRuntime(database, "p1-3-second-middle", {
              wrapProjectionStore: (store) => ({
                ...store,
                canStartQueuedRun: (threadId) =>
                  Effect.gen(function* () {
                    if (threadId === deferredThread) {
                      yield* Deferred.succeed(enteredDeferredWake, undefined);
                      return yield* Effect.never;
                    }
                    return yield* store.canStartQueuedRun(threadId);
                  }),
              }),
            });
            const fiber = yield* Effect.forkChild(
              middle.recovery.stableUpdates
                .recover(attempt, allExited)
                .pipe(Effect.ensuring(Deferred.succeed(recoverDone, undefined))),
            );
            const outcome = yield* Effect.race(
              Deferred.await(enteredDeferredWake).pipe(Effect.as("interrupted" as const)),
              Deferred.await(recoverDone).pipe(Effect.as("finished" as const)),
            );
            assert.equal(
              outcome,
              "interrupted",
              "first recovery must reach deferred wake flush before interruption",
            );
            yield* Fiber.interrupt(fiber);
          }),
        );

        let runtimeReconcileScans = 0;
        const afterSecond = yield* makeRuntime(database, "p1-3-second-after", {
          wrapProjectionStore: (store) => ({
            ...store,
            getRecoveryThreadIds: (kind, filter) => {
              if (kind === "runtime") runtimeReconcileScans += 1;
              return store.getRecoveryThreadIds(kind, filter);
            },
          }),
        });
        yield* afterSecond.recovery.recover;
        assert.equal(
          runtimeReconcileScans,
          1,
          "second restart must reconcile runtime exactly once",
        );
        yield* afterSecond.worker.drain();

        const originalStarts = afterSecond.providerCalls.filter(
          (call) => call.op === "startTurn" && call.threadId === originalThread,
        );
        assert.lengthOf(originalStarts, 1, "pending original run must deliver on second restart");
        assert.include(originalStarts[0]?.text ?? "", "Pending original across restarts");

        const deferredStarts = afterSecond.providerCalls.filter(
          (call) => call.op === "startTurn" && call.threadId === deferredThread,
        );
        assert.lengthOf(
          deferredStarts,
          1,
          "recovering attempt with pending originals must also flush deferred queue wakes",
        );
        assert.include(
          deferredStarts[0]?.text ?? "",
          "Deferred follow-up across pending-original restart",
        );
      }).pipe(Effect.provide(nodeLayer)),
  );

  it.effect(
    "P1-3 interrupting a deferred queue wake flush preserves remaining wakes for the next startup",
    () =>
      Effect.gen(function* () {
        const database = yield* makeDatabase;
        const firstThread = Thread.ref("su-p1-3-interrupt-first");
        const secondThread = Thread.ref("su-p1-3-interrupt-second");

        yield* Effect.scoped(
          Effect.gen(function* () {
            const before = yield* makeRuntime(database, "p1-3-interrupt-before");
            for (const [thread, followUp] of [
              [firstThread, "First deferred follow-up"],
              [secondThread, "Second deferred follow-up"],
            ] as const) {
              yield* before.start(thread);
              yield* before.emit(Provider.turnRunning(thread));
              yield* before.send(Thread.queue(thread, followUp));
            }
            yield* before.recovery.stableUpdates.begin(beginInput);
            yield* completeWithDeferredWakes(before, firstThread, secondThread);
          }),
        );

        // Interrupt startup recovery after deferred wakes have been read and while the first wake
        // is inside normal queue selection, before any wake commits or is acknowledged.
        const enteredFirstWake = yield* Deferred.make<void>();
        yield* Effect.scoped(
          Effect.gen(function* () {
            const interrupted = yield* makeRuntime(database, "p1-3-interrupt-mid", {
              wrapProjectionStore: (store) => ({
                ...store,
                canStartQueuedRun: (threadId) =>
                  Effect.gen(function* () {
                    if (threadId === firstThread || threadId === secondThread) {
                      yield* Deferred.succeed(enteredFirstWake, undefined);
                      return yield* Effect.never;
                    }
                    return yield* store.canStartQueuedRun(threadId);
                  }),
              }),
            });
            const fiber = yield* Effect.forkChild(interrupted.recovery.recover);
            yield* Deferred.await(enteredFirstWake);
            yield* Fiber.interrupt(fiber);
          }),
        );

        // Next startup must still find and flush both deferred wakes cleanly.
        const afterRestart = yield* makeRuntime(database, "p1-3-interrupt-after");
        yield* afterRestart.recovery.recover;
        yield* afterRestart.worker.drain();

        const firstStarts = afterRestart.providerCalls.filter(
          (call) => call.op === "startTurn" && call.threadId === firstThread,
        );
        const secondStarts = afterRestart.providerCalls.filter(
          (call) => call.op === "startTurn" && call.threadId === secondThread,
        );
        assert.lengthOf(
          firstStarts,
          1,
          "first deferred follow-up must survive an interrupted wake flush",
        );
        assert.include(firstStarts[0]?.text ?? "", "First deferred follow-up");
        assert.lengthOf(
          secondStarts,
          1,
          "second deferred follow-up must not be lost when an earlier wake is interrupted",
        );
        assert.include(secondStarts[0]?.text ?? "", "Second deferred follow-up");

        const remainingWakeRows = yield* afterRestart.sql<{ readonly thread_id: string }>`
          SELECT thread_id FROM mesura_stable_update_deferred_queue_wakes
        `;
        assert.lengthOf(
          remainingWakeRows,
          0,
          "all handled deferred wakes must be acknowledged after completion",
        );
      }).pipe(Effect.provide(nodeLayer)),
  );

  const setupSealedCutDeferredFollowUps = (prefix: string) =>
    Effect.gen(function* () {
      const { dbPath, layer: database } = yield* makeDatabaseWithPath;
      const firstThread = Thread.ref(`su-${prefix}-a`);
      const secondThread = Thread.ref(`su-${prefix}-b`);
      const firstText = "First deferred follow-up after draining completion";
      const secondText = "Second deferred follow-up after draining completion";

      const recorded = yield* Effect.scoped(
        Effect.gen(function* () {
          const before = yield* makeRuntime(database, `${prefix}-before`);
          const pairs = [
            [firstThread, firstText],
            [secondThread, secondText],
          ] as const;
          const priorRunIds = new Map<ThreadId, RunId>();
          const followUpRunIds = new Map<ThreadId, RunId>();
          const sessionIds: Array<ProviderSessionId> = [];

          for (const [thread, followUp] of pairs) {
            const activeTurn = yield* before.start(thread);
            priorRunIds.set(thread, activeTurn.runId);
            yield* before.emit(Provider.turnRunning(thread));
            yield* before.send(Thread.queue(thread, followUp));
            const proj = yield* before.projection(thread);
            const queued = proj.runs.find((run) => run.status === "queued");
            const sessionId = proj.providerSessions[0]?.id;
            assert.isDefined(queued, `queued follow-up must exist on ${thread}`);
            assert.isDefined(sessionId, `provider session must exist on ${thread}`);
            followUpRunIds.set(thread, queued.id);
            sessionIds.push(sessionId);
          }

          yield* before.recovery.stableUpdates.begin(beginInput);
          yield* completeWithDeferredWakes(before, firstThread, secondThread);

          for (const [thread] of pairs) {
            assert.lengthOf(
              before.providerCalls.filter(
                (call) => call.op === "startTurn" && call.threadId === thread,
              ),
              1,
              `follow-up on ${thread} must wait until recovery`,
            );
          }

          yield* before.recovery.stableUpdates.sealCut(attempt, [
            { owner: previousOwner, process: previousProcess, sessionIds },
          ]);
          yield* before.recovery.reconcile("shutdown");

          return {
            firstPriorRunId: priorRunIds.get(firstThread)!,
            secondPriorRunId: priorRunIds.get(secondThread)!,
            firstFollowUpRunId: followUpRunIds.get(firstThread)!,
            secondFollowUpRunId: followUpRunIds.get(secondThread)!,
          };
        }),
      );

      return {
        dbPath,
        database,
        firstThread,
        secondThread,
        firstText,
        secondText,
        ...recorded,
      };
    });

  const formatBoundaryEvidence = (
    runtime: ReworkRuntime,
    threadId: ThreadId,
    followUpRunId: RunId,
  ) =>
    Effect.gen(function* () {
      const proj = yield* runtime.projection(threadId);
      const run = proj.runs.find((candidate) => candidate.id === followUpRunId);
      const inventory = yield* runtime.recovery.stableUpdates.read(attempt);
      const outbox = yield* runtime.sql<{
        readonly effect_id: string;
        readonly status: string;
      }>`
        SELECT effect_id, status
        FROM orchestration_v2_effect_outbox
        WHERE thread_id = ${threadId}
          AND effect_type = 'provider-turn.start'
          AND json_valid(payload_json)
          AND json_extract(payload_json, '$.runId') = ${followUpRunId}
        ORDER BY effect_id ASC
      `;
      const wakes = yield* runtime.sql<{ readonly thread_id: string }>`
        SELECT thread_id
        FROM mesura_stable_update_deferred_queue_wakes
        ORDER BY thread_id ASC
      `;
      const invTurns = inventory.turns
        .filter((turn) => turn.threadId === threadId)
        .map((turn) => `${turn.originalRunId}:${turn.outcome}`);
      return `run=${run?.status ?? "missing"}(queueHeld=${String(run?.queueHeld === true)}) inventory=${inventory.status}[${invTurns.join(",")}] outbox=[${outbox.map((row) => row.status).join(",")}] wakes=[${wakes.map((row) => row.thread_id).join(",")}]`;
    });

  const assertPendingUnclaimedPromotion = (
    runtime: ReworkRuntime,
    dbPath: string,
    threadId: ThreadId,
    priorRunId: RunId,
    followUpRunId: RunId,
  ) =>
    Effect.gen(function* () {
      const proj = yield* runtime.projection(threadId);
      const priorRun = proj.runs.find((run) => run.id === priorRunId);
      const followUpRun = proj.runs.find((run) => run.id === followUpRunId);
      assert.equal(priorRun?.status, "completed", "prior run must stay completed");
      assert.isDefined(followUpRun, "follow-up must preserve its original run ID");
      assert.equal(followUpRun.status, "starting", "first recovery must promote follow-up");
      assert.isNull(followUpRun.startedAt, "promoted follow-up must not have started yet");
      const pendingOutbox = yield* runtime.sql<{ readonly effect_id: string }>`
        SELECT effect_id
        FROM orchestration_v2_effect_outbox
        WHERE thread_id = ${threadId}
          AND effect_type = 'provider-turn.start'
          AND status = 'pending'
          AND json_valid(payload_json)
          AND json_extract(payload_json, '$.runId') = ${followUpRunId}
      `;
      assert.lengthOf(pendingOutbox, 1, "promoted follow-up must have a pending start outbox row");
      assert.lengthOf(
        runtime.providerCalls.filter(
          (call) => call.op === "startTurn" && call.threadId === threadId,
        ),
        0,
        "paused worker must make zero provider starts on first recovery",
      );
      assert.lengthOf(
        yield* readDeliveryIntentsFromSeparateConnection(dbPath, followUpRunId),
        0,
        "unclaimed start must record zero delivery intents",
      );
    });

  const wrapSqlBeforeDeferredWakeAck = (
    database: Effect.Success<typeof makeDatabase>,
    targetThreadId: ThreadId,
    beforeAck: Deferred.Deferred<void>,
  ) =>
    Layer.effect(
      SqlClient.SqlClient,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        return new Proxy(sql, {
          apply(target, thisArg, args: [TemplateStringsArray, ...Array<unknown>]) {
            const [strings, ...values] = args;
            if (
              Array.isArray(strings) &&
              strings.join("").includes("DELETE FROM mesura_stable_update_deferred_queue_wakes") &&
              values[0] === targetThreadId
            ) {
              return Effect.gen(function* () {
                yield* Deferred.succeed(beforeAck, undefined);
                return yield* Effect.never;
              }) as never;
            }
            return Reflect.apply(target, thisArg, args);
          },
        });
      }),
    ).pipe(Layer.provide(database));

  it.effect(
    "P1-3 second crash after deferred follow-up promotion commits and before wake acknowledgement delivers the follow-up and remaining wake",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setupSealedCutDeferredFollowUps("p1-3-boundary-pre-ack");
        let firstRecoveryStartCount = 0;

        // First recovery promotes firstThread to starting, then crashes right before acking its wake.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const beforeAck = yield* Deferred.make<void>();
            const recoverDone = yield* Deferred.make<void>();
            const firstRecovery = yield* makeRuntime(
              wrapSqlBeforeDeferredWakeAck(fixture.database, fixture.firstThread, beforeAck),
              "p1-3-boundary-pre-ack-first",
              {
                providerProcesses: {
                  hasOtherLiveOwner: false,
                  observeProcess: allExited,
                },
              },
            );
            const fiber = yield* Effect.forkChild(
              firstRecovery.recovery.recover.pipe(
                Effect.ensuring(Deferred.succeed(recoverDone, undefined)),
              ),
            );
            const outcome = yield* Effect.race(
              Deferred.await(beforeAck).pipe(Effect.as("interrupted" as const)),
              Deferred.await(recoverDone).pipe(Effect.as("finished" as const)),
            );
            assert.equal(
              outcome,
              "interrupted",
              "first recovery must commit first promotion and pause right before wake ack",
            );
            yield* Fiber.interrupt(fiber);

            yield* assertPendingUnclaimedPromotion(
              firstRecovery,
              fixture.dbPath,
              fixture.firstThread,
              fixture.firstPriorRunId,
              fixture.firstFollowUpRunId,
            );
            const preAckInventory = yield* firstRecovery.recovery.stableUpdates.read(attempt);
            assert.deepEqual(
              preAckInventory.turns,
              [
                {
                  threadId: fixture.firstThread,
                  originalRunId: fixture.firstPriorRunId,
                  outcome: "completed",
                },
                {
                  threadId: fixture.firstThread,
                  originalRunId: fixture.firstFollowUpRunId,
                  outcome: "pending",
                },
                {
                  threadId: fixture.secondThread,
                  originalRunId: fixture.secondPriorRunId,
                  outcome: "completed",
                },
              ],
              "promoted follow-up must link atomically to the recovering attempt before wake ack while preserving prior completed runs",
            );
            const secondProj = yield* firstRecovery.projection(fixture.secondThread);
            const secondFollowUp = secondProj.runs.find(
              (run) => run.id === fixture.secondFollowUpRunId,
            );
            assert.equal(secondFollowUp?.status, "queued");
            assert.notEqual(secondFollowUp?.queueHeld, true);
            const pendingWakes = yield* firstRecovery.sql<{ readonly thread_id: string }>`
              SELECT thread_id
              FROM mesura_stable_update_deferred_queue_wakes
              ORDER BY thread_id ASC
            `;
            assert.deepEqual(
              pendingWakes.map((row) => row.thread_id),
              [fixture.firstThread, fixture.secondThread],
              "both wakes must remain unacknowledged at the pre-ack crash boundary",
            );
            firstRecoveryStartCount = firstRecovery.providerCalls.filter(
              (call) => call.op === "startTurn",
            ).length;
          }),
        );
        assert.equal(firstRecoveryStartCount, 0);

        // Fresh runtime reopens the temp DB and runs normal startup recovery with worker drain.
        const secondRecovery = yield* makeRuntime(
          fixture.database,
          "p1-3-boundary-pre-ack-second",
          {
            providerProcesses: {
              hasOtherLiveOwner: false,
              observeProcess: allExited,
            },
          },
        );
        yield* secondRecovery.recovery.recover;
        yield* secondRecovery.worker.drain();

        const secondStarts = secondRecovery.providerCalls.filter(
          (call) => call.op === "startTurn" && call.threadId === fixture.secondThread,
        );
        assert.lengthOf(
          secondStarts,
          1,
          "second still-pending deferred wake must deliver once on second startup",
        );
        assert.equal(secondStarts[0]?.runId, fixture.secondFollowUpRunId);
        assert.equal(secondStarts[0]?.text, fixture.secondText);
        const secondAfterProj = yield* secondRecovery.projection(fixture.secondThread);
        assert.equal(
          secondAfterProj.runs.find((run) => run.id === fixture.secondPriorRunId)?.status,
          "completed",
        );
        assert.isFalse(
          secondAfterProj.runs.some(
            (run) => run.restartContinuationOfRunId === fixture.secondPriorRunId,
          ),
          "completed prior run on secondThread must not be resumed",
        );

        const firstStarts = secondRecovery.providerCalls.filter(
          (call) => call.op === "startTurn" && call.threadId === fixture.firstThread,
        );
        const firstAfterProj = yield* secondRecovery.projection(fixture.firstThread);
        assert.equal(
          firstAfterProj.runs.find((run) => run.id === fixture.firstPriorRunId)?.status,
          "completed",
        );
        assert.isFalse(
          firstAfterProj.runs.some(
            (run) => run.restartContinuationOfRunId === fixture.firstPriorRunId,
          ),
          "completed prior run on firstThread must not be resumed",
        );
        assert.lengthOf(
          firstStarts,
          1,
          `promoted-but-unclaimed follow-up must deliver once instead of stranding in held queue (${yield* formatBoundaryEvidence(secondRecovery, fixture.firstThread, fixture.firstFollowUpRunId)})`,
        );
        assert.equal(firstStarts[0]?.runId, fixture.firstFollowUpRunId);
        assert.equal(firstStarts[0]?.text, fixture.firstText);

        const remainingWakes = yield* secondRecovery.sql<{ readonly thread_id: string }>`
          SELECT thread_id FROM mesura_stable_update_deferred_queue_wakes
        `;
        assert.lengthOf(remainingWakes, 0);

        // Before provider confirmation, both follow-ups remain traceable as pending alongside prior completed runs.
        assert.deepEqual((yield* secondRecovery.recovery.stableUpdates.read(attempt)).turns, [
          {
            threadId: fixture.firstThread,
            originalRunId: fixture.firstPriorRunId,
            outcome: "completed",
          },
          {
            threadId: fixture.firstThread,
            originalRunId: fixture.firstFollowUpRunId,
            outcome: "pending",
          },
          {
            threadId: fixture.secondThread,
            originalRunId: fixture.secondPriorRunId,
            outcome: "completed",
          },
          {
            threadId: fixture.secondThread,
            originalRunId: fixture.secondFollowUpRunId,
            outcome: "pending",
          },
        ]);

        // Provider activity confirms both follow-ups as resumed while prior runs remain completed.
        yield* secondRecovery.emit(Provider.turnRunning(fixture.firstThread));
        yield* secondRecovery.emit(Provider.turnRunning(fixture.secondThread));
        assert.deepEqual((yield* secondRecovery.recovery.stableUpdates.read(attempt)).turns, [
          {
            threadId: fixture.firstThread,
            originalRunId: fixture.firstPriorRunId,
            outcome: "completed",
          },
          {
            threadId: fixture.firstThread,
            originalRunId: fixture.firstFollowUpRunId,
            outcome: "resumed",
          },
          {
            threadId: fixture.secondThread,
            originalRunId: fixture.secondPriorRunId,
            outcome: "completed",
          },
          {
            threadId: fixture.secondThread,
            originalRunId: fixture.secondFollowUpRunId,
            outcome: "resumed",
          },
        ]);

        // Repeating recovery stays idempotent with zero duplicate starts or inventory entries.
        yield* secondRecovery.recovery.stableUpdates.recover(attempt, allExited);
        yield* secondRecovery.worker.drain();
        assert.lengthOf(
          secondRecovery.providerCalls.filter((call) => call.op === "startTurn"),
          2,
        );
      }).pipe(Effect.provide(nodeLayer)),
  );

  it.effect(
    "P1-3 second crash after sealed cut recovery acknowledges deferred follow-up before worker drain delivers the follow-up without stranding it",
    () =>
      Effect.gen(function* () {
        const fixture = yield* setupSealedCutDeferredFollowUps("p1-3-boundary-post-ack");
        let firstRecoveryStartCount = 0;

        // First recovery finishes normally and closes scope before any worker drain.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const firstRecovery = yield* makeRuntime(
              fixture.database,
              "p1-3-boundary-post-ack-first",
              {
                providerProcesses: {
                  hasOtherLiveOwner: false,
                  observeProcess: allExited,
                },
              },
            );
            yield* firstRecovery.recovery.recover;
            const postAckInventory = yield* firstRecovery.recovery.stableUpdates.read(attempt);
            assert.equal(postAckInventory.status, "recovering");
            assert.deepEqual(
              postAckInventory.turns,
              [
                {
                  threadId: fixture.firstThread,
                  originalRunId: fixture.firstPriorRunId,
                  outcome: "completed",
                },
                {
                  threadId: fixture.firstThread,
                  originalRunId: fixture.firstFollowUpRunId,
                  outcome: "pending",
                },
                {
                  threadId: fixture.secondThread,
                  originalRunId: fixture.secondPriorRunId,
                  outcome: "completed",
                },
                {
                  threadId: fixture.secondThread,
                  originalRunId: fixture.secondFollowUpRunId,
                  outcome: "pending",
                },
              ],
              "first recovery must durably track both promoted follow-ups alongside prior completed runs",
            );
            yield* assertPendingUnclaimedPromotion(
              firstRecovery,
              fixture.dbPath,
              fixture.firstThread,
              fixture.firstPriorRunId,
              fixture.firstFollowUpRunId,
            );
            yield* assertPendingUnclaimedPromotion(
              firstRecovery,
              fixture.dbPath,
              fixture.secondThread,
              fixture.secondPriorRunId,
              fixture.secondFollowUpRunId,
            );
            const remainingWakes = yield* firstRecovery.sql<{ readonly thread_id: string }>`
              SELECT thread_id FROM mesura_stable_update_deferred_queue_wakes
            `;
            assert.lengthOf(
              remainingWakes,
              0,
              "normal first recovery must have acknowledged both deferred wakes before scope close",
            );
            firstRecoveryStartCount = firstRecovery.providerCalls.filter(
              (call) => call.op === "startTurn",
            ).length;
          }),
        );
        assert.equal(firstRecoveryStartCount, 0);

        // Fresh runtime reopens the temp DB and runs normal startup recovery with worker drain.
        const secondRecovery = yield* makeRuntime(
          fixture.database,
          "p1-3-boundary-post-ack-second",
          {
            providerProcesses: {
              hasOtherLiveOwner: false,
              observeProcess: allExited,
            },
          },
        );
        yield* secondRecovery.recovery.recover;
        yield* secondRecovery.worker.drain();

        for (const [thread, priorRunId, followUpRunId, expectedText] of [
          [
            fixture.firstThread,
            fixture.firstPriorRunId,
            fixture.firstFollowUpRunId,
            fixture.firstText,
          ],
          [
            fixture.secondThread,
            fixture.secondPriorRunId,
            fixture.secondFollowUpRunId,
            fixture.secondText,
          ],
        ] as const) {
          const proj = yield* secondRecovery.projection(thread);
          assert.equal(
            proj.runs.find((run) => run.id === priorRunId)?.status,
            "completed",
            `completed prior run on ${thread} must remain completed`,
          );
          assert.isFalse(
            proj.runs.some((run) => run.restartContinuationOfRunId === priorRunId),
            `completed prior run on ${thread} must not be accidentally resumed`,
          );
          const starts = secondRecovery.providerCalls.filter(
            (call) => call.op === "startTurn" && call.threadId === thread,
          );
          assert.lengthOf(
            starts,
            1,
            `acknowledged-but-unclaimed follow-up on ${thread} must deliver once on second startup (${yield* formatBoundaryEvidence(secondRecovery, thread, followUpRunId)})`,
          );
          assert.equal(starts[0]?.runId, followUpRunId);
          assert.equal(starts[0]?.text, expectedText);
        }

        // Before provider activity, both follow-ups stay pending alongside their prior completed runs.
        assert.deepEqual((yield* secondRecovery.recovery.stableUpdates.read(attempt)).turns, [
          {
            threadId: fixture.firstThread,
            originalRunId: fixture.firstPriorRunId,
            outcome: "completed",
          },
          {
            threadId: fixture.firstThread,
            originalRunId: fixture.firstFollowUpRunId,
            outcome: "pending",
          },
          {
            threadId: fixture.secondThread,
            originalRunId: fixture.secondPriorRunId,
            outcome: "completed",
          },
          {
            threadId: fixture.secondThread,
            originalRunId: fixture.secondFollowUpRunId,
            outcome: "pending",
          },
        ]);

        // Provider confirmation updates each follow-up independently without altering prior completed runs.
        yield* secondRecovery.emit(Provider.turnRunning(fixture.firstThread));
        yield* secondRecovery.emit(Provider.turnCompleted(fixture.firstThread));
        yield* secondRecovery.emit(Provider.turnRunning(fixture.secondThread));
        assert.deepEqual((yield* secondRecovery.recovery.stableUpdates.read(attempt)).turns, [
          {
            threadId: fixture.firstThread,
            originalRunId: fixture.firstPriorRunId,
            outcome: "completed",
          },
          {
            threadId: fixture.firstThread,
            originalRunId: fixture.firstFollowUpRunId,
            outcome: "completed",
          },
          {
            threadId: fixture.secondThread,
            originalRunId: fixture.secondPriorRunId,
            outcome: "completed",
          },
          {
            threadId: fixture.secondThread,
            originalRunId: fixture.secondFollowUpRunId,
            outcome: "resumed",
          },
        ]);

        // Duplicate recovery stays idempotent with zero additional starts.
        yield* secondRecovery.recovery.stableUpdates.recover(attempt, allExited);
        yield* secondRecovery.worker.drain();
        assert.lengthOf(
          secondRecovery.providerCalls.filter((call) => call.op === "startTurn"),
          2,
        );
      }).pipe(Effect.provide(nodeLayer)),
  );

  it.effect(
    "P1-3 second crash controls preserve explicit Stop, holds, exclusions, ownership blocks, uncertain sends, and ordinary-restart holds",
    () =>
      Effect.gen(function* () {
        const { dbPath, layer: database } = yield* makeDatabaseWithPath;
        const stoppedAfterPromoThread = Thread.ref("su-p1-3-ctrl-stop-after-promo");
        const heldBehindStopThread = Thread.ref("su-p1-3-ctrl-held-behind-stop");
        const failedHoldThread = Thread.ref("su-p1-3-ctrl-failed-hold");
        const blockedThread = Thread.ref("su-p1-3-ctrl-blocked");
        const excludedThread = Thread.ref("su-p1-3-ctrl-excluded");
        const uncertainThread = Thread.ref("su-p1-3-ctrl-uncertain");
        const blockedProcess = { pid: 4_194_329, startTime: "fixture-boot:129" };

        const { uncertainFollowUpRunId } = yield* Effect.scoped(
          Effect.gen(function* () {
            const before = yield* makeRuntime(database, "p1-3-ctrl-before");
            const exitedSessions: Array<ProviderSessionId> = [];

            for (const [thread, text] of [
              [stoppedAfterPromoThread, "Stopped after first-recovery promotion"],
              [failedHoldThread, "Held after provider failure"],
              [blockedThread, "Blocked by live owner"],
              [excludedThread, "Archived before cut"],
              [uncertainThread, "Attempted send with uncertain result"],
            ] as const) {
              yield* before.start(thread);
              yield* before.emit(Provider.turnRunning(thread));
              yield* before.send(Thread.queue(thread, text));
              const sessionId = (yield* before.projection(thread)).providerSessions[0]?.id;
              assert.isDefined(sessionId);
              if (thread !== blockedThread) exitedSessions.push(sessionId);
            }
            const blockedSessionId = (yield* before.projection(blockedThread)).providerSessions[0]
              ?.id;
            assert.isDefined(blockedSessionId);

            // Explicit Stop hold followed by a server turn that finishes during draining while
            // the user's queued message remains held.
            yield* before.start(heldBehindStopThread);
            yield* before.emit(Provider.turnRunning(heldBehindStopThread));
            yield* before.send(Thread.queue(heldBehindStopThread, "Explicitly held user queue"));
            yield* before.stopAndConfirm(heldBehindStopThread);
            yield* before.send(
              Thread.send(heldBehindStopThread, "Server turn while queue stays held", {
                createdBy: "agent",
                creationSource: "server",
              }),
            );
            yield* before.worker.drain();
            yield* before.emit(Provider.turnRunning(heldBehindStopThread));
            const heldSessionId = (yield* before.projection(heldBehindStopThread))
              .providerSessions[0]?.id;
            assert.isDefined(heldSessionId);
            exitedSessions.push(heldSessionId);

            const uncertainFollowUp = (yield* before.projection(uncertainThread)).runs.find(
              (run) => run.status === "queued",
            );
            assert.isDefined(uncertainFollowUp);

            yield* before.recovery.stableUpdates.begin(beginInput);
            yield* before.emit(Provider.turnCompleted(stoppedAfterPromoThread));
            yield* before.emit(Provider.turnCompleted(heldBehindStopThread));
            yield* before.emit(Provider.turnFailed(failedHoldThread, { message: "transient 502" }));
            yield* before.emit(Provider.turnCompleted(blockedThread));
            yield* before.emit(Provider.turnCompleted(excludedThread));
            yield* before.emit(Provider.turnCompleted(uncertainThread));
            yield* before.worker.drain();
            yield* before.send(Thread.archive(excludedThread));

            yield* before.recovery.stableUpdates.sealCut(attempt, [
              { owner: previousOwner, process: previousProcess, sessionIds: exitedSessions },
              {
                owner: previousOwner,
                process: blockedProcess,
                sessionIds: [blockedSessionId!],
              },
            ]);
            yield* before.recovery.reconcile("shutdown");

            return { uncertainFollowUpRunId: uncertainFollowUp.id };
          }),
        );

        // First recovery promotes stoppedAfterPromoThread and uncertainThread, stops the first,
        // and aborts mid-startTurn on uncertainThread after durable 'sending' intent commits.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const enteredUncertainSend = yield* Deferred.make<void>();
            const firstRecovery = yield* makeRuntime(database, "p1-3-ctrl-first", {
              providerProcesses: {
                hasOtherLiveOwner: false,
                observeProcess: (pid) =>
                  Effect.succeed(pid === blockedProcess.pid ? blockedProcess : ("exited" as const)),
              },
              onStartTurn: (view) =>
                view.threadId === uncertainThread
                  ? Deferred.succeed(enteredUncertainSend, undefined).pipe(
                      Effect.andThen(Effect.never),
                    )
                  : Effect.void,
            });
            yield* firstRecovery.recovery.recover;
            yield* firstRecovery.send(Thread.stop(stoppedAfterPromoThread));

            const drainFiber = yield* Effect.forkChild(firstRecovery.worker.drain());
            yield* Deferred.await(enteredUncertainSend);
            const intents = yield* readDeliveryIntentsFromSeparateConnection(
              dbPath,
              uncertainFollowUpRunId,
            );
            assert.isTrue(
              intents.some((row) => row.status === "sending"),
              "in-flight follow-up start must commit durable sending intent before crash",
            );
            yield* Fiber.interrupt(drainFiber);
            assert.deepEqual(
              firstRecovery.providerCalls
                .filter((call) => call.op === "startTurn")
                .map((call) => call.threadId),
              [uncertainThread],
              "only uncertainThread may attempt startTurn during first recovery",
            );
          }),
        );

        // Second startup must never deliver any of these six control threads.
        const secondRecovery = yield* makeRuntime(database, "p1-3-ctrl-second", {
          providerProcesses: {
            hasOtherLiveOwner: false,
            observeProcess: (pid) =>
              Effect.succeed(pid === blockedProcess.pid ? blockedProcess : ("exited" as const)),
          },
        });
        yield* secondRecovery.recovery.recover;
        yield* secondRecovery.worker.drain();
        assert.lengthOf(
          secondRecovery.providerCalls.filter((call) => call.op === "startTurn"),
          0,
          "second startup must not force delivery for Stop, holds, exclusions, blocks, or uncertain sends",
        );

        const ctrlInventory = yield* secondRecovery.recovery.stableUpdates.read(attempt);
        assert.equal(
          ctrlInventory.turns.find(
            (turn) =>
              turn.threadId === uncertainThread && turn.originalRunId === uncertainFollowUpRunId,
          )?.outcome,
          "pending",
          "uncertain follow-up send must remain traceable as pending",
        );
        const retryUncertain = yield* secondRecovery.recovery.stableUpdates
          .retryTurn(attempt, {
            threadId: uncertainThread,
            originalRunId: uncertainFollowUpRunId,
          })
          .pipe(Effect.result);
        assert.equal(
          retryUncertain._tag,
          "Failure",
          "targeted retry must refuse an uncertain follow-up delivery without provider evidence",
        );
        yield* secondRecovery.worker.drain();
        assert.lengthOf(
          secondRecovery.providerCalls.filter((call) => call.op === "startTurn"),
          0,
          "refused targeted retry must make zero provider starts",
        );
        assert.equal(
          ctrlInventory.turns.find(
            (turn) => turn.threadId === stoppedAfterPromoThread && turn.outcome === "stopped",
          )?.outcome,
          "stopped",
          "stopped promoted follow-up must record stopped alongside its completed prior run",
        );

        const heldBehindProj = yield* secondRecovery.projection(heldBehindStopThread);
        assert.isTrue(
          heldBehindProj.runs.some((run) => run.status === "queued" && run.queueHeld === true),
          "explicit user hold must remain queued with queueHeld",
        );
        const failedProj = yield* secondRecovery.projection(failedHoldThread);
        assert.isTrue(
          failedProj.runs.some((run) => run.status === "queued" && run.queueHeld === true),
          "failure hold must remain queued with queueHeld",
        );
        const remainingWakes = yield* secondRecovery.sql<{ readonly thread_id: string }>`
          SELECT thread_id FROM mesura_stable_update_deferred_queue_wakes
        `;
        assert.deepEqual(
          remainingWakes.map((row) => row.thread_id),
          [blockedThread],
          "blocked thread wake must stay unacknowledged",
        );

        // Ordinary-restart guard outside any stable update: an unstarted user message in starting
        // still rewinds to queued with queueHeld: true and does not auto-send.
        const ordinaryDb = yield* makeDatabase;
        const ordinaryThread = Thread.ref("su-p1-3-ctrl-ordinary");
        yield* Effect.scoped(
          Effect.gen(function* () {
            const before = yield* makeRuntime(ordinaryDb, "p1-3-ctrl-ordinary-before");
            yield* before.send(Thread.create(ordinaryThread));
            yield* before.send(Thread.send(ordinaryThread, "Unstarted prompt outside update"));
            const proj = yield* before.projection(ordinaryThread);
            assert.equal(proj.runs[0]?.status, "starting");
            assert.lengthOf(
              before.providerCalls.filter((call) => call.op === "startTurn"),
              0,
            );
          }),
        );
        const afterOrdinary = yield* makeRuntime(ordinaryDb, "p1-3-ctrl-ordinary-after");
        yield* afterOrdinary.recovery.recover;
        yield* afterOrdinary.worker.drain();
        assert.lengthOf(
          afterOrdinary.providerCalls.filter((call) => call.op === "startTurn"),
          0,
          "ordinary startup must keep unstarted user prompts held instead of auto-sending",
        );
        const ordinaryProj = yield* afterOrdinary.projection(ordinaryThread);
        assert.equal(ordinaryProj.runs[0]?.status, "queued");
        assert.isTrue(ordinaryProj.runs[0]?.queueHeld);
      }).pipe(Effect.provide(nodeLayer)),
  );

  it.effect(
    "P1-3 older recovering attempt never absorbs ordinary queue promotions, cancelled or expired cuts, abandoned drains, or unrelated unstarted work",
    () =>
      Effect.gen(function* () {
        const database = yield* makeDatabase;
        const olderAttempt = {
          environmentId: attempt.environmentId,
          updateId: "update-p1-3-older-recovering",
        };
        const cancelledAttempt = {
          environmentId: attempt.environmentId,
          updateId: "update-p1-3-cancelled",
        };
        const expiredAttempt = {
          environmentId: attempt.environmentId,
          updateId: "update-p1-3-expired",
        };
        const abandonedAttempt = {
          environmentId: attempt.environmentId,
          updateId: "update-p1-3-abandoned",
        };

        const olderThread = Thread.ref("su-p1-3-older-thread");
        const ordinaryQueueThread = Thread.ref("su-p1-3-older-ordinary-queue");
        const unrelatedPromptThread = Thread.ref("su-p1-3-older-unrelated-prompt");
        const cancelledCutThread = Thread.ref("su-p1-3-older-cancelled-cut");
        const expiredCutThread = Thread.ref("su-p1-3-older-expired-cut");
        const expiredBlockerThread = Thread.ref("su-p1-3-older-expired-blocker");
        const abandonedDrainThread = Thread.ref("su-p1-3-older-abandoned-drain");

        // 1. Complete and recover an older stable-update attempt so a recovering row stays present.
        const olderRunId = yield* Effect.scoped(
          Effect.gen(function* () {
            const first = yield* makeRuntime(database, "p1-3-older-1");
            const turn = yield* first.start(olderThread);
            yield* first.emit(Provider.turnRunning(olderThread));
            const sessionId = (yield* first.projection(olderThread)).providerSessions[0]?.id;
            assert.isDefined(sessionId);
            yield* first.recovery.stableUpdates.begin({ ...olderAttempt, packageId });
            yield* first.emit(Provider.turnCompleted(olderThread));
            yield* first.worker.drain();
            yield* first.recovery.stableUpdates.sealCut(olderAttempt, [
              { owner: previousOwner, process: previousProcess, sessionIds: [sessionId!] },
            ]);
            yield* first.recovery.reconcile("shutdown");
            return turn.runId;
          }),
        );

        // 2. Recover olderAttempt, then execute all five non-recovering paths while olderAttempt stays recovering.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const live = yield* makeRuntime(database, "p1-3-older-2", {
              providerProcesses: {
                hasOtherLiveOwner: false,
                observeProcess: allExited,
              },
            });
            yield* live.recovery.recover;
            assert.equal(
              (yield* live.recovery.stableUpdates.read(olderAttempt)).status,
              "recovering",
            );

            // Prepare active turns + queued follow-ups on the four follow-up threads and a blocker thread.
            for (const [thread, text] of [
              [ordinaryQueueThread, "Ordinary follow-up while older attempt is recovering"],
              [cancelledCutThread, "Follow-up deferred by cancelled cut"],
              [expiredCutThread, "Follow-up deferred by expired cut"],
              [abandonedDrainThread, "Follow-up deferred by abandoned drain"],
            ] as const) {
              yield* live.start(thread);
              yield* live.emit(Provider.turnRunning(thread));
              yield* live.send(Thread.queue(thread, text));
            }
            yield* live.start(expiredBlockerThread);
            yield* live.emit(Provider.turnRunning(expiredBlockerThread));
            yield* live.emit(
              Provider.approvalRequest(expiredBlockerThread, { id: "p1-3-older-expiry-appr" }),
            );

            yield* live.worker.drain();
            const initialStarts = live.providerCalls.filter(
              (call) => call.op === "startTurn",
            ).length;

            // (a) Ordinary queue promotion (no active cut): drain only checkpoint.capture so the
            // follow-up promotes to starting and remains unclaimed before crash.
            const afterOrdinarySeq = yield* live.eventSink.latestSequence();
            yield* live.emit(Provider.turnCompleted(ordinaryQueueThread));
            yield* live.worker.drain(1);
            yield* live.eventSink
              .stream({ afterSequence: afterOrdinarySeq, threadId: ordinaryQueueThread })
              .pipe(
                Stream.filter(
                  ({ event }) =>
                    event.type === "run.updated" && event.payload.status === "starting",
                ),
                Stream.take(1),
                Stream.runDrain,
              );
            assert.isTrue(
              (yield* live.projection(ordinaryQueueThread)).runs.some(
                (run) => run.status === "starting" && run.startedAt === null,
              ),
              "ordinary queue promotion must leave follow-up in starting before crash",
            );

            // (b) Unrelated accepted unstarted user prompt, left unclaimed before crash.
            yield* live.send(Thread.create(unrelatedPromptThread));
            yield* live.send(
              Thread.send(unrelatedPromptThread, "Unrelated prompt while older attempt recovers"),
            );

            // (c) Newer cut defers cancelledCutThread, then explicit cancel promotes it unclaimed.
            yield* live.recovery.stableUpdates.begin({ ...cancelledAttempt, packageId });
            yield* completeWithDeferredWakes(live, cancelledCutThread);
            yield* live.recovery.stableUpdates.cancel(cancelledAttempt);
            assert.isTrue(
              (yield* live.projection(cancelledCutThread)).runs.some(
                (run) => run.status === "starting" && run.startedAt === null,
              ),
              "cancelled cut must promote its deferred follow-up before crash",
            );

            // (d) Newer cut defers expiredCutThread, then 5-minute expiry promotes it unclaimed.
            yield* live.recovery.stableUpdates.begin({ ...expiredAttempt, packageId });
            yield* completeWithDeferredWakes(live, expiredCutThread);
            yield* TestClock.adjust("5 minutes");
            assert.equal(
              (yield* live.recovery.stableUpdates.read(expiredAttempt)).status,
              "deferred",
            );
            assert.isTrue(
              (yield* live.projection(expiredCutThread)).runs.some(
                (run) => run.status === "starting" && run.startedAt === null,
              ),
              "expired cut must promote its deferred follow-up before crash",
            );

            // (e) Newer cut defers abandonedDrainThread and crashes before sealCut.
            yield* live.recovery.stableUpdates.begin({ ...abandonedAttempt, packageId });
            yield* completeWithDeferredWakes(live, abandonedDrainThread);
            assert.equal(
              live.providerCalls.filter((call) => call.op === "startTurn").length,
              initialStarts,
              "none of the five unclaimed follow-ups/prompts may start before crash",
            );

            // Verify olderAttempt's inventory contains ONLY its own completed original run.
            assert.deepEqual((yield* live.recovery.stableUpdates.read(olderAttempt)).turns, [
              { threadId: olderThread, originalRunId: olderRunId, outcome: "completed" },
            ]);
          }),
        );

        // 3. First restart after abandoned drain: abandonedAttempt becomes deferred and wakes
        // abandonedDrainThread WITHOUT linking it to olderAttempt, then crashes before worker drain.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const restartOne = yield* makeRuntime(database, "p1-3-older-restart-1", {
              providerProcesses: {
                hasOtherLiveOwner: false,
                observeProcess: allExited,
              },
            });
            yield* restartOne.recovery.recover;
            assert.equal(
              (yield* restartOne.recovery.stableUpdates.read(abandonedAttempt)).status,
              "deferred",
            );
            assert.deepEqual(
              (yield* restartOne.recovery.stableUpdates.read(olderAttempt)).turns,
              [{ threadId: olderThread, originalRunId: olderRunId, outcome: "completed" }],
              "abandoned draining wake must never be attributed to an older recovering attempt",
            );
            const abandonedProj = yield* restartOne.projection(abandonedDrainThread);
            assert.isTrue(
              abandonedProj.runs.some((run) => run.status === "starting" && run.startedAt === null),
              "abandoned drain wake must promote its follow-up on first startup",
            );
            assert.lengthOf(
              restartOne.providerCalls.filter((call) => call.op === "startTurn"),
              0,
            );
          }),
        );

        // 4. Second restart + worker drain: every non-recovering thread follows ordinary restart
        // semantics (queued with queueHeld = true, zero auto-sends), and olderAttempt stays clean.
        const restartTwo = yield* makeRuntime(database, "p1-3-older-restart-2", {
          providerProcesses: {
            hasOtherLiveOwner: false,
            observeProcess: allExited,
          },
        });
        yield* restartTwo.recovery.recover;
        yield* restartTwo.worker.drain();

        assert.lengthOf(
          restartTwo.providerCalls.filter((call) => call.op === "startTurn"),
          0,
          "ordinary promotion, cancel, expiry, abandoned drain, and unrelated prompts must stay held on restart",
        );
        for (const thread of [
          ordinaryQueueThread,
          unrelatedPromptThread,
          cancelledCutThread,
          expiredCutThread,
          abandonedDrainThread,
        ]) {
          const proj = yield* restartTwo.projection(thread);
          assert.isTrue(
            proj.runs.some((run) => run.status === "queued" && run.queueHeld === true),
            `${thread} must remain held in the queue under ordinary restart rules`,
          );
        }
        assert.deepEqual(
          (yield* restartTwo.recovery.stableUpdates.read(olderAttempt)).turns,
          [{ threadId: olderThread, originalRunId: olderRunId, outcome: "completed" }],
          "older recovering attempt must remain free of unrelated turns",
        );
      }).pipe(Effect.provide(nodeLayer)),
  );

  it.effect(
    "P1-12 deadline expiry preserves blockers that arrived after begin even when admission runs first",
    () =>
      Effect.gen(function* () {
        const database = yield* makeDatabase;
        const blockedThread = Thread.ref("su-p1-12-late-approval");
        const idleThread = Thread.ref("su-p1-12-reopen-client");
        const runtime = yield* makeRuntime(database, "p1-12");
        yield* runtime.start(blockedThread);
        yield* runtime.emit(Provider.turnRunning(blockedThread));
        yield* runtime.send(Thread.create(idleThread));

        const updates = runtime.recovery.stableUpdates;
        // begin() records blockers_json = '[]' because no approval exists yet.
        yield* updates.begin(beginInput);
        assert.deepEqual((yield* updates.read(attempt)).blockers, []);

        // Approval arrives AFTER begin().
        yield* runtime.emit(
          Provider.approvalRequest(blockedThread, { id: "p1-12-late-approval-req" }),
        );

        // Advance to deadline: admission reopens immediately for new work, and the deferral
        // report MUST retain the late approval blocker instead of losing it to a lazy status flip.
        yield* TestClock.adjust("299 seconds");
        assert.equal(
          (yield* runtime.send(Thread.send(idleThread, "Too early")).pipe(Effect.result))._tag,
          "Failure",
        );
        yield* TestClock.adjust("1 second");
        yield* runtime.send(Thread.send(idleThread, "Admitted right at deadline"));

        const deferred = yield* updates.read(attempt);
        assert.equal(deferred.status, "deferred");
        assert.deepEqual(deferred.blockers, [{ kind: "approval", threadId: blockedThread }]);
      }).pipe(Effect.provide(nodeLayer)),
  );
});

type ReworkRuntime = Effect.Success<ReturnType<typeof makeRuntime>>;

const waitForSpan = <A, E, R>(work: Effect.Effect<A, E, R>, name: string) =>
  Effect.gen(function* () {
    const done = yield* Deferred.make<void>();
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        const end = span.end.bind(span);
        span.end = (...args) => {
          end(...args);
          if (span.name === name) Deferred.doneUnsafe(done, Effect.void);
        };
        return span;
      },
    });
    const result = yield* work.pipe(Effect.withTracer(tracer));
    yield* Deferred.await(done);
    return result;
  });

const makeScheduledFixture = Effect.fn("StableUpdateRework.makeScheduledFixture")(function* (
  runtime: ReworkRuntime,
  options: {
    readonly onGateRun?: () => Effect.Effect<{
      readonly code: number | null;
      readonly timedOut: boolean;
    }>;
  } = {},
) {
  const workers = yield* Ref.make(new Map<string, Effect.Effect<void>>());
  const gateRuns: Array<string> = [];
  const unimplemented = (name: string): Effect.Effect<never> =>
    Effect.die(new Error(`Unexpected call to ${name} in stable update rework schedule fixture`));
  const processRunnerLayer = Layer.succeed(ProcessRunner.ProcessRunner, {
    run: (input) =>
      Effect.gen(function* () {
        gateRuns.push(input.args.join(" "));
        const outcome =
          options.onGateRun === undefined
            ? { code: 0, timedOut: false }
            : yield* options.onGateRun();
        return {
          code: outcome.code === null ? null : ChildProcessSpawner.ExitCode(outcome.code),
          stdout: "",
          stderr: "",
          stdoutTruncated: false,
          stderrTruncated: false,
          stdoutInvalidUtf8: false,
          stderrInvalidUtf8: false,
          timedOut: outcome.timedOut,
        };
      }),
  });
  const threadLaunchLayer = Layer.succeed(ThreadLaunch.ThreadLaunchService, {
    launch: Effect.fn("StableUpdateRework.ThreadLaunch.launch")(() =>
      unimplemented("ThreadLaunch.launch"),
    ),
    checkWorktreeBase: Effect.fn("StableUpdateRework.ThreadLaunch.checkWorktreeBase")(
      () => Effect.void,
    ),
    isNonGitProject: Effect.fn("StableUpdateRework.ThreadLaunch.isNonGitProject")(() =>
      Effect.succeed(false),
    ),
    childWorktreeRepositories: Effect.fn(
      "StableUpdateRework.ThreadLaunch.childWorktreeRepositories",
    )(() => Effect.undefined),
    resolveClientWorkspaceStrategy: Effect.fn(
      "StableUpdateRework.ThreadLaunch.resolveClientWorkspaceStrategy",
    )((input) => Effect.succeed(input.workspaceStrategy)),
    retryPreparation: Effect.fn("StableUpdateRework.ThreadLaunch.retryPreparation")(() =>
      unimplemented("ThreadLaunch.retryPreparation"),
    ),
    prepareRun: Effect.fn("StableUpdateRework.ThreadLaunch.prepareRun")(() => Effect.void),
  });
  const managedFoldersLayer = Layer.succeed(ManagedProjectFolders.ManagedProjectFolders, {
    scratchRoot: Effect.succeedNone,
    settledScratchRoot: Effect.succeedNone,
    ensureScratchProject: unimplemented("ManagedProjectFolders.ensureScratchProject"),
    isScratchProject: Effect.fn("StableUpdateRework.ManagedProjectFolders.isScratchProject")(() =>
      Effect.succeed(false),
    ),
    folderForThread: Effect.fn("StableUpdateRework.ManagedProjectFolders.folderForThread")(
      () => Effect.succeedNone,
    ),
    namedProjectsRoot: "/stable-update-rework-fixture",
    createNamedProject: Effect.fn("StableUpdateRework.ManagedProjectFolders.createNamedProject")(
      () => unimplemented("ManagedProjectFolders.createNamedProject"),
    ),
  });
  const secretRequestsLayer = Layer.succeed(SecretRequests.SecretRequests, {
    answer: Effect.fn("StableUpdateRework.SecretRequests.answer")(() => Effect.void),
    savedRef: Effect.fn("StableUpdateRework.SecretRequests.savedRef")(() => Effect.succeedNone),
    consume: Effect.fn("StableUpdateRework.SecretRequests.consume")(() =>
      unimplemented("SecretRequests.consume"),
    ),
    saveToFile: Effect.fn("StableUpdateRework.SecretRequests.saveToFile")(() =>
      unimplemented("SecretRequests.saveToFile"),
    ),
    savePasted: Effect.fn("StableUpdateRework.SecretRequests.savePasted")(() =>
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
          processRunnerLayer,
          Layer.succeed(Scheduler.Scheduler, {
            register: Effect.fn("StableUpdateRework.Scheduler.register")(function* <E, R>(
              name: string,
              work: Effect.Effect<void, E, R>,
            ) {
              const ctx = yield* Effect.context<R>();
              yield* Ref.update(workers, (current) =>
                new Map(current).set(name, work.pipe(Effect.provideContext(ctx), Effect.orDie)),
              );
            }),
          }),
          nodeLayer,
        ),
      ),
    ),
  );
  return yield* Effect.gen(function* () {
    const schedule = yield* ScheduledTasks.ScheduledTaskService;
    const runWorker = (name: string) =>
      Effect.gen(function* () {
        const work = (yield* Ref.get(workers)).get(name);
        assert.isDefined(work, `worker ${name} registered`);
        yield* work;
      });
    return { schedule, runWorker, gateRuns };
  }).pipe(Effect.provideContext(context));
});

const webhookReq = (
  task: { readonly id: string; readonly webhook?: { readonly path: string } | undefined },
  payload: Record<string, unknown>,
  relayDeliveryId?: string,
): ScheduledTasks.WebhookTriggerRequest => {
  const bodyText = JSON.stringify(payload);
  return {
    hookId: task.id,
    token: task.webhook?.path.split("/").at(-1) ?? "",
    method: "POST",
    path: `/api/hooks/${task.id}`,
    query: "",
    headers: { "content-type": "application/json" },
    body: new TextEncoder().encode(bodyText),
    bodyText,
    ...(relayDeliveryId === undefined ? {} : { relayDeliveryId }),
  };
};

describe("Stable update rework Group 3: schedules and webhooks", () => {
  it.effect(
    "P1-2 rejects new webhooks before claiming replay key during cut and preserves accepted pending webhooks",
    () =>
      Effect.gen(function* () {
        const database = yield* makeDatabase;
        const thread = Thread.ref("su-p1-2-webhook-thread");
        const runtime = yield* makeRuntime(database, "p1-2");
        yield* runtime.send(Thread.create(thread));
        const { schedule, runWorker } = yield* makeScheduledFixture(runtime);

        const immediateTask = (yield* schedule.upsert({
          id: ScheduledTaskId.make("task:p1-2-immediate"),
          title: "Immediate hook",
          prompt: "Immediate: {{body.msg}}",
          enabled: true,
          schedule: { type: "webhook" },
          projectId,
          threadId: thread,
          workspaceStrategy: { type: "root" },
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
        })).task;

        const coalescedTask = (yield* schedule.upsert({
          id: ScheduledTaskId.make("task:p1-2-coalesced"),
          title: "Coalesced hook",
          prompt: "Coalesced: {{body.msg}}",
          enabled: true,
          schedule: {
            type: "webhook",
            dedupe: { coalesceKey: "{{body.id}}", coalesceWindowSeconds: 60 },
          },
          projectId,
          threadId: thread,
          workspaceStrategy: { type: "root" },
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
        })).task;

        // Accept a coalesced webhook BEFORE the cut begins.
        const preCutAccepted = yield* schedule.triggerWebhook(
          webhookReq(coalescedTask, { id: "evt-1", msg: "accepted-before-cut" }),
        );
        assert.equal(preCutAccepted._tag, "accepted");

        const updates = runtime.recovery.stableUpdates;
        yield* updates.begin(beginInput);

        // New webhook arriving during cut must be rejected BEFORE reserving its relay replay claim.
        const rejectedDuringCut = yield* schedule
          .triggerWebhook(
            webhookReq(immediateTask, { msg: "arrived-during-cut" }, "relay-during-cut-1"),
          )
          .pipe(Effect.result);
        assert.equal(rejectedDuringCut._tag, "Failure", "new webhook during cut must be refused");
        const relayClaims = yield* runtime.sql<{ readonly relay_delivery_id: string }>`
          SELECT relay_delivery_id
          FROM scheduled_task_webhook_relay_deliveries
          WHERE relay_delivery_id = 'relay-during-cut-1'
        `;
        assert.lengthOf(
          relayClaims,
          0,
          "refused webhook during cut must not reserve its relay replay claim",
        );

        // Pending accepted webhook reaching due time during cut MUST NOT be deleted or treated as started.
        yield* TestClock.adjust("65 seconds");
        yield* runWorker("webhook-coalescing");
        const pendingDuringCut = yield* runtime.sql<{ readonly delivery_id: string }>`
          SELECT delivery_id
          FROM scheduled_task_webhook_pending
          WHERE task_id = ${coalescedTask.id}
        `;
        assert.lengthOf(
          pendingDuringCut,
          1,
          "accepted pending webhook must be preserved across the cut, not deleted",
        );

        // Cancel the cut -> pending accepted webhook now dispatches cleanly!
        yield* updates.cancel(attempt);
        yield* waitForSpan(
          runWorker("webhook-coalescing"),
          "ScheduledTaskService.runWebhookDelivery",
        );
        yield* runtime.worker.drain();
        yield* runWorker("webhook-coalescing");
        const pendingAfterCancel = yield* runtime.sql<{ readonly delivery_id: string }>`
          SELECT delivery_id
          FROM scheduled_task_webhook_pending
          WHERE task_id = ${coalescedTask.id}
        `;
        assert.lengthOf(pendingAfterCancel, 0);
        const proj = yield* runtime.projection(thread);
        assert.isTrue(
          proj.messages.some((m) => m.text.includes("accepted-before-cut")),
          "preserved pending webhook must dispatch after cut cancels",
        );

        // And when the target thread has an ownership block, pending accepted webhooks are ALSO preserved.
        const blockedAccept = yield* schedule.triggerWebhook(
          webhookReq(coalescedTask, { id: "evt-blocked", msg: "accepted-before-block" }),
        );
        assert.equal(blockedAccept._tag, "accepted");
        const nowIso = DateTime.formatIso(yield* DateTime.now);
        yield* runtime.sql`
          INSERT INTO mesura_stable_update_blocked_threads (
            thread_id, environment_id, update_id, provider_session_id, reason, blocked_at
          ) VALUES (
            ${thread}, ${attempt.environmentId}, ${attempt.updateId}, NULL, 'process-exit-unknown', ${nowIso}
          )
        `;
        yield* TestClock.adjust("65 seconds");
        yield* waitForSpan(
          runWorker("webhook-coalescing"),
          "ScheduledTaskService.runWebhookDelivery",
        );
        const pendingWhileBlocked = yield* runtime.sql<{ readonly delivery_id: string }>`
          SELECT delivery_id
          FROM scheduled_task_webhook_pending
          WHERE task_id = ${coalescedTask.id}
        `;
        assert.lengthOf(
          pendingWhileBlocked,
          1,
          "accepted pending webhook must be preserved while target thread has an ownership block",
        );
        yield* runtime.sql`DELETE FROM mesura_stable_update_blocked_threads WHERE thread_id = ${thread}`;
        yield* waitForSpan(
          runWorker("webhook-coalescing"),
          "ScheduledTaskService.runWebhookDelivery",
        );
        yield* runtime.worker.drain();
        yield* runWorker("webhook-coalescing");
        assert.lengthOf(
          yield* runtime.sql<{ readonly delivery_id: string }>`
            SELECT delivery_id FROM scheduled_task_webhook_pending WHERE task_id = ${coalescedTask.id}
          `,
          0,
        );

        // And the previously refused relay delivery can now be accepted without hitting duplicate!
        const retriedRelay = yield* waitForSpan(
          schedule.triggerWebhook(
            webhookReq(immediateTask, { msg: "retried-after-cancel" }, "relay-during-cut-1"),
          ),
          "ScheduledTaskService.runWebhookDelivery",
        );
        assert.equal(retriedRelay._tag, "accepted");
        if (retriedRelay._tag === "accepted") {
          assert.equal(retriedRelay.outcome, "accepted");
        }
      }).pipe(Effect.provide(nodeLayer)),
  );

  it.effect(
    "P1-9 defers scheduled tasks and skips gate script when admission lookup fails or cut is closed, and preserves an already-started gated occurrence",
    () =>
      Effect.gen(function* () {
        const database = yield* makeDatabase;
        const thread = Thread.ref("su-p1-9-gated-thread");
        const runtime = yield* makeRuntime(database, "p1-9");
        yield* runtime.send(Thread.create(thread));
        const gateStarted = yield* Deferred.make<void>();
        const releaseGate = yield* Deferred.make<void>();
        let holdGate = false;
        const { schedule, runWorker, gateRuns } = yield* makeScheduledFixture(runtime, {
          onGateRun: () =>
            Effect.gen(function* () {
              if (holdGate) {
                yield* Deferred.succeed(gateStarted, undefined);
                yield* Deferred.await(releaseGate);
              }
              return { code: 0, timedOut: false };
            }),
        });

        // Seed project folder row so checkGate reaches ProcessRunner.run.
        const nowIso = DateTime.formatIso(yield* DateTime.now);
        yield* runtime.sql`
          INSERT OR REPLACE INTO projection_projects (
            project_id, title, workspace_root, default_model_selection_json, scripts_json, created_at, updated_at, deleted_at
          ) VALUES (
            ${projectId}, 'Fixture', '/tmp', NULL, '[]', ${nowIso}, ${nowIso}, NULL
          )
        `;

        const { task } = yield* schedule.upsert({
          id: ScheduledTaskId.make("task:p1-9-gated"),
          title: "Gated scheduled task",
          prompt: "Run gated check",
          enabled: true,
          schedule: { type: "interval", everyMs: 60_000 },
          gateScript: "true",
          projectId,
          threadId: thread,
          workspaceStrategy: { type: "root" },
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
        });

        const before = yield* schedule.find(task.id);
        assert.isNotNull(before);

        // Simulate admission table lookup failure (SQL error).
        yield* runtime.sql.unsafe(
          `ALTER TABLE mesura_stable_update_attempts RENAME TO mesura_stable_update_attempts_hidden`,
        );
        yield* TestClock.adjust("65 seconds");
        yield* runWorker("scheduled-tasks");
        yield* runtime.sql.unsafe(
          `ALTER TABLE mesura_stable_update_attempts_hidden RENAME TO mesura_stable_update_attempts`,
        );

        assert.lengthOf(gateRuns, 0, "gate script must not execute when admission lookup fails");
        const afterDbError = yield* schedule.find(task.id);
        assert.equal(afterDbError?.runCount, before.runCount);
        assert.equal(afterDbError?.nextRunAt, before.nextRunAt);

        // With cut actively closed, gate script must not execute either.
        const updates = runtime.recovery.stableUpdates;
        yield* updates.begin(beginInput);
        yield* runWorker("scheduled-tasks");
        assert.lengthOf(gateRuns, 0, "gate script must not execute while cut admission is closed");
        yield* updates.cancel(attempt);

        // Now start a gated occurrence BEFORE begin(): while gate is running, begin() starts
        // a cut. sealCut must see the running gate as a blocker; once the gate passes during cut,
        // cancelling the cut dispatches the accepted occurrence without re-running the gate script.
        holdGate = true;
        const firstRunDone = yield* Deferred.make<void>();
        const tracer = Tracer.make({
          span: (options) => {
            const span = new Tracer.NativeSpan(options);
            const end = span.end.bind(span);
            span.end = (...args) => {
              end(...args);
              if (span.name === "ScheduledTaskService.runTask") {
                Deferred.doneUnsafe(firstRunDone, Effect.void);
              }
            };
            return span;
          },
        });
        yield* runWorker("scheduled-tasks").pipe(Effect.withTracer(tracer));
        yield* Deferred.await(gateStarted);
        assert.lengthOf(gateRuns, 1);

        yield* updates.begin(beginInput);
        const sealDuringGate = yield* updates.sealCut(attempt, []).pipe(Effect.result);
        assert.equal(
          sealDuringGate._tag,
          "Failure",
          "sealCut must block while an accepted gate script is still running",
        );

        holdGate = false;
        yield* Deferred.succeed(releaseGate, undefined);
        // Wait for the in-flight runTask to record gate_passed and defer cleanly while cut is closed.
        yield* Deferred.await(firstRunDone);

        yield* updates.cancel(attempt);
        yield* waitForSpan(runWorker("scheduled-tasks"), "ScheduledTaskService.runTask");
        yield* runtime.worker.drain();
        assert.lengthOf(
          gateRuns,
          1,
          "an accepted gated occurrence preserved across the cut must not re-run its gate script",
        );
        const proj = yield* runtime.projection(thread);
        assert.isTrue(
          proj.messages.some((m) => m.text === "Run gated check"),
          "accepted gated occurrence must dispatch after cut cancels",
        );
      }).pipe(Effect.provide(nodeLayer)),
  );
});

describe("Stable update rework Group 4: outbox nextClaimableAt query plan", () => {
  it.effect(
    "P2-1 keeps indexed normal nextClaimableAt and computes cut drain deadline separately",
    () =>
      Effect.gen(function* () {
        const database = yield* makeDatabase;
        const context = yield* Layer.build(
          Layer.merge(EffectOutbox.layer.pipe(Layer.provide(database)), database),
        );
        yield* Effect.gen(function* () {
          const outbox = yield* EffectOutbox.EffectOutboxV2;
          const sql = yield* SqlClient.SqlClient;
          const now = yield* DateTime.now;
          const nowIso = DateTime.formatIso(now);
          const plus10s = DateTime.add(now, { seconds: 10 });
          const plus30s = DateTime.add(now, { seconds: 30 });
          const plus5m = DateTime.add(now, { minutes: 5 });
          const plus5mIso = DateTime.formatIso(plus5m);
          const t1 = Thread.ref("su-p2-1-t1");
          const t2 = Thread.ref("su-p2-1-t2");

          // Enqueue a delayed provider-turn.start on t1.
          yield* outbox.enqueue([
            {
              id: "effect:p2-1:start-1",
              commandId: CommandId.make("cmd:p2-1:1"),
              threadId: t1,
              request: { type: "provider-turn.start", runId: "run:p2-1:1" as RunId },
              availableAt: plus10s,
            },
          ]);

          // Normal operation (no cut, no blocks): returns plus10s via indexed fast path.
          const normalNext = yield* outbox.nextClaimableAt();
          assert.isTrue(Option.isSome(normalNext));
          assert.equal(
            DateTime.formatIso(Option.getOrThrow(normalNext)),
            DateTime.formatIso(plus10s),
          );

          // Active draining cut: held start effect waits until drain deadline (plus5m).
          yield* sql`
            INSERT INTO mesura_stable_update_attempts (
              environment_id, update_id, package_id, status, started_at, deadline_at, updated_at, blockers_json, processes_json
            ) VALUES (
              'env-p2-1', 'upd-p2-1', 'pkg', 'draining', ${nowIso}, ${plus5mIso}, ${nowIso}, '[]', '[]'
            )
          `;
          const drainingNext = yield* outbox.nextClaimableAt();
          assert.isTrue(Option.isSome(drainingNext));
          assert.equal(DateTime.formatIso(Option.getOrThrow(drainingNext)), plus5mIso);

          // Adding an unheld interrupt effect at plus30s returns plus30s (earlier than drain deadline).
          yield* outbox.enqueue([
            {
              id: "effect:p2-1:interrupt-2",
              commandId: CommandId.make("cmd:p2-1:2"),
              threadId: t2,
              request: {
                type: "provider-turn.interrupt",
                providerSessionId: ProviderSessionId.make("session:p2-1"),
                providerThreadId: ProviderThreadId.make("pthread:p2-1"),
                providerTurnId: ProviderTurnId.make("pturn:p2-1"),
              },
              availableAt: plus30s,
            },
          ]);
          const drainingWithInterrupt = yield* outbox.nextClaimableAt();
          assert.isTrue(Option.isSome(drainingWithInterrupt));
          assert.equal(
            DateTime.formatIso(Option.getOrThrow(drainingWithInterrupt)),
            DateTime.formatIso(plus30s),
          );

          // Remove the interrupt and seal the cut -> held start is excluded, nextClaimableAt is None.
          yield* sql`DELETE FROM orchestration_v2_effect_outbox WHERE effect_id = 'effect:p2-1:interrupt-2'`;
          yield* sql`UPDATE mesura_stable_update_attempts SET status = 'cut' WHERE update_id = 'upd-p2-1'`;
          const cutNext = yield* outbox.nextClaimableAt();
          assert.isTrue(Option.isNone(cutNext));

          // Clear cut and block t1 -> t1's start is excluded, while an unblocked t2 start at plus30s is returned.
          yield* sql`UPDATE mesura_stable_update_attempts SET status = 'recovering' WHERE update_id = 'upd-p2-1'`;
          yield* sql`
            INSERT INTO mesura_stable_update_blocked_threads (
              thread_id, environment_id, update_id, provider_session_id, reason, blocked_at
            ) VALUES (
              ${t1}, 'env-p2-1', 'upd-p2-1', NULL, 'process-exit-unknown', ${nowIso}
            )
          `;
          assert.isTrue(Option.isNone(yield* outbox.nextClaimableAt()));
          yield* outbox.enqueue([
            {
              id: "effect:p2-1:start-2",
              commandId: CommandId.make("cmd:p2-1:3"),
              threadId: t2,
              request: { type: "provider-turn.start", runId: "run:p2-1:3" as RunId },
              availableAt: plus30s,
            },
          ]);
          const blockedWithOther = yield* outbox.nextClaimableAt();
          assert.isTrue(Option.isSome(blockedWithOther));
          assert.equal(
            DateTime.formatIso(Option.getOrThrow(blockedWithOther)),
            DateTime.formatIso(plus30s),
          );
        }).pipe(Effect.provideContext(context));
      }).pipe(Effect.provide(nodeLayer)),
  );
});
