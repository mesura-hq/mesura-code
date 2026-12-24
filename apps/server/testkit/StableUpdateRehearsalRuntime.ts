// oxlint-disable effecttsgo/node-builtin-import -- Rehearsal runtime wires isolated paths directly without creating extra temp trees.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { DEFAULT_SIGNAL_EXPORT } from "@t3tools/shared/observability";
import * as OtelEnvironment from "@t3tools/shared/otelEnvironment";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as SqlClient from "effect/sql/SqlClient";
import * as NodePath from "node:path";

import * as CheckpointStore from "../src/checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../src/config.ts";
import * as McpAppModelContext from "../src/mcpApps/McpAppModelContext.ts";
import * as McpSessionRegistryTestkit from "../src/mcp/McpSessionRegistry.testkit.ts";
import { hasPendingMigrations, runMigrations } from "../src/persistence/Migrations.ts";
import * as OrchestrationCommandReceipts from "../src/persistence/OrchestrationCommandReceipts.ts";
import * as OrchestrationEventStore from "../src/persistence/OrchestrationEventStore.ts";
import * as ManagedPolicy from "../src/policy/ManagedPolicy.ts";
import * as PreviewAgentActivity from "../src/preview/PreviewAgentActivity.ts";
import * as ProjectSetupScriptRunner from "../src/project/ProjectSetupScriptRunner.ts";
import * as WorktreeSetupTracker from "../src/project/WorktreeSetupTracker.ts";
import * as ProviderAuthService from "../src/provider/ProviderAuthService.ts";
import type * as ProviderProcesses from "../src/process/providerProcesses.ts";
import * as ProviderInstallationGate from "../src/provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "../src/provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../src/serverSettings.ts";
import * as TextGeneration from "../src/textGeneration/TextGeneration.ts";
import * as GitVcsDriver from "../src/vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../src/vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../src/vcs/VcsProcess.ts";
import { ThreadWorktreeRestore } from "../src/workspace/restoreMissingWorktree.ts";
import * as TaskFolderStore from "../src/workspace/TaskFolderStore.ts";
import * as WorkspaceFolders from "../src/workspace/WorkspaceFolders.ts";
import * as BackgroundCompactionService from "../src/orchestration-v2/BackgroundCompactionService.ts";
import * as CheckpointCaptureService from "../src/orchestration-v2/CheckpointCaptureService.ts";
import * as CheckpointRollbackService from "../src/orchestration-v2/CheckpointRollbackService.ts";
import * as CheckpointService from "../src/orchestration-v2/CheckpointService.ts";
import * as CommandPolicy from "../src/orchestration-v2/CommandPolicy.ts";
import * as CommandReceiptStore from "../src/orchestration-v2/CommandReceiptStore.ts";
import * as ContextHandoffService from "../src/orchestration-v2/ContextHandoffService.ts";
import * as DelegateLaunches from "../src/orchestration-v2/DelegateLaunches.ts";
import * as EffectOutbox from "../src/orchestration-v2/EffectOutbox.ts";
import * as EffectWorker from "../src/orchestration-v2/EffectWorker.ts";
import * as EventSink from "../src/orchestration-v2/EventSink.ts";
import * as EventStore from "../src/orchestration-v2/EventStore.ts";
import * as Orchestrator from "../src/orchestration-v2/Orchestrator.ts";
import * as ProjectionMaintenance from "../src/orchestration-v2/ProjectionMaintenance.ts";
import * as ProjectionStore from "../src/orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../src/orchestration-v2/ProjectStore.ts";
import type * as ProviderAdapterRegistry from "../src/orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderEventIngestor from "../src/orchestration-v2/ProviderEventIngestor.ts";
import * as ProviderRuntimeRecoveryService from "../src/orchestration-v2/ProviderRuntimeRecoveryService.ts";
import * as ProviderSessionManager from "../src/orchestration-v2/ProviderSessionManager.ts";
import * as ProviderSwitchService from "../src/orchestration-v2/ProviderSwitchService.ts";
import * as ProviderTurnControlService from "../src/orchestration-v2/ProviderTurnControlService.ts";
import * as ProviderTurnStartService from "../src/orchestration-v2/ProviderTurnStartService.ts";
import * as ProviderTurnStartFixtures from "./ProviderTurnStartFixtures.ts";
import * as RunExecutionService from "../src/orchestration-v2/RunExecutionService.ts";
import * as RunFinalizationService from "../src/orchestration-v2/RunFinalizationService.ts";
import * as RuntimePolicy from "../src/orchestration-v2/RuntimePolicy.ts";
import * as RuntimeRequestService from "../src/orchestration-v2/RuntimeRequestService.ts";
import * as ThreadCommandExecutor from "../src/orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadForkService from "../src/orchestration-v2/ThreadForkService.ts";
import * as ThreadManagementService from "../src/orchestration-v2/ThreadManagementService.ts";
import * as ThreadTitleRegenerationService from "../src/orchestration-v2/ThreadTitleRegenerationService.ts";
import * as ThreadViewers from "../src/orchestration-v2/ThreadViewers.ts";
import * as TurnItemPositionStore from "../src/orchestration-v2/TurnItemPositionStore.ts";
import * as CommandOutputRecorder from "./CommandOutputRecorder.ts";

