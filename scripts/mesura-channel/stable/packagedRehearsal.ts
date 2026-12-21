// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, effecttsgo/global-fetch, effecttsgo/global-timers -- Standalone packaged-artifact rehearsal and Phase 2 default-launcher runner.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import {
  createLinuxDesktopStableUpdateHost,
  runStableUpdate as runDesktopStableUpdate,
} from "../../../apps/desktop/src/updates/StableUpdateLauncher.ts";
import { runStableUpdate as runVigiliaStableUpdate } from "../../../apps/server/src/stableUpdates/activation.ts";
import { createVigiliaStableUpdateHost } from "../../../apps/server/src/stableUpdates/installer.ts";
import type {
  StableUpdateHostObservation,
  StableUpdateInstallerReceipt,
} from "../../../apps/server/src/stableUpdates/distribution.ts";
import {
  defaultDatabasePaths,
  inspectPhase1Inventory,
  isSameOrLiveDescendantProcess,
  observeLinuxProcessIdentity,
  readActiveRuntimeRecord,
  readCurrentProcessIdentity,
  readLatestActiveReadyRecord,
  readSelectedRevisionFile,
  readServerControlRecord,
  readStableUpdateAttemptState,
  resolveVerifiedLiveServerOwner,
  stageVerifiedPackage,
  stableUpdatePaths,
  stopVerifiedServerOwner,
  switchCurrentRevisionLink,
  verifyStablePackage,
  writeActiveRuntimeRecord,
  writeSelectedRevisionFile,
  type StableUpdateHostRole,
  type StableUpdateOutcome,
  type VerifiedProcessIdentity,
  type VerifiedStablePackage,
} from "../../../packages/shared/src/stableUpdateInstaller.ts";
import {
  replaceFileDurably,
  sha256File,
} from "../../../packages/shared/src/stableUpdateSnapshot.ts";
import {
  computeCheckoutSourceIdentity,
  computeWebAssetsDigest,
  DEFAULT_REPO_ROOT,
  type PackagedBuildIdentity,
} from "./buildProvenance.ts";
import {
  assertDerivedHostPathsContained,
  assertPathContainedInRoot,
  buildIsolatedChildProcessEnv,
  cleanupIsolatedChildProcessHome,
  isRecord,
  isValidEnvironmentId,
  isValidRevision,
  validateIsolatedDesktopSocketPathBudget,
  validateIsolationRoot,
  writeExecutableDurably,
  type RefusalResult,
} from "./isolation.ts";

const REPO_ROOT = DEFAULT_REPO_ROOT;
const DEV_REPLAY_AGENT_PATH = NodePath.join(
  REPO_ROOT,
  "apps",
  "server",
  "scripts",
  "dev-replay-agent.ts",
);
const REHEARSAL_RUNNER_MODULE_URL = new URL(
  "../../../apps/server/src/orchestration-v2/testkit/StableUpdateRehearsalRunner.ts",
  import.meta.url,
).href;
const COORDINATOR_TRUSTED_SOURCE = "https://example.invalid/mesura-code";
const DISABLED_REAL_PROVIDERS = [
  "codex",
  "claudeAgent",
  "cursor",
  "grok",
  "muse",
  "pi",
  "opencode",
  "antigravity",
  "kiro",
  "fx",
] as const;
const FORBIDDEN_COPIED_SECRET_ENTRIES = [
  "secrets",
  "secrets.json",
  "provider-auth",
  "oauth",
  "credentials",
  "provider-credentials",
] as const;
const REHEARSAL_RECOVERY_INTERRUPT_MARKER = "phase6-packaged-recovery-interrupted:";

export type PackagedObservedInterval =
  | {
      readonly status: "measured";
      readonly startedAt: string;
      readonly finishedAt: string;
      readonly durationMs: number;
      readonly source?: string;
    }
  | {
      readonly status: "pending" | "unknown";
      readonly reason: string;
    };

export interface PackagedInventoryTurnOutcome {
  readonly threadId: string;
  readonly originalRunId: string;
  readonly continuationRunId: string | null;
  readonly outcome: string;
}

export interface PackagedDurableDataSnapshot {
  readonly integrityOk: boolean;
  readonly markers: ReadonlyArray<string>;
  readonly threadIds: ReadonlyArray<string>;
  readonly runIds: ReadonlyArray<string>;
  readonly turns: ReadonlyArray<PackagedInventoryTurnOutcome>;
}

export interface PackagedInventoryRecoveryReport {
  readonly status: "measured" | "unknown" | "failed";
  readonly mode: "runtime-control-recovered" | "unobserved";
  readonly seededTurnCount: number;
  readonly recoveredTurnCount: number;
  readonly pendingTurnCount: number;
  readonly attemptStatus: string | null;
  readonly observedViaControlEndpoint: boolean;
  readonly turns?: ReadonlyArray<PackagedInventoryTurnOutcome>;
  readonly reason?: string;
}

export interface PackagedFileInspection {
  readonly ok: boolean;
  readonly revision: string;
  readonly packageId: string;
  readonly artifactKind: string;
  readonly entrypointPath: string;
  readonly entrypointSha256: string;
  readonly entrypointBytes: number;
  readonly isElfBinary: boolean;
  readonly isRealPackagedBinary: boolean;
  readonly onDiskEnvironmentId: string;
  readonly priorRevision: string | null;
  readonly priorPackageId?: string;
  readonly priorEntrypointSha256?: string;
  readonly priorIsRealPackagedBinary?: boolean;
}

export interface PackagedLaunchVerification {
  readonly executed: boolean;
  readonly ok: boolean;
  readonly usedDefaultLauncher: boolean;
  readonly baseDir: string;
  readonly attemptId?: string;
  readonly installation?: string;
  readonly trialIpcVerified: boolean;
  readonly activeReadyVerified: boolean;
  readonly activePid?: number;
  readonly activeStartTime?: string;
  readonly activeOrigin?: string;
  readonly attemptStatePath?: string;
  readonly activeReadyPath?: string;
  readonly durableReceiptPath?: string;
  readonly durableReceiptVerified: boolean;
  readonly priorPackageVerified: boolean;
  readonly priorPackageImmutable: boolean;
  readonly selectedRevision: string | null;
  readonly currentLinkTarget: string | null;
  readonly currentLinkMatchesStaged: boolean;
  readonly stagedPayloadMatchesManifest: boolean;
  readonly activeRuntimeRevision: string | null;
  readonly environmentId: string;
  readonly dataBefore?: PackagedDurableDataSnapshot;
  readonly dataAfter?: PackagedDurableDataSnapshot;
  readonly preCutDataPreserved?: boolean;
  readonly inventoryRecovery: PackagedInventoryRecoveryReport;
  readonly reason?: string;
  readonly timings?: {
    readonly transfer: PackagedObservedInterval;
    readonly downtime: PackagedObservedInterval;
    readonly lastAgentRecovery: PackagedObservedInterval;
  };
}

export interface PackagedHostVerificationReport {
  readonly role: StableUpdateHostRole;
  readonly environmentId: string;
  readonly revision: string;
  readonly packageId: string;
  readonly classifiedAs: "real-packaged-artifact" | "synthetic-fixture-artifact";
  readonly fileInspection: PackagedFileInspection;
  readonly launchVerification: PackagedLaunchVerification;
}

export interface PackagedRolloutCheckpoint {
  readonly kind: "authorized" | "peer-offline" | "main-advanced" | "peer-reconnected";
  readonly observedAt: string;
  readonly revision?: string;
  readonly updateId?: string;
  readonly environmentId?: string;
  readonly installedRevision?: string;
  readonly requestedRevision?: string;
}

export interface PackagedCoordinatedRolloutReport {
  readonly executed: boolean;
  readonly passed: boolean;
  readonly updateId: string;
  readonly authorizedRevision: string;
  readonly nextMainRevision: string;
  readonly authorizationCount: number;
  readonly offlineHostId: string;
  readonly checkpoints: ReadonlyArray<PackagedRolloutCheckpoint>;
  readonly reason?: string;
}

export interface PackagedMigrationRollbackReport {
  readonly executed: boolean;
  readonly passed: boolean;
  readonly role: StableUpdateHostRole;
  readonly environmentId: string;
  readonly baseDir: string;
  readonly attemptId: string;
  readonly baselineRevision: string;
  readonly candidateRevision: string;
  readonly installation: string;
  readonly selectedRevision: string | null;
  readonly currentLinkMatchesBaseline: boolean;
  readonly activeReadyVerified: boolean;
  readonly attemptStatePath?: string;
  readonly activeReadyPath?: string;
  readonly durableReceiptPath?: string;
  readonly priorPackageImmutable: boolean;
  readonly preCutDataPreserved: boolean;
  readonly dirtyTrialWriteErased: boolean;
  readonly dataBefore: PackagedDurableDataSnapshot;
  readonly dataAfter: PackagedDurableDataSnapshot;
  readonly reason?: string;
}

export interface PackagedInterruptedRecoveryReport {
  readonly executed: boolean;
  readonly passed: boolean;
  readonly role: StableUpdateHostRole;
  readonly environmentId: string;
  readonly baseDir: string;
  readonly attemptId: string;
  readonly baselineRevision: string;
  readonly candidateRevision: string;
  readonly installation: string;
  readonly selectedRevision: string | null;
  readonly currentLinkMatchesStaged: boolean;
  readonly recoveryInterruptions: number;
  readonly phaseObservedDuringInterruption: string | null;
  readonly activeReadyVerified: boolean;
  readonly attemptStatePath?: string;
  readonly activeReadyPath?: string;
  readonly durableReceiptPath?: string;
  readonly priorPackageImmutable: boolean;
  readonly preCutDataPreserved: boolean;
  readonly postConfirmationDataPreserved: boolean;
  readonly firstReadyAt: string | null;
  readonly lastAgentRecovery: PackagedObservedInterval;
  readonly activeRetry: PackagedObservedInterval;
  readonly inventoryRecovery: PackagedInventoryRecoveryReport;
  readonly dataBefore: PackagedDurableDataSnapshot;
  readonly dataAfter: PackagedDurableDataSnapshot;
  readonly reason?: string;
}

export interface PackagedFaultScenariosReport {
  readonly migrationRollback: PackagedMigrationRollbackReport;
  readonly interruptedRecovery: PackagedInterruptedRecoveryReport;
}

export interface PackagedVerificationReport {
  readonly status: "ok" | "passed" | "failed";
  readonly mode:
    | "file-inspection-only"
    | "packaged-real"
    | "packaged-launch-only"
    | "synthetic-executable-rehearsal"
    | "packaged-launch-failed";
  readonly runKind:
    | "file-inspection-only"
    | "packaged-real"
    | "packaged-launch-only"
    | "synthetic-rehearsal"
    | "packaged-launch-failed";
  readonly synthetic: boolean;
  readonly verifiedForDeployment: boolean;
  readonly targetRevision: string;
  readonly observedAt: string;
  readonly buildIdentity?: PackagedBuildIdentity;
  readonly preparation: PackagedObservedInterval;
  readonly fileInspectionTiming: PackagedObservedInterval;
  readonly hosts: ReadonlyArray<PackagedHostVerificationReport>;
  readonly coordinatedRollout?: PackagedCoordinatedRolloutReport;
  readonly faultScenarios?: PackagedFaultScenariosReport;
  readonly missingEvidence?: ReadonlyArray<string>;
  readonly note: string;
}

interface ParsedPackagedHost {
  readonly role: StableUpdateHostRole;
  readonly environmentId: string;
  readonly baseDir: string;
  readonly packageDirectory: string;
  readonly baselinePackageDirectory?: string;
  readonly platform: string;
  readonly arch: string;
  readonly seedIsolatedTurn?: boolean;
}

interface SeedRunnerModule {
  readonly seedIsolatedPackagedRecoveryTurn: (input: {
    readonly dbPath: string;
    readonly workspaceDir: string;
    readonly stateBaseDir: string;
    readonly environmentId: string;
    readonly updateId: string;
    readonly packageId: string;
  }) => Promise<{ readonly threadId: string; readonly originalRunId: string }>;
}

interface VerifiedHostInspection {
  readonly host: ParsedPackagedHost;
  readonly pkg: VerifiedStablePackage;
  readonly inspection: PackagedFileInspection;
  readonly priorState: {
    readonly revision: string | null;
    readonly pkg?: VerifiedStablePackage;
    readonly sourceDirectory?: string;
    readonly revisionDir?: string;
    readonly entrypointPath?: string;
    readonly sha256?: string;
    readonly isRealPackagedBinary?: boolean;
  };
}

let cachedSeedRunner: Promise<SeedRunnerModule> | undefined;

function loadSeedRunner(): Promise<SeedRunnerModule> {
  cachedSeedRunner ??= import(REHEARSAL_RUNNER_MODULE_URL) as Promise<SeedRunnerModule>;
  return cachedSeedRunner;
}

async function loadCoordinatorRuntime() {
  const [
    Clock,
    DateTime,
    NodeCryptoEffect,
    NodeServices,
    contracts,
    Effect,
    Layer,
    Logger,
    coordinatorMod,
    supervisorTypesMod,
  ] = await Promise.all([
    import("effect/Clock"),
    import("effect/DateTime"),
    import("@effect/platform-node/NodeCrypto"),
    import("@effect/platform-node/NodeServices"),
    import("@t3tools/contracts"),
    import("effect/Effect"),
    import("effect/Layer"),
    import("effect/Logger"),
    import("../../../apps/server/src/stableUpdates/coordinatorCore.ts"),
    import("../../../apps/server/src/stableUpdates/supervisorTypes.ts"),
  ]);
  const nodeLayer = Layer.mergeAll(
    NodeServices.layer,
    NodeCryptoEffect.layer,
    Logger.layer([], { mergeWithExisting: false }),
  );
  return {
    AuthSessionId: contracts.AuthSessionId,
    Clock,
    DateTime,
    RunId: contracts.RunId,
    ThreadId: contracts.ThreadId,
    Effect,
    makeStableUpdateCoordinator: coordinatorMod.makeStableUpdateCoordinator,
    SupervisorPortError: supervisorTypesMod.SupervisorPortError,
    nodeLayer,
  };
}

function refuse(
  reason: string,
  message: string,
  details?: Readonly<Record<string, unknown>>,
): RefusalResult {
  return details === undefined
    ? { status: "refused", reason, message }
    : { status: "refused", reason, message, details };
}

function measureInterval(startedMs: number, finishedMsRaw = Date.now()): PackagedObservedInterval {
  const finishedMs = Math.max(startedMs, finishedMsRaw);
  return {
    status: "measured",
    startedAt: new Date(startedMs).toISOString(),
    finishedAt: new Date(finishedMs).toISOString(),
    durationMs: finishedMs - startedMs,
  };
}

function parsePlanPreparationInterval(raw: unknown): PackagedObservedInterval {
  if (raw === undefined || raw === null) {
    return {
      status: "unknown",
      reason: "package-preparation-not-measured-in-verify-packaged",
    };
  }
  if (
    isRecord(raw) &&
    raw.status === "measured" &&
    raw.source !== "file-inspection" &&
    typeof raw.startedAt === "string" &&
    typeof raw.finishedAt === "string" &&
    typeof raw.durationMs === "number" &&
    Number.isFinite(raw.durationMs) &&
    raw.durationMs >= 0
  ) {
    const startMs = Date.parse(raw.startedAt);
    const endMs = Date.parse(raw.finishedAt);
    if (Number.isFinite(startMs) && Number.isFinite(endMs) && raw.durationMs === endMs - startMs) {
      return {
        status: "measured",
        startedAt: raw.startedAt,
        finishedAt: raw.finishedAt,
        durationMs: raw.durationMs,
        ...(typeof raw.source === "string" && raw.source.trim() !== ""
          ? { source: raw.source.trim() }
          : {}),
      };
    }
  }
  if (isRecord(raw) && (raw.status === "unknown" || raw.status === "pending")) {
    return {
      status: raw.status,
      reason:
        typeof raw.reason === "string" && raw.reason.trim() !== ""
          ? raw.reason.trim()
          : "package-preparation-not-measured",
    };
  }
  return {
    status: "unknown",
    reason: "invalid-plan-preparation-timing",
  };
}

function readHostEnvironmentId(baseDir: string): string | undefined {
  try {
    const file = stableUpdatePaths(baseDir).environmentIdFile;
    const lstat = NodeFS.lstatSync(file);
    if (!lstat.isFile() || lstat.isSymbolicLink()) return undefined;
    const raw = NodeFS.readFileSync(file, "utf8").trim();
    return raw.length > 0 ? raw : undefined;
  } catch {
    return undefined;
  }
}

function sqliteHasTable(dbPath: string, tableName: string): boolean {
  if (!NodeFS.existsSync(dbPath)) return false;
  try {
    using db = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
    const row = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(tableName) as { readonly name?: unknown } | undefined;
    return row?.name === tableName;
  } catch {
    return false;
  }
}

