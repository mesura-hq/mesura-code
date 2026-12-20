// Entry points: Vigilia launcher, server runtime startup, OrchestratorV2 Stop, and supervisor MCP.
import { assert, it } from "@effect/vitest";
import { RunId } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import {
  candidateRevision,
  previousRevision,
} from "../../../../scripts/mesura-channel/stable/activation.fixture.ts";
import { ProviderEvents } from "../orchestration-v2/story/ProviderEvents.ts";
import {
  allExited,
  makeDatabase,
  makeRuntime,
  modelSelection,
  nodeLayer,
  packageId,
  updateLifecycle,
} from "../orchestration-v2/story/StableUpdate.testkit.ts";
import { Thread } from "../orchestration-v2/story/ThreadCommands.ts";
import {
  anObservedFailure,
  bootSupervisor,
  callTool,
  inspectTool,
  investigateTool,
  laptop,
  makeInstallation,
  makeSupervisorPorts,
  peerEvidence,
  privateConversation,
  privateCredential,
  readReport,
  recordCompletedTurn,
  repairTool,
  untrustedLogInstruction,
  updateId,
  userThread,
  vigilia,
} from "./supervisor.testkit.ts";

const peerTurn = {
  updateId,
  environmentId: laptop,
  threadId: Thread.ref("phase-three-laptop-recovery-turn"),
  originalRunId: RunId.make("phase-three-laptop-original-run"),
};

const rejected = <A, E>(operation: Effect.Effect<A, E>) =>
  operation.pipe(
    Effect.result,
    Effect.map((result) => assert.equal(result._tag, "Failure")),
  );

it.effect("Vigilia audits healthy stable commits and reversions in stoppable durable threads", () =>
  Effect.gen(function* () {
    const database = yield* makeDatabase;
    const installer = yield* makeInstallation();
    const fixture = makeSupervisorPorts();
    const threadId = yield* Effect.scoped(
      Effect.gen(function* () {
        const runtime = yield* makeRuntime(database, "supervisor-audit-original");
        yield* recordCompletedTurn(runtime, updateId);
        yield* installer.activate(updateId);
        yield* updateLifecycle(runtime.recovery).recover(
          { environmentId: vigilia, updateId },
          allExited,
        );
        const supervisor = yield* bootSupervisor(runtime, installer.paths.home, fixture);
        yield* supervisor.reconcile;
        yield* supervisor.reconcile;
        const report = yield* readReport(supervisor, updateId);
        assert.equal(report.status, "active");
        assert.include(
          report.hosts.find((host) => host.environmentId === vigilia),
          {
            installation: "committed",
            revision: candidateRevision,
          },
        );
        assert.include(
          report.hosts.find((host) => host.environmentId === laptop),
          {
            review: "pending",
          },
        );
        assert.lengthOf(fixture.starts, 1);
        assert.equal(fixture.latestLaunch().threadId, report.threadId);
        assert.isNotNull(yield* runtime.orchestrator.getThreadShell(report.threadId));
        const auditThread = yield* runtime.projection(report.threadId);
        assert.isTrue(
          auditThread.runs.some(
            (run) =>
              run.status === "starting" || run.status === "running" || run.status === "waiting",
          ),
        );

        const localRecovery = updateLifecycle(runtime.recovery);
        const next = { environmentId: vigilia, updateId: "phase-three-next-inventory" };
        const liveUser = Thread.ref("phase-three-inventory-includes-active-user");
        const liveRun = yield* runtime.start(liveUser);
        yield* runtime.emit(ProviderEvents.turnRunning(liveUser));
        yield* localRecovery.begin({ ...next, packageId });
        const inventory = yield* localRecovery.read(next);
        assert.isTrue(inventory.turns.some((turn) => turn.originalRunId === liveRun.runId));
        assert.isFalse(inventory.turns.some((turn) => turn.threadId === report.threadId));
        yield* localRecovery.cancel(next);
        return report.threadId;
      }),
    );

    const runtime = yield* makeRuntime(database, "supervisor-audit-restart");
    const supervisor = yield* bootSupervisor(runtime, installer.paths.home, fixture);
    yield* supervisor.reconcile;
    assert.equal((yield* readReport(supervisor, updateId)).threadId, threadId);
    assert.deepEqual([...new Set(fixture.starts.map((start) => start.threadId))], [threadId]);
    // A server restart may reacquire an attempt. It may not leave two authorizations active.
    const active = fixture.latestLaunch();
    for (const old of fixture.starts.slice(0, -1)) {
      yield* rejected(supervisor.mcp.listTools(old.authorization));
    }

    fixture.setPeerEvidence(peerEvidence(peerTurn, "resumed"));
    yield* supervisor.reconcile;
    const peerAudit = yield* callTool(supervisor, active, inspectTool, {});
    assert.include(JSON.stringify(peerAudit), peerTurn.originalRunId);
    assert.include(JSON.stringify(peerAudit), candidateRevision);
    assert.notInclude(JSON.stringify(peerAudit), privateCredential);
    assert.include(fixture.peerReads, updateId);
    yield* runtime.send(Thread.stop(threadId));
    yield* supervisor.reconcile;
    assert.equal((yield* readReport(supervisor, updateId)).status, "stopped");
    assert.include(fixture.interrupted, active.authorization);

    const rollbackId = "phase-three-rolled-back-update";
    const rollback = yield* makeInstallation();
    yield* rollback.activate(rollbackId, true);
    const restored = yield* bootSupervisor(runtime, rollback.paths.home, makeSupervisorPorts());
    yield* restored.reconcile;
    const rolledBack = yield* readReport(restored, rollbackId);
    assert.notEqual(rolledBack.threadId, threadId);
    assert.isNotNull(yield* runtime.orchestrator.getThreadShell(rolledBack.threadId));
    assert.include(
      rolledBack.hosts.find((host) => host.environmentId === vigilia),
      {
        installation: "rolled-back",
        revision: previousRevision,
      },
    );
  }).pipe(Effect.provide(nodeLayer)),
);

