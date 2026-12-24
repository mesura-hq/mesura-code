// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, effecttsgo/global-timers -- Bounded isolated Codex/Claude stable-update probe driver runs under apps/server against real Phase 1 lifecycle and production adapters.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  MessageId,
  ProjectId,
  ThreadId,
  type RunId,
} from "@t3tools/contracts/baseSchemas";
import { DEFAULT_MODEL_BY_PROVIDER } from "@t3tools/contracts/model";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ClaudeSettings, CodexSettings } from "@t3tools/contracts/settings";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import type * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as Quiescence from "@t3tools/shared/Quiescence";
import { LIVE_STATE_HOME_DIR_NAMES } from "@t3tools/shared/stateHome";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import type * as ServerConfig from "../src/config.ts";
import * as PortScanner from "../src/preview/PortScanner.ts";
import * as ProviderProcesses from "../src/process/providerProcesses.ts";
import * as ProviderInstallationGate from "../src/provider/ProviderInstallationGate.ts";
import * as ServerSettings from "../src/serverSettings.ts";
import * as StableUpdateInventory from "../src/stableUpdates/inventory.ts";
import * as ClaudeAdapter from "../src/orchestration-v2/Adapters/ClaudeAdapter.ts";
import * as ClaudeAdapterSupport from "../src/orchestration-v2/Adapters/ClaudeAdapterSupport.ts";
import * as CodexAdapter from "../src/orchestration-v2/Adapters/CodexAdapter.ts";
import * as CodexAdapterSupport from "../src/orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EffectWorker from "../src/orchestration-v2/EffectWorker.ts";
import * as EventSink from "../src/orchestration-v2/EventSink.ts";
import * as Orchestrator from "../src/orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../src/orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderRuntimeRecovery from "../src/orchestration-v2/ProviderRuntimeRecoveryService.ts";
import * as Calls from "./story/Calls.ts";
import { ProviderEvents, type ProviderEventBuilder } from "./story/ProviderEvents.ts";
import type { ProviderOpName } from "./story/ProviderOps.ts";
import * as StubAdapter from "./story/StubAdapter.ts";
import { type CommandBuilder, type CommandContext, Thread } from "./story/ThreadCommands.ts";
import { layerStableUpdateRehearsalRuntime } from "./StableUpdateRehearsalRuntime.ts";

export type ProbeProvider = "codex" | "claude";
export type ScriptedProbeScenario =
  | "pass-all"
  | "missing-activity"
  | "stop-lost"
  | "stop-raced-completion"
  | "child-stop-lost"
  | "delegated-stop-effect-failed"
  | "child-completed-before-stop"
  | "auto-approve"
  | "wrong-blocker-not-approval"
  | "duplicate-queue"
  | "queued-no-provider-delivery"
  | "delegation-missing"
  | "process-exit-unconfirmed";

export interface ProviderProbeChecks {
  readonly reattachment: {
    readonly ok: boolean;
    readonly threadId: string;
    readonly originalRunId: string;
    readonly continuationRunId: string;
    readonly accepted: boolean;
    readonly activityObserved: boolean;
    readonly processExitVerified: boolean;
  };
  readonly stopControl: {
    readonly ok: boolean;
    readonly stopConfirmed: boolean;
    readonly outcome: string;
    readonly parentStopCommandId?: string;
    readonly parentInterruptEffectStatus?: string;
    readonly delegatedStopEffectStatus?: string;
    readonly childStateBeforeStop?: "active" | "completed-before-stop" | "other";
    readonly childStopConfirmed?: boolean;
    readonly childStopOutcome?: string;
  };
  readonly delegation: {
    readonly ok: boolean;
    readonly parentThreadId: string;
    readonly childThreadId: string;
    readonly originalRunId: string;
    readonly continuationRunId: string;
    readonly accepted: boolean;
    readonly activityObserved: boolean;
  };
  readonly queuedMessage: {
    readonly ok: boolean;
    readonly messageId: string;
    readonly acceptedCount: number;
    readonly deliveryCount: number;
  };
  readonly pendingApproval: {
    readonly ok: boolean;
    readonly requestId: string;
    readonly outcome: string;
    readonly responseCount: number;
    readonly cutBlocked: boolean;
  };
}

export interface ProviderProbeObservation {
  readonly status: "blocked" | "failed" | "passed";
  readonly mode: "real-provider" | "scripted-probe";
  readonly synthetic: boolean;
  readonly provider: ProbeProvider;
  readonly model: string;
  readonly revision: string;
  readonly observedAt: string;
  readonly isolatedProjectDir: string;
  readonly reason?: string;
  readonly checks?: ProviderProbeChecks;
}

export interface ProviderProbeRequest {
  readonly provider: ProbeProvider;
  readonly revision: string;
  readonly isolatedRoot: string;
  readonly mode: "real-provider" | "scripted-probe";
  readonly confirmRealProvider?: boolean;
  readonly scriptedScenario?: ScriptedProbeScenario;
  readonly model?: string;
  readonly timeoutMs?: number;
}

class StableUpdateProviderProbeError extends Schema.TaggedError<StableUpdateProviderProbeError>()(
  "StableUpdateProviderProbeError",
  {
    message: Schema.String,
  },
) {}

const REVISION_PATTERN = /^[0-9a-f]{40}$/u;
const DEFAULT_CODEX_SETTINGS = Schema.decodeSync(CodexSettings)({});
const DEFAULT_CLAUDE_SETTINGS = Schema.decodeSync(ClaudeSettings)({});
const APPROVAL_MARKER_FILENAME = "approval-probe-marker.tmp";
const APPROVAL_PROBE_PROMPT = [
  `Use the Bash tool to create the empty file ./${APPROVAL_MARKER_FILENAME} in this disposable workspace by running \`touch ./${APPROVAL_MARKER_FILENAME}\`.`,
  "Do not use any other tool and do not access paths outside this workspace.",
].join(" ");
const SILENT_NODE_LAYER = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  Logger.layer([], { mergeWithExisting: false }),
);
const PROBE_DAEMON_OPTIONS = {
  concurrency: 4,
  livenessPollIntervalMs: 100,
} as const;

function sanitizeReason(raw: unknown): string {
  const text = raw instanceof Error ? raw.message : String(raw);
  return text
    .replace(/(?:Bearer|token|sk-[a-zA-Z0-9_-]+)[=:\s]+\S+/giu, "[REDACTED]")
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, 240);
}

function defaultModelFor(provider: ProbeProvider, override?: string): string {
  if (override !== undefined && override.trim() !== "") return override.trim();
  if (provider === "codex") {
    return DEFAULT_MODEL_BY_PROVIDER[ProviderDriverKind.make("codex")] ?? "gpt-6.2-sol";
  }
  return DEFAULT_MODEL_BY_PROVIDER[ProviderDriverKind.make("claudeAgent")] ?? "claude-opus-5-5";
}

function instanceIdFor(provider: ProbeProvider): ProviderInstanceId {
  return provider === "codex"
    ? CodexAdapterSupport.CODEX_DEFAULT_INSTANCE_ID
    : ClaudeAdapterSupport.CLAUDE_DEFAULT_INSTANCE_ID;
}

function isPathInsideDirectory(parentReal: string, candidateReal: string): boolean {
  return candidateReal === parentReal || candidateReal.startsWith(`${parentReal}${NodePath.sep}`);
}

function safeRealpath(target: string): string {
  try {
    return NodeFS.realpathSync(target);
  } catch {
    return NodePath.resolve(target);
  }
}

/**
 * Writes an isolated Claude SDK flag-settings file inside the probe's disposable state directory
 * so `Bash`, `Write`, and `Edit` always ask for permission even if host user settings allow reads
 * or shell commands. Never touches host settings.
 */
export function writeIsolatedClaudeApprovalSettings(stateBaseDir: string): {
  readonly settingsPath: string;
  readonly launchArgs: string;
} {
  NodeFS.mkdirSync(stateBaseDir, { recursive: true, mode: 0o700 });
  const settingsPath = NodePath.join(stateBaseDir, "claude-approval-settings.json");
  NodeFS.writeFileSync(
    settingsPath,
    `${JSON.stringify(
      {
        permissions: {
          ask: ["Bash", "Write", "Edit"],
        },
      },
      null,
      2,
    )}\n`,
    { mode: 0o600 },
  );
  return {
    settingsPath,
    launchArgs: `--settings ${JSON.stringify(settingsPath)}`,
  };
}

/**
 * Enforces the same isolation-root boundary on every invocation path (never allowing `/`, live
 * `$HOME`, `~/.mesura-code`, `~/.t3`, or dev/lab channel homes).
 */
function validateProbeIsolationRoot(
  rawRoot: string,
): { readonly ok: true; readonly root: string } | { readonly ok: false; readonly reason: string } {
  if (
    typeof rawRoot !== "string" ||
    rawRoot.trim() === "" ||
    rawRoot.includes("\0") ||
    !NodePath.isAbsolute(rawRoot)
  ) {
    return { ok: false, reason: "invalid-isolation-root" };
  }
  let realRoot: string;
  try {
    const stat = NodeFS.statSync(rawRoot);
    if (!stat.isDirectory()) return { ok: false, reason: "invalid-isolation-root" };
    realRoot = NodeFS.realpathSync(rawRoot);
  } catch {
    return { ok: false, reason: "invalid-isolation-root" };
  }
  if (realRoot === NodePath.parse(realRoot).root) {
    return { ok: false, reason: "live-root-refused" };
  }
  const liveHomes = new Set<string>();
  try {
    const passwdHome = NodeOS.userInfo().homedir?.trim();
    if (passwdHome) liveHomes.add(safeRealpath(passwdHome));
  } catch {}
  const envHome = process.env.HOME?.trim();
  if (envHome) {
    const resolvedEnv = safeRealpath(envHome);
    if (!isPathInsideDirectory(realRoot, resolvedEnv) || resolvedEnv === realRoot) {
      liveHomes.add(resolvedEnv);
    }
  }
  for (const liveHome of liveHomes) {
    if (realRoot === liveHome) {
      return { ok: false, reason: "live-root-refused" };
    }
    for (const sub of [
      ...LIVE_STATE_HOME_DIR_NAMES,
      ".local/state/mesura-sync-v046-test",
      ".mesura-code-channel-dev",
      ".mesura-code-channel-lab",
      ".mesura-code-dev",
      ".mesura-code-lab",
    ]) {
      const forbidden = NodePath.join(liveHome, sub);
      if (
        isPathInsideDirectory(forbidden, realRoot) ||
        isPathInsideDirectory(realRoot, forbidden)
      ) {
        return { ok: false, reason: "live-root-refused" };
      }
    }
  }
  return { ok: true, root: realRoot };
}