function isReplayOnlyProviderId(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  return trimmed === "devReplay" || trimmed === "replay" || trimmed === "acpRegistry";
}

function isVerifiedReplayOnlySettingsObject(raw: unknown): boolean {
  if (!isRecord(raw)) return false;
  if (!isRecord(raw.defaultModelSelection)) return false;
  if (raw.defaultModelSelection.instanceId !== "devReplay") return false;
  if (!isRecord(raw.providerInstances)) return false;
  const instances = raw.providerInstances;
  for (const disabledDriver of DISABLED_REAL_PROVIDERS) {
    const entry = instances[disabledDriver];
    if (!isRecord(entry) || entry.enabled !== false) {
      return false;
    }
  }
  let sawReplay = false;
  for (const [key, value] of Object.entries(instances)) {
    if (!isRecord(value)) return false;
    if (key === "devReplay") {
      if (value.driver !== "acpRegistry" || value.enabled !== true) return false;
      if (!isRecord(value.config) || value.config.source !== "local") return false;
      sawReplay = true;
      continue;
    }
    if (value.enabled !== false) return false;
  }
  return sawReplay;
}

/**
 * P1-2: Rejects copied secrets, non-Replay settings, or copied live provider sessions BEFORE
 * mutating or launching either host.
 */
function assertSafeIsolatedHostState(input: {
  readonly baseDir: string;
  readonly role: StableUpdateHostRole;
}): { readonly ok: true } | { readonly ok: false; readonly refusal: RefusalResult } {
  const userdataDir = NodePath.join(input.baseDir, "userdata");

  for (const forbidden of FORBIDDEN_COPIED_SECRET_ENTRIES) {
    const candidate = NodePath.join(userdataDir, forbidden);
    try {
      NodeFS.lstatSync(candidate);
      return {
        ok: false,
        refusal: refuse(
          "unsafe-copied-secrets",
          `Refusing packaged rehearsal on ${input.role}: copied credentials/secrets path exists at ${candidate}.`,
        ),
      };
    } catch {
      // Absent as required.
    }
  }

  const settingsPath = NodePath.join(userdataDir, "settings.json");
  if (NodeFS.existsSync(settingsPath)) {
    let parsed: unknown;
    try {
      const lstat = NodeFS.lstatSync(settingsPath);
      if (!lstat.isFile() || lstat.isSymbolicLink()) {
        return {
          ok: false,
          refusal: refuse(
            "unsafe-provider-settings",
            `Refusing packaged rehearsal on ${input.role}: settings.json is not a regular file.`,
          ),
        };
      }
      parsed = JSON.parse(NodeFS.readFileSync(settingsPath, "utf8"));
    } catch {
      return {
        ok: false,
        refusal: refuse(
          "unsafe-provider-settings",
          `Refusing packaged rehearsal on ${input.role}: existing settings.json is unreadable or malformed.`,
        ),
      };
    }
    if (!isVerifiedReplayOnlySettingsObject(parsed)) {
      return {
        ok: false,
        refusal: refuse(
          "unsafe-provider-settings",
          `Refusing packaged rehearsal on ${input.role}: existing settings.json enables or omits disabling live providers instead of verified Replay-only settings.`,
        ),
      };
    }
  }

  for (const dbName of ["statev2.sqlite", "state.sqlite"] as const) {
    const dbPath = NodePath.join(userdataDir, dbName);
    if (!NodeFS.existsSync(dbPath)) continue;
    try {
      using db = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
      const tables = (
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as ReadonlyArray<{
          readonly name?: unknown;
        }>
      )
        .map((row) => String(row.name ?? ""))
        .filter((name) => name.length > 0);
      const tableSet = new Set(tables);

      if (tableSet.has("orchestration_v2_provider_sessions")) {
        const rows = db
          .prepare(
            "SELECT provider_instance_id, provider_key FROM orchestration_v2_provider_sessions",
          )
          .all() as ReadonlyArray<{
          readonly provider_instance_id?: unknown;
          readonly provider_key?: unknown;
        }>;
        for (const row of rows) {
          if (
            !isReplayOnlyProviderId(row.provider_instance_id) &&
            !isReplayOnlyProviderId(row.provider_key)
          ) {
            return {
              ok: false,
              refusal: refuse(
                "unsafe-copied-provider-sessions",
                `Refusing packaged rehearsal on ${input.role}: ${dbName} contains non-Replay provider session (${String(row.provider_instance_id ?? row.provider_key)}).`,
              ),
            };
          }
        }
      }

      if (tableSet.has("orchestration_v2_projection_provider_threads")) {
        const rows = db
          .prepare(
            "SELECT driver, provider_instance_id FROM orchestration_v2_projection_provider_threads",
          )
          .all() as ReadonlyArray<{
          readonly driver?: unknown;
          readonly provider_instance_id?: unknown;
        }>;
        for (const row of rows) {
          if (
            !isReplayOnlyProviderId(row.provider_instance_id) &&
            !isReplayOnlyProviderId(row.driver)
          ) {
            return {
              ok: false,
              refusal: refuse(
                "unsafe-copied-provider-sessions",
                `Refusing packaged rehearsal on ${input.role}: ${dbName} contains non-Replay provider thread (${String(row.provider_instance_id ?? row.driver)}).`,
              ),
            };
          }
        }
      }

      if (tableSet.has("orchestration_v2_projection_runs")) {
        const cols = (
          db.prepare("PRAGMA table_info(orchestration_v2_projection_runs)").all() as ReadonlyArray<{
            readonly name?: unknown;
          }>
        ).map((c) => String(c.name ?? ""));
        if (cols.includes("provider")) {
          const rows = db
            .prepare(
              "SELECT provider FROM orchestration_v2_projection_runs WHERE provider IS NOT NULL",
            )
            .all() as ReadonlyArray<{ readonly provider?: unknown }>;
          for (const row of rows) {
            if (
              typeof row.provider === "string" &&
              row.provider.trim() !== "" &&
              !isReplayOnlyProviderId(row.provider)
            ) {
              return {
                ok: false,
                refusal: refuse(
                  "unsafe-copied-provider-sessions",
                  `Refusing packaged rehearsal on ${input.role}: ${dbName} contains non-Replay run (${row.provider}).`,
                ),
              };
            }
          }
        }
      }

      if (tableSet.has("projection_threads")) {
        const cols = (
          db.prepare("PRAGMA table_info(projection_threads)").all() as ReadonlyArray<{
            readonly name?: unknown;
          }>
        ).map((c) => String(c.name ?? ""));
        const providerCol = cols.includes("provider_instance_id")
          ? "provider_instance_id"
          : cols.includes("provider")
            ? "provider"
            : undefined;
        if (providerCol !== undefined) {
          const rows = db
            .prepare(`SELECT ${providerCol} AS provider_val FROM projection_threads`)
            .all() as ReadonlyArray<{ readonly provider_val?: unknown }>;
          for (const row of rows) {
            if (
              typeof row.provider_val === "string" &&
              row.provider_val.trim() !== "" &&
              !isReplayOnlyProviderId(row.provider_val)
            ) {
              return {
                ok: false,
                refusal: refuse(
                  "unsafe-copied-provider-sessions",
                  `Refusing packaged rehearsal on ${input.role}: ${dbName} contains live provider thread (${row.provider_val}).`,
                ),
              };
            }
          }
        }
      }
    } catch (cause) {
      return {
        ok: false,
        refusal: refuse(
          "unsafe-copied-provider-sessions",
          `Failed to inspect ${dbPath} for live provider state: ${cause instanceof Error ? cause.message : String(cause)}`,
        ),
      };
    }
  }

  return { ok: true };
}

async function ensureDisabledProviderStub(realRoot: string): Promise<string> {
  const stubPath = NodePath.join(realRoot, ".isolated-stubs", "disabled-provider-stub");
  if (!NodeFS.existsSync(stubPath)) {
    await writeExecutableDurably(
      stubPath,
      '#!/bin/sh\necho "isolated packaged rehearsal forbids live provider invocation" >&2\nexit 126\n',
      0o700,
    );
  }
  return stubPath;
}

async function ensureIsolatedLocalReplaySettings(realRoot: string, baseDir: string): Promise<void> {
  const settingsPath = NodePath.join(baseDir, "userdata", "settings.json");
  if (NodeFS.existsSync(settingsPath)) {
    const parsed: unknown = JSON.parse(await NodeFSP.readFile(settingsPath, "utf8"));
    if (!isVerifiedReplayOnlySettingsObject(parsed)) {
      throw new Error(`Existing settings.json at ${settingsPath} is not verified Replay-only.`);
    }
    return;
  }
  const stubPath = await ensureDisabledProviderStub(realRoot);
  const scratchHomesRoot = NodePath.join(realRoot, ".isolated-stubs", "homes");
  await NodeFSP.mkdir(scratchHomesRoot, { recursive: true, mode: 0o700 });
  await NodeFSP.mkdir(NodePath.dirname(settingsPath), { recursive: true, mode: 0o700 });

  const disabledInstances = Object.fromEntries(
    DISABLED_REAL_PROVIDERS.map((driver) => [
      driver,
      {
        driver,
        enabled: false,
        config: {
          enabled: false,
          binaryPath: stubPath,
          homePath: NodePath.join(scratchHomesRoot, driver),
        },
      },
    ]),
  );

  const settings = {
    autoResumeLimitedThreads: false,
    usageLimitSources: {},
    cursorKeychainUsageEnabled: false,
    defaultModelSelection: { instanceId: "devReplay", model: "multi-turn" },
    providerInstances: {
      ...disabledInstances,
      devReplay: {
        driver: "acpRegistry",
        displayName: "Replay (isolated)",
        enabled: true,
        config: {
          source: "local",
          commandPath: process.execPath,
          commandArgs: [DEV_REPLAY_AGENT_PATH],
        },
      },
    },
  };
  await replaceFileDurably(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);
  const readBack: unknown = JSON.parse(await NodeFSP.readFile(settingsPath, "utf8"));
  if (!isVerifiedReplayOnlySettingsObject(readBack)) {
    throw new Error(`Written settings.json at ${settingsPath} failed Replay-only verification.`);
  }
}

function writeDurableRehearsalMarker(dbPath: string, marker: string): void {
  using db = new NodeSqlite.DatabaseSync(dbPath);
  db.exec(
    "PRAGMA journal_mode = WAL; CREATE TABLE IF NOT EXISTS mesura_phase6_rehearsal_markers (id INTEGER PRIMARY KEY AUTOINCREMENT, marker TEXT NOT NULL)",
  );
  db.prepare("INSERT INTO mesura_phase6_rehearsal_markers (marker) VALUES (?)").run(marker);
}

function readDurableHostDataSnapshot(input: {
  readonly databases: ReadonlyArray<string>;
  readonly attemptId?: string;
  readonly environmentId?: string;
}): PackagedDurableDataSnapshot {
  let integrityOk = true;
  const markers: Array<string> = [];
  const threadIds = new Set<string>();
  const runIds = new Set<string>();
  const turns: Array<PackagedInventoryTurnOutcome> = [];

  for (const dbPath of input.databases) {
    if (!NodeFS.existsSync(dbPath)) continue;
    try {
      using db = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
      const check = db.prepare("PRAGMA integrity_check").get() as
        | { readonly integrity_check?: unknown }
        | undefined;
      if (check?.integrity_check !== "ok") {
        integrityOk = false;
      }
      const tables = new Set(
        (
          db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as ReadonlyArray<{
            readonly name?: unknown;
          }>
        ).map((row) => String(row.name ?? "")),
      );
      if (tables.has("mesura_phase6_rehearsal_markers")) {
        const rows = db
          .prepare("SELECT marker FROM mesura_phase6_rehearsal_markers ORDER BY id")
          .all() as ReadonlyArray<{ readonly marker?: unknown }>;
        for (const row of rows) {
          markers.push(String(row.marker ?? ""));
        }
      }
      if (tables.has("events")) {
        const rows = db.prepare("SELECT event FROM events ORDER BY rowid").all() as ReadonlyArray<{
          readonly event?: unknown;
        }>;
        for (const row of rows) {
          markers.push(String(row.event ?? ""));
        }
      }
      if (tables.has("orchestration_v2_projection_threads")) {
        const rows = db
          .prepare("SELECT thread_id FROM orchestration_v2_projection_threads ORDER BY thread_id")
          .all() as ReadonlyArray<{ readonly thread_id?: unknown }>;
        for (const row of rows) {
          if (typeof row.thread_id === "string") threadIds.add(row.thread_id);
        }
      }
      if (tables.has("orchestration_v2_projection_runs")) {
        const rows = db
          .prepare("SELECT run_id FROM orchestration_v2_projection_runs ORDER BY run_id")
          .all() as ReadonlyArray<{ readonly run_id?: unknown }>;
        for (const row of rows) {
          if (typeof row.run_id === "string") runIds.add(row.run_id);
        }
      }
      if (
        tables.has("mesura_stable_update_turns") &&
        input.attemptId !== undefined &&
        input.environmentId !== undefined
      ) {
        const rows = db
          .prepare(
            "SELECT thread_id, original_run_id, continuation_run_id, outcome FROM mesura_stable_update_turns WHERE environment_id = ? AND update_id = ? ORDER BY thread_id, original_run_id",
          )
          .all(input.environmentId, input.attemptId) as ReadonlyArray<{
          readonly thread_id?: unknown;
          readonly original_run_id?: unknown;
          readonly continuation_run_id?: unknown;
          readonly outcome?: unknown;
        }>;
        for (const row of rows) {
          turns.push({
            threadId: String(row.thread_id ?? ""),
            originalRunId: String(row.original_run_id ?? ""),
            continuationRunId:
              typeof row.continuation_run_id === "string" && row.continuation_run_id.length > 0
                ? row.continuation_run_id
                : null,
            outcome: String(row.outcome ?? "unknown"),
          });
        }
      }
    } catch {
      integrityOk = false;
    }
  }

  return {
    integrityOk,
    markers,
    threadIds: [...threadIds].sort(),
    runIds: [...runIds].sort(),
    turns,
  };
}

function isPrefixPreserved(before: ReadonlyArray<string>, after: ReadonlyArray<string>): boolean {
  if (after.length < before.length) return false;
  for (let i = 0; i < before.length; i += 1) {
    if (after[i] !== before[i]) return false;
  }
  return true;
}

/**
 * Injects a post-snapshot SQLite migration fault before candidate trial launch without a
 * production fault switch: writes a dirty marker and adds a BEFORE INSERT ABORT trigger on
 * `effect_sql_migrations` plus a `mesura_rehearsal_migration_fault` table for fixture scripts.
 */
function injectPostSnapshotTrialMigrationFault(input: {
  readonly dbPath: string;
  readonly dirtyMarker: string;
}): void {
  using db = new NodeSqlite.DatabaseSync(input.dbPath);
  db.exec(
    "PRAGMA journal_mode = WAL; CREATE TABLE IF NOT EXISTS mesura_phase6_rehearsal_markers (id INTEGER PRIMARY KEY AUTOINCREMENT, marker TEXT NOT NULL)",
  );
  db.prepare("INSERT INTO mesura_phase6_rehearsal_markers (marker) VALUES (?)").run(
    input.dirtyMarker,
  );
  db.exec(
    "CREATE TABLE IF NOT EXISTS mesura_rehearsal_migration_fault (reason TEXT NOT NULL); INSERT INTO mesura_rehearsal_migration_fault (reason) VALUES ('rehearsal-injected-migration-failure')",
  );
  const hasMigrations = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'",
    )
    .get();
  if (hasMigrations !== undefined) {
    db.exec(`
      DELETE FROM effect_sql_migrations
      WHERE migration_id = (SELECT MAX(migration_id) FROM effect_sql_migrations);
      CREATE TRIGGER IF NOT EXISTS mesura_rehearsal_fail_migration
      BEFORE INSERT ON effect_sql_migrations
      BEGIN
        SELECT RAISE(ABORT, 'rehearsal-injected-migration-failure');
      END;
    `);
  }
}

async function isElfHeader(filePath: string): Promise<boolean> {
  const header = Buffer.alloc(4);
  const fd = await NodeFSP.open(filePath, "r");
  try {
    const { bytesRead } = await fd.read(header, 0, 4, 0);
    if (bytesRead < 4) return false;
    return header[0] === 0x7f && header[1] === 0x45 && header[2] === 0x4c && header[3] === 0x46;
  } finally {
    await fd.close();
  }
}

function isRealArtifactKindForRole(
  role: StableUpdateHostRole,
  artifactKind: string | undefined,
): boolean {
  if (role === "vigilia") return artifactKind === "server-runtime";
  return artifactKind === "linux-appimage" || artifactKind === "linux-bundle";
}

interface LinuxParentInfo extends VerifiedProcessIdentity {
  readonly ppid: number;
}