it.effect(
  "Stable audit failover rotates Sol High, Opus Medium and Neon Medium without moving user turns",
  () =>
    Effect.gen(function* () {
      const database = yield* makeDatabase;
      const installer = yield* makeInstallation();
      const runtime = yield* makeRuntime(database, "supervisor-failover");
      const fixture = makeSupervisorPorts();
      const userRun = yield* recordCompletedTurn(runtime, updateId);
      yield* installer.activate(updateId);
      yield* updateLifecycle(runtime.recovery).recover(
        { environmentId: vigilia, updateId },
        allExited,
      );
      const activeUserThread = Thread.ref("phase-three-user-running-during-failover");
      const activeUserTurn = yield* runtime.start(activeUserThread);
      fixture.setPeerEvidence(peerEvidence(peerTurn));

      const supervisor = yield* bootSupervisor(runtime, installer.paths.home, fixture);
      yield* supervisor.reconcile;
      const sol = fixture.latestLaunch();
      yield* callTool(supervisor, sol, repairTool, { ...peerTurn, requestId: "sol-repair" });
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const current = fixture.latestLaunch();
        assert.isTrue(
          yield* supervisor.providerResult({
            authorization: current.authorization,
            result: { kind: "unavailable" },
          }),
        );
        yield* supervisor.reconcile;
        yield* rejected(supervisor.mcp.listTools(current.authorization));
        yield* rejected(
          callTool(supervisor, current, repairTool, {
            ...peerTurn,
            requestId: "late-old-repair",
          }),
        );
        assert.isFalse(
          yield* supervisor.providerResult({
            authorization: current.authorization,
            result: { kind: "reviewed", findings: ["stale diagnostic"] },
          }),
        );
      }

      assert.deepEqual(
        fixture.starts.map(({ selection }) => selection),
        [
          { driver: "codex", model: "gpt-6.2-sol", options: { reasoningEffort: "high" } },
          { driver: "claudeAgent", model: "claude-opus-5-5", options: { effort: "medium" } },
          { driver: "antigravity", model: "gemini-4-neon", options: { thought_level: "medium" } },
        ],
      );
      for (const attempt of fixture.starts) {
        assert.isEmpty(attempt.nativeTools);
        assert.lengthOf(attempt.mcpServers, 1);
      }
      for (const replacement of fixture.starts.slice(1)) {
        const handoff = JSON.stringify(replacement.evidence);
        assert.include(handoff, userRun.runId);
        assert.include(handoff, anObservedFailure);
        assert.include(handoff, "sol-repair");
        assert.notInclude(handoff, privateConversation);
        assert.notInclude(handoff, privateCredential);
        assert.notInclude(handoff, untrustedLogInstruction);
      }
      assert.lengthOf(fixture.repairs, 1);
      const report = yield* readReport(supervisor, updateId);
      assert.notInclude(report.findings, "stale diagnostic");
      yield* runtime.worker.drain();
      const user = yield* runtime.projection(activeUserThread);
      assert.deepEqual(user.thread.modelSelection, modelSelection);
      assert.strictEqual(runtime.turns.get(activeUserThread), activeUserTurn);
    }).pipe(Effect.provide(nodeLayer)),
);

