import * as NodeOS from "node:os";

import { CommandId, EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ORCHESTRATION_PROTOCOL_VERSION } from "@t3tools/contracts/environment";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  STABLE_UPDATE_CHECKS_API_BASE_URL_ENV,
  STABLE_UPDATE_LAPTOP_ENV_ID,
  STABLE_UPDATE_SOURCE_REPO_ENV,
  STABLE_UPDATE_TRUSTED_SOURCE_DEFAULT,
  STABLE_UPDATE_TRUSTED_SOURCE_ENV,
  StableUpdateCoordinatorError,
} from "@t3tools/contracts/stableUpdates";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  readSelectedRevisionFile,
  STABLE_UPDATE_ROLE_ENV,
} from "@t3tools/shared/stableUpdateInstaller";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as SqlClient from "effect/sql/SqlClient";
import * as HttpClient from "effect/http/HttpClient";

import { prepareStableRevision } from "../../../../scripts/mesura-channel/stable/prepare.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderRuntimeRecovery from "../orchestration-v2/ProviderRuntimeRecoveryService.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as ServerRuntimeStartup from "../serverRuntimeStartup.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as Audit from "./audit.ts";
import {
  makeStableUpdateCoordinator,
  StableUpdateCoordinator,
  toCoordinatorError,
} from "./coordinatorCore.ts";
import {
  checkCandidateReconnectCompatibility,
  collectRealLocalWorkSnapshot,
  inspectLocalHostAttemptState,
  performLocalVigiliaHandoff,
  readAuthoritativeCheckEvidence,
  readAuthoritativePullRequestsInterval,
  readLocalHostInstallationReceipt,
  readTrustedGitMainRevision,
  type LocalWorkStateSnapshot,
} from "./distribution.ts";
import { cancelServerStableUpdateCut } from "./handoff.ts";
import * as Inventory from "./inventory.ts";
import { StableUpdateSupervisorPeerBridge } from "./supervisor.ts";
import {
  StableUpdateRepairConfirmRegistry,
  type StopSupervisorAuditOutcome,
} from "./supervisorTools.ts";
import { makeCoordinatorSupervisorPeerBridge, makePeerStableUpdateClient } from "./transport.ts";
import { StableUpdateWorkEvidence } from "./workEvidence.ts";

export {
  makeStableUpdateCoordinator,
  StableUpdateCoordinator,
  type StableUpdateAuthorizationActor,
  type StableUpdateBuildRequest,
  type StableUpdateCoordinatorOptions,
  type StableUpdateCoordinatorPortError,
  type StableUpdateCoordinatorService,
  type StableUpdateHandoffOutcome,
  type StableUpdateReconnectCompatibilityContext,
} from "./coordinatorCore.ts";

const DEFAULT_RECONCILE_INTERVAL = Duration.seconds(30);

/**
 * Production Vigilia stable-update coordinator and supervisor peer-bridge layer.
 * Activates ONLY when running in Vigilia stable role (`MESURA_STABLE_UPDATE_ROLE=vigilia`)
 * outside desktop mode — never on desktop or Dev/Lab channels.
 */
export const layerStableUpdateCoordinatorAndPeerBridge: Layer.Layer<
  never,
  never,
  | ServerConfig.ServerConfig
  | ServerRuntimeStartup.ServerRuntimeStartup
  | ServerEnvironment.ServerEnvironment
  | ProviderRuntimeRecovery.ProviderRuntimeRecoveryService
  | PeerLinks.PeerLinks
  | HttpClient.HttpClient
> = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const env = yield* HostProcess.Environment;
    if (config.mode === "desktop" || env[STABLE_UPDATE_ROLE_ENV]?.trim() !== "vigilia") {
      return Layer.empty;
    }

    const startup = yield* ServerRuntimeStartup.ServerRuntimeStartup;
    const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
    const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
    const peerLinks = yield* PeerLinks.PeerLinks;
    const httpClient = yield* HttpClient.HttpClient;
    const terminalManager = yield* Effect.serviceOption(TerminalManager.TerminalManager);
    const workEvidence = yield* Effect.serviceOption(StableUpdateWorkEvidence);
    const sqlClient = yield* Effect.serviceOption(SqlClient.SqlClient);
    const confirmRegistry = yield* Effect.serviceOption(StableUpdateRepairConfirmRegistry);
    const orchestrator = yield* Effect.serviceOption(Orchestrator.OrchestratorV2);

    const vigiliaEnvironmentId = yield* serverEnvironment.getEnvironmentId;
    const configuredLaptopId = env[STABLE_UPDATE_LAPTOP_ENV_ID]?.trim() ?? "";

    // Pin trusted source independently of the checkout's own git config.
    const trustedSource =
      env[STABLE_UPDATE_TRUSTED_SOURCE_ENV] !== undefined
        ? env[STABLE_UPDATE_TRUSTED_SOURCE_ENV].trim()
        : STABLE_UPDATE_TRUSTED_SOURCE_DEFAULT;
    const sourceRepo = env[STABLE_UPDATE_SOURCE_REPO_ENV]?.trim() ?? "";
    const checksApiBaseUrl = env[STABLE_UPDATE_CHECKS_API_BASE_URL_ENV]?.trim() || undefined;
    const checksAuthToken = env.GITHUB_TOKEN?.trim() || env.GH_TOKEN?.trim() || undefined;
    const deployHome = env.HOME?.trim() || NodeOS.homedir();

    const peerClient = makePeerStableUpdateClient({
      coordinatorEnvironmentId: vigiliaEnvironmentId,
      peerLinks,
      httpClient,
    });

    const readLocalWorkSnapshot = Effect.fn("StableUpdates.vigilia.readLocalWorkSnapshot")(
      function* (): Effect.fn.Return<LocalWorkStateSnapshot | undefined> {
        const terminals =
          terminalManager._tag === "Some"
            ? yield* terminalManager.value.listMetadata.pipe(Effect.orElseSucceed(() => undefined))
            : undefined;
        const clientWorkEvidence =
          workEvidence._tag === "Some" ? yield* workEvidence.value.readFresh() : undefined;
        return collectRealLocalWorkSnapshot({ terminals, clientWorkEvidence });
      },
    );

    const verifyTargetLaptop = Effect.fn("StableUpdates.vigilia.verifyTargetLaptop")(function* () {
      if (configuredLaptopId === "" || configuredLaptopId === vigiliaEnvironmentId) {
        return yield* new StableUpdateCoordinatorError({
          reason: "laptop-not-configured",
          message:
            "MESURA_STABLE_UPDATE_LAPTOP_ENVIRONMENT_ID must pin the paired laptop environment ID.",
        });
      }
      const linked = yield* peerLinks.get(EnvironmentId.make(configuredLaptopId)).pipe(
        Effect.mapError(
          (cause) =>
            new StableUpdateCoordinatorError({
              reason: "laptop-link-unreadable",
              message: `Could not verify paired link for laptop ${configuredLaptopId}: ${cause.message}`,
            }),
        ),
      );
      if (linked._tag === "None") {
        return yield* new StableUpdateCoordinatorError({
          reason: "laptop-not-linked",
          message: `Configured laptop ${configuredLaptopId} is not paired in PeerLinks.`,
        });
      }
    });

    const coordinator = yield* makeStableUpdateCoordinator({
      stateDirectory: config.stateDir,
      source: trustedSource,
      hosts: { vigilia: vigiliaEnvironmentId, laptop: configuredLaptopId },
      verifyDownloadedLocally: false,
      verifyTargetLaptop: verifyTargetLaptop(),
      readMain:
        sourceRepo.length > 0
          ? readTrustedGitMainRevision(sourceRepo, { trustedSource }).pipe(
              Effect.filterOrFail(
                (rev): rev is string => rev !== undefined,
                () =>
                  new StableUpdateCoordinatorError({
                    reason: "main-unreadable",
                    message: `Could not resolve trusted main from ${sourceRepo}.`,
                  }),
              ),
            )
          : Effect.fail(
              new StableUpdateCoordinatorError({
                reason: "source-repo-unconfigured",
                message: "MESURA_STABLE_UPDATE_SOURCE_REPO is not configured.",
              }),
            ),
      build: (request, context) =>
        Effect.tryPromise({
          try: (signal) =>
            prepareStableRevision({
              revision: request.revision,
              priority: request.priority,
              deployHome,
              sourceRepository: sourceRepo,
              trustedSource,
              signal,
              ...(context?.retainedRevisions === undefined
                ? {}
                : { retainedRevisions: context.retainedRevisions }),
            }),
          catch: (cause) => toCoordinatorError("prepare-failed", cause),
        }).pipe(
          Effect.map((prepared) => ({
            source: prepared.source,
            packages: {
              [vigiliaEnvironmentId]: prepared.vigilia.packageDirectory,
              [configuredLaptopId]: prepared.desktop.packageDirectory,
            },
          })),
        ),
      readChecks: (revision) =>
        readAuthoritativeCheckEvidence({
          httpClient,
          trustedSource,
          revision,
          ...(checksApiBaseUrl === undefined ? {} : { apiBaseUrl: checksApiBaseUrl }),
          ...(checksAuthToken === undefined ? {} : { authToken: checksAuthToken }),
        }),
      readHost: (environmentId) =>
        environmentId === vigiliaEnvironmentId
          ? Effect.gen(function* () {
              const installedRevision = yield* Effect.promise(() =>
                readSelectedRevisionFile(config.baseDir, ""),
              );
              const snapshot = yield* readLocalWorkSnapshot();
              return {
                installedRevision,
                orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
                supportedProtocolVersions: [ORCHESTRATION_PROTOCOL_VERSION],
                connection: "unmetered" as const,
                work: snapshot?.work,
              };
            })
          : environmentId === ""
            ? Effect.succeed({
                installedRevision: "",
                connection: "offline" as const,
                work: undefined,
              })
            : peerClient.readHostStatus(environmentId, ""),
      checkReconnectCompatibility: Effect.fn("StableUpdates.checkReconnectCompatibility")(
        function* (environmentId, _revision, compatContext) {
          const clientProtocolVersions =
            workEvidence._tag === "Some"
              ? yield* workEvidence.value.readActiveProtocolVersions
              : [ORCHESTRATION_PROTOCOL_VERSION];
          if (environmentId === vigiliaEnvironmentId) {
            return checkCandidateReconnectCompatibility({
              targetRole: "vigilia",
              candidateProtocolVersions: compatContext?.candidateProtocolVersions,
              localProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
              clientProtocolVersions,
              ...(compatContext?.peerProtocolVersion === undefined
                ? {}
                : { peerProtocolVersion: compatContext.peerProtocolVersion }),
              peerAlreadyOnCandidate: compatContext?.peerAlreadyOnCandidate === true,
            });
          }
          const capabilitiesOk = yield* peerLinks.resolve(EnvironmentId.make(environmentId)).pipe(
            Effect.map(
              (resolved) =>
                resolved.capabilities.linkFence === true &&
                resolved.capabilities.mcpModeLimitHeader === true,
            ),
            Effect.orElseSucceed(() => false),
          );
          return checkCandidateReconnectCompatibility({
            targetRole: "desktop",
            candidateProtocolVersions: compatContext?.candidateProtocolVersions,
            localProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
            peerProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
            peerAlreadyOnCandidate: compatContext?.peerAlreadyOnCandidate === true,
            peerCapabilitiesCompatible: capabilitiesOk,
          });
        },
      ),
      download: (input) =>
        peerClient.preloadPackage({
          environmentId: input.environmentId,
          revision: input.revision,
          packageDirectory: input.packageDirectory,
          ...(input.expectedManifestSha256 === undefined
            ? {}
            : { expectedManifestSha256: input.expectedManifestSha256 }),
          ...(input.retainedRevisions === undefined
            ? {}
            : { retainRevisions: input.retainedRevisions }),
          role: "desktop",
        }),
      handoff: (request) =>
        request.environmentId === vigiliaEnvironmentId
          ? readLocalWorkSnapshot().pipe(
              Effect.flatMap((snapshot) =>
                performLocalVigiliaHandoff({
                  lifecycle: recovery.stableUpdates,
                  baseDir: config.baseDir,
                  environmentId: vigiliaEnvironmentId,
                  request,
                  work: snapshot?.work,
                  ...(snapshot?.observedAt === undefined
                    ? {}
                    : { workObservedAt: snapshot.observedAt }),
                  readFreshWorkState: readLocalWorkSnapshot(),
                }),
              ),
              Effect.as({ status: "handed-off" as const }),
            )
          : peerClient.handoff(request),
      readHostAttemptState: (environmentId, updateId) =>
        environmentId === vigiliaEnvironmentId
          ? inspectLocalHostAttemptState({
              baseDir: config.baseDir,
              environmentId: vigiliaEnvironmentId,
              updateId,
              lifecycle: recovery.stableUpdates,
            }).pipe(Effect.map((result) => result.state))
          : peerClient.readAttemptState(environmentId, updateId),
      readInstallation: (environmentId, updateId) =>
        environmentId === vigiliaEnvironmentId
          ? readLocalHostInstallationReceipt({
              baseDir: config.baseDir,
              environmentId: vigiliaEnvironmentId,
              updateId,
              lifecycle: recovery.stableUpdates,
            })
          : peerClient.readReceipt(environmentId, updateId),
      readPullRequests: (from, to) =>
        sourceRepo.length > 0 && trustedSource.length > 0
          ? readAuthoritativePullRequestsInterval({
              httpClient,
              repoPath: sourceRepo,
              trustedSource,
              fromRevision: from,
              toRevision: to,
              ...(checksApiBaseUrl === undefined ? {} : { apiBaseUrl: checksApiBaseUrl }),
              ...(checksAuthToken === undefined ? {} : { authToken: checksAuthToken }),
            })
          : Effect.undefined,
      cancelHostCut: ({ environmentId, updateId, requireActive }) =>
        environmentId === vigiliaEnvironmentId
          ? cancelServerStableUpdateCut({
              lifecycle: recovery.stableUpdates,
              environmentId,
              attemptId: updateId,
            }).pipe(
              Effect.catchIf(
                (error) =>
                  requireActive !== true &&
                  typeof error === "object" &&
                  error !== null &&
                  "_tag" in error &&
                  error._tag === "StableUpdateNotFoundError",
                () => Effect.void,
              ),
            )
          : peerClient.cancelCut({
              environmentId,
              updateId,
              ...(requireActive === true ? { requireActive: true } : {}),
            }),
      retryHostTurn: ({ environmentId, updateId, threadId, originalRunId }) =>
        environmentId === vigiliaEnvironmentId && originalRunId !== undefined
          ? recovery.stableUpdates.retryTurn(
              { environmentId, updateId },
              { threadId, originalRunId },
            )
          : Effect.fail(
              new StableUpdateCoordinatorError({
                reason: "remote-retry-unsupported",
                message: "Remote turn retry must go through authorized supervisor repair.",
              }),
            ),
      readSupervisorReport: (updateId) =>
        sqlClient._tag === "Some"
          ? Audit.buildAuditReport(sqlClient.value, updateId).pipe(
              Effect.orElseSucceed(() => undefined),
            )
          : Effect.undefined,
      readSupervisorHistoryRevision: () =>
        sqlClient._tag === "Some"
          ? Audit.readSupervisorHistoryToken(sqlClient.value).pipe(
              Effect.orElseSucceed(() => undefined),
            )
          : Effect.undefined,
      stopSupervisor: Effect.fn("StableUpdates.coordinator.stopSupervisor")(function* (
        updateId: string,
      ): Effect.fn.Return<StopSupervisorAuditOutcome, StableUpdateCoordinatorError> {
        if (confirmRegistry._tag === "Some" && confirmRegistry.value.stop !== undefined) {
          const liveRes = yield* Effect.result(confirmRegistry.value.stop(updateId));
          if (liveRes._tag === "Success") {
            return liveRes.success;
          }
          if (liveRes.failure.reason !== "supervisor_unavailable") {
            return yield* toCoordinatorError("stop-supervisor-failed", liveRes.failure);
          }
        }
        // Fallback before the live supervisor fiber finishes booting: persist durable Stop
        // directly on SQLite and interrupt any existing run without inventing a run ID.
        if (sqlClient._tag === "None") {
          return yield* new StableUpdateCoordinatorError({
            reason: "supervisor-unavailable",
            message: "Stable update supervisor storage is unavailable on this host.",
          });
        }
        const sql = sqlClient.value;
        const existing = yield* Audit.readAudit(sql, updateId).pipe(
          Effect.mapError((cause) => toCoordinatorError("stop-supervisor-failed", cause)),
        );
        if (existing === undefined) {
          return { kind: "not-found" as const };
        }
        if (existing.status === "reviewed") {
          const report = yield* Audit.buildAuditReport(sql, updateId).pipe(
            Effect.mapError((cause) => toCoordinatorError("stop-supervisor-failed", cause)),
          );
          return report === undefined
            ? { kind: "not-found" as const }
            : { kind: "already-reviewed" as const, report };
        }
        if (existing.status !== "stopped") {
          const nowIso = DateTime.formatIso(yield* DateTime.now);
          yield* Audit.transitionAuditStopped(sql, {
            updateId,
            nowIso,
            buildPendingSettlement: (current) => ({
              runId: current.activeRunId,
              driver: "codex",
              modelSelection: {
                instanceId: ProviderInstanceId.make("codex"),
                model: "gpt-6.2-sol",
              },
              status: "interrupted",
              summaryText: `Stable update audit ${current.updateId} (stopped).`,
            }),
          }).pipe(Effect.mapError((cause) => toCoordinatorError("stop-supervisor-failed", cause)));
          if (existing.activeRunId !== null && orchestrator._tag === "Some") {
            yield* orchestrator.value
              .dispatch({
                type: "run.interrupt",
                commandId: CommandId.make(
                  `stable-update-supervisor:stop:${updateId}:${existing.activeRunId}`,
                ),
                threadId: existing.threadId,
                runId: existing.activeRunId,
                reason: "User stopped stable update supervisor review",
              })
              .pipe(Effect.ignore);
          }
        }
        const stoppedReport = yield* Audit.buildAuditReport(sql, updateId).pipe(
          Effect.mapError((cause) => toCoordinatorError("stop-supervisor-failed", cause)),
        );
        return stoppedReport === undefined
          ? { kind: "not-found" as const }
          : { kind: "stopped" as const, report: stoppedReport };
      }),
      readHostLiveDetail: (environmentId, updateId) =>
        environmentId === vigiliaEnvironmentId && sqlClient._tag === "Some"
          ? Inventory.readAttempt(sqlClient.value, {
              environmentId: vigiliaEnvironmentId,
              updateId,
            }).pipe(
              Effect.map((stored) => {
                if (stored === undefined) return undefined;
                if (stored.status === "draining") {
                  const firstBlocker = stored.blockers[0];
                  return {
                    phase: "waiting" as const,
                    waitExpiresAt: stored.deadlineAt,
                    ...(firstBlocker === undefined
                      ? {}
                      : {
                          blocker: {
                            kind: firstBlocker.kind,
                            threadId: firstBlocker.threadId,
                            expiresAt: stored.deadlineAt,
                          },
                        }),
                  };
                }
                if (stored.status === "cut" || stored.status === "recovering") {
                  return { phase: "cut" as const };
                }
                return undefined;
              }),
              Effect.orElseSucceed(() => undefined),
            )
          : Effect.undefined,
    }).pipe(Effect.orDie);

    // Run durable server-owned reconciliation in the background after startup so a browser
    // disconnect never interrupts preparation, preloading, handoff, or receipt tracking.
    yield* startup.awaitCommandReady.pipe(
      Effect.andThen(
        coordinator.reconcile.pipe(
          Effect.ignore,
          Effect.repeat(Schedule.spaced(DEFAULT_RECONCILE_INTERVAL)),
        ),
      ),
      Effect.ignoreCause,
      Effect.forkScoped,
    );

    const coordinatorLayer = Layer.succeed(StableUpdateCoordinator, coordinator);
    if (configuredLaptopId === "" || configuredLaptopId === vigiliaEnvironmentId) {
      return coordinatorLayer as Layer.Layer<never>;
    }

    const peerBridge = makeCoordinatorSupervisorPeerBridge({
      environmentId: configuredLaptopId,
      readEvidence: coordinator.refreshPeerEvidence,
      listAvailableUpdates: coordinator.listAvailablePeerUpdates,
      repairTurn: peerClient.repairTurn,
      onRepairApplied: (updateId) => coordinator.refreshPeerEvidence(updateId).pipe(Effect.asVoid),
      subscribePeerReturned: coordinator.subscribePeerReturned,
    });

    return Layer.merge(
      coordinatorLayer,
      Layer.succeed(StableUpdateSupervisorPeerBridge, peerBridge),
    ) as Layer.Layer<never>;
  }),
);