function readLinuxParentInfo(pid: number): LinuxParentInfo | undefined {
  if (!Number.isSafeInteger(pid) || pid < 1) return undefined;
  const observed = observeLinuxProcessIdentity(pid);
  if (typeof observed !== "object") return undefined;
  try {
    const stat = NodeFS.readFileSync(`/proc/${pid}/stat`, "utf8");
    const commEnd = stat.lastIndexOf(")");
    if (commEnd < 0) return undefined;
    const fields = stat
      .slice(commEnd + 2)
      .trim()
      .split(/\s+/u);
    const ppidRaw = fields[1];
    if (ppidRaw === undefined || !/^\d+$/u.test(ppidRaw)) return undefined;
    return { pid: observed.pid, startTime: observed.startTime, ppid: Number(ppidRaw) };
  } catch {
    return undefined;
  }
}

function findOwnedDirectChildAncestor(
  descendant: VerifiedProcessIdentity,
): VerifiedProcessIdentity | undefined {
  const selfIdentity = readCurrentProcessIdentity();
  if (selfIdentity === undefined) return undefined;
  const visited = new Set<number>();
  let currentPid = descendant.pid;
  for (let depth = 0; depth < 12; depth += 1) {
    if (currentPid < 2 || currentPid === selfIdentity.pid || visited.has(currentPid)) {
      return undefined;
    }
    visited.add(currentPid);
    const info = readLinuxParentInfo(currentPid);
    if (info === undefined) return undefined;
    if (depth === 0 && info.startTime !== descendant.startTime) {
      return undefined;
    }
    if (info.ppid === selfIdentity.pid) {
      return { pid: info.pid, startTime: info.startTime };
    }
    currentPid = info.ppid;
  }
  return undefined;
}

async function stopOwnedProcessByIdentity(target: VerifiedProcessIdentity): Promise<void> {
  if (target.pid === process.pid) return;
  const isSameProcessAlive = () => {
    const observed = observeLinuxProcessIdentity(target.pid);
    return typeof observed === "object" && observed.startTime === target.startTime;
  };
  if (!isSameProcessAlive()) return;
  try {
    process.kill(target.pid, "SIGTERM");
  } catch {
    return;
  }
  const deadline = Date.now() + 4_000;
  while (Date.now() < deadline && isSameProcessAlive()) {
    await new Promise<void>((resolve) => setTimeout(resolve, 40));
  }
  if (isSameProcessAlive()) {
    try {
      process.kill(target.pid, "SIGKILL");
    } catch {
      return;
    }
    const killDeadline = Date.now() + 2_000;
    while (Date.now() < killDeadline && isSameProcessAlive()) {
      await new Promise<void>((resolve) => setTimeout(resolve, 40));
    }
  }
}

async function cleanupOwnedHostProcesses(input: {
  readonly baseDir: string;
  readonly readyIdentity?: VerifiedProcessIdentity;
}): Promise<void> {
  const targets: Array<VerifiedProcessIdentity> = [];
  const seen = new Set<string>();
  const addTarget = (identity: VerifiedProcessIdentity | undefined) => {
    if (identity === undefined || identity.pid === process.pid) return;
    const key = `${identity.pid}:${identity.startTime}`;
    if (seen.has(key)) return;
    seen.add(key);
    targets.push(identity);
  };

  const ownedParent =
    input.readyIdentity === undefined
      ? undefined
      : findOwnedDirectChildAncestor(input.readyIdentity);
  addTarget(ownedParent);
  addTarget(input.readyIdentity);

  const control = readServerControlRecord(input.baseDir);
  if (control !== undefined) {
    const controlId: VerifiedProcessIdentity = { pid: control.pid, startTime: control.startTime };
    const verifiedDescendant =
      (ownedParent !== undefined && isSameOrLiveDescendantProcess(controlId, ownedParent)) ||
      (input.readyIdentity !== undefined &&
        isSameOrLiveDescendantProcess(controlId, input.readyIdentity));
    if (verifiedDescendant) {
      addTarget(controlId);
    }
  }

  const liveOwner = await resolveVerifiedLiveServerOwner({ baseDir: input.baseDir }).catch(
    () => undefined,
  );
  if (liveOwner?.ok === true && liveOwner.owner !== undefined) {
    addTarget(liveOwner.owner);
  }

  for (const target of targets) {
    await stopOwnedProcessByIdentity(target);
  }
  await stopVerifiedServerOwner({ baseDir: input.baseDir }).catch(() => undefined);
}

async function observeRuntimeInventoryRecovery(input: {
  readonly baseDir: string;
  readonly attemptId: string;
  readonly environmentId: string;
  readonly targetRevision: string;
  readonly seededTurns: ReadonlyArray<{
    readonly threadId: string;
    readonly originalRunId: string;
  }>;
  readonly databasePaths: ReadonlyArray<string>;
  readonly firstReadyMs: number;
  readonly timeoutMs: number;
}): Promise<{
  readonly inventoryRecovery: PackagedInventoryRecoveryReport;
  readonly lastAgentRecovery: PackagedObservedInterval;
}> {
  if (input.seededTurns.length === 0) {
    const sqliteState = inspectPhase1Inventory({
      databasePaths: input.databasePaths,
      attemptId: input.attemptId,
      environmentId: input.environmentId,
    });
    const reason = "no-seeded-turn-for-inventory-recovery";
    return {
      inventoryRecovery: {
        status: "unknown",
        mode: "unobserved",
        seededTurnCount: 0,
        recoveredTurnCount: 0,
        pendingTurnCount: sqliteState.pendingThreadIds.length,
        attemptStatus: sqliteState.attemptStatus ?? null,
        observedViaControlEndpoint: false,
        reason,
      },
      lastAgentRecovery: { status: "unknown", reason },
    };
  }

  const ready = await readLatestActiveReadyRecord(input.baseDir, input.attemptId);
  const control = readServerControlRecord(input.baseDir);
  let origin: string | undefined;
  let token: string | undefined;
  let serverPid: number | undefined;
  let serverStartTime: string | undefined;

  if (
    ready !== undefined &&
    ready.revision === input.targetRevision &&
    ready.origin !== undefined &&
    ready.controlToken !== undefined
  ) {
    origin = ready.origin;
    token = ready.controlToken;
    serverPid = ready.pid;
    serverStartTime = ready.startTime;
  } else if (
    control !== undefined &&
    (control.revision === undefined || control.revision === input.targetRevision)
  ) {
    origin = control.origin;
    token = control.token;
    serverPid = control.pid;
    serverStartTime = control.startTime;
  }

  if (origin === undefined || token === undefined) {
    const sqliteState = inspectPhase1Inventory({
      databasePaths: input.databasePaths,
      attemptId: input.attemptId,
      environmentId: input.environmentId,
    });
    const reason = "runtime-control-endpoint-unavailable";
    return {
      inventoryRecovery: {
        status: "unknown",
        mode: "unobserved",
        seededTurnCount: input.seededTurns.length,
        recoveredTurnCount: 0,
        pendingTurnCount: input.seededTurns.length,
        attemptStatus: sqliteState.attemptStatus ?? null,
        observedViaControlEndpoint: false,
        reason,
      },
      lastAgentRecovery: { status: "unknown", reason },
    };
  }

  const deadline = Date.now() + Math.min(input.timeoutMs, 15_000);
  let lastAttemptStatus: string | null = null;
  let lastRecoveredCount = 0;
  let lastPendingCount = input.seededTurns.length;
  let lastObservedTurns: Array<PackagedInventoryTurnOutcome> = [];
  let lastReason = "seeded-turn-recovery-timeout";
  let observedEndpoint = false;

  while (Date.now() <= deadline) {
    if (serverPid !== undefined && serverStartTime !== undefined) {
      const observed = observeLinuxProcessIdentity(serverPid);
      if (typeof observed !== "object" || observed.startTime !== serverStartTime) {
        lastReason = "active-server-exited-before-inventory-recovery";
        break;
      }
    }
    const response = await fetch(new URL("/_mesura/stable-update/recover", origin), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-mesura-stable-update-token": token,
      },
      body: JSON.stringify({ updateId: input.attemptId }),
      signal: AbortSignal.timeout(5_000),
    }).catch(() => undefined);

    if (response !== undefined && response.ok) {
      observedEndpoint = true;
      const body = (await response.json().catch(() => undefined)) as unknown;
      if (
        isRecord(body) &&
        body.recovered === true &&
        body.present === true &&
        (body.environmentId === undefined || body.environmentId === input.environmentId) &&
        (body.revision === undefined || body.revision === input.targetRevision) &&
        isRecord(body.inventory) &&
        Array.isArray(body.inventory.turns)
      ) {
        lastAttemptStatus =
          typeof body.inventory.status === "string" ? body.inventory.status : null;
        const turns = body.inventory.turns.filter((entry): entry is Record<string, unknown> =>
          isRecord(entry),
        );
        let recoveredCount = 0;
        let pendingCount = 0;
        const mappedTurns: Array<PackagedInventoryTurnOutcome> = [];
        for (const seeded of input.seededTurns) {
          const match = turns.find(
            (turn) =>
              turn.threadId === seeded.threadId && turn.originalRunId === seeded.originalRunId,
          );
          if (match !== undefined) {
            mappedTurns.push({
              threadId: seeded.threadId,
              originalRunId: seeded.originalRunId,
              continuationRunId:
                typeof match.continuationRunId === "string" && match.continuationRunId.length > 0
                  ? match.continuationRunId
                  : null,
              outcome: typeof match.outcome === "string" ? match.outcome : "unknown",
            });
          }
          if (
            match !== undefined &&
            (match.outcome === "resumed" ||
              match.outcome === "completed" ||
              match.outcome === "stopped")
          ) {
            recoveredCount += 1;
          } else {
            pendingCount += 1;
          }
        }
        lastRecoveredCount = recoveredCount;
        lastPendingCount = pendingCount;
        lastObservedTurns = mappedTurns;
        if (
          lastAttemptStatus === "recovering" &&
          recoveredCount === input.seededTurns.length &&
          pendingCount === 0
        ) {
          const finishedMs = Math.max(input.firstReadyMs, Date.now());
          return {
            inventoryRecovery: {
              status: "measured",
              mode: "runtime-control-recovered",
              seededTurnCount: input.seededTurns.length,
              recoveredTurnCount: recoveredCount,
              pendingTurnCount: 0,
              attemptStatus: lastAttemptStatus,
              observedViaControlEndpoint: true,
              turns: mappedTurns,
            },
            lastAgentRecovery: measureInterval(input.firstReadyMs, finishedMs),
          };
        }
        lastReason = `seeded-turns-still-pending:${pendingCount}`;
      } else {
        lastReason = "runtime-control-inventory-empty-or-missing";
      }
    } else if (response !== undefined) {
      lastReason = `runtime-control-http-${response.status}`;
    } else {
      lastReason = "runtime-control-request-failed";
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 100));
  }

  return {
    inventoryRecovery: {
      status: "failed",
      mode: "unobserved",
      seededTurnCount: input.seededTurns.length,
      recoveredTurnCount: lastRecoveredCount,
      pendingTurnCount: lastPendingCount,
      attemptStatus: lastAttemptStatus,
      observedViaControlEndpoint: observedEndpoint,
      ...(lastObservedTurns.length === 0 ? {} : { turns: lastObservedTurns }),
      reason: lastReason,
    },
    lastAgentRecovery: { status: "unknown", reason: lastReason },
  };
}

async function stageBaselinePackageOnHost(input: {
  readonly baseDir: string;
  readonly role: StableUpdateHostRole;
  readonly pkg: VerifiedStablePackage;
}): Promise<{
  readonly revisionDir: string;
  readonly entrypointPath: string;
  readonly sha256: string;
}> {
  const staged = await stageVerifiedPackage(input.baseDir, input.pkg);
  const revisionDir = await switchCurrentRevisionLink(
    input.baseDir,
    input.pkg.revision,
    staged.revisionDir,
  );
  await writeSelectedRevisionFile(input.baseDir, input.pkg.revision);
  if (input.role === "vigilia") {
    await writeActiveRuntimeRecord(input.baseDir, {
      version: 1,
      revision: input.pkg.revision,
      revisionDir,
      entrypointPath: staged.entrypointPath,
      sha256: input.pkg.sha256,
      command: staged.entrypointPath,
      ...(input.pkg.version === undefined ? {} : { packageVersion: input.pkg.version }),
      updatedAt: new Date().toISOString(),
    });
  }
  return {
    revisionDir,
    entrypointPath: staged.entrypointPath,
    sha256: input.pkg.sha256,
  };
}

async function verifyPriorPackageStillIntact(input: {
  readonly role: StableUpdateHostRole;
  readonly platform: string;
  readonly arch: string;
  readonly revisionDir?: string;
  readonly entrypointPath?: string;
  readonly expectedSha256?: string;
}): Promise<{ readonly verified: boolean; readonly immutable: boolean }> {
  if (
    input.revisionDir === undefined ||
    input.entrypointPath === undefined ||
    input.expectedSha256 === undefined
  ) {
    return { verified: false, immutable: false };
  }
  try {
    const afterSha = (await sha256File(input.entrypointPath)).sha256;
    const afterCheck = await verifyStablePackage({
      packageDirectory: input.revisionDir,
      role: input.role,
      platform: input.platform,
      arch: input.arch,
    });
    return {
      verified: true,
      immutable: afterSha === input.expectedSha256 && afterCheck.ok,
    };
  } catch {
    return { verified: true, immutable: false };
  }
}