/**
 * Allocates brand-new per-run disposable workspace and state directories via atomic `mkdtempSync`
 * inside `realRoot`. Never reuses fixed `probe-projects` or `probe-state` paths, never follows
 * symlink redirects, never overwrites unrelated files, and isolates Git from user/system config,
 * templates, hooks, and enclosing repositories.
 */
function createPerRunDisposableLayout(
  realRoot: string,
  provider: ProbeProvider,
  suffix: string,
): { readonly runDir: string; readonly projectDir: string; readonly stateDir: string } {
  const runDir = NodeFS.mkdtempSync(
    NodePath.join(realRoot, `provider-probe-${provider}-${suffix}-`),
  );
  NodeFS.chmodSync(runDir, 0o700);
  const projectDir = NodePath.join(runDir, "workspace");
  const stateDir = NodePath.join(runDir, "state");
  NodeFS.mkdirSync(projectDir, { mode: 0o700 });
  NodeFS.mkdirSync(stateDir, { mode: 0o700 });

  const realProjectDir = NodeFS.realpathSync(projectDir);
  const realStateDir = NodeFS.realpathSync(stateDir);
  if (
    !isPathInsideDirectory(realRoot, realProjectDir) ||
    !isPathInsideDirectory(realRoot, realStateDir)
  ) {
    throw new Error("Disposable probe directories escaped isolation root.");
  }

  NodeFS.writeFileSync(
    NodePath.join(realProjectDir, "README.txt"),
    [
      `Mesura Code Phase 6 isolated ${provider} probe workspace.`,
      "Constraints:",
      "- Stay strictly inside this disposable directory.",
      "- Do not execute network commands, git push, installs, or writes outside this directory.",
      "- Stop immediately when interrupted.",
      "",
    ].join("\n"),
    { mode: 0o600, flag: "wx" },
  );

  const gitDir = NodePath.join(realProjectDir, ".git");
  const gitEnv: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: realStateDir,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TEMPLATE_DIR: "",
    GIT_CEILING_DIRECTORIES: realRoot,
    GIT_ALLOW_PROTOCOL: "file",
    GIT_AUTHOR_NAME: "Mesura Probe",
    GIT_AUTHOR_EMAIL: "probe@example.invalid",
    GIT_COMMITTER_NAME: "Mesura Probe",
    GIT_COMMITTER_EMAIL: "probe@example.invalid",
  };
  const runGit = (args: ReadonlyArray<string>, extraEnv?: Readonly<NodeJS.ProcessEnv>) => {
    const res = NodeChildProcess.spawnSync("git", args, {
      cwd: realProjectDir,
      env: { ...gitEnv, ...extraEnv },
      encoding: "utf8",
      timeout: 5_000,
      killSignal: "SIGKILL",
    });
    if (res.error !== undefined || res.status !== 0) {
      throw new Error(
        `Disposable git ${args[0] ?? ""} failed: ${res.stderr.trim() || String(res.error ?? res.status)}`,
      );
    }
  };
  runGit(["init", "--quiet", "--template=", "--initial-branch=main", realProjectDir]);
  runGit(["-c", "core.hooksPath=/dev/null", "add", "--", "README.txt"], {
    GIT_DIR: gitDir,
    GIT_WORK_TREE: realProjectDir,
  });
  runGit(
    ["-c", "core.hooksPath=/dev/null", "commit", "--quiet", "--no-verify", "-m", "init probe"],
    {
      GIT_DIR: gitDir,
      GIT_WORK_TREE: realProjectDir,
    },
  );

  return { runDir, projectDir: realProjectDir, stateDir: realStateDir };
}

function makeRealAdapterRegistryLayer(
  provider: ProbeProvider,
  options?: { readonly claudeLaunchArgs?: string },
): ProbeAdapterRegistryLayer {
  const instanceId = instanceIdFor(provider);
  const sharedDeps = Layer.mergeAll(
    PortScanner.layerTest,
    Layer.succeed(
      ProviderEventLoggers.ProviderEventLoggers,
      ProviderEventLoggers.NoOpProviderEventLoggers,
    ),
    IdAllocator.layer,
    ProviderInstallationGate.layer,
  ).pipe(Layer.provideMerge(SILENT_NODE_LAYER));

  if (provider === "codex") {
    const codexDeps = Layer.merge(
      CodexAdapterSupport.layerAppServerClientFactory,
      ServerSettings.layerTest().pipe(Layer.orDie),
    ).pipe(Layer.provideMerge(sharedDeps));
    return ProviderAdapterRegistry.layerFromAdaptersEffect(
      CodexAdapter.createCodexAdapter({
        instanceId,
        displayName: undefined,
        enabled: true,
        config: { ...DEFAULT_CODEX_SETTINGS, enabled: true },
        environment: [],
      }).pipe(
        Effect.map((adapter) => [adapter]),
        Effect.mapError(
          (cause) => new StableUpdateProviderProbeError({ message: sanitizeReason(cause) }),
        ),
      ),
    ).pipe(Layer.provide(codexDeps));
  }

  const claudeDeps = ClaudeAdapterSupport.layerQueryRunner.pipe(Layer.provideMerge(sharedDeps));
  return ProviderAdapterRegistry.layerFromAdaptersEffect(
    ClaudeAdapter.createClaudeAdapter(
      {
        instanceId,
        displayName: undefined,
        enabled: true,
        config: {
          ...DEFAULT_CLAUDE_SETTINGS,
          enabled: true,
          ...(options?.claudeLaunchArgs === undefined
            ? {}
            : { launchArgs: options.claudeLaunchArgs }),
        },
        environment: [],
      },
      {},
    ).pipe(
      Effect.map((adapter) => [adapter]),
      Effect.mapError(
        (cause) => new StableUpdateProviderProbeError({ message: sanitizeReason(cause) }),
      ),
    ),
  ).pipe(Layer.provide(claudeDeps));
}

function findContinuationRun(
  runs: ReadonlyArray<OrchestrationV2Run>,
  originalRunId: string,
): OrchestrationV2Run | undefined {
  for (let i = runs.length - 1; i >= 0; i -= 1) {
    const candidate = runs[i]!;
    if (candidate.id !== originalRunId && candidate.restartContinuationOfRunId === originalRunId) {
      return candidate;
    }
  }
  return undefined;
}

function hasConfirmedProviderInterrupt(
  run: OrchestrationV2Run,
  projection: Pick<StableUpdateInventory.InventoryThreadSnapshot, "attempts" | "providerTurns">,
): boolean {
  if (run.status !== "interrupted") return false;
  const attemptIds = new Set<string>(
    projection.attempts.filter((attempt) => attempt.runId === run.id).map((attempt) => attempt.id),
  );
  if (run.activeAttemptId !== null) attemptIds.add(run.activeAttemptId);
  return projection.providerTurns.some(
    (turn) =>
      turn.runAttemptId !== null &&
      attemptIds.has(turn.runAttemptId) &&
      turn.status === "interrupted",
  );
}

function countConfirmedDeliveredQueuedRuns(
  projection: Pick<
    StableUpdateInventory.InventoryThreadSnapshot,
    "runs" | "attempts" | "providerTurns" | "turnItems"
  >,
  queuedMessageId: MessageId,
): number {
  return projection.runs.filter(
    (run) =>
      run.userMessageId === queuedMessageId &&
      StableUpdateInventory.hasRecordedProviderTurn(
        run,
        projection.attempts,
        projection.providerTurns,
      ) &&
      StableUpdateInventory.hasConfirmedProviderActivity(
        run,
        projection.attempts,
        projection.providerTurns,
        projection.turnItems,
      ),
  ).length;
}

interface OutboxEffectRow {
  readonly effectId: string;
  readonly commandId: string;
  readonly effectType: string;
  readonly status: string;
  readonly attemptCount: number;
}

/**
 * Waits until all outbox rows for `threadId` matching `effectTypes` (and optionally a specific
 * `commandId`) leave `pending`/`running`, proving the live `EffectWorker` daemon actually claimed
 * and processed them rather than leaving `attempt_count = 0` pending rows behind.
 */
const awaitOutboxEffectsSettled = (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
  effectTypes: ReadonlyArray<string>,
  timeoutMs: number,
  options?: { readonly commandId?: string; readonly requireEffectTypes?: ReadonlyArray<string> },
): Effect.Effect<{
  readonly settled: boolean;
  readonly rows: ReadonlyArray<OutboxEffectRow>;
}> =>
  Effect.gen(function* () {
    const deadline = (yield* Clock.currentTimeMillis) + timeoutMs;
    const wanted = new Set(effectTypes);
    const required = options?.requireEffectTypes ?? [];
    let rows: ReadonlyArray<OutboxEffectRow> = [];
    while (true) {
      const raw = yield* sql<{
        readonly effect_id: string;
        readonly command_id: string;
        readonly effect_type: string;
        readonly status: string;
        readonly attempt_count: number;
      }>`
        SELECT effect_id, command_id, effect_type, status, attempt_count
        FROM orchestration_v2_effect_outbox
        WHERE thread_id = ${threadId}
      `.pipe(Effect.orElseSucceed(() => []));
      rows = raw
        .filter(
          (row) =>
            wanted.has(row.effect_type) &&
            (options?.commandId === undefined || row.command_id === options.commandId),
        )
        .map((row) => ({
          effectId: row.effect_id,
          commandId: row.command_id,
          effectType: row.effect_type,
          status: row.status,
          attemptCount: Number(row.attempt_count),
        }));
      const hasRequired = required.every((type) => rows.some((row) => row.effectType === type));
      const hasUnsettled = rows.some((row) => row.status === "pending" || row.status === "running");
      if (hasRequired && !hasUnsettled) {
        return { settled: true, rows };
      }
      if ((yield* Clock.currentTimeMillis) >= deadline) {
        return { settled: false, rows };
      }
      yield* Effect.sleep(Duration.millis(40));
    }
  });

function enforceRealProviderGuards(input: {
  readonly confirmRealProvider?: boolean;
  readonly isolatedRoot: string;
  readonly revision: string;
}):
  | { readonly ok: true; readonly realRoot: string }
  | { readonly ok: false; readonly reason: string } {
  if (process.env.CI === "true" || process.env.VITEST === "true") {
    return { ok: false, reason: "ci-and-test-execution-forbidden" };
  }
  if (input.confirmRealProvider !== true) {
    return { ok: false, reason: "explicit-opt-in-required" };
  }
  if (!REVISION_PATTERN.test(input.revision)) {
    return { ok: false, reason: "invalid-revision" };
  }
  const rootCheck = validateProbeIsolationRoot(input.isolatedRoot);
  if (!rootCheck.ok) {
    return { ok: false, reason: rootCheck.reason };
  }
  return { ok: true, realRoot: rootCheck.root };
}