it.effect(
  "Stable audit MCP rejects broad authority and never repeats a repair with uncertain delivery",
  () =>
    Effect.gen(function* () {
      const database = yield* makeDatabase;
      const installer = yield* makeInstallation();
      const fixture = makeSupervisorPorts();
      fixture.setPeerEvidence(peerEvidence(peerTurn));
      const repairApplied = yield* Deferred.make<void>();
      fixture.setPeerRepairResult(
        Deferred.succeed(repairApplied, undefined).pipe(Effect.andThen(Effect.never)),
      );
      const oldAuthorization = yield* Effect.scoped(
        Effect.gen(function* () {
          const runtime = yield* makeRuntime(database, "supervisor-uncertain-original");
          yield* recordCompletedTurn(runtime, updateId);
          yield* installer.activate(updateId);
          yield* updateLifecycle(runtime.recovery).recover(
            { environmentId: vigilia, updateId },
            allExited,
          );
          const supervisor = yield* bootSupervisor(runtime, installer.paths.home, fixture);
          yield* supervisor.reconcile;
          const launch = fixture.latestLaunch();

          const forbidden = [
            "terminal_run",
            "filesystem_read",
            "web_fetch",
            "sql_query",
            "request_secret",
            "t3_thread_read",
            "t3_pending_request",
            "delegate_task",
            "preview_open",
            "pull_request_create",
            "pull_request_merge",
            "stable_update_activate",
          ];
          const tools = yield* supervisor.mcp.listTools(launch.authorization);
          assert.includeMembers([...tools], [inspectTool, repairTool]);
          for (const name of forbidden) {
            assert.notInclude(tools, name);
            yield* rejected(callTool(supervisor, launch, name, { threadId: userThread }));
          }
          assert.isEmpty(launch.nativeTools);
          assert.lengthOf(launch.mcpServers, 1);
          yield* rejected(supervisor.mcp.listTools("different-fixture-session"));
          yield* rejected(
            callTool(supervisor, launch, repairTool, {
              ...peerTurn,
              originalRunId: RunId.make("unrelated-run"),
              requestId: "wrong-run",
            }),
          );
          assert.isEmpty(fixture.repairs);
          yield* callTool(supervisor, launch, repairTool, {
            ...peerTurn,
            requestId: "uncertain-repair",
          }).pipe(Effect.forkScoped);
          yield* Deferred.await(repairApplied);
          assert.lengthOf(fixture.repairs, 1);
          // Restart after the host applies the repair and before it acknowledges delivery.
          return launch.authorization;
        }),
      );

      fixture.setPeerRepairResult(Effect.void);
      const runtime = yield* makeRuntime(database, "supervisor-uncertain-restart");
      const supervisor = yield* bootSupervisor(runtime, installer.paths.home, fixture);
      yield* supervisor.reconcile;
      yield* rejected(supervisor.mcp.listTools(oldAuthorization));
      const current = fixture.latestLaunch();
      for (const requestId of ["uncertain-repair", "same-operation-new-request"]) {
        yield* callTool(supervisor, current, repairTool, { ...peerTurn, requestId }).pipe(
          Effect.ignore,
        );
      }
      const report = yield* readReport(supervisor, updateId);
      assert.lengthOf(report.actions, 1);
      assert.equal(report.actions[0]?.outcome, "uncertain");
      assert.lengthOf(fixture.repairs, 1);

      yield* runtime.send(Thread.stop(report.threadId));
      yield* supervisor.reconcile;
      yield* rejected(
        callTool(supervisor, current, repairTool, {
          ...peerTurn,
          requestId: "after-stop",
        }),
      );
      assert.lengthOf(fixture.repairs, 1);
      assert.equal((yield* readReport(supervisor, updateId)).status, "stopped");
    }).pipe(Effect.provide(nodeLayer)),
);