function parsePackagedPlan(input: {
  readonly realRoot: string;
  readonly rawPlan: unknown;
  readonly revisionFlag?: string;
}):
  | {
      readonly ok: true;
      readonly targetRevision: string;
      readonly nextMainRevision?: string;
      readonly migrationFailureOn: StableUpdateHostRole;
      readonly interruptRecoveryOn: StableUpdateHostRole;
      readonly sourceRepoDir?: string;
      readonly candidatePathsFile?: string;
      readonly preparation: PackagedObservedInterval;
      readonly hosts: ReadonlyArray<ParsedPackagedHost>;
    }
  | { readonly ok: false; readonly refusal: RefusalResult } {
  if (!isRecord(input.rawPlan) || !Array.isArray(input.rawPlan.hosts)) {
    return {
      ok: false,
      refusal: refuse(
        "invalid-plan",
        "Packaged verification plan must contain targetRevision and a two-host hosts array.",
      ),
    };
  }

  const planRevision =
    typeof input.rawPlan.targetRevision === "string"
      ? input.rawPlan.targetRevision.trim()
      : undefined;
  if (input.revisionFlag !== undefined && !isValidRevision(input.revisionFlag)) {
    return {
      ok: false,
      refusal: refuse("invalid-revision", "verify-packaged --revision must be a 40-char hex SHA."),
    };
  }
  if (planRevision !== undefined && !isValidRevision(planRevision)) {
    return {
      ok: false,
      refusal: refuse(
        "invalid-revision",
        "Packaged plan targetRevision must be a valid 40-char hex SHA.",
      ),
    };
  }
  if (
    planRevision !== undefined &&
    input.revisionFlag !== undefined &&
    planRevision !== input.revisionFlag
  ) {
    return {
      ok: false,
      refusal: refuse(
        "revision-mismatch",
        `Plan targetRevision (${planRevision}) does not match --revision (${input.revisionFlag}).`,
      ),
    };
  }
  const targetRevision = planRevision ?? input.revisionFlag;
  if (targetRevision === undefined) {
    return {
      ok: false,
      refusal: refuse(
        "missing-target-revision",
        "verify-packaged requires targetRevision in the plan JSON or --revision <40-char-sha>.",
      ),
    };
  }

  let nextMainRevision: string | undefined;
  if (input.rawPlan.nextMain !== undefined) {
    if (!isRecord(input.rawPlan.nextMain) || !isValidRevision(input.rawPlan.nextMain.revision)) {
      return {
        ok: false,
        refusal: refuse(
          "invalid-plan",
          "Packaged plan nextMain.revision must be a valid 40-char hex SHA when supplied.",
        ),
      };
    }
    if (input.rawPlan.nextMain.revision === targetRevision) {
      return {
        ok: false,
        refusal: refuse(
          "invalid-plan",
          "Packaged plan nextMain.revision must be distinct from targetRevision.",
        ),
      };
    }
    nextMainRevision = input.rawPlan.nextMain.revision;
  }

  const migrationFailureOn: StableUpdateHostRole =
    input.rawPlan.migrationFailureOn === "vigilia" ? "vigilia" : "desktop";
  const interruptRecoveryOn: StableUpdateHostRole =
    input.rawPlan.interruptRecoveryOn === "desktop" ? "desktop" : "vigilia";

  const sourceRepoDir =
    typeof input.rawPlan.sourceRepoDir === "string" && input.rawPlan.sourceRepoDir.trim() !== ""
      ? NodePath.resolve(input.rawPlan.sourceRepoDir.trim())
      : undefined;
  let candidatePathsFile: string | undefined;
  if (
    typeof input.rawPlan.candidatePathsFile === "string" &&
    input.rawPlan.candidatePathsFile.trim() !== ""
  ) {
    const pathCheck = assertPathContainedInRoot(
      input.realRoot,
      input.rawPlan.candidatePathsFile.trim(),
      "candidatePathsFile",
    );
    if (!pathCheck.ok) return pathCheck;
    candidatePathsFile = pathCheck.resolved;
  }

  if (input.rawPlan.hosts.length !== 2) {
    return {
      ok: false,
      refusal: refuse(
        "incomplete-host-plan",
        `Packaged verification plan must contain exactly 2 hosts (vigilia and desktop); received ${input.rawPlan.hosts.length}.`,
      ),
    };
  }

  const planSeedFlag =
    typeof input.rawPlan.seedIsolatedTurn === "boolean"
      ? input.rawPlan.seedIsolatedTurn
      : undefined;

  const hosts: Array<ParsedPackagedHost> = [];
  for (const entry of input.rawPlan.hosts) {
    if (
      !isRecord(entry) ||
      (entry.role !== "vigilia" && entry.role !== "desktop") ||
      !isValidEnvironmentId(entry.environmentId)
    ) {
      return {
        ok: false,
        refusal: refuse(
          "invalid-plan",
          "Each packaged host entry requires role (vigilia | desktop) and a valid environmentId.",
        ),
      };
    }
    const baseDirCheck = assertDerivedHostPathsContained({
      realRoot: input.realRoot,
      baseDir: typeof entry.baseDir === "string" ? entry.baseDir : "",
      labelPrefix: entry.role,
    });
    if (!baseDirCheck.ok) return baseDirCheck;

    const pkgCheck = assertPathContainedInRoot(
      input.realRoot,
      entry.packageDirectory,
      `${entry.role}.packageDirectory`,
    );
    if (!pkgCheck.ok) return pkgCheck;

    let baselinePackageDirectory: string | undefined;
    if (entry.baselinePackageDirectory !== undefined) {
      const basePkgCheck = assertPathContainedInRoot(
        input.realRoot,
        entry.baselinePackageDirectory,
        `${entry.role}.baselinePackageDirectory`,
      );
      if (!basePkgCheck.ok) return basePkgCheck;
      baselinePackageDirectory = basePkgCheck.resolved;
    }

    const diskEnvId = readHostEnvironmentId(baseDirCheck.baseDir);
    if (diskEnvId === undefined || diskEnvId !== entry.environmentId) {
      return {
        ok: false,
        refusal: refuse(
          "host-identity-mismatch",
          `Host ${entry.role} on-disk environment-id (${diskEnvId ?? "missing"}) does not match plan (${entry.environmentId}).`,
        ),
      };
    }

    const hostSeedFlag =
      typeof entry.seedIsolatedTurn === "boolean" ? entry.seedIsolatedTurn : planSeedFlag;
    hosts.push({
      role: entry.role,
      environmentId: entry.environmentId,
      baseDir: baseDirCheck.baseDir,
      packageDirectory: pkgCheck.resolved,
      ...(baselinePackageDirectory === undefined ? {} : { baselinePackageDirectory }),
      platform: typeof entry.platform === "string" ? entry.platform : "linux",
      arch: typeof entry.arch === "string" ? entry.arch : "x64",
      ...(hostSeedFlag === undefined ? {} : { seedIsolatedTurn: hostSeedFlag }),
    });
  }

  const vigiliaCount = hosts.filter((h) => h.role === "vigilia").length;
  const desktopCount = hosts.filter((h) => h.role === "desktop").length;
  if (vigiliaCount !== 1 || desktopCount !== 1) {
    return {
      ok: false,
      refusal: refuse(
        "ambiguous-host-roles",
        "Packaged verification plan must include exactly one vigilia host and one desktop host.",
      ),
    };
  }
  if (hosts[0]!.environmentId === hosts[1]!.environmentId) {
    return {
      ok: false,
      refusal: refuse(
        "duplicate-host-identity",
        "Vigilia and desktop hosts must have distinct environment identities.",
      ),
    };
  }
  if (hosts[0]!.baseDir === hosts[1]!.baseDir) {
    return {
      ok: false,
      refusal: refuse(
        "duplicate-host-root",
        "Vigilia and desktop hosts must have distinct baseDir paths.",
      ),
    };
  }

  return {
    ok: true,
    targetRevision,
    ...(nextMainRevision === undefined ? {} : { nextMainRevision }),
    migrationFailureOn,
    interruptRecoveryOn,
    ...(sourceRepoDir === undefined ? {} : { sourceRepoDir }),
    ...(candidatePathsFile === undefined ? {} : { candidatePathsFile }),
    preparation: parsePlanPreparationInterval(input.rawPlan.preparation),
    hosts,
  };
}

/**
 * Executes a single host's real Phase 2 packaged activation with isolated OS environment,
 * verified Replay-only settings, non-overlapping timing milestones, durable before/after data
 * observation, and canonical launcher record verification.
 */
async function executeSingleHostPackagedActivation(input: {
  readonly realRoot: string;
  readonly entry: VerifiedHostInspection;
  readonly targetRevision: string;
  readonly attemptId: string;
  readonly transferStartedMs?: number;
  readonly trialTimeoutMs: number;
  readonly activeReadyTimeoutMs: number;
}): Promise<PackagedHostVerificationReport> {
  const { host, pkg, inspection, priorState } = input.entry;
  const paths = stableUpdatePaths(host.baseDir, input.attemptId);
  const stateV2Path = NodePath.join(host.baseDir, "userdata", "statev2.sqlite");

  // Always ensure verified Replay-only settings before launching any packaged binary.
  await ensureIsolatedLocalReplaySettings(input.realRoot, host.baseDir);

  const shouldSeedTurn =
    host.seedIsolatedTurn === true ||
    (host.seedIsolatedTurn !== false &&
      (!NodeFS.existsSync(stateV2Path) ||
        sqliteHasTable(stateV2Path, "mesura_stable_update_attempts")));

  const preCutMarker = `pre-cut:${host.role}:${input.attemptId}`;
  const seededTurns: Array<{ readonly threadId: string; readonly originalRunId: string }> = [];
  if (shouldSeedTurn) {
    const seedRunner = await loadSeedRunner();
    const seeded = await seedRunner.seedIsolatedPackagedRecoveryTurn({
      dbPath: stateV2Path,
      workspaceDir: NodePath.join(host.baseDir, "rehearsal-workspace"),
      stateBaseDir: host.baseDir,
      environmentId: host.environmentId,
      updateId: input.attemptId,
      packageId: pkg.packageId,
    });
    seededTurns.push(seeded);
    writeDurableRehearsalMarker(stateV2Path, preCutMarker);
  } else if (NodeFS.existsSync(stateV2Path)) {
    writeDurableRehearsalMarker(stateV2Path, preCutMarker);
  }

  const databases = defaultDatabasePaths(host.baseDir).filter((dbPath) =>
    NodeFS.existsSync(dbPath),
  );
  const dataBefore = readDurableHostDataSnapshot({
    databases,
    attemptId: input.attemptId,
    environmentId: host.environmentId,
  });

  const isolatedProcessEnv = buildIsolatedChildProcessEnv({
    realRoot: input.realRoot,
    baseDir: host.baseDir,
    label: `activate-${host.role}`,
  });

  const transferStartedMs = input.transferStartedMs ?? Date.now();
  let downtimeStartedMs: number | undefined;

  const commonInput = {
    action: "activate" as const,
    attemptId: input.attemptId,
    baseDir: host.baseDir,
    packageDirectory: host.packageDirectory,
    databasePaths: databases,
    environmentId: host.environmentId,
    phase1UpdateId: input.attemptId,
    platform: host.platform,
    arch: host.arch,
    preflightEvidence: {
      attemptId: input.attemptId,
      revision: input.targetRevision,
      packageId: pkg.packageId,
      environmentId: host.environmentId,
      unsavedDrafts: [],
      activeTerminals: [],
      inUse: false,
      recordedAt: new Date().toISOString(),
    },
    trialEnv: isolatedProcessEnv.env,
    activeEnv: isolatedProcessEnv.env,
    replaceEnv: true,
    trialTimeoutMs: input.trialTimeoutMs,
    activeReadyTimeoutMs: input.activeReadyTimeoutMs,
    host: {
      stopPrevious: async () => {
        downtimeStartedMs = Math.max(transferStartedMs, Date.now());
        await stopVerifiedServerOwner({ baseDir: host.baseDir });
      },
    },
  };

  let outcome: StableUpdateOutcome | undefined;
  let launchError: string | undefined;
  let readyRecord: Awaited<ReturnType<typeof readLatestActiveReadyRecord>>;
  let attemptState: Awaited<ReturnType<typeof readStableUpdateAttemptState>>;
  let inventoryRecovery: PackagedInventoryRecoveryReport = {
    status: "unknown",
    mode: "unobserved",
    seededTurnCount: seededTurns.length,
    recoveredTurnCount: 0,
    pendingTurnCount: seededTurns.length,
    attemptStatus: null,
    observedViaControlEndpoint: false,
    reason: "activation-did-not-commit",
  };
  let lastAgentRecovery: PackagedObservedInterval = {
    status: "unknown",
    reason: "activation-did-not-commit",
  };
  let downtimeInterval: PackagedObservedInterval = {
    status: "unknown",
    reason: "activation-did-not-commit",
  };
  let transferInterval: PackagedObservedInterval = {
    status: "unknown",
    reason: "activation-did-not-reach-stop",
  };

  try {
    try {
      outcome =
        host.role === "vigilia"
          ? await runVigiliaStableUpdate({ ...commonInput, role: "vigilia" })
          : await runDesktopStableUpdate({ ...commonInput, role: "desktop" });
    } catch (cause) {
      launchError = cause instanceof Error ? cause.message : String(cause);
    }

    attemptState = await readStableUpdateAttemptState(host.baseDir, input.attemptId);
    readyRecord = await readLatestActiveReadyRecord(host.baseDir, input.attemptId);

    // P2-1: Non-overlapping milestone boundaries:
    // transfer ends strictly when stopPrevious begins; downtime starts strictly at stopPrevious
    // (never pulled backwards to attemptState.startedAt) and ends at active-ready.
    const effectiveDowntimeStartMs = downtimeStartedMs ?? Math.max(transferStartedMs, Date.now());
    transferInterval = measureInterval(transferStartedMs, effectiveDowntimeStartMs);

    const committed =
      outcome !== undefined &&
      outcome.status === "committed" &&
      outcome.revision === input.targetRevision;

    const parsedReadyMs =
      attemptState?.readyAt !== undefined ? Date.parse(attemptState.readyAt) : Number.NaN;
    const effectiveDowntimeEndMs = Number.isFinite(parsedReadyMs)
      ? Math.max(effectiveDowntimeStartMs, parsedReadyMs)
      : Number.NaN;

    if (committed && Number.isFinite(effectiveDowntimeEndMs)) {
      downtimeInterval = measureInterval(effectiveDowntimeStartMs, effectiveDowntimeEndMs);
    } else {
      downtimeInterval = {
        status: "unknown",
        reason: launchError ?? outcome?.reason ?? "active-ready-timestamp-unavailable",
      };
    }

    if (committed) {
      const recoveryResult = await observeRuntimeInventoryRecovery({
        baseDir: host.baseDir,
        attemptId: input.attemptId,
        environmentId: host.environmentId,
        targetRevision: input.targetRevision,
        seededTurns,
        databasePaths: databases,
        firstReadyMs: Number.isFinite(effectiveDowntimeEndMs) ? effectiveDowntimeEndMs : Date.now(),
        timeoutMs: input.activeReadyTimeoutMs,
      });
      inventoryRecovery = recoveryResult.inventoryRecovery;
      lastAgentRecovery = recoveryResult.lastAgentRecovery;
    } else {
      const reason = launchError ?? outcome?.reason ?? "activation-did-not-commit";
      inventoryRecovery = {
        status: "unknown",
        mode: "unobserved",
        seededTurnCount: seededTurns.length,
        recoveredTurnCount: 0,
        pendingTurnCount: seededTurns.length,
        attemptStatus: null,
        observedViaControlEndpoint: false,
        reason,
      };
      lastAgentRecovery = { status: "unknown", reason };
    }
  } finally {
    const readyId =
      readyRecord === undefined
        ? undefined
        : { pid: readyRecord.pid, startTime: readyRecord.startTime };
    await cleanupOwnedHostProcesses({
      baseDir: host.baseDir,
      ...(readyId === undefined ? {} : { readyIdentity: readyId }),
    });
    await cleanupIsolatedChildProcessHome(input.realRoot, isolatedProcessEnv.osHome);
  }

  const dataAfter = readDurableHostDataSnapshot({
    databases,
    attemptId: input.attemptId,
    environmentId: host.environmentId,
  });
  const preCutDataPreserved =
    dataBefore.integrityOk &&
    dataAfter.integrityOk &&
    isPrefixPreserved(dataBefore.markers, dataAfter.markers) &&
    dataBefore.threadIds.every((id) => dataAfter.threadIds.includes(id));

  const selectedRevision = (await readSelectedRevisionFile(host.baseDir, "")) || null;
  const activeRuntime = await readActiveRuntimeRecord(host.baseDir);
  const currentLinkTarget = NodeFS.existsSync(paths.currentLink)
    ? NodeFS.realpathSync(paths.currentLink)
    : null;
  const expectedRevisionDir = paths.revisionDir(input.targetRevision);
  const currentLinkMatchesStaged = currentLinkTarget === expectedRevisionDir;

  let stagedPayloadMatchesManifest = false;
  const stagedEntrypoint = NodePath.join(expectedRevisionDir, pkg.entrypoint);
  if (NodeFS.existsSync(stagedEntrypoint)) {
    const stagedDigest = await sha256File(stagedEntrypoint);
    stagedPayloadMatchesManifest = stagedDigest.sha256 === pkg.sha256;
  }

  const priorCheck = await verifyPriorPackageStillIntact({
    role: host.role,
    platform: host.platform,
    arch: host.arch,
    ...(priorState.revisionDir === undefined ? {} : { revisionDir: priorState.revisionDir }),
    ...(priorState.entrypointPath === undefined
      ? {}
      : { entrypointPath: priorState.entrypointPath }),
    ...(priorState.sha256 === undefined ? {} : { expectedSha256: priorState.sha256 }),
  });

  const committed =
    outcome !== undefined &&
    outcome.status === "committed" &&
    outcome.revision === input.targetRevision;
  const trialIpcVerified =
    committed &&
    attemptState !== undefined &&
    attemptState.phase === "committed" &&
    attemptState.role === host.role &&
    attemptState.targetRevision === input.targetRevision &&
    attemptState.packageId === pkg.packageId &&
    attemptState.stagedTarget?.sha256 === pkg.sha256 &&
    attemptState.confirmedAt !== undefined &&
    attemptState.readyAt !== undefined;
  const activeReadyVerified =
    committed &&
    readyRecord !== undefined &&
    readyRecord.revision === input.targetRevision &&
    readyRecord.role === host.role &&
    readyRecord.attemptId === input.attemptId &&
    readyRecord.pid > 0 &&
    (readyRecord.environmentId === undefined || readyRecord.environmentId === host.environmentId);
  const vigiliaRuntimeOk =
    host.role !== "vigilia" ||
    (activeRuntime !== undefined &&
      activeRuntime.revision === input.targetRevision &&
      activeRuntime.sha256 === pkg.sha256);

  const timings = {
    transfer: transferInterval,
    downtime: downtimeInterval,
    lastAgentRecovery,
  };

  const attemptStatePath = paths.attemptStateFile;
  const activeReadyPath = paths.activeReadyFile;
  const durablePhase2FilesPresent =
    attemptStatePath !== undefined &&
    activeReadyPath !== undefined &&
    NodeFS.existsSync(attemptStatePath) &&
    NodeFS.existsSync(activeReadyPath);

  const receiptPath =
    paths.attemptDir === undefined
      ? undefined
      : NodePath.join(paths.attemptDir, "verified-receipt.json");
  let durableReceiptVerified = false;
  if (
    receiptPath !== undefined &&
    readyRecord !== undefined &&
    committed &&
    activeReadyVerified &&
    trialIpcVerified &&
    durablePhase2FilesPresent
  ) {
    const receiptBody = {
      version: 1,
      attemptId: input.attemptId,
      environmentId: host.environmentId,
      role: host.role,
      baseDir: host.baseDir,
      packageId: pkg.packageId,
      entrypointSha256: inspection.entrypointSha256,
      isRealPackagedBinary: inspection.isRealPackagedBinary,
      requestedRevision: input.targetRevision,
      installedRevision: selectedRevision,
      installation: "committed",
      activePid: readyRecord.pid,
      activeStartTime: readyRecord.startTime,
      attemptStatePath,
      activeReadyPath,
      priorPackageVerified: priorCheck.verified,
      priorPackageImmutable: priorCheck.immutable,
      preCutDataPreserved,
      inventoryRecovery,
      observedAt: new Date().toISOString(),
      timings,
    };
    await NodeFSP.mkdir(NodePath.dirname(receiptPath), { recursive: true, mode: 0o700 });
    await replaceFileDurably(receiptPath, `${JSON.stringify(receiptBody, null, 2)}\n`);
    try {
      const readBack = JSON.parse(await NodeFSP.readFile(receiptPath, "utf8")) as unknown;
      durableReceiptVerified =
        isRecord(readBack) &&
        readBack.attemptId === input.attemptId &&
        readBack.requestedRevision === input.targetRevision &&
        readBack.packageId === pkg.packageId &&
        readBack.installation === "committed" &&
        readBack.attemptStatePath === attemptStatePath &&
        readBack.activeReadyPath === activeReadyPath;
    } catch {
      durableReceiptVerified = false;
    }
  }

  // Note: If a verified prior package exists, immutability MUST hold; if no prior package was
  // provided, launchOk does not pretend priorPackageImmutable is true (verifiedForDeployment stays false).
  const priorOkForLaunch = !priorCheck.verified || priorCheck.immutable;
  const launchOk =
    committed &&
    trialIpcVerified &&
    activeReadyVerified &&
    durableReceiptVerified &&
    priorOkForLaunch &&
    preCutDataPreserved &&
    selectedRevision === input.targetRevision &&
    currentLinkMatchesStaged &&
    stagedPayloadMatchesManifest &&
    vigiliaRuntimeOk;

  const failureReason = launchOk
    ? undefined
    : (launchError ??
      (outcome !== undefined && outcome.status !== "committed"
        ? `${outcome.status}:${outcome.reason ?? "launch-failed"}`
        : !trialIpcVerified
          ? "trial-ipc-unverified"
          : !activeReadyVerified
            ? "active-ready-unverified"
            : !priorOkForLaunch
              ? "prior-package-mutated"
              : !preCutDataPreserved
                ? "pre-cut-data-not-preserved"
                : !vigiliaRuntimeOk
                  ? "active-runtime-record-mismatch"
                  : !durableReceiptVerified
                    ? "durable-phase2-state-unverified"
                    : "launch-verification-incomplete"));

  return {
    role: host.role,
    environmentId: host.environmentId,
    revision: pkg.revision,
    packageId: pkg.packageId,
    classifiedAs: inspection.isRealPackagedBinary
      ? "real-packaged-artifact"
      : "synthetic-fixture-artifact",
    fileInspection: inspection,
    launchVerification: {
      executed: true,
      ok: launchOk,
      usedDefaultLauncher: true,
      baseDir: host.baseDir,
      attemptId: input.attemptId,
      ...(outcome === undefined ? {} : { installation: outcome.status }),
      trialIpcVerified,
      activeReadyVerified,
      ...(readyRecord === undefined ? {} : { activePid: readyRecord.pid }),
      ...(readyRecord === undefined ? {} : { activeStartTime: readyRecord.startTime }),
      ...(readyRecord?.origin === undefined ? {} : { activeOrigin: readyRecord.origin }),
      ...(attemptStatePath === undefined || !durablePhase2FilesPresent ? {} : { attemptStatePath }),
      ...(activeReadyPath === undefined || !durablePhase2FilesPresent ? {} : { activeReadyPath }),
      ...(receiptPath === undefined || !durableReceiptVerified
        ? {}
        : { durableReceiptPath: receiptPath }),
      durableReceiptVerified,
      priorPackageVerified: priorCheck.verified,
      priorPackageImmutable: priorCheck.verified && priorCheck.immutable,
      selectedRevision,
      currentLinkTarget,
      currentLinkMatchesStaged,
      stagedPayloadMatchesManifest,
      activeRuntimeRevision: activeRuntime?.revision ?? null,
      environmentId: host.environmentId,
      dataBefore,
      dataAfter,
      preCutDataPreserved,
      inventoryRecovery,
      ...(failureReason === undefined ? {} : { reason: failureReason }),
      timings,
    },
  };
}