const SILENT_NODE_LAYER = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  Logger.layer([], { mergeWithExisting: false }),
);

const layerRehearsalSqliteSetup = Layer.effectDiscard(
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`PRAGMA busy_timeout = 5000;`;
    yield* sql`PRAGMA foreign_keys = ON;`;
    yield* sql`PRAGMA journal_mode = WAL;`;
    yield* sql`PRAGMA synchronous = NORMAL;`;
    yield* sql`PRAGMA temp_store = MEMORY;`;
    if (yield* hasPendingMigrations()) {
      yield* runMigrations();
    }
  }),
);

function makeStaticRehearsalServerConfig(baseDir: string): ServerConfig.ServerConfig["Service"] {
  const stateDir = NodePath.join(baseDir, "userdata");
  const logsDir = NodePath.join(stateDir, "logs");
  const providerLogsDir = NodePath.join(logsDir, "provider");
  const terminalLogsDir = NodePath.join(logsDir, "terminals");
  const attachmentsDir = NodePath.join(stateDir, "attachments");
  const environmentThemesDir = NodePath.join(stateDir, "themes");
  const worktreesDir = NodePath.join(baseDir, "worktrees");
  const providerStatusCacheDir = NodePath.join(baseDir, "caches");
  return {
    logLevel: "Error",
    traceMinLevel: "Info",
    traceTimingEnabled: false,
    traceBatchWindowMs: 200,
    traceMaxBytes: 10 * 1024 * 1024,
    traceMaxFiles: 2,
    otelEnvironment: OtelEnvironment.none,
    otlpTracesUrl: undefined,
    otlpMetricsUrl: undefined,
    otlpLogsUrl: undefined,
    otlpTracesExport: DEFAULT_SIGNAL_EXPORT,
    otlpMetricsExport: DEFAULT_SIGNAL_EXPORT,
    otlpLogsExport: DEFAULT_SIGNAL_EXPORT,
    mode: "web",
    port: 0,
    host: undefined,
    cwd: baseDir,
    baseDir,
    staticDir: undefined,
    devUrl: undefined,
    devAllowedOrigins: [],
    noBrowser: true,
    startupPresentation: "browser",
    tailscaleServeEnabled: false,
    tailscaleServePort: 443,
    desktopBootstrapToken: undefined,
    autoBootstrapProjectFromCwd: false,
    logWebSocketEvents: false,
    stateDir,
    dbPath: NodePath.join(stateDir, "state.sqlite"),
    keybindingsConfigPath: NodePath.join(stateDir, "keybindings.json"),
    keybindingsAppliedPath: NodePath.join(stateDir, "keybindings.applied.json"),
    factorySnapshotsDir: NodePath.join(stateDir, "factory-snapshots"),
    neovimRuntimeDir: NodePath.join(stateDir, "neovim"),
    settingsPath: NodePath.join(stateDir, "settings.json"),
    providerStatusCacheDir,
    worktreesDir,
    worktreeCheckoutCacheDir: NodePath.join(providerStatusCacheDir, "worktree-checkouts"),
    workflowsDir: NodePath.join(baseDir, "workflows"),
    attachmentsDir,
    browserArtifactsDir: NodePath.join(stateDir, "browser-artifacts"),
    environmentThemesDir,
    logsDir,
    serverTracePath: NodePath.join(logsDir, "server.trace.ndjson"),
    providerLogsDir,
    providerEventLogPath: NodePath.join(providerLogsDir, "events.log"),
    terminalLogsDir,
    anonymousIdPath: NodePath.join(stateDir, "anonymous-id"),
    environmentIdPath: NodePath.join(stateDir, "environment-id"),
    serverRuntimeStatePath: NodePath.join(stateDir, "server-runtime.json"),
    secretsDir: NodePath.join(stateDir, "secrets"),
  };
}

