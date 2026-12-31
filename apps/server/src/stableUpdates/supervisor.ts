// oxlint-disable effecttsgo/node-builtin-import -- Filesystem watching and reading installer journal directories match the standalone launcher path layout.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { CommandId, type ProjectId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  defaultInstanceIdForDriver,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  AntigravitySettings,
  ClaudeSettings,
  CodexSettings,
  type ServerSettings as ServerSettingsValue,
} from "@t3tools/contracts/settings";
import { settingsSecretLiteral } from "@t3tools/contracts/settingsSecretValue";
import {
  isStableUpdateSupervisorThreadId,
  makeStableUpdateAuditThreadId,
  STABLE_UPDATE_SOURCE_REPO_ENV,
  STABLE_UPDATE_SUPERVISOR_MCP_SERVER_NAME,
  STABLE_UPDATE_SUPERVISOR_MODEL_CHAIN,
  STABLE_UPDATE_SUPERVISOR_PROJECT_ID,
  type StableUpdateInstallationOutcome,
  type StableUpdateSupervisorDriver,
  type StableUpdateSupervisorHostStatus,
  type StableUpdateSupervisorModelStep,
  type StableUpdateSupervisorProviderResult,
  type StableUpdateSupervisorReport,
} from "@t3tools/contracts/stableUpdates";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  readStableUpdateAttemptState,
  STABLE_UPDATE_ROLE_ENV,
  stableUpdatePaths,
  type StableUpdateAttemptState,
} from "@t3tools/shared/stableUpdateInstaller";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderRuntimeRecovery from "../orchestration-v2/ProviderRuntimeRecoveryService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as AntigravityInstallation from "../provider/AntigravityInstallation.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import {
  resolveAntigravityInstanceDirectories,
  type AntigravityAuthConfig,
} from "../provider/antigravityAuthSupport.ts";
import { hasClaudeManagedMcpConfig } from "../provider/Drivers/ClaudeHome.ts";
import { codexExecLaunchArgs, resolveCodexLaunchArgs } from "../provider/codexLaunchArgs.ts";
import * as ServerRuntimeStartup from "../serverRuntimeStartup.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Audit from "./audit.ts";
import type * as Inventory from "./inventory.ts";
import {
  buildMinimalSupervisorEvidence,
  makeAntigravitySupervisorRuntimeFactory,
  makeConstrainedSupervisorProviderTransport,
  sanitizeSupervisorFindings,
  SupervisorDriverRuntimeError,
  updateHostStatusList,
  type ResolvedSupervisorDriverSettings,
  type StableUpdateSupervisorEvidenceBundle,
  type StableUpdateSupervisorProviderLaunch,
  type SupervisorHostObservation,
} from "./supervisorPolicy.ts";
import {
  makeIsolatedInvestigationLauncher,
  makeSupervisorMcpSurface,
  StableUpdateRepairConfirmRegistry,
  startSupervisorMcpHttpServer,
  type StopSupervisorAuditOutcome,
  type SupervisorInvestigationPort,
  type SupervisorInvestigationProposalClient,
  type SupervisorMcpError,
  type SupervisorMcpSurface,
  type SupervisorPeerAuditDescriptor,
  type SupervisorPeerHostEvidence,
  type SupervisorPeerPort,
  type SupervisorPeerRepairConfirmRequest,
  SupervisorPortError,
} from "./supervisorTools.ts";

const DEFAULT_AUTHORIZATION_TTL_MS = 15 * 60 * 1_000;
const SUPERVISOR_PROJECT_CREATE_COMMAND_ID = CommandId.make(
  "mesura-stable-update-supervisor-project-create-v1",
);

const decodeCodexSettings = Schema.decodeUnknownOption(CodexSettings);
const decodeClaudeSettings = Schema.decodeUnknownOption(ClaudeSettings);
const decodeAntigravitySettings = Schema.decodeUnknownOption(AntigravitySettings);

export type StableUpdateSupervisorError =
  | Audit.StableUpdateAuditPersistenceError
  | SupervisorMcpError
  | SupervisorPortError
  | Orchestrator.OrchestratorV2Error
  | Inventory.StableUpdateError;

export interface StableUpdateSupervisorProviderPort {
  readonly launch: (
    launch: StableUpdateSupervisorProviderLaunch,
  ) => Effect.Effect<void, SupervisorPortError>;
  readonly interrupt: (authorization: string) => Effect.Effect<void, SupervisorPortError>;
  readonly isRunning?: (authorization: string) => Effect.Effect<boolean>;
}

export interface StableUpdateSupervisorStartOptions {
  readonly baseDir: string;
  readonly environmentId: string;
  readonly projectId: ProjectId;
  readonly orchestrator: Orchestrator.OrchestratorV2["Service"];
  readonly localRecovery: Inventory.StableUpdateLifecycle;
  readonly sql: SqlClient.SqlClient;
  readonly provider: StableUpdateSupervisorProviderPort;
  readonly peer?: SupervisorPeerPort;
  readonly investigations?: SupervisorInvestigationPort;
  readonly authorizationTtlMs?: number;
  readonly watchAttemptsDir?: boolean;
  readonly resolveInstanceId?: (
    driver: StableUpdateSupervisorDriver,
  ) => Effect.Effect<ProviderInstanceId>;
  readonly onAuditChainStarted?: (updateId: string) => Effect.Effect<void>;
  readonly onAuditEnteredPending?: (updateId: string) => Effect.Effect<void>;
}

export interface StableUpdateSupervisor {
  readonly reconcile: Effect.Effect<void, StableUpdateSupervisorError>;
  readonly report: (
    updateId: string,
  ) => Effect.Effect<
    StableUpdateSupervisorReport | undefined,
    Audit.StableUpdateAuditPersistenceError
  >;
  readonly providerResult: (input: {
    readonly authorization: string;
    readonly result: StableUpdateSupervisorProviderResult;
  }) => Effect.Effect<boolean, StableUpdateSupervisorError>;
  readonly handleThreadStopped: (
    threadId: ThreadId,
  ) => Effect.Effect<void, StableUpdateSupervisorError>;
  readonly stopAudit: (
    updateId: string,
  ) => Effect.Effect<StopSupervisorAuditOutcome, StableUpdateSupervisorError>;
  readonly mcp: SupervisorMcpSurface;
  readonly notifyPeerReturned: Effect.Effect<void, StableUpdateSupervisorError>;
  readonly notifyModelsAvailable: Effect.Effect<void, StableUpdateSupervisorError>;
  readonly confirmPeerRepairGrant: (
    input: SupervisorPeerRepairConfirmRequest,
  ) => Effect.Effect<{ readonly authorized: boolean; readonly reason?: string }>;
}

/**
 * Narrow Phase 4 integration seam for linked-host evidence and repairs.
 * Absent until Phase 4 supplies actual linked-host coordination.
 */
export class StableUpdateSupervisorPeerBridge extends Context.Service<
  StableUpdateSupervisorPeerBridge,
  SupervisorPeerPort
>()("t3/stableUpdates/supervisor/StableUpdateSupervisorPeerBridge") {}

interface TerminalInstallerJournal {
  readonly updateId: string;
  readonly installation: StableUpdateInstallationOutcome;
  readonly revision: string;
  readonly attemptedRevision: string;
  readonly previousRevision: string;
  readonly updatedAt: string;
}

function modelStepToOrchestratorSelection(
  step: StableUpdateSupervisorModelStep,
  instanceId?: ProviderInstanceId,
): ModelSelection {
  const options = Object.entries(step.options).flatMap(([id, value]) =>
    typeof value === "string" || typeof value === "boolean" ? [{ id, value }] : [],
  );
  return {
    instanceId: instanceId ?? ProviderInstanceId.make(step.driver),
    model: step.model,
    ...(options.length === 0 ? {} : { options }),
  };
}

function buildAuditPromptBanner(input: {
  readonly updateId: string;
  readonly installation: StableUpdateInstallationOutcome;
  readonly revision: string;
  readonly attemptedRevision: string;
  readonly selection: StableUpdateSupervisorModelStep;
}): string {
  return [
    `Stable update supervisor audit for ${input.updateId}.`,
    `Local installation: ${input.installation} (installed=${input.revision}, attempted=${input.attemptedRevision}).`,
    `Selected model: ${input.selection.driver}/${input.selection.model}.`,
  ].join("\n");
}

function formatAuditSummary(input: {
  readonly updateId: string;
  readonly status: "reviewed" | "pending" | "stopped";
  readonly hosts: ReadonlyArray<StableUpdateSupervisorHostStatus>;
  readonly findings: ReadonlyArray<string>;
}): string {
  const hostSummary = input.hosts
    .map(
      (host) =>
        `${host.environmentId}: installation=${host.installation ?? "unknown"}, revision=${host.revision ?? "unknown"}, review=${host.review}`,
    )
    .join("; ");
  const findingsSummary =
    input.findings.length === 0 ? "No anomalies reported." : input.findings.join(" | ");
  return `Stable update audit ${input.updateId} (${input.status}). Hosts: ${hostSummary}. Findings: ${findingsSummary}`;
}

async function discoverTerminalInstallerJournals(
  baseDir: string,
): Promise<ReadonlyArray<TerminalInstallerJournal>> {
  const { attemptsDir } = stableUpdatePaths(baseDir);
  let entries: ReadonlyArray<string>;
  try {
    entries = await NodeFSP.readdir(attemptsDir);
  } catch {
    return [];
  }
  const found: Array<TerminalInstallerJournal> = [];
  for (const attemptId of entries) {
    let state: StableUpdateAttemptState | undefined;
    try {
      state = await readStableUpdateAttemptState(baseDir, attemptId);
    } catch {
      state = undefined;
    }
    if (state === undefined) continue;
    if (state.phase !== "committed" && state.phase !== "rolled-back") continue;
    const installation: StableUpdateInstallationOutcome = state.phase;
    const revision = installation === "committed" ? state.targetRevision : state.previousRevision;
    found.push({
      updateId: state.attemptId,
      installation,
      revision,
      attemptedRevision: state.targetRevision,
      previousRevision: state.previousRevision,
      updatedAt: state.updatedAt,
    });
  }
  return found.toSorted(
    (left, right) =>
      left.updatedAt.localeCompare(right.updatedAt) || left.updateId.localeCompare(right.updateId),
  );
}

interface LiveLaunchRecord {
  readonly attemptId: string;
  readonly rawToken: string;
}

function sameHostStatusList(
  left: ReadonlyArray<StableUpdateSupervisorHostStatus>,
  right: ReadonlyArray<StableUpdateSupervisorHostStatus>,
): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index]!;
    const b = right[index]!;
    if (
      a.environmentId !== b.environmentId ||
      a.revision !== b.revision ||
      a.installation !== b.installation ||
      a.review !== b.review
    ) {
      return false;
    }
  }
  return true;
}

function sameHostEvidenceMap(left: Audit.HostEvidenceMap, right: Audit.HostEvidenceMap): boolean {
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  if (leftKeys.length !== rightKeys.length) return false;
  for (const key of leftKeys) {
    const a = left[key];
    const b = right[key];
    if (
      a === undefined ||
      b === undefined ||
      a.observedGeneration !== b.observedGeneration ||
      a.reviewedGeneration !== b.reviewedGeneration ||
      a.digest !== b.digest
    ) {
      return false;
    }
  }
  return true;
}

function digestObservation(input: unknown): string {
  return NodeCrypto.createHash("sha256").update(JSON.stringify(input), "utf8").digest("hex");
}

