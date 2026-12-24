// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Standalone Phase 6 orchestration rehearsal runner executes real Phase 1 Effect services under apps/server.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { CommandId, EventId, MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Quiescence from "@t3tools/shared/Quiescence";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";

import * as EffectWorker from "../src/orchestration-v2/EffectWorker.ts";
import * as EventSink from "../src/orchestration-v2/EventSink.ts";
import * as Orchestrator from "../src/orchestration-v2/Orchestrator.ts";
import { planProjectCommand } from "../src/orchestration-v2/ProjectCommands.ts";
import * as ProjectStore from "../src/orchestration-v2/ProjectStore.ts";
import * as ProviderAdapterRegistry from "../src/orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderRuntimeRecovery from "../src/orchestration-v2/ProviderRuntimeRecoveryService.ts";
import * as Calls from "./story/Calls.ts";
import { ProviderEvents, type ProviderEventBuilder } from "./story/ProviderEvents.ts";
import type { ProviderOpName } from "./story/ProviderOps.ts";
import * as StubAdapter from "./story/StubAdapter.ts";
import { type CommandBuilder, type CommandContext, Thread } from "./story/ThreadCommands.ts";
import type * as StableUpdateInventory from "../src/stableUpdates/inventory.ts";
import { layerStableUpdateRehearsalRuntime } from "./StableUpdateRehearsalRuntime.ts";

export interface RehearsalTurnSpec {
  readonly threadId: string;
  readonly originalRunId: string;
}

export interface RehearsalProviderScript {
  readonly parent: RehearsalTurnSpec;
  readonly delegation: RehearsalTurnSpec & { readonly parentThreadId: string };
  readonly queuedMessageId: string;
  readonly approval?: RehearsalTurnSpec & { readonly requestId: string };
  readonly confirmedWriteId: string;
}

export interface RehearsalInventoryTurnRecord {
  readonly threadId: string;
  readonly originalRunId: string;
  readonly orchestrationThreadId: string;
  readonly orchestrationOriginalRunId: string;
  readonly continuationRunId?: string;
  readonly outcome: string;
}

export interface RehearsalOrchestrationBindings {
  readonly parent: {
    readonly threadId: string;
    readonly originalRunId: string;
    readonly orchestrationThreadId: string;
    readonly orchestrationOriginalRunId: string;
  };
  readonly delegation: {
    readonly parentThreadId: string;
    readonly threadId: string;
    readonly originalRunId: string;
    readonly orchestrationThreadId: string;
    readonly orchestrationOriginalRunId: string;
  };
  readonly queuedMessageId: string;
  readonly approval?: {
    readonly threadId: string;
    readonly originalRunId: string;
    readonly requestId: string;
    readonly orchestrationThreadId: string;
    readonly orchestrationOriginalRunId: string;
  };
  readonly confirmedWriteId: string;
}

export interface RehearsalApprovalBarrierEvidence {
  readonly checked: boolean;
  readonly cutBlocked: boolean;
  readonly blockerKinds: ReadonlyArray<string>;
  readonly responseCount: number;
}

export interface RehearsalPreparedOrchestration {
  readonly dbPath: string;
  readonly environmentId: string;
  readonly updateId: string;
  readonly packageId: string;
  readonly bindings: RehearsalOrchestrationBindings;
  readonly originalInventory: ReadonlyArray<RehearsalInventoryTurnRecord>;
  readonly approvalBarrier?: RehearsalApprovalBarrierEvidence;
  readonly confirmedWriteRecordedAt: string;
}

export interface RehearsalProviderEvidence {
  readonly originalRun: {
    readonly threadId: string;
    readonly originalRunId: string;
    readonly orchestrationThreadId: string;
    readonly orchestrationOriginalRunId: string;
    readonly continuationRunId: string | null;
    readonly accepted: boolean;
    readonly activityObserved: boolean;
    readonly stopConfirmed: boolean;
    readonly outcome: string;
    readonly executorStarts: number;
  };
  readonly delegatedRun: {
    readonly parentThreadId: string;
    readonly threadId: string;
    readonly originalRunId: string;
    readonly orchestrationThreadId: string;
    readonly orchestrationOriginalRunId: string;
    readonly continuationRunId: string | null;
    readonly accepted: boolean;
    readonly activityObserved: boolean;
    readonly outcome: string;
    readonly executorStarts: number;
  };
  readonly queuedFollowUp: {
    readonly messageId: string;
    readonly acceptedCount: number;
    readonly deliveryCount: number;
  };
  readonly pendingApproval?: {
    readonly threadId: string;
    readonly originalRunId: string;
    readonly requestId: string;
    readonly outcome: string;
    readonly responseCount: number;
    readonly cutBlockedInBarrierScenario: boolean;
  };
  readonly confirmedWrite: {
    readonly id: string;
    readonly count: number;
    readonly countsPerDatabase: ReadonlyArray<number>;
  };
}