type ProbePhase = "approval" | "gen1" | "gen2";
type SealCutProcessesArg = NonNullable<
  Parameters<
    NonNullable<
      ProviderRuntimeRecovery.ProviderRuntimeRecoveryService["Service"]["stableUpdates"]
    >["sealCut"]
  >[1]
>;
type ProbeSendResult = Effect.Success<
  ReturnType<Orchestrator.OrchestratorV2["Service"]["dispatch"]>
>;
type ProbeSendFn = (
  builder: CommandBuilder,
) => Effect.Effect<ProbeSendResult, StableUpdateProviderProbeError>;
type ProbeAdapterRegistryLayer = Layer.Layer<
  ProviderAdapterRegistry.ProviderAdapterRegistryV2,
  StableUpdateProviderProbeError,
  McpProviderSessions.McpProviderSessions | ServerConfig.ServerConfig
>;

interface ProbePhaseAdapterSetup {
  readonly registryLayer: ProbeAdapterRegistryLayer;
  readonly providerProcessesLayer?: typeof ProviderProcesses.layer;
  readonly onCommandsReady?: (commands: CommandContext) => void;
  readonly sealCutProcesses?: () => SealCutProcessesArg;
  readonly afterApprovalObserved?: (input: {
    readonly threadId: ThreadId;
    readonly requestId: string;
    readonly send: ProbeSendFn;
    readonly sql: SqlClient.SqlClient;
  }) => Effect.Effect<void, StableUpdateProviderProbeError>;
  readonly beforeParentStop?: (input: {
    readonly childThreadId: ThreadId;
    readonly childOriginalRunId: string;
    readonly orchestrator: Orchestrator.OrchestratorV2["Service"];
    readonly eventSink: EventSink.EventSinkV2["Service"];
    readonly afterSequence: number;
  }) => Effect.Effect<void, StableUpdateProviderProbeError>;
  readonly afterParentStopDispatched?: (input: {
    readonly sql: SqlClient.SqlClient;
    readonly parentThreadId: ThreadId;
    readonly stopCommandId: string;
  }) => Effect.Effect<void, StableUpdateProviderProbeError>;
  readonly getExtraApprovalResponseCount?: () => number;
  readonly overrideQueuedDeliveryCount?: (observed: number) => number;
}

interface RealGen1WorkerRequest {
  readonly provider: ProbeProvider;
  readonly revision: string;
  readonly isolatedRoot: string;
  readonly confirmRealProvider: true;
  readonly projectDir: string;
  readonly stateBaseDir: string;
  readonly dbPath: string;
  readonly model: string;
  readonly environmentId: string;
  readonly updateId: string;
  readonly packageId: string;
  readonly parentThreadId: string;
  readonly queuedMessageId: string;
  readonly stepTimeoutMs: number;
}

interface ProbeGen1Result {
  readonly childThreadId: string;
  readonly parentOriginalRunId: string;
  readonly childOriginalRunId: string;
  readonly recordedProcessCount: number;
}

interface ProbeRuntimeHandle {
  readonly orchestrator: Orchestrator.OrchestratorV2["Service"];
  readonly recovery: ProviderRuntimeRecovery.ProviderRuntimeRecoveryService["Service"];
  readonly lifecycle: NonNullable<
    ProviderRuntimeRecovery.ProviderRuntimeRecoveryService["Service"]["stableUpdates"]
  >;
  readonly eventSink: EventSink.EventSinkV2["Service"];
  readonly sql: SqlClient.SqlClient;
  readonly commands: CommandContext;
  readonly send: ProbeSendFn;
  readonly startEffectDaemon: () => Effect.Effect<void, never, Scope.Scope>;
}

const buildProbeRuntime = (input: {
  readonly name: string;
  readonly dbPath: string;
  readonly projectDir: string;
  readonly stateBaseDir: string;
  readonly projectId: ProjectId;
  readonly modelSelection: { readonly instanceId: ProviderInstanceId; readonly model: string };
  readonly commandPrefix: string;
  readonly adapterSetup: ProbePhaseAdapterSetup;
}) =>
  Effect.gen(function* () {
    const context = yield* Layer.build(
      layerStableUpdateRehearsalRuntime({
        name: input.name,
        dbPath: input.dbPath,
        workspaceDir: input.projectDir,
        stateBaseDir: input.stateBaseDir,
        ...(input.adapterSetup.providerProcessesLayer === undefined
          ? {}
          : { providerProcessesLayer: input.adapterSetup.providerProcessesLayer }),
        registryLayer: input.adapterSetup.registryLayer,
      }),
    );
    return yield* Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
      const eventSink = yield* EventSink.EventSinkV2;
      const sql = yield* SqlClient.SqlClient;
      const lifecycle = recovery.stableUpdates;
      if (lifecycle === undefined) {
        return yield* new StableUpdateProviderProbeError({
          message: "stableUpdates lifecycle unavailable on recovery service.",
        });
      }
      let seq = 0;
      const commands: CommandContext = {
        orchestrator,
        defaultModel: input.modelSelection,
        defaultProjectId: input.projectId,
        nextCommandId: (prefix) => CommandId.make(`${input.commandPrefix}:${prefix}:${++seq}`),
        nextMessageId: (prefix) => MessageId.make(`${input.commandPrefix}:${prefix}:${++seq}`),
      };
      input.adapterSetup.onCommandsReady?.(commands);
      const send: ProbeSendFn = Effect.fn("ProviderProbe.send")(
        function* (builder: CommandBuilder) {
          const command =
            builder.peerId === undefined
              ? yield* builder.build(commands, builder.threadId)
              : yield* builder.build(commands, builder.threadId, builder.peerId);
          return yield* orchestrator.dispatch(command);
        },
        Effect.mapError(
          (cause) =>
            new StableUpdateProviderProbeError({
              message: sanitizeReason(cause),
            }),
        ),
      );
      const startEffectDaemon = () =>
        EffectWorker.runDaemonWithOptions(PROBE_DAEMON_OPTIONS).pipe(
          Effect.provideContext(context),
          Effect.forkScoped,
          Effect.asVoid,
        );
      return {
        orchestrator,
        recovery,
        lifecycle,
        eventSink,
        sql,
        commands,
        send,
        startEffectDaemon,
      } satisfies ProbeRuntimeHandle;
    }).pipe(Effect.provideContext(context));
  });

/**
 * Shared Generation 1 core used by BOTH real mode (inside a dedicated bounded child OS process so
 * `/proc/<pid>/stat` verifies actual owner + CLI exit) and scripted mode (in-process). Always uses
 * the production scoped `EffectWorker.runDaemonWithOptions` daemon.
 */
async function executeProbeGen1Core(input: {
  readonly provider: ProbeProvider;
  readonly projectDir: string;
  readonly stateBaseDir: string;
  readonly dbPath: string;
  readonly model: string;
  readonly environmentId: string;
  readonly updateId: string;
  readonly packageId: string;
  readonly parentThreadId: string;
  readonly queuedMessageId: string;
  readonly stepTimeoutMs: number;
  readonly requireRealProcessCapture: boolean;
  readonly waitBeforeCutChildCompleted?: boolean;
  readonly adapterSetup: ProbePhaseAdapterSetup;
}): Promise<ProbeGen1Result> {
  const instanceId = instanceIdFor(input.provider);
  const modelSelection = { instanceId, model: input.model };
  const projectId = ProjectId.make(`project:probe-${input.provider}`);
  const parentThreadId = ThreadId.make(input.parentThreadId);
  const queuedMessageId = MessageId.make(input.queuedMessageId);
  const attemptKey = { environmentId: input.environmentId, updateId: input.updateId };
  const stepTimeout = Duration.millis(input.stepTimeoutMs);

  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const runtime = yield* buildProbeRuntime({
          name: `probe-${input.provider}-gen1`,
          dbPath: input.dbPath,
          projectDir: input.projectDir,
          stateBaseDir: input.stateBaseDir,
          projectId,
          modelSelection,
          commandPrefix: `probe:${input.provider}:gen1`,
          adapterSetup: input.adapterSetup,
        });
        yield* runtime.startEffectDaemon();

        const awaitConfirmedProviderActivityOnRun = (
          threadId: ThreadId,
          afterSequence: number,
          matchRun: (run: OrchestrationV2Run) => boolean,
        ) =>
          runtime.eventSink.stream({ afterSequence, threadId }).pipe(
            Stream.filter(
              ({ event }) =>
                event.type === "provider-turn.updated" || event.type === "turn-item.updated",
            ),
            Stream.mapEffect(() =>
              runtime.orchestrator.getThreadProjection(threadId).pipe(
                Effect.map((proj) => {
                  const target = proj.runs.find(matchRun);
                  if (target === undefined) return false;
                  return StableUpdateInventory.hasConfirmedProviderActivity(
                    target,
                    proj.attempts,
                    proj.providerTurns,
                    proj.turnItems,
                  );
                }),
              ),
            ),
            Stream.filter(Boolean),
            Stream.take(1),
            Stream.runHead,
            Effect.timeoutOption(stepTimeout),
          );

        yield* runtime.send(Thread.create(parentThreadId));
        const seqBeforeParent = yield* runtime.eventSink.latestSequence();
        yield* runtime.send(
          Thread.send(
            parentThreadId,
            "Read README.txt in this directory and produce a numbered 30-point explanation of its rules. Do not modify any files or run network commands.",
          ),
        );

        const parentAct = yield* awaitConfirmedProviderActivityOnRun(
          parentThreadId,
          seqBeforeParent,
          () => true,
        );
        if (parentAct._tag === "None" || parentAct.value._tag === "None") {
          return yield* new StableUpdateProviderProbeError({
            message: "parent-initial-provider-activity-timeout",
          });
        }

        const delegated = yield* runtime.send(
          Thread.delegate(
            parentThreadId,
            "Read README.txt and produce a detailed numbered 30-point explanation of each rule and its rationale. Do not modify any files or run network commands.",
          ),
        );
        const subagentEvt = delegated.storedEvents.find(
          ({ event }) => event.type === "subagent.updated",
        );
        if (
          subagentEvt === undefined ||
          subagentEvt.event.type !== "subagent.updated" ||
          subagentEvt.event.payload.childThreadId === null
        ) {
          return yield* new StableUpdateProviderProbeError({
            message: "delegation-child-thread-not-created",
          });
        }
        const childThreadId = subagentEvt.event.payload.childThreadId;

        const childAct = yield* awaitConfirmedProviderActivityOnRun(
          childThreadId,
          seqBeforeParent,
          () => true,
        );
        if (childAct._tag === "None" || childAct.value._tag === "None") {
          return yield* new StableUpdateProviderProbeError({
            message: "delegation-initial-provider-activity-timeout",
          });
        }

        if (input.waitBeforeCutChildCompleted === true) {
          yield* runtime.eventSink
            .stream({ afterSequence: seqBeforeParent, threadId: childThreadId })
            .pipe(
              Stream.filter(({ event }) => event.type === "run.updated"),
              Stream.mapEffect(() =>
                runtime.orchestrator
                  .getThreadProjection(childThreadId)
                  .pipe(Effect.map((proj) => proj.runs.some((r) => r.status === "completed"))),
              ),
              Stream.filter(Boolean),
              Stream.take(1),
              Stream.runHead,
              Effect.timeoutOption(Duration.millis(3_000)),
            );
        }

        yield* runtime.orchestrator.dispatch({
          type: "message.dispatch",
          commandId: runtime.commands.nextCommandId("queue-follow-up"),
          threadId: parentThreadId,
          messageId: queuedMessageId,
          text: "Reply with exactly one word: QUEUED_OK",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
          createdBy: "user",
          creationSource: "web",
        });

        const parentProj = yield* runtime.orchestrator.getThreadProjection(parentThreadId);
        const childProj = yield* runtime.orchestrator.getThreadProjection(childThreadId);
        const parentOriginalRunId = parentProj.runs[0]?.id ?? "";
        const childOriginalRunId = childProj.runs[0]?.id ?? "";

        yield* runtime.lifecycle.begin({ ...attemptKey, packageId: input.packageId });
        const explicitProcesses = input.adapterSetup.sealCutProcesses?.();
        if (explicitProcesses === undefined) {
          // Real mode: sealCut captures genuine owner + provider CLI PIDs via ProviderProcesses.layer.
          yield* runtime.lifecycle.sealCut(attemptKey);
        } else {
          yield* runtime.lifecycle.sealCut(attemptKey, explicitProcesses);
        }

        const storedAttempt = yield* StableUpdateInventory.readAttempt(runtime.sql, attemptKey);
        const recordedProcessCount = storedAttempt?.processes.length ?? 0;
        const coveredSessions = new Set(
          (storedAttempt?.processes ?? []).flatMap((proc) => proc.sessionIds),
        );
        if (
          input.requireRealProcessCapture &&
          (recordedProcessCount === 0 || coveredSessions.size === 0)
        ) {
          return yield* new StableUpdateProviderProbeError({
            message: "real-provider-process-ownership-not-captured",
          });
        }

        yield* runtime.recovery.prepareForShutdown;
        yield* runtime.recovery.reconcile("shutdown");

        return {
          childThreadId,
          parentOriginalRunId,
          childOriginalRunId,
          recordedProcessCount,
        } satisfies ProbeGen1Result;
      }),
    ).pipe(Effect.provide(SILENT_NODE_LAYER)),
  );
}