/**
 * P1-4 Scenario 2: Runs pre-confirmation SQLite migration fault + rollback on a fresh isolated host
 * using the real verified baseline and candidate packages through the real Phase 2 launcher.
 */
async function executePackagedMigrationRollbackScenario(input: {
  readonly realRoot: string;
  readonly entry: VerifiedHostInspection;
  readonly targetRevision: string;
  readonly trialTimeoutMs: number;
  readonly activeReadyTimeoutMs: number;
}): Promise<PackagedMigrationRollbackReport> {
  const { host, pkg, priorState } = input.entry;
  const baselinePkg = priorState.pkg;
  const faultRoot = NodePath.join(input.realRoot, ".packaged-faults");
  await NodeFSP.mkdir(faultRoot, { recursive: true, mode: 0o700 });
  const faultBaseDir = await NodeFSP.mkdtemp(
    NodePath.join(faultRoot, `migration-rollback-${host.role}-`),
  );
  const attemptId = `verify-packaged-migfail-${host.role}-${NodeCrypto.randomUUID().slice(0, 8)}`;
  const envId = `${host.environmentId}-migfail`;

  if (baselinePkg === undefined || priorState.revision === null) {
    return {
      executed: false,
      passed: false,
      role: host.role,
      environmentId: envId,
      baseDir: faultBaseDir,
      attemptId,
      baselineRevision: priorState.revision ?? "",
      candidateRevision: input.targetRevision,
      installation: "not-executed",
      selectedRevision: null,
      currentLinkMatchesBaseline: false,
      activeReadyVerified: false,
      priorPackageImmutable: false,
      preCutDataPreserved: false,
      dirtyTrialWriteErased: false,
      dataBefore: { integrityOk: false, markers: [], threadIds: [], runIds: [], turns: [] },
      dataAfter: { integrityOk: false, markers: [], threadIds: [], runIds: [], turns: [] },
      reason: "verified-baseline-package-required",
    };
  }

  const paths = stableUpdatePaths(faultBaseDir, attemptId);
  await NodeFSP.mkdir(NodePath.join(faultBaseDir, "userdata"), { recursive: true, mode: 0o700 });
  await replaceFileDurably(paths.environmentIdFile, `${envId}\n`);
  await ensureIsolatedLocalReplaySettings(input.realRoot, faultBaseDir);

  const stagedBaseline = await stageBaselinePackageOnHost({
    baseDir: faultBaseDir,
    role: host.role,
    pkg: baselinePkg,
  });

  const stateV2Path = NodePath.join(faultBaseDir, "userdata", "statev2.sqlite");
  const preCutMarker = `pre-cut-migration-rollback:${attemptId}`;
  const dirtyTrialMarker = `dirty-trial-write:${attemptId}`;
  const shouldSeedTurn = host.seedIsolatedTurn !== false;
  if (shouldSeedTurn) {
    const seedRunner = await loadSeedRunner();
    await seedRunner.seedIsolatedPackagedRecoveryTurn({
      dbPath: stateV2Path,
      workspaceDir: NodePath.join(faultBaseDir, "rehearsal-workspace"),
      stateBaseDir: faultBaseDir,
      environmentId: envId,
      updateId: attemptId,
      packageId: pkg.packageId,
    });
  }
  writeDurableRehearsalMarker(stateV2Path, preCutMarker);

  const databases = defaultDatabasePaths(faultBaseDir).filter((dbPath) =>
    NodeFS.existsSync(dbPath),
  );
  const dataBefore = readDurableHostDataSnapshot({
    databases,
    attemptId,
    environmentId: envId,
  });

  const isolatedProcessEnv = buildIsolatedChildProcessEnv({
    realRoot: input.realRoot,
    baseDir: faultBaseDir,
    label: `migfail-${host.role}`,
  });

  const sharedHostOptions = {
    baseDir: faultBaseDir,
    attemptId,
    databasePaths: databases,
    environmentId: envId,
    phase1UpdateId: attemptId,
    preflightEvidence: {
      attemptId,
      revision: input.targetRevision,
      packageId: pkg.packageId,
      environmentId: envId,
      unsavedDrafts: [],
      activeTerminals: [],
      inUse: false,
      recordedAt: new Date().toISOString(),
    },
    trialEnv: isolatedProcessEnv.env,
    activeEnv: isolatedProcessEnv.env,
    replaceEnv: true,
    trialTimeoutMs: input.trialTimeoutMs,
    activeReadyTimeoutMs: input.activeReadyTimeoutMs,
  };

  const defaultHost =
    host.role === "vigilia"
      ? createVigiliaStableUpdateHost(sharedHostOptions)
      : createLinuxDesktopStableUpdateHost(sharedHostOptions);

  let outcome: StableUpdateOutcome | undefined;
  let runError: string | undefined;
  let attemptState: Awaited<ReturnType<typeof readStableUpdateAttemptState>>;
  let readyRecord: Awaited<ReturnType<typeof readLatestActiveReadyRecord>>;

  try {
    try {
      const common = {
        action: "activate" as const,
        attemptId,
        baseDir: faultBaseDir,
        packageDirectory: host.packageDirectory,
        databasePaths: databases,
        environmentId: envId,
        phase1UpdateId: attemptId,
        platform: host.platform,
        arch: host.arch,
        preflightEvidence: sharedHostOptions.preflightEvidence,
        trialEnv: isolatedProcessEnv.env,
        activeEnv: isolatedProcessEnv.env,
        replaceEnv: true,
        trialTimeoutMs: input.trialTimeoutMs,
        activeReadyTimeoutMs: input.activeReadyTimeoutMs,
        host: {
          startTrial: async (
            trialPkg: VerifiedStablePackage,
            callbacks?: {
              readonly onSpawned?: (identity: VerifiedProcessIdentity) => Promise<void>;
            },
          ) => {
            // Immutable snapshot is already sealed at this point in `runStableUpdateMachine`.
            // Mutate live SQLite so the real candidate binary's migration fails genuinely.
            injectPostSnapshotTrialMigrationFault({
              dbPath: stateV2Path,
              dirtyMarker: dirtyTrialMarker,
            });
            await defaultHost.startTrial(trialPkg, callbacks);
          },
          recoverInventory: async () => {
            // Rollback recovery is verified via active-ready + durable SQLite below.
          },
        },
      };
      outcome =
        host.role === "vigilia"
          ? await runVigiliaStableUpdate({ ...common, role: "vigilia" })
          : await runDesktopStableUpdate({ ...common, role: "desktop" });
    } catch (cause) {
      runError = cause instanceof Error ? cause.message : String(cause);
    }

    attemptState = await readStableUpdateAttemptState(faultBaseDir, attemptId);
    readyRecord = await readLatestActiveReadyRecord(faultBaseDir, attemptId);
  } finally {
    const readyId =
      readyRecord === undefined
        ? undefined
        : { pid: readyRecord.pid, startTime: readyRecord.startTime };
    await cleanupOwnedHostProcesses({
      baseDir: faultBaseDir,
      ...(readyId === undefined ? {} : { readyIdentity: readyId }),
    });
    await cleanupIsolatedChildProcessHome(input.realRoot, isolatedProcessEnv.osHome);
  }

  const dataAfter = readDurableHostDataSnapshot({
    databases,
    attemptId,
    environmentId: envId,
  });
  const selectedRevision = (await readSelectedRevisionFile(faultBaseDir, "")) || null;
  const currentLinkTarget = NodeFS.existsSync(paths.currentLink)
    ? NodeFS.realpathSync(paths.currentLink)
    : null;
  const currentLinkMatchesBaseline = currentLinkTarget === stagedBaseline.revisionDir;

  const priorCheck = await verifyPriorPackageStillIntact({
    role: host.role,
    platform: host.platform,
    arch: host.arch,
    revisionDir: stagedBaseline.revisionDir,
    entrypointPath: stagedBaseline.entrypointPath,
    expectedSha256: stagedBaseline.sha256,
  });

  const preCutDataPreserved =
    dataBefore.integrityOk &&
    dataAfter.integrityOk &&
    dataAfter.markers.includes(preCutMarker) &&
    isPrefixPreserved(dataBefore.markers, dataAfter.markers) &&
    dataBefore.threadIds.every((id) => dataAfter.threadIds.includes(id));
  const dirtyTrialWriteErased = !dataAfter.markers.includes(dirtyTrialMarker);

  const rolledBack =
    outcome !== undefined &&
    outcome.status === "rolled-back" &&
    outcome.revision === baselinePkg.revision &&
    attemptState !== undefined &&
    attemptState.phase === "rolled-back" &&
    attemptState.previousRevision === baselinePkg.revision &&
    attemptState.targetRevision === input.targetRevision;

  const activeReadyVerified =
    readyRecord !== undefined &&
    readyRecord.revision === baselinePkg.revision &&
    readyRecord.role === host.role &&
    readyRecord.attemptId === attemptId &&
    readyRecord.pid > 0;

  const attemptStatePath = paths.attemptStateFile;
  const activeReadyPath = paths.activeReadyFile;
  const launcherRecordsPresent =
    attemptStatePath !== undefined &&
    activeReadyPath !== undefined &&
    NodeFS.existsSync(attemptStatePath) &&
    NodeFS.existsSync(activeReadyPath);

  const receiptPath = NodePath.join(paths.attemptDir!, "verified-receipt.json");
  if (rolledBack && activeReadyVerified && launcherRecordsPresent && readyRecord !== undefined) {
    await replaceFileDurably(
      receiptPath,
      `${JSON.stringify(
        {
          version: 1,
          scenario: "migration-rollback",
          attemptId,
          environmentId: envId,
          role: host.role,
          baseDir: faultBaseDir,
          requestedRevision: input.targetRevision,
          installedRevision: selectedRevision,
          installation: "rolled-back",
          baselineRevision: baselinePkg.revision,
          activePid: readyRecord.pid,
          activeStartTime: readyRecord.startTime,
          attemptStatePath,
          activeReadyPath,
          priorPackageImmutable: priorCheck.immutable,
          preCutDataPreserved,
          dirtyTrialWriteErased,
          observedAt: new Date().toISOString(),
        },
        null,
        2,
      )}\n`,
    );
  }

  const passed =
    rolledBack &&
    activeReadyVerified &&
    launcherRecordsPresent &&
    selectedRevision === baselinePkg.revision &&
    currentLinkMatchesBaseline &&
    priorCheck.verified &&
    priorCheck.immutable &&
    preCutDataPreserved &&
    dirtyTrialWriteErased;

  const reason = passed
    ? undefined
    : (runError ??
      (!rolledBack
        ? `expected-rollback-got:${outcome?.status ?? "error"}`
        : !activeReadyVerified
          ? "rollback-baseline-active-ready-unverified"
          : !dirtyTrialWriteErased
            ? "dirty-trial-write-not-erased"
            : !preCutDataPreserved
              ? "pre-cut-data-not-preserved"
              : !priorCheck.immutable
                ? "baseline-package-mutated"
                : "migration-rollback-checks-incomplete"));

  return {
    executed: true,
    passed,
    role: host.role,
    environmentId: envId,
    baseDir: faultBaseDir,
    attemptId,
    baselineRevision: baselinePkg.revision,
    candidateRevision: input.targetRevision,
    installation: outcome?.status ?? "error",
    selectedRevision,
    currentLinkMatchesBaseline,
    activeReadyVerified,
    ...(launcherRecordsPresent && attemptStatePath !== undefined ? { attemptStatePath } : {}),
    ...(launcherRecordsPresent && activeReadyPath !== undefined ? { activeReadyPath } : {}),
    ...(passed ? { durableReceiptPath: receiptPath } : {}),
    priorPackageImmutable: priorCheck.verified && priorCheck.immutable,
    preCutDataPreserved,
    dirtyTrialWriteErased,
    dataBefore,
    dataAfter,
    ...(reason === undefined ? {} : { reason }),
  };
}

/**
 * P1-4 Scenario 3 & P2-1: Runs post-confirmation recovery interruption + durable Phase 2
 * `action: "recover"` resume using the real verified baseline and candidate packages, proving
 * post-confirmation writes survive without rollback and first readiness timestamp is preserved.
 */