function hasUnreviewedObservedHost(audit: Audit.StoredSupervisorAudit): boolean {
  return audit.hosts.some((host) => {
    const tracking = audit.hostEvidence[host.environmentId];
    return (
      host.review === "pending" &&
      tracking !== undefined &&
      tracking.observedGeneration > tracking.reviewedGeneration
    );
  });
}

function attachAttemptWatchers(
  attemptsDir: string,
  existingEntries: ReadonlyArray<string>,
  onEvent: () => void,
): ReadonlyArray<NodeFS.FSWatcher> {
  const watchers: Array<NodeFS.FSWatcher> = [];
  const watchedDirs = new Set<string>();
  const watchDir = (dirPath: string) => {
    if (watchedDirs.has(dirPath)) return;
    try {
      const watcher = NodeFS.watch(dirPath, () => onEvent());
      watcher.unref();
      watchers.push(watcher);
      watchedDirs.add(dirPath);
    } catch {
      // Directory may disappear concurrently; next reconcile handles it.
    }
  };
  for (const entry of existingEntries) {
    watchDir(NodePath.join(attemptsDir, entry));
  }
  try {
    const rootWatcher = NodeFS.watch(attemptsDir, (_event, filename) => {
      if (typeof filename === "string" && filename.length > 0) {
        watchDir(NodePath.join(attemptsDir, filename));
      }
      onEvent();
    });
    rootWatcher.unref();
    watchers.push(rootWatcher);
  } catch {
    // Non-fatal: explicit reconcile calls remain available even if inotify is unavailable.
  }
  return watchers;
}

const SUPERVISOR_CHAIN_DRIVERS: ReadonlyArray<StableUpdateSupervisorDriver> = [
  "codex",
  "claudeAgent",
  "antigravity",
];

const SUPERVISOR_TARGET_MODEL_BY_DRIVER: Readonly<Record<StableUpdateSupervisorDriver, string>> = {
  codex: STABLE_UPDATE_SUPERVISOR_MODEL_CHAIN[0]!.model,
  claudeAgent: STABLE_UPDATE_SUPERVISOR_MODEL_CHAIN[1]!.model,
  antigravity: STABLE_UPDATE_SUPERVISOR_MODEL_CHAIN[2]!.model,
};

const MAX_QUOTA_RESET_TIMER_MS = 24 * 60 * 60 * 1_000;

export interface SupervisorDriverAvailability {
  readonly driver: StableUpdateSupervisorDriver;
  readonly instanceId: ProviderInstanceId;
  readonly enabled: boolean;
  readonly installed: boolean;
  readonly status: ServerProvider["status"];
  readonly authStatus: ServerProvider["auth"]["status"];
  readonly available: boolean;
  readonly hasTargetModel: boolean;
  readonly quotaBlocked: boolean;
  readonly resetCreditCount: number;
  readonly configSignature: string;
}

export type SupervisorAvailabilitySnapshot = Readonly<
  Record<StableUpdateSupervisorDriver, SupervisorDriverAvailability>
>;

interface ResolvedConcreteSupervisorInstance {
  readonly driver: StableUpdateSupervisorDriver;
  readonly instanceId: ProviderInstanceId;
  readonly enabled: boolean;
  readonly settingsConfig: unknown;
  readonly provider: ServerProvider | undefined;
  readonly installed: boolean;
  readonly status: ServerProvider["status"];
  readonly authStatus: ServerProvider["auth"]["status"];
  readonly available: boolean;
  readonly hasTargetModel: boolean;
  readonly quotaBlocked: boolean;
  readonly resetCreditCount: number;
  readonly configSignature: string;
}

function configSignatureForInstance(
  driver: StableUpdateSupervisorDriver,
  instanceId: ProviderInstanceId,
  enabled: boolean,
  rawConfig: unknown,
): string {
  switch (driver) {
    case "codex": {
      const config = Option.getOrUndefined(decodeCodexSettings(rawConfig));
      return JSON.stringify([
        instanceId,
        enabled,
        config?.binaryPath ?? "",
        config?.homePath ?? "",
        config?.launchArgs ?? "",
      ]);
    }
    case "claudeAgent": {
      const config = Option.getOrUndefined(decodeClaudeSettings(rawConfig));
      return JSON.stringify([
        instanceId,
        enabled,
        config?.binaryPath ?? "",
        config?.homePath ?? "",
      ]);
    }
    case "antigravity": {
      const config = Option.getOrUndefined(decodeAntigravitySettings(rawConfig));
      return JSON.stringify([
        instanceId,
        enabled,
        config?.binaryPath ?? "",
        config?.authMethod ?? "",
        config?.gcpProject ?? "",
        config?.gcpLocation ?? "",
        config?.apiKey !== undefined && config.apiKey !== "",
      ]);
    }
  }
}

function isProviderQuotaBlocked(
  provider: ServerProvider,
  targetModel: string,
  nowMs: number,
): boolean {
  const limits = provider.usageLimits;
  if (limits === undefined) return false;
  if (limits.zeroSpendCap === true) return true;
  for (const window of limits.windows) {
    const appliesToModel =
      window.modelIds === undefined ||
      window.modelIds.length === 0 ||
      window.modelIds.includes(targetModel);
    if (!appliesToModel) continue;
    if (window.usedPercent < 100) continue;
    if (window.resetsAt === undefined) return true;
    const resetMs = Date.parse(window.resetsAt);
    if (!Number.isFinite(resetMs) || resetMs > nowMs) {
      return true;
    }
  }
  return false;
}

export function earliestSupervisorQuotaResetMs(
  providers: ReadonlyArray<ServerProvider>,
  nowMs: number,
  settings?: ServerSettingsValue | null,
): number | undefined {
  let earliest: number | undefined;
  for (const driver of SUPERVISOR_CHAIN_DRIVERS) {
    const targetModel = SUPERVISOR_TARGET_MODEL_BY_DRIVER[driver];
    const matching = providers.filter((provider) => {
      if (provider.driver !== driver || !provider.enabled || !provider.installed) return false;
      if (settings !== undefined && settings !== null) {
        const entry = settings.providerInstances[provider.instanceId];
        if (entry !== undefined && entry.enabled === false) return false;
      }
      return true;
    });
    for (const provider of matching) {
      for (const window of provider.usageLimits?.windows ?? []) {
        const appliesToModel =
          window.modelIds === undefined ||
          window.modelIds.length === 0 ||
          window.modelIds.includes(targetModel);
        if (!appliesToModel || window.usedPercent < 100 || window.resetsAt === undefined) {
          continue;
        }
        const resetMs = Date.parse(window.resetsAt);
        if (
          Number.isFinite(resetMs) &&
          resetMs > nowMs &&
          resetMs - nowMs <= MAX_QUOTA_RESET_TIMER_MS &&
          (earliest === undefined || resetMs < earliest)
        ) {
          earliest = resetMs;
        }
      }
    }
  }
  return earliest;
}

/**
 * Resolves ONE concrete `ProviderInstanceId` per supervisor driver across settings and
 * provider registry state so availability, authorization, launch, and visible run metadata
 * always bind to the exact same instance.
 */
function resolveConcreteSupervisorInstance(
  driver: StableUpdateSupervisorDriver,
  settings: ServerSettingsValue | null,
  providers: ReadonlyArray<ServerProvider>,
  nowMs: number,
): ResolvedConcreteSupervisorInstance {
  const defaultId = defaultInstanceIdForDriver(ProviderDriverKind.make(driver));
  const targetModel = SUPERVISOR_TARGET_MODEL_BY_DRIVER[driver];
  const providerById = new Map<ProviderInstanceId, ServerProvider>();
  for (const provider of providers) {
    if (provider.driver === driver) {
      providerById.set(provider.instanceId, provider);
    }
  }

  const candidateIds = new Set<ProviderInstanceId>();
  if (settings !== null) {
    for (const [rawId, entry] of Object.entries(settings.providerInstances)) {
      if (entry.driver === driver && entry.enabled !== false) {
        candidateIds.add(ProviderInstanceId.make(rawId));
      }
    }
  } else {
    for (const provider of providerById.values()) {
      candidateIds.add(provider.instanceId);
    }
  }

  if (candidateIds.size === 0) {
    const fallbackProvider = providerById.get(defaultId);
    return {
      driver,
      instanceId: defaultId,
      enabled: false,
      settingsConfig: undefined,
      provider: fallbackProvider,
      installed: fallbackProvider?.installed ?? false,
      status: fallbackProvider?.status ?? "disabled",
      authStatus: fallbackProvider?.auth.status ?? "unknown",
      available: false,
      hasTargetModel: false,
      quotaBlocked: false,
      resetCreditCount: fallbackProvider?.usageLimits?.resetCredits?.availableCount ?? 0,
      configSignature: configSignatureForInstance(driver, defaultId, false, undefined),
    };
  }

  const evaluated = [...candidateIds].map((instanceId) => {
    const settingsEntry = settings?.providerInstances[instanceId];
    const provider = providerById.get(instanceId);
    const settingsEnabled = settings === null ? true : settingsEntry?.enabled !== false;
    const enabled = settingsEnabled && (provider === undefined || provider.enabled);
    const installed = provider?.installed ?? false;
    const status: ServerProvider["status"] = provider?.status ?? (enabled ? "warning" : "disabled");
    const authStatus: ServerProvider["auth"]["status"] = provider?.auth.status ?? "unknown";
    const hasTargetModel =
      provider !== undefined &&
      (provider.models.length === 0 || provider.models.some((model) => model.slug === targetModel));
    const quotaBlocked =
      provider !== undefined && isProviderQuotaBlocked(provider, targetModel, nowMs);
    const available =
      enabled &&
      installed &&
      provider?.availability !== "unavailable" &&
      (status === "ready" || status === "warning") &&
      authStatus !== "unauthenticated";
    const resetCreditCount = provider?.usageLimits?.resetCredits?.availableCount ?? 0;

    let score = 0;
    if (enabled) score += 32;
    if (available) score += 32;
    if (!quotaBlocked) score += 16;
    if (installed) score += 8;
    if (status === "ready") score += 4;
    else if (status === "warning") score += 2;
    if (authStatus === "authenticated") score += 4;
    if (hasTargetModel) score += 2;
    if (provider !== undefined) score += 1;

    return {
      score,
      resolved: {
        driver,
        instanceId,
        enabled,
        settingsConfig: settingsEntry?.config,
        provider,
        installed,
        status,
        authStatus,
        available,
        hasTargetModel,
        quotaBlocked,
        resetCreditCount,
        configSignature: configSignatureForInstance(
          driver,
          instanceId,
          enabled,
          settingsEntry?.config,
        ),
      } satisfies ResolvedConcreteSupervisorInstance,
    };
  });

  evaluated.sort((left, right) => right.score - left.score);
  return evaluated[0]!.resolved;
}

/**
 * Extracts a compact availability fingerprint for ONLY the three supervisor failover drivers,
 * filtering out unrelated providers, timestamps, skills, and non-availability metadata noise.
 */
export function extractSupervisorAvailabilitySnapshot(
  providers: ReadonlyArray<ServerProvider>,
  settings: ServerSettingsValue | null,
  nowMs: number,
): SupervisorAvailabilitySnapshot {
  const entries = SUPERVISOR_CHAIN_DRIVERS.map((driver) => {
    const resolved = resolveConcreteSupervisorInstance(driver, settings, providers, nowMs);
    return [
      driver,
      {
        driver,
        instanceId: resolved.instanceId,
        enabled: resolved.enabled,
        installed: resolved.installed,
        status: resolved.status,
        authStatus: resolved.authStatus,
        available: resolved.available,
        hasTargetModel: resolved.hasTargetModel,
        quotaBlocked: resolved.quotaBlocked,
        resetCreditCount: resolved.resetCreditCount,
        configSignature: resolved.configSignature,
      } satisfies SupervisorDriverAvailability,
    ] as const;
  });
  return Object.fromEntries(entries) as SupervisorAvailabilitySnapshot;
}