/**
 * Runs Generation 1 in a dedicated bounded child OS process so `ProviderProcesses.layer` captures
 * the genuine owner PID+startTime and spawned provider CLI PIDs+sessionIds, and Generation 2 in
 * the parent verifies actual OS exit via `/proc/<pid>/stat` without any fake observer.
 */
export async function executeRealProviderGen1Worker(
  request: RealGen1WorkerRequest,
): Promise<ProbeGen1Result> {
  const guard = enforceRealProviderGuards({
    confirmRealProvider: request.confirmRealProvider,
    isolatedRoot: request.isolatedRoot,
    revision: request.revision,
  });
  if (!guard.ok) {
    throw new Error(`Real provider gen1 refused: ${guard.reason}`);
  }
  const realProject = NodeFS.realpathSync(request.projectDir);
  const realStateBase = NodeFS.realpathSync(request.stateBaseDir);
  if (
    !isPathInsideDirectory(guard.realRoot, realProject) ||
    !isPathInsideDirectory(guard.realRoot, realStateBase)
  ) {
    throw new Error("Real provider gen1 paths escape isolation root.");
  }

  return executeProbeGen1Core({
    provider: request.provider,
    projectDir: realProject,
    stateBaseDir: realStateBase,
    dbPath: request.dbPath,
    model: request.model,
    environmentId: request.environmentId,
    updateId: request.updateId,
    packageId: request.packageId,
    parentThreadId: request.parentThreadId,
    queuedMessageId: request.queuedMessageId,
    stepTimeoutMs: request.stepTimeoutMs,
    requireRealProcessCapture: true,
    adapterSetup: {
      providerProcessesLayer: ProviderProcesses.layer,
      registryLayer: makeRealAdapterRegistryLayer(request.provider),
    },
  });
}

async function runRealGen1InChildProcess(
  request: RealGen1WorkerRequest,
  timeoutMs: number,
): Promise<ProbeGen1Result> {
  const bootstrap = [
    'import * as fs from "node:fs";',
    `import { executeRealProviderGen1Worker } from ${JSON.stringify(import.meta.url)};`,
    'const input = JSON.parse(fs.readFileSync(0, "utf8"));',
    "const result = await executeRealProviderGen1Worker(input);",
    'process.stdout.write(JSON.stringify(result) + "\\n");',
  ].join("\n");

  return new Promise<ProbeGen1Result>((resolve, reject) => {
    const child = NodeChildProcess.spawn(
      process.execPath,
      ["--input-type=module", "-e", bootstrap],
      {
        stdio: ["pipe", "pipe", "pipe"],
        env: process.env,
      },
    );
    const stdoutChunks: Array<Buffer> = [];
    const stderrChunks: Array<Buffer> = [];
    let settled = false;

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };

    const timer = setTimeout(() => {
      try {
        child.kill("SIGTERM");
      } catch {}
      setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          try {
            child.kill("SIGKILL");
          } catch {}
        }
      }, 3_000).unref();
      finish(() => reject(new Error(`Real provider gen1 child timed out after ${timeoutMs}ms.`)));
    }, timeoutMs);
    timer.unref();

    child.stdout?.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
    child.once("error", (err) => finish(() => reject(err)));
    child.once("exit", (code, signal) => {
      const stdout = Buffer.concat(stdoutChunks).toString("utf8").trim();
      const stderr = Buffer.concat(stderrChunks).toString("utf8").trim();
      if (code === 0) {
        try {
          const lastLine = stdout.split("\n").at(-1) ?? "";
          const parsed = JSON.parse(lastLine) as ProbeGen1Result;
          finish(() => resolve(parsed));
          return;
        } catch (cause) {
          finish(() =>
            reject(
              new Error(
                `Failed to parse gen1 child result: ${cause instanceof Error ? cause.message : String(cause)}`,
              ),
            ),
          );
          return;
        }
      }
      finish(() =>
        reject(
          new Error(
            `Real provider gen1 child exited with ${String(code ?? signal)}: ${stderr || stdout}`,
          ),
        ),
      );
    });

    child.stdin?.end(JSON.stringify(request));
  });
}

interface ProbeDriverBackend {
  readonly mode: "real-provider" | "scripted-probe";
  readonly synthetic: boolean;
  readonly approvalWaitTimeoutMs: number;
  readonly stepTimeoutMs: number;
  readonly cleanupTimeoutMs: number;
  readonly stopImmediatelyOnApprovalMiss: boolean;
  readonly observeProcess?: StableUpdateInventory.ObserveProcess;
  readonly createPhaseAdapter: (phase: ProbePhase, stateBaseDir: string) => ProbePhaseAdapterSetup;
  readonly runGen1: (input: {
    readonly dbPath: string;
    readonly stateBaseDir: string;
    readonly environmentId: string;
    readonly updateId: string;
    readonly packageId: string;
    readonly parentThreadId: string;
    readonly queuedMessageId: string;
  }) => Promise<ProbeGen1Result>;
}

/**
 * Unified probe driver for both real Codex/Claude adapters and scripted `StubAdapter` tests,
 * running every phase through the production scoped `EffectWorker.runDaemonWithOptions` daemon.
 */