export interface RehearsalCompletedOrchestration {
  readonly recoveredTurns: ReadonlyArray<RehearsalInventoryTurnRecord>;
  readonly providerRehearsal: RehearsalProviderEvidence;
  readonly recoveredAt: string;
}

const MODEL_SELECTION = { instanceId: ProviderInstanceId.make("codex"), model: "rehearsal-model" };
const PROJECT_ID = ProjectId.make("project:phase-six-rehearsal");
const PREVIOUS_OWNER = { pid: 4_194_305, startTime: "rehearsal-boot:100" };
const PREVIOUS_PROCESS = { pid: 4_194_306, startTime: "rehearsal-boot:101" };
const ALL_EXITED: StableUpdateInventory.ObserveProcess = () => Effect.succeed("exited");
const NODE_LAYER = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  Logger.layer([], { mergeWithExisting: false }),
);

interface ProviderCallLog {
  readonly op: ProviderOpName;
  readonly threadId: ThreadId;
  readonly runId?: string;
}

const makeRehearsalRuntime = Effect.fn("Phase6Rehearsal.makeRuntime")(function* (
  dbPath: string | ":memory:",
  generation: string,
  workspaceDir: string,
) {
  NodeFS.mkdirSync(workspaceDir, { recursive: true });
  const turns = new Map<ThreadId, StubAdapter.StubTurn>();
  const providerCalls: Array<ProviderCallLog> = [];
  const interruptWaiters = new Map<ThreadId, Deferred.Deferred<void>>();
  const calls = Calls.make(Quiescence.makeController().tracker);
  const adapter = StubAdapter.make({
    key: MODEL_SELECTION.instanceId,
    config: {},
    turns,
    calls: {
      ...calls,
      suspend: (op, view) =>
        Effect.sync(() => {
          const runId = "runId" in view && typeof view.runId === "string" ? view.runId : undefined;
          providerCalls.push({
            op,
            threadId: view.threadId,
            ...(runId === undefined ? {} : { runId }),
          });
          if (op === "interruptTurn") {
            const waiter = interruptWaiters.get(view.threadId);
            if (waiter !== undefined) {
              interruptWaiters.delete(view.threadId);
              Deferred.doneUnsafe(waiter, Effect.void);
            }
          }
          return undefined;
        }),
    },
  });
  const context = yield* Layer.build(
    layerStableUpdateRehearsalRuntime({
      name: `phase-six-${generation}`,
      dbPath,
      workspaceDir,
      registryLayer: ProviderAdapterRegistry.layerFromAdapters([adapter]),
    }),
  );
  return yield* Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    const eventSink = yield* EventSink.EventSinkV2;
    let sequence = 0;
    const commands: CommandContext = {
      orchestrator,
      defaultModel: MODEL_SELECTION,
      defaultProjectId: PROJECT_ID,
      nextCommandId: (prefix) => CommandId.make(`phase6:${generation}:${prefix}:${++sequence}`),
      nextMessageId: (prefix) => MessageId.make(`phase6:${generation}:${prefix}:${++sequence}`),
    };
    const send = Effect.fn("Phase6Rehearsal.send")(function* (builder: CommandBuilder) {
      const command =
        builder.peerId === undefined
          ? yield* builder.build(commands, builder.threadId)
          : yield* builder.build(commands, builder.threadId, builder.peerId);
      return yield* orchestrator.dispatch(command);
    });
    const emit = Effect.fn("Phase6Rehearsal.emit")(function* (builder: ProviderEventBuilder) {
      const turn = turns.get(builder.threadId);
      if (turn === undefined) {
        return yield* Effect.die(new Error(`No active stub turn for ${builder.threadId}`));
      }
      const event = yield* builder.build(turn, commands);
      const afterSequence = yield* eventSink.latestSequence();
      yield* Queue.offerAll(turn.session, event.events);
      if (event.ingested !== undefined) {
        yield* eventSink.stream({ afterSequence, threadId: builder.threadId }).pipe(
          Stream.filter(({ event: stored }) => event.ingested!(stored)),
          Stream.take(1),
          Stream.runDrain,
        );
      }
    });
    const start = Effect.fn("Phase6Rehearsal.start")(function* (threadId: ThreadId) {
      yield* send(Thread.create(threadId));
      yield* send(Thread.send(threadId, `Original task on ${threadId}`));
      yield* worker.drain();
      const turn = turns.get(threadId);
      if (turn === undefined) {
        return yield* Effect.die(new Error(`Provider did not accept turn for ${threadId}`));
      }
      return turn;
    });
    const awaitInterrupt = Effect.fn("Phase6Rehearsal.awaitInterrupt")(function* (
      threadId: ThreadId,
    ) {
      if (providerCalls.some((call) => call.op === "interruptTurn" && call.threadId === threadId)) {
        return;
      }
      const deferred = yield* Deferred.make<void>();
      interruptWaiters.set(threadId, deferred);
      yield* Deferred.await(deferred);
    });
    const stopAndConfirm = Effect.fn("Phase6Rehearsal.stopAndConfirm")(function* (
      threadId: ThreadId,
    ) {
      yield* send(Thread.stop(threadId));
      const drain = yield* Effect.forkChild(worker.drain());
      yield* awaitInterrupt(threadId);
      yield* emit(ProviderEvents.turnInterrupted(threadId));
      yield* Fiber.join(drain);
    });
    const lifecycle = recovery.stableUpdates;
    if (lifecycle === undefined) {
      return yield* Effect.die(
        new Error("ProviderRuntimeRecoveryService does not expose stableUpdates lifecycle."),
      );
    }
    return {
      orchestrator,
      recovery,
      lifecycle,
      worker,
      providerCalls,
      turns,
      commands,
      send,
      emit,
      start,
      stopAndConfirm,
    };
  }).pipe(Effect.provideContext(context));
});