async function executePackagedInterruptedRecoveryScenario(input: {
  readonly realRoot: string;
  readonly entry: VerifiedHostInspection;
  readonly targetRevision: string;
  readonly trialTimeoutMs: number;
  readonly activeReadyTimeoutMs: number;
}): Promise<PackagedInterruptedRecoveryReport> {
  const { host, pkg, priorState } = input.entry;
  const baselinePkg = priorState.pkg;
  const faultRoot = NodePath.join(input.realRoot, ".packaged-faults");
  await NodeFSP.mkdir(faultRoot, { recursive: true, mode: 0o700 });
  const faultBaseDir = await NodeFSP.mkdtemp(
    NodePath.join(faultRoot, `interrupted-recovery-${host.role}-`),
  );
  const attemptId = `verify-packaged-recint-${host.role}-${NodeCrypto.randomUUID().slice(0, 8)}`;
  const envId = `${host.environmentId}-recint`;

  if (baselinePkg === undefined || priorState.revision === null) {
    return {
      executed: false,
      passed: false,
      role: host.role,
      environmentId: envId,
      baseDir: faultBaseDir,
      attemptId,
      baselineRevision: priorState.revision ?? "",
      candidateRevision: input.targetRevision,
      installation: "not-executed",
      selectedRevision: null,
      currentLinkMatchesStaged: false,
      recoveryInterruptions: 0,
      phaseObservedDuringInterruption: null,
      activeReadyVerified: false,
      priorPackageImmutable: false,
      preCutDataPreserved: false,
      postConfirmationDataPreserved: false,
      firstReadyAt: null,
      lastAgentRecovery: { status: "unknown", reason: "verified-baseline-package-required" },
      activeRetry: { status: "unknown", reason: "verified-baseline-package-required" },
      inventoryRecovery: {
        status: "unknown",
        mode: "unobserved",
        seededTurnCount: 0,
        recoveredTurnCount: 0,
        pendingTurnCount: 0,
        attemptStatus: null,
        observedViaControlEndpoint: false,
        reason: "verified-baseline-package-required",
      },
      dataBefore: { integrityOk: false, markers: [], threadIds: [], runIds: [], turns: [] },
      dataAfter: { integrityOk: false, markers: [], threadIds: [], runIds: [], turns: [] },
      reason: "verified-baseline-package-required",
    };
  }

  const paths = stableUpdatePaths(faultBaseDir, attemptId);
  await NodeFSP.mkdir(NodePath.join(faultBaseDir, "userdata"), { recursive: true, mode: 0o700 });
  await replaceFileDurably(paths.environmentIdFile, `${envId}\n`);
  await ensureIsolatedLocalReplaySettings(input.realRoot, faultBaseDir);

  const stagedBaseline = await stageBaselinePackageOnHost({
    baseDir: faultBaseDir,
    role: host.role,
    pkg: baselinePkg,
  });

  const stateV2Path = NodePath.join(faultBaseDir, "userdata", "statev2.sqlite");
  const preCutMarker = `pre-cut-interrupted-recovery:${attemptId}`;
  const postConfirmMarker = `post-confirmation-write:${attemptId}`;
  const seededTurns: Array<{ readonly threadId: string; readonly originalRunId: string }> = [];
  const shouldSeedTurn = host.seedIsolatedTurn !== false;
  if (shouldSeedTurn) {
    const seedRunner = await loadSeedRunner();
    const seeded = await seedRunner.seedIsolatedPackagedRecoveryTurn({
      dbPath: stateV2Path,
      workspaceDir: NodePath.join(faultBaseDir, "rehearsal-workspace"),
      stateBaseDir: faultBaseDir,
      environmentId: envId,
      updateId: attemptId,
      packageId: pkg.packageId,
    });
    seededTurns.push(seeded);
  }
  writeDurableRehearsalMarker(stateV2Path, preCutMarker);

  const databases = defaultDatabasePaths(faultBaseDir).filter((dbPath) =>
    NodeFS.existsSync(dbPath),
  );
  const dataBefore = readDurableHostDataSnapshot({
    databases,
    attemptId,
    environmentId: envId,
  });

  const firstEnv = buildIsolatedChildProcessEnv({
    realRoot: input.realRoot,
    baseDir: faultBaseDir,
    label: `recint-1-${host.role}`,
  });

  let firstReadyRecord: Awaited<ReturnType<typeof readLatestActiveReadyRecord>>;
  let firstReadyAt: string | null = null;
  let recoveryInterruptions = 0;
  let phaseDuringInterruption: string | null = null;
  let firstError: string | undefined;

  // Pass 1: Activate candidate past durable confirmation barrier, accept a post-confirmation
  // durable SQLite write, and interrupt recovery before completion.
  try {
    const activateCommon = {
      action: "activate" as const,
      attemptId,
      baseDir: faultBaseDir,
      packageDirectory: host.packageDirectory,
      databasePaths: databases,
      environmentId: envId,
      phase1UpdateId: attemptId,
      platform: host.platform,
      arch: host.arch,
      preflightEvidence: {
        attemptId,
        revision: input.targetRevision,
        packageId: pkg.packageId,
        environmentId: envId,
        unsavedDrafts: [],
        activeTerminals: [],
        inUse: false,
        recordedAt: new Date().toISOString(),
      },
      trialEnv: firstEnv.env,
      activeEnv: firstEnv.env,
      replaceEnv: true,
      trialTimeoutMs: input.trialTimeoutMs,
      activeReadyTimeoutMs: input.activeReadyTimeoutMs,
      onRecoverInventory: async () => {
        const midState = await readStableUpdateAttemptState(faultBaseDir, attemptId);
        firstReadyAt = midState?.readyAt ?? new Date().toISOString();
        writeDurableRehearsalMarker(stateV2Path, postConfirmMarker);
        recoveryInterruptions += 1;
        throw new Error(`${REHEARSAL_RECOVERY_INTERRUPT_MARKER}${attemptId}`);
      },
    };
    try {
      if (host.role === "vigilia") {
        await runVigiliaStableUpdate({ ...activateCommon, role: "vigilia" });
      } else {
        await runDesktopStableUpdate({ ...activateCommon, role: "desktop" });
      }
    } catch (cause) {
      const msg = cause instanceof Error ? cause.message : String(cause);
      if (!msg.includes(REHEARSAL_RECOVERY_INTERRUPT_MARKER)) {
        firstError = msg;
      }
    }
    firstReadyRecord = await readLatestActiveReadyRecord(faultBaseDir, attemptId);
    const interruptedState = await readStableUpdateAttemptState(faultBaseDir, attemptId);
    phaseDuringInterruption = interruptedState?.phase ?? null;
    if (firstReadyAt === null && interruptedState?.readyAt !== undefined) {
      firstReadyAt = interruptedState.readyAt;
    }
  } finally {
    const readyId =
      firstReadyRecord === undefined
        ? undefined
        : { pid: firstReadyRecord.pid, startTime: firstReadyRecord.startTime };
    await cleanupOwnedHostProcesses({
      baseDir: faultBaseDir,
      ...(readyId === undefined ? {} : { readyIdentity: readyId }),
    });
    await cleanupIsolatedChildProcessHome(input.realRoot, firstEnv.osHome);
  }

  // Pass 2: Resume strictly via Phase 2 `action: "recover"` (post-confirmation, rollback forbidden).
  const retryEnv = buildIsolatedChildProcessEnv({
    realRoot: input.realRoot,
    baseDir: faultBaseDir,
    label: `recint-2-${host.role}`,
  });
  const firstReadyMs = firstReadyAt !== null ? Date.parse(firstReadyAt) : Date.now();
  const retryStartedMs = Math.max(firstReadyMs, Date.now());

  let recoverOutcome: StableUpdateOutcome | undefined;
  let recoverError: string | undefined;
  let finalAttemptState: Awaited<ReturnType<typeof readStableUpdateAttemptState>>;
  let finalReadyRecord: Awaited<ReturnType<typeof readLatestActiveReadyRecord>>;
  let inventoryRecovery: PackagedInventoryRecoveryReport = {
    status: "unknown",
    mode: "unobserved",
    seededTurnCount: seededTurns.length,
    recoveredTurnCount: 0,
    pendingTurnCount: seededTurns.length,
    attemptStatus: null,
    observedViaControlEndpoint: false,
    reason: "recovery-did-not-commit",
  };
  let lastAgentRecovery: PackagedObservedInterval = {
    status: "unknown",
    reason: "recovery-did-not-commit",
  };
  let activeRetry: PackagedObservedInterval = {
    status: "unknown",
    reason: "recovery-did-not-commit",
  };

  try {
    if (firstError === undefined && recoveryInterruptions === 1) {
      const recoverCommon = {
        action: "recover" as const,
        attemptId,
        baseDir: faultBaseDir,
        packageDirectory: host.packageDirectory,
        databasePaths: databases,
        environmentId: envId,
        phase1UpdateId: attemptId,
        platform: host.platform,
        arch: host.arch,
        trialEnv: retryEnv.env,
        activeEnv: retryEnv.env,
        replaceEnv: true,
        trialTimeoutMs: input.trialTimeoutMs,
        activeReadyTimeoutMs: input.activeReadyTimeoutMs,
        onRecoverInventory: async () => {
          // Real runtime inventory recovery is observed immediately below while the recovered
          // active candidate process is live.
        },
      };
      try {
        recoverOutcome =
          host.role === "vigilia"
            ? await runVigiliaStableUpdate({ ...recoverCommon, role: "vigilia" })
            : await runDesktopStableUpdate({ ...recoverCommon, role: "desktop" });
      } catch (cause) {
        recoverError = cause instanceof Error ? cause.message : String(cause);
      }

      finalAttemptState = await readStableUpdateAttemptState(faultBaseDir, attemptId);
      finalReadyRecord = await readLatestActiveReadyRecord(faultBaseDir, attemptId);

      const committed =
        recoverOutcome !== undefined &&
        recoverOutcome.status === "committed" &&
        recoverOutcome.revision === input.targetRevision;

      if (committed) {
        if (seededTurns.length > 0) {
          const observed = await observeRuntimeInventoryRecovery({
            baseDir: faultBaseDir,
            attemptId,
            environmentId: envId,
            targetRevision: input.targetRevision,
            seededTurns,
            databasePaths: databases,
            firstReadyMs,
            timeoutMs: input.activeReadyTimeoutMs,
          });
          inventoryRecovery = observed.inventoryRecovery;
          lastAgentRecovery = observed.lastAgentRecovery;
          const finishedMs =
            observed.lastAgentRecovery.status === "measured"
              ? Date.parse(observed.lastAgentRecovery.finishedAt)
              : Date.now();
          activeRetry = measureInterval(retryStartedMs, Math.max(retryStartedMs, finishedMs));
        } else {
          const finishedMs = Math.max(retryStartedMs, Date.now());
          lastAgentRecovery = measureInterval(firstReadyMs, finishedMs);
          activeRetry = measureInterval(retryStartedMs, finishedMs);
        }
      }
    }
  } finally {
    const readyId =
      finalReadyRecord === undefined
        ? undefined
        : { pid: finalReadyRecord.pid, startTime: finalReadyRecord.startTime };
    await cleanupOwnedHostProcesses({
      baseDir: faultBaseDir,
      ...(readyId === undefined ? {} : { readyIdentity: readyId }),
    });
    await cleanupIsolatedChildProcessHome(input.realRoot, retryEnv.osHome);
  }

  const dataAfter = readDurableHostDataSnapshot({
    databases,
    attemptId,
    environmentId: envId,
  });
  const selectedRevision = (await readSelectedRevisionFile(faultBaseDir, "")) || null;
  const currentLinkTarget = NodeFS.existsSync(paths.currentLink)
    ? NodeFS.realpathSync(paths.currentLink)
    : null;
  const currentLinkMatchesStaged = currentLinkTarget === paths.revisionDir(input.targetRevision);

  const priorCheck = await verifyPriorPackageStillIntact({
    role: host.role,
    platform: host.platform,
    arch: host.arch,
    revisionDir: stagedBaseline.revisionDir,
    entrypointPath: stagedBaseline.entrypointPath,
    expectedSha256: stagedBaseline.sha256,
  });

  const preCutDataPreserved =
    dataBefore.integrityOk &&
    dataAfter.integrityOk &&
    dataAfter.markers.includes(preCutMarker) &&
    isPrefixPreserved(dataBefore.markers, dataAfter.markers) &&
    dataBefore.threadIds.every((id) => dataAfter.threadIds.includes(id));
  const postConfirmationDataPreserved = dataAfter.markers.includes(postConfirmMarker);

  const committed =
    recoverOutcome !== undefined &&
    recoverOutcome.status === "committed" &&
    recoverOutcome.revision === input.targetRevision &&
    finalAttemptState !== undefined &&
    finalAttemptState.phase === "committed" &&
    finalAttemptState.targetRevision === input.targetRevision &&
    finalAttemptState.confirmedAt !== undefined &&
    finalAttemptState.readyAt !== undefined;

  const activeReadyVerified =
    finalReadyRecord !== undefined &&
    finalReadyRecord.revision === input.targetRevision &&
    finalReadyRecord.role === host.role &&
    finalReadyRecord.attemptId === attemptId &&
    finalReadyRecord.pid > 0;

  const attemptStatePath = paths.attemptStateFile;
  const activeReadyPath = paths.activeReadyFile;
  const launcherRecordsPresent =
    attemptStatePath !== undefined &&
    activeReadyPath !== undefined &&
    NodeFS.existsSync(attemptStatePath) &&
    NodeFS.existsSync(activeReadyPath);

  const inventoryOk = seededTurns.length === 0 || inventoryRecovery.status === "measured";
  const firstReadyPreserved =
    firstReadyAt !== null &&
    lastAgentRecovery.status === "measured" &&
    lastAgentRecovery.startedAt === new Date(firstReadyMs).toISOString();

  const receiptPath = NodePath.join(paths.attemptDir!, "verified-receipt.json");
  if (
    committed &&
    activeReadyVerified &&
    launcherRecordsPresent &&
    finalReadyRecord !== undefined
  ) {
    await replaceFileDurably(
      receiptPath,
      `${JSON.stringify(
        {
          version: 1,
          scenario: "interrupted-recovery",
          attemptId,
          environmentId: envId,
          role: host.role,
          baseDir: faultBaseDir,
          requestedRevision: input.targetRevision,
          installedRevision: selectedRevision,
          installation: "committed",
          baselineRevision: baselinePkg.revision,
          recoveryInterruptions,
          phaseObservedDuringInterruption: phaseDuringInterruption,
          activePid: finalReadyRecord.pid,
          activeStartTime: finalReadyRecord.startTime,
          attemptStatePath,
          activeReadyPath,
          priorPackageImmutable: priorCheck.immutable,
          preCutDataPreserved,
          postConfirmationDataPreserved,
          firstReadyAt,
          lastAgentRecovery,
          activeRetry,
          inventoryRecovery,
          observedAt: new Date().toISOString(),
        },
        null,
        2,
      )}\n`,
    );
  }

  const passed =
    firstError === undefined &&
    recoverError === undefined &&
    recoveryInterruptions === 1 &&
    phaseDuringInterruption === "recovering-inventory" &&
    committed &&
    activeReadyVerified &&
    launcherRecordsPresent &&
    selectedRevision === input.targetRevision &&
    currentLinkMatchesStaged &&
    priorCheck.verified &&
    priorCheck.immutable &&
    preCutDataPreserved &&
    postConfirmationDataPreserved &&
    inventoryOk &&
    firstReadyPreserved;

  const reason = passed
    ? undefined
    : (firstError ??
      recoverError ??
      (recoveryInterruptions !== 1
        ? "recovery-interruption-not-reached"
        : phaseDuringInterruption !== "recovering-inventory"
          ? `unexpected-interruption-phase:${String(phaseDuringInterruption)}`
          : !committed
            ? `recovery-did-not-commit:${recoverOutcome?.status ?? "error"}`
            : !postConfirmationDataPreserved
              ? "post-confirmation-write-lost"
              : !preCutDataPreserved
                ? "pre-cut-data-not-preserved"
                : !inventoryOk
                  ? `inventory-recovery-failed:${inventoryRecovery.reason ?? "unmeasured"}`
                  : !firstReadyPreserved
                    ? "first-readiness-timestamp-not-preserved"
                    : "interrupted-recovery-checks-incomplete"));

  return {
    executed: true,
    passed,
    role: host.role,
    environmentId: envId,
    baseDir: faultBaseDir,
    attemptId,
    baselineRevision: baselinePkg.revision,
    candidateRevision: input.targetRevision,
    installation: recoverOutcome?.status ?? "error",
    selectedRevision,
    currentLinkMatchesStaged,
    recoveryInterruptions,
    phaseObservedDuringInterruption: phaseDuringInterruption,
    activeReadyVerified,
    ...(launcherRecordsPresent && attemptStatePath !== undefined ? { attemptStatePath } : {}),
    ...(launcherRecordsPresent && activeReadyPath !== undefined ? { activeReadyPath } : {}),
    ...(passed ? { durableReceiptPath: receiptPath } : {}),
    priorPackageImmutable: priorCheck.verified && priorCheck.immutable,
    preCutDataPreserved,
    postConfirmationDataPreserved,
    firstReadyAt,
    lastAgentRecovery,
    activeRetry,
    inventoryRecovery,
    dataBefore,
    dataAfter,
    ...(reason === undefined ? {} : { reason }),
  };
}