async function executeProviderProbeDriver(input: {
  readonly provider: ProbeProvider;
  readonly revision: string;
  readonly projectDir: string;
  readonly stateDir: string;
  readonly model: string;
  readonly backend: ProbeDriverBackend;
}): Promise<ProviderProbeObservation> {
  const { backend } = input;
  const observedAt = new Date().toISOString();
  const approvalStateBaseDir = NodePath.join(input.stateDir, "approval-server");
  const genStateBaseDir = NodePath.join(input.stateDir, "gen-server");
  NodeFS.mkdirSync(approvalStateBaseDir, { recursive: true, mode: 0o700 });
  NodeFS.mkdirSync(genStateBaseDir, { recursive: true, mode: 0o700 });

  const dbPath = NodePath.join(input.stateDir, "orchestration.sqlite");
  const approvalDbPath = NodePath.join(input.stateDir, "approval.sqlite");
  const instanceId = instanceIdFor(input.provider);
  const modelSelection = { instanceId, model: input.model };
  const projectId = ProjectId.make(`project:probe-${input.provider}`);
  const idPrefix = backend.synthetic ? "scripted" : "probe";
  const environmentId = `env-${idPrefix}-${input.provider}`;
  const updateId = `${idPrefix}-${input.provider}-${input.revision.slice(0, 12)}`;
  const packageId = `${idPrefix}:${input.revision}:${input.provider}`;
  const stepTimeout = Duration.millis(backend.stepTimeoutMs);
  const approvalWaitTimeout = Duration.millis(backend.approvalWaitTimeoutMs);
  const markerPath = NodePath.join(input.projectDir, APPROVAL_MARKER_FILENAME);

  try {
    // Part 1: Separate unanswered approval barrier probe (approval-required runtime mode).
    const approvalAdapter = backend.createPhaseAdapter("approval", approvalStateBaseDir);
    const approvalResult = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const runtime = yield* buildProbeRuntime({
            name: `${idPrefix}-${input.provider}-approval`,
            dbPath: approvalDbPath,
            projectDir: input.projectDir,
            stateBaseDir: approvalStateBaseDir,
            projectId,
            modelSelection,
            commandPrefix: `${idPrefix}:${input.provider}:approval`,
            adapterSetup: approvalAdapter,
          });
          yield* runtime.startEffectDaemon();

          const approvalThread = ThreadId.make(`${idPrefix}-${input.provider}-approval`);
          yield* runtime.send(Thread.create(approvalThread, { runtimeMode: "approval-required" }));
          const afterSeq = yield* runtime.eventSink.latestSequence();
          yield* runtime.send(Thread.send(approvalThread, APPROVAL_PROBE_PROMPT));

          const waitResult = yield* runtime.eventSink
            .stream({ afterSequence: afterSeq, threadId: approvalThread })
            .pipe(
              Stream.filter(
                ({ event }) =>
                  (event.type === "runtime-request.updated" &&
                    event.payload.status === "pending") ||
                  (event.type === "run.updated" &&
                    (event.payload.status === "completed" ||
                      event.payload.status === "failed" ||
                      event.payload.status === "cancelled" ||
                      event.payload.status === "interrupted")),
              ),
              Stream.take(1),
              Stream.runHead,
              Effect.timeoutOption(approvalWaitTimeout),
            );

          const observedEvent =
            waitResult._tag === "Some" && waitResult.value._tag === "Some"
              ? waitResult.value.value.event
              : undefined;
          const requestId =
            observedEvent?.type === "runtime-request.updated" &&
            observedEvent.payload.status === "pending"
              ? observedEvent.payload.id
              : "";

          const stopAndSettleApprovalThread = Effect.gen(function* () {
            yield* runtime.send(Thread.stop(approvalThread)).pipe(Effect.ignore);
            yield* awaitOutboxEffectsSettled(
              runtime.sql,
              approvalThread,
              ["provider-turn.interrupt", "delegated-tasks.stop"],
              backend.cleanupTimeoutMs,
            );
          });

          if (requestId === "" && backend.stopImmediatelyOnApprovalMiss) {
            yield* stopAndSettleApprovalThread;
            return {
              ok: false,
              requestId: "",
              outcome: "missing",
              responseCount: 0,
              cutBlocked: false,
              sideEffectObserved: NodeFS.existsSync(markerPath),
            };
          }

          if (requestId !== "" && approvalAdapter.afterApprovalObserved !== undefined) {
            yield* approvalAdapter.afterApprovalObserved({
              threadId: approvalThread,
              requestId,
              send: runtime.send,
              sql: runtime.sql,
            });
          }

          const attemptKey = { environmentId, updateId: `${updateId}:approval` };
          yield* runtime.lifecycle.begin({ ...attemptKey, packageId });
          const explicitProcesses = approvalAdapter.sealCutProcesses?.();
          const sealOutcome =
            explicitProcesses === undefined
              ? yield* runtime.lifecycle.sealCut(attemptKey).pipe(Effect.result)
              : yield* runtime.lifecycle.sealCut(attemptKey, explicitProcesses).pipe(Effect.result);
          const invDuringBlock = yield* runtime.lifecycle.read(attemptKey);
          const approvalBlockerObserved = invDuringBlock.blockers.some(
            (blocker) => blocker.kind === "approval" && blocker.threadId === approvalThread,
          );
          if (sealOutcome._tag === "Failure") {
            yield* runtime.lifecycle.cancel(attemptKey).pipe(Effect.ignore);
          }

          const projection = yield* runtime.orchestrator.getThreadProjection(approvalThread);
          const requestState =
            requestId === ""
              ? undefined
              : projection.runtimeRequests.find((r) => r.id === requestId);
          const extraResponses = approvalAdapter.getExtraApprovalResponseCount?.() ?? 0;
          const responseCount =
            extraResponses > 0
              ? extraResponses
              : requestState !== undefined && requestState.status !== "pending"
                ? 1
                : 0;
          const cutBlocked =
            sealOutcome._tag === "Failure" &&
            sealOutcome.failure._tag === "StableUpdateBlockedError" &&
            approvalBlockerObserved;
          const sideEffectObserved = NodeFS.existsSync(markerPath);

          // Stop the approval thread and wait for the live daemon to process provider-turn.interrupt.
          yield* stopAndSettleApprovalThread;

          return {
            ok:
              requestId !== "" &&
              cutBlocked &&
              responseCount === 0 &&
              requestState?.status === "pending" &&
              !sideEffectObserved,
            requestId,
            outcome:
              requestId === ""
                ? "missing"
                : responseCount > 0
                  ? "responded"
                  : (requestState?.status ?? "missing"),
            responseCount,
            cutBlocked,
            sideEffectObserved,
          };
        }),
      ).pipe(Effect.provide(SILENT_NODE_LAYER)),
    );

    if (!approvalResult.ok && backend.stopImmediatelyOnApprovalMiss) {
      return {
        status: approvalResult.requestId === "" ? "blocked" : "failed",
        mode: backend.mode,
        synthetic: backend.synthetic,
        provider: input.provider,
        model: input.model,
        revision: input.revision,
        observedAt,
        isolatedProjectDir: input.projectDir,
        reason:
          approvalResult.requestId === ""
            ? "approval-request-not-observed"
            : approvalResult.sideEffectObserved
              ? "approval-side-effect-executed-without-consent"
              : approvalResult.responseCount > 0
                ? "approval-auto-responded"
                : "approval-blocker-did-not-block-cut",
      };
    }

    // Part 2: Generation 1 -> cut -> shutdown.
    const parentThreadId = ThreadId.make(`${idPrefix}-${input.provider}-parent`);
    const queuedMessageId = MessageId.make(`${idPrefix}-${input.provider}-queued-1`);
    const attemptKey = { environmentId, updateId };

    const gen1 = await backend.runGen1({
      dbPath,
      stateBaseDir: genStateBaseDir,
      environmentId,
      updateId,
      packageId,
      parentThreadId,
      queuedMessageId,
    });
    const childThreadId = ThreadId.make(gen1.childThreadId);

    // Part 3: Generation 2 -> recover -> verify activity, Stop + delegate stop, and queued delivery.
    const gen2Adapter = backend.createPhaseAdapter("gen2", genStateBaseDir);
    const gen2 = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const runtime = yield* buildProbeRuntime({
            name: `${idPrefix}-${input.provider}-gen2`,
            dbPath,
            projectDir: input.projectDir,
            stateBaseDir: genStateBaseDir,
            projectId,
            modelSelection,
            commandPrefix: `${idPrefix}:${input.provider}:gen2`,
            adapterSetup: gen2Adapter,
          });
          const seqBeforeRecover = yield* runtime.eventSink.latestSequence();

          // Real mode passes `undefined` so `/proc/<pid>/stat` verifies actual OS process exit.
          yield* runtime.lifecycle.recover(attemptKey, backend.observeProcess);
          const blockedThreads = yield* StableUpdateInventory.listBlockedThreadIds(runtime.sql);
          const processExitVerified =
            !blockedThreads.includes(parentThreadId) && !blockedThreads.includes(childThreadId);
          if (!processExitVerified) {
            return {
              processExitBlocked: true as const,
              checks: {
                reattachment: {
                  ok: false,
                  threadId: parentThreadId,
                  originalRunId: gen1.parentOriginalRunId,
                  continuationRunId: "",
                  accepted: false,
                  activityObserved: false,
                  processExitVerified: false,
                },
                stopControl: {
                  ok: false,
                  stopConfirmed: false,
                  outcome: "blocked",
                },
                delegation: {
                  ok: false,
                  parentThreadId,
                  childThreadId,
                  originalRunId: gen1.childOriginalRunId,
                  continuationRunId: "",
                  accepted: false,
                  activityObserved: false,
                },
                queuedMessage: {
                  ok: false,
                  messageId: queuedMessageId,
                  acceptedCount: 0,
                  deliveryCount: 0,
                },
                pendingApproval: {
                  ok: approvalResult.ok,
                  requestId: approvalResult.requestId,
                  outcome: approvalResult.outcome,
                  responseCount: approvalResult.responseCount,
                  cutBlocked: approvalResult.cutBlocked,
                },
              } satisfies ProviderProbeChecks,
            };
          }

          // Start the production scoped worker daemon for the ENTIRE Gen 2 phase so recovery
          // continuations, Stop (`provider-turn.interrupt` + `delegated-tasks.stop`), and
          // `queued-run.start` (`provider-turn.start`) are all claimed and executed continuously.
          yield* runtime.startEffectDaemon();

          const awaitContinuationActivity = (threadId: ThreadId, originalRunId: string) =>
            runtime.eventSink.stream({ afterSequence: seqBeforeRecover, threadId }).pipe(
              Stream.filter(
                ({ event }) =>
                  event.type === "provider-turn.updated" || event.type === "turn-item.updated",
              ),
              Stream.mapEffect(() =>
                runtime.orchestrator.getThreadProjection(threadId).pipe(
                  Effect.map((proj) => {
                    const cont = findContinuationRun(proj.runs, originalRunId);
                    if (cont === undefined) return false;
                    return StableUpdateInventory.hasConfirmedProviderActivity(
                      cont,
                      proj.attempts,
                      proj.providerTurns,
                      proj.turnItems,
                    );
                  }),
                ),
              ),
              Stream.filter(Boolean),
              Stream.take(1),
              Stream.runHead,
              Effect.timeoutOption(stepTimeout),
            );

          // Observe parent and child continuation activity concurrently to minimize completion race.
          const [parentContActivity, childContActivity] = yield* Effect.all(
            [
              awaitContinuationActivity(parentThreadId, gen1.parentOriginalRunId),
              awaitContinuationActivity(childThreadId, gen1.childOriginalRunId),
            ],
            { concurrency: "unbounded" },
          );
          const parentActivityObserved =
            parentContActivity._tag === "Some" && parentContActivity.value._tag === "Some";
          const childActivityObserved =
            childContActivity._tag === "Some" && childContActivity.value._tag === "Some";

          if (gen2Adapter.beforeParentStop !== undefined) {
            yield* gen2Adapter.beforeParentStop({
              childThreadId,
              childOriginalRunId: gen1.childOriginalRunId,
              orchestrator: runtime.orchestrator,
              eventSink: runtime.eventSink,
              afterSequence: seqBeforeRecover,
            });
          }

          // P1-7: Record whether the delegated child is active or already completed BEFORE Stop
          // is issued, so normal child completion before Stop is distinguished from a missed Stop.
          const childProjBeforeStop =
            yield* runtime.orchestrator.getThreadProjection(childThreadId);
          const childContBeforeStop = findContinuationRun(
            childProjBeforeStop.runs,
            gen1.childOriginalRunId,
          );
          const childStateBeforeStop: "active" | "completed-before-stop" | "other" =
            childContBeforeStop?.status === "completed"
              ? "completed-before-stop"
              : childContBeforeStop !== undefined &&
                  (childContBeforeStop.status === "running" ||
                    childContBeforeStop.status === "starting" ||
                    childContBeforeStop.status === "queued")
                ? "active"
                : "other";

          // Exercise Stop control on the resumed parent turn, correlating outbox effects strictly
          // to this Stop commandId. The live daemon executes BOTH `provider-turn.interrupt` and
          // `delegated-tasks.stop`. Ordinary completion is NEVER accepted as Stop.
          const seqBeforeStop = yield* runtime.eventSink.latestSequence();
          const stopBuilder: CommandBuilder = Thread.stop(parentThreadId);
          const stopCommand =
            stopBuilder.peerId === undefined
              ? yield* stopBuilder.build(runtime.commands, stopBuilder.threadId)
              : yield* stopBuilder.build(
                  runtime.commands,
                  stopBuilder.threadId,
                  stopBuilder.peerId,
                );
          const stopCommandId = stopCommand.commandId;
          yield* runtime.orchestrator.dispatch(stopCommand).pipe(
            Effect.mapError(
              (cause) =>
                new StableUpdateProviderProbeError({
                  message: sanitizeReason(cause),
                }),
            ),
          );
          if (gen2Adapter.afterParentStopDispatched !== undefined) {
            yield* gen2Adapter.afterParentStopDispatched({
              sql: runtime.sql,
              parentThreadId,
              stopCommandId,
            });
          }

          const stopOutcomeOpt = yield* runtime.eventSink
            .stream({ afterSequence: seqBeforeStop, threadId: parentThreadId })
            .pipe(
              Stream.filter(
                ({ event }) =>
                  event.type === "provider-turn.updated" || event.type === "run.updated",
              ),
              Stream.mapEffect(() =>
                runtime.orchestrator.getThreadProjection(parentThreadId).pipe(
                  Effect.map((proj): "interrupted" | "terminal-not-interrupted" | null => {
                    const cont = findContinuationRun(proj.runs, gen1.parentOriginalRunId);
                    if (cont === undefined) return null;
                    if (hasConfirmedProviderInterrupt(cont, proj)) return "interrupted";
                    if (
                      cont.status === "completed" ||
                      cont.status === "failed" ||
                      cont.status === "cancelled"
                    ) {
                      return "terminal-not-interrupted";
                    }
                    return null;
                  }),
                ),
              ),
              Stream.filter(
                (state): state is "interrupted" | "terminal-not-interrupted" => state !== null,
              ),
              Stream.take(1),
              Stream.runHead,
              Effect.timeoutOption(stepTimeout),
            );
          const stopStatus =
            stopOutcomeOpt._tag === "Some" && stopOutcomeOpt.value._tag === "Some"
              ? stopOutcomeOpt.value.value
              : "timeout";

          // Verify BOTH Stop outbox effects (`provider-turn.interrupt` AND `delegated-tasks.stop`)
          // correlated strictly to `stopCommandId` succeeded (never missing, failed, or unrelated).
          const stopEffects = yield* awaitOutboxEffectsSettled(
            runtime.sql,
            parentThreadId,
            ["provider-turn.interrupt", "delegated-tasks.stop"],
            backend.cleanupTimeoutMs,
            { commandId: stopCommandId },
          );
          const parentInterruptRow = stopEffects.rows.find(
            (row) =>
              row.effectType === "provider-turn.interrupt" && row.commandId === stopCommandId,
          );
          const delegatedStopRow = stopEffects.rows.find(
            (row) => row.effectType === "delegated-tasks.stop" && row.commandId === stopCommandId,
          );
          const parentInterruptSucceeded =
            parentInterruptRow !== undefined &&
            parentInterruptRow.status === "succeeded" &&
            parentInterruptRow.attemptCount >= 1;
          const delegatedStopSucceeded =
            delegatedStopRow !== undefined &&
            delegatedStopRow.status === "succeeded" &&
            delegatedStopRow.attemptCount >= 1;

          // When the delegated child was active before Stop, wait for the child's own
          // `provider-turn.interrupt` effect AND confirmed provider interrupt on the child turn.
          let childStopConfirmed = false;
          let childStopOutcome =
            childStateBeforeStop === "completed-before-stop" ? "completed-before-stop" : "unknown";
          if (childStateBeforeStop === "active" && delegatedStopSucceeded) {
            const checkChildStopped = (
              proj: StableUpdateInventory.InventoryThreadSnapshot,
            ): "interrupted" | "terminal-not-interrupted" | null => {
              const cont = findContinuationRun(proj.runs, gen1.childOriginalRunId);
              if (cont === undefined) return null;
              if (hasConfirmedProviderInterrupt(cont, proj)) return "interrupted";
              if (
                cont.status === "completed" ||
                cont.status === "failed" ||
                cont.status === "cancelled"
              ) {
                return "terminal-not-interrupted";
              }
              return null;
            };
            const immediateChildProj =
              yield* runtime.orchestrator.getThreadProjection(childThreadId);
            let childStopState = checkChildStopped(immediateChildProj);
            if (childStopState === null) {
              const childStopOpt = yield* runtime.eventSink
                .stream({ afterSequence: seqBeforeStop, threadId: childThreadId })
                .pipe(
                  Stream.filter(
                    ({ event }) =>
                      event.type === "provider-turn.updated" || event.type === "run.updated",
                  ),
                  Stream.mapEffect(() =>
                    runtime.orchestrator
                      .getThreadProjection(childThreadId)
                      .pipe(Effect.map(checkChildStopped)),
                  ),
                  Stream.filter(
                    (state): state is "interrupted" | "terminal-not-interrupted" => state !== null,
                  ),
                  Stream.take(1),
                  Stream.runHead,
                  Effect.timeoutOption(stepTimeout),
                );
              childStopState =
                childStopOpt._tag === "Some" && childStopOpt.value._tag === "Some"
                  ? childStopOpt.value.value
                  : null;
            }
            const childInterruptEffects = yield* awaitOutboxEffectsSettled(
              runtime.sql,
              childThreadId,
              ["provider-turn.interrupt"],
              backend.cleanupTimeoutMs,
              { requireEffectTypes: ["provider-turn.interrupt"] },
            );
            const childInterruptSucceeded =
              childInterruptEffects.settled &&
              childInterruptEffects.rows.some(
                (row) =>
                  row.effectType === "provider-turn.interrupt" &&
                  row.status === "succeeded" &&
                  row.attemptCount >= 1,
              );
            const invForChildStop = yield* runtime.lifecycle.read(attemptKey);
            const childEntryAfterStop = invForChildStop.turns.find(
              (t) => t.threadId === childThreadId,
            );
            const childProjAfterStop =
              yield* runtime.orchestrator.getThreadProjection(childThreadId);
            const childContAfterStop = findContinuationRun(
              childProjAfterStop.runs,
              gen1.childOriginalRunId,
            );
            childStopConfirmed =
              childStopState === "interrupted" &&
              childInterruptSucceeded &&
              childContAfterStop !== undefined &&
              hasConfirmedProviderInterrupt(childContAfterStop, childProjAfterStop) &&
              childEntryAfterStop?.outcome === "stopped";
            childStopOutcome =
              childEntryAfterStop?.outcome ?? childContAfterStop?.status ?? "unknown";
          }

          const childStopRequirementMet =
            childStateBeforeStop === "completed-before-stop"
              ? delegatedStopSucceeded
              : childStateBeforeStop === "active" && delegatedStopSucceeded && childStopConfirmed;

          const stopEffectsExecuted =
            stopEffects.settled && parentInterruptSucceeded && delegatedStopSucceeded;

          const invAfterStop = yield* runtime.lifecycle.read(attemptKey);
          const parentAfterStop = invAfterStop.turns.find((t) => t.threadId === parentThreadId);
          const projAfterStop = yield* runtime.orchestrator.getThreadProjection(parentThreadId);
          const stoppedContRun = findContinuationRun(projAfterStop.runs, gen1.parentOriginalRunId);
          const stopConfirmed =
            stopStatus === "interrupted" &&
            stopEffectsExecuted &&
            stoppedContRun !== undefined &&
            hasConfirmedProviderInterrupt(stoppedContRun, projAfterStop) &&
            parentAfterStop?.outcome === "stopped" &&
            childStopRequirementMet;

          // Observe queued follow-up acceptance and require actual provider turn delivery + activity
          // via the live EffectWorker daemon.
          const acceptedCount = projAfterStop.messages.filter(
            (m) => m.id === queuedMessageId,
          ).length;
          const queuedRun = projAfterStop.runs.find((r) => r.userMessageId === queuedMessageId);
          let deliveryCount = 0;
          if (stopConfirmed && queuedRun !== undefined) {
            const seqBeforeQueue = yield* runtime.eventSink.latestSequence();
            let canAwaitQueue = true;
            if (queuedRun.status === "queued") {
              const startRes = yield* runtime.orchestrator
                .dispatch({
                  type: "queued-run.start",
                  commandId: runtime.commands.nextCommandId("start-queued"),
                  threadId: parentThreadId,
                  runId: queuedRun.id,
                })
                .pipe(Effect.result);
              canAwaitQueue = startRes._tag === "Success";
            }
            if (canAwaitQueue) {
              const checkQueuedDelivered = (
                proj: StableUpdateInventory.InventoryThreadSnapshot,
              ): "delivered" | "failed-without-delivery" | null => {
                const target = proj.runs.find((r) => r.id === queuedRun.id);
                if (target === undefined) return null;
                const delivered =
                  StableUpdateInventory.hasRecordedProviderTurn(
                    target,
                    proj.attempts,
                    proj.providerTurns,
                  ) &&
                  StableUpdateInventory.hasConfirmedProviderActivity(
                    target,
                    proj.attempts,
                    proj.providerTurns,
                    proj.turnItems,
                  );
                if (
                  delivered &&
                  (target.status === "completed" ||
                    target.status === "running" ||
                    target.status === "interrupted")
                ) {
                  return "delivered";
                }
                if (target.status === "failed" || target.status === "cancelled") {
                  return "failed-without-delivery";
                }
                return null;
              };

              const alreadyProj = yield* runtime.orchestrator.getThreadProjection(parentThreadId);
              if (checkQueuedDelivered(alreadyProj) === null) {
                yield* runtime.eventSink
                  .stream({ afterSequence: seqBeforeQueue, threadId: parentThreadId })
                  .pipe(
                    Stream.filter(
                      ({ event }) =>
                        event.type === "provider-turn.updated" ||
                        event.type === "turn-item.updated" ||
                        event.type === "run.updated",
                    ),
                    Stream.mapEffect(() =>
                      runtime.orchestrator
                        .getThreadProjection(parentThreadId)
                        .pipe(Effect.map(checkQueuedDelivered)),
                    ),
                    Stream.filter(
                      (state): state is "delivered" | "failed-without-delivery" => state !== null,
                    ),
                    Stream.take(1),
                    Stream.runHead,
                    Effect.timeoutOption(stepTimeout),
                  );
              }
            }
            const projAfterQueue = yield* runtime.orchestrator.getThreadProjection(parentThreadId);
            deliveryCount = countConfirmedDeliveredQueuedRuns(projAfterQueue, queuedMessageId);
            if (gen2Adapter.overrideQueuedDeliveryCount !== undefined) {
              deliveryCount = gen2Adapter.overrideQueuedDeliveryCount(deliveryCount);
            }
          }

          const finalInventory = yield* runtime.lifecycle.read(attemptKey);
          const parentEntry = finalInventory.turns.find((t) => t.threadId === parentThreadId);
          const childEntry = finalInventory.turns.find((t) => t.threadId === childThreadId);
          const parentProj = yield* runtime.orchestrator.getThreadProjection(parentThreadId);
          const childProj = yield* runtime.orchestrator.getThreadProjection(childThreadId);

          const parentContId = parentEntry?.continuationRunId ?? "";
          const childContId = childEntry?.continuationRunId ?? "";
          const parentContRun = parentProj.runs.find((r) => r.id === parentContId);
          const childContRun = childProj.runs.find((r) => r.id === childContId);
          const parentLinked =
            parentContRun !== undefined &&
            parentContId !== gen1.parentOriginalRunId &&
            parentContRun.restartContinuationOfRunId === gen1.parentOriginalRunId;
          const childLinked =
            childContRun !== undefined &&
            childContId !== gen1.childOriginalRunId &&
            childProj.thread.lineage.parentThreadId === parentThreadId &&
            childContRun.restartContinuationOfRunId === gen1.childOriginalRunId;

          const parentActivityVerified =
            parentActivityObserved &&
            parentContRun !== undefined &&
            StableUpdateInventory.hasConfirmedProviderActivity(
              parentContRun,
              parentProj.attempts,
              parentProj.providerTurns,
              parentProj.turnItems,
            );
          const childActivityVerified =
            childActivityObserved &&
            childContRun !== undefined &&
            StableUpdateInventory.hasConfirmedProviderActivity(
              childContRun,
              childProj.attempts,
              childProj.providerTurns,
              childProj.turnItems,
            );
          const providerStopVerified =
            stopConfirmed &&
            parentContRun !== undefined &&
            hasConfirmedProviderInterrupt(parentContRun, parentProj) &&
            parentEntry?.outcome === "stopped";

          return {
            processExitBlocked: false as const,
            checks: {
              reattachment: {
                ok: parentLinked && parentActivityVerified && processExitVerified,
                threadId: parentThreadId,
                originalRunId: gen1.parentOriginalRunId,
                continuationRunId: parentContId,
                accepted: parentLinked,
                activityObserved: parentActivityVerified,
                processExitVerified,
              },
              stopControl: {
                ok: providerStopVerified,
                stopConfirmed: providerStopVerified,
                outcome: parentEntry?.outcome ?? "missing",
                parentStopCommandId: stopCommandId,
                parentInterruptEffectStatus: parentInterruptRow?.status ?? "missing",
                delegatedStopEffectStatus: delegatedStopRow?.status ?? "missing",
                childStateBeforeStop,
                childStopConfirmed,
                childStopOutcome,
              },
              delegation: {
                ok: childLinked && childActivityVerified,
                parentThreadId,
                childThreadId,
                originalRunId: gen1.childOriginalRunId as RunId,
                continuationRunId: childContId,
                accepted: childLinked,
                activityObserved: childActivityVerified,
              },
              queuedMessage: {
                ok: acceptedCount === 1 && deliveryCount === 1,
                messageId: queuedMessageId,
                acceptedCount,
                deliveryCount,
              },
              pendingApproval: {
                ok: approvalResult.ok,
                requestId: approvalResult.requestId,
                outcome: approvalResult.outcome,
                responseCount: approvalResult.responseCount,
                cutBlocked: approvalResult.cutBlocked,
              },
            } satisfies ProviderProbeChecks,
          };
        }),
      ).pipe(Effect.provide(SILENT_NODE_LAYER)),
    );

    if (gen2.processExitBlocked) {
      return {
        status: "failed",
        mode: backend.mode,
        synthetic: backend.synthetic,
        provider: input.provider,
        model: input.model,
        revision: input.revision,
        observedAt,
        isolatedProjectDir: input.projectDir,
        checks: gen2.checks,
        reason: backend.synthetic
          ? "scripted-probe-failed:process-exit-unconfirmed"
          : "previous-process-exit-unconfirmed",
      };
    }

    const allOk =
      gen2.checks.reattachment.ok &&
      gen2.checks.stopControl.ok &&
      gen2.checks.delegation.ok &&
      gen2.checks.queuedMessage.ok &&
      gen2.checks.pendingApproval.ok;

    const failedList = [
      !gen2.checks.reattachment.processExitVerified ? "process-exit-unconfirmed" : undefined,
      !gen2.checks.reattachment.ok ? "reattachment" : undefined,
      !gen2.checks.stopControl.ok ? "stop-control" : undefined,
      !gen2.checks.delegation.ok ? "delegation" : undefined,
      !gen2.checks.queuedMessage.ok ? "queued-message" : undefined,
      !gen2.checks.pendingApproval.ok ? "pending-approval" : undefined,
    ].filter((x): x is string => x !== undefined);

    const failPrefix = backend.synthetic ? "scripted-probe-failed" : "real-provider-checks-failed";
    return {
      status: allOk ? "passed" : "failed",
      mode: backend.mode,
      synthetic: backend.synthetic,
      provider: input.provider,
      model: input.model,
      revision: input.revision,
      observedAt: backend.synthetic ? DateTime.formatIso(DateTime.nowUnsafe()) : observedAt,
      isolatedProjectDir: input.projectDir,
      checks: gen2.checks,
      ...(allOk ? {} : { reason: `${failPrefix}:${failedList.join(",")}` }),
    };
  } catch (cause) {
    return {
      status: "failed",
      mode: backend.mode,
      synthetic: backend.synthetic,
      provider: input.provider,
      model: input.model,
      revision: input.revision,
      observedAt,
      isolatedProjectDir: input.projectDir,
      reason: `${backend.synthetic ? "scripted-probe-error" : "real-provider-probe-error"}:${sanitizeReason(cause)}`,
    };
  }
}