function recordConfirmedWriteOnce(databasePaths: ReadonlyArray<string>, writeId: string): void {
  for (const dbPath of databasePaths) {
    using db = new NodeSqlite.DatabaseSync(dbPath);
    const existing = db
      .prepare("SELECT COUNT(*) AS count FROM events WHERE event = ?")
      .get(writeId) as { readonly count: number } | undefined;
    if ((existing?.count ?? 0) === 0) {
      db.prepare("INSERT INTO events VALUES (?)").run(writeId);
    }
  }
}

function countDatabaseEventRows(
  databasePaths: ReadonlyArray<string>,
  eventValue: string,
): ReadonlyArray<number> {
  return databasePaths.map((dbPath) => {
    using db = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
    const row = db
      .prepare("SELECT COUNT(*) AS count FROM events WHERE event = ?")
      .get(eventValue) as { readonly count: number } | undefined;
    return Number(row?.count ?? 0);
  });
}

function mapInventoryTurns(
  turns: ReadonlyArray<{
    readonly threadId: string;
    readonly originalRunId: string;
    readonly continuationRunId?: string | null | undefined;
    readonly outcome: string;
  }>,
  bindings: RehearsalOrchestrationBindings,
): ReadonlyArray<RehearsalInventoryTurnRecord> {
  const byOrchestrationThread = new Map<
    string,
    { readonly threadId: string; readonly originalRunId: string }
  >([
    [
      bindings.parent.orchestrationThreadId,
      { threadId: bindings.parent.threadId, originalRunId: bindings.parent.originalRunId },
    ],
    [
      bindings.delegation.orchestrationThreadId,
      { threadId: bindings.delegation.threadId, originalRunId: bindings.delegation.originalRunId },
    ],
    ...(bindings.approval === undefined
      ? []
      : [
          [
            bindings.approval.orchestrationThreadId,
            {
              threadId: bindings.approval.threadId,
              originalRunId: bindings.approval.originalRunId,
            },
          ] as const,
        ]),
  ]);

  return turns.map((entry) => {
    const logical = byOrchestrationThread.get(entry.threadId);
    return {
      threadId: logical?.threadId ?? entry.threadId,
      originalRunId: logical?.originalRunId ?? entry.originalRunId,
      orchestrationThreadId: entry.threadId,
      orchestrationOriginalRunId: entry.originalRunId,
      ...(entry.continuationRunId === null || entry.continuationRunId === undefined
        ? {}
        : { continuationRunId: entry.continuationRunId }),
      outcome: entry.outcome,
    };
  });
}

