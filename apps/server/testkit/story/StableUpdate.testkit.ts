import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert } from "@effect/vitest";
import { CommandId, MessageId, ProjectId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Quiescence from "@t3tools/shared/Quiescence";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as SqlitePersistence from "../../src/persistence/Sqlite.ts";
import * as ProviderProcesses from "../../src/process/providerProcesses.ts";
import * as EffectWorker from "../../src/orchestration-v2/EffectWorker.ts";
import * as EventSink from "../../src/orchestration-v2/EventSink.ts";
import * as Orchestrator from "../../src/orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../src/orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../../src/orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderRuntimeRecovery from "../../src/orchestration-v2/ProviderRuntimeRecoveryService.ts";
import * as ThreadCommandExecutor from "../../src/orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagement from "../../src/orchestration-v2/ThreadManagementService.ts";
import type * as StableUpdateInventory from "../../src/stableUpdates/inventory.ts";
import * as ProviderReplayHarness from "../ProviderReplayHarness.ts";
import * as Calls from "./Calls.ts";
import { ProviderEvents, type ProviderEventBuilder } from "./ProviderEvents.ts";
import type { ProviderOpName } from "./ProviderOps.ts";
import * as StubAdapter from "./StubAdapter.ts";
import { type CommandBuilder, type CommandContext, Thread } from "./ThreadCommands.ts";

const isTurnStartError = Schema.is(ProviderAdapter.ProviderAdapterTurnStartError);

export const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "test-model" };
export const projectId = ProjectId.make("project:stable-update-fence");
export const attempt = { environmentId: "fixture-environment", updateId: "fixture-update" };
export const packageId = "fixture-prepared-package";

export function updateLifecycle(
  recovery: ProviderRuntimeRecovery.ProviderRuntimeRecoveryService["Service"],
): StableUpdateInventory.StableUpdateLifecycle {
  const lifecycle = recovery.stableUpdates;
  assert.isDefined(lifecycle, "the server recovery service exposes the stable-update lifecycle");
  return lifecycle;
}

// Values above Linux PID_MAX keep this fixture entirely separate from live host processes.
export const previousOwner = { pid: 4_194_305, startTime: "fixture-boot:100" };
export const previousProcess = { pid: 4_194_306, startTime: "fixture-boot:101" };
export const allExited: StableUpdateInventory.ObserveProcess = () => Effect.succeed("exited");

export const makeDatabaseWithPath = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-stable-update-fence-" });
  const dbPath = path.join(directory, "state.sqlite");
  return {
    dbPath,
    layer: SqlitePersistence.layerFromPath(dbPath).pipe(Layer.provide(nodeLayer)),
  };
});

export const makeDatabase = Effect.map(makeDatabaseWithPath, ({ layer }) => layer);

export interface StableUpdateRuntimeOptions {
  readonly failStartFor?: ThreadId;
  readonly unrecoverableFor?: ThreadId;
  readonly continueThreadsAfterServerUpdate?: boolean;
  readonly projectOverrides?: Record<
    string,
    { readonly continueThreadsAfterServerUpdate?: boolean }
  >;
  readonly sharedSession?: boolean;
  readonly providerProcesses?: ProviderProcesses.ProviderProcessesShape;
  readonly wrapProjectionStore?: ProviderReplayHarness.ProviderReplayLayerOptions["wrapProjectionStore"];
  readonly onStartTurn?: (view: {
    readonly threadId: ThreadId;
    readonly runId?: string;
    readonly text?: string;
  }) => Effect.Effect<void, ProviderAdapter.ProviderAdapterTurnStartError | Error>;
}