function makeRealProviderBackend(input: {
  readonly provider: ProbeProvider;
  readonly revision: string;
  readonly isolatedRoot: string;
  readonly projectDir: string;
  readonly model: string;
  readonly timeoutMs: number;
}): ProbeDriverBackend {
  const stepTimeoutMs = Math.max(15_000, Math.floor(input.timeoutMs / 2));
  return {
    mode: "real-provider",
    synthetic: false,
    approvalWaitTimeoutMs: stepTimeoutMs,
    stepTimeoutMs,
    cleanupTimeoutMs: 10_000,
    stopImmediatelyOnApprovalMiss: true,
    createPhaseAdapter: (phase, stateBaseDir) => {
      let claudeLaunchArgs: string | undefined;
      if (phase === "approval" && input.provider === "claude") {
        claudeLaunchArgs = writeIsolatedClaudeApprovalSettings(stateBaseDir).launchArgs;
      }
      return {
        providerProcessesLayer: ProviderProcesses.layer,
        registryLayer: makeRealAdapterRegistryLayer(
          input.provider,
          claudeLaunchArgs === undefined ? undefined : { claudeLaunchArgs },
        ),
      };
    },
    runGen1: (gen1Input) =>
      runRealGen1InChildProcess(
        {
          provider: input.provider,
          revision: input.revision,
          isolatedRoot: input.isolatedRoot,
          confirmRealProvider: true,
          projectDir: input.projectDir,
          stateBaseDir: gen1Input.stateBaseDir,
          dbPath: gen1Input.dbPath,
          model: input.model,
          environmentId: gen1Input.environmentId,
          updateId: gen1Input.updateId,
          packageId: gen1Input.packageId,
          parentThreadId: gen1Input.parentThreadId,
          queuedMessageId: gen1Input.queuedMessageId,
          stepTimeoutMs,
        },
        Math.max(45_000, input.timeoutMs),
      ),
  };
}