async function verifyApprovalBarrierBlocksCut(input: {
  readonly workspaceDir: string;
  readonly environmentId: string;
  readonly updateId: string;
  readonly packageId: string;
  readonly approval: NonNullable<RehearsalProviderScript["approval"]>;
}): Promise<RehearsalApprovalBarrierEvidence> {
  const program = Effect.scoped(
    Effect.gen(function* () {
      const runtime = yield* makeRehearsalRuntime(
        ":memory:",
        "approval-barrier",
        input.workspaceDir,
      );
      const approvalThread = ThreadId.make(input.approval.threadId);
      const turn = yield* runtime.start(approvalThread);
      yield* runtime.emit(ProviderEvents.turnRunning(approvalThread));
      yield* runtime.emit(
        ProviderEvents.approvalRequest(approvalThread, { id: input.approval.requestId }),
      );
      const attemptKey = {
        environmentId: input.environmentId,
        updateId: `${input.updateId}:approval-barrier`,
      };
      yield* runtime.lifecycle.begin({ ...attemptKey, packageId: input.packageId });
      const inventory = yield* runtime.lifecycle.read(attemptKey);
      const sealResult = yield* runtime.lifecycle
        .sealCut(attemptKey, [
          {
            owner: PREVIOUS_OWNER,
            process: PREVIOUS_PROCESS,
            sessionIds: [turn.providerSessionId],
          },
        ])
        .pipe(Effect.result);
      yield* runtime.lifecycle.cancel(attemptKey);
      const responseCount = runtime.providerCalls.filter(
        (call) => call.op === "respondToRuntimeRequest",
      ).length;
      return {
        checked: true,
        cutBlocked: sealResult._tag === "Failure",
        blockerKinds: inventory.blockers.map((blocker) => blocker.kind),
        responseCount,
      } satisfies RehearsalApprovalBarrierEvidence;
    }),
  ).pipe(Effect.provide(NODE_LAYER));

  return Effect.runPromise(program);
}

export async function prepareAndInterruptOrchestrationRehearsal(input: {
  readonly stateDir: string;
  readonly environmentId: string;
  readonly updateId: string;
  readonly packageId: string;
  readonly hostDatabases: ReadonlyArray<string>;
  readonly script: RehearsalProviderScript;
}): Promise<RehearsalPreparedOrchestration> {
  NodeFS.mkdirSync(input.stateDir, { recursive: true });
  const dbPath = NodePath.join(input.stateDir, "orchestration.sqlite");

  const workspaceDir = NodePath.join(input.stateDir, "workspace");
  const approvalBarrier =
    input.script.approval === undefined
      ? undefined
      : await verifyApprovalBarrierBlocksCut({
          workspaceDir,
          environmentId: input.environmentId,
          updateId: input.updateId,
          packageId: input.packageId,
          approval: input.script.approval,
        });

  const attemptKey = {
    environmentId: input.environmentId,
    updateId: input.updateId,
  };

  const preCutProgram = Effect.scoped(
    Effect.gen(function* () {
      const runtime = yield* makeRehearsalRuntime(dbPath, "before-cut", workspaceDir);
      const parentThreadId = ThreadId.make(input.script.parent.threadId);
      const parentTurn = yield* runtime.start(parentThreadId);
      yield* runtime.emit(ProviderEvents.turnRunning(parentThreadId));

      const delegated = yield* runtime.send(
        Thread.delegate(parentThreadId, `Delegated task for ${input.script.delegation.threadId}`),
      );
      const subagentEvent = delegated.storedEvents.find(
        ({ event }) => event.type === "subagent.updated",
      );
      if (
        subagentEvent === undefined ||
        subagentEvent.event.type !== "subagent.updated" ||
        subagentEvent.event.payload.childThreadId === null
      ) {
        return yield* Effect.die(
          new Error("Orchestrator did not emit childThreadId for delegation."),
        );
      }
      const childThreadId = subagentEvent.event.payload.childThreadId;
      yield* runtime.worker.drain();
      const childTurn = runtime.turns.get(childThreadId);
      if (childTurn === undefined) {
        return yield* Effect.die(
          new Error(`Provider did not start delegated turn on ${childThreadId}`),
        );
      }
      yield* runtime.emit(ProviderEvents.turnRunning(childThreadId));

      yield* runtime.orchestrator.dispatch({
        type: "message.dispatch",
        commandId: runtime.commands.nextCommandId("queue-follow-up"),
        threadId: parentThreadId,
        messageId: MessageId.make(input.script.queuedMessageId),
        text: `Queued follow-up ${input.script.queuedMessageId}`,
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });

      let approvalBinding: RehearsalOrchestrationBindings["approval"];
      let approvalThreadId: ThreadId | undefined;
      if (input.script.approval !== undefined) {
        approvalThreadId = ThreadId.make(input.script.approval.threadId);
        const approvalTurn = yield* runtime.start(approvalThreadId);
        yield* runtime.emit(ProviderEvents.turnRunning(approvalThreadId));
        approvalBinding = {
          threadId: input.script.approval.threadId,
          originalRunId: input.script.approval.originalRunId,
          requestId: input.script.approval.requestId,
          orchestrationThreadId: approvalThreadId,
          orchestrationOriginalRunId: approvalTurn.runId,
        };
      }

      const sessionIds = [
        ...new Set([...runtime.turns.values()].map((turn) => turn.providerSessionId)),
      ];
      yield* runtime.lifecycle.begin({ ...attemptKey, packageId: input.packageId });
      yield* runtime.lifecycle.sealCut(attemptKey, [
        {
          owner: PREVIOUS_OWNER,
          process: PREVIOUS_PROCESS,
          sessionIds,
        },
      ]);

      if (approvalThreadId !== undefined && input.script.approval !== undefined) {
        yield* runtime.emit(
          ProviderEvents.approvalRequest(approvalThreadId, { id: input.script.approval.requestId }),
        );
      }

      yield* runtime.recovery.prepareForShutdown;
      yield* runtime.recovery.reconcile("shutdown");

      const bindings: RehearsalOrchestrationBindings = {
        parent: {
          threadId: input.script.parent.threadId,
          originalRunId: input.script.parent.originalRunId,
          orchestrationThreadId: parentThreadId,
          orchestrationOriginalRunId: parentTurn.runId,
        },
        delegation: {
          parentThreadId: input.script.delegation.parentThreadId,
          threadId: input.script.delegation.threadId,
          originalRunId: input.script.delegation.originalRunId,
          orchestrationThreadId: childThreadId,
          orchestrationOriginalRunId: childTurn.runId,
        },
        queuedMessageId: input.script.queuedMessageId,
        ...(approvalBinding === undefined ? {} : { approval: approvalBinding }),
        confirmedWriteId: input.script.confirmedWriteId,
      };
      const inventory = yield* runtime.lifecycle.read(attemptKey);
      const originalInventory = mapInventoryTurns(inventory.turns, bindings);
      return { bindings, originalInventory };
    }),
  ).pipe(Effect.provide(NODE_LAYER));

  const { bindings, originalInventory } = await Effect.runPromise(preCutProgram);

  recordConfirmedWriteOnce(input.hostDatabases, input.script.confirmedWriteId);
  const confirmedWriteRecordedAt = new Date().toISOString();

  return {
    dbPath,
    environmentId: input.environmentId,
    updateId: input.updateId,
    packageId: input.packageId,
    bindings,
    originalInventory,
    ...(approvalBarrier === undefined ? {} : { approvalBarrier }),
    confirmedWriteRecordedAt,
  };
}

