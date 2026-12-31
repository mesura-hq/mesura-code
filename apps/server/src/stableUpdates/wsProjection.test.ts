import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { AuthEnvironmentMaintainScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { AuthSessionId, EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { clientRpcRequiredScopes } from "@t3tools/contracts/clientRpcPermissions";
import { WsRpcGroupMesura } from "@t3tools/contracts/rpc";
import {
  makeStableUpdateAuditThreadId,
  STABLE_UPDATES_WS_METHODS,
  StableUpdateAttempt,
  StableUpdateStatusSnapshot,
} from "@t3tools/contracts/stableUpdates";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as RpcTest from "effect/rpc/RpcTest";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import {
  fixturePaths,
  writePackage,
} from "../../../../scripts/mesura-channel/stable/activation.fixture.ts";
import * as RpcAuthorization from "../auth/RpcAuthorization.ts";
import { requiredScopeForRpcMethod } from "../auth/RpcAuthorization.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { makeRpcInstrumentationLayer } from "../observability/RpcInstrumentation.ts";
import * as ProviderRuntimeRecovery from "../orchestration-v2/ProviderRuntimeRecoveryService.ts";
import { layerWsRpcMesura, MesuraRpcSession } from "../wsMesura.ts";
import { makeMesuraServerScope } from "../wsMesura.testkit.ts";
import { insertAuditIfAbsent } from "./audit.ts";
import { makeStableUpdateCoordinator, StableUpdateCoordinator } from "./coordinator.ts";
import {
  layerStableUpdateRepairConfirmRegistry,
  StableUpdateRepairConfirmRegistry,
  SupervisorPortError,
} from "./supervisorTools.ts";
import {
  bootSupervisor,
  makeInstallation,
  makeSupervisorPorts,
  recordCompletedTurn,
} from "./supervisor.testkit.ts";
import {
  allExited,
  makeDatabase,
  makeRuntime,
  updateLifecycle,
} from "../../testkit/story/StableUpdate.testkit.ts";
import { makeStableUpdateWorkEvidence } from "./workEvidence.ts";

const VIGILIA_ID = EnvironmentId.make("env-vigilia-proj");
const LAPTOP_ID = EnvironmentId.make("env-laptop-proj");
const REV_OLD = "1".repeat(40);
const REV_NEW = "2".repeat(40);
const TRUSTED_SOURCE = "https://github.com/mesura-hq/mesura-code";

const encodeStatus = Schema.encodeSync(StableUpdateStatusSnapshot);
const decodeStatus = Schema.decodeUnknownSync(StableUpdateStatusSnapshot);
const encodeHistory = Schema.encodeSync(Schema.Array(StableUpdateAttempt));
const decodeHistory = Schema.decodeUnknownSync(Schema.Array(StableUpdateAttempt));

const EMPTY_RECOVERY_SUMMARY: ProviderRuntimeRecovery.ProviderRuntimeRecoverySummary = {
  terminalizedRuns: 0,
  stoppedSessions: 0,
  closedRequests: 0,
  retiredEffects: 0,
  requeuedEffects: 0,
};

const EMPTY_RECONCILIATION_SUMMARY: ProviderRuntimeRecovery.ProviderRuntimeReconciliationSummary = {
  terminalizedRuns: 0,
  stoppedSessions: 0,
  closedRequests: 0,
  retiredEffects: 0,
  requeuedEffects: 0,
};

const makeSignedTestPackage = Effect.fn("WsProjectionTest.makeSignedTestPackage")(function* (
  fs: FileSystem.FileSystem,
  root: string,
  revision: string,
  role: "vigilia" | "desktop",
) {
  const directory = `${root}/pkg-${role}-${revision.slice(0, 8)}`;
  yield* Effect.sync(() => writePackage(directory, role));
  const { packageDirectory } = fixturePaths(directory);
  const manifestPath = `${packageDirectory}/manifest.json`;
  const manifest = JSON.parse(yield* fs.readFileString(manifestPath).pipe(Effect.orDie)) as Record<
    string,
    unknown
  >;
  yield* fs
    .writeFileString(manifestPath, JSON.stringify({ ...manifest, revision }, null, 2))
    .pipe(Effect.orDie);
  return packageDirectory;
});

describe("Phase 5 server stableUpdates projections, RPC schemas, and authorization", () => {
  it.effect(
    "projects live phase, blocker deadline, latest terminal attempt, and supervisor report through RPC schemas while bounding remote reads",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "mesura-p5-proj-" });
          const threadId = ThreadId.make("thread-p5-blocker");
          const runId = RunId.make("run-p5-1");
          const updateStart = "2026-12-20T10:00:00.000Z";
          const updateFinish = "2026-12-20T10:00:23.000Z";
          const blockerDeadline = "2026-12-20T10:05:00.000Z";

          let phase: "preparing" | "waiting" | "cut" | undefined = "waiting";
          let includeSupervisor = false;
          let supervisorStatus: "active" | "reviewed" = "active";
          let laptopReadHostCalls = 0;
          let readInstallationCalls = 0;

          const coordinator = yield* makeStableUpdateCoordinator({
            stateDirectory: stateDir,
            source: TRUSTED_SOURCE,
            hosts: { vigilia: VIGILIA_ID, laptop: LAPTOP_ID },
            verifyDownloadedLocally: false,
            readMain: Effect.succeed(REV_NEW),
            build: () => Effect.die(new Error("not used")),
            readChecks: () => Effect.undefined,
            readHost: (environmentId) =>
              Effect.sync(() => {
                if (environmentId === LAPTOP_ID) {
                  laptopReadHostCalls += 1;
                }
                return {
                  installedRevision: REV_OLD,
                  connection:
                    environmentId === VIGILIA_ID ? ("unmetered" as const) : ("offline" as const),
                  work: undefined,
                };
              }),
            download: () => Effect.die(new Error("not used")),
            handoff: () => Effect.die(new Error("not used")),
            readInstallation: () =>
              Effect.sync(() => {
                readInstallationCalls += 1;
                return undefined;
              }),
            readPullRequests: () => Effect.undefined,
            readHostLiveDetail: (environmentId) =>
              environmentId === VIGILIA_ID && phase !== undefined
                ? Effect.succeed({
                    phase,
                    ...(phase === "waiting"
                      ? {
                          blocker: {
                            kind: "approval" as const,
                            threadId,
                            expiresAt: blockerDeadline,
                          },
                          waitExpiresAt: blockerDeadline,
                        }
                      : {}),
                  })
                : Effect.undefined,
            readSupervisorReport: (updateId) =>
              includeSupervisor
                ? Effect.succeed({
                    updateId,
                    threadId: makeStableUpdateAuditThreadId(updateId),
                    activeRunId: supervisorStatus === "active" ? runId : null,
                    status: supervisorStatus,
                    hosts: [
                      {
                        environmentId: VIGILIA_ID,
                        revision: REV_NEW,
                        installation: "committed" as const,
                        review:
                          supervisorStatus === "reviewed"
                            ? ("reviewed" as const)
                            : ("pending" as const),
                      },
                      {
                        environmentId: LAPTOP_ID,
                        review:
                          supervisorStatus === "reviewed"
                            ? ("reviewed" as const)
                            : ("pending" as const),
                      },
                    ],
                    actions: [
                      {
                        actionId: "act-1",
                        requestId: "req-1",
                        outcome: "uncertain" as const,
                        target: {
                          updateId,
                          environmentId: VIGILIA_ID,
                          threadId,
                          originalRunId: runId,
                        },
                        createdAt: updateStart,
                        updatedAt: updateFinish,
                      },
                    ],
                    findings: ["Pending approval thread observed."],
                  })
                : Effect.undefined,
          });

          const attempt = yield* coordinator.authorize({
            revision: REV_NEW,
            actor: { sessionId: "interactive-1", clientSurface: "web" },
            idempotencyKey: "proj-key-1",
          });

          // Before any receipt or supervisor report exists, missing measurements remain undefined.
          const liveStatus = decodeStatus(encodeStatus(yield* coordinator.status));
          const vigiliaLive = liveStatus.hosts.find((host) => host.environmentId === VIGILIA_ID);
          const laptopLive = liveStatus.hosts.find((host) => host.environmentId === LAPTOP_ID);
          expect(vigiliaLive?.phase).toBe("waiting");
          expect(vigiliaLive?.waitExpiresAt).toBe(blockerDeadline);
          expect(vigiliaLive?.blocker).toEqual({
            kind: "approval",
            threadId,
            expiresAt: blockerDeadline,
          });
          expect(laptopLive?.connection).toBe("offline");
          expect(liveStatus.activeAttempt?.supervisor).toBeUndefined();
          expect(liveStatus.latestAttempt).toBeUndefined();
          expect(liveStatus.activeAttempt?.hosts[0]?.interruptionMs).toBeUndefined();
          expect(liveStatus.activeAttempt?.hosts[0]?.receipt).toBeUndefined();
          expect(laptopReadHostCalls).toBe(1);
          expect(readInstallationCalls).toBe(0);

          // Repeated status calls while Laptop is offline reuse cached offline observation without
          // issuing repeated remote readHost or readInstallation calls.
          includeSupervisor = true;
          phase = "cut";
          const statusDuringCut = decodeStatus(encodeStatus(yield* coordinator.status));
          expect(
            statusDuringCut.hosts.find((host) => host.environmentId === VIGILIA_ID)?.phase,
          ).toBe("cut");
          expect(statusDuringCut.activeAttempt?.supervisor?.status).toBe("active");
          expect(statusDuringCut.activeAttempt?.supervisor?.activeRunId).toBe(runId);
          expect(laptopReadHostCalls).toBe(1);
          expect(readInstallationCalls).toBe(0);

          // History also reads cached receipts and local supervisor reports without remote readInstallation.
          const history = decodeHistory(encodeHistory(yield* coordinator.history));
          expect(history).toHaveLength(1);
          expect(history[0]?.updateId).toBe(attempt.updateId);
          expect(history[0]?.supervisor?.actions[0]?.outcome).toBe("uncertain");
          expect(history[0]?.hosts[0]?.pullRequests.complete).toBe(false);
          expect(readInstallationCalls).toBe(0);

          // Cancelling makes the attempt terminal: activeAttempt becomes undefined while latestAttempt
          // preserves the terminal outcome and late supervisor completion across status refreshes.
          yield* coordinator.cancel({
            updateId: attempt.updateId,
            actor: { sessionId: "interactive-1", clientSurface: "web" },
          });
          supervisorStatus = "reviewed";
          const terminalStatus = decodeStatus(encodeStatus(yield* coordinator.status));
          expect(terminalStatus.activeAttempt).toBeUndefined();
          expect(terminalStatus.latestAttempt?.updateId).toBe(attempt.updateId);
          expect(terminalStatus.latestAttempt?.hosts.map((host) => host.status)).toEqual([
            "cancelled",
            "cancelled",
          ]);
          expect(terminalStatus.latestAttempt?.supervisor?.status).toBe("reviewed");
          expect(laptopReadHostCalls).toBe(1);

          // After the 30 s offline backoff window expires, a new status call refreshes the peer probe once.
          yield* TestClock.adjust("31 seconds");
          yield* coordinator.status;
          expect(laptopReadHostCalls).toBe(2);

          // Coordinator refuses remote turn retry when retryHostTurn is not authorized locally.
          const remoteRetryExit = yield* Effect.result(
            coordinator.retry({
              updateId: attempt.updateId,
              environmentId: LAPTOP_ID,
              threadId,
              originalRunId: runId,
              actor: { sessionId: "interactive-1", clientSurface: "web" },
            }),
          );
          expect(remoteRetryExit._tag).toBe("Failure");
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "enforces maintenance scope on server and client permission tables and distinguishes stale vs fresh work evidence",
    () =>
      Effect.gen(function* () {
        for (const method of [
          STABLE_UPDATES_WS_METHODS.authorize,
          STABLE_UPDATES_WS_METHODS.cancel,
          STABLE_UPDATES_WS_METHODS.retry,
          STABLE_UPDATES_WS_METHODS.retryLocalTurn,
          STABLE_UPDATES_WS_METHODS.stopSupervisor,
        ]) {
          expect(requiredScopeForRpcMethod(method)).toBe(AuthEnvironmentMaintainScope);
          expect(clientRpcRequiredScopes(method, undefined)).toEqual([
            AuthEnvironmentMaintainScope,
          ]);
        }
        for (const method of [
          STABLE_UPDATES_WS_METHODS.status,
          STABLE_UPDATES_WS_METHODS.history,
          STABLE_UPDATES_WS_METHODS.reportClientWork,
        ]) {
          expect(requiredScopeForRpcMethod(method)).toBe(AuthOrchestrationReadScope);
          expect(clientRpcRequiredScopes(method, undefined)).toEqual([]);
        }

        const evidence = yield* makeStableUpdateWorkEvidence({
          defaultMaxAgeMs: 60_000,
          observeEmptyConnections: true,
        });
        const empty = yield* evidence.readFresh();
        expect(empty?.activeConnectionCount).toBe(0);
        expect(empty?.inUse).toBe(false);

        yield* evidence.registerConnection("sess-1:conn-1");
        expect(yield* evidence.readFresh()).toBeUndefined();

        yield* evidence.report("sess-1:conn-1", {
          unsavedDrafts: ["draft:0123456789abcdef"],
          inUse: true,
          connection: "unmetered",
        });
        const busy = yield* evidence.readFresh();
        expect(busy?.inUse).toBe(true);
        expect(busy?.unsavedDrafts).toEqual(["draft:0123456789abcdef"]);

        yield* evidence.report("sess-1:conn-1", {
          unsavedDrafts: [],
          inUse: false,
          connection: "unmetered",
        });
        const idle = yield* evidence.readFresh();
        expect(idle?.inUse).toBe(false);
        expect(idle?.unsavedDrafts).toEqual([]);

        expect(yield* evidence.readFresh(-1)).toBeUndefined();
      }),
  );

  it.effect(
    "enforces WsRpcGroupMesura authorization and executes permitted retryLocalTurn on the target host without impersonating a supervisor",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "mesura-p5-rpc-" });
          const threadId = ThreadId.make("thread-laptop-turn");
          const originalRunId = RunId.make("run-laptop-1");
          const retriedLocalTurns: Array<{
            readonly environmentId: string;
            readonly updateId: string;
            readonly threadId: ThreadId;
            readonly originalRunId: RunId;
          }> = [];

          const server = yield* makeMesuraServerScope();
          const coordinator = yield* makeStableUpdateCoordinator({
            stateDirectory: stateDir,
            source: TRUSTED_SOURCE,
            hosts: { vigilia: VIGILIA_ID, laptop: LAPTOP_ID },
            verifyDownloadedLocally: false,
            readMain: Effect.succeed(REV_NEW),
            build: () => Effect.die(new Error("not used")),
            readChecks: () => Effect.undefined,
            readHost: () =>
              Effect.succeed({
                installedRevision: REV_OLD,
                connection: "unmetered" as const,
                work: undefined,
              }),
            download: () => Effect.die(new Error("not used")),
            handoff: () => Effect.die(new Error("not used")),
            readInstallation: () => Effect.undefined,
            readPullRequests: () => Effect.undefined,
          });

          const recoveryService: ProviderRuntimeRecovery.ProviderRuntimeRecoveryService["Service"] =
            {
              reconcile: () => Effect.succeed(EMPTY_RECONCILIATION_SUMMARY),
              prepareForShutdown: Effect.void,
              recover: Effect.succeed(EMPTY_RECOVERY_SUMMARY),
              stableUpdates: {
                ...ProviderRuntimeRecovery.unavailableStableUpdates,
                retryTurn: (key, entry) =>
                  Effect.sync(() => {
                    retriedLocalTurns.push({
                      environmentId: key.environmentId,
                      updateId: key.updateId,
                      threadId: entry.threadId,
                      originalRunId: entry.originalRunId,
                    });
                  }),
              },
            };

          const serverEnvService: ServerEnvironment.ServerEnvironment["Service"] = {
            getEnvironmentId: Effect.succeed(LAPTOP_ID),
            getDescriptor: Effect.succeed({
              environmentId: LAPTOP_ID,
              label: "Laptop",
              platform: { os: "linux", arch: "x64" },
              serverVersion: "0.0.0-test",
              capabilities: { repositoryIdentity: true, terminalPanel: true },
            }),
          };

          const hostDeps = Layer.mergeAll(
            Layer.succeedContext(server.context),
            Layer.succeed(StableUpdateCoordinator, coordinator),
            Layer.succeed(ServerEnvironment.ServerEnvironment, serverEnvService),
            Layer.succeed(ProviderRuntimeRecovery.ProviderRuntimeRecoveryService, recoveryService),
          );

          // 1. Read-only client can read status/history but cannot authorize or retryLocalTurn.
          const readOnlyClient = yield* RpcTest.makeClient(WsRpcGroupMesura).pipe(
            Effect.provide(
              Layer.mergeAll(
                layerWsRpcMesura.pipe(
                  Layer.provide(
                    Layer.merge(
                      hostDeps,
                      Layer.succeed(MesuraRpcSession, {
                        sessionId: AuthSessionId.make("sess-ro"),
                        clientSurface: "web",
                      }),
                    ),
                  ),
                ),
                RpcAuthorization.layer([AuthOrchestrationReadScope]),
                makeRpcInstrumentationLayer({ userAgent: undefined, surface: undefined }),
              ),
            ),
          );
          const roStatus = yield* readOnlyClient[STABLE_UPDATES_WS_METHODS.status]({});
          expect(roStatus.hosts.map((host) => host.environmentId)).toEqual([VIGILIA_ID, LAPTOP_ID]);
          const deniedAuth = yield* readOnlyClient[STABLE_UPDATES_WS_METHODS.authorize]({
            revision: REV_NEW,
          }).pipe(Effect.flip);
          expect(deniedAuth).toMatchObject({
            _tag: "EnvironmentAuthorizationError",
            requiredPermission: AuthEnvironmentMaintainScope,
          });
          const deniedLocalRetry = yield* readOnlyClient[STABLE_UPDATES_WS_METHODS.retryLocalTurn]({
            updateId: "upd-local",
            environmentId: LAPTOP_ID,
            threadId,
            originalRunId,
          }).pipe(Effect.flip);
          expect(deniedLocalRetry).toMatchObject({
            _tag: "EnvironmentAuthorizationError",
            requiredPermission: AuthEnvironmentMaintainScope,
          });

          // 2. Permitted interactive client executes retryLocalTurn on local host and rejects wrong host.
          const adminClient = yield* RpcTest.makeClient(WsRpcGroupMesura).pipe(
            Effect.provide(
              Layer.mergeAll(
                layerWsRpcMesura.pipe(
                  Layer.provide(
                    Layer.merge(
                      hostDeps,
                      Layer.succeed(MesuraRpcSession, {
                        sessionId: AuthSessionId.make("sess-admin"),
                        clientSurface: "web",
                      }),
                    ),
                  ),
                ),
                RpcAuthorization.layer([AuthOrchestrationReadScope, AuthEnvironmentMaintainScope]),
                makeRpcInstrumentationLayer({ userAgent: undefined, surface: undefined }),
              ),
            ),
          );
          yield* adminClient[STABLE_UPDATES_WS_METHODS.retryLocalTurn]({
            updateId: "upd-local",
            environmentId: LAPTOP_ID,
            threadId,
            originalRunId,
          });
          expect(retriedLocalTurns).toEqual([
            {
              environmentId: LAPTOP_ID,
              updateId: "upd-local",
              threadId,
              originalRunId,
            },
          ]);
          const mismatchError = yield* adminClient[STABLE_UPDATES_WS_METHODS.retryLocalTurn]({
            updateId: "upd-local",
            environmentId: VIGILIA_ID,
            threadId,
            originalRunId,
          }).pipe(Effect.flip);
          expect(mismatchError).toMatchObject({
            _tag: "StableUpdateCoordinatorError",
            reason: "environment-mismatch",
          });

          // 3. Non-interactive client (clientSurface: null) is rejected even with maintain scope.
          const nonInteractiveClient = yield* RpcTest.makeClient(WsRpcGroupMesura).pipe(
            Effect.provide(
              Layer.mergeAll(
                layerWsRpcMesura.pipe(
                  Layer.provide(
                    Layer.merge(
                      hostDeps,
                      Layer.succeed(MesuraRpcSession, {
                        sessionId: AuthSessionId.make("sess-cli"),
                        clientSurface: null,
                      }),
                    ),
                  ),
                ),
                RpcAuthorization.layer([AuthOrchestrationReadScope, AuthEnvironmentMaintainScope]),
                makeRpcInstrumentationLayer({ userAgent: undefined, surface: undefined }),
              ),
            ),
          );
          const nonInteractiveErr = yield* nonInteractiveClient[
            STABLE_UPDATES_WS_METHODS.retryLocalTurn
          ]({
            updateId: "upd-local",
            environmentId: LAPTOP_ID,
            threadId,
            originalRunId,
          }).pipe(Effect.flip);
          expect(nonInteractiveErr).toMatchObject({
            _tag: "StableUpdateCoordinatorError",
            reason: "unauthenticated-actor",
          });
        }),
      ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.effect(
    "keeps draining handoff-in-flight hosts cancellable, refuses sealed/unreachable cancel, and lets safe siblings cancel independently (P1-3)",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "mesura-p5-p13-" });
          const threadId = ThreadId.make("thread-drain-blocker");
          const deadline = "2026-12-20T10:05:00.000Z";
          let vigiliaPhase: "waiting" | "cut" = "waiting";
          let cancelCutOutcome: "cancelled" | "not_draining" | "not_found" = "cancelled";
          const cancelCutCalls: Array<{
            readonly environmentId: string;
            readonly requireActive?: boolean;
          }> = [];
          const handoffEntered = yield* Deferred.make<void>();
          const handoffRelease = yield* Deferred.make<void>();

          const coordinator = yield* makeStableUpdateCoordinator({
            stateDirectory: stateDir,
            source: TRUSTED_SOURCE,
            hosts: { vigilia: VIGILIA_ID, laptop: LAPTOP_ID },
            verifyDownloadedLocally: false,
            readMain: Effect.succeed(REV_NEW),
            build: (request) =>
              Effect.gen(function* () {
                const vigiliaPkg = yield* makeSignedTestPackage(
                  fs,
                  stateDir,
                  request.revision,
                  "vigilia",
                );
                const laptopPkg = yield* makeSignedTestPackage(
                  fs,
                  stateDir,
                  request.revision,
                  "desktop",
                );
                return {
                  source: TRUSTED_SOURCE,
                  packages: {
                    [VIGILIA_ID]: vigiliaPkg,
                    [LAPTOP_ID]: laptopPkg,
                  },
                };
              }),
            readChecks: (revision) => Effect.succeed({ revision, status: "passed" as const }),
            readHost: (environmentId) =>
              Effect.succeed(
                environmentId === VIGILIA_ID
                  ? {
                      installedRevision: REV_OLD,
                      connection: "unmetered" as const,
                      work: { unsavedDrafts: [], activeTerminals: [], inUse: false },
                    }
                  : {
                      installedRevision: REV_OLD,
                      connection: "offline" as const,
                      work: undefined,
                    },
              ),
            download: (request) => Effect.succeed(request.packageDirectory),
            handoff: () =>
              Deferred.succeed(handoffEntered, undefined).pipe(
                Effect.andThen(Deferred.await(handoffRelease)),
              ),
            cancelHostCut: ({ environmentId, requireActive }) =>
              Effect.suspend(() => {
                cancelCutCalls.push({
                  environmentId,
                  ...(requireActive !== undefined ? { requireActive } : {}),
                });
                if (environmentId === LAPTOP_ID) {
                  return Effect.void;
                }
                if (cancelCutOutcome === "cancelled") {
                  return Effect.void;
                }
                if (cancelCutOutcome === "not_found") {
                  return Effect.fail(
                    new SupervisorPortError({ operation: "cancelHostCut", reason: "not_found" }),
                  );
                }
                return Effect.fail(
                  new SupervisorPortError({ operation: "cancelHostCut", reason: "not_draining" }),
                );
              }),
            readInstallation: () => Effect.undefined,
            readPullRequests: () => Effect.undefined,
            readHostLiveDetail: (environmentId) =>
              environmentId === VIGILIA_ID
                ? Effect.succeed({
                    phase: vigiliaPhase,
                    ...(vigiliaPhase === "waiting"
                      ? {
                          blocker: {
                            kind: "approval" as const,
                            threadId,
                            expiresAt: deadline,
                          },
                          waitExpiresAt: deadline,
                        }
                      : {}),
                  })
                : Effect.undefined,
          });

          const attempt = yield* coordinator.authorize({
            revision: REV_NEW,
            actor: { sessionId: "interactive-1", clientSurface: "web" },
            idempotencyKey: "p13-key-1",
          });
          // Progress Vigilia into live handoff-in-flight ("dispatching") while Laptop stays offline ("not-started").
          const reconcileFiber = yield* Effect.forkChild(coordinator.reconcile);
          yield* Deferred.await(handoffEntered);

          try {
            const drainingStatus = yield* coordinator.status;
            const vigiliaEntry = drainingStatus.activeAttempt?.hosts.find(
              (h) => h.environmentId === VIGILIA_ID,
            );
            const vigiliaLive = drainingStatus.hosts.find((h) => h.environmentId === VIGILIA_ID);
            expect(vigiliaEntry?.pendingReason).toBe("handoff-in-flight");
            expect(vigiliaEntry?.canCancel).toBe(true);
            expect(vigiliaLive?.phase).toBe("waiting");
            expect(vigiliaLive?.blocker?.kind).toBe("approval");

            // If Vigilia has already sealed cut (not_draining), cancelling Vigilia fails cleanly and
            // does not falsely acknowledge Vigilia cancelled, while Laptop can still cancel independently.
            vigiliaPhase = "cut";
            cancelCutOutcome = "not_draining";
            const sealedErr = yield* coordinator
              .cancel({
                updateId: attempt.updateId,
                environmentId: VIGILIA_ID,
                actor: { sessionId: "interactive-1", clientSurface: "web" },
              })
              .pipe(Effect.flip);
            expect(sealedErr).toMatchObject({ reason: "cancel-not-allowed" });
            expect(cancelCutCalls.at(-1)?.requireActive).toBe(true);

            // Returning not-found for a dispatching host is also refused (never falsely acknowledged).
            cancelCutOutcome = "not_found";
            const notFoundErr = yield* coordinator
              .cancel({
                updateId: attempt.updateId,
                environmentId: VIGILIA_ID,
                actor: { sessionId: "interactive-1", clientSurface: "web" },
              })
              .pipe(Effect.flip);
            expect(notFoundErr).toMatchObject({ reason: "cancel-not-allowed" });

            // Cancelling the safe offline sibling (Laptop) succeeds independently even while Vigilia is cut!
            const afterLaptopCancel = yield* coordinator.cancel({
              updateId: attempt.updateId,
              environmentId: LAPTOP_ID,
              actor: { sessionId: "interactive-1", clientSurface: "web" },
            });
            expect(afterLaptopCancel.hosts.find((h) => h.environmentId === LAPTOP_ID)?.status).toBe(
              "cancelled",
            );
            expect(
              afterLaptopCancel.hosts.find((h) => h.environmentId === VIGILIA_ID)?.status,
            ).toBe("pending");

            // If Vigilia is still draining when cancel races, atomic cancel succeeds.
            vigiliaPhase = "waiting";
            cancelCutOutcome = "cancelled";
            const afterVigiliaCancel = yield* coordinator.cancel({
              updateId: attempt.updateId,
              environmentId: VIGILIA_ID,
              actor: { sessionId: "interactive-1", clientSurface: "web" },
            });
            expect(
              afterVigiliaCancel.hosts.find((h) => h.environmentId === VIGILIA_ID)?.status,
            ).toBe("cancelled");
          } finally {
            yield* Deferred.succeed(handoffRelease, undefined);
            yield* Fiber.await(reconcileFiber);
          }
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "bounds slow peer status reads, deduplicates concurrent probes, rejects stale overwrites, and refreshes on peer reconnect (P1-7)",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "mesura-p5-p17-" });
          let laptopCalls = 0;
          const firstLaptopGate = yield* Deferred.make<{
            readonly installedRevision: string;
            readonly connection: "unmetered" | "offline";
            readonly work: undefined;
          }>();
          let mode: "slow-first" | "fast-offline" | "fast-online" = "slow-first";

          const coordinator = yield* makeStableUpdateCoordinator({
            stateDirectory: stateDir,
            source: TRUSTED_SOURCE,
            hosts: { vigilia: VIGILIA_ID, laptop: LAPTOP_ID },
            verifyDownloadedLocally: false,
            readMain: Effect.succeed(REV_NEW),
            build: () => Effect.die(new Error("not used")),
            readChecks: () => Effect.undefined,
            readHost: (environmentId) => {
              if (environmentId === VIGILIA_ID) {
                return Effect.succeed({
                  installedRevision: REV_OLD,
                  connection: "unmetered" as const,
                  work: undefined,
                });
              }
              laptopCalls += 1;
              if (mode === "slow-first") {
                return Deferred.await(firstLaptopGate);
              }
              return Effect.succeed({
                installedRevision: REV_OLD,
                connection: mode === "fast-online" ? ("unmetered" as const) : ("offline" as const),
                work: undefined,
              });
            },
            download: () => Effect.die(new Error("not used")),
            handoff: () => Effect.die(new Error("not used")),
            readInstallation: () => Effect.undefined,
            readPullRequests: () => Effect.undefined,
          });

          // Two concurrent cold-cache status calls share ONE peer probe and return promptly without blocking Vigilia.
          const [s1, s2] = yield* Effect.all([coordinator.status, coordinator.status], {
            concurrency: "unbounded",
          });
          expect(laptopCalls).toBe(1);
          expect(s1.hosts.find((h) => h.environmentId === VIGILIA_ID)?.connection).toBe(
            "unmetered",
          );
          expect(s1.hosts.find((h) => h.environmentId === LAPTOP_ID)?.connection).toBe("unknown");
          expect(s2.hosts.find((h) => h.environmentId === LAPTOP_ID)?.connection).toBe("unknown");

          // Complete the slow probe with offline -> cache stores offline.
          yield* Deferred.succeed(firstLaptopGate, {
            installedRevision: REV_OLD,
            connection: "offline" as const,
            work: undefined,
          });
          yield* Effect.yieldNow;
          const afterOffline = yield* coordinator.status;
          expect(afterOffline.hosts.find((h) => h.environmentId === LAPTOP_ID)?.connection).toBe(
            "offline",
          );
          expect(laptopCalls).toBe(1);

          // Explicit refreshPeer invalidates the offline TTL immediately when Laptop reconnects.
          mode = "fast-online";
          const afterReconnect = yield* coordinator.readStatus!({ refreshPeer: true });
          yield* Effect.yieldNow;
          const settledOnline =
            afterReconnect.hosts.find((h) => h.environmentId === LAPTOP_ID)?.connection ===
            "unmetered"
              ? afterReconnect
              : yield* coordinator.status;
          expect(settledOnline.hosts.find((h) => h.environmentId === LAPTOP_ID)?.connection).toBe(
            "unmetered",
          );
          expect(laptopCalls).toBe(2);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "stops active and pre-run supervisor audits atomically via WsRpcGroupMesura without stranding runs or touching wrong attempts (P1-8)",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "mesura-p5-p18-" });
          const database = yield* makeDatabase;
          const runtime = yield* makeRuntime(database, "ws-projection-p18");
          const inst = yield* makeInstallation();
          const activeUpdateId = "upd-p18-active";
          const preRunUpdateId = "upd-p18-prerun";

          yield* recordCompletedTurn(runtime, activeUpdateId);
          yield* inst.activate(activeUpdateId);
          yield* updateLifecycle(runtime.recovery).recover(
            { environmentId: "fence-vigilia", updateId: activeUpdateId },
            allExited,
          );

          const ports = makeSupervisorPorts();
          const confirmRegistry = yield* StableUpdateRepairConfirmRegistry;
          const supervisor = yield* bootSupervisor(runtime, inst.paths.home, ports);
          if (supervisor.stopAudit !== undefined) {
            const stopAudit = supervisor.stopAudit;
            yield* (
              confirmRegistry.registerStop?.((updateId) =>
                stopAudit(updateId).pipe(
                  Effect.mapError(
                    (cause) =>
                      new SupervisorPortError({
                        operation: "stopAudit",
                        reason: cause instanceof Error ? cause.message : String(cause),
                      }),
                  ),
                ),
              ) ?? Effect.void
            );
          }

          // 1. Active run: reconcile launches provider with a real runId, then stopAudit interrupts it durably.
          yield* supervisor.reconcile;
          yield* runtime.worker.drain();
          const launch = ports.latestLaunch();
          const beforeStop = yield* supervisor.report(activeUpdateId);
          expect(beforeStop?.status).toBe("active");
          expect(beforeStop?.activeRunId).toMatch(/^run:/u);

          const coordinator = yield* makeStableUpdateCoordinator({
            stateDirectory: stateDir,
            source: TRUSTED_SOURCE,
            hosts: { vigilia: VIGILIA_ID, laptop: LAPTOP_ID },
            verifyDownloadedLocally: false,
            readMain: Effect.succeed(REV_NEW),
            build: () => Effect.die(new Error("not used")),
            readChecks: () => Effect.undefined,
            readHost: () =>
              Effect.succeed({
                installedRevision: REV_OLD,
                connection: "unmetered" as const,
                work: undefined,
              }),
            download: () => Effect.die(new Error("not used")),
            handoff: () => Effect.die(new Error("not used")),
            readInstallation: () => Effect.undefined,
            readPullRequests: () => Effect.undefined,
            stopSupervisor: (id) => confirmRegistry.stop!(id),
          });

          const server = yield* makeMesuraServerScope();
          const hostDeps = Layer.mergeAll(
            Layer.succeedContext(server.context),
            Layer.succeed(StableUpdateCoordinator, coordinator),
            Layer.succeed(ServerEnvironment.ServerEnvironment, {
              getEnvironmentId: Effect.succeed(VIGILIA_ID),
              getDescriptor: Effect.succeed({
                environmentId: VIGILIA_ID,
                label: "Vigilia",
                platform: { os: "linux" as const, arch: "x64" as const },
                serverVersion: "0.0.0-test",
                capabilities: { repositoryIdentity: true, terminalPanel: true },
              }),
            }),
            Layer.succeed(ProviderRuntimeRecovery.ProviderRuntimeRecoveryService, {
              reconcile: () => Effect.succeed(EMPTY_RECONCILIATION_SUMMARY),
              prepareForShutdown: Effect.void,
              recover: Effect.succeed(EMPTY_RECOVERY_SUMMARY),
              stableUpdates: ProviderRuntimeRecovery.unavailableStableUpdates,
            }),
          );

          const adminClient = yield* RpcTest.makeClient(WsRpcGroupMesura).pipe(
            Effect.provide(
              Layer.mergeAll(
                layerWsRpcMesura.pipe(
                  Layer.provide(
                    Layer.merge(
                      hostDeps,
                      Layer.succeed(MesuraRpcSession, {
                        sessionId: AuthSessionId.make("sess-admin"),
                        clientSurface: "web",
                      }),
                    ),
                  ),
                ),
                RpcAuthorization.layer([AuthOrchestrationReadScope, AuthEnvironmentMaintainScope]),
                makeRpcInstrumentationLayer({ userAgent: undefined, surface: undefined }),
              ),
            ),
          );

          const stopped = yield* adminClient[STABLE_UPDATES_WS_METHODS.stopSupervisor]({
            updateId: activeUpdateId,
          });
          expect(stopped.status).toBe("stopped");
          expect(stopped.activeRunId ?? null).toBeNull();
          expect(ports.interrupted).toContain(launch.authorization);

          // 2. Pre-run window (activeRunId: null): stopAudit transitions to stopped and a subsequent
          // reconcile never launches a stranded provider run.
          yield* insertAuditIfAbsent(runtime.sql, {
            updateId: preRunUpdateId,
            threadId: makeStableUpdateAuditThreadId(preRunUpdateId),
            activeRunId: null,
            status: "active",
            installation: "committed",
            revision: REV_NEW,
            attemptedRevision: REV_NEW,
            previousRevision: REV_OLD,
            modelIndex: 0,
            activeAttemptId: null,
            generation: 0,
            hosts: [
              {
                environmentId: "fence-vigilia",
                revision: REV_NEW,
                installation: "committed",
                review: "pending",
              },
              {
                environmentId: "fence-laptop",
                review: "pending",
              },
            ],
            hostEvidence: {},
            findings: [],
            pendingSettlement: null,
            createdAt: "2026-12-20T10:00:00.000Z",
            updatedAt: "2026-12-20T10:00:00.000Z",
          });

          const launchCountBefore = ports.starts.length;
          const stoppedPreRun = yield* adminClient[STABLE_UPDATES_WS_METHODS.stopSupervisor]({
            updateId: preRunUpdateId,
          });
          expect(stoppedPreRun.status).toBe("stopped");
          expect(stoppedPreRun.activeRunId ?? null).toBeNull();
          yield* supervisor.reconcile;
          expect(ports.starts.length).toBe(launchCountBefore);

          // 3. Wrong / already-terminal updateId is rejected cleanly.
          const missingErr = yield* adminClient[STABLE_UPDATES_WS_METHODS.stopSupervisor]({
            updateId: "upd-nonexistent",
          }).pipe(Effect.flip);
          expect(missingErr).toMatchObject({
            _tag: "StableUpdateCoordinatorError",
            reason: "audit-not-found",
          });

          // 4. Read-only caller is denied by authorization.
          const readOnlyClient = yield* RpcTest.makeClient(WsRpcGroupMesura).pipe(
            Effect.provide(
              Layer.mergeAll(
                layerWsRpcMesura.pipe(
                  Layer.provide(
                    Layer.merge(
                      hostDeps,
                      Layer.succeed(MesuraRpcSession, {
                        sessionId: AuthSessionId.make("sess-ro"),
                        clientSurface: "web",
                      }),
                    ),
                  ),
                ),
                RpcAuthorization.layer([AuthOrchestrationReadScope]),
                makeRpcInstrumentationLayer({ userAgent: undefined, surface: undefined }),
              ),
            ),
          );
          const roErr = yield* readOnlyClient[STABLE_UPDATES_WS_METHODS.stopSupervisor]({
            updateId: activeUpdateId,
          }).pipe(Effect.flip);
          expect(roErr).toMatchObject({
            _tag: "EnvironmentAuthorizationError",
            requiredPermission: AuthEnvironmentMaintainScope,
          });
        }),
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            NodeServices.layer,
            NodeCrypto.layer,
            layerStableUpdateRepairConfirmRegistry,
          ),
        ),
      ),
  );

  it.effect(
    "omits interruptionMs without verified cutover timestamps, changes historyRevision on older audit/action edits, and preserves newer installedRevision across late older receipts (P1-9, P1-10, P1-12)",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "mesura-p5-p19-" });
          const REV_2 = "3".repeat(40);
          const REV_3 = "4".repeat(40);
          let mainRevision = REV_NEW;
          const receiptByUpdate = new Map<
            string,
            {
              readonly requestedRevision: string;
              readonly installedRevision: string;
              readonly installation: "committed";
              readonly startedAt?: string;
              readonly readyAt?: string | null;
              readonly finishedAt?: string;
            }
          >();
          const packageIdByUpdateHost = new Map<string, string>();
          let supervisorRevision = "audit-v1";
          let laptopOnline = true;

          const coordinator = yield* makeStableUpdateCoordinator({
            stateDirectory: stateDir,
            source: TRUSTED_SOURCE,
            hosts: { vigilia: VIGILIA_ID, laptop: LAPTOP_ID },
            verifyDownloadedLocally: false,
            readMain: Effect.sync(() => mainRevision),
            build: (request) =>
              Effect.gen(function* () {
                const vigiliaPkg = yield* makeSignedTestPackage(
                  fs,
                  stateDir,
                  request.revision,
                  "vigilia",
                );
                const laptopPkg = yield* makeSignedTestPackage(
                  fs,
                  stateDir,
                  request.revision,
                  "desktop",
                );
                return {
                  source: TRUSTED_SOURCE,
                  packages: {
                    [VIGILIA_ID]: vigiliaPkg,
                    [LAPTOP_ID]: laptopPkg,
                  },
                };
              }),
            readChecks: (revision) => Effect.succeed({ revision, status: "passed" as const }),
            readHost: (environmentId) =>
              Effect.succeed(
                environmentId === VIGILIA_ID
                  ? {
                      installedRevision: REV_OLD,
                      connection: "unmetered" as const,
                      work: { unsavedDrafts: [], activeTerminals: [], inUse: false },
                    }
                  : {
                      installedRevision: laptopOnline ? REV_OLD : "",
                      connection: laptopOnline ? ("unmetered" as const) : ("offline" as const),
                      work: { unsavedDrafts: [], activeTerminals: [], inUse: false },
                    },
              ),
            download: (request) => Effect.succeed(request.packageDirectory),
            handoff: (request) =>
              Effect.sync(() => {
                packageIdByUpdateHost.set(
                  `${request.environmentId}:${request.updateId}`,
                  request.packageId,
                );
              }),
            readInstallation: (environmentId, updateId) =>
              Effect.sync(() => {
                const entry = receiptByUpdate.get(updateId);
                if (entry === undefined) return undefined;
                return {
                  ...entry,
                  finishedAt: entry.finishedAt ?? "2026-12-20T10:05:23.000Z",
                  inventory: {
                    environmentId,
                    updateId,
                    packageId:
                      packageIdByUpdateHost.get(`${environmentId}:${updateId}`) ?? "pkg-unknown",
                    status: "recovering" as const,
                    blockers: [],
                    turns: [],
                  },
                };
              }),
            readPullRequests: () => Effect.undefined,
            readSupervisorHistoryRevision: () => Effect.sync(() => supervisorRevision),
          });

          // Attempt 1: receipt lacks verified startedAt / readyAt -> interruptionMs MUST remain undefined (P1-9).
          const a1 = yield* coordinator.authorize({
            revision: REV_NEW,
            actor: { sessionId: "interactive-1", clientSurface: "web" },
            idempotencyKey: "p19-key-1",
          });
          yield* coordinator.reconcile; // dispatches both hosts

          receiptByUpdate.set(a1.updateId, {
            requestedRevision: REV_NEW,
            installedRevision: REV_NEW,
            installation: "committed",
            readyAt: null,
            finishedAt: "2026-12-20T10:05:23.000Z",
          });
          yield* coordinator.reconcile;

          const historyAfterA1 = yield* coordinator.history;
          const a1Record = historyAfterA1.find((entry) => entry.updateId === a1.updateId);
          expect(a1Record?.hosts[0]?.status).toBe("committed");
          expect(a1Record?.hosts[0]?.interruptionMs).toBeUndefined();

          // P1-10: status.historyRevision reflects supervisor/older-audit changes even with identical attempt counts.
          const revBefore = (yield* coordinator.status).historyRevision;
          supervisorRevision = "audit-v2-same-count-outcome-applied";
          const revAfter = (yield* coordinator.status).historyRevision;
          expect(revBefore).toBeDefined();
          expect(revAfter).toBeDefined();
          expect(revAfter).not.toBe(revBefore);

          // P1-12: Attempt 2 installs REV_2 on Vigilia and Laptop; then Attempt 1's historical receipt
          // receives late inventory/evidence during reconcile and must NEVER overwrite knownHostRevisions back to REV_NEW!
          mainRevision = REV_2;
          const a2 = yield* coordinator.authorize({
            revision: REV_2,
            actor: { sessionId: "interactive-1", clientSurface: "web" },
            idempotencyKey: "p19-key-2",
          });
          receiptByUpdate.set(a2.updateId, {
            requestedRevision: REV_2,
            installedRevision: REV_2,
            installation: "committed",
            startedAt: "2026-12-20T10:10:00.000Z",
            readyAt: "2026-12-20T10:10:15.000Z",
            finishedAt: "2026-12-20T10:10:15.000Z",
          });
          yield* coordinator.reconcile;
          yield* coordinator.reconcile;
          const historyAfterA2 = yield* coordinator.history;
          const a2Record = historyAfterA2.find((entry) => entry.updateId === a2.updateId);
          expect(a2Record?.hosts[0]?.interruptionMs).toBe(15_000);

          // Now mutate Attempt 1's historical receipt and run reconcile so refreshHistoricalReceipts processes Attempt 1 AFTER Attempt 2!
          receiptByUpdate.set(a1.updateId, {
            requestedRevision: REV_NEW,
            installedRevision: REV_NEW,
            installation: "committed",
            startedAt: "2026-12-20T10:00:00.000Z",
            readyAt: "2026-12-20T10:00:12.000Z",
            finishedAt: "2026-12-20T10:00:12.000Z",
          });
          yield* coordinator.reconcile;

          // Even when Laptop goes offline now, status reports REV_2 (not stale REV_NEW),
          // and Attempt 3 records previousRevision: REV_2.
          laptopOnline = false;
          const offlineStatus = yield* coordinator.readStatus!({ refreshPeer: true });
          yield* Effect.yieldNow;
          const settledStatus =
            offlineStatus.hosts.find((h) => h.environmentId === LAPTOP_ID)?.connection === "offline"
              ? offlineStatus
              : yield* coordinator.status;
          expect(
            settledStatus.hosts.find((h) => h.environmentId === LAPTOP_ID)?.installedRevision,
          ).toBe(REV_2);

          mainRevision = REV_3;
          const a3 = yield* coordinator.authorize({
            revision: REV_3,
            actor: { sessionId: "interactive-1", clientSurface: "web" },
            idempotencyKey: "p19-key-3",
          });
          expect(a3.hosts.find((h) => h.environmentId === LAPTOP_ID)?.previousRevision).toBe(REV_2);
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
  );
});