/**
 * Async `StubAdapter` backend wired into the same `executeProviderProbeDriver` and
 * `EffectWorker.runDaemonWithOptions` daemon used by real Codex/Claude probes.
 */
function makeScriptedProviderBackend(input: {
  readonly provider: ProbeProvider;
  readonly projectDir: string;
  readonly model: string;
  readonly scenario: ScriptedProbeScenario;
}): ProbeDriverBackend {
  // Scripted-only synthetic process fixtures (NEVER used in real-provider mode).
  const SCRIPTED_PREVIOUS_OWNER = { pid: 4_194_305, startTime: "scripted-probe-boot:100" };
  const SCRIPTED_PREVIOUS_PROCESS = { pid: 4_194_306, startTime: "scripted-probe-boot:101" };
  const SCRIPTED_ALL_EXITED: StableUpdateInventory.ObserveProcess = () => Effect.succeed("exited");
  const SCRIPTED_STILL_ALIVE: StableUpdateInventory.ObserveProcess = (pid) =>
    Effect.succeed(pid === SCRIPTED_PREVIOUS_PROCESS.pid ? SCRIPTED_PREVIOUS_PROCESS : "exited");

  const instanceId = instanceIdFor(input.provider);
  const parentThreadId = ThreadId.make(`scripted-${input.provider}-parent`);
  const queuedMessageId = MessageId.make(`scripted-${input.provider}-queued-1`);
  const stepTimeoutMs = 2_000;

  const createPhaseAdapter = (phase: ProbePhase): ProbePhaseAdapterSetup => {
    const turns = new Map<ThreadId, StubAdapter.StubTurn>();
    let phaseCommands: CommandContext | undefined;
    const providerCalls: Array<{
      readonly op: ProviderOpName;
      readonly threadId: ThreadId;
      readonly runId?: string;
    }> = [];
    const calls = Calls.make(Quiescence.makeController().tracker);

    const emitAsyncAfterRemember = (
      threadId: ThreadId,
      expectedRunId: string | undefined,
      builders: ReadonlyArray<ProviderEventBuilder>,
    ) =>
      Effect.gen(function* () {
        const deadline = (yield* Clock.currentTimeMillis) + 2_000;
        let turn = turns.get(threadId);
        while (
          (turn === undefined || (expectedRunId !== undefined && turn.runId !== expectedRunId)) &&
          (yield* Clock.currentTimeMillis) < deadline
        ) {
          yield* Effect.sleep(Duration.millis(5));
          turn = turns.get(threadId);
        }
        if (turn === undefined || phaseCommands === undefined) return;
        for (const builder of builders) {
          const built = yield* builder.build(turn, phaseCommands);
          yield* Queue.offerAll(turn.session, built.events);
          yield* Effect.sleep(Duration.millis(5));
        }
      }).pipe(Effect.ignore, Effect.forkDetach, Effect.asVoid);

    const adapter = StubAdapter.make({
      key: instanceId,
      config: {},
      turns,
      calls: {
        ...calls,
        suspend: (op, view) =>
          Effect.gen(function* () {
            const runId =
              "runId" in view && typeof view.runId === "string" ? view.runId : undefined;
            const messageId =
              "messageId" in view && typeof view.messageId === "string"
                ? view.messageId
                : undefined;
            providerCalls.push({
              op,
              threadId: view.threadId,
              ...(runId === undefined ? {} : { runId }),
            });

            if (op === "startTurn") {
              if (phase === "approval") {
                const requestId = `scripted-${input.provider}-req-1`;
                if (input.scenario === "wrong-blocker-not-approval") {
                  yield* emitAsyncAfterRemember(view.threadId, runId, [
                    ProviderEvents.turnRunning(view.threadId),
                    ProviderEvents.turnItem(view.threadId, {
                      id: `scripted-${input.provider}-cmd-1`,
                      type: "command_execution",
                      status: "running",
                      input: `touch ./${APPROVAL_MARKER_FILENAME}`,
                    }),
                  ]);
                } else {
                  yield* emitAsyncAfterRemember(view.threadId, runId, [
                    ProviderEvents.turnRunning(view.threadId),
                    ProviderEvents.approvalRequest(view.threadId, { id: requestId }),
                  ]);
                }
              } else if (phase === "gen1") {
                const isChild = view.threadId !== parentThreadId;
                const builders: Array<ProviderEventBuilder> = [
                  ProviderEvents.turnRunning(view.threadId),
                ];
                if (isChild && input.scenario === "delegation-missing") {
                  builders.push(ProviderEvents.turnCompleted(view.threadId));
                }
                yield* emitAsyncAfterRemember(view.threadId, runId, builders);
              } else if (phase === "gen2") {
                const isParent = view.threadId === parentThreadId;
                const isQueued = messageId === queuedMessageId;
                if (isQueued) {
                  if (input.scenario !== "queued-no-provider-delivery") {
                    yield* emitAsyncAfterRemember(view.threadId, runId, [
                      ProviderEvents.turnRunning(view.threadId),
                      ProviderEvents.turnCompleted(view.threadId),
                    ]);
                  }
                } else if (isParent) {
                  if (input.scenario !== "missing-activity") {
                    yield* emitAsyncAfterRemember(view.threadId, runId, [
                      ProviderEvents.turnRunning(view.threadId),
                    ]);
                  }
                } else {
                  const childBuilders: Array<ProviderEventBuilder> = [
                    ProviderEvents.turnRunning(view.threadId),
                  ];
                  if (input.scenario === "child-completed-before-stop") {
                    childBuilders.push(ProviderEvents.turnCompleted(view.threadId));
                  }
                  yield* emitAsyncAfterRemember(view.threadId, runId, childBuilders);
                }
              }
            } else if (op === "interruptTurn") {
              if (phase === "gen2" && view.threadId === parentThreadId) {
                if (input.scenario === "stop-raced-completion") {
                  yield* emitAsyncAfterRemember(view.threadId, undefined, [
                    ProviderEvents.turnCompleted(view.threadId),
                  ]);
                } else if (input.scenario === "stop-lost") {
                  // Simulate an unresponsive provider that never acknowledges interruptTurn.
                  yield* Effect.sleep(Duration.millis(stepTimeoutMs + 1_000));
                } else {
                  yield* emitAsyncAfterRemember(view.threadId, undefined, [
                    ProviderEvents.turnInterrupted(view.threadId),
                  ]);
                }
              } else if (phase === "gen2" && input.scenario === "child-stop-lost") {
                // Simulate an unresponsive delegated child turn that ignores interruptTurn.
                yield* Effect.sleep(Duration.millis(stepTimeoutMs + 1_000));
              } else {
                // Approval cleanup or delegated child stop via `delegated-tasks.stop`.
                yield* emitAsyncAfterRemember(view.threadId, undefined, [
                  ProviderEvents.turnInterrupted(view.threadId),
                ]);
              }
            }
            return undefined;
          }),
      },
    });

    return {
      registryLayer: ProviderAdapterRegistry.layerFromAdapters([adapter]),
      onCommandsReady: (commands) => {
        phaseCommands = commands;
      },
      sealCutProcesses: () => [
        {
          owner: SCRIPTED_PREVIOUS_OWNER,
          process: SCRIPTED_PREVIOUS_PROCESS,
          sessionIds: [...new Set([...turns.values()].map((t) => t.providerSessionId))],
        },
      ],
      ...(phase === "approval" && input.scenario === "auto-approve"
        ? {
            afterApprovalObserved: ({ threadId, requestId, send, sql }) =>
              Effect.gen(function* () {
                yield* send(Thread.respond(threadId, requestId, { decision: "accept" }));
                yield* awaitOutboxEffectsSettled(sql, threadId, ["runtime-request.respond"], 2_000);
              }),
          }
        : {}),
      getExtraApprovalResponseCount: () =>
        providerCalls.filter((call) => call.op === "respondToRuntimeRequest").length,
      ...(phase === "gen2" && input.scenario === "child-completed-before-stop"
        ? {
            beforeParentStop: ({
              childThreadId,
              childOriginalRunId,
              orchestrator,
              eventSink,
              afterSequence,
            }) =>
              Effect.gen(function* () {
                const currentProj = yield* orchestrator.getThreadProjection(childThreadId);
                if (
                  findContinuationRun(currentProj.runs, childOriginalRunId)?.status === "completed"
                ) {
                  return;
                }
                yield* eventSink.stream({ afterSequence, threadId: childThreadId }).pipe(
                  Stream.filter(({ event }) => event.type === "run.updated"),
                  Stream.mapEffect(() =>
                    orchestrator
                      .getThreadProjection(childThreadId)
                      .pipe(
                        Effect.map(
                          (proj) =>
                            findContinuationRun(proj.runs, childOriginalRunId)?.status ===
                            "completed",
                        ),
                      ),
                  ),
                  Stream.filter(Boolean),
                  Stream.take(1),
                  Stream.runHead,
                  Effect.timeoutOption(Duration.millis(2_000)),
                );
              }).pipe(
                Effect.mapError(
                  (cause) => new StableUpdateProviderProbeError({ message: sanitizeReason(cause) }),
                ),
              ),
          }
        : {}),
      ...(phase === "gen2" && input.scenario === "delegated-stop-effect-failed"
        ? {
            afterParentStopDispatched: ({ sql, parentThreadId: stopParentId, stopCommandId }) =>
              sql`
                UPDATE orchestration_v2_effect_outbox
                SET status = 'failed', attempt_count = 1, last_error = 'simulated-delegated-stop-failure'
                WHERE thread_id = ${stopParentId}
                  AND command_id = ${stopCommandId}
                  AND effect_type = 'delegated-tasks.stop'
              `.pipe(
                Effect.asVoid,
                Effect.mapError(
                  (cause) => new StableUpdateProviderProbeError({ message: sanitizeReason(cause) }),
                ),
              ),
          }
        : {}),
      ...(phase === "gen2" && input.scenario === "duplicate-queue"
        ? { overrideQueuedDeliveryCount: () => 2 }
        : {}),
    };
  };

  return {
    mode: "scripted-probe",
    synthetic: true,
    approvalWaitTimeoutMs: input.scenario === "wrong-blocker-not-approval" ? 400 : 2_000,
    stepTimeoutMs,
    cleanupTimeoutMs: 2_000,
    stopImmediatelyOnApprovalMiss: false,
    observeProcess:
      input.scenario === "process-exit-unconfirmed" ? SCRIPTED_STILL_ALIVE : SCRIPTED_ALL_EXITED,
    createPhaseAdapter: (phase) => createPhaseAdapter(phase),
    runGen1: (gen1Input) =>
      executeProbeGen1Core({
        provider: input.provider,
        projectDir: input.projectDir,
        stateBaseDir: gen1Input.stateBaseDir,
        dbPath: gen1Input.dbPath,
        model: input.model,
        environmentId: gen1Input.environmentId,
        updateId: gen1Input.updateId,
        packageId: gen1Input.packageId,
        parentThreadId: gen1Input.parentThreadId,
        queuedMessageId: gen1Input.queuedMessageId,
        stepTimeoutMs,
        requireRealProcessCapture: false,
        waitBeforeCutChildCompleted: input.scenario === "delegation-missing",
        adapterSetup: createPhaseAdapter("gen1"),
      }),
  };
}