/**
 * Returns true ONLY on a genuine positive availability, auth, quota-reset, or launch-config
 * transition for one of the three supervisor drivers. Unrelated provider or settings noise returns false.
 */
export function hasSupervisorAvailabilityImproved(
  previous: SupervisorAvailabilitySnapshot,
  next: SupervisorAvailabilitySnapshot,
): boolean {
  for (const driver of SUPERVISOR_CHAIN_DRIVERS) {
    const prev = previous[driver];
    const curr = next[driver];
    if (!curr.enabled) continue;
    if (!prev.enabled) return true;
    if (prev.instanceId !== curr.instanceId && curr.available) return true;
    if (!prev.installed && curr.installed) return true;
    if (!prev.available && curr.available) return true;
    if (prev.status !== "ready" && curr.status === "ready") return true;
    if (prev.authStatus !== "authenticated" && curr.authStatus === "authenticated") return true;
    if (curr.installed && !prev.hasTargetModel && curr.hasTargetModel) return true;
    if (prev.quotaBlocked && !curr.quotaBlocked) return true;
    if (prev.quotaBlocked && curr.resetCreditCount > prev.resetCreditCount) return true;
    if (prev.configSignature !== curr.configSignature) return true;
  }
  return false;
}

export const startStableUpdateSupervisor = Effect.fn("StableUpdateSupervisor.start")(function* (
  options: StableUpdateSupervisorStartOptions,
): Effect.fn.Return<StableUpdateSupervisor, StableUpdateSupervisorError, Scope.Scope> {
  const reconcileLock = yield* Semaphore.make(1);
  const repairRevocationLock = yield* Semaphore.make(1);
  const authorizationTtlMs = options.authorizationTtlMs ?? DEFAULT_AUTHORIZATION_TTL_MS;
  const liveLaunches = yield* Ref.make(new Map<string, LiveLaunchRecord>());
  const pendingOutageUpdates = yield* Ref.make(new Set<string>());

  const resolveInstanceIdForStep = (step: StableUpdateSupervisorModelStep) =>
    options.resolveInstanceId !== undefined
      ? options.resolveInstanceId(step.driver)
      : Effect.succeed(defaultInstanceIdForDriver(ProviderDriverKind.make(step.driver)));

  const interruptLiveToken = Effect.fn("StableUpdateSupervisor.interruptLiveToken")(function* (
    updateId: string,
    explicitToken?: string,
  ) {
    const tracked = yield* Ref.modify(liveLaunches, (current) => {
      const existing = current.get(updateId);
      if (existing === undefined) return [undefined, current] as const;
      const next = new Map(current);
      next.delete(updateId);
      return [existing, next] as const;
    });
    const tokenToInterrupt = explicitToken ?? tracked?.rawToken;
    if (tokenToInterrupt !== undefined) {
      yield* options.provider.interrupt(tokenToInterrupt).pipe(Effect.ignore);
    }
  });

  // Clean up any in-flight provider launch handles when this server scope exits, without
  // mutating durable SQLite status so a restarted server can reacquire active/pending audits.
  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      const active = yield* Ref.getAndSet(liveLaunches, new Map());
      for (const record of active.values()) {
        yield* options.provider.interrupt(record.rawToken).pipe(Effect.ignore);
      }
    }),
  );

  const replayPendingSettlement = Effect.fn("StableUpdateSupervisor.replayPendingSettlement")(
    function* (audit: Audit.StoredSupervisorAudit): Effect.fn.Return<Audit.StoredSupervisorAudit> {
      const settlement = audit.pendingSettlement;
      if (settlement === null) return audit;
      const syncResult = yield* options.orchestrator
        .syncStableUpdateAuditRun({
          threadId: audit.threadId,
          driver: ProviderDriverKind.make(settlement.driver),
          modelSelection: settlement.modelSelection,
          action: {
            kind: "settle",
            ...(settlement.runId === null ? {} : { runId: settlement.runId }),
            status: settlement.status,
            summaryText: settlement.summaryText,
          },
        })
        .pipe(Effect.result);
      if (syncResult._tag === "Failure") {
        return audit;
      }
      const nowIso = DateTime.formatIso(yield* DateTime.now);
      yield* Audit.clearPendingSettlement(options.sql, {
        updateId: audit.updateId,
        expectedSettlement: settlement,
        nowIso,
      }).pipe(Effect.ignore);
      const refreshed = yield* Audit.readAudit(options.sql, audit.updateId).pipe(
        Effect.orElseSucceed(() => undefined),
      );
      return refreshed ?? { ...audit, pendingSettlement: null };
    },
  );

  const checkThreadStopped = Effect.fn("StableUpdateSupervisor.checkThreadStopped")(function* (
    audit: Audit.StoredSupervisorAudit,
  ): Effect.fn.Return<"active" | "stopped" | "unknown"> {
    const projectionResult = yield* options.orchestrator
      .getThreadProjection(audit.threadId)
      .pipe(Effect.result);
    if (projectionResult._tag === "Failure") {
      // Fail closed whenever Stop state cannot be verified.
      return "unknown";
    }
    const { runs, turnItems } = projectionResult.success;
    if (
      turnItems.some(
        (item) =>
          item.type === "run_interrupt_request" &&
          (audit.activeRunId === null || item.runId === audit.activeRunId),
      )
    ) {
      return "stopped";
    }
    if (audit.activeRunId !== null) {
      const activeRun = runs.find((candidate) => candidate.id === audit.activeRunId);
      if (
        activeRun !== undefined &&
        activeRun.status === "interrupted" &&
        turnItems.some(
          (item) => item.type === "run_interrupt_request" || item.type === "run_interrupt_result",
        )
      ) {
        return "stopped";
      }
    }
    return "active";
  });

  const markAuditStoppedUnlocked = Effect.fn("StableUpdateSupervisor.markAuditStoppedUnlocked")(
    function* (audit: Audit.StoredSupervisorAudit) {
      const nowIso = DateTime.formatIso(yield* DateTime.now);
      const step =
        STABLE_UPDATE_SUPERVISOR_MODEL_CHAIN[audit.modelIndex] ??
        STABLE_UPDATE_SUPERVISOR_MODEL_CHAIN[0]!;
      const instanceId = yield* resolveInstanceIdForStep(step);
      const transitioned = yield* Audit.transitionAuditStopped(options.sql, {
        updateId: audit.updateId,
        nowIso,
        buildPendingSettlement: (current) => ({
          runId: current.activeRunId,
          driver: step.driver,
          modelSelection: modelStepToOrchestratorSelection(step, instanceId),
          status: "interrupted",
          summaryText: formatAuditSummary({
            updateId: current.updateId,
            status: "stopped",
            hosts: current.hosts,
            findings: current.findings,
          }),
        }),
      });
      yield* interruptLiveToken(audit.updateId);
      yield* Ref.update(pendingOutageUpdates, (current) => {
        if (!current.has(audit.updateId)) return current;
        const next = new Set(current);
        next.delete(audit.updateId);
        return next;
      });
      return transitioned ?? audit;
    },
  );

  const markAuditStopped = Effect.fn("StableUpdateSupervisor.markAuditStopped")(function* (
    audit: Audit.StoredSupervisorAudit,
  ) {
    const stoppedAudit = yield* repairRevocationLock.withPermit(markAuditStoppedUnlocked(audit));
    return yield* replayPendingSettlement(stoppedAudit);
  });

  const handleThreadStopped: StableUpdateSupervisor["handleThreadStopped"] = Effect.fn(
    "StableUpdateSupervisor.handleThreadStopped",
  )(function* (threadId: ThreadId) {
    const audit = yield* Audit.readAuditByThreadId(options.sql, threadId);
    if (audit === undefined) return;
    if (audit.status === "stopped") {
      yield* replayPendingSettlement(audit);
      return;
    }
    const stopState = yield* checkThreadStopped(audit);
    if (stopState === "stopped") {
      yield* markAuditStopped(audit);
    }
  });

  const stopAudit: StableUpdateSupervisor["stopAudit"] = Effect.fn(
    "StableUpdateSupervisor.stopAudit",
  )(function* (updateId: string) {
    const audit = yield* Audit.readAudit(options.sql, updateId);
    if (audit === undefined) {
      return { kind: "not-found" as const };
    }
    if (audit.status === "reviewed") {
      const report = yield* Audit.buildAuditReport(options.sql, updateId);
      if (report === undefined) return { kind: "not-found" as const };
      return { kind: "already-reviewed" as const, report };
    }
    if (audit.status === "stopped") {
      yield* replayPendingSettlement(audit);
      const report = yield* Audit.buildAuditReport(options.sql, updateId);
      if (report === undefined) return { kind: "not-found" as const };
      return { kind: "stopped" as const, report };
    }
    const stoppedAudit = yield* markAuditStopped(audit);
    const interruptRunId = stoppedAudit.activeRunId ?? audit.activeRunId;
    if (interruptRunId !== null) {
      yield* options.orchestrator
        .dispatch({
          type: "run.interrupt",
          commandId: CommandId.make(
            `stable-update-supervisor:stop:${audit.updateId}:${interruptRunId}`,
          ),
          threadId: audit.threadId,
          runId: interruptRunId,
          reason: "User stopped stable update supervisor review",
        })
        .pipe(Effect.ignore);
    }
    const report = yield* Audit.buildAuditReport(options.sql, updateId);
    if (report === undefined) return { kind: "not-found" as const };
    return { kind: "stopped" as const, report };
  });

  const verifyAuditNotStopped = Effect.fn("StableUpdateSupervisor.verifyAuditNotStopped")(
    function* (
      audit: Audit.StoredSupervisorAudit,
      verifyOptions?: { readonly alreadyHoldingRepairLock?: boolean },
    ) {
      if (audit.status === "stopped") return false;
      const stopState = yield* checkThreadStopped(audit);
      if (stopState === "active") return true;
      if (stopState === "stopped") {
        if (verifyOptions?.alreadyHoldingRepairLock === true) {
          const stoppedAudit = yield* markAuditStoppedUnlocked(audit);
          yield* replayPendingSettlement(stoppedAudit);
        } else {
          yield* markAuditStopped(audit);
        }
        return false;
      }
      // Fail closed without mutating durable status when Stop state is unknown.
      return false;
    },
  );

  const observeHosts = Effect.fn("StableUpdateSupervisor.observeHosts")(function* (
    audit: Audit.StoredSupervisorAudit,
  ) {
    const localInventory = yield* options.localRecovery
      .read({ environmentId: options.environmentId, updateId: audit.updateId })
      .pipe(Effect.option);
    const peerData: SupervisorPeerHostEvidence | undefined =
      options.peer === undefined
        ? undefined
        : yield* options.peer.read(audit.updateId).pipe(Effect.orElseSucceed(() => undefined));

    const nextHostEvidence: Record<string, Audit.HostEvidenceTracking> = { ...audit.hostEvidence };

    const existingLocal = audit.hosts.find((host) => host.environmentId === options.environmentId);
    const localHasInstallation = existingLocal?.installation !== undefined;
    const localRevision = existingLocal?.revision ?? audit.revision;
    const localInstallation = existingLocal?.installation;
    const prevLocalTracking = nextHostEvidence[options.environmentId] ?? {
      observedGeneration: 0,
      reviewedGeneration: existingLocal?.review === "reviewed" ? 1 : 0,
    };
    let localObservedGen = prevLocalTracking.observedGeneration;
    let localDigest = prevLocalTracking.digest;
    if (localHasInstallation) {
      const nextLocalDigest = digestObservation({
        revision: localRevision,
        installation: localInstallation,
        inventory: Option.getOrUndefined(localInventory),
      });
      if (
        localObservedGen === 0 ||
        (localDigest !== undefined && localDigest !== nextLocalDigest)
      ) {
        localObservedGen += 1;
      }
      localDigest = nextLocalDigest;
    }
    nextHostEvidence[options.environmentId] = {
      observedGeneration: localObservedGen,
      reviewedGeneration: prevLocalTracking.reviewedGeneration,
      ...(localDigest === undefined ? {} : { digest: localDigest }),
    };

    const localHostStatus: StableUpdateSupervisorHostStatus = {
      environmentId: options.environmentId,
      ...(localHasInstallation ? { revision: localRevision, installation: localInstallation } : {}),
      review:
        localObservedGen > 0 && prevLocalTracking.reviewedGeneration >= localObservedGen
          ? "reviewed"
          : "pending",
    };
    const hostStatusUpdates: Array<StableUpdateSupervisorHostStatus> = [localHostStatus];
    const observations: Array<SupervisorHostObservation> = [
      {
        ...localHostStatus,
        ...(localHasInstallation && Option.isSome(localInventory)
          ? { inventory: localInventory.value }
          : {}),
        findings: [],
      },
    ];

    if (options.peer !== undefined) {
      const peerEnvId = options.peer.environmentId;
      const existingPeer = audit.hosts.find((host) => host.environmentId === peerEnvId);
      const prevPeerTracking = nextHostEvidence[peerEnvId] ?? {
        observedGeneration: 0,
        reviewedGeneration: existingPeer?.review === "reviewed" ? 1 : 0,
      };
      let peerObservedGen = prevPeerTracking.observedGeneration;
      let peerDigest = prevPeerTracking.digest;
      if (peerData !== undefined) {
        const nextDigest = digestObservation({
          revision: peerData.revision,
          installation: peerData.installation,
          inventory: peerData.inventory,
          findings: peerData.findings,
        });
        if (peerObservedGen === 0 || (peerDigest !== undefined && peerDigest !== nextDigest)) {
          peerObservedGen += 1;
        }
        peerDigest = nextDigest;
      }
      nextHostEvidence[peerEnvId] = {
        observedGeneration: peerObservedGen,
        reviewedGeneration: prevPeerTracking.reviewedGeneration,
        ...(peerDigest === undefined ? {} : { digest: peerDigest }),
      };

      const peerInstallation = peerData?.installation ?? existingPeer?.installation;
      const peerStatus: StableUpdateSupervisorHostStatus = {
        environmentId: peerEnvId,
        ...(peerData?.revision !== undefined
          ? { revision: peerData.revision }
          : existingPeer?.revision !== undefined
            ? { revision: existingPeer.revision }
            : {}),
        ...(peerInstallation === undefined ? {} : { installation: peerInstallation }),
        review:
          peerObservedGen > 0 && prevPeerTracking.reviewedGeneration >= peerObservedGen
            ? "reviewed"
            : "pending",
      };
      hostStatusUpdates.push(peerStatus);
      observations.push({
        ...peerStatus,
        ...(peerData === undefined
          ? {}
          : {
              inventory: peerData.inventory,
              findings: peerData.findings,
              rawLog: peerData.rawLog,
            }),
      });
    }

    const mergedHosts = updateHostStatusList(audit.hosts, hostStatusUpdates);
    const deliveredEvidence: Record<string, number> = {};
    for (const [envId, tracking] of Object.entries(nextHostEvidence)) {
      deliveredEvidence[envId] = tracking.observedGeneration;
    }
    return {
      hosts: mergedHosts,
      hostEvidence: nextHostEvidence as Audit.HostEvidenceMap,
      deliveredEvidence: deliveredEvidence as Audit.DeliveredEvidenceMap,
      observations,
      peerObserved: peerData !== undefined,
    } as const;
  });

  const refreshAndBuildEvidence = Effect.fn("StableUpdateSupervisor.refreshAndBuildEvidence")(
    function* (
      updateId: string,
      attemptId?: string,
    ): Effect.fn.Return<
      StableUpdateSupervisorEvidenceBundle,
      Audit.StableUpdateAuditPersistenceError
    > {
      const audit = yield* Audit.readAudit(options.sql, updateId);
      if (audit === undefined) {
        return yield* new Audit.StableUpdateAuditPersistenceError({
          operation: "inspect-missing-audit",
          cause: `No audit record exists for ${updateId}`,
        });
      }
      const { hosts, hostEvidence, deliveredEvidence, observations } = yield* observeHosts(audit);
      const nowIso = DateTime.formatIso(yield* DateTime.now);
      if (
        !sameHostStatusList(hosts, audit.hosts) ||
        !sameHostEvidenceMap(hostEvidence, audit.hostEvidence)
      ) {
        // Generation-guarded host-only write: never overwrites lifecycle status, Stop, or attempt.
        yield* Audit.updateAuditHostObservations(options.sql, {
          updateId: audit.updateId,
          expectedGeneration: audit.generation,
          hosts,
          hostEvidence,
          nowIso,
        });
      }
      if (attemptId !== undefined) {
        yield* Audit.recordAttemptDeliveredEvidence(options.sql, {
          attemptId,
          deliveredEvidence,
        }).pipe(Effect.ignore);
      }
      const latestAudit = (yield* Audit.readAudit(options.sql, updateId)) ?? audit;
      const priorActions = yield* Audit.listActions(options.sql, updateId);
      return buildMinimalSupervisorEvidence({
        updateId: latestAudit.updateId,
        installation: latestAudit.installation,
        revision: latestAudit.revision,
        attemptedRevision: latestAudit.attemptedRevision,
        previousRevision: latestAudit.previousRevision,
        hosts: observations,
        priorActions,
        findings: latestAudit.findings,
      });
    },
  );

  const mcp = makeSupervisorMcpSurface({
    sql: options.sql,
    environmentId: options.environmentId,
    localRecovery: options.localRecovery,
    ...(options.peer === undefined ? {} : { peer: options.peer }),
    ...(options.investigations === undefined ? {} : { investigations: options.investigations }),
    repairRevocationLock,
    verifyAuditNotStopped,
    refreshAndBuildEvidence,
  });

  const ensureAuditForJournal = Effect.fn("StableUpdateSupervisor.ensureAuditForJournal")(
    function* (journal: TerminalInstallerJournal) {
      const existing = yield* Audit.readAudit(options.sql, journal.updateId);
      if (existing !== undefined) {
        // If this audit was created earlier from a laptop-only receipt, merge the local journal
        // into the exact same durable audit identity without creating a duplicate audit thread.
        const existingLocal = existing.hosts.find(
          (host) => host.environmentId === options.environmentId,
        );
        if (existingLocal?.installation === undefined) {
          const nowIso = DateTime.formatIso(yield* DateTime.now);
          const mergedHosts = updateHostStatusList(existing.hosts, [
            {
              environmentId: options.environmentId,
              revision: journal.revision,
              installation: journal.installation,
              review: "pending",
            },
          ]);
          const prevTracking = existing.hostEvidence[options.environmentId] ?? {
            observedGeneration: 0,
            reviewedGeneration: 0,
          };
          const mergedEvidence: Audit.HostEvidenceMap = {
            ...existing.hostEvidence,
            [options.environmentId]: {
              observedGeneration: Math.max(1, prevTracking.observedGeneration + 1),
              reviewedGeneration: prevTracking.reviewedGeneration,
            },
          };
          const updated = yield* Audit.updateAuditHostObservations(options.sql, {
            updateId: existing.updateId,
            expectedGeneration: existing.generation,
            hosts: mergedHosts,
            hostEvidence: mergedEvidence,
            nowIso,
          });
          return updated ?? existing;
        }
        return existing;
      }
      const threadId = makeStableUpdateAuditThreadId(journal.updateId);
      const firstModel = STABLE_UPDATE_SUPERVISOR_MODEL_CHAIN[0]!;
      const firstInstanceId = yield* resolveInstanceIdForStep(firstModel);
      yield* options.orchestrator
        .dispatch({
          type: "thread.create",
          commandId: CommandId.make(`stable-update-supervisor:create:${journal.updateId}`),
          threadId,
          projectId: options.projectId,
          title: `Stable update audit (${journal.updateId})`,
          modelSelection: modelStepToOrchestratorSelection(firstModel, firstInstanceId),
          runtimeMode: "approval-required",
          interactionMode: "plan",
          branch: null,
          worktreePath: null,
          createdBy: "system",
          creationSource: "server",
        })
        .pipe(
          Effect.catchTags({
            OrchestratorThreadAlreadyExistsError: () => Effect.void,
          }),
        );

      const nowIso = DateTime.formatIso(yield* DateTime.now);
      const initialHosts: Array<StableUpdateSupervisorHostStatus> = [
        {
          environmentId: options.environmentId,
          revision: journal.revision,
          installation: journal.installation,
          review: "pending",
        },
        ...(options.peer === undefined
          ? []
          : [
              {
                environmentId: options.peer.environmentId,
                review: "pending" as const,
              },
            ]),
      ];
      const initialHostEvidence: Record<string, Audit.HostEvidenceTracking> = {
        [options.environmentId]: { observedGeneration: 1, reviewedGeneration: 0 },
        ...(options.peer === undefined
          ? {}
          : { [options.peer.environmentId]: { observedGeneration: 0, reviewedGeneration: 0 } }),
      };
      return yield* Audit.insertAuditIfAbsent(options.sql, {
        updateId: journal.updateId,
        threadId,
        activeRunId: null,
        status: "active",
        installation: journal.installation,
        revision: journal.revision,
        attemptedRevision: journal.attemptedRevision,
        previousRevision: journal.previousRevision,
        modelIndex: 0,
        activeAttemptId: null,
        generation: 1,
        hosts: initialHosts,
        hostEvidence: initialHostEvidence,
        findings: [],
        pendingSettlement: null,
        createdAt: nowIso,
        updatedAt: nowIso,
      });
    },
  );

  const ensureAuditForPeerReceipt = Effect.fn("StableUpdateSupervisor.ensureAuditForPeerReceipt")(
    function* (descriptor: SupervisorPeerAuditDescriptor) {
      if (options.peer === undefined) return undefined;
      const existing = yield* Audit.readAudit(options.sql, descriptor.updateId);
      if (existing !== undefined) {
        return existing;
      }
      const threadId = makeStableUpdateAuditThreadId(descriptor.updateId);
      const firstModel = STABLE_UPDATE_SUPERVISOR_MODEL_CHAIN[0]!;
      const firstInstanceId = yield* resolveInstanceIdForStep(firstModel);
      yield* options.orchestrator
        .dispatch({
          type: "thread.create",
          commandId: CommandId.make(`stable-update-supervisor:create:${descriptor.updateId}`),
          threadId,
          projectId: options.projectId,
          title: `Stable update audit (${descriptor.updateId})`,
          modelSelection: modelStepToOrchestratorSelection(firstModel, firstInstanceId),
          runtimeMode: "approval-required",
          interactionMode: "plan",
          branch: null,
          worktreePath: null,
          createdBy: "system",
          creationSource: "server",
        })
        .pipe(
          Effect.catchTags({
            OrchestratorThreadAlreadyExistsError: () => Effect.void,
          }),
        );

      const nowIso = DateTime.formatIso(yield* DateTime.now);
      const initialHosts: Array<StableUpdateSupervisorHostStatus> = [
        {
          environmentId: options.environmentId,
          review: "pending",
        },
        {
          environmentId: options.peer.environmentId,
          revision: descriptor.revision,
          installation: descriptor.installation,
          review: "pending",
        },
      ];
      const initialHostEvidence: Record<string, Audit.HostEvidenceTracking> = {
        [options.environmentId]: { observedGeneration: 0, reviewedGeneration: 0 },
        [options.peer.environmentId]: { observedGeneration: 0, reviewedGeneration: 0 },
      };
      return yield* Audit.insertAuditIfAbsent(options.sql, {
        updateId: descriptor.updateId,
        threadId,
        activeRunId: null,
        status: "active",
        installation: descriptor.installation,
        revision: descriptor.revision,
        attemptedRevision: descriptor.attemptedRevision,
        previousRevision: descriptor.previousRevision,
        modelIndex: 0,
        activeAttemptId: null,
        generation: 1,
        hosts: initialHosts,
        hostEvidence: initialHostEvidence,
        findings: [],
        pendingSettlement: null,
        createdAt: nowIso,
        updatedAt: nowIso,
      });
    },
  );

  const reconcileSingleAudit = Effect.fn("StableUpdateSupervisor.reconcileSingleAudit")(function* (
    initialAudit: Audit.StoredSupervisorAudit,
  ) {
    let audit = yield* replayPendingSettlement(initialAudit);
    if (audit.status === "stopped") {
      return;
    }

    // Always honor user Stop before doing any other work.
    if (!(yield* verifyAuditNotStopped(audit))) {
      return;
    }

    const { hosts, hostEvidence, deliveredEvidence, observations } = yield* observeHosts(audit);
    const now = yield* DateTime.now;
    const nowIso = DateTime.formatIso(now);
    if (
      !sameHostStatusList(hosts, audit.hosts) ||
      !sameHostEvidenceMap(hostEvidence, audit.hostEvidence)
    ) {
      const updated = yield* Audit.updateAuditHostObservations(options.sql, {
        updateId: audit.updateId,
        expectedGeneration: audit.generation,
        hosts,
        hostEvidence,
        nowIso,
      });
      if (updated === undefined) {
        return;
      }
      audit = updated;
    }

    if (audit.status === "reviewed") {
      // Reopen only if an observed host still has newer unreviewed evidence.
      if (!hasUnreviewedObservedHost(audit)) return;
      const reopened = yield* Audit.transitionAuditReopen(options.sql, {
        updateId: audit.updateId,
        expectedGeneration: audit.generation,
        nowIso,
      });
      if (reopened === undefined) return;
      audit = reopened;
    }

    if (audit.status === "pending") {
      const exhaustedInThisCycle = (yield* Ref.get(pendingOutageUpdates)).has(audit.updateId);
      if (exhaustedInThisCycle) {
        return;
      }
      const reopened = yield* Audit.transitionAuditReopen(options.sql, {
        updateId: audit.updateId,
        expectedGeneration: audit.generation,
        nowIso,
      });
      if (reopened === undefined) return;
      audit = reopened;
    }

    // Verify any locally tracked launch is BOTH unexpired in SQLite AND still running in transport.
    const currentLive = (yield* Ref.get(liveLaunches)).get(audit.updateId);
    if (
      audit.activeAttemptId !== null &&
      currentLive !== undefined &&
      currentLive.attemptId === audit.activeAttemptId
    ) {
      const activeAuth = yield* Audit.readAuthorizationByAttemptId(
        options.sql,
        audit.activeAttemptId,
      );
      const authStillValid =
        activeAuth !== undefined && activeAuth.status === "active" && activeAuth.expiresAt > nowIso;
      const transportStillRunning =
        options.provider.isRunning === undefined
          ? true
          : yield* options.provider.isRunning(currentLive.rawToken);
      if (authStillValid && transportStillRunning) {
        return;
      }
      yield* interruptLiveToken(audit.updateId, currentLive.rawToken);
      yield* Audit.expireAuthorizationIfMatches(options.sql, {
        updateId: audit.updateId,
        attemptId: audit.activeAttemptId,
        nowIso,
      });
      audit = (yield* Audit.readAudit(options.sql, audit.updateId)) ?? audit;
      if (audit.status !== "active") return;
    }

    if (audit.modelIndex === 0 && options.onAuditChainStarted !== undefined) {
      yield* options.onAuditChainStarted(audit.updateId).pipe(Effect.ignore);
    }

    // Launch (or reacquire after restart / advance after failover) through the exact model chain.
    const priorActions = yield* Audit.listActions(options.sql, audit.updateId);
    const evidence = buildMinimalSupervisorEvidence({
      updateId: audit.updateId,
      installation: audit.installation,
      revision: audit.revision,
      attemptedRevision: audit.attemptedRevision,
      previousRevision: audit.previousRevision,
      hosts: observations,
      priorActions,
      findings: audit.findings,
    });

    for (
      let modelIndex = audit.modelIndex;
      modelIndex < STABLE_UPDATE_SUPERVISOR_MODEL_CHAIN.length;
      modelIndex += 1
    ) {
      const latestBeforeStart = yield* Audit.readAudit(options.sql, audit.updateId);
      if (latestBeforeStart === undefined || latestBeforeStart.status !== "active") {
        return;
      }
      audit = latestBeforeStart;
      if (!(yield* verifyAuditNotStopped(audit))) {
        return;
      }

      const selection = STABLE_UPDATE_SUPERVISOR_MODEL_CHAIN[modelIndex]!;
      const resolvedInstanceId = yield* resolveInstanceIdForStep(selection);
      const runId = yield* options.orchestrator.syncStableUpdateAuditRun({
        threadId: audit.threadId,
        driver: ProviderDriverKind.make(selection.driver),
        modelSelection: modelStepToOrchestratorSelection(selection, resolvedInstanceId),
        action: {
          kind: "start",
          promptText: buildAuditPromptBanner({
            updateId: audit.updateId,
            installation: audit.installation,
            revision: audit.revision,
            attemptedRevision: audit.attemptedRevision,
            selection,
          }),
        },
      });
      if (runId !== null && runId !== audit.activeRunId) {
        const updatedRun = yield* Audit.updateAuditActiveRun(options.sql, {
          updateId: audit.updateId,
          activeRunId: runId,
          expectedGeneration: audit.generation,
          nowIso: DateTime.formatIso(yield* DateTime.now),
        });
        if (updatedRun === undefined) {
          // A concurrent Stop (or status transition) occurred while starting the run: settle the
          // just-created run immediately so it never stays stranded as running.
          const latestAfterStart = yield* Audit.readAudit(options.sql, audit.updateId);
          if (latestAfterStart === undefined || latestAfterStart.status === "stopped") {
            yield* options.orchestrator
              .syncStableUpdateAuditRun({
                threadId: audit.threadId,
                driver: ProviderDriverKind.make(selection.driver),
                modelSelection: modelStepToOrchestratorSelection(selection, resolvedInstanceId),
                action: {
                  kind: "settle",
                  runId,
                  status: "interrupted",
                  summaryText: formatAuditSummary({
                    updateId: audit.updateId,
                    status: "stopped",
                    hosts: latestAfterStart?.hosts ?? audit.hosts,
                    findings: latestAfterStart?.findings ?? audit.findings,
                  }),
                },
              })
              .pipe(Effect.ignore);
          }
          return;
        }
        audit = updatedRun;
      }

      if (!(yield* verifyAuditNotStopped(audit))) {
        return;
      }

      const issuedNow = yield* DateTime.now;
      const issuedAt = DateTime.formatIso(issuedNow);
      const expiresAt = DateTime.formatIso(
        DateTime.addDuration(issuedNow, Duration.millis(authorizationTtlMs)),
      );
      const attemptId = Audit.generateSupervisorId("att");
      const rawToken = Audit.generateSupervisorToken();
      const tokenHash = Audit.hashSupervisorToken(rawToken);

      const issued = yield* Audit.issueExclusiveAuthorization(options.sql, {
        updateId: audit.updateId,
        threadId: audit.threadId,
        attemptId,
        tokenHash,
        modelIndex,
        driver: selection.driver,
        providerInstanceId: resolvedInstanceId,
        model: selection.model,
        deliveredEvidence,
        issuedAt,
        expiresAt,
      });
      if (!issued) {
        return;
      }

      yield* Ref.update(liveLaunches, (current) =>
        new Map(current).set(audit.updateId, { attemptId, rawToken }),
      );

      const launchExit = yield* options.provider
        .launch({
          threadId: audit.threadId,
          selection,
          instanceId: resolvedInstanceId,
          authorization: rawToken,
          evidence,
          nativeTools: [],
          mcpServers: [STABLE_UPDATE_SUPERVISOR_MCP_SERVER_NAME],
        })
        .pipe(Effect.exit);

      if (launchExit._tag === "Success") {
        // Re-check durable audit status in case Stop won concurrently during launch.
        const latestAfterLaunch = yield* Audit.readAudit(options.sql, audit.updateId);
        if (
          latestAfterLaunch === undefined ||
          latestAfterLaunch.status !== "active" ||
          latestAfterLaunch.activeAttemptId !== attemptId
        ) {
          yield* interruptLiveToken(audit.updateId, rawToken);
        }
        return;
      }

      // Launch failed synchronously (e.g. driver failed closed): revoke and rotate to next model.
      const failNowIso = DateTime.formatIso(yield* DateTime.now);
      yield* Audit.revokeActiveAuthorizations(options.sql, audit.updateId, failNowIso, "revoked");
      yield* interruptLiveToken(audit.updateId, rawToken);
      audit = (yield* Audit.readAudit(options.sql, audit.updateId)) ?? audit;
      if (audit.status !== "active") return;
    }

    // All three models failed to launch: keep installation operational and mark audit pending.
    const pendingNowIso = DateTime.formatIso(yield* DateTime.now);
    const fallbackModel = STABLE_UPDATE_SUPERVISOR_MODEL_CHAIN[0]!;
    const fallbackInstanceId = yield* resolveInstanceIdForStep(fallbackModel);
    yield* Ref.update(pendingOutageUpdates, (current) => new Set(current).add(audit.updateId));
    const pendingAudit = yield* Audit.transitionAuditPending(options.sql, {
      updateId: audit.updateId,
      nowIso: pendingNowIso,
      buildPendingSettlement: (current) => ({
        runId: current.activeRunId,
        driver: fallbackModel.driver,
        modelSelection: modelStepToOrchestratorSelection(fallbackModel, fallbackInstanceId),
        status: "waiting",
        summaryText: formatAuditSummary({
          updateId: current.updateId,
          status: "pending",
          hosts: current.hosts,
          findings: current.findings,
        }),
      }),
    });
    if (pendingAudit !== undefined) {
      if (options.onAuditEnteredPending !== undefined) {
        yield* options.onAuditEnteredPending(audit.updateId).pipe(Effect.ignore);
      }
      yield* replayPendingSettlement(pendingAudit);
    }
  });

  const reconcile: StableUpdateSupervisor["reconcile"] = reconcileLock
    .withPermit(
      Effect.gen(function* () {
        if (options.investigations?.reconcileInterrupted !== undefined) {
          yield* options.investigations.reconcileInterrupted(options.sql).pipe(Effect.ignore);
        }
        const journals = yield* Effect.promise(() =>
          discoverTerminalInstallerJournals(options.baseDir),
        );
        for (const journal of journals) {
          yield* ensureAuditForJournal(journal);
        }
        if (options.peer?.listAvailableUpdates !== undefined) {
          const peerDescriptors = yield* options.peer.listAvailableUpdates.pipe(
            Effect.orElseSucceed((): ReadonlyArray<SupervisorPeerAuditDescriptor> => []),
          );
          for (const descriptor of peerDescriptors) {
            yield* ensureAuditForPeerReceipt(descriptor);
          }
        }
        const audits = yield* Audit.listAudits(options.sql);
        for (const audit of audits) {
          yield* reconcileSingleAudit(audit);
        }
      }),
    )
    .pipe(Effect.withSpan("StableUpdateSupervisor.reconcile"));

  const providerResult: StableUpdateSupervisor["providerResult"] = Effect.fn(
    "StableUpdateSupervisor.providerResult",
  )(function* (input) {
    return yield* reconcileLock.withPermit(
      Effect.gen(function* () {
        const nowIso = DateTime.formatIso(yield* DateTime.now);
        const auth = yield* Audit.readAuthorizationByToken(options.sql, input.authorization);
        if (auth === undefined) {
          return false;
        }
        if (auth.status !== "active" || auth.expiresAt <= nowIso) {
          // Clear any matching stale live launch so expired/late results cannot strand reconciliation.
          const staleLive = (yield* Ref.get(liveLaunches)).get(auth.updateId);
          if (
            staleLive !== undefined &&
            (staleLive.rawToken === input.authorization || staleLive.attemptId === auth.attemptId)
          ) {
            yield* Ref.update(liveLaunches, (current) => {
              const next = new Map(current);
              next.delete(auth.updateId);
              return next;
            });
            if (auth.status === "active" && auth.expiresAt <= nowIso) {
              yield* Audit.expireAuthorizationIfMatches(options.sql, {
                updateId: auth.updateId,
                attemptId: auth.attemptId,
                nowIso,
              }).pipe(Effect.ignore);
            }
          }
          return false;
        }
        const audit = yield* Audit.readAudit(options.sql, auth.updateId);
        if (
          audit === undefined ||
          audit.status !== "active" ||
          audit.activeAttemptId !== auth.attemptId
        ) {
          return false;
        }
        if (!(yield* verifyAuditNotStopped(audit))) {
          return false;
        }

        if (input.result.kind === "unavailable") {
          const nextModelIndex = auth.modelIndex + 1;
          yield* interruptLiveToken(audit.updateId, input.authorization);
          if (nextModelIndex < STABLE_UPDATE_SUPERVISOR_MODEL_CHAIN.length) {
            return yield* Audit.transitionAuditFailover(options.sql, {
              updateId: audit.updateId,
              expectedAttemptId: auth.attemptId,
              nextModelIndex,
              nowIso,
            });
          }
          const step = STABLE_UPDATE_SUPERVISOR_MODEL_CHAIN[0]!;
          const fallbackInstanceId = yield* resolveInstanceIdForStep(step);
          yield* Ref.update(pendingOutageUpdates, (current) =>
            new Set(current).add(audit.updateId),
          );
          const pendingAudit = yield* Audit.transitionAuditPending(options.sql, {
            updateId: audit.updateId,
            expectedAttemptId: auth.attemptId,
            nowIso,
            buildPendingSettlement: (current) => ({
              runId: current.activeRunId,
              driver: step.driver,
              modelSelection: modelStepToOrchestratorSelection(step, fallbackInstanceId),
              status: "waiting",
              summaryText: formatAuditSummary({
                updateId: current.updateId,
                status: "pending",
                hosts: current.hosts,
                findings: current.findings,
              }),
            }),
          });
          if (pendingAudit === undefined) return false;
          if (options.onAuditEnteredPending !== undefined) {
            yield* options.onAuditEnteredPending(audit.updateId).pipe(Effect.ignore);
          }
          yield* replayPendingSettlement(pendingAudit);
          return true;
        }

        // Result is `reviewed`: atomically transition audit, mark ONLY covered hosts reviewed,
        // and persist settlement request so restart can replay if visible run settlement fails.
        const sanitizedFindings = sanitizeSupervisorFindings(input.result.findings);
        const step =
          STABLE_UPDATE_SUPERVISOR_MODEL_CHAIN[auth.modelIndex] ??
          STABLE_UPDATE_SUPERVISOR_MODEL_CHAIN[0]!;
        const transitioned = yield* Audit.transitionAuditReviewed(options.sql, {
          updateId: audit.updateId,
          expectedAttemptId: auth.attemptId,
          localEnvironmentId: options.environmentId,
          mergeFindings: (existing) =>
            sanitizeSupervisorFindings([...existing, ...sanitizedFindings]),
          nowIso,
          buildPendingSettlement: (current, reviewedHosts, mergedFindings) => ({
            runId: current.activeRunId,
            driver: step.driver,
            modelSelection: modelStepToOrchestratorSelection(step, auth.providerInstanceId),
            status: "completed",
            summaryText: formatAuditSummary({
              updateId: current.updateId,
              status: "reviewed",
              hosts: reviewedHosts,
              findings: mergedFindings,
            }),
          }),
        });
        if (transitioned === undefined) {
          return false;
        }
        yield* Ref.update(liveLaunches, (current) => {
          if (!current.has(audit.updateId)) return current;
          const next = new Map(current);
          next.delete(audit.updateId);
          return next;
        });
        yield* replayPendingSettlement(transitioned.audit);
        return true;
      }),
    );
  });

  const report: StableUpdateSupervisor["report"] = (updateId) =>
    Audit.buildAuditReport(options.sql, updateId);

  const notifyModelsAvailable: StableUpdateSupervisor["notifyModelsAvailable"] = Effect.gen(
    function* () {
      yield* Ref.set(pendingOutageUpdates, new Set());
      yield* reconcile;
    },
  );

  const claimedPeerRepairsRef = yield* Ref.make<ReadonlySet<string>>(new Set());

  const confirmPeerRepairGrant: StableUpdateSupervisor["confirmPeerRepairGrant"] = Effect.fn(
    "StableUpdateSupervisor.confirmPeerRepairGrant",
  )(function* (input) {
    return yield* repairRevocationLock.withPermit(
      Effect.gen(function* () {
        const audit = yield* Audit.readAudit(options.sql, input.updateId).pipe(
          Effect.orElseSucceed(() => undefined),
        );
        if (
          audit === undefined ||
          audit.status !== "active" ||
          audit.activeAttemptId !== input.attemptId
        ) {
          return { authorized: false, reason: "audit_inactive_or_rotated" };
        }
        const notStopped = yield* verifyAuditNotStopped(audit, {
          alreadyHoldingRepairLock: true,
        }).pipe(Effect.orElseSucceed(() => false));
        if (!notStopped) {
          return { authorized: false, reason: "audit_stopped" };
        }
        const auth = yield* Audit.readAuthorizationByAttemptId(options.sql, input.attemptId).pipe(
          Effect.orElseSucceed(() => undefined),
        );
        const nowIso = DateTime.formatIso(yield* DateTime.now);
        if (
          auth === undefined ||
          auth.updateId !== input.updateId ||
          auth.status !== "active" ||
          auth.expiresAt <= nowIso
        ) {
          return { authorized: false, reason: "authorization_expired_or_revoked" };
        }
        const actions = yield* Audit.listActions(options.sql, input.updateId).pipe(
          Effect.orElseSucceed(() => []),
        );
        const matchingAction = actions.find(
          (action) =>
            action.requestId === input.requestId &&
            action.target.environmentId === input.environmentId &&
            action.target.threadId === input.threadId &&
            action.target.originalRunId === input.originalRunId,
        );
        if (matchingAction === undefined) {
          return { authorized: false, reason: "repair_target_unreserved" };
        }
        if (matchingAction.outcome === "applied") {
          return { authorized: false, reason: "repair_already_applied" };
        }
        const claimKey = `${input.updateId}:${input.requestId}`;
        const claimed = yield* Ref.get(claimedPeerRepairsRef);
        if (claimed.has(claimKey)) {
          return { authorized: false, reason: "repair_grant_already_claimed" };
        }
        yield* Ref.update(claimedPeerRepairsRef, (current) => new Set(current).add(claimKey));
        return { authorized: true };
      }),
    );
  });

  const notifyPeerReturned: StableUpdateSupervisor["notifyPeerReturned"] = reconcile;

  // Optional filesystem watch so journals written AFTER server boot trigger reconciliation.
  if (options.watchAttemptsDir === true) {
    const runFork = Effect.runForkWith(yield* Effect.context<never>());
    const { attemptsDir } = stableUpdatePaths(options.baseDir);
    yield* Effect.promise(() => NodeFSP.mkdir(attemptsDir, { recursive: true })).pipe(
      Effect.ignore,
    );
    const existingEntries = yield* Effect.promise(() =>
      NodeFSP.readdir(attemptsDir).catch(() => [] as ReadonlyArray<string>),
    );
    const watchers = yield* Effect.sync(() =>
      attachAttemptWatchers(attemptsDir, existingEntries, () => {
        runFork(reconcile.pipe(Effect.ignore));
      }),
    );
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        for (const watcher of watchers) {
          try {
            watcher.close();
          } catch {}
        }
      }),
    );
  }

  return {
    reconcile,
    report,
    providerResult,
    handleThreadStopped,
    stopAudit,
    mcp,
    notifyPeerReturned,
    notifyModelsAvailable,
    confirmPeerRepairGrant,
  };
});