// Focused subset of `RuntimeLayer.layerCore` containing only the real OrchestratorV2,
// EffectWorker, and ProviderRuntimeRecoveryService services exercised by Phase 6 rehearsals.
const layerEventInfrastructure = Layer.mergeAll(
  OrchestrationEventStore.layer,
  OrchestrationCommandReceipts.layer,
);
const layerStores = Layer.mergeAll(
  layerEventInfrastructure,
  EventStore.layerFromOrchestrationEventStore.pipe(Layer.provide(layerEventInfrastructure)),
  ProjectStore.layer,
  CommandReceiptStore.layerFromApplicationReceipts.pipe(Layer.provide(layerEventInfrastructure)),
  EffectOutbox.layer,
  TurnItemPositionStore.layer,
);
const layerEventSink = EventSink.layerFromStores.pipe(
  Layer.provide(Layer.mergeAll(layerStores, ProjectionStore.layer, ThreadViewers.layer)),
);
const layerWorkspaceFolders = WorkspaceFolders.layer.pipe(
  Layer.provide(Layer.mergeAll(ProjectStore.layer, TaskFolderStore.layer, GitVcsDriver.layer)),
);
const layerProviderEventIngestor = ProviderEventIngestor.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerEventSink,
      IdAllocator.layer,
      ThreadCommandExecutor.layer,
      GitVcsDriver.layer,
    ),
  ),
);
const layerCheckpointService = CheckpointService.layer.pipe(
  Layer.provide(Layer.merge(IdAllocator.layer, layerWorkspaceFolders)),
);
const layerContextHandoff = ContextHandoffService.layer.pipe(Layer.provide(IdAllocator.layer));
const layerProviderSessionManager = ProviderSessionManager.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerEventSink,
      IdAllocator.layer,
      layerProviderEventIngestor,
      ProviderInstallationGate.layer,
      ThreadCommandExecutor.layer,
      ThreadViewers.layer,
    ),
  ),
);
const layerProviderAuth = ProviderAuthService.layer.pipe(
  Layer.provide(layerProviderSessionManager),
);
const layerRunExecution = RunExecutionService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      DelegateLaunches.layer,
      McpAppModelContext.layer,
      PreviewAgentActivity.layer,
      layerCheckpointService,
      layerEventSink,
      ThreadViewers.layer,
      IdAllocator.layer,
      layerProviderEventIngestor,
      TurnItemPositionStore.layer,
      ThreadCommandExecutor.layer,
    ),
  ),
);
const layerProviderTurnStart = ProviderTurnStartService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      DelegateLaunches.layer,
      BackgroundCompactionService.layer,
      layerContextHandoff,
      layerEventSink,
      IdAllocator.layer,
      ProjectStore.layer,
      layerProviderSessionManager,
      layerProviderAuth,
      layerRunExecution,
      TurnItemPositionStore.layer,
    ),
  ),
);
const layerProviderTurnControl = ProviderTurnControlService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(layerEventSink, McpAppModelContext.layer, layerProviderSessionManager),
  ),
);
const layerRuntimeRequest = RuntimeRequestService.layer.pipe(
  Layer.provide(layerProviderSessionManager),
);
const layerCheckpointRollback = CheckpointRollbackService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      ProjectStore.layer,
      layerCheckpointService,
      layerEventSink,
      IdAllocator.layer,
      layerProviderSessionManager,
      ThreadCommandExecutor.layer,
    ),
  ),
);
const layerRunFinalization = RunFinalizationService.layer.pipe(
  Layer.provide(
    CheckpointCaptureService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          layerCheckpointService,
          layerEventSink,
          IdAllocator.layer,
          ThreadCommandExecutor.layer,
        ),
      ),
    ),
  ),
);
const layerOrchestrator = Orchestrator.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      BackgroundCompactionService.layer,
      layerCheckpointService,
      CommandPolicy.layer,
      layerStores,
      layerEventSink,
      CommandReceiptStore.layerFromApplicationReceipts.pipe(
        Layer.provide(layerEventInfrastructure),
      ),
      layerContextHandoff,
      IdAllocator.layer,
      ProjectStore.layer,
      TaskFolderStore.layer,
      layerProviderEventIngestor,
      layerProviderSessionManager,
      ProviderSwitchService.layer,
      layerRunExecution,
      ThreadForkService.layer,
    ),
  ),
);
const layerThreadManagement = ThreadManagementService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      layerOrchestrator,
      layerProviderSessionManager,
      layerStores,
      layerEventSink,
      IdAllocator.layer,
      ProjectStore.layer,
      TaskFolderStore.layer,
    ),
  ),
);
const layerEffectWorker = EffectWorker.layer.pipe(
  Layer.provide(
    Layer.merge(
      layerStores,
      EffectWorker.layerExecutor.pipe(
        Layer.provide(
          Layer.mergeAll(
            layerRunFinalization,
            layerCheckpointRollback,
            layerProviderSessionManager,
            layerProviderTurnControl,
            layerProviderTurnStart,
            layerRuntimeRequest,
            ThreadTitleRegenerationService.layer.pipe(
              Layer.provide(Layer.merge(layerThreadManagement, ProjectStore.layer)),
            ),
            layerThreadManagement,
            ProjectionMaintenance.layer.pipe(Layer.provide(layerStores)),
          ),
        ),
      ),
    ),
  ),
);
const layerProviderRuntimeRecovery = ProviderRuntimeRecoveryService.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      DelegateLaunches.layer,
      layerEffectWorker,
      layerOrchestrator,
      layerProviderSessionManager,
      ThreadCommandExecutor.layer,
      layerStores,
      layerEventSink,
      IdAllocator.layer,
    ),
  ),
);