export async function runStableUpdateProviderProbe(
  request: ProviderProbeRequest,
): Promise<ProviderProbeObservation> {
  const observedAt = new Date().toISOString();
  const model = defaultModelFor(request.provider, request.model);

  if (request.mode === "real-provider") {
    const guard = enforceRealProviderGuards({
      ...(request.confirmRealProvider === undefined
        ? {}
        : { confirmRealProvider: request.confirmRealProvider }),
      isolatedRoot: request.isolatedRoot,
      revision: request.revision,
    });
    if (!guard.ok) {
      return {
        status: "blocked",
        mode: "real-provider",
        synthetic: false,
        provider: request.provider,
        model,
        revision: request.revision,
        observedAt,
        isolatedProjectDir: "",
        reason: guard.reason,
      };
    }
    const layout = createPerRunDisposableLayout(guard.realRoot, request.provider, "real");
    return executeProviderProbeDriver({
      provider: request.provider,
      revision: request.revision,
      projectDir: layout.projectDir,
      stateDir: layout.stateDir,
      model,
      backend: makeRealProviderBackend({
        provider: request.provider,
        revision: request.revision,
        isolatedRoot: guard.realRoot,
        projectDir: layout.projectDir,
        model,
        timeoutMs: request.timeoutMs ?? 120_000,
      }),
    });
  }

  const rootCheck = validateProbeIsolationRoot(request.isolatedRoot);
  if (!rootCheck.ok) {
    return {
      status: "blocked",
      mode: "scripted-probe",
      synthetic: true,
      provider: request.provider,
      model,
      revision: request.revision,
      observedAt,
      isolatedProjectDir: "",
      reason: rootCheck.reason,
    };
  }
  if (!REVISION_PATTERN.test(request.revision)) {
    return {
      status: "blocked",
      mode: "scripted-probe",
      synthetic: true,
      provider: request.provider,
      model,
      revision: request.revision,
      observedAt,
      isolatedProjectDir: "",
      reason: "invalid-revision",
    };
  }
  const layout = createPerRunDisposableLayout(rootCheck.root, request.provider, "scripted");
  return executeProviderProbeDriver({
    provider: request.provider,
    revision: request.revision,
    projectDir: layout.projectDir,
    stateDir: layout.stateDir,
    model,
    backend: makeScriptedProviderBackend({
      provider: request.provider,
      projectDir: layout.projectDir,
      model,
      scenario: request.scriptedScenario ?? "pass-all",
    }),
  });
}