/**
 * Production server wiring for the Vigilia stable-update supervisor.
 * Activates ONLY when explicitly running in Vigilia stable role (`MESURA_STABLE_UPDATE_ROLE=vigilia`)
 * outside desktop mode — never guesses hostnames and never silently activates in dev/lab.
 */
export const layerStableUpdateSupervisor = Layer.effectDiscard(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const env = yield* HostProcess.Environment;
    if (config.mode === "desktop" || env[STABLE_UPDATE_ROLE_ENV]?.trim() !== "vigilia") {
      return;
    }

    const startup = yield* ServerRuntimeStartup.ServerRuntimeStartup;
    const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
    const sql = yield* SqlClient.SqlClient;
    const projects = yield* ProjectService.ProjectService;
    const serverSettings = yield* ServerSettings.ServerSettingsService;
    const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
    const antigravityInstallation = yield* AntigravityInstallation.AntigravityInstallation;
    const digest = yield* Digest.Digest;
    const random = yield* SecureRandom.SecureRandom;
    const peerBridge = yield* Effect.serviceOption(StableUpdateSupervisorPeerBridge);
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const platform = yield* HostProcess.Platform;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

    yield* startup.awaitCommandReady.pipe(
      Effect.andThen(
        Effect.gen(function* () {
          const environmentId = yield* serverEnvironment.getEnvironmentId;
          const supervisorWorkspace = path.join(
            config.stateDir,
            "stable-update-supervisor-workspace",
          );
          yield* fs.makeDirectory(supervisorWorkspace, { recursive: true }).pipe(Effect.ignore);
          yield* projects
            .bootstrap({
              commandId: SUPERVISOR_PROJECT_CREATE_COMMAND_ID,
              projectId: STABLE_UPDATE_SUPERVISOR_PROJECT_ID,
              title: "Stable updates",
              workspaceRoot: supervisorWorkspace,
            })
            .pipe(Effect.ignore);

          // Late-bound reference so the loopback MCP HTTP server and constrained provider runner
          // delegate cleanly to the supervisor created immediately below.
          let liveSupervisor: StableUpdateSupervisor | undefined;

          const mcpBridge: SupervisorMcpSurface = {
            listTools: (authorization) =>
              liveSupervisor === undefined
                ? Effect.fail(
                    new Audit.StableUpdateAuditPersistenceError({
                      operation: "supervisor-not-ready",
                      cause: "Supervisor not yet initialized",
                    }),
                  )
                : liveSupervisor.mcp.listTools(authorization),
            callTool: (input) =>
              liveSupervisor === undefined
                ? Effect.fail(
                    new Audit.StableUpdateAuditPersistenceError({
                      operation: "supervisor-not-ready",
                      cause: "Supervisor not yet initialized",
                    }),
                  )
                : liveSupervisor.mcp.callTool(input),
          };

          const mcpServer = yield* startSupervisorMcpHttpServer(mcpBridge);

          // Subscribe to settings before reading the initial snapshot so no change is missed.
          const settingsChangesStream = yield* serverSettings.subscribeChanges;
          const hostHome = env.HOME?.trim() || NodeOS.homedir();
          const trustedSourceRepository = env[STABLE_UPDATE_SOURCE_REPO_ENV]?.trim() || undefined;
          const sensitivePaths = [
            config.baseDir,
            ...(trustedSourceRepository ? [trustedSourceRepository] : []),
          ];

          const resolveSourceProfileDir = (
            driver: "codex" | "claudeAgent",
            configuredHomePath: string | undefined,
          ): string => {
            const configured = configuredHomePath?.trim() ?? "";
            if (configured.length > 0) {
              return NodePath.resolve(expandHomePath(configured, hostHome));
            }
            const envVar =
              driver === "codex"
                ? (env.CODEX_HOME?.trim() ?? "")
                : (env.CLAUDE_CONFIG_DIR?.trim() ?? "");
            if (envVar.length > 0) {
              return NodePath.resolve(envVar);
            }
            return NodePath.resolve(
              NodePath.join(hostHome, driver === "codex" ? ".codex" : ".claude"),
            );
          };

          const readLiveSettingsAndProviders = Effect.gen(function* () {
            const settings = yield* serverSettings.getSettings.pipe(
              Effect.orElseSucceed(() => null),
            );
            const providers = yield* providerRegistry.getProviders.pipe(
              Effect.orElseSucceed((): ReadonlyArray<ServerProvider> => []),
            );
            const nowMs = yield* Clock.currentTimeMillis;
            return { settings, providers, nowMs } as const;
          });

          const resolveInstanceId = (driver: StableUpdateSupervisorDriver) =>
            readLiveSettingsAndProviders.pipe(
              Effect.map(
                ({ settings, providers, nowMs }) =>
                  resolveConcreteSupervisorInstance(driver, settings, providers, nowMs).instanceId,
              ),
            );

          // Resolve fresh effective driver settings per attempt bound to the SAME concrete instance
          // selected by availability scoring.
          const resolveDriverSettings = Effect.gen(
            function* (): Effect.fn.Return<ResolvedSupervisorDriverSettings> {
              const { settings, providers, nowMs } = yield* readLiveSettingsAndProviders;
              const codexResolved = resolveConcreteSupervisorInstance(
                "codex",
                settings,
                providers,
                nowMs,
              );
              const claudeResolved = resolveConcreteSupervisorInstance(
                "claudeAgent",
                settings,
                providers,
                nowMs,
              );
              const antigravityResolved = resolveConcreteSupervisorInstance(
                "antigravity",
                settings,
                providers,
                nowMs,
              );

              const codexConfig = Option.getOrUndefined(
                decodeCodexSettings(codexResolved.settingsConfig),
              );
              const claudeConfig = Option.getOrUndefined(
                decodeClaudeSettings(claudeResolved.settingsConfig),
              );
              const antigravityConfig = Option.getOrUndefined(
                decodeAntigravitySettings(antigravityResolved.settingsConfig),
              );

              const antigravityDirs = yield* resolveAntigravityInstanceDirectories(
                config.stateDir,
                antigravityResolved.instanceId,
              ).pipe(
                Effect.provideService(Digest.Digest, digest),
                Effect.provideService(Path.Path, path),
                Effect.orElseSucceed(() => ({
                  profile: path.join(config.stateDir, "providers", "antigravity", "default"),
                  runtimeTemp: path.join(config.stateDir, "antigravity-tmp", "default"),
                })),
              );
              const antigravityAuth: AntigravityAuthConfig = {
                authMethod: antigravityConfig?.authMethod ?? "oauth-personal",
                apiKey: settingsSecretLiteral(antigravityConfig?.apiKey),
                gcpProject: antigravityConfig?.gcpProject ?? "",
                gcpLocation: antigravityConfig?.gcpLocation ?? "",
              };

              return {
                codex: {
                  instanceId: codexResolved.instanceId,
                  enabled: codexResolved.enabled,
                  ...(codexConfig?.binaryPath ? { binaryPath: codexConfig.binaryPath } : {}),
                  ...(codexConfig?.homePath ? { codexHome: codexConfig.homePath } : {}),
                  sourceProfileDir: resolveSourceProfileDir("codex", codexConfig?.homePath),
                  authEnv: {
                    ...(env.OPENAI_API_KEY ? { OPENAI_API_KEY: env.OPENAI_API_KEY } : {}),
                    ...(env.CODEX_API_KEY ? { CODEX_API_KEY: env.CODEX_API_KEY } : {}),
                  },
                  ...(codexConfig?.launchArgs
                    ? {
                        launchArgs: codexExecLaunchArgs(
                          resolveCodexLaunchArgs(codexConfig.launchArgs, env),
                        ),
                      }
                    : {}),
                },
                claudeAgent: {
                  instanceId: claudeResolved.instanceId,
                  enabled: claudeResolved.enabled,
                  ...(claudeConfig?.binaryPath ? { binaryPath: claudeConfig.binaryPath } : {}),
                  ...(claudeConfig?.homePath ? { claudeConfigDir: claudeConfig.homePath } : {}),
                  sourceProfileDir: resolveSourceProfileDir("claudeAgent", claudeConfig?.homePath),
                  authEnv: {
                    ...(env.ANTHROPIC_API_KEY ? { ANTHROPIC_API_KEY: env.ANTHROPIC_API_KEY } : {}),
                    ...(env.CLAUDE_CODE_OAUTH_TOKEN
                      ? { CLAUDE_CODE_OAUTH_TOKEN: env.CLAUDE_CODE_OAUTH_TOKEN }
                      : {}),
                  },
                  hasManagedMcpConfig: hasClaudeManagedMcpConfig().pipe(
                    Effect.provideService(FileSystem.FileSystem, fs),
                    Effect.provideService(HostProcess.Platform, platform),
                  ),
                },
                antigravity: {
                  instanceId: antigravityResolved.instanceId,
                  enabled: antigravityResolved.enabled,
                  profileDirectory: antigravityDirs.profile,
                  makeRuntime: makeAntigravitySupervisorRuntimeFactory({
                    instanceId: antigravityResolved.instanceId,
                    installation: antigravityInstallation,
                    spawner,
                    fs,
                    path,
                    random,
                    platform,
                    ...(antigravityConfig?.binaryPath
                      ? { binaryPath: antigravityConfig.binaryPath }
                      : {}),
                    auth: antigravityAuth,
                    baseEnv: env,
                  }),
                },
              };
            },
          );

          const initialSettings = yield* serverSettings.getSettings.pipe(
            Effect.orElseSucceed(() => null),
          );
          const initialProviders = yield* providerRegistry.getProviders.pipe(
            Effect.orElseSucceed((): ReadonlyArray<ServerProvider> => []),
          );
          const disabledMcpServers = Object.keys(initialSettings?.mcpServers ?? {});

          const availabilityScope = yield* Effect.scope;
          const availabilityLock = yield* Semaphore.make(1);
          const initialNowMs = yield* Clock.currentTimeMillis;
          const availabilityStateRef = yield* Ref.make({
            providers: initialProviders,
            settings: initialSettings,
            snapshot: extractSupervisorAvailabilitySnapshot(
              initialProviders,
              initialSettings,
              initialNowMs,
            ),
            generation: 0,
          });
          const chainStartGenerationRef = yield* Ref.make(new Map<string, number>());
          const quotaResetFiberRef = yield* Ref.make<Fiber.Fiber<void, never> | undefined>(
            undefined,
          );
          const lastQuotaWakeResetMsRef = yield* Ref.make<number | undefined>(undefined);

          const cancelQuotaResetTimer = Effect.gen(function* () {
            const existing = yield* Ref.getAndSet(quotaResetFiberRef, undefined);
            if (existing !== undefined) {
              yield* Fiber.interrupt(existing).pipe(Effect.ignore);
            }
          });

          const hasPendingAudits = Audit.listAudits(sql).pipe(
            Effect.map((audits) => audits.some((audit) => audit.status === "pending")),
            Effect.orElseSucceed(() => false),
          );

          const scheduleQuotaResetWakeIfNeeded = Effect.fn(
            "StableUpdateSupervisor.scheduleQuotaResetWake",
          )(function* (
            providers: ReadonlyArray<ServerProvider>,
            settings: ServerSettingsValue | null,
            nowMs: number,
          ) {
            yield* cancelQuotaResetTimer;
            if (!(yield* hasPendingAudits)) return;
            const earliestResetMs = earliestSupervisorQuotaResetMs(providers, nowMs, settings);
            if (earliestResetMs === undefined) return;
            const lastScheduled = yield* Ref.get(lastQuotaWakeResetMsRef);
            if (lastScheduled !== undefined && earliestResetMs <= lastScheduled) {
              return;
            }
            const delayMs = Math.max(50, earliestResetMs - nowMs);
            const timerFiber = yield* Effect.sleep(Duration.millis(delayMs)).pipe(
              Effect.andThen(Ref.set(lastQuotaWakeResetMsRef, earliestResetMs)),
              Effect.andThen(providerRegistry.refreshUsageLimits().pipe(Effect.ignore)),
              Effect.andThen(
                Effect.gen(function* () {
                  if (yield* hasPendingAudits) {
                    yield* liveSupervisor?.notifyModelsAvailable.pipe(Effect.ignore) ?? Effect.void;
                  }
                }),
              ),
              Effect.ignoreCause,
              Effect.forkIn(availabilityScope),
            );
            yield* Ref.set(quotaResetFiberRef, timerFiber);
          });

          const handleAvailabilitySignal = Effect.fn(
            "StableUpdateSupervisor.handleAvailabilitySignal",
          )(function* (update: {
            readonly providers?: ReadonlyArray<ServerProvider>;
            readonly settings?: ServerSettingsValue | null;
          }) {
            const shouldWake = yield* availabilityLock.withPermit(
              Effect.gen(function* () {
                const nowMs = yield* Clock.currentTimeMillis;
                const previous = yield* Ref.get(availabilityStateRef);
                const nextProviders = update.providers ?? previous.providers;
                const nextSettings =
                  update.settings === undefined ? previous.settings : update.settings;
                const nextSnapshot = extractSupervisorAvailabilitySnapshot(
                  nextProviders,
                  nextSettings,
                  nowMs,
                );
                const improved = hasSupervisorAvailabilityImproved(previous.snapshot, nextSnapshot);
                const nextGeneration = improved ? previous.generation + 1 : previous.generation;
                yield* Ref.set(availabilityStateRef, {
                  providers: nextProviders,
                  settings: nextSettings,
                  snapshot: nextSnapshot,
                  generation: nextGeneration,
                });
                if (improved && (yield* hasPendingAudits)) {
                  yield* cancelQuotaResetTimer;
                  return true;
                }
                yield* scheduleQuotaResetWakeIfNeeded(nextProviders, nextSettings, nowMs);
                return false;
              }),
            );
            if (shouldWake) {
              yield* (
                liveSupervisor?.notifyModelsAvailable.pipe(
                  Effect.ignore,
                  Effect.forkIn(availabilityScope),
                  Effect.asVoid,
                ) ?? Effect.void
              );
            }
          });

          const handleAuditEnteredPending = Effect.fn(
            "StableUpdateSupervisor.handleAuditEnteredPending",
          )(
            function* (updateId: string) {
              const shouldWake = yield* availabilityLock.withPermit(
                Effect.gen(function* () {
                  const { settings, providers, nowMs } = yield* readLiveSettingsAndProviders;
                  const previous = yield* Ref.get(availabilityStateRef);
                  const nextSnapshot = extractSupervisorAvailabilitySnapshot(
                    providers,
                    settings,
                    nowMs,
                  );
                  const improvedNow = hasSupervisorAvailabilityImproved(
                    previous.snapshot,
                    nextSnapshot,
                  );
                  const currentGeneration = improvedNow
                    ? previous.generation + 1
                    : previous.generation;
                  yield* Ref.set(availabilityStateRef, {
                    providers,
                    settings,
                    snapshot: nextSnapshot,
                    generation: currentGeneration,
                  });
                  const chainStartGen =
                    (yield* Ref.get(chainStartGenerationRef)).get(updateId) ?? 0;
                  if (currentGeneration > chainStartGen) {
                    yield* Ref.update(chainStartGenerationRef, (current) =>
                      new Map(current).set(updateId, currentGeneration),
                    );
                    yield* cancelQuotaResetTimer;
                    return true;
                  }
                  yield* scheduleQuotaResetWakeIfNeeded(providers, settings, nowMs);
                  return false;
                }),
              );
              if (shouldWake) {
                yield* (
                  liveSupervisor?.notifyModelsAvailable.pipe(
                    Effect.ignore,
                    Effect.forkIn(availabilityScope),
                    Effect.asVoid,
                  ) ?? Effect.void
                );
              }
            },
            (effect) => Effect.ignoreCause(effect),
          );

          const providerTransport = yield* makeConstrainedSupervisorProviderTransport({
            mcpEndpoint: mcpServer.endpoint,
            environment: env,
            platform,
            hostHomeDir: hostHome,
            sensitivePaths,
            resolveDriverSettings,
            onResult: (resultInput) =>
              liveSupervisor === undefined
                ? Effect.succeed(false)
                : liveSupervisor.providerResult(resultInput).pipe(
                    Effect.tap((accepted) =>
                      Effect.gen(function* () {
                        if (!accepted) return;
                        if (resultInput.result.kind === "unavailable") {
                          yield* liveSupervisor!.reconcile.pipe(Effect.ignore);
                          return;
                        }
                        // If a peer returned while this attempt was running, schedule follow-up review.
                        const auth = yield* Audit.readAuthorizationByToken(
                          sql,
                          resultInput.authorization,
                        ).pipe(Effect.orElseSucceed(() => undefined));
                        if (auth !== undefined) {
                          const updatedAudit = yield* Audit.readAudit(sql, auth.updateId).pipe(
                            Effect.orElseSucceed(() => undefined),
                          );
                          if (
                            updatedAudit !== undefined &&
                            hasUnreviewedObservedHost(updatedAudit)
                          ) {
                            yield* liveSupervisor!.reconcile.pipe(Effect.ignore);
                          }
                        }
                      }),
                    ),
                    Effect.mapError(
                      (cause) =>
                        new SupervisorDriverRuntimeError({
                          driver: "supervisor",
                          reason: "Failed to record supervisor provider result",
                          cause,
                        }),
                    ),
                  ),
            onResultDeliveryExhausted: () =>
              liveSupervisor === undefined
                ? Effect.void
                : liveSupervisor.reconcile.pipe(Effect.ignore),
          }).pipe(
            Effect.provideService(FileSystem.FileSystem, fs),
            Effect.provideService(Path.Path, path),
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          );

          // Stage 1 trusted proposal client: selects an actually available concrete constrained
          // client (Codex or Claude), returning undefined when none is available so investigation
          // remains retryable rather than failing permanently on an unavailable driver.
          const resolveInvestigationProposalClient: Effect.Effect<
            SupervisorInvestigationProposalClient | undefined
          > = Effect.gen(function* () {
            const { settings, providers, nowMs } = yield* readLiveSettingsAndProviders;
            const hasRegistryInfo = providers.length > 0;
            const isLaunchable = (resolved: ResolvedConcreteSupervisorInstance): boolean => {
              if (!resolved.enabled) return false;
              if (!hasRegistryInfo || resolved.provider === undefined) return true;
              return resolved.available && !resolved.quotaBlocked;
            };

            const codexResolved = resolveConcreteSupervisorInstance(
              "codex",
              settings,
              providers,
              nowMs,
            );
            if (isLaunchable(codexResolved)) {
              const codexConfig = Option.getOrUndefined(
                decodeCodexSettings(codexResolved.settingsConfig),
              );
              const step = STABLE_UPDATE_SUPERVISOR_MODEL_CHAIN[0]!;
              return {
                driver: "codex" as const,
                modelSelection: modelStepToOrchestratorSelection(step, codexResolved.instanceId),
                command: codexConfig?.binaryPath?.trim() || "codex",
                ...(codexConfig?.launchArgs
                  ? {
                      launchArgs: codexExecLaunchArgs(
                        resolveCodexLaunchArgs(codexConfig.launchArgs, env),
                      ),
                    }
                  : {}),
                sourceProfileDir: resolveSourceProfileDir("codex", codexConfig?.homePath),
                authEnv: {
                  ...(env.OPENAI_API_KEY ? { OPENAI_API_KEY: env.OPENAI_API_KEY } : {}),
                  ...(env.CODEX_API_KEY ? { CODEX_API_KEY: env.CODEX_API_KEY } : {}),
                },
              } satisfies SupervisorInvestigationProposalClient;
            }

            const claudeResolved = resolveConcreteSupervisorInstance(
              "claudeAgent",
              settings,
              providers,
              nowMs,
            );
            const managedMcp = yield* hasClaudeManagedMcpConfig().pipe(
              Effect.provideService(FileSystem.FileSystem, fs),
              Effect.provideService(HostProcess.Platform, platform),
              Effect.orElseSucceed(() => true),
            );
            if (isLaunchable(claudeResolved) && !managedMcp) {
              const claudeConfig = Option.getOrUndefined(
                decodeClaudeSettings(claudeResolved.settingsConfig),
              );
              const step = STABLE_UPDATE_SUPERVISOR_MODEL_CHAIN[1]!;
              return {
                driver: "claudeAgent" as const,
                modelSelection: modelStepToOrchestratorSelection(step, claudeResolved.instanceId),
                command: claudeConfig?.binaryPath?.trim() || "claude",
                sourceProfileDir: resolveSourceProfileDir("claudeAgent", claudeConfig?.homePath),
                hasManagedMcpConfig: hasClaudeManagedMcpConfig().pipe(
                  Effect.provideService(FileSystem.FileSystem, fs),
                  Effect.provideService(HostProcess.Platform, platform),
                ),
                authEnv: {
                  ...(env.ANTHROPIC_API_KEY ? { ANTHROPIC_API_KEY: env.ANTHROPIC_API_KEY } : {}),
                  ...(env.CLAUDE_CODE_OAUTH_TOKEN
                    ? { CLAUDE_CODE_OAUTH_TOKEN: env.CLAUDE_CODE_OAUTH_TOKEN }
                    : {}),
                },
              } satisfies SupervisorInvestigationProposalClient;
            }
            return undefined;
          });

          const investigations = yield* makeIsolatedInvestigationLauncher({
            baseDir: config.baseDir,
            sourceRepository: trustedSourceRepository,
            projectId: STABLE_UPDATE_SUPERVISOR_PROJECT_ID,
            orchestrator,
            resolveProposalClient: resolveInvestigationProposalClient,
            disabledMcpServers,
            hostHomeDir: hostHome,
            platform,
          }).pipe(
            Effect.provideService(FileSystem.FileSystem, fs),
            Effect.provideService(Path.Path, path),
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            Effect.provideService(HostProcess.Platform, platform),
          );

          const supervisor = yield* startStableUpdateSupervisor({
            baseDir: config.baseDir,
            environmentId,
            projectId: STABLE_UPDATE_SUPERVISOR_PROJECT_ID,
            orchestrator,
            localRecovery: recovery.stableUpdates,
            sql,
            provider: providerTransport,
            ...(Option.isSome(peerBridge) ? { peer: peerBridge.value } : {}),
            investigations,
            watchAttemptsDir: true,
            resolveInstanceId,
            onAuditChainStarted: (updateId) =>
              Ref.get(availabilityStateRef).pipe(
                Effect.flatMap((state) =>
                  Ref.update(chainStartGenerationRef, (current) =>
                    new Map(current).set(updateId, state.generation),
                  ),
                ),
              ),
            onAuditEnteredPending: handleAuditEnteredPending,
          });
          liveSupervisor = supervisor;
          const confirmRegistry = yield* Effect.serviceOption(StableUpdateRepairConfirmRegistry);
          if (Option.isSome(confirmRegistry)) {
            yield* confirmRegistry.value.register(supervisor.confirmPeerRepairGrant);
            yield* Effect.addFinalizer(() => confirmRegistry.value.register(undefined));
            if (confirmRegistry.value.registerStop !== undefined) {
              const registerStop = confirmRegistry.value.registerStop;
              yield* registerStop((updateId) =>
                supervisor.stopAudit(updateId).pipe(
                  Effect.mapError(
                    (cause) =>
                      new SupervisorPortError({
                        operation: "stop-audit",
                        reason: cause.message,
                        cause,
                      }),
                  ),
                ),
              );
              yield* Effect.addFinalizer(() => registerStop(undefined));
            }
          }

          // Subscribe to genuine provider availability, quota-reset, and settings updates in the running server.
          yield* providerRegistry.streamChanges.pipe(
            Stream.runForEach((providers) =>
              handleAvailabilitySignal({ providers }).pipe(Effect.ignore),
            ),
            Effect.ignoreCause,
            Effect.forkScoped,
          );
          yield* settingsChangesStream.pipe(
            Stream.runForEach((settings) =>
              handleAvailabilitySignal({ settings }).pipe(Effect.ignore),
            ),
            Effect.ignoreCause,
            Effect.forkScoped,
          );

          // Subscribe to live Stop events on supervisor threads and revoke/stop immediately
          // without waiting on a full reconciliation pass.
          yield* orchestrator.streamDomainEvents.pipe(
            Stream.filter(
              (event) =>
                isStableUpdateSupervisorThreadId(event.threadId) &&
                event.type === "turn-item.updated" &&
                event.payload.type === "run_interrupt_request",
            ),
            Stream.runForEach((event) =>
              supervisor.handleThreadStopped(event.threadId).pipe(Effect.ignore),
            ),
            Effect.ignoreCause,
            Effect.forkScoped,
          );

          yield* supervisor.reconcile;
          if (Option.isSome(peerBridge) && peerBridge.value.subscribePeerReturned !== undefined) {
            yield* peerBridge.value.subscribePeerReturned.pipe(
              Stream.runForEach(() => supervisor.notifyPeerReturned.pipe(Effect.ignore)),
              Effect.ignoreCause,
              Effect.forkScoped,
            );
          }
          yield* scheduleQuotaResetWakeIfNeeded(
            initialProviders,
            initialSettings,
            yield* Clock.currentTimeMillis,
          );
        }),
      ),
      Effect.ignoreCause({ log: true }),
      Effect.forkScoped,
    );
  }),
);