/**
 * Builds the real OrchestratorV2, EffectWorker, and ProviderRuntimeRecoveryService graph against
 * a supplied SQLite database (`:memory:` or file path) and disposable workspace directory without
 * importing unrelated server subsystems or spawning git/worker subprocesses.
 */
export function layerStableUpdateRehearsalRuntime<Error>(input: {
  readonly name: string;
  readonly dbPath: string | ":memory:";
  readonly workspaceDir: string;
  readonly stateBaseDir?: string;
  readonly providerProcessesLayer?: typeof ProviderProcesses.layer;
  readonly registryLayer: Layer.Layer<
    ProviderAdapterRegistry.ProviderAdapterRegistryV2,
    Error,
    McpProviderSessions.McpProviderSessions | ServerConfig.ServerConfig
  >;
}) {
  const databaseLayer = Layer.provideMerge(
    layerRehearsalSqliteSetup,
    NodeSqliteClient.layer({ filename: input.dbPath }),
  ).pipe(Layer.provide(SILENT_NODE_LAYER));

  const layerServerConfig = Layer.succeed(
    ServerConfig.ServerConfig,
    makeStaticRehearsalServerConfig(input.stateBaseDir ?? input.workspaceDir),
  );

  const layerSharedProviderProcesses =
    input.providerProcessesLayer === undefined
      ? Layer.empty
      : input.providerProcessesLayer.pipe(Layer.provide(layerServerConfig));

  const layerServerSettings = Layer.unwrap(
    Effect.map(ManagedPolicy.fromDocument("/rehearsal/policy.json", undefined), (policy) =>
      ServerSettings.layerTest(
        {
          promptSuggestionsEnabled: false,
          responseStreamingMode: "turn",
          continueThreadsAfterServerUpdate: true,
        },
        policy.summary,
      ),
    ),
  ).pipe(Layer.orDie);

  const layerMcpProviderSessions = Layer.effect(
    McpProviderSessions.McpProviderSessions,
    Effect.map(McpProviderSessions.McpProviderSessions, (sessions) => ({
      ...sessions,
      set: () => Effect.void,
    })),
  ).pipe(Layer.provide(McpProviderSessions.layer));

  const layerContinuationRequests = ProviderContinuationRequests.layer;

  const layerLeaves = Layer.mergeAll(
    input.registryLayer.pipe(
      Layer.provide(
        Layer.mergeAll(
          layerContinuationRequests,
          layerMcpProviderSessions,
          layerServerConfig,
          layerSharedProviderProcesses,
        ),
      ),
    ),
    layerSharedProviderProcesses,
    layerContinuationRequests,
    RuntimePolicy.layerEnforcingCeiling.pipe(
      Layer.provide(
        Layer.succeed(RuntimePolicy.RuntimePolicyV2, {
          resolve: (policyInput) =>
            Effect.succeed({
              runtimeMode: policyInput.thread.runtimeMode,
              interactionMode: policyInput.thread.interactionMode,
              cwd: policyInput.thread.worktreePath ?? input.workspaceDir,
            }),
        }),
      ),
    ),
    ProjectionStore.layer,
    CommandOutputRecorder.layer.pipe(
      Layer.provide(Layer.merge(layerEventSink, ProjectionStore.layer)),
    ),
    Layer.mock(TextGeneration.TextGeneration)({
      generateThreadTitle: () => Effect.succeed({ title: "Phase 6 rehearsal" }),
    }),
    Layer.mock(ThreadWorktreeRestore)({
      restore: () => Effect.void,
      restoreLeased: () => Effect.void,
      markSetupPending: () => Effect.void,
      pendingSetup: () => Effect.undefined,
      setupDone: () => Effect.void,
      runSetupOnce: (_worktreePath, setup) => setup,
    }),
  );

  const runtimeLayer = Layer.mergeAll(
    layerOrchestrator,
    layerEffectWorker,
    layerProviderRuntimeRecovery,
    layerEventSink,
    ProjectStore.layer,
    EffectOutbox.layer,
    PreviewAgentActivity.layer,
    ThreadCommandExecutor.layer,
    WorktreeSetupTracker.layer,
  ).pipe(
    Layer.provideMerge(layerLeaves),
    Layer.provide(
      CheckpointStore.layer.pipe(
        Layer.provide(VcsDriverRegistry.layer),
        Layer.provide(VcsProcess.layer),
      ),
    ),
    Layer.provide(
      Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({
        runForThread: () => Effect.succeed({ status: "no-script" }),
      }),
    ),
    Layer.provide(ProviderTurnStartFixtures.layer),
    Layer.provide(
      Layer.mergeAll(
        ProviderInstanceRegistry.layerEmpty,
        layerMcpProviderSessions,
        McpSessionRegistryTestkit.layer,
        layerServerSettings,
        layerServerConfig,
      ),
    ),
    Layer.provide(databaseLayer),
    Layer.provide(SILENT_NODE_LAYER),
  );

  return Layer.merge(runtimeLayer, databaseLayer);
}