export const makeRuntime = Effect.fn("StableUpdateFence.makeRuntime")(function* (
  databaseLayer: NonNullable<ProviderReplayHarness.ProviderReplayLayerOptions["databaseLayer"]>,
  generation: string,
  options: StableUpdateRuntimeOptions = {},
) {
  const turns = new Map<ThreadId, StubAdapter.StubTurn>();
  const providerCalls: Array<{
    readonly op: ProviderOpName;
    readonly threadId: ThreadId;
    readonly runId?: string;
    readonly text?: string;
  }> = [];
  const interruptWaiters = new Map<ThreadId, Deferred.Deferred<void>>();
  const calls = Calls.make(Quiescence.makeController().tracker);
  const adapter = StubAdapter.make({
    key: modelSelection.instanceId,
    config: {
      capabilities: {
        sessions: { supportsMultipleProviderThreadsPerSession: options.sharedSession === true },
      },
    },
    turns,
    calls: {
      ...calls,
      suspend: (op, view) =>
        Effect.gen(function* () {
          const text = "text" in view && typeof view.text === "string" ? view.text : undefined;
          const runId = "runId" in view && typeof view.runId === "string" ? view.runId : undefined;
          providerCalls.push({
            op,
            threadId: view.threadId,
            ...(runId === undefined ? {} : { runId }),
            ...(text === undefined ? {} : { text }),
          });
          if (op === "interruptTurn") {
            const waiter = interruptWaiters.get(view.threadId);
            if (waiter !== undefined) {
              interruptWaiters.delete(view.threadId);
              Deferred.doneUnsafe(waiter, Effect.void);
            }
          }
          if (op === "startTurn" && options.onStartTurn !== undefined) {
            yield* options
              .onStartTurn({
                threadId: view.threadId,
                ...(runId === undefined ? {} : { runId }),
                ...(text === undefined ? {} : { text }),
              })
              .pipe(
                Effect.mapError((cause) =>
                  isTurnStartError(cause)
                    ? cause
                    : new ProviderAdapter.ProviderAdapterTurnStartError({
                        driver: view.driver,
                        threadId: view.threadId,
                        providerThreadId:
                          "providerThreadId" in view ? view.providerThreadId : ("" as never),
                        runId: ("runId" in view ? view.runId : "") as never,
                        cause,
                      }),
                ),
              );
          }
          if (
            op === "startTurn" &&
            view.threadId === options.failStartFor &&
            "providerThreadId" in view &&
            "runId" in view
          ) {
            return yield* new ProviderAdapter.ProviderAdapterTurnStartError({
              driver: view.driver,
              threadId: view.threadId,
              providerThreadId: view.providerThreadId,
              runId: view.runId,
              refusedBeforePrompt: true,
              cause: "synthetic provider refused the continuation",
            });
          }
          return undefined;
        }),
    },
  });
  const runtimeLayer = ProviderReplayHarness.layerWithRegistry(
    { name: `stable-update-${generation}` },
    ProviderAdapterRegistry.layerFromAdapters([
      {
        ...adapter,
        openSession: (input) =>
          adapter.openSession(input).pipe(
            Effect.map((session) => ({
              ...session,
              ...(input.threadId === options.unrecoverableFor
                ? { canResumeAfterRestart: false }
                : {}),
              ensureThread: (thread) =>
                session
                  .ensureThread(thread)
                  .pipe(
                    Effect.map((providerThread) =>
                      thread.threadId === options.unrecoverableFor
                        ? { ...providerThread, nativeThreadRef: null }
                        : providerThread,
                    ),
                  ),
            })),
          ),
      },
    ]),
    {
      databaseLayer,
      runEffectWorker: false,
      continueThreadsAfterServerUpdate: options.continueThreadsAfterServerUpdate ?? true,
      ...(options.projectOverrides === undefined
        ? {}
        : { settings: { projectSettingsOverrides: options.projectOverrides } }),
      ...(options.wrapProjectionStore === undefined
        ? {}
        : { wrapProjectionStore: options.wrapProjectionStore }),
      textGeneration: {
        generateThreadTitle: () => Effect.succeed({ title: "Stable update fixture" }),
      },
    },
  );
  const providedLayer =
    options.providerProcesses === undefined
      ? Layer.merge(runtimeLayer, databaseLayer)
      : Layer.merge(runtimeLayer, databaseLayer).pipe(
          Layer.provide(
            Layer.succeed(ProviderProcesses.ProviderProcesses, options.providerProcesses),
          ),
        );
  const context = yield* Layer.build(providedLayer);
  return yield* Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const eventSink = yield* EventSink.EventSinkV2;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const threadCommandExecutor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
    const sql = yield* SqlClient.SqlClient;
    const threadManagement = yield* ThreadManagement.ThreadManagementService;
    let sequence = 0;
    const commands: CommandContext = {
      orchestrator,
      defaultModel: modelSelection,
      defaultProjectId: projectId,
      nextCommandId: (prefix) =>
        CommandId.make(`stable-update:${generation}:${prefix}:${++sequence}`),
      nextMessageId: (prefix) =>
        MessageId.make(`stable-update:${generation}:${prefix}:${++sequence}`),
    };
    const send = Effect.fn("StableUpdateFence.dispatch")(function* (
      builder: CommandBuilder,
      overrideProjectId?: ProjectId,
    ) {
      const ctx =
        overrideProjectId === undefined
          ? commands
          : { ...commands, defaultProjectId: overrideProjectId };
      const command =
        builder.peerId === undefined
          ? yield* builder.build(ctx, builder.threadId)
          : yield* builder.build(ctx, builder.threadId, builder.peerId);
      return yield* orchestrator.dispatch(command);
    });
    const emit = Effect.fn("StableUpdateFence.emit")(function* (builder: ProviderEventBuilder) {
      const turn = turns.get(builder.threadId);
      assert.isDefined(turn, `the provider accepted a turn on ${builder.threadId}`);
      const event = yield* builder.build(turn, commands);
      const afterSequence = yield* eventSink.latestSequence();
      yield* Queue.offerAll(turn.session, event.events);
      const ingested = event.ingested;
      if (ingested !== undefined) {
        yield* eventSink.stream({ afterSequence, threadId: builder.threadId }).pipe(
          Stream.filter(({ event: stored }) => ingested(stored)),
          Stream.take(1),
          Stream.runDrain,
        );
      }
    });
    const start = Effect.fn("StableUpdateFence.start")(function* (
      threadId: ThreadId,
      overrideProjectId?: ProjectId,
    ) {
      yield* send(Thread.create(threadId), overrideProjectId);
      yield* send(Thread.send(threadId, `Original task on ${threadId}`), overrideProjectId);
      yield* worker.drain();
      const turn = turns.get(threadId);
      assert.isDefined(turn, `the provider accepted the original turn on ${threadId}`);
      return turn;
    });
    const awaitInterrupt = Effect.fn("StableUpdateFence.awaitInterrupt")(function* (
      threadId: ThreadId,
    ) {
      if (providerCalls.some((call) => call.op === "interruptTurn" && call.threadId === threadId)) {
        return;
      }
      const deferred = yield* Deferred.make<void>();
      interruptWaiters.set(threadId, deferred);
      yield* Deferred.await(deferred);
    });
    const stopAndConfirm = Effect.fn("StableUpdateFence.stopAndConfirm")(function* (
      threadId: ThreadId,
    ) {
      yield* send(Thread.stop(threadId));
      const drain = yield* Effect.forkChild(worker.drain());
      yield* awaitInterrupt(threadId);
      yield* emit(ProviderEvents.turnInterrupted(threadId));
      yield* Fiber.join(drain);
    });
    return {
      orchestrator,
      recovery,
      worker,
      eventSink,
      projections,
      threadCommandExecutor,
      sql,
      threadManagement,
      providerCalls,
      turns,
      commands,
      send,
      emit,
      start,
      awaitInterrupt,
      stopAndConfirm,
      projection: orchestrator.getThreadProjection,
    };
  }).pipe(Effect.provideContext(context));
});

export const nodeLayer = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