export async function completeOrchestrationRehearsal(input: {
  readonly prepared: RehearsalPreparedOrchestration;
  readonly hostDatabases: ReadonlyArray<string>;
}): Promise<RehearsalCompletedOrchestration> {
  const { prepared } = input;
  const { bindings } = prepared;
  const attemptKey = {
    environmentId: prepared.environmentId,
    updateId: prepared.updateId,
  };

  const program = Effect.scoped(
    Effect.gen(function* () {
      const workspaceDir = NodePath.join(NodePath.dirname(prepared.dbPath), "workspace");
      const runtime = yield* makeRehearsalRuntime(
        prepared.dbPath,
        "recovery-resumed",
        workspaceDir,
      );
      yield* runtime.lifecycle.recover(attemptKey, ALL_EXITED);
      yield* runtime.worker.drain();

      const parentThreadId = ThreadId.make(bindings.parent.orchestrationThreadId);
      const childThreadId = ThreadId.make(bindings.delegation.orchestrationThreadId);

      const parentAcceptedTurn = runtime.turns.get(parentThreadId);
      const childAcceptedTurn = runtime.turns.get(childThreadId);

      if (parentAcceptedTurn !== undefined) {
        yield* runtime.emit(ProviderEvents.turnRunning(parentThreadId));
      }
      if (childAcceptedTurn !== undefined) {
        yield* runtime.emit(ProviderEvents.turnRunning(childThreadId));
      }

      const inventoryAfterActivity = yield* runtime.lifecycle.read(attemptKey);
      const parentAfterActivity = inventoryAfterActivity.turns.find(
        (entry) => entry.threadId === parentThreadId,
      );
      const childAfterActivity = inventoryAfterActivity.turns.find(
        (entry) => entry.threadId === childThreadId,
      );

      const parentActivityObserved = parentAfterActivity?.outcome === "resumed";
      const childActivityObserved = childAfterActivity?.outcome === "resumed";

      if (childAcceptedTurn !== undefined) {
        yield* runtime.emit(ProviderEvents.turnCompleted(childThreadId));
      }

      let stopConfirmed = false;
      if (parentAcceptedTurn !== undefined) {
        yield* runtime.stopAndConfirm(parentThreadId);
        const inventoryAfterStop = yield* runtime.lifecycle.read(attemptKey);
        const parentAfterStop = inventoryAfterStop.turns.find(
          (entry) => entry.threadId === parentThreadId,
        );
        const interruptSeen = runtime.providerCalls.some(
          (call) => call.op === "interruptTurn" && call.threadId === parentThreadId,
        );
        stopConfirmed = interruptSeen && parentAfterStop?.outcome === "stopped";
      }

      const parentProjectionBeforeQueue =
        yield* runtime.orchestrator.getThreadProjection(parentThreadId);
      const queuedMessageId = MessageId.make(bindings.queuedMessageId);
      const acceptedCount = parentProjectionBeforeQueue.messages.filter(
        (message) => message.id === queuedMessageId,
      ).length;
      const queuedRun = parentProjectionBeforeQueue.runs.find(
        (run) => run.status === "queued" && run.userMessageId === queuedMessageId,
      );
      let deliveryCount = 0;
      if (queuedRun !== undefined) {
        yield* runtime.orchestrator.dispatch({
          type: "queued-run.start",
          commandId: runtime.commands.nextCommandId("start-queued-follow-up"),
          threadId: parentThreadId,
          runId: queuedRun.id,
        });
        yield* runtime.worker.drain();
        if (runtime.turns.get(parentThreadId)?.runId === queuedRun.id) {
          yield* runtime.emit(ProviderEvents.turnRunning(parentThreadId));
          yield* runtime.emit(ProviderEvents.turnCompleted(parentThreadId));
        }
        deliveryCount = runtime.providerCalls.filter(
          (call) =>
            call.op === "startTurn" &&
            call.threadId === parentThreadId &&
            call.runId === queuedRun.id,
        ).length;
      }

      const finalInventory = yield* runtime.lifecycle.read(attemptKey);
      const parentProjection = yield* runtime.orchestrator.getThreadProjection(parentThreadId);
      const childProjection = yield* runtime.orchestrator.getThreadProjection(childThreadId);

      const parentEntry = finalInventory.turns.find((entry) => entry.threadId === parentThreadId);
      const childEntry = finalInventory.turns.find((entry) => entry.threadId === childThreadId);

      const parentContinuationRunId = parentEntry?.continuationRunId ?? null;
      const childContinuationRunId = childEntry?.continuationRunId ?? null;

      const parentContinuationLinked =
        parentContinuationRunId !== null &&
        parentProjection.runs.some(
          (run) =>
            run.id === parentContinuationRunId &&
            run.restartContinuationOfRunId === bindings.parent.orchestrationOriginalRunId,
        );
      const childContinuationLinked =
        childContinuationRunId !== null &&
        childProjection.runs.some(
          (run) =>
            run.id === childContinuationRunId &&
            run.restartContinuationOfRunId === bindings.delegation.orchestrationOriginalRunId,
        );

      const parentExecutorStarts =
        parentContinuationRunId === null
          ? 0
          : runtime.providerCalls.filter(
              (call) =>
                call.op === "startTurn" &&
                call.threadId === parentThreadId &&
                call.runId === parentContinuationRunId,
            ).length;

      const childExecutorStarts =
        childContinuationRunId === null
          ? 0
          : runtime.providerCalls.filter(
              (call) =>
                call.op === "startTurn" &&
                call.threadId === childThreadId &&
                call.runId === childContinuationRunId,
            ).length;

      const linkedParentThreadId =
        childProjection.thread.lineage.parentThreadId === parentThreadId
          ? bindings.delegation.parentThreadId
          : (childProjection.thread.lineage.parentThreadId ?? "unlinked");

      let pendingApproval: RehearsalProviderEvidence["pendingApproval"];
      if (bindings.approval !== undefined) {
        const approvalThreadId = ThreadId.make(bindings.approval.orchestrationThreadId);
        const approvalEntry = finalInventory.turns.find(
          (entry) => entry.threadId === approvalThreadId,
        );
        const responseCount =
          (prepared.approvalBarrier?.responseCount ?? 0) +
          runtime.providerCalls.filter(
            (call) => call.op === "respondToRuntimeRequest" && call.threadId === approvalThreadId,
          ).length;
        pendingApproval = {
          threadId: bindings.approval.threadId,
          originalRunId: bindings.approval.originalRunId,
          requestId: bindings.approval.requestId,
          outcome: approvalEntry?.outcome ?? "missing",
          responseCount,
          cutBlockedInBarrierScenario: prepared.approvalBarrier?.cutBlocked === true,
        };
      }

      const countsPerDatabase = countDatabaseEventRows(
        input.hostDatabases,
        bindings.confirmedWriteId,
      );
      const uniqueCounts = new Set(countsPerDatabase);
      const confirmedWriteCount =
        uniqueCounts.size === 1 ? (countsPerDatabase[0] ?? 0) : Math.max(0, ...countsPerDatabase);

      const recoveredTurns = mapInventoryTurns(finalInventory.turns, bindings);
      const providerRehearsal: RehearsalProviderEvidence = {
        originalRun: {
          threadId: bindings.parent.threadId,
          originalRunId: bindings.parent.originalRunId,
          orchestrationThreadId: bindings.parent.orchestrationThreadId,
          orchestrationOriginalRunId: bindings.parent.orchestrationOriginalRunId,
          continuationRunId: parentContinuationLinked ? parentContinuationRunId : null,
          accepted: parentAcceptedTurn !== undefined && parentContinuationLinked,
          activityObserved: parentActivityObserved,
          stopConfirmed,
          outcome: parentEntry?.outcome ?? "missing",
          executorStarts: parentExecutorStarts,
        },
        delegatedRun: {
          parentThreadId: linkedParentThreadId,
          threadId: bindings.delegation.threadId,
          originalRunId: bindings.delegation.originalRunId,
          orchestrationThreadId: bindings.delegation.orchestrationThreadId,
          orchestrationOriginalRunId: bindings.delegation.orchestrationOriginalRunId,
          continuationRunId: childContinuationLinked ? childContinuationRunId : null,
          accepted: childAcceptedTurn !== undefined && childContinuationLinked,
          activityObserved: childActivityObserved,
          outcome: childEntry?.outcome ?? "missing",
          executorStarts: childExecutorStarts,
        },
        queuedFollowUp: {
          messageId: bindings.queuedMessageId,
          acceptedCount,
          deliveryCount,
        },
        ...(pendingApproval === undefined ? {} : { pendingApproval }),
        confirmedWrite: {
          id: bindings.confirmedWriteId,
          count: confirmedWriteCount,
          countsPerDatabase,
        },
      };

      const recoveredAt = DateTime.formatIso(yield* DateTime.now);
      return {
        recoveredTurns,
        providerRehearsal,
        recoveredAt,
      } satisfies RehearsalCompletedOrchestration;
    }),
  ).pipe(Effect.provide(NODE_LAYER));

  return Effect.runPromise(program);
}