/**
 * Inspects and (unless `--inspect-only`) runs isolated Phase 2 default-launcher activation for
 * both hosts. When verified distinct baseline packages and `nextMain` are supplied, drives the
 * full Phase 4 coordinator rollout (peer outage, later `main`, laptop reconnection) plus real
 * packaged pre-confirmation migration rollback and post-confirmation interrupted recovery.
 */
export async function verifyPackagedArtifacts(input: {
  readonly root: string;
  readonly planPath: string;
  readonly revision?: string;
  readonly inspectOnly?: boolean;
  readonly outputPath?: string;
  readonly trialTimeoutMs?: number;
  readonly activeReadyTimeoutMs?: number;
}): Promise<PackagedVerificationReport | RefusalResult> {
  const rootCheck = validateIsolationRoot(input.root);
  if (!rootCheck.ok) return rootCheck.refusal;
  const realRoot = rootCheck.root;

  const planCheck = assertPathContainedInRoot(realRoot, input.planPath, "plan");
  if (!planCheck.ok) return planCheck.refusal;

  let resolvedOutput: string | undefined;
  if (input.outputPath !== undefined) {
    const outCheck = assertPathContainedInRoot(realRoot, input.outputPath, "output");
    if (!outCheck.ok) return outCheck.refusal;
    resolvedOutput = outCheck.resolved;
  }

  let rawPlan: unknown;
  try {
    rawPlan = JSON.parse(await NodeFSP.readFile(planCheck.resolved, "utf8"));
  } catch (cause) {
    return refuse(
      "invalid-plan",
      `Failed to read packaged plan: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }

  const parsed = parsePackagedPlan({
    realRoot,
    rawPlan,
    ...(input.revision === undefined ? {} : { revisionFlag: input.revision }),
  });
  if (!parsed.ok) return parsed.refusal;
  const {
    targetRevision,
    nextMainRevision,
    migrationFailureOn,
    interruptRecoveryOn,
    sourceRepoDir,
    candidatePathsFile,
    preparation,
    hosts,
  } = parsed;

  // P1-2: Before mutating or launching EITHER host, refuse unsafe copied state, settings, or secrets.
  if (input.inspectOnly !== true) {
    for (const host of hosts) {
      const safetyCheck = assertSafeIsolatedHostState({
        baseDir: host.baseDir,
        role: host.role,
      });
      if (!safetyCheck.ok) return safetyCheck.refusal;
    }
  }

  // Stage A: Complete file inspection on BOTH hosts before touching or launching either.
  const inspectStartedMs = Date.now();
  const inspected: Array<VerifiedHostInspection> = [];

  for (const host of hosts) {
    const verified = await verifyStablePackage({
      packageDirectory: host.packageDirectory,
      role: host.role,
      platform: host.platform,
      arch: host.arch,
    });
    if (!verified.ok) {
      return refuse(
        verified.reason,
        `Packaged artifact failed verification for ${host.role}: ${verified.reason}`,
      );
    }
    if (verified.pkg.revision !== targetRevision) {
      return refuse(
        "revision-mismatch",
        `Package revision for ${host.role} (${verified.pkg.revision}) does not match targetRevision (${targetRevision}).`,
      );
    }
    const digest = await sha256File(verified.pkg.entrypointPath);
    if (digest.sha256 !== verified.pkg.sha256) {
      return refuse(
        "package-integrity",
        `Entrypoint sha256 mismatch for ${host.role} at ${verified.pkg.entrypointPath}.`,
      );
    }
    const isElfBinary = await isElfHeader(verified.pkg.entrypointPath);
    const isRealArtifactKind = isRealArtifactKindForRole(host.role, verified.pkg.artifactKind);
    const isRealPackagedBinary = isRealArtifactKind && isElfBinary;

    // Resolve distinct verified baseline package: either explicit `baselinePackageDirectory` or
    // an already-staged distinct prior revision on disk.
    let priorRev: string | null = null;
    let priorPkg: VerifiedStablePackage | undefined;
    let priorSourceDirectory: string | undefined;
    let priorRevisionDir: string | undefined;
    let priorEntrypointPath: string | undefined;
    let priorSha256: string | undefined;
    let priorIsRealPackagedBinary: boolean | undefined;

    if (host.baselinePackageDirectory !== undefined) {
      const baselineVerified = await verifyStablePackage({
        packageDirectory: host.baselinePackageDirectory,
        role: host.role,
        platform: host.platform,
        arch: host.arch,
      });
      if (!baselineVerified.ok) {
        return refuse(
          baselineVerified.reason,
          `Baseline package failed verification for ${host.role}: ${baselineVerified.reason}`,
        );
      }
      if (baselineVerified.pkg.revision === targetRevision) {
        return refuse(
          "baseline-equals-candidate",
          `Baseline package for ${host.role} has the same revision (${targetRevision}) as the candidate; distinct baseline required.`,
        );
      }
      if (nextMainRevision !== undefined && baselineVerified.pkg.revision === nextMainRevision) {
        return refuse(
          "invalid-plan",
          `Baseline package revision for ${host.role} must be distinct from nextMain.revision.`,
        );
      }
      const baseDigest = await sha256File(baselineVerified.pkg.entrypointPath);
      if (baseDigest.sha256 !== baselineVerified.pkg.sha256) {
        return refuse(
          "package-integrity",
          `Baseline entrypoint sha256 mismatch for ${host.role} at ${baselineVerified.pkg.entrypointPath}.`,
        );
      }
      const baseIsElf = await isElfHeader(baselineVerified.pkg.entrypointPath);
      priorRev = baselineVerified.pkg.revision;
      priorPkg = baselineVerified.pkg;
      priorSourceDirectory = host.baselinePackageDirectory;
      priorSha256 = baseDigest.sha256;
      priorIsRealPackagedBinary =
        isRealArtifactKindForRole(host.role, baselineVerified.pkg.artifactKind) && baseIsElf;
    } else {
      const priorRevRaw = await readSelectedRevisionFile(host.baseDir, "");
      if (priorRevRaw.length > 0 && priorRevRaw !== targetRevision) {
        const priorDir = stableUpdatePaths(host.baseDir).revisionDir(priorRevRaw);
        const priorDirCheck = assertPathContainedInRoot(
          realRoot,
          priorDir,
          `${host.role}.priorRevisionDir`,
        );
        if (!priorDirCheck.ok) return priorDirCheck.refusal;
        const priorVerified = await verifyStablePackage({
          packageDirectory: priorDirCheck.resolved,
          role: host.role,
          platform: host.platform,
          arch: host.arch,
        });
        if (priorVerified.ok) {
          const baseIsElf = await isElfHeader(priorVerified.pkg.entrypointPath);
          priorRev = priorRevRaw;
          priorPkg = priorVerified.pkg;
          priorRevisionDir = priorDirCheck.resolved;
          priorEntrypointPath = priorVerified.pkg.entrypointPath;
          priorSha256 = (await sha256File(priorVerified.pkg.entrypointPath)).sha256;
          priorIsRealPackagedBinary =
            isRealArtifactKindForRole(host.role, priorVerified.pkg.artifactKind) && baseIsElf;
        }
      }
    }

    inspected.push({
      host,
      pkg: verified.pkg,
      inspection: {
        ok: true,
        revision: verified.pkg.revision,
        packageId: verified.pkg.packageId,
        artifactKind: verified.pkg.artifactKind ?? "unspecified",
        entrypointPath: verified.pkg.entrypointPath,
        entrypointSha256: digest.sha256,
        entrypointBytes: digest.size,
        isElfBinary,
        isRealPackagedBinary,
        onDiskEnvironmentId: host.environmentId,
        priorRevision: priorRev,
        ...(priorPkg === undefined ? {} : { priorPackageId: priorPkg.packageId }),
        ...(priorSha256 === undefined ? {} : { priorEntrypointSha256: priorSha256 }),
        ...(priorIsRealPackagedBinary === undefined ? {} : { priorIsRealPackagedBinary }),
      },
      priorState: {
        revision: priorRev,
        ...(priorPkg === undefined ? {} : { pkg: priorPkg }),
        ...(priorSourceDirectory === undefined ? {} : { sourceDirectory: priorSourceDirectory }),
        ...(priorRevisionDir === undefined ? {} : { revisionDir: priorRevisionDir }),
        ...(priorEntrypointPath === undefined ? {} : { entrypointPath: priorEntrypointPath }),
        ...(priorSha256 === undefined ? {} : { sha256: priorSha256 }),
        ...(priorIsRealPackagedBinary === undefined
          ? {}
          : { isRealPackagedBinary: priorIsRealPackagedBinary }),
      },
    });
  }
  const fileInspectionTiming = measureInterval(inspectStartedMs, Date.now());

  const vigiliaInspected = inspected.find((entry) => entry.host.role === "vigilia")!;
  const desktopInspected = inspected.find((entry) => entry.host.role === "desktop")!;

  // P1-6: Compute verifiable build identity (checkout source identity + bundled Vigilia web client digest).
  const sourceIdentityCheck = computeCheckoutSourceIdentity({
    expectedRevision: targetRevision,
    ...(sourceRepoDir === undefined ? {} : { repoRoot: sourceRepoDir }),
    ...(candidatePathsFile === undefined ? {} : { candidatePathsFile }),
  });
  const vigiliaClientDir = NodePath.join(vigiliaInspected.host.packageDirectory, "client");
  const vigiliaWebDigestCheck = computeWebAssetsDigest(vigiliaClientDir);
  const buildIdentity: PackagedBuildIdentity | undefined = sourceIdentityCheck.ok
    ? {
        version: 1,
        revision: targetRevision,
        sourceIdentity: sourceIdentityCheck.identity,
        ...(vigiliaWebDigestCheck.ok ? { webAssets: vigiliaWebDigestCheck.digest } : {}),
        packages: {
          vigilia: {
            packageId: vigiliaInspected.pkg.packageId,
            entrypointSha256: vigiliaInspected.inspection.entrypointSha256,
          },
          desktop: {
            packageId: desktopInspected.pkg.packageId,
            entrypointSha256: desktopInspected.inspection.entrypointSha256,
          },
        },
      }
    : undefined;

  if (input.inspectOnly === true) {
    const hostReports: ReadonlyArray<PackagedHostVerificationReport> = await Promise.all(
      inspected.map(async ({ host, pkg, inspection, priorState }) => {
        const paths = stableUpdatePaths(host.baseDir);
        const selectedRevision = (await readSelectedRevisionFile(host.baseDir, "")) || null;
        const activeRuntime = await readActiveRuntimeRecord(host.baseDir);
        const currentLinkTarget = NodeFS.existsSync(paths.currentLink)
          ? NodeFS.realpathSync(paths.currentLink)
          : null;
        return {
          role: host.role,
          environmentId: host.environmentId,
          revision: pkg.revision,
          packageId: pkg.packageId,
          classifiedAs: inspection.isRealPackagedBinary
            ? "real-packaged-artifact"
            : "synthetic-fixture-artifact",
          fileInspection: inspection,
          launchVerification: {
            executed: false,
            ok: false,
            usedDefaultLauncher: false,
            baseDir: host.baseDir,
            trialIpcVerified: false,
            activeReadyVerified: false,
            durableReceiptVerified: false,
            priorPackageVerified: priorState.pkg !== undefined,
            priorPackageImmutable: false,
            selectedRevision,
            currentLinkTarget,
            currentLinkMatchesStaged: currentLinkTarget === paths.revisionDir(targetRevision),
            stagedPayloadMatchesManifest: false,
            activeRuntimeRevision: activeRuntime?.revision ?? null,
            environmentId: host.environmentId,
            inventoryRecovery: {
              status: "unknown",
              mode: "unobserved",
              seededTurnCount: 0,
              recoveredTurnCount: 0,
              pendingTurnCount: 0,
              attemptStatus: null,
              observedViaControlEndpoint: false,
              reason: "inspect-only-requested",
            },
            reason: "inspect-only-requested",
          },
        } satisfies PackagedHostVerificationReport;
      }),
    );

    const report: PackagedVerificationReport = {
      status: "ok",
      mode: "file-inspection-only",
      runKind: "file-inspection-only",
      synthetic: !hostReports.every((h) => h.fileInspection.isRealPackagedBinary),
      verifiedForDeployment: false,
      targetRevision,
      observedAt: new Date().toISOString(),
      ...(buildIdentity === undefined ? {} : { buildIdentity }),
      preparation,
      fileInspectionTiming,
      hosts: hostReports,
      note: "File inspection completed without launching packaged runtimes. Run verify-packaged without --inspect-only to verify coordinated rollout, fault scenarios, trial IPC, active readiness, and runtime inventory recovery.",
    };
    if (resolvedOutput !== undefined) {
      await NodeFSP.mkdir(NodePath.dirname(resolvedOutput), { recursive: true, mode: 0o700 });
      await replaceFileDurably(resolvedOutput, `${JSON.stringify(report, null, 2)}\n`);
    }
    return report;
  }

  // Reject excessive isolation roots that would overflow Linux AF_UNIX sun_path (107 bytes)
  // for Chromium's SingletonSocket or Desktop's runtime socket before mutating either host.
  if (desktopInspected.host.platform === "linux") {
    const socketBudget = validateIsolatedDesktopSocketPathBudget(realRoot);
    if (!socketBudget.ok) {
      return socketBudget.refusal;
    }
  }

  // Stage B: Stage explicit baseline packages on both hosts before activation so prior-package
  // immutability and baseline-to-candidate transitions are genuinely exercised.
  const preparedEntries: Array<VerifiedHostInspection> = [];
  for (const entry of inspected) {
    if (entry.priorState.pkg !== undefined && entry.priorState.revisionDir === undefined) {
      const stagedBaseline = await stageBaselinePackageOnHost({
        baseDir: entry.host.baseDir,
        role: entry.host.role,
        pkg: entry.priorState.pkg,
      });
      preparedEntries.push({
        ...entry,
        priorState: {
          ...entry.priorState,
          revisionDir: stagedBaseline.revisionDir,
          entrypointPath: stagedBaseline.entrypointPath,
          sha256: stagedBaseline.sha256,
        },
      });
    } else {
      preparedEntries.push(entry);
    }
  }

  const trialTimeoutMs = input.trialTimeoutMs ?? 30_000;
  const activeReadyTimeoutMs = input.activeReadyTimeoutMs ?? 30_000;

  const hasVerifiedBaselinesOnBoth = preparedEntries.every(
    (entry) =>
      entry.priorState.pkg !== undefined &&
      entry.priorState.revision !== null &&
      entry.priorState.revisionDir !== undefined,
  );
  const runFullCoordinatedRollout = hasVerifiedBaselinesOnBoth && nextMainRevision !== undefined;

  let hostReports: Array<PackagedHostVerificationReport> = [];
  let coordinatedRollout: PackagedCoordinatedRolloutReport | undefined;
  let faultScenarios: PackagedFaultScenariosReport | undefined;

  if (runFullCoordinatedRollout) {
    // P1-4 Scenario 1: Drive the REAL Phase 4 coordinator with isolated peer outage, later `main`,
    // and laptop reconnection, executing the REAL Phase 2 launchers for both hosts.
    const vigEntry = preparedEntries.find((e) => e.host.role === "vigilia")!;
    const deskEntry = preparedEntries.find((e) => e.host.role === "desktop")!;
    const entryById = new Map<string, VerifiedHostInspection>([
      [vigEntry.host.environmentId, vigEntry],
      [deskEntry.host.environmentId, deskEntry],
    ]);
    const reportById = new Map<string, PackagedHostVerificationReport>();
    const receipts = new Map<string, StableUpdateInstallerReceipt>();
    const checkpoints: Array<PackagedRolloutCheckpoint> = [];
    const downloadStartById = new Map<string, number>();

    const coordStateRoot = await NodeFSP.mkdtemp(NodePath.join(realRoot, ".packaged-coordinator-"));
    let observedMain = targetRevision;
    const hostConnections = new Map<string, "offline" | "unmetered">([
      [vigEntry.host.environmentId, "unmetered"],
      [deskEntry.host.environmentId, "unmetered"],
    ]);
    let peerReconnectedRecorded = false;

    const {
      AuthSessionId,
      Clock,
      DateTime,
      RunId,
      ThreadId,
      Effect,
      makeStableUpdateCoordinator,
      SupervisorPortError,
      nodeLayer,
    } = await loadCoordinatorRuntime();

    try {
      const coordinatorProgram = Effect.scoped(
        Effect.gen(function* () {
          const coordinator = yield* makeStableUpdateCoordinator({
            stateDirectory: NodePath.join(coordStateRoot, "state"),
            source: COORDINATOR_TRUSTED_SOURCE,
            quietPeriodMs: 0,
            hosts: {
              vigilia: vigEntry.host.environmentId,
              laptop: deskEntry.host.environmentId,
            },
            readMain: Effect.sync(() => observedMain),
            build: (request) =>
              request.revision === targetRevision
                ? Effect.succeed({
                    source: COORDINATOR_TRUSTED_SOURCE,
                    packages: {
                      [vigEntry.host.environmentId]: vigEntry.host.packageDirectory,
                      [deskEntry.host.environmentId]: deskEntry.host.packageDirectory,
                    },
                  })
                : Effect.fail(
                    new SupervisorPortError({
                      operation: "build",
                      reason: `Background build unavailable for unbuilt nextMain revision ${request.revision}`,
                    }),
                  ),
            readChecks: (revision) => Effect.succeed({ revision, status: "passed" as const }),
            readHost: (environmentId) =>
              Effect.promise(async (): Promise<StableUpdateHostObservation> => {
                const entry = entryById.get(environmentId);
                if (entry === undefined) throw new Error(`Unknown host ${environmentId}`);
                const installedRevision = await readSelectedRevisionFile(
                  entry.host.baseDir,
                  entry.priorState.revision ?? "",
                );
                return {
                  installedRevision,
                  connection: hostConnections.get(environmentId) ?? "offline",
                  work: { unsavedDrafts: [], activeTerminals: [], inUse: false },
                };
              }),
            download: Effect.fn("PackagedRehearsal.download")(function* (request) {
              const startedMs = yield* Clock.currentTimeMillis;
              downloadStartById.set(request.environmentId, startedMs);
              const dlDir = NodePath.join(
                coordStateRoot,
                "downloads",
                request.environmentId,
                request.revision,
              );
              yield* Effect.promise(async () => {
                await NodeFSP.rm(dlDir, { recursive: true, force: true });
                await NodeFSP.mkdir(NodePath.dirname(dlDir), { recursive: true, mode: 0o700 });
                await NodeFSP.cp(request.packageDirectory, dlDir, {
                  recursive: true,
                  dereference: false,
                });
              });
              return dlDir;
            }),
            handoff: Effect.fn("PackagedRehearsal.handoff")(function* (request) {
              const entry = entryById.get(request.environmentId);
              if (entry === undefined) {
                return yield* Effect.die(
                  new Error(`Unknown handoff host ${request.environmentId}`),
                );
              }
              if (request.revision !== targetRevision) {
                return yield* Effect.die(
                  new Error(`Unexpected handoff for unpinned revision ${request.revision}`),
                );
              }
              if (
                entry.host.environmentId === deskEntry.host.environmentId &&
                !peerReconnectedRecorded
              ) {
                peerReconnectedRecorded = true;
                checkpoints.push({
                  kind: "peer-reconnected",
                  environmentId: entry.host.environmentId,
                  requestedRevision: request.revision,
                  observedAt: DateTime.formatIso(yield* DateTime.now),
                });
              }
              const attemptId = `verify-packaged-${entry.host.role}-${NodeCrypto.randomUUID().slice(0, 8)}`;
              const hostReport = yield* Effect.promise(() =>
                executeSingleHostPackagedActivation({
                  realRoot,
                  entry,
                  targetRevision: request.revision,
                  attemptId,
                  ...(downloadStartById.get(entry.host.environmentId) === undefined
                    ? {}
                    : { transferStartedMs: downloadStartById.get(entry.host.environmentId)! }),
                  trialTimeoutMs,
                  activeReadyTimeoutMs,
                }),
              );
              reportById.set(entry.host.environmentId, hostReport);
              const fallbackNowIso = DateTime.formatIso(yield* DateTime.now);
              const startedAt =
                hostReport.launchVerification.timings?.downtime.status === "measured"
                  ? hostReport.launchVerification.timings.downtime.startedAt
                  : fallbackNowIso;
              const finishedAt =
                hostReport.launchVerification.timings?.downtime.status === "measured"
                  ? hostReport.launchVerification.timings.downtime.finishedAt
                  : startedAt;
              receipts.set(entry.host.environmentId + request.updateId, {
                requestedRevision: request.revision,
                installedRevision: hostReport.launchVerification.selectedRevision ?? "",
                installation:
                  hostReport.launchVerification.installation === "committed"
                    ? "committed"
                    : "rolled-back",
                startedAt,
                finishedAt,
                inventory: {
                  environmentId: entry.host.environmentId,
                  updateId: request.updateId,
                  packageId: request.packageId,
                  status: "recovering",
                  blockers: [],
                  turns: (hostReport.launchVerification.inventoryRecovery.turns ?? []).map(
                    (turn) => ({
                      threadId: ThreadId.make(turn.threadId),
                      originalRunId: RunId.make(turn.originalRunId),
                      ...(turn.continuationRunId === null
                        ? {}
                        : { continuationRunId: RunId.make(turn.continuationRunId) }),
                      outcome:
                        turn.outcome === "resumed" ||
                        turn.outcome === "completed" ||
                        turn.outcome === "stopped"
                          ? turn.outcome
                          : "pending",
                    }),
                  ),
                },
              });
            }),
            readInstallation: (environmentId, updateId) =>
              Effect.sync(() => receipts.get(environmentId + updateId)),
            readPullRequests: () => Effect.succeed({ complete: false, entries: [] }),
          });

          // Prepare candidate on coordinator, then authorize once.
          yield* coordinator.reconcile;
          yield* coordinator.reconcile;

          const attempt = yield* coordinator.authorize({
            revision: targetRevision,
            actor: {
              sessionId: AuthSessionId.make("phase-six-packaged-operator"),
              clientSurface: "desktop",
            },
            idempotencyKey: `phase-six-packaged:${targetRevision}`,
          });
          checkpoints.push({
            kind: "authorized",
            revision: attempt.revision,
            updateId: attempt.updateId,
            observedAt: DateTime.formatIso(yield* DateTime.now),
          });

          // Drop laptop offline -> Vigilia activates candidate alone while laptop stays on baseline.
          hostConnections.set(deskEntry.host.environmentId, "offline");
          yield* coordinator.reconcile;
          yield* coordinator.reconcile;

          const offlineInstalled = yield* Effect.promise(() =>
            readSelectedRevisionFile(deskEntry.host.baseDir, deskEntry.priorState.revision ?? ""),
          );
          checkpoints.push({
            kind: "peer-offline",
            environmentId: deskEntry.host.environmentId,
            installedRevision: offlineInstalled,
            observedAt: DateTime.formatIso(yield* DateTime.now),
          });

          // Advance main to nextMainRevision while laptop is offline; coordinator must NOT auto-authorize it.
          observedMain = nextMainRevision;
          checkpoints.push({
            kind: "main-advanced",
            revision: nextMainRevision,
            observedAt: DateTime.formatIso(yield* DateTime.now),
          });

          // Reconnect laptop -> coordinator hands off the pinned targetRevision (NOT nextMainRevision).
          hostConnections.set(deskEntry.host.environmentId, "unmetered");
          yield* coordinator.reconcile;
          yield* coordinator.reconcile;

          const history = yield* coordinator.history;
          return { attempt, history };
        }),
      ).pipe(Effect.provide(nodeLayer));

      const { attempt, history } = await Effect.runPromise(coordinatorProgram);
      hostReports = [vigEntry, deskEntry]
        .map((entry) => reportById.get(entry.host.environmentId))
        .filter((entry): entry is PackagedHostVerificationReport => entry !== undefined);

      const kinds = checkpoints.map((c) => c.kind);
      const offlineCp = checkpoints.find((c) => c.kind === "peer-offline");
      const mainCp = checkpoints.find((c) => c.kind === "main-advanced");
      const reconnectCp = checkpoints.find((c) => c.kind === "peer-reconnected");
      const rolloutPassed =
        history.length === 1 &&
        attempt.revision === targetRevision &&
        kinds.join(",") === "authorized,peer-offline,main-advanced,peer-reconnected" &&
        offlineCp?.installedRevision === deskEntry.priorState.revision &&
        mainCp?.revision === nextMainRevision &&
        reconnectCp?.requestedRevision === targetRevision &&
        hostReports.length === 2;

      coordinatedRollout = {
        executed: true,
        passed: rolloutPassed,
        updateId: attempt.updateId,
        authorizedRevision: attempt.revision,
        nextMainRevision,
        authorizationCount: history.length,
        offlineHostId: deskEntry.host.environmentId,
        checkpoints,
        ...(rolloutPassed ? {} : { reason: "coordinated-rollout-sequence-incomplete" }),
      };
    } finally {
      await NodeFSP.rm(coordStateRoot, { recursive: true, force: true }).catch(() => undefined);
    }

    // P1-4 Scenarios 2 & 3: Real packaged migration rollback + post-confirmation interrupted recovery.
    const migrationHostEntry = preparedEntries.find((e) => e.host.role === migrationFailureOn)!;
    const interruptHostEntry = preparedEntries.find((e) => e.host.role === interruptRecoveryOn)!;
    const migrationRollback = await executePackagedMigrationRollbackScenario({
      realRoot,
      entry: migrationHostEntry,
      targetRevision,
      trialTimeoutMs,
      activeReadyTimeoutMs,
    });
    const interruptedRecovery = await executePackagedInterruptedRecoveryScenario({
      realRoot,
      entry: interruptHostEntry,
      targetRevision,
      trialTimeoutMs,
      activeReadyTimeoutMs,
    });
    faultScenarios = { migrationRollback, interruptedRecovery };
  } else {
    // Partial launch-only mode (missing verified baselines and/or nextMain): activate both hosts
    // directly while keeping `verifiedForDeployment: false` and naming what evidence is missing.
    for (const entry of preparedEntries) {
      const attemptId = `verify-packaged-${entry.host.role}-${NodeCrypto.randomUUID().slice(0, 8)}`;
      hostReports.push(
        await executeSingleHostPackagedActivation({
          realRoot,
          entry,
          targetRevision,
          attemptId,
          trialTimeoutMs,
          activeReadyTimeoutMs,
        }),
      );
    }
  }

  const allLaunchVerified =
    hostReports.length === 2 && hostReports.every((entry) => entry.launchVerification.ok);
  const anyInventoryFailed = hostReports.some(
    (entry) => entry.launchVerification.inventoryRecovery.status === "failed",
  );
  const allInventoryMeasured =
    hostReports.length === 2 &&
    hostReports.every((entry) => entry.launchVerification.inventoryRecovery.status === "measured");
  const allPriorPackagesVerifiedAndImmutable =
    hostReports.length === 2 &&
    hostReports.every(
      (entry) =>
        entry.launchVerification.priorPackageVerified &&
        entry.launchVerification.priorPackageImmutable &&
        entry.fileInspection.priorRevision !== null &&
        entry.fileInspection.priorRevision !== targetRevision,
    );
  const allBaselinesRealPackaged =
    hostReports.length === 2 &&
    hostReports.every((entry) => entry.fileInspection.priorIsRealPackagedBinary === true);
  const preparationMeasured = preparation.status === "measured";
  const allRealPackagedBinaries =
    hostReports.length === 2 &&
    hostReports.every((entry) => entry.fileInspection.isRealPackagedBinary);
  const sourceIdentityMatched = buildIdentity?.sourceIdentity.matched === true;
  const webAssetsPresent = buildIdentity?.webAssets !== undefined;
  const coordinatedRolloutPassed = coordinatedRollout?.passed === true;
  const migrationRollbackPassed = faultScenarios?.migrationRollback.passed === true;
  const interruptedRecoveryPassed = faultScenarios?.interruptedRecovery.passed === true;
  const anyFaultScenarioFailed =
    (coordinatedRollout !== undefined && !coordinatedRollout.passed) ||
    (faultScenarios !== undefined &&
      (!faultScenarios.migrationRollback.passed || !faultScenarios.interruptedRecovery.passed));

  const missingEvidence: Array<string> = [];
  if (!preparationMeasured) missingEvidence.push("measured-package-preparation");
  if (!allInventoryMeasured) missingEvidence.push("runtime-inventory-recovery");
  if (!allPriorPackagesVerifiedAndImmutable) {
    missingEvidence.push("verified-distinct-baseline-packages");
  }
  if (allRealPackagedBinaries && !allBaselinesRealPackaged) {
    missingEvidence.push("real-packaged-baseline-binaries");
  }
  if (!coordinatedRolloutPassed) missingEvidence.push("packaged-coordinated-rollout");
  if (!migrationRollbackPassed) missingEvidence.push("packaged-migration-rollback");
  if (!interruptedRecoveryPassed) missingEvidence.push("packaged-interrupted-recovery");
  if (!sourceIdentityMatched) missingEvidence.push("matched-checkout-source-identity");
  if (allRealPackagedBinaries && !webAssetsPresent) {
    missingEvidence.push("packaged-vigilia-web-assets-digest");
  }

  const verifiedForDeployment =
    allLaunchVerified &&
    !anyInventoryFailed &&
    !anyFaultScenarioFailed &&
    allInventoryMeasured &&
    allPriorPackagesVerifiedAndImmutable &&
    allBaselinesRealPackaged &&
    preparationMeasured &&
    allRealPackagedBinaries &&
    sourceIdentityMatched &&
    webAssetsPresent &&
    coordinatedRolloutPassed &&
    migrationRollbackPassed &&
    interruptedRecoveryPassed;

  const report: PackagedVerificationReport =
    !allLaunchVerified || anyInventoryFailed || anyFaultScenarioFailed
      ? {
          status: "failed",
          mode: "packaged-launch-failed",
          runKind: "packaged-launch-failed",
          synthetic: !allRealPackagedBinaries,
          verifiedForDeployment: false,
          targetRevision,
          observedAt: new Date().toISOString(),
          ...(buildIdentity === undefined ? {} : { buildIdentity }),
          preparation,
          fileInspectionTiming,
          hosts: hostReports,
          ...(coordinatedRollout === undefined ? {} : { coordinatedRollout }),
          ...(faultScenarios === undefined ? {} : { faultScenarios }),
          ...(missingEvidence.length === 0 ? {} : { missingEvidence }),
          note: anyInventoryFailed
            ? "One or more hosts failed runtime inventory recovery of seeded Phase 1 turns; deployment remains blocked."
            : anyFaultScenarioFailed
              ? "One or more packaged rollout or fault scenarios (coordinated rollout, migration rollback, or interrupted recovery) failed; deployment remains blocked."
              : "One or more hosts failed isolated Phase 2 trial IPC or active readiness verification; deployment remains blocked.",
        }
      : verifiedForDeployment
        ? {
            status: "passed",
            mode: "packaged-real",
            runKind: "packaged-real",
            synthetic: false,
            verifiedForDeployment: true,
            targetRevision,
            observedAt: new Date().toISOString(),
            ...(buildIdentity === undefined ? {} : { buildIdentity }),
            preparation,
            fileInspectionTiming,
            hosts: hostReports,
            ...(coordinatedRollout === undefined ? {} : { coordinatedRollout }),
            ...(faultScenarios === undefined ? {} : { faultScenarios }),
            note: "Both Vigilia and Desktop packaged fork ELF binaries passed coordinated rollout (peer outage, later main, laptop reconnect), pre-confirmation migration rollback, post-confirmation interrupted recovery, trial IPC, active readiness, runtime inventory recovery, durable receipts, build provenance, and prior-package immutability verification.",
          }
        : allRealPackagedBinaries
          ? {
              status: "ok",
              mode: "packaged-launch-only",
              runKind: "packaged-launch-only",
              synthetic: false,
              verifiedForDeployment: false,
              targetRevision,
              observedAt: new Date().toISOString(),
              ...(buildIdentity === undefined ? {} : { buildIdentity }),
              preparation,
              fileInspectionTiming,
              hosts: hostReports,
              ...(coordinatedRollout === undefined ? {} : { coordinatedRollout }),
              ...(faultScenarios === undefined ? {} : { faultScenarios }),
              ...(missingEvidence.length === 0 ? {} : { missingEvidence }),
              note: `Both hosts passed packaged launch, but full deployment evidence is incomplete (${missingEvidence.join(", ")}); deployment remains blocked.`,
            }
          : {
              status: "passed",
              mode: "synthetic-executable-rehearsal",
              runKind: "synthetic-rehearsal",
              synthetic: true,
              verifiedForDeployment: false,
              targetRevision,
              observedAt: new Date().toISOString(),
              ...(buildIdentity === undefined ? {} : { buildIdentity }),
              preparation,
              fileInspectionTiming,
              hosts: hostReports,
              ...(coordinatedRollout === undefined ? {} : { coordinatedRollout }),
              ...(faultScenarios === undefined ? {} : { faultScenarios }),
              ...(missingEvidence.length === 0 ? {} : { missingEvidence }),
              note: "Both hosts passed isolated Phase 2 default-launcher rehearsal on executable test fixtures, not compiled fork ELF binaries; deployment remains blocked until run against real packaged fork builds.",
            };

  if (resolvedOutput !== undefined) {
    await NodeFSP.mkdir(NodePath.dirname(resolvedOutput), { recursive: true, mode: 0o700 });
    await replaceFileDurably(resolvedOutput, `${JSON.stringify(report, null, 2)}\n`);
  }
  return report;
}