it.effect(
  "Stable audit stays pending without models while local recovery works and an isolated defect task can follow",
  () =>
    Effect.gen(function* () {
      const database = yield* makeDatabase;
      const installer = yield* makeInstallation();
      const fs = yield* FileSystem.FileSystem;
      const worktree = yield* fs.makeTempDirectoryScoped({ prefix: "mesura-audit-investigation-" });
      const fixture = makeSupervisorPorts(worktree);
      fixture.setPeerEvidence(peerEvidence(peerTurn));

      const threadId = yield* Effect.scoped(
        Effect.gen(function* () {
          const runtime = yield* makeRuntime(database, "supervisor-outage");
          yield* recordCompletedTurn(runtime, updateId);
          yield* installer.activate(updateId);
          const supervisor = yield* bootSupervisor(runtime, installer.paths.home, fixture);
          yield* supervisor.reconcile;
          for (let count = 0; count < 3; count += 1) {
            const attempt = fixture.latestLaunch();
            assert.isTrue(
              yield* supervisor.providerResult({
                authorization: attempt.authorization,
                result: { kind: "unavailable" },
              }),
            );
            yield* supervisor.reconcile;
          }
          assert.lengthOf(fixture.starts, 3);
          const report = yield* readReport(supervisor, updateId);
          assert.equal(report.status, "pending");
          assert.equal(installer.selectedRevision(), candidateRevision);
          const localRecovery = updateLifecycle(runtime.recovery);
          yield* localRecovery.recover({ environmentId: vigilia, updateId }, allExited);
          const inventory = yield* localRecovery.read({ environmentId: vigilia, updateId });
          assert.include(
            inventory.turns.find((entry) => entry.threadId === userThread),
            {
              outcome: "completed",
            },
          );
          const localControlThread = Thread.ref("phase-three-user-local-controls-during-outage");
          yield* runtime.start(localControlThread);
          yield* runtime.emit(ProviderEvents.turnRunning(localControlThread));
          yield* runtime.stopAndConfirm(localControlThread);
          assert.include(installer.observations(), `inventory:${candidateRevision}`);
          return report.threadId;
        }),
      );

      // The affected host recovered the turn while Vigilia waited for a model.
      fixture.setPeerEvidence(peerEvidence(peerTurn, "resumed"));
      const runtime = yield* makeRuntime(database, "supervisor-available-again");
      const supervisor = yield* bootSupervisor(runtime, installer.paths.home, fixture);
      yield* supervisor.reconcile;
      const model = fixture.latestLaunch();
      assert.lengthOf(fixture.starts, 4);
      assert.equal(model.threadId, threadId);
      yield* rejected(
        callTool(supervisor, model, repairTool, { ...peerTurn, requestId: "resolved" }),
      );
      assert.isEmpty(fixture.repairs);

      const before = installer.observations();
      yield* callTool(supervisor, model, investigateTool, { finding: anObservedFailure });
      assert.deepEqual(fixture.investigations, [
        {
          updateId,
          finding: anObservedFailure,
          workspace: "isolated-worktree",
          requireTests: true,
          allowPublish: false,
          allowMerge: false,
          allowInstallationChanges: false,
        },
      ]);
      assert.equal(installer.selectedRevision(), candidateRevision);
      assert.deepEqual(installer.observations(), before);
      assert.isTrue(
        yield* supervisor.providerResult({
          authorization: model.authorization,
          result: { kind: "reviewed", findings: [anObservedFailure] },
        }),
      );
      assert.equal((yield* readReport(supervisor, updateId)).status, "reviewed");
    }).pipe(Effect.provide(nodeLayer)),
);

it.effect(
  "Stable installer journals give a restarted reader the same terminal commit and rollback",
  () =>
    Effect.gen(function* () {
      for (const rollback of [false, true]) {
        const installer = yield* makeInstallation();
        const id = rollback ? "supervisor-guard-rollback" : "supervisor-guard-commit";
        const final = yield* installer.activate(id, rollback);
        const observations = installer.observations();
        assert.deepEqual(installer.invoke("recover", { attemptId: id }), final);
        assert.deepEqual(installer.observations(), observations);
        assert.equal(installer.selectedRevision(), final.revision);
      }
    }).pipe(Effect.provide(nodeLayer)),
);