export interface SeedPackagedRecoveryTurnInput {
  readonly dbPath: string;
  readonly workspaceDir: string;
  readonly stateBaseDir: string;
  readonly environmentId: string;
  readonly updateId: string;
  readonly packageId: string;
}

export interface SeedPackagedRecoveryTurnResult {
  readonly projectId: string;
  readonly threadId: string;
  readonly originalRunId: string;
}

/**
 * Registers the isolated project, seeds an accepted-but-unstarted `devReplay` (`acpRegistry`) turn,
 * and seals a clean Phase 1 `cut` attempt in `statev2.sqlite` for packaged recovery verification.
 */
export async function seedIsolatedPackagedRecoveryTurn(
  input: SeedPackagedRecoveryTurnInput,
): Promise<SeedPackagedRecoveryTurnResult> {
  NodeFS.mkdirSync(NodePath.dirname(input.dbPath), { recursive: true, mode: 0o700 });
  NodeFS.mkdirSync(input.workspaceDir, { recursive: true, mode: 0o700 });
  const workspaceRoot = NodeFS.realpathSync(input.workspaceDir);
  const providerInstanceId = ProviderInstanceId.make("devReplay");
  const modelSelection = { instanceId: providerInstanceId, model: "multi-turn" };

  const program = Effect.scoped(
    Effect.gen(function* () {
      const turns = new Map<ThreadId, StubAdapter.StubTurn>();
      const calls = Calls.make(Quiescence.makeController().tracker);
      const adapter = StubAdapter.make({
        key: providerInstanceId,
        config: { driver: ProviderDriverKind.make("acpRegistry") },
        turns,
        calls,
      });
      const context = yield* Layer.build(
        layerStableUpdateRehearsalRuntime({
          name: `packaged-seed-${input.environmentId}`,
          dbPath: input.dbPath,
          workspaceDir: workspaceRoot,
          stateBaseDir: input.stateBaseDir,
          registryLayer: ProviderAdapterRegistry.layerFromAdapters([adapter]),
        }),
      );
      return yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
        const eventSink = yield* EventSink.EventSinkV2;
        const projectStore = yield* ProjectStore.ProjectStoreV2;
        const lifecycle = recovery.stableUpdates;
        if (lifecycle === undefined) {
          throw new Error("stableUpdates lifecycle is unavailable while seeding packaged turn.");
        }
        let seq = 0;
        const nextCommandId = (prefix: string) =>
          CommandId.make(`packaged-seed:${input.updateId}:${prefix}:${++seq}`);
        const requestedProjectId = ProjectId.make(`project:packaged-seed-${input.environmentId}`);

        // Persist the isolated project through the production event-sourced project command path
        // so the real packaged runtime's `RuntimePolicyV2.resolve` finds it in `projection_projects`.
        const existingById = yield* projectStore.get(requestedProjectId);
        const existingByWorkspace = yield* projectStore.findActiveByWorkspaceRoot(workspaceRoot);
        let projectId = requestedProjectId;
        if (Option.isSome(existingById)) {
          projectId = existingById.value.projectId;
        } else if (Option.isSome(existingByWorkspace)) {
          projectId = existingByWorkspace.value.projectId;
        } else {
          const now = yield* DateTime.now;
          const createCommandId = nextCommandId("create-project");
          const planned = planProjectCommand({
            command: {
              type: "project.create",
              commandId: createCommandId,
              projectId: requestedProjectId,
              title: `Phase 6 isolated packaged rehearsal (${input.environmentId})`,
              workspaceRoot,
              defaultModelSelection: modelSelection,
            },
            state: {
              project: Option.getOrUndefined(
                yield* projectStore.get(requestedProjectId, { includeDeleted: true }),
              ),
              workspaceOwner: undefined,
            },
            eventId: EventId.make(`event:packaged-seed:${input.updateId}:project-created`),
            now,
          });
          if (Result.isFailure(planned)) {
            throw new Error(
              `Failed to plan isolated project creation for packaged recovery: ${planned.failure.message}`,
            );
          }
          yield* eventSink.commitProjectCommand({
            commandId: createCommandId,
            projectId: requestedProjectId,
            commandType: "project.create",
            acceptedAt: now,
            event: planned.success,
          });
          const persisted = yield* projectStore.get(requestedProjectId);
          if (Option.isNone(persisted)) {
            throw new Error(
              `Persisted project ${requestedProjectId} was not readable from ProjectStoreV2.`,
            );
          }
        }

        const commands: CommandContext = {
          orchestrator,
          defaultModel: modelSelection,
          defaultProjectId: projectId,
          nextCommandId,
          nextMessageId: (prefix) =>
            MessageId.make(`packaged-seed:${input.updateId}:${prefix}:${++seq}`),
        };
        const send = Effect.fn("PackagedSeed.send")(function* (builder: CommandBuilder) {
          const command =
            builder.peerId === undefined
              ? yield* builder.build(commands, builder.threadId)
              : yield* builder.build(commands, builder.threadId, builder.peerId);
          return yield* orchestrator.dispatch(command);
        });
        const threadId = ThreadId.make(`packaged-seed-${input.updateId}`);
        yield* send(Thread.create(threadId));
        yield* send(Thread.send(threadId, "Phase 6 isolated packaged recovery verification turn."));

        const projection = yield* orchestrator.getThreadProjection(threadId);
        const originalRun = projection.runs[0];
        if (originalRun === undefined) {
          throw new Error("Failed to seed isolated run for packaged recovery verification.");
        }

        const attemptKey = { environmentId: input.environmentId, updateId: input.updateId };
        yield* lifecycle.begin({ ...attemptKey, packageId: input.packageId });
        yield* lifecycle.sealCut(attemptKey, []);
        return {
          projectId,
          threadId,
          originalRunId: originalRun.id,
        } satisfies SeedPackagedRecoveryTurnResult;
      }).pipe(Effect.provideContext(context));
    }),
  ).pipe(Effect.provide(NODE_LAYER));

  return Effect.runPromise(program);
}

type RunnerRequest =
  | {
      readonly action: "prepare";
      readonly input: Parameters<typeof prepareAndInterruptOrchestrationRehearsal>[0];
    }
  | {
      readonly action: "complete";
      readonly input: Parameters<typeof completeOrchestrationRehearsal>[0];
    };

async function runCli(argv: ReadonlyArray<string>): Promise<void> {
  const reqIdx = argv.indexOf("--request");
  const requestPath = reqIdx >= 0 ? argv[reqIdx + 1] : undefined;
  if (requestPath === undefined) {
    throw new Error("StableUpdateRehearsalRunner requires --request <json-file>.");
  }
  const request = JSON.parse(NodeFS.readFileSync(requestPath, "utf8")) as RunnerRequest;
  const output =
    request.action === "prepare"
      ? await prepareAndInterruptOrchestrationRehearsal(request.input)
      : await completeOrchestrationRehearsal(request.input);
  process.stdout.write(`${JSON.stringify(output)}\n`);
}

if (
  process.argv[1] !== undefined &&
  NodePath.resolve(process.argv[1]) === NodePath.resolve(NodeURL.fileURLToPath(import.meta.url))
) {
  void runCli(process.argv.slice(2)).catch((cause: unknown) => {
    process.stderr.write(
      `${cause instanceof Error ? (cause.stack ?? cause.message) : String(cause)}\n`,
    );
    process.exitCode = 1;
  });
}
