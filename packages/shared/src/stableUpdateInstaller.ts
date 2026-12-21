// oxlint-disable effecttsgo/node-builtin-import -- Shared with Effect-free standalone update launchers.
// oxlint-disable effecttsgo/global-timers -- Standalone update launchers bound process termination and readiness waits with plain timers.
// oxlint-disable effecttsgo/global-date -- Standalone update launchers record timestamps without an Effect clock.
// oxlint-disable effecttsgo/global-fetch -- Standalone update launchers probe local loopback HTTP control endpoints without an Effect runtime.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeWorkerThreads from "node:worker_threads";

import { compareSemverVersions, parseSemver } from "./semver.ts";
import { INSTALLED_T3_CODE_HOME_DIR_NAME } from "./stateHome.ts";
import {
  cloneFileReflink,
  createImmutableSnapshot,
  measureDatabaseFamilyBytes,
  pathExists,
  readValidSnapshotManifest,
  replaceFileDurably,
  restoreImmutableSnapshot,
  sha256File,
  syncDirectory,
  syncFile,
  verifySqliteIntegrity,
} from "./stableUpdateSnapshot.ts";

export const STABLE_UPDATE_PRODUCT = "mesura-code" as const;
export const STABLE_UPDATE_CHANNEL = "stable" as const;
export const STABLE_UPDATE_TRIAL_CONTEXT_ENV = "MESURA_STABLE_UPDATE_TRIAL_CONTEXT";
export const STABLE_UPDATE_ACTIVE_CONTEXT_ENV = "MESURA_STABLE_UPDATE_ACTIVE_CONTEXT";
export const STABLE_UPDATE_REVISION_ENV = "MESURA_STABLE_UPDATE_REVISION";
export const STABLE_UPDATE_ROLE_ENV = "MESURA_STABLE_UPDATE_ROLE";
export const STABLE_UPDATE_MIN_DISK_HEADROOM_BYTES = 64 * 1024 * 1024;
export const STABLE_UPDATE_PREFLIGHT_MAX_AGE_MS = 5 * 60_000;
export const STABLE_UPDATE_ACTIVE_READY_TIMEOUT_MS = 60_000;
export const STABLE_UPDATE_DEFAULT_DATABASES = ["state.sqlite", "statev2.sqlite"] as const;

const REVISION_PATTERN = /^[0-9a-f]{40}$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const ATTEMPT_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
const BOOT_QUALIFIED_START_TIME_PATTERN = /^[^\s:]+:\d+$/;
const TERMINATE_GRACE_MS = 5_000;
const TRIAL_TIMEOUT_MS = 5 * 60_000;
const MAX_FUTURE_CLOCK_SKEW_MS = 60_000;

export type StableUpdateHostRole = "vigilia" | "desktop";
export type StableUpdateAction = "activate" | "recover" | "retry-thread" | "rollback";
export type StableUpdateBlocker =
  | "package-identity"
  | "package-integrity"
  | "incompatible"
  | "disk-space"
  | "migration"
  | "draft"
  | "terminal"
  | "active-use";

export type StableUpdateRefusalReason =
  | StableUpdateBlocker
  | "already-committed"
  | "concurrent-activation"
  | "unsafe-path"
  | "no-active-attempt"
  | "invalid-request";

export type StableUpdateArtifactKind = "server-runtime" | "linux-appimage" | "linux-bundle";

export interface VerifiedStablePackageFile {
  readonly path: string;
  readonly sha256: string;
}

export interface VerifiedStablePackage {
  readonly packageDirectory: string;
  readonly manifestPath: string;
  readonly manifestSha256: string;
  readonly product: typeof STABLE_UPDATE_PRODUCT;
  readonly channel: typeof STABLE_UPDATE_CHANNEL;
  readonly revision: string;
  readonly platform: string;
  readonly arch: string;
  readonly role: StableUpdateHostRole;
  readonly entrypoint: string;
  readonly entrypointPath: string;
  readonly sha256: string;
  readonly files: ReadonlyArray<VerifiedStablePackageFile>;
  readonly packageId: string;
  readonly version?: string;
  readonly minCompatibleVersion?: string;
  readonly supportedProtocolVersions?: ReadonlyArray<number>;
  readonly minSchemaVersion?: number;
  readonly maxSchemaVersion?: number;
  readonly requiredDiskBytes?: number;
  readonly artifactKind?: StableUpdateArtifactKind;
  readonly totalPackageBytes: number;
}

export interface StableUpdateWorkState {
  readonly unsavedDrafts: ReadonlyArray<string>;
  readonly activeTerminals: ReadonlyArray<string>;
  readonly inUse: boolean;
}

export interface VerifiedProcessIdentity {
  readonly pid: number;
  readonly startTime: string;
}

export interface StableUpdateStagedArtifact {
  readonly revision: string;
  readonly revisionDir: string;
  readonly entrypoint: string;
  readonly entrypointPath: string;
  readonly sha256: string;
  readonly files?: ReadonlyArray<VerifiedStablePackageFile>;
  readonly packageId: string;
  readonly version?: string;
  readonly artifactKind?: StableUpdateArtifactKind;
}

export interface StableUpdatePreviousTarget {
  readonly revision: string;
  readonly revisionDir?: string;
  readonly entrypointPath?: string;
  readonly sha256?: string;
  readonly installArtifactBackupPath?: string;
  readonly installArtifactSha256?: string;
}

export interface StableUpdateLaunchSpec {
  readonly installArtifactPath?: string;
  readonly trialCommand?: string;
  readonly trialArgs?: ReadonlyArray<string>;
  readonly activeCommand?: string;
  readonly activeArgs?: ReadonlyArray<string>;
  readonly previousActiveCommand?: string;
  readonly previousActiveArgs?: ReadonlyArray<string>;
  readonly environmentId?: string;
  readonly phase1UpdateId?: string;
}

export interface StableUpdateActiveContext {
  readonly mode: "target" | "rollback";
  readonly state: StableUpdateAttemptState;
}

export interface StableUpdateRecoveryContext {
  readonly state: StableUpdateAttemptState;
  readonly originalRunId?: string;
}

export interface StableUpdateTrialCallbacks {
  readonly onSpawned?: (identity: VerifiedProcessIdentity) => Promise<void>;
}

export interface StableUpdateHost {
  readonly selectedRevision: () => Promise<string>;
  readonly installedVersion?: () => Promise<string | undefined>;
  readonly availableBytes: () => Promise<number>;
  readonly checkMigration: (pkg: VerifiedStablePackage) => Promise<boolean>;
  readonly inspectWork: (pkg?: VerifiedStablePackage) => Promise<StableUpdateWorkState>;
  readonly stopPrevious: () => Promise<void>;
  readonly cloneFile: (source: string, destination: string) => Promise<boolean>;
  readonly startTrial: (
    pkg: VerifiedStablePackage,
    callbacks?: StableUpdateTrialCallbacks,
  ) => Promise<void>;
  readonly startActive: (
    revision: string,
    pkg?: VerifiedStablePackage,
    context?: StableUpdateActiveContext,
  ) => Promise<void>;
  readonly recoverInventory: (
    revision: string,
    threadId?: string,
    context?: StableUpdateRecoveryContext,
  ) => Promise<void>;
}

export interface StableUpdateRunInput {
  readonly role: StableUpdateHostRole;
  readonly action: StableUpdateAction;
  readonly attemptId: string;
  readonly baseDir: string;
  readonly packageDirectory?: string;
  readonly databasePaths?: ReadonlyArray<string>;
  readonly threadId?: string;
  readonly originalRunId?: string;
  readonly platform?: string;
  readonly arch?: string;
  readonly environmentId?: string;
  readonly phase1UpdateId?: string;
  readonly previousOwner?: VerifiedProcessIdentity;
  readonly previousAppOwner?: VerifiedProcessIdentity;
  readonly handoffCoordinated?: boolean;
  /** Keep parent IPC open after handoff-owned so a supervising service launcher can own startActive. */
  readonly keepIpcConnected?: boolean;
  readonly launchSpec?: StableUpdateLaunchSpec;
  readonly host: StableUpdateHost;
}

export interface StableUpdateOutcome {
  readonly status: "refused" | "rolled-back" | "committed";
  readonly revision: string;
  readonly reason?: StableUpdateRefusalReason;
}

export type StableUpdateAttemptPhase =
  | "handoff-pending"
  | "preparing-shutdown"
  | "shutdown-confirmed"
  | "snapshotting"
  | "snapshot-complete"
  | "trial"
  | "rolling-back"
  | "rollback-restored"
  | "rolled-back"
  | "confirmed"
  | "active-started"
  | "recovering-inventory"
  | "committed";

export interface StableUpdateAttemptState {
  readonly version: 1;
  readonly attemptId: string;
  readonly role: StableUpdateHostRole;
  readonly previousRevision: string;
  readonly targetRevision: string;
  readonly packageId: string;
  readonly packageDirectory: string;
  readonly databasePaths: ReadonlyArray<string>;
  readonly phase: StableUpdateAttemptPhase;
  readonly shutdownConfirmed: boolean;
  readonly snapshotComplete: boolean;
  readonly startedAt?: string;
  readonly confirmedAt?: string;
  readonly readyAt?: string;
  readonly failureReason?: string;
  readonly environmentId?: string;
  readonly phase1UpdateId?: string;
  readonly previousOwner?: VerifiedProcessIdentity;
  readonly previousAppOwner?: VerifiedProcessIdentity;
  readonly stagedTarget?: StableUpdateStagedArtifact;
  readonly previousTarget?: StableUpdatePreviousTarget;
  readonly launchSpec?: StableUpdateLaunchSpec;
  readonly activeTrialProcess?: VerifiedProcessIdentity;
  readonly retriedThreadIds: ReadonlyArray<string>;
  readonly updatedAt: string;
}

export interface StableUpdateActivePointer {
  readonly attemptId: string;
  readonly role: StableUpdateHostRole;
  readonly updatedAt: string;
}

export interface StableUpdateTrialContext {
  readonly attemptId: string;
  readonly revision: string;
  readonly fromRevision: string;
  readonly role: StableUpdateHostRole;
  readonly baseDir: string;
  readonly nonce: string;
}

export interface StableUpdateActiveLaunchContext {
  readonly attemptId: string;
  readonly revision: string;
  readonly role: StableUpdateHostRole;
  readonly baseDir: string;
  readonly nonce: string;
  readonly readyFile: string;
}

export interface StableUpdateActiveLaunchTicket {
  readonly version: 1;
  readonly attemptId: string;
  readonly revision: string;
  readonly role: StableUpdateHostRole;
  readonly baseDir: string;
  readonly mode: "target" | "rollback";
  readonly nonce: string;
  readonly readyFile: string;
  readonly installer: VerifiedProcessIdentity;
  readonly createdAt: string;
}

export interface StableUpdateTrialLaunchTicket {
  readonly version: 1;
  readonly attemptId: string;
  readonly revision: string;
  readonly role: StableUpdateHostRole;
  readonly baseDir: string;
  readonly nonce: string;
  readonly installer: VerifiedProcessIdentity;
  readonly createdAt: string;
}

export interface StableUpdateActiveReadyRecord {
  readonly type: "active-ready";
  readonly attemptId: string;
  readonly revision: string;
  readonly role: StableUpdateHostRole;
  readonly baseDir: string;
  readonly stateDir?: string;
  readonly nonce: string;
  readonly pid: number;
  readonly startTime: string;
  readonly environmentId?: string;
  readonly origin?: string;
  readonly controlToken?: string;
  readonly phase1Recovered?: boolean;
}

export interface StableUpdateServerControlRecord {
  readonly version: 1;
  readonly pid: number;
  readonly startTime: string;
  readonly baseDir: string;
  readonly stateDir?: string;
  readonly environmentId: string;
  readonly origin: string;
  readonly token: string;
  readonly revision?: string;
  readonly role?: StableUpdateHostRole;
  readonly updatedAt: string;
}

export interface StableUpdateActiveRuntimeRecord {
  readonly version: 1;
  readonly revision: string;
  readonly revisionDir: string;
  readonly entrypointPath: string;
  readonly sha256: string;
  readonly command: string;
  readonly args?: ReadonlyArray<string>;
  readonly packageVersion?: string;
  readonly updatedAt: string;
}

export interface StableUpdatePreflightEvidence {
  readonly attemptId?: string;
  readonly revision?: string;
  readonly packageId?: string;
  readonly environmentId?: string;
  readonly owner?: VerifiedProcessIdentity;
  readonly unsavedDrafts: ReadonlyArray<string>;
  readonly activeTerminals: ReadonlyArray<string>;
  readonly inUse: boolean;
  readonly recordedAt?: string;
}

export function stableUpdatePaths(baseDir: string, attemptId?: string, stateDir?: string) {
  const root = NodePath.join(baseDir, "runtime", "stable-update");
  const attemptsDir = NodePath.join(root, "attempts");
  const revisionsDir = NodePath.join(root, "revisions");
  const resolvedStateDir = stateDir ?? NodePath.join(baseDir, "userdata");
  const attemptDir = attemptId === undefined ? undefined : NodePath.join(attemptsDir, attemptId);
  return {
    root,
    attemptsDir,
    revisionsDir,
    selectedRevisionFile: NodePath.join(root, "selected-revision"),
    activeRuntimeFile: NodePath.join(root, "active-runtime.json"),
    currentLink: NodePath.join(root, "current"),
    activeAttemptFile: NodePath.join(root, "active-attempt.json"),
    preflightEvidenceFile: NodePath.join(root, "preflight-evidence.json"),
    serverControlFile: NodePath.join(resolvedStateDir, "stable-update-control.json"),
    desktopHandoffBridgeFile: NodePath.join(resolvedStateDir, "desktop-handoff-bridge.json"),
    installerLockFile: NodePath.join(root, "installer.lock.sqlite"),
    serverOwnerLockFile: NodePath.join(resolvedStateDir, "server-owner.sqlite"),
    serverRuntimeFile: NodePath.join(resolvedStateDir, "server-runtime.json"),
    environmentIdFile: NodePath.join(resolvedStateDir, "environment-id"),
    providerProcessesDir: NodePath.join(resolvedStateDir, "provider-processes"),
    attemptDir,
    attemptStateFile:
      attemptDir === undefined ? undefined : NodePath.join(attemptDir, "state.json"),
    snapshotDir: attemptDir === undefined ? undefined : NodePath.join(attemptDir, "snapshot"),
    restoreMarkerFile:
      attemptDir === undefined ? undefined : NodePath.join(attemptDir, ".restore-pending"),
    trialLaunchFile:
      attemptDir === undefined ? undefined : NodePath.join(attemptDir, "trial-launch.json"),
    activeLaunchFile:
      attemptDir === undefined ? undefined : NodePath.join(attemptDir, "active-launch.json"),
    activeReadyFile:
      attemptDir === undefined ? undefined : NodePath.join(attemptDir, "active-ready.json"),
    revisionDir: (revision: string) => NodePath.join(revisionsDir, revision),
  };
}

export function defaultDatabasePaths(baseDir: string): ReadonlyArray<string> {
  const userdata = NodePath.join(baseDir, "userdata");
  return STABLE_UPDATE_DEFAULT_DATABASES.map((name) => NodePath.join(userdata, name));
}

export const TRUSTED_COORDINATOR_BINDING_FILE_NAME = "trusted-coordinator.json" as const;

export function trustedCoordinatorBindingPath(stateDir: string): string {
  return NodePath.join(stateDir, "stable-updates", TRUSTED_COORDINATOR_BINDING_FILE_NAME);
}

function resolveWithExistingAncestor(targetPath: string): string {
  const absolute = NodePath.resolve(targetPath);
  try {
    return NodeFS.realpathSync(absolute);
  } catch {
    const parent = NodePath.dirname(absolute);
    if (parent === absolute) return absolute;
    return NodePath.join(resolveWithExistingAncestor(parent), NodePath.basename(absolute));
  }
}

function isContainedInDirectory(directory: string, candidate: string): boolean {
  const rel = NodePath.relative(directory, candidate);
  return rel === "" || (!rel.startsWith("..") && !NodePath.isAbsolute(rel));
}

/**
 * Returns true when `candidatePath` lexically or through symlinks resolves inside
 * `<baseDir>/runtime/stable-update` (such as `current/...` or `revisions/<rev>/...`).
 * Managed revision directories are immutable and must never be overwritten as an external AppImage.
 */
export function isPathInsideStableUpdateManagedTree(
  baseDir: string,
  candidatePath: string,
): boolean {
  const trimmed = candidatePath.trim();
  if (trimmed === "") return false;
  const paths = stableUpdatePaths(baseDir);
  const lexicalRoot = NodePath.resolve(paths.root);
  const lexicalCandidate = NodePath.resolve(trimmed);
  if (isContainedInDirectory(lexicalRoot, lexicalCandidate)) {
    return true;
  }
  const realRoot = resolveWithExistingAncestor(lexicalRoot);
  const realCandidate = resolveWithExistingAncestor(lexicalCandidate);
  return isContainedInDirectory(realRoot, realCandidate);
}

/**
 * Returns `candidatePath` only when it names an external desktop install artifact outside the
 * immutable `<baseDir>/runtime/stable-update` tree. Returns `undefined` when launched from
 * `runtime/stable-update/current` or `runtime/stable-update/revisions/<rev>` so activation
 * updates the `current` symlink without mutating prior revision bytes.
 */
export function resolveExternalDesktopInstallArtifactPath(
  baseDir: string,
  candidatePath: string | undefined,
): string | undefined {
  if (typeof candidatePath !== "string") return undefined;
  const trimmed = candidatePath.trim();
  if (trimmed === "") return undefined;
  if (isPathInsideStableUpdateManagedTree(baseDir, trimmed)) {
    return undefined;
  }
  return trimmed;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPostConfirmationPhase(phase: StableUpdateAttemptPhase): boolean {
  return (
    phase === "confirmed" ||
    phase === "active-started" ||
    phase === "recovering-inventory" ||
    phase === "committed"
  );
}

function isTerminalPhase(phase: StableUpdateAttemptPhase): boolean {
  return phase === "committed" || phase === "rolled-back";
}

function isForbiddenUpstreamLiveHome(candidate: string): boolean {
  const resolved = NodePath.resolve(candidate);
  const homes = new Set<string>();
  const envHome = process.env.HOME?.trim();
  if (envHome) homes.add(NodePath.resolve(envHome));
  try {
    homes.add(NodePath.resolve(NodeOS.homedir()));
  } catch {}
  for (const home of homes) {
    const upstreamHome = NodePath.join(home, INSTALLED_T3_CODE_HOME_DIR_NAME);
    if (resolved === upstreamHome || resolved.startsWith(`${upstreamHome}${NodePath.sep}`)) {
      return true;
    }
  }
  return false;
}

export function validateStableUpdatePaths(input: {
  readonly baseDir: string;
  readonly attemptId: string;
  readonly databasePaths?: ReadonlyArray<string>;
}): string | undefined {
  if (
    typeof input.baseDir !== "string" ||
    input.baseDir.trim() === "" ||
    input.baseDir.includes("\0") ||
    !NodePath.isAbsolute(input.baseDir)
  ) {
    return "baseDir must be an absolute path.";
  }
  const resolvedBase = NodePath.resolve(input.baseDir);
  if (resolvedBase === NodePath.parse(resolvedBase).root) {
    return "baseDir must not be the filesystem root.";
  }
  if (isForbiddenUpstreamLiveHome(resolvedBase)) {
    return "Refusing to target the upstream ~/.t3 home.";
  }
  if (!ATTEMPT_ID_PATTERN.test(input.attemptId)) {
    return "attemptId contains invalid characters.";
  }
  for (const dbPath of input.databasePaths ?? []) {
    if (
      typeof dbPath !== "string" ||
      dbPath.trim() === "" ||
      dbPath.includes("\0") ||
      !NodePath.isAbsolute(dbPath) ||
      isForbiddenUpstreamLiveHome(dbPath)
    ) {
      return `Invalid or unsafe database path: ${dbPath}`;
    }
  }
  return undefined;
}

function isPathInsideDirectory(parentReal: string, candidateReal: string): boolean {
  return candidateReal === parentReal || candidateReal.startsWith(`${parentReal}${NodePath.sep}`);
}

function normalizePathForCompare(target: string): string {
  try {
    return NodeFS.realpathSync(target);
  } catch {
    return NodePath.resolve(target);
  }
}

export function isBootQualifiedStartTime(value: unknown): value is string {
  return typeof value === "string" && BOOT_QUALIFIED_START_TIME_PATTERN.test(value.trim());
}

let cachedLinuxBootId: string | undefined;

export function readLinuxBootId(): string | undefined {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone update launcher has no Effect runtime.
  if (process.platform !== "linux") return undefined;
  if (cachedLinuxBootId !== undefined) return cachedLinuxBootId;
  try {
    const bootId = NodeFS.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    if (bootId.length > 0 && !/[\s:]/.test(bootId)) {
      cachedLinuxBootId = bootId;
      return bootId;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

interface LinuxProcessInfo extends VerifiedProcessIdentity {
  readonly ppid: number;
}

function observeLinuxProcessInfo(pid: number): LinuxProcessInfo | "exited" | "unknown" {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone update launcher has no Effect runtime.
  if (process.platform !== "linux") return "unknown";
  if (!Number.isSafeInteger(pid) || pid < 1) return "unknown";
  const bootId = readLinuxBootId();
  if (bootId === undefined) return "unknown";
  try {
    const stat = NodeFS.readFileSync(`/proc/${pid}/stat`, "utf8");
    const commEnd = stat.lastIndexOf(")");
    if (commEnd < 0) return "unknown";
    const fields = stat
      .slice(commEnd + 2)
      .trim()
      .split(/\s+/);
    const state = fields[0];
    const ppidRaw = fields[1];
    const startTicks = fields[19];
    if (state === "Z" || state === "X" || state === "x") return "exited";
    if (
      ppidRaw === undefined ||
      !/^\d+$/.test(ppidRaw) ||
      startTicks === undefined ||
      !/^\d+$/.test(startTicks)
    ) {
      return "unknown";
    }
    return { pid, ppid: Number(ppidRaw), startTime: `${bootId}:${startTicks}` };
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT" || code === "ESRCH") return "exited";
    return "unknown";
  }
}

/**
 * Observes a Linux process via `/proc/<pid>/stat` without signaling.
 * Uses `<bootId>:<startTicks>` to match Phase 1 `providerProcesses.ts`.
 */
export function observeLinuxProcessIdentity(
  pid: number,
): VerifiedProcessIdentity | "exited" | "unknown" {
  const info = observeLinuxProcessInfo(pid);
  if (typeof info !== "object") return info;
  return { pid: info.pid, startTime: info.startTime };
}

/**
 * Verifies that `target` is alive with matching boot-qualified `startTime` AND is either
 * `ancestor` itself or a live descendant of `ancestor` in the Linux process tree.
 */
export function isSameOrLiveDescendantProcess(
  target: VerifiedProcessIdentity,
  ancestor: VerifiedProcessIdentity,
): boolean {
  const observedAncestor = observeLinuxProcessInfo(ancestor.pid);
  if (typeof observedAncestor !== "object" || observedAncestor.startTime !== ancestor.startTime) {
    return false;
  }
  const observedTarget = observeLinuxProcessInfo(target.pid);
  if (typeof observedTarget !== "object" || observedTarget.startTime !== target.startTime) {
    return false;
  }
  if (target.pid === ancestor.pid) {
    return target.startTime === ancestor.startTime;
  }
  const visited = new Set<number>([target.pid]);
  let currentPpid = observedTarget.ppid;
  for (let depth = 0; depth < 16; depth += 1) {
    if (currentPpid < 2 || visited.has(currentPpid)) return false;
    visited.add(currentPpid);
    const parentInfo = observeLinuxProcessInfo(currentPpid);
    if (typeof parentInfo !== "object") return false;
    if (parentInfo.pid === ancestor.pid) {
      return parentInfo.startTime === ancestor.startTime;
    }
    currentPpid = parentInfo.ppid;
  }
  return false;
}

export function readLinuxProcessStartTime(pid: number): string | undefined {
  const observed = observeLinuxProcessIdentity(pid);
  return typeof observed === "object" ? observed.startTime : undefined;
}

export function readCurrentProcessIdentity(): VerifiedProcessIdentity | undefined {
  const startTime = readLinuxProcessStartTime(process.pid);
  if (startTime === undefined) return undefined;
  return { pid: process.pid, startTime };
}

function isProcessProvenExited(expected: VerifiedProcessIdentity): boolean {
  const observed = observeLinuxProcessIdentity(expected.pid);
  if (observed === "exited") return true;
  if (observed === "unknown") return false;
  return observed.startTime !== expected.startTime;
}

function parseVerifiedProcessIdentity(raw: unknown): VerifiedProcessIdentity | undefined {
  if (!isRecord(raw)) return undefined;
  if (
    typeof raw.pid !== "number" ||
    !Number.isSafeInteger(raw.pid) ||
    raw.pid < 1 ||
    !isBootQualifiedStartTime(raw.startTime)
  ) {
    return undefined;
  }
  return { pid: raw.pid, startTime: raw.startTime.trim() };
}

/** Verifies whether `pid` holds an open descriptor to the exact `dev:ino` of `filePath`. */
function processHoldsFileInode(pid: number, filePath: string): boolean | "unknown" {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone update launcher has no Effect runtime.
  if (process.platform !== "linux") return "unknown";
  let targetStat: NodeFS.BigIntStats;
  try {
    targetStat = NodeFS.statSync(filePath, { bigint: true });
  } catch {
    return false;
  }
  let entries: ReadonlyArray<string>;
  try {
    entries = NodeFS.readdirSync(`/proc/${pid}/fd`);
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT" || code === "ESRCH") return false;
    return "unknown";
  }
  for (const fd of entries) {
    try {
      const fdStat = NodeFS.statSync(`/proc/${pid}/fd/${fd}`, { bigint: true });
      if (fdStat.dev === targetStat.dev && fdStat.ino === targetStat.ino) {
        return true;
      }
    } catch {
      // Closed concurrently; keep scanning remaining descriptors.
    }
  }
  return false;
}

export function readEnvironmentIdFile(baseDir: string): string | undefined {
  const { environmentIdFile } = stableUpdatePaths(baseDir);
  try {
    const raw = NodeFS.readFileSync(environmentIdFile, "utf8").trim();
    return raw.length > 0 ? raw : undefined;
  } catch {
    return undefined;
  }
}

export async function verifyStablePackage(input: {
  readonly packageDirectory: string;
  readonly role: StableUpdateHostRole;
  readonly platform: string;
  readonly arch: string;
}): Promise<
  | { readonly ok: true; readonly pkg: VerifiedStablePackage }
  | {
      readonly ok: false;
      readonly reason: "package-identity" | "package-integrity" | "incompatible";
    }
> {
  if (
    typeof input.packageDirectory !== "string" ||
    input.packageDirectory.trim() === "" ||
    input.packageDirectory.includes("\0") ||
    !NodePath.isAbsolute(input.packageDirectory)
  ) {
    return { ok: false, reason: "package-identity" };
  }
  let realPackageDir: string;
  try {
    const dirStat = await NodeFSP.stat(input.packageDirectory);
    if (!dirStat.isDirectory()) return { ok: false, reason: "package-identity" };
    realPackageDir = await NodeFSP.realpath(input.packageDirectory);
  } catch {
    return { ok: false, reason: "package-identity" };
  }

  const manifestPath = NodePath.join(realPackageDir, "manifest.json");
  let manifestBytes: Buffer;
  let parsed: unknown;
  try {
    const manifestStat = await NodeFSP.lstat(manifestPath);
    if (!manifestStat.isFile() || manifestStat.isSymbolicLink()) {
      return { ok: false, reason: "package-identity" };
    }
    manifestBytes = await NodeFSP.readFile(manifestPath);
    parsed = JSON.parse(manifestBytes.toString("utf8"));
  } catch {
    return { ok: false, reason: "package-identity" };
  }
  const manifestSha256 = NodeCrypto.createHash("sha256").update(manifestBytes).digest("hex");
  if (!isRecord(parsed)) return { ok: false, reason: "package-identity" };

  if (
    parsed.product !== STABLE_UPDATE_PRODUCT ||
    parsed.channel !== STABLE_UPDATE_CHANNEL ||
    typeof parsed.revision !== "string" ||
    !REVISION_PATTERN.test(parsed.revision)
  ) {
    return { ok: false, reason: "package-identity" };
  }

  if (
    parsed.role !== input.role ||
    parsed.platform !== input.platform ||
    parsed.arch !== input.arch
  ) {
    return { ok: false, reason: "incompatible" };
  }

  if (
    typeof parsed.entrypoint !== "string" ||
    parsed.entrypoint.trim() === "" ||
    parsed.entrypoint.includes("\0") ||
    NodePath.isAbsolute(parsed.entrypoint) ||
    parsed.entrypoint.split(/[\\/]/).includes("..")
  ) {
    return { ok: false, reason: "package-identity" };
  }

  if (typeof parsed.sha256 !== "string" || !SHA256_PATTERN.test(parsed.sha256)) {
    return { ok: false, reason: "package-integrity" };
  }

  const candidateEntrypoint = NodePath.resolve(realPackageDir, parsed.entrypoint);
  let realEntrypoint: string;
  try {
    const entryLstat = await NodeFSP.lstat(candidateEntrypoint);
    if (!entryLstat.isFile() || entryLstat.isSymbolicLink()) {
      return { ok: false, reason: "package-integrity" };
    }
    realEntrypoint = await NodeFSP.realpath(candidateEntrypoint);
  } catch {
    return { ok: false, reason: "package-integrity" };
  }
  if (!isPathInsideDirectory(realPackageDir, realEntrypoint)) {
    return { ok: false, reason: "package-identity" };
  }

  const digest = await sha256File(realEntrypoint).catch(() => undefined);
  if (digest === undefined || digest.sha256 !== parsed.sha256) {
    return { ok: false, reason: "package-integrity" };
  }

  let totalPackageBytes = digest.size;
  const verifiedFiles: Array<VerifiedStablePackageFile> = [];
  const verifiedRealPaths = new Set<string>([realEntrypoint]);
  if (parsed.files !== undefined) {
    if (!Array.isArray(parsed.files)) return { ok: false, reason: "package-integrity" };
    for (const fileEntry of parsed.files) {
      if (
        !isRecord(fileEntry) ||
        typeof fileEntry.path !== "string" ||
        fileEntry.path.trim() === "" ||
        fileEntry.path.includes("\0") ||
        NodePath.isAbsolute(fileEntry.path) ||
        fileEntry.path.split(/[\\/]/).includes("..") ||
        typeof fileEntry.sha256 !== "string" ||
        !SHA256_PATTERN.test(fileEntry.sha256)
      ) {
        return { ok: false, reason: "package-integrity" };
      }
      const candidateFile = NodePath.resolve(realPackageDir, fileEntry.path);
      try {
        const stat = await NodeFSP.lstat(candidateFile);
        if (!stat.isFile() || stat.isSymbolicLink()) {
          return { ok: false, reason: "package-integrity" };
        }
        const realFile = await NodeFSP.realpath(candidateFile);
        if (!isPathInsideDirectory(realPackageDir, realFile)) {
          return { ok: false, reason: "package-integrity" };
        }
        const fileDigest = await sha256File(realFile);
        if (fileDigest.sha256 !== fileEntry.sha256) {
          return { ok: false, reason: "package-integrity" };
        }
        verifiedFiles.push({ path: fileEntry.path, sha256: fileEntry.sha256 });
        verifiedRealPaths.add(realFile);
        if (realFile !== realEntrypoint) totalPackageBytes += fileDigest.size;
      } catch {
        return { ok: false, reason: "package-integrity" };
      }
    }
  }

  // Reject unmanifested sidecars or symlinks anywhere in the package directory so verified bytes
  // cover the entire directory tree.
  const verifyNoExtraEntries = async (dir: string): Promise<boolean> => {
    const entries = await NodeFSP.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = NodePath.join(dir, entry.name);
      if (dir === realPackageDir && entry.name === "manifest.json") continue;
      if (entry.isSymbolicLink()) return false;
      if (entry.isDirectory()) {
        if (!(await verifyNoExtraEntries(fullPath))) return false;
        continue;
      }
      if (!entry.isFile()) return false;
      const realFullPath = await NodeFSP.realpath(fullPath).catch(() => undefined);
      if (realFullPath === undefined || !verifiedRealPaths.has(realFullPath)) {
        return false;
      }
    }
    return true;
  };
  const allEntriesAccountedFor = await verifyNoExtraEntries(realPackageDir).catch(() => false);
  if (!allEntriesAccountedFor) {
    return { ok: false, reason: "package-integrity" };
  }

  let supportedProtocolVersions: ReadonlyArray<number> | undefined;
  if (parsed.supportedProtocolVersions !== undefined) {
    if (
      !Array.isArray(parsed.supportedProtocolVersions) ||
      parsed.supportedProtocolVersions.length === 0 ||
      !parsed.supportedProtocolVersions.every(
        (entry) => typeof entry === "number" && Number.isInteger(entry) && entry >= 1,
      )
    ) {
      return { ok: false, reason: "incompatible" };
    }
    supportedProtocolVersions = [
      ...new Set(parsed.supportedProtocolVersions as Array<number>),
    ].sort((left, right) => left - right);
  }

  const artifactKind =
    parsed.artifactKind === "server-runtime" ||
    parsed.artifactKind === "linux-appimage" ||
    parsed.artifactKind === "linux-bundle"
      ? parsed.artifactKind
      : undefined;
  const requiredDiskBytes =
    typeof parsed.requiredDiskBytes === "number" &&
    Number.isFinite(parsed.requiredDiskBytes) &&
    parsed.requiredDiskBytes >= 0
      ? parsed.requiredDiskBytes
      : undefined;
  const version =
    typeof parsed.version === "string" && parsed.version.trim() !== ""
      ? parsed.version.trim()
      : undefined;
  const minCompatibleVersion =
    typeof parsed.minCompatibleVersion === "string" && parsed.minCompatibleVersion.trim() !== ""
      ? parsed.minCompatibleVersion.trim()
      : undefined;
  const minSchemaVersion =
    typeof parsed.minSchemaVersion === "number" &&
    Number.isInteger(parsed.minSchemaVersion) &&
    parsed.minSchemaVersion >= 0
      ? parsed.minSchemaVersion
      : undefined;
  const maxSchemaVersion =
    typeof parsed.maxSchemaVersion === "number" &&
    Number.isInteger(parsed.maxSchemaVersion) &&
    parsed.maxSchemaVersion >= 0
      ? parsed.maxSchemaVersion
      : undefined;
  const packageId =
    typeof parsed.packageId === "string" && parsed.packageId.trim() !== ""
      ? parsed.packageId.trim()
      : `${input.role}:${parsed.revision}:${parsed.sha256.slice(0, 12)}`;

  return {
    ok: true,
    pkg: {
      packageDirectory: realPackageDir,
      manifestPath,
      manifestSha256,
      product: STABLE_UPDATE_PRODUCT,
      channel: STABLE_UPDATE_CHANNEL,
      revision: parsed.revision,
      platform: input.platform,
      arch: input.arch,
      role: input.role,
      entrypoint: parsed.entrypoint,
      entrypointPath: realEntrypoint,
      sha256: parsed.sha256,
      files: verifiedFiles,
      packageId,
      ...(version === undefined ? {} : { version }),
      ...(minCompatibleVersion === undefined ? {} : { minCompatibleVersion }),
      ...(supportedProtocolVersions === undefined ? {} : { supportedProtocolVersions }),
      ...(minSchemaVersion === undefined ? {} : { minSchemaVersion }),
      ...(maxSchemaVersion === undefined ? {} : { maxSchemaVersion }),
      ...(requiredDiskBytes === undefined ? {} : { requiredDiskBytes }),
      ...(artifactKind === undefined ? {} : { artifactKind }),
      totalPackageBytes,
    },
  };
}

const VALID_ATTEMPT_PHASES = new Set<StableUpdateAttemptPhase>([
  "handoff-pending",
  "preparing-shutdown",
  "shutdown-confirmed",
  "snapshotting",
  "snapshot-complete",
  "trial",
  "rolling-back",
  "rollback-restored",
  "rolled-back",
  "confirmed",
  "active-started",
  "recovering-inventory",
  "committed",
]);

function parseVerifiedPackageFiles(
  raw: unknown,
): ReadonlyArray<VerifiedStablePackageFile> | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) return undefined;
  const parsed: Array<VerifiedStablePackageFile> = [];
  for (const entry of raw) {
    if (
      !isRecord(entry) ||
      typeof entry.path !== "string" ||
      entry.path.trim() === "" ||
      entry.path.includes("\0") ||
      NodePath.isAbsolute(entry.path) ||
      entry.path.split(/[\\/]/).includes("..") ||
      typeof entry.sha256 !== "string" ||
      !SHA256_PATTERN.test(entry.sha256)
    ) {
      return undefined;
    }
    parsed.push({ path: entry.path, sha256: entry.sha256 });
  }
  return parsed;
}

function parseStagedArtifact(raw: unknown): StableUpdateStagedArtifact | undefined {
  if (!isRecord(raw)) return undefined;
  if (
    typeof raw.revision !== "string" ||
    typeof raw.revisionDir !== "string" ||
    typeof raw.entrypoint !== "string" ||
    typeof raw.entrypointPath !== "string" ||
    typeof raw.sha256 !== "string" ||
    !SHA256_PATTERN.test(raw.sha256) ||
    typeof raw.packageId !== "string"
  ) {
    return undefined;
  }
  const files = parseVerifiedPackageFiles(raw.files);
  if (raw.files !== undefined && files === undefined) return undefined;
  const artifactKind =
    raw.artifactKind === "server-runtime" ||
    raw.artifactKind === "linux-appimage" ||
    raw.artifactKind === "linux-bundle"
      ? raw.artifactKind
      : undefined;
  return {
    revision: raw.revision,
    revisionDir: raw.revisionDir,
    entrypoint: raw.entrypoint,
    entrypointPath: raw.entrypointPath,
    sha256: raw.sha256,
    ...(files === undefined ? {} : { files }),
    packageId: raw.packageId,
    ...(typeof raw.version === "string" && raw.version.trim() !== ""
      ? { version: raw.version.trim() }
      : {}),
    ...(artifactKind === undefined ? {} : { artifactKind }),
  };
}

function parsePreviousTarget(raw: unknown): StableUpdatePreviousTarget | undefined {
  if (!isRecord(raw) || typeof raw.revision !== "string") return undefined;
  return {
    revision: raw.revision,
    ...(typeof raw.revisionDir === "string" ? { revisionDir: raw.revisionDir } : {}),
    ...(typeof raw.entrypointPath === "string" ? { entrypointPath: raw.entrypointPath } : {}),
    ...(typeof raw.sha256 === "string" && SHA256_PATTERN.test(raw.sha256)
      ? { sha256: raw.sha256 }
      : {}),
    ...(typeof raw.installArtifactBackupPath === "string"
      ? { installArtifactBackupPath: raw.installArtifactBackupPath }
      : {}),
    ...(typeof raw.installArtifactSha256 === "string" &&
    SHA256_PATTERN.test(raw.installArtifactSha256)
      ? { installArtifactSha256: raw.installArtifactSha256 }
      : {}),
  };
}

function parseStringArray(raw: unknown): ReadonlyArray<string> | undefined {
  if (!Array.isArray(raw) || !raw.every((item) => typeof item === "string")) return undefined;
  return raw;
}

function parseLaunchSpec(raw: unknown): StableUpdateLaunchSpec | undefined {
  if (!isRecord(raw)) return undefined;
  const trialArgs = parseStringArray(raw.trialArgs);
  const activeArgs = parseStringArray(raw.activeArgs);
  const previousActiveArgs = parseStringArray(raw.previousActiveArgs);
  return {
    ...(typeof raw.installArtifactPath === "string"
      ? { installArtifactPath: raw.installArtifactPath }
      : {}),
    ...(typeof raw.trialCommand === "string" ? { trialCommand: raw.trialCommand } : {}),
    ...(trialArgs === undefined ? {} : { trialArgs }),
    ...(typeof raw.activeCommand === "string" ? { activeCommand: raw.activeCommand } : {}),
    ...(activeArgs === undefined ? {} : { activeArgs }),
    ...(typeof raw.previousActiveCommand === "string"
      ? { previousActiveCommand: raw.previousActiveCommand }
      : {}),
    ...(previousActiveArgs === undefined ? {} : { previousActiveArgs }),
    ...(typeof raw.environmentId === "string" ? { environmentId: raw.environmentId } : {}),
    ...(typeof raw.phase1UpdateId === "string" ? { phase1UpdateId: raw.phase1UpdateId } : {}),
  };
}

function parseAttemptState(raw: unknown): StableUpdateAttemptState | undefined {
  if (!isRecord(raw) || raw.version !== 1) return undefined;
  if (
    typeof raw.attemptId !== "string" ||
    (raw.role !== "vigilia" && raw.role !== "desktop") ||
    typeof raw.previousRevision !== "string" ||
    typeof raw.targetRevision !== "string" ||
    typeof raw.packageId !== "string" ||
    typeof raw.packageDirectory !== "string" ||
    !Array.isArray(raw.databasePaths) ||
    !raw.databasePaths.every((item) => typeof item === "string") ||
    typeof raw.phase !== "string" ||
    !VALID_ATTEMPT_PHASES.has(raw.phase as StableUpdateAttemptPhase) ||
    typeof raw.shutdownConfirmed !== "boolean" ||
    typeof raw.snapshotComplete !== "boolean" ||
    !Array.isArray(raw.retriedThreadIds) ||
    !raw.retriedThreadIds.every((item) => typeof item === "string") ||
    typeof raw.updatedAt !== "string"
  ) {
    return undefined;
  }
  const previousOwner = parseVerifiedProcessIdentity(raw.previousOwner);
  const previousAppOwner = parseVerifiedProcessIdentity(raw.previousAppOwner);
  const stagedTarget = parseStagedArtifact(raw.stagedTarget);
  const previousTarget = parsePreviousTarget(raw.previousTarget);
  const launchSpec = parseLaunchSpec(raw.launchSpec);
  const activeTrialProcess = parseVerifiedProcessIdentity(raw.activeTrialProcess);
  return {
    version: 1,
    attemptId: raw.attemptId,
    role: raw.role,
    previousRevision: raw.previousRevision,
    targetRevision: raw.targetRevision,
    packageId: raw.packageId,
    packageDirectory: raw.packageDirectory,
    databasePaths: raw.databasePaths,
    phase: raw.phase as StableUpdateAttemptPhase,
    shutdownConfirmed: raw.shutdownConfirmed,
    snapshotComplete: raw.snapshotComplete,
    ...(typeof raw.startedAt === "string" ? { startedAt: raw.startedAt } : {}),
    ...(typeof raw.confirmedAt === "string" ? { confirmedAt: raw.confirmedAt } : {}),
    ...(typeof raw.readyAt === "string" ? { readyAt: raw.readyAt } : {}),
    ...(typeof raw.failureReason === "string" ? { failureReason: raw.failureReason } : {}),
    ...(typeof raw.environmentId === "string" ? { environmentId: raw.environmentId } : {}),
    ...(typeof raw.phase1UpdateId === "string" ? { phase1UpdateId: raw.phase1UpdateId } : {}),
    ...(previousOwner === undefined ? {} : { previousOwner }),
    ...(previousAppOwner === undefined ? {} : { previousAppOwner }),
    ...(stagedTarget === undefined ? {} : { stagedTarget }),
    ...(previousTarget === undefined ? {} : { previousTarget }),
    ...(launchSpec === undefined ? {} : { launchSpec }),
    ...(activeTrialProcess === undefined ? {} : { activeTrialProcess }),
    retriedThreadIds: raw.retriedThreadIds,
    updatedAt: raw.updatedAt,
  };
}

export async function readStableUpdateAttemptState(
  baseDir: string,
  attemptId: string,
): Promise<StableUpdateAttemptState | undefined> {
  const { attemptStateFile } = stableUpdatePaths(baseDir, attemptId);
  if (attemptStateFile === undefined) return undefined;
  let contents: string;
  try {
    contents = await NodeFSP.readFile(attemptStateFile, "utf8");
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw cause;
  }
  try {
    return parseAttemptState(JSON.parse(contents));
  } catch {
    return undefined;
  }
}

async function writeStableUpdateAttemptState(
  baseDir: string,
  state: StableUpdateAttemptState,
): Promise<StableUpdateAttemptState> {
  const { attemptStateFile } = stableUpdatePaths(baseDir, state.attemptId);
  if (attemptStateFile === undefined) {
    throw new Error("Missing attemptStateFile path.");
  }
  const persisted: StableUpdateAttemptState = {
    ...state,
    updatedAt: new Date().toISOString(),
  };
  await replaceFileDurably(attemptStateFile, `${JSON.stringify(persisted, null, 2)}\n`);
  return persisted;
}

export async function readActiveStableUpdateAttempt(
  baseDir: string,
): Promise<StableUpdateActivePointer | undefined> {
  const { activeAttemptFile } = stableUpdatePaths(baseDir);
  let contents: string;
  try {
    contents = await NodeFSP.readFile(activeAttemptFile, "utf8");
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw cause;
  }
  try {
    const parsed: unknown = JSON.parse(contents);
    if (
      !isRecord(parsed) ||
      typeof parsed.attemptId !== "string" ||
      (parsed.role !== "vigilia" && parsed.role !== "desktop") ||
      typeof parsed.updatedAt !== "string"
    ) {
      return undefined;
    }
    return {
      attemptId: parsed.attemptId,
      role: parsed.role,
      updatedAt: parsed.updatedAt,
    };
  } catch {
    return undefined;
  }
}

export interface PendingStableUpdateAttempt {
  readonly attemptId: string;
  readonly role?: StableUpdateHostRole;
  readonly state?: StableUpdateAttemptState;
  readonly hasRestoreMarker: boolean;
}

function readActiveStableUpdateAttemptSync(baseDir: string): StableUpdateActivePointer | undefined {
  const { activeAttemptFile } = stableUpdatePaths(baseDir);
  try {
    const parsed: unknown = JSON.parse(NodeFS.readFileSync(activeAttemptFile, "utf8"));
    if (
      !isRecord(parsed) ||
      typeof parsed.attemptId !== "string" ||
      (parsed.role !== "vigilia" && parsed.role !== "desktop") ||
      typeof parsed.updatedAt !== "string"
    ) {
      return undefined;
    }
    return {
      attemptId: parsed.attemptId,
      role: parsed.role,
      updatedAt: parsed.updatedAt,
    };
  } catch {
    return undefined;
  }
}

function readStableUpdateAttemptStateSync(
  baseDir: string,
  attemptId: string,
): StableUpdateAttemptState | undefined {
  const { attemptStateFile } = stableUpdatePaths(baseDir, attemptId);
  if (attemptStateFile === undefined) return undefined;
  try {
    return parseAttemptState(JSON.parse(NodeFS.readFileSync(attemptStateFile, "utf8")));
  } catch {
    return undefined;
  }
}

function readSelectedRevisionFileSync(baseDir: string, fallbackRevision = "0".repeat(40)): string {
  const { selectedRevisionFile } = stableUpdatePaths(baseDir);
  try {
    const raw = NodeFS.readFileSync(selectedRevisionFile, "utf8").trim();
    return raw.length > 0 ? raw : fallbackRevision;
  } catch {
    return fallbackRevision;
  }
}

/**
 * Synchronous variant of `findPendingStableUpdateAttempt` for pre-ready Electron startup checks
 * that must not yield to the event loop before registering custom URL schemes.
 */
export function findPendingStableUpdateAttemptSync(
  baseDir: string,
  role?: StableUpdateHostRole,
): PendingStableUpdateAttempt | undefined {
  const active = readActiveStableUpdateAttemptSync(baseDir);
  if (active !== undefined && (role === undefined || active.role === role)) {
    const paths = stableUpdatePaths(baseDir, active.attemptId);
    const hasRestoreMarker = NodeFS.existsSync(paths.restoreMarkerFile!);
    const state = readStableUpdateAttemptStateSync(baseDir, active.attemptId);
    if (hasRestoreMarker || (state !== undefined && !isTerminalPhase(state.phase))) {
      return {
        attemptId: active.attemptId,
        role: state?.role ?? active.role,
        ...(state === undefined ? {} : { state }),
        hasRestoreMarker,
      };
    }
    if (state === undefined) {
      return { attemptId: active.attemptId, role: active.role, hasRestoreMarker: false };
    }
  }

  const { attemptsDir } = stableUpdatePaths(baseDir);
  let entries: ReadonlyArray<string>;
  try {
    entries = NodeFS.readdirSync(attemptsDir);
  } catch {
    return undefined;
  }
  for (const attemptId of entries) {
    if (!ATTEMPT_ID_PATTERN.test(attemptId)) continue;
    const paths = stableUpdatePaths(baseDir, attemptId);
    const hasRestoreMarker = NodeFS.existsSync(paths.restoreMarkerFile!);
    const state = readStableUpdateAttemptStateSync(baseDir, attemptId);
    if (hasRestoreMarker) {
      if (role === undefined || state === undefined || state.role === role) {
        return {
          attemptId,
          ...(state?.role === undefined ? {} : { role: state.role }),
          ...(state === undefined ? {} : { state }),
          hasRestoreMarker: true,
        };
      }
    }
    if (
      state !== undefined &&
      (role === undefined || state.role === role) &&
      !isTerminalPhase(state.phase)
    ) {
      return { attemptId, role: state.role, state, hasRestoreMarker: false };
    }
  }
  return undefined;
}

/**
 * Finds any unfinished attempt or incomplete restore marker for `role` (or any role when omitted),
 * even if `active-attempt.json` was missing or corrupted after a crash.
 */
export async function findPendingStableUpdateAttempt(
  baseDir: string,
  role?: StableUpdateHostRole,
): Promise<PendingStableUpdateAttempt | undefined> {
  const active = await readActiveStableUpdateAttempt(baseDir);
  if (active !== undefined && (role === undefined || active.role === role)) {
    const paths = stableUpdatePaths(baseDir, active.attemptId);
    const hasRestoreMarker = await pathExists(paths.restoreMarkerFile!);
    const state = await readStableUpdateAttemptState(baseDir, active.attemptId);
    if (hasRestoreMarker || (state !== undefined && !isTerminalPhase(state.phase))) {
      return {
        attemptId: active.attemptId,
        role: state?.role ?? active.role,
        ...(state === undefined ? {} : { state }),
        hasRestoreMarker,
      };
    }
    if (state === undefined) {
      // Dangling active pointer without state must not silently allow ordinary startup.
      return { attemptId: active.attemptId, role: active.role, hasRestoreMarker: false };
    }
  }

  const { attemptsDir } = stableUpdatePaths(baseDir);
  let entries: ReadonlyArray<string>;
  try {
    entries = await NodeFSP.readdir(attemptsDir);
  } catch {
    return undefined;
  }
  for (const attemptId of entries) {
    if (!ATTEMPT_ID_PATTERN.test(attemptId)) continue;
    const paths = stableUpdatePaths(baseDir, attemptId);
    const hasRestoreMarker = await pathExists(paths.restoreMarkerFile!);
    const state = await readStableUpdateAttemptState(baseDir, attemptId);
    if (hasRestoreMarker) {
      if (role === undefined || state === undefined || state.role === role) {
        return {
          attemptId,
          ...(state?.role === undefined ? {} : { role: state.role }),
          ...(state === undefined ? {} : { state }),
          hasRestoreMarker: true,
        };
      }
    }
    if (
      state !== undefined &&
      (role === undefined || state.role === role) &&
      !isTerminalPhase(state.phase)
    ) {
      return { attemptId, role: state.role, state, hasRestoreMarker: false };
    }
  }
  return undefined;
}

async function writeActiveStableUpdateAttempt(
  baseDir: string,
  pointer: StableUpdateActivePointer,
): Promise<void> {
  const { activeAttemptFile } = stableUpdatePaths(baseDir);
  await replaceFileDurably(activeAttemptFile, `${JSON.stringify(pointer, null, 2)}\n`);
}

async function clearActiveStableUpdateAttempt(baseDir: string, attemptId: string): Promise<void> {
  const active = await readActiveStableUpdateAttempt(baseDir);
  if (active?.attemptId !== attemptId) return;
  const { activeAttemptFile } = stableUpdatePaths(baseDir);
  await NodeFSP.rm(activeAttemptFile, { force: true });
  await syncDirectory(NodePath.dirname(activeAttemptFile));
}

// OS-released exclusive SQLite transaction lock: a killed installer drops it immediately.
export function tryAcquireSqliteExclusiveLock(
  lockPath: string,
  busyTimeoutMs = 0,
): { readonly close: () => void } | undefined {
  NodeFS.mkdirSync(NodePath.dirname(lockPath), { recursive: true, mode: 0o700 });
  const db = new NodeSqlite.DatabaseSync(lockPath);
  try {
    db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}; BEGIN EXCLUSIVE;`);
    return {
      close: () => {
        try {
          db.exec("ROLLBACK;");
        } catch {}
        try {
          db.close();
        } catch {}
      },
    };
  } catch (cause) {
    try {
      db.close();
    } catch {}
    if (cause instanceof Error && "errcode" in cause && cause.errcode === 5) return undefined;
    throw cause;
  }
}

export function isSqliteLockHeld(lockPath: string): boolean {
  if (!NodeFS.existsSync(lockPath)) return false;
  const lock = tryAcquireSqliteExclusiveLock(lockPath, 0);
  if (lock === undefined) return true;
  lock.close();
  return false;
}

export function isServerOwnerLockHeld(baseDir: string): boolean {
  return isSqliteLockHeld(stableUpdatePaths(baseDir).serverOwnerLockFile);
}

export function parseActiveLaunchContextJson(
  raw: string | undefined,
): StableUpdateActiveLaunchContext | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      !isRecord(parsed) ||
      typeof parsed.attemptId !== "string" ||
      !ATTEMPT_ID_PATTERN.test(parsed.attemptId) ||
      typeof parsed.revision !== "string" ||
      !REVISION_PATTERN.test(parsed.revision) ||
      (parsed.role !== "vigilia" && parsed.role !== "desktop") ||
      typeof parsed.baseDir !== "string" ||
      parsed.baseDir.trim() === "" ||
      typeof parsed.nonce !== "string" ||
      parsed.nonce.trim() === "" ||
      typeof parsed.readyFile !== "string" ||
      parsed.readyFile.trim() === ""
    ) {
      return undefined;
    }
    return {
      attemptId: parsed.attemptId,
      revision: parsed.revision,
      role: parsed.role,
      baseDir: parsed.baseDir,
      nonce: parsed.nonce,
      readyFile: parsed.readyFile,
    };
  } catch {
    return undefined;
  }
}

function readActiveLaunchTicket(
  baseDir: string,
  attemptId: string,
): StableUpdateActiveLaunchTicket | undefined {
  const { activeLaunchFile } = stableUpdatePaths(baseDir, attemptId);
  if (activeLaunchFile === undefined) return undefined;
  try {
    const parsed: unknown = JSON.parse(NodeFS.readFileSync(activeLaunchFile, "utf8"));
    if (
      !isRecord(parsed) ||
      parsed.version !== 1 ||
      parsed.attemptId !== attemptId ||
      typeof parsed.revision !== "string" ||
      !REVISION_PATTERN.test(parsed.revision) ||
      (parsed.role !== "vigilia" && parsed.role !== "desktop") ||
      typeof parsed.baseDir !== "string" ||
      (parsed.mode !== "target" && parsed.mode !== "rollback") ||
      typeof parsed.nonce !== "string" ||
      parsed.nonce.trim() === "" ||
      typeof parsed.readyFile !== "string" ||
      typeof parsed.createdAt !== "string"
    ) {
      return undefined;
    }
    const installer = parseVerifiedProcessIdentity(parsed.installer);
    if (installer === undefined) return undefined;
    return {
      version: 1,
      attemptId: parsed.attemptId,
      revision: parsed.revision,
      role: parsed.role,
      baseDir: parsed.baseDir,
      mode: parsed.mode,
      nonce: parsed.nonce,
      readyFile: parsed.readyFile,
      installer,
      createdAt: parsed.createdAt,
    };
  } catch {
    return undefined;
  }
}

function normalizeFilePathForCompare(filePath: string): string {
  return NodePath.join(
    normalizePathForCompare(NodePath.dirname(filePath)),
    NodePath.basename(filePath),
  );
}

/**
 * Verifies that an active launch ticket in `attempts/<attemptId>/active-launch.json` matches the
 * exact launch context and belongs to a live installer process currently holding
 * `installer.lock.sqlite`. Never authorizes a different attempt or a launch after installer exit.
 */
export function verifyActiveLaunchTicket(input: {
  readonly baseDir: string;
  readonly attemptId: string;
  readonly revision: string;
  readonly role: StableUpdateHostRole;
  readonly nonce: string;
  readonly readyFile: string;
}): boolean {
  const paths = stableUpdatePaths(input.baseDir, input.attemptId);
  if (paths.attemptDir === undefined) return false;
  const resolvedBaseDir = normalizePathForCompare(input.baseDir);
  const resolvedAttemptDir = normalizePathForCompare(paths.attemptDir);
  const resolvedReadyFile = normalizeFilePathForCompare(input.readyFile);
  if (!isPathInsideDirectory(resolvedAttemptDir, resolvedReadyFile)) {
    return false;
  }
  const ticket = readActiveLaunchTicket(input.baseDir, input.attemptId);
  if (ticket === undefined) return false;
  if (
    ticket.attemptId !== input.attemptId ||
    ticket.revision !== input.revision ||
    ticket.role !== input.role ||
    normalizePathForCompare(ticket.baseDir) !== resolvedBaseDir ||
    ticket.nonce !== input.nonce ||
    normalizeFilePathForCompare(ticket.readyFile) !== resolvedReadyFile
  ) {
    return false;
  }
  const observedInstaller = observeLinuxProcessIdentity(ticket.installer.pid);
  if (
    typeof observedInstaller !== "object" ||
    observedInstaller.startTime !== ticket.installer.startTime
  ) {
    return false;
  }
  if (!isSqliteLockHeld(paths.installerLockFile)) {
    return false;
  }
  return processHoldsFileInode(ticket.installer.pid, paths.installerLockFile) === true;
}

export function parseTrialLaunchContextJson(
  raw: string | undefined,
): StableUpdateTrialContext | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      !isRecord(parsed) ||
      typeof parsed.attemptId !== "string" ||
      !ATTEMPT_ID_PATTERN.test(parsed.attemptId) ||
      typeof parsed.revision !== "string" ||
      !REVISION_PATTERN.test(parsed.revision) ||
      typeof parsed.fromRevision !== "string" ||
      !REVISION_PATTERN.test(parsed.fromRevision) ||
      (parsed.role !== "vigilia" && parsed.role !== "desktop") ||
      typeof parsed.baseDir !== "string" ||
      parsed.baseDir.trim() === "" ||
      typeof parsed.nonce !== "string" ||
      parsed.nonce.trim() === ""
    ) {
      return undefined;
    }
    return {
      attemptId: parsed.attemptId,
      revision: parsed.revision,
      fromRevision: parsed.fromRevision,
      role: parsed.role,
      baseDir: parsed.baseDir,
      nonce: parsed.nonce,
    };
  } catch {
    return undefined;
  }
}

function readTrialLaunchTicket(
  baseDir: string,
  attemptId: string,
): StableUpdateTrialLaunchTicket | undefined {
  const { trialLaunchFile } = stableUpdatePaths(baseDir, attemptId);
  if (trialLaunchFile === undefined) return undefined;
  try {
    const parsed: unknown = JSON.parse(NodeFS.readFileSync(trialLaunchFile, "utf8"));
    if (
      !isRecord(parsed) ||
      parsed.version !== 1 ||
      parsed.attemptId !== attemptId ||
      typeof parsed.revision !== "string" ||
      !REVISION_PATTERN.test(parsed.revision) ||
      (parsed.role !== "vigilia" && parsed.role !== "desktop") ||
      typeof parsed.baseDir !== "string" ||
      typeof parsed.nonce !== "string" ||
      parsed.nonce.trim() === "" ||
      typeof parsed.createdAt !== "string"
    ) {
      return undefined;
    }
    const installer = parseVerifiedProcessIdentity(parsed.installer);
    if (installer === undefined) return undefined;
    return {
      version: 1,
      attemptId: parsed.attemptId,
      revision: parsed.revision,
      role: parsed.role,
      baseDir: parsed.baseDir,
      nonce: parsed.nonce,
      installer,
      createdAt: parsed.createdAt,
    };
  } catch {
    return undefined;
  }
}

export function verifyTrialLaunchTicket(input: {
  readonly baseDir: string;
  readonly attemptId: string;
  readonly revision: string;
  readonly role: StableUpdateHostRole;
  readonly nonce: string;
}): boolean {
  const paths = stableUpdatePaths(input.baseDir, input.attemptId);
  const ticket = readTrialLaunchTicket(input.baseDir, input.attemptId);
  if (ticket === undefined) return false;
  if (
    ticket.attemptId !== input.attemptId ||
    ticket.revision !== input.revision ||
    ticket.role !== input.role ||
    normalizePathForCompare(ticket.baseDir) !== normalizePathForCompare(input.baseDir) ||
    ticket.nonce !== input.nonce
  ) {
    return false;
  }
  const observedInstaller = observeLinuxProcessIdentity(ticket.installer.pid);
  if (
    typeof observedInstaller !== "object" ||
    observedInstaller.startTime !== ticket.installer.startTime
  ) {
    return false;
  }
  if (!isSqliteLockHeld(paths.installerLockFile)) {
    return false;
  }
  return processHoldsFileInode(ticket.installer.pid, paths.installerLockFile) === true;
}

/**
 * Synchronous narrow startup bypass for a newly launched active AppImage or Vigilia runtime
 * started by its own live installer while that installer holds `installer.lock.sqlite`.
 */
export function verifyActiveStableUpdateLaunchBypassSync(input: {
  readonly baseDir: string;
  readonly role: StableUpdateHostRole;
  readonly env?: Readonly<NodeJS.ProcessEnv>;
}): boolean {
  const pending = findPendingStableUpdateAttemptSync(input.baseDir, input.role);
  if (pending === undefined || pending.hasRestoreMarker || pending.state === undefined) {
    return false;
  }
  const env = input.env ?? process.env;
  const activeContext = parseActiveLaunchContextJson(env[STABLE_UPDATE_ACTIVE_CONTEXT_ENV]);
  if (activeContext === undefined) return false;
  if (
    activeContext.attemptId !== pending.attemptId ||
    activeContext.role !== input.role ||
    normalizePathForCompare(activeContext.baseDir) !== normalizePathForCompare(input.baseDir)
  ) {
    return false;
  }
  const { state } = pending;
  const expectedMode: "target" | "rollback" | undefined =
    (state.phase === "confirmed" ||
      state.phase === "active-started" ||
      state.phase === "recovering-inventory") &&
    activeContext.revision === state.targetRevision
      ? "target"
      : state.phase === "rollback-restored" && activeContext.revision === state.previousRevision
        ? "rollback"
        : undefined;
  if (expectedMode === undefined) return false;

  const selected = readSelectedRevisionFileSync(input.baseDir);
  if (selected !== activeContext.revision) return false;

  const ticket = readActiveLaunchTicket(input.baseDir, activeContext.attemptId);
  if (ticket === undefined || ticket.mode !== expectedMode) return false;

  return verifyActiveLaunchTicket({
    baseDir: input.baseDir,
    attemptId: activeContext.attemptId,
    revision: activeContext.revision,
    role: activeContext.role,
    nonce: activeContext.nonce,
    readyFile: activeContext.readyFile,
  });
}

/**
 * Narrow startup bypass for a newly launched active AppImage or Vigilia runtime started by its own
 * live installer while that installer still holds `installer.lock.sqlite` waiting for `active-ready`.
 * Returns `false` for unrelated launches, cross-attempt contexts, missing/corrupt state, or any
 * incomplete restore (`.restore-pending`).
 */
export async function verifyActiveStableUpdateLaunchBypass(input: {
  readonly baseDir: string;
  readonly role: StableUpdateHostRole;
  readonly env?: Readonly<NodeJS.ProcessEnv>;
}): Promise<boolean> {
  return verifyActiveStableUpdateLaunchBypassSync(input);
}

/**
 * Common direct server startup guard enforced BEFORE opening any SQLite database or running
 * migrations. Blocks ordinary starts whenever a pending stable-update attempt or `.restore-pending`
 * marker exists for the home, admitting only a live-installer-authorized trial (with active IPC
 * and `trial-launch.json` ticket) or an authorized active launch (with `active-launch.json`).
 */
export function assertStableUpdateStartupAllowed(input: {
  readonly baseDir: string;
  readonly env?: Readonly<NodeJS.ProcessEnv>;
  readonly ipcConnected?: boolean;
}): { readonly allowed: true } | { readonly allowed: false; readonly reason: string } {
  const env = input.env ?? process.env;
  const rawTrial = env[STABLE_UPDATE_TRIAL_CONTEXT_ENV];
  const hasTrialEnv = rawTrial !== undefined && rawTrial.trim() !== "";
  const ipcConnected =
    input.ipcConnected ?? (process.connected && typeof process.send === "function");

  if (hasTrialEnv && !ipcConnected) {
    return {
      allowed: false,
      reason:
        "Refusing to start stable-update trial without an active launcher IPC channel; aborting before opening databases.",
    };
  }

  const pending = findPendingStableUpdateAttemptSync(input.baseDir);
  if (pending === undefined) {
    return { allowed: true };
  }
  if (pending.hasRestoreMarker) {
    return {
      allowed: false,
      reason: `Pending stable-update restore marker (.restore-pending) exists for attempt ${pending.attemptId}; run recovery before starting.`,
    };
  }
  if (pending.state === undefined) {
    return {
      allowed: false,
      reason: `Pending stable-update attempt ${pending.attemptId} has missing or corrupt state; run recovery before starting.`,
    };
  }

  const role = pending.state.role;
  if (
    verifyActiveStableUpdateLaunchBypassSync({
      baseDir: input.baseDir,
      role,
      env,
    })
  ) {
    return { allowed: true };
  }

  if (hasTrialEnv) {
    const trialContext = parseTrialLaunchContextJson(rawTrial);
    if (
      trialContext !== undefined &&
      pending.state.phase === "trial" &&
      trialContext.attemptId === pending.attemptId &&
      trialContext.role === role &&
      trialContext.revision === pending.state.targetRevision &&
      normalizePathForCompare(trialContext.baseDir) === normalizePathForCompare(input.baseDir) &&
      verifyTrialLaunchTicket({
        baseDir: input.baseDir,
        attemptId: trialContext.attemptId,
        revision: trialContext.revision,
        role: trialContext.role,
        nonce: trialContext.nonce,
      })
    ) {
      return { allowed: true };
    }
    return {
      allowed: false,
      reason: `Trial context for attempt ${pending.attemptId} failed live-installer ticket verification against pending stable-update journal; refusing to open databases.`,
    };
  }

  return {
    allowed: false,
    reason: `Pending stable-update attempt ${pending.attemptId} (phase=${pending.state.phase}) blocks direct startup; run recovery before opening databases.`,
  };
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs: number,
  intervalMs = 50,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  return predicate();
}

export function readServerControlRecord(
  baseDir: string,
  stateDir?: string,
): StableUpdateServerControlRecord | undefined {
  const expectedStateDir = stateDir ?? NodePath.join(baseDir, "userdata");
  const { serverControlFile } = stableUpdatePaths(baseDir, undefined, expectedStateDir);
  try {
    const parsed: unknown = JSON.parse(NodeFS.readFileSync(serverControlFile, "utf8"));
    if (
      !isRecord(parsed) ||
      parsed.version !== 1 ||
      typeof parsed.pid !== "number" ||
      !Number.isSafeInteger(parsed.pid) ||
      parsed.pid < 1 ||
      !isBootQualifiedStartTime(parsed.startTime) ||
      typeof parsed.baseDir !== "string" ||
      typeof parsed.environmentId !== "string" ||
      typeof parsed.origin !== "string" ||
      typeof parsed.token !== "string" ||
      parsed.token.length === 0 ||
      typeof parsed.updatedAt !== "string"
    ) {
      return undefined;
    }
    if (normalizePathForCompare(parsed.baseDir) !== normalizePathForCompare(baseDir)) {
      return undefined;
    }
    if (
      typeof parsed.stateDir === "string" &&
      normalizePathForCompare(parsed.stateDir) !== normalizePathForCompare(expectedStateDir)
    ) {
      return undefined;
    }
    return {
      version: 1,
      pid: parsed.pid,
      startTime: parsed.startTime.trim(),
      baseDir: parsed.baseDir,
      ...(typeof parsed.stateDir === "string" ? { stateDir: parsed.stateDir } : {}),
      environmentId: parsed.environmentId,
      origin: parsed.origin,
      token: parsed.token,
      ...(typeof parsed.revision === "string" ? { revision: parsed.revision } : {}),
      ...(parsed.role === "vigilia" || parsed.role === "desktop" ? { role: parsed.role } : {}),
      updatedAt: parsed.updatedAt,
    };
  } catch {
    return undefined;
  }
}

function readProviderProcessOwnerCandidate(baseDir: string): VerifiedProcessIdentity | undefined {
  const { providerProcessesDir } = stableUpdatePaths(baseDir);
  const expectedStateDir = normalizePathForCompare(NodePath.join(baseDir, "userdata"));
  const expectedHost = NodeOS.hostname();
  let files: ReadonlyArray<string>;
  try {
    files = NodeFS.readdirSync(providerProcessesDir);
  } catch {
    return undefined;
  }
  const liveOwners = new Map<string, VerifiedProcessIdentity>();
  for (const file of files) {
    if (!file.endsWith(".json")) continue;
    try {
      const parsed: unknown = JSON.parse(
        NodeFS.readFileSync(NodePath.join(providerProcessesDir, file), "utf8"),
      );
      if (!isRecord(parsed) || parsed.hostname !== expectedHost) continue;
      if (
        typeof parsed.stateDir !== "string" ||
        normalizePathForCompare(parsed.stateDir) !== expectedStateDir
      ) {
        continue;
      }
      const owner = parseVerifiedProcessIdentity(parsed.owner);
      if (owner === undefined) continue;
      const observed = observeLinuxProcessIdentity(owner.pid);
      if (typeof observed === "object" && observed.startTime === owner.startTime) {
        liveOwners.set(`${owner.pid}:${owner.startTime}`, owner);
      }
    } catch {
      continue;
    }
  }
  return liveOwners.size === 1 ? [...liveOwners.values()][0] : undefined;
}

/**
 * Verifies the live owner holding `<baseDir>/userdata/server-owner.sqlite` without sending any
 * signal. Rejects PID-only metadata, stale/mismatched start times, wrong homes, and processes
 * not holding the home's `server-owner.sqlite` inode.
 */
export async function resolveVerifiedLiveServerOwner(input: {
  readonly baseDir: string;
  readonly expectedOwner?: VerifiedProcessIdentity;
  readonly allowSelf?: boolean;
}): Promise<
  | { readonly ok: true; readonly owner: VerifiedProcessIdentity | undefined }
  | { readonly ok: false; readonly reason: string }
> {
  if (!isServerOwnerLockHeld(input.baseDir)) {
    return { ok: true, owner: undefined };
  }

  const paths = stableUpdatePaths(input.baseDir);
  const resolvedBaseDir = normalizePathForCompare(input.baseDir);
  let runtimeCandidate: VerifiedProcessIdentity | undefined;

  if (await pathExists(paths.serverRuntimeFile)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(await NodeFSP.readFile(paths.serverRuntimeFile, "utf8"));
    } catch {
      return { ok: false, reason: "Unreadable server-runtime.json for live owner." };
    }
    if (!isRecord(parsed)) {
      return { ok: false, reason: "Invalid server-runtime.json for live owner." };
    }
    if (
      typeof parsed.baseDir === "string" &&
      normalizePathForCompare(parsed.baseDir) !== resolvedBaseDir
    ) {
      return { ok: false, reason: "server-runtime.json points to a different home." };
    }
    if (typeof parsed.pid === "number") {
      if (!isBootQualifiedStartTime(parsed.processStartTime)) {
        // Never allow PID-only runtime metadata to authorize signaling a live process.
        if (input.expectedOwner === undefined) {
          return {
            ok: false,
            reason: "server-runtime.json lacks boot-qualified processStartTime.",
          };
        }
      } else {
        runtimeCandidate = { pid: parsed.pid, startTime: parsed.processStartTime.trim() };
      }
    }
  }

  let candidate: VerifiedProcessIdentity | undefined;
  if (input.expectedOwner !== undefined) {
    const parsedExpected = parseVerifiedProcessIdentity(input.expectedOwner);
    if (parsedExpected === undefined) {
      return { ok: false, reason: "Expected owner lacks boot-qualified process identity." };
    }
    if (
      runtimeCandidate !== undefined &&
      (runtimeCandidate.pid !== parsedExpected.pid ||
        runtimeCandidate.startTime !== parsedExpected.startTime)
    ) {
      return { ok: false, reason: "Expected owner disagrees with server-runtime.json." };
    }
    candidate = parsedExpected;
  } else {
    candidate = runtimeCandidate;
    if (candidate === undefined) {
      const control = readServerControlRecord(input.baseDir);
      if (control !== undefined) {
        candidate = { pid: control.pid, startTime: control.startTime };
      }
    }
    if (candidate === undefined) {
      candidate = readProviderProcessOwnerCandidate(input.baseDir);
    }
  }

  if (candidate === undefined || (candidate.pid === process.pid && input.allowSelf !== true)) {
    return { ok: false, reason: "Live server owner identity is unknown or unverified." };
  }

  const observed = observeLinuxProcessIdentity(candidate.pid);
  if (typeof observed !== "object" || observed.startTime !== candidate.startTime) {
    return {
      ok: false,
      reason: `Owner process ${candidate.pid} does not match expected boot-qualified startTime.`,
    };
  }

  const holdsLock = processHoldsFileInode(candidate.pid, paths.serverOwnerLockFile);
  if (holdsLock !== true) {
    return {
      ok: false,
      reason: `Process ${candidate.pid} is not proven to hold ${paths.serverOwnerLockFile}.`,
    };
  }

  return { ok: true, owner: candidate };
}

async function stopVerifiedProcessIdentity(input: {
  readonly target: VerifiedProcessIdentity;
  readonly requiredFileInode?: string;
  readonly graceMs?: number;
}): Promise<void> {
  const graceMs = input.graceMs ?? TERMINATE_GRACE_MS;
  if (input.target.pid === process.pid) {
    throw new Error("Refusing to signal the installer's own process.");
  }
  if (!isBootQualifiedStartTime(input.target.startTime)) {
    throw new Error("Refusing to signal a process without boot-qualified startTime.");
  }

  const verifyTargetStillMatches = (): boolean => {
    const observed = observeLinuxProcessIdentity(input.target.pid);
    if (typeof observed !== "object" || observed.startTime !== input.target.startTime) {
      return false;
    }
    if (
      input.requiredFileInode !== undefined &&
      processHoldsFileInode(input.target.pid, input.requiredFileInode) !== true
    ) {
      return false;
    }
    return true;
  };

  if (isProcessProvenExited(input.target)) return;
  if (!verifyTargetStillMatches()) {
    throw new Error(
      `Refusing to send SIGTERM: process ${input.target.pid} failed identity or home-ownership verification.`,
    );
  }
  try {
    process.kill(input.target.pid, "SIGTERM");
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== "ESRCH") throw cause;
  }

  const exitedGracefully = await waitForCondition(
    () => isProcessProvenExited(input.target),
    graceMs,
  );
  if (!exitedGracefully) {
    // Recheck boot-qualified identity (and inode ownership when required) immediately before SIGKILL.
    if (verifyTargetStillMatches()) {
      try {
        process.kill(input.target.pid, "SIGKILL");
      } catch (cause) {
        if ((cause as NodeJS.ErrnoException).code !== "ESRCH") throw cause;
      }
      const exitedAfterKill = await waitForCondition(
        () => isProcessProvenExited(input.target),
        graceMs,
      );
      if (!exitedAfterKill) {
        throw new Error(
          `Verified process ${input.target.pid} did not exit after SIGKILL within ${graceMs}ms.`,
        );
      }
    } else if (!isProcessProvenExited(input.target)) {
      throw new Error(
        `Process ${input.target.pid} identity could not be confirmed exited before SIGKILL.`,
      );
    }
  }
}

/**
 * Terminates a verified server owner by boot-qualified PID+startTime+inode (never by PID alone
 * and never by pattern) and confirms both process exit and `server-owner.sqlite` lock release.
 */
export async function stopVerifiedServerOwner(input: {
  readonly baseDir: string;
  readonly expectedOwner?: VerifiedProcessIdentity;
  readonly graceMs?: number;
}): Promise<void> {
  const graceMs = input.graceMs ?? TERMINATE_GRACE_MS;
  if (!isServerOwnerLockHeld(input.baseDir)) {
    return;
  }
  const verified = await resolveVerifiedLiveServerOwner({
    baseDir: input.baseDir,
    ...(input.expectedOwner === undefined ? {} : { expectedOwner: input.expectedOwner }),
  });
  if (!verified.ok) {
    throw new Error(`Refusing to stop unverified server owner: ${verified.reason}`);
  }
  if (verified.owner === undefined) {
    return;
  }

  const paths = stableUpdatePaths(input.baseDir);
  await stopVerifiedProcessIdentity({
    target: verified.owner,
    requiredFileInode: paths.serverOwnerLockFile,
    graceMs,
  });

  const lockReleased = await waitForCondition(() => !isServerOwnerLockHeld(input.baseDir), graceMs);
  if (!lockReleased) {
    throw new Error(`Previous server owner still holds ${paths.serverOwnerLockFile}.`);
  }
}

/**
 * Confirms that a verified boot-qualified application process (such as the quitting Linux desktop
 * Electron main process holding Chromium's single-instance lock) has exited before launching its
 * replacement, signaling by verified boot-qualified identity only if it fails to exit on its own.
 */
export async function confirmVerifiedProcessExited(input: {
  readonly target: VerifiedProcessIdentity;
  readonly waitBeforeSignalMs?: number;
  readonly graceMs?: number;
}): Promise<void> {
  if (input.target.pid === process.pid) return;
  if (!isBootQualifiedStartTime(input.target.startTime)) {
    throw new Error("Refusing to wait on a process without boot-qualified startTime.");
  }
  if (isProcessProvenExited(input.target)) return;
  const waitMs = input.waitBeforeSignalMs ?? TERMINATE_GRACE_MS;
  const exitedNaturally = await waitForCondition(() => isProcessProvenExited(input.target), waitMs);
  if (exitedNaturally) return;
  await stopVerifiedProcessIdentity({
    target: input.target,
    ...(input.graceMs === undefined ? {} : { graceMs: input.graceMs }),
  });
}

export async function readSelectedRevisionFile(
  baseDir: string,
  fallbackRevision = "0".repeat(40),
): Promise<string> {
  const { selectedRevisionFile } = stableUpdatePaths(baseDir);
  try {
    const raw = (await NodeFSP.readFile(selectedRevisionFile, "utf8")).trim();
    return raw.length > 0 ? raw : fallbackRevision;
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return fallbackRevision;
    throw cause;
  }
}

export async function writeSelectedRevisionFile(baseDir: string, revision: string): Promise<void> {
  const { selectedRevisionFile } = stableUpdatePaths(baseDir);
  await replaceFileDurably(selectedRevisionFile, `${revision}\n`);
}

export async function readAvailableBytes(directory: string): Promise<number> {
  let current = NodePath.resolve(directory);
  for (let depth = 0; depth < 32; depth += 1) {
    try {
      const stats = await NodeFSP.statfs(current);
      return Number(stats.bavail) * Number(stats.bsize);
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause;
      const parent = NodePath.dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }
  return 0;
}

const SQLITE_PREFLIGHT_WORKER_SCRIPT = `
const { parentPort, workerData } = require("node:worker_threads");
const { DatabaseSync } = require("node:sqlite");
const fs = require("node:fs");

function runCheck() {
  const { databasePaths, minSchemaVersion, maxSchemaVersion } = workerData;
  let observedSchemaVersion = undefined;
  let hasAnyExistingDb = false;

  for (const dbPath of databasePaths) {
    if (!fs.existsSync(dbPath)) continue;
    hasAnyExistingDb = true;
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const row = db.prepare("PRAGMA quick_check").get();
      if (!row || row.quick_check !== "ok") {
        return { ok: false };
      }
      if (minSchemaVersion !== undefined || maxSchemaVersion !== undefined) {
        const hasMigrations = db
          .prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations' LIMIT 1")
          .get();
        let dbVersion = 0;
        if (hasMigrations) {
          const maxRow = db.prepare("SELECT MAX(migration_id) AS id FROM effect_sql_migrations").get();
          dbVersion = typeof maxRow?.id === "number" && Number.isFinite(maxRow.id) ? maxRow.id : 0;
        } else {
          const uvRow = db.prepare("PRAGMA user_version").get();
          dbVersion = typeof uvRow?.user_version === "number" && Number.isFinite(uvRow.user_version) ? uvRow.user_version : 0;
        }
        if (observedSchemaVersion === undefined || dbVersion > observedSchemaVersion) {
          observedSchemaVersion = dbVersion;
        }
      }
    } finally {
      db.close();
    }
  }

  if (minSchemaVersion !== undefined || maxSchemaVersion !== undefined) {
    const effective = hasAnyExistingDb ? (observedSchemaVersion ?? 0) : 0;
    if (minSchemaVersion !== undefined && effective < minSchemaVersion) {
      return { ok: false };
    }
    if (maxSchemaVersion !== undefined && effective > maxSchemaVersion) {
      return { ok: false };
    }
  }
  return { ok: true };
}

try {
  parentPort.postMessage(runCheck());
} catch {
  parentPort.postMessage({ ok: false });
}
`;

export async function checkSqliteMigrationReadiness(
  databasePaths: ReadonlyArray<string>,
  pkg?: Pick<VerifiedStablePackage, "minSchemaVersion" | "maxSchemaVersion">,
): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };
    const worker = new NodeWorkerThreads.Worker(SQLITE_PREFLIGHT_WORKER_SCRIPT, {
      eval: true,
      workerData: {
        databasePaths: [...databasePaths],
        minSchemaVersion: pkg?.minSchemaVersion,
        maxSchemaVersion: pkg?.maxSchemaVersion,
      },
    });
    worker.once("message", (msg: unknown) => {
      finish(isRecord(msg) && msg.ok === true);
    });
    worker.once("error", () => finish(false));
    worker.once("exit", () => finish(false));
  });
}

interface Phase1PreflightAssessment {
  readonly blocked: boolean;
  readonly reason?: string;
  readonly matchedSealedCut: boolean;
  readonly hasLiveWork: boolean;
  readonly sealedOwners: ReadonlyArray<VerifiedProcessIdentity>;
}

function sqliteTableExists(db: NodeSqlite.DatabaseSync, tableName: string): boolean {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1")
    .get(tableName);
  return row !== undefined;
}

/**
 * Inspects real Phase 1 DDL tables (`mesura_stable_update_attempts`, `mesura_stable_update_turns`,
 * `mesura_stable_update_scheduled_gates`, `orchestration_v2_projection_runs`) with exact
 * environment, update, and package identity checks. Unrelated historical `deferred` rows are
 * ignored; active `draining`, mismatched/blocked `cut`, or unsealed live work refuse before cut.
 */
function assessPhase1PreflightFromSqlite(input: {
  readonly databasePaths: ReadonlyArray<string>;
  readonly environmentId?: string;
  readonly updateId: string;
  readonly packageId?: string;
  readonly allowDrainingCleanAttempt?: boolean;
}): Phase1PreflightAssessment {
  let matchedSealedCut = false;
  let hasLiveWork = false;
  const sealedOwners: Array<VerifiedProcessIdentity> = [];

  for (const dbPath of input.databasePaths) {
    if (!NodeFS.existsSync(dbPath)) continue;
    try {
      const db = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
      try {
        if (sqliteTableExists(db, "orchestration_v2_projection_runs")) {
          const liveRun = db
            .prepare(
              "SELECT 1 AS live FROM orchestration_v2_projection_runs WHERE status IN ('starting', 'running', 'waiting') LIMIT 1",
            )
            .get();
          if (liveRun !== undefined) hasLiveWork = true;
        }

        if (sqliteTableExists(db, "mesura_stable_update_scheduled_gates")) {
          const runningGate = db
            .prepare(
              "SELECT 1 AS live FROM mesura_stable_update_scheduled_gates WHERE state = 'running_gate' LIMIT 1",
            )
            .get();
          if (runningGate !== undefined) hasLiveWork = true;
        }

        const hasAttemptsTable = sqliteTableExists(db, "mesura_stable_update_attempts");
        const hasTurnsTable = sqliteTableExists(db, "mesura_stable_update_turns");
        if (!hasAttemptsTable && !hasTurnsTable) continue;

        const attemptStatusByKey = new Map<string, string>();
        if (hasAttemptsTable) {
          const rows = db
            .prepare(
              "SELECT environment_id, update_id, package_id, status, blockers_json, processes_json FROM mesura_stable_update_attempts",
            )
            .all() as ReadonlyArray<{
            readonly environment_id?: unknown;
            readonly update_id?: unknown;
            readonly package_id?: unknown;
            readonly status?: unknown;
            readonly blockers_json?: unknown;
            readonly processes_json?: unknown;
          }>;

          for (const row of rows) {
            if (
              typeof row.environment_id !== "string" ||
              typeof row.update_id !== "string" ||
              typeof row.package_id !== "string" ||
              typeof row.status !== "string" ||
              typeof row.blockers_json !== "string" ||
              typeof row.processes_json !== "string"
            ) {
              return {
                blocked: true,
                reason: "Malformed mesura_stable_update_attempts row.",
                matchedSealedCut: false,
                hasLiveWork,
                sealedOwners,
              };
            }
            attemptStatusByKey.set(`${row.environment_id}\0${row.update_id}`, row.status);

            if (row.status === "draining") {
              if (input.allowDrainingCleanAttempt === true) {
                const envMatches =
                  input.environmentId !== undefined && row.environment_id === input.environmentId;
                const updateMatches = row.update_id === input.updateId;
                const pkgMatches =
                  input.packageId !== undefined && row.package_id === input.packageId;
                const parsedBlockers: unknown = JSON.parse(row.blockers_json);
                if (
                  envMatches &&
                  updateMatches &&
                  pkgMatches &&
                  Array.isArray(parsedBlockers) &&
                  parsedBlockers.length === 0
                ) {
                  matchedSealedCut = true;
                  continue;
                }
              }
              return {
                blocked: true,
                reason: `Unsealed draining Phase 1 attempt ${row.environment_id}/${row.update_id}.`,
                matchedSealedCut: false,
                hasLiveWork,
                sealedOwners,
              };
            }

            if (row.status === "cut") {
              const envMatches =
                input.environmentId !== undefined && row.environment_id === input.environmentId;
              const updateMatches = row.update_id === input.updateId;
              const pkgMatches =
                input.packageId !== undefined && row.package_id === input.packageId;
              if (!envMatches || !updateMatches || !pkgMatches) {
                return {
                  blocked: true,
                  reason: `Mismatched sealed Phase 1 cut ${row.environment_id}/${row.update_id} (${row.package_id}).`,
                  matchedSealedCut: false,
                  hasLiveWork,
                  sealedOwners,
                };
              }
              const parsedBlockers: unknown = JSON.parse(row.blockers_json);
              if (!Array.isArray(parsedBlockers) || parsedBlockers.length > 0) {
                return {
                  blocked: true,
                  reason: "Sealed Phase 1 cut still carries blockers.",
                  matchedSealedCut: false,
                  hasLiveWork,
                  sealedOwners,
                };
              }
              const parsedProcesses: unknown = JSON.parse(row.processes_json);
              if (!Array.isArray(parsedProcesses)) {
                return {
                  blocked: true,
                  reason: "Sealed Phase 1 cut has invalid processes_json.",
                  matchedSealedCut: false,
                  hasLiveWork,
                  sealedOwners,
                };
              }
              for (const proc of parsedProcesses) {
                if (!isRecord(proc)) {
                  return {
                    blocked: true,
                    reason: "Invalid process record in sealed Phase 1 cut.",
                    matchedSealedCut: false,
                    hasLiveWork,
                    sealedOwners,
                  };
                }
                const owner = parseVerifiedProcessIdentity(proc.owner);
                if (owner !== undefined) sealedOwners.push(owner);
              }
              matchedSealedCut = true;
              continue;
            }

            // Reject deferred/cancelled only when it matches THIS exact attempt; ignore unrelated historical rows.
            if (
              (row.status === "deferred" || row.status === "cancelled") &&
              row.update_id === input.updateId &&
              (input.environmentId === undefined || row.environment_id === input.environmentId)
            ) {
              return {
                blocked: true,
                reason: `Phase 1 attempt ${row.environment_id}/${row.update_id} is ${row.status}, not cut.`,
                matchedSealedCut: false,
                hasLiveWork,
                sealedOwners,
              };
            }
          }
        }

        if (hasTurnsTable) {
          const pendingTurns = db
            .prepare(
              "SELECT environment_id, update_id, thread_id FROM mesura_stable_update_turns WHERE outcome = 'pending'",
            )
            .all() as ReadonlyArray<{
            readonly environment_id?: unknown;
            readonly update_id?: unknown;
            readonly thread_id?: unknown;
          }>;
          for (const turn of pendingTurns) {
            if (typeof turn.environment_id !== "string" || typeof turn.update_id !== "string") {
              return {
                blocked: true,
                reason: "Malformed mesura_stable_update_turns row.",
                matchedSealedCut: false,
                hasLiveWork,
                sealedOwners,
              };
            }
            const parentStatus = attemptStatusByKey.get(
              `${turn.environment_id}\0${turn.update_id}`,
            );
            const allowedCoordinatedDraining =
              input.allowDrainingCleanAttempt === true &&
              parentStatus === "draining" &&
              turn.update_id === input.updateId &&
              (input.environmentId === undefined || turn.environment_id === input.environmentId) &&
              matchedSealedCut;
            if (
              parentStatus === undefined ||
              (parentStatus === "draining" && !allowedCoordinatedDraining)
            ) {
              return {
                blocked: true,
                reason: `Pending turn on unsealed Phase 1 attempt ${turn.environment_id}/${turn.update_id}.`,
                matchedSealedCut: false,
                hasLiveWork,
                sealedOwners,
              };
            }
            if (turn.update_id === input.updateId && !matchedSealedCut) {
              return {
                blocked: true,
                reason: `Pending turns exist for ${turn.update_id} without a matching sealed cut.`,
                matchedSealedCut: false,
                hasLiveWork,
                sealedOwners,
              };
            }
          }
        }
      } finally {
        db.close();
      }
    } catch {
      // Conservative: unreadable or corrupt orchestration DB blocks cut.
      return {
        blocked: true,
        reason: `Unreadable SQLite database during Phase 1 preflight: ${dbPath}`,
        matchedSealedCut: false,
        hasLiveWork: true,
        sealedOwners,
      };
    }
  }

  if (hasLiveWork && !matchedSealedCut) {
    return {
      blocked: true,
      reason: "Live orchestration work requires a matching sealed Phase 1 cut before shutdown.",
      matchedSealedCut: false,
      hasLiveWork: true,
      sealedOwners,
    };
  }

  return {
    blocked: false,
    matchedSealedCut,
    hasLiveWork,
    sealedOwners,
  };
}

function isFreshRecordedAt(
  recordedAt: string | undefined,
  maxAgeMs: number,
  nowMs = Date.now(),
): boolean {
  if (typeof recordedAt !== "string" || recordedAt.trim() === "") return false;
  const parsedMs = Date.parse(recordedAt);
  if (!Number.isFinite(parsedMs)) return false;
  const ageMs = nowMs - parsedMs;
  return ageMs <= maxAgeMs && ageMs >= -MAX_FUTURE_CLOCK_SKEW_MS;
}

export async function inspectLocalWorkEvidence(input: {
  readonly baseDir: string;
  readonly databasePaths: ReadonlyArray<string>;
  readonly attemptId: string;
  readonly phase1UpdateId?: string;
  readonly environmentId?: string;
  readonly pkg?: VerifiedStablePackage;
  readonly preflightEvidence?: StableUpdatePreflightEvidence;
  readonly preflightMaxAgeMs?: number;
  readonly preflightNowMs?: number;
  readonly previousOwner?: VerifiedProcessIdentity;
  readonly allowSelfOwner?: boolean;
  readonly allowDrainingCleanAttempt?: boolean;
  readonly skipSqlitePhase1Check?: boolean;
}): Promise<StableUpdateWorkState> {
  const maxAgeMs = input.preflightMaxAgeMs ?? STABLE_UPDATE_PREFLIGHT_MAX_AGE_MS;
  const nowMs = input.preflightNowMs ?? Date.now();
  const fileEnvironmentId = readEnvironmentIdFile(input.baseDir);
  if (
    input.environmentId !== undefined &&
    fileEnvironmentId !== undefined &&
    input.environmentId !== fileEnvironmentId
  ) {
    return { unsavedDrafts: [], activeTerminals: [], inUse: true };
  }
  const resolvedEnvironmentId = input.environmentId ?? fileEnvironmentId;
  const phase1UpdateId = input.phase1UpdateId ?? input.attemptId;

  let evidence = input.preflightEvidence;
  let evidenceFromFile = false;
  if (evidence === undefined) {
    const { preflightEvidenceFile } = stableUpdatePaths(input.baseDir);
    if (await pathExists(preflightEvidenceFile)) {
      evidenceFromFile = true;
      try {
        const parsed: unknown = JSON.parse(await NodeFSP.readFile(preflightEvidenceFile, "utf8"));
        if (
          isRecord(parsed) &&
          Array.isArray(parsed.unsavedDrafts) &&
          parsed.unsavedDrafts.every((item) => typeof item === "string") &&
          Array.isArray(parsed.activeTerminals) &&
          parsed.activeTerminals.every((item) => typeof item === "string") &&
          typeof parsed.inUse === "boolean"
        ) {
          const parsedOwner = parseVerifiedProcessIdentity(parsed.owner);
          if (parsed.owner !== undefined && parsedOwner === undefined) {
            return { unsavedDrafts: [], activeTerminals: [], inUse: true };
          }
          evidence = {
            ...(typeof parsed.attemptId === "string" ? { attemptId: parsed.attemptId } : {}),
            ...(typeof parsed.revision === "string" ? { revision: parsed.revision } : {}),
            ...(typeof parsed.packageId === "string" ? { packageId: parsed.packageId } : {}),
            ...(typeof parsed.environmentId === "string"
              ? { environmentId: parsed.environmentId }
              : {}),
            ...(parsedOwner === undefined ? {} : { owner: parsedOwner }),
            unsavedDrafts: parsed.unsavedDrafts,
            activeTerminals: parsed.activeTerminals,
            inUse: parsed.inUse,
            ...(typeof parsed.recordedAt === "string" ? { recordedAt: parsed.recordedAt } : {}),
          };
        } else {
          return { unsavedDrafts: [], activeTerminals: [], inUse: true };
        }
      } catch {
        return { unsavedDrafts: [], activeTerminals: [], inUse: true };
      }
    }
  }

  if (evidence !== undefined) {
    if (evidence.unsavedDrafts.length > 0 || evidence.activeTerminals.length > 0) {
      return {
        unsavedDrafts: evidence.unsavedDrafts,
        activeTerminals: evidence.activeTerminals,
        inUse: evidence.inUse,
      };
    }
    if (
      evidence.attemptId !== undefined &&
      evidence.attemptId !== input.attemptId &&
      evidence.attemptId !== phase1UpdateId
    ) {
      return { unsavedDrafts: [], activeTerminals: [], inUse: true };
    }
    if (
      evidence.revision !== undefined &&
      input.pkg !== undefined &&
      evidence.revision !== input.pkg.revision
    ) {
      return { unsavedDrafts: [], activeTerminals: [], inUse: true };
    }
    if (
      evidence.packageId !== undefined &&
      input.pkg !== undefined &&
      evidence.packageId !== input.pkg.packageId
    ) {
      return { unsavedDrafts: [], activeTerminals: [], inUse: true };
    }
    if (
      evidence.environmentId !== undefined &&
      resolvedEnvironmentId !== undefined &&
      evidence.environmentId !== resolvedEnvironmentId
    ) {
      return { unsavedDrafts: [], activeTerminals: [], inUse: true };
    }
    if (
      evidence.recordedAt !== undefined &&
      !isFreshRecordedAt(evidence.recordedAt, maxAgeMs, nowMs)
    ) {
      return { unsavedDrafts: [], activeTerminals: [], inUse: true };
    }
    if (evidenceFromFile && !isFreshRecordedAt(evidence.recordedAt, maxAgeMs, nowMs)) {
      return { unsavedDrafts: [], activeTerminals: [], inUse: true };
    }
  }

  const effectiveEnvironmentId = resolvedEnvironmentId ?? evidence?.environmentId;
  const phase1 =
    input.skipSqlitePhase1Check === true
      ? { blocked: false, matchedSealedCut: false, hasLiveWork: false, sealedOwners: [] }
      : assessPhase1PreflightFromSqlite({
          databasePaths: input.databasePaths,
          ...(effectiveEnvironmentId === undefined
            ? {}
            : { environmentId: effectiveEnvironmentId }),
          updateId: phase1UpdateId,
          ...(input.pkg === undefined ? {} : { packageId: input.pkg.packageId }),
          ...(input.allowDrainingCleanAttempt === true ? { allowDrainingCleanAttempt: true } : {}),
        });
  if (phase1.blocked) {
    return { unsavedDrafts: [], activeTerminals: [], inUse: true };
  }

  // Missing preflight evidence must never be treated as empty drafts/terminals/active-use.
  if (evidence === undefined) {
    return { unsavedDrafts: [], activeTerminals: [], inUse: true };
  }
  if (!isFreshRecordedAt(evidence.recordedAt, maxAgeMs, nowMs)) {
    return { unsavedDrafts: [], activeTerminals: [], inUse: true };
  }

  const liveOwner = isServerOwnerLockHeld(input.baseDir);
  if (liveOwner) {
    const expectedOwner = input.previousOwner ?? evidence.owner;
    const ownerCheck = await resolveVerifiedLiveServerOwner({
      baseDir: input.baseDir,
      ...(expectedOwner === undefined ? {} : { expectedOwner }),
      ...(input.allowSelfOwner === true ? { allowSelf: true } : {}),
    });
    if (!ownerCheck.ok || ownerCheck.owner === undefined) {
      return { unsavedDrafts: [], activeTerminals: [], inUse: true };
    }
    if (
      phase1.sealedOwners.length > 0 &&
      !phase1.sealedOwners.some(
        (sealed) =>
          sealed.pid === ownerCheck.owner!.pid && sealed.startTime === ownerCheck.owner!.startTime,
      )
    ) {
      return { unsavedDrafts: [], activeTerminals: [], inUse: true };
    }
  }

  return {
    unsavedDrafts: evidence.unsavedDrafts,
    activeTerminals: evidence.activeTerminals,
    inUse: evidence.inUse,
  };
}

async function verifyStagedPackageFiles(input: {
  readonly revisionDir: string;
  readonly revision: string;
  readonly entrypoint: string;
  readonly sha256: string;
  readonly files?: ReadonlyArray<VerifiedStablePackageFile>;
}): Promise<{ readonly revisionDir: string; readonly entrypointPath: string }> {
  const realRevisionDir = await NodeFSP.realpath(input.revisionDir);
  const candidateEntrypoint = NodePath.resolve(realRevisionDir, input.entrypoint);
  const entryStat = await NodeFSP.lstat(candidateEntrypoint);
  if (!entryStat.isFile() || entryStat.isSymbolicLink()) {
    throw new Error(`Staged artifact ${candidateEntrypoint} is missing or not a regular file.`);
  }
  const realEntrypoint = await NodeFSP.realpath(candidateEntrypoint);
  if (!isPathInsideDirectory(realRevisionDir, realEntrypoint)) {
    throw new Error(`Staged artifact entrypoint escapes ${realRevisionDir}.`);
  }
  const entryDigest = await sha256File(realEntrypoint);
  if (entryDigest.sha256 !== input.sha256) {
    throw new Error(
      `Staged artifact checksum mismatch for ${input.revision}: expected ${input.sha256}, got ${entryDigest.sha256}.`,
    );
  }
  let listedFiles = input.files;
  if (listedFiles === undefined) {
    const manifestPath = NodePath.join(realRevisionDir, "manifest.json");
    if (await pathExists(manifestPath)) {
      const parsed: unknown = JSON.parse(await NodeFSP.readFile(manifestPath, "utf8"));
      if (isRecord(parsed) && parsed.files !== undefined) {
        const parsedFiles = parseVerifiedPackageFiles(parsed.files);
        if (parsedFiles === undefined) {
          throw new Error(`Staged manifest files list is invalid for ${input.revision}.`);
        }
        listedFiles = parsedFiles;
      }
    }
  }
  for (const fileEntry of listedFiles ?? []) {
    const candidateFile = NodePath.resolve(realRevisionDir, fileEntry.path);
    const stat = await NodeFSP.lstat(candidateFile);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new Error(
        `Staged package file ${fileEntry.path} is missing or not a regular file for ${input.revision}.`,
      );
    }
    const realFile = await NodeFSP.realpath(candidateFile);
    if (!isPathInsideDirectory(realRevisionDir, realFile)) {
      throw new Error(`Staged package file ${fileEntry.path} escapes ${realRevisionDir}.`);
    }
    const digest = await sha256File(realFile);
    if (digest.sha256 !== fileEntry.sha256) {
      throw new Error(
        `Staged package file checksum mismatch for ${fileEntry.path} (${input.revision}): expected ${fileEntry.sha256}, got ${digest.sha256}.`,
      );
    }
  }
  return {
    revisionDir: input.revisionDir,
    entrypointPath: NodePath.join(input.revisionDir, input.entrypoint),
  };
}

async function syncTreeDurably(directory: string): Promise<void> {
  const entries = await NodeFSP.readdir(directory, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = NodePath.join(directory, entry.name);
    if (entry.isDirectory()) {
      await syncTreeDurably(fullPath);
    } else if (entry.isFile()) {
      await syncFile(fullPath);
    }
  }
  await syncDirectory(directory);
}

/** Stages the verified package into an immutable per-revision directory, keeping prior revisions intact. */
export async function stageVerifiedPackage(
  baseDir: string,
  pkg: VerifiedStablePackage,
): Promise<StableUpdateStagedArtifact> {
  const paths = stableUpdatePaths(baseDir);
  const revisionDir = paths.revisionDir(pkg.revision);
  const stagedEntrypoint = NodePath.join(revisionDir, pkg.entrypoint);
  if (await pathExists(stagedEntrypoint)) {
    const existingOk = await verifyStagedPackageFiles({
      revisionDir,
      revision: pkg.revision,
      entrypoint: pkg.entrypoint,
      sha256: pkg.sha256,
      files: pkg.files,
    })
      .then(() => true)
      .catch(() => false);
    if (existingOk) {
      return {
        revision: pkg.revision,
        revisionDir,
        entrypoint: pkg.entrypoint,
        entrypointPath: stagedEntrypoint,
        sha256: pkg.sha256,
        files: pkg.files,
        packageId: pkg.packageId,
        ...(pkg.version === undefined ? {} : { version: pkg.version }),
        ...(pkg.artifactKind === undefined ? {} : { artifactKind: pkg.artifactKind }),
      };
    }
  }

  await NodeFSP.mkdir(paths.revisionsDir, { recursive: true, mode: 0o700 });
  const stagingDir = `${revisionDir}.${process.pid}.${NodeCrypto.randomUUID()}.staging`;
  await NodeFSP.rm(stagingDir, { recursive: true, force: true });
  try {
    await NodeFSP.cp(pkg.packageDirectory, stagingDir, { recursive: true, dereference: false });
    await verifyStagedPackageFiles({
      revisionDir: stagingDir,
      revision: pkg.revision,
      entrypoint: pkg.entrypoint,
      sha256: pkg.sha256,
      files: pkg.files,
    });
    await syncTreeDurably(stagingDir);
    await NodeFSP.rm(revisionDir, { recursive: true, force: true });
    await NodeFSP.rename(stagingDir, revisionDir);
    await syncDirectory(paths.revisionsDir);
    return {
      revision: pkg.revision,
      revisionDir,
      entrypoint: pkg.entrypoint,
      entrypointPath: NodePath.join(revisionDir, pkg.entrypoint),
      sha256: pkg.sha256,
      files: pkg.files,
      packageId: pkg.packageId,
      ...(pkg.version === undefined ? {} : { version: pkg.version }),
      ...(pkg.artifactKind === undefined ? {} : { artifactKind: pkg.artifactKind }),
    };
  } catch (cause) {
    await NodeFSP.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
    throw cause;
  }
}

/** Verifies an already-staged artifact (entrypoint and all listed files) without needing the original source package directory. */
export async function verifyStagedArtifact(
  staged: StableUpdateStagedArtifact,
): Promise<{ readonly revisionDir: string; readonly entrypointPath: string }> {
  return verifyStagedPackageFiles({
    revisionDir: staged.revisionDir,
    revision: staged.revision,
    entrypoint: staged.entrypoint,
    sha256: staged.sha256,
    ...(staged.files === undefined ? {} : { files: staged.files }),
  });
}

export async function readInstalledStableVersion(
  baseDir: string,
  fallbackVersion?: string,
): Promise<string | undefined> {
  const paths = stableUpdatePaths(baseDir);
  try {
    const linkTarget = await NodeFSP.readlink(paths.currentLink);
    const revDir = NodePath.resolve(NodePath.dirname(paths.currentLink), linkTarget);
    const parsed: unknown = JSON.parse(
      await NodeFSP.readFile(NodePath.join(revDir, "manifest.json"), "utf8"),
    );
    if (isRecord(parsed) && typeof parsed.version === "string" && parsed.version.trim() !== "") {
      return parsed.version.trim();
    }
  } catch {
    // No staged current revision manifest; fall back to host package version.
  }
  return fallbackVersion;
}

export async function writeActiveRuntimeRecord(
  baseDir: string,
  record: StableUpdateActiveRuntimeRecord,
): Promise<void> {
  const { activeRuntimeFile } = stableUpdatePaths(baseDir);
  await replaceFileDurably(activeRuntimeFile, `${JSON.stringify(record, null, 2)}\n`);
}

export async function readActiveRuntimeRecord(
  baseDir: string,
): Promise<StableUpdateActiveRuntimeRecord | undefined> {
  const { activeRuntimeFile } = stableUpdatePaths(baseDir);
  try {
    const parsed: unknown = JSON.parse(await NodeFSP.readFile(activeRuntimeFile, "utf8"));
    if (
      !isRecord(parsed) ||
      parsed.version !== 1 ||
      typeof parsed.revision !== "string" ||
      !REVISION_PATTERN.test(parsed.revision) ||
      typeof parsed.revisionDir !== "string" ||
      typeof parsed.entrypointPath !== "string" ||
      typeof parsed.sha256 !== "string" ||
      !SHA256_PATTERN.test(parsed.sha256) ||
      typeof parsed.command !== "string" ||
      typeof parsed.updatedAt !== "string"
    ) {
      return undefined;
    }
    const args = parseStringArray(parsed.args);
    return {
      version: 1,
      revision: parsed.revision,
      revisionDir: parsed.revisionDir,
      entrypointPath: parsed.entrypointPath,
      sha256: parsed.sha256,
      command: parsed.command,
      ...(args === undefined ? {} : { args }),
      ...(typeof parsed.packageVersion === "string"
        ? { packageVersion: parsed.packageVersion }
        : {}),
      updatedAt: parsed.updatedAt,
    };
  } catch {
    return undefined;
  }
}

export async function switchCurrentRevisionLink(
  baseDir: string,
  revision: string,
  explicitRevisionDir?: string,
): Promise<string> {
  const paths = stableUpdatePaths(baseDir);
  const revisionDir = explicitRevisionDir ?? paths.revisionDir(revision);
  await NodeFSP.mkdir(paths.root, { recursive: true, mode: 0o700 });
  const tempLink = `${paths.currentLink}.${process.pid}.${NodeCrypto.randomUUID()}.tmp`;
  await NodeFSP.rm(tempLink, { force: true });
  await NodeFSP.symlink(revisionDir, tempLink);
  await NodeFSP.rename(tempLink, paths.currentLink);
  await syncDirectory(paths.root);
  return revisionDir;
}

async function resolvePreviousTargetInfo(
  baseDir: string,
  previousRevision: string,
): Promise<StableUpdatePreviousTarget> {
  const paths = stableUpdatePaths(baseDir);
  let revisionDir: string | undefined;
  try {
    const linkTarget = await NodeFSP.readlink(paths.currentLink);
    const resolved = NodePath.resolve(NodePath.dirname(paths.currentLink), linkTarget);
    if (await pathExists(resolved)) {
      revisionDir = resolved;
    }
  } catch {
    // No current symlink yet.
  }
  if (revisionDir === undefined) {
    const fallbackDir = paths.revisionDir(previousRevision);
    if (await pathExists(fallbackDir)) {
      revisionDir = fallbackDir;
    }
  }

  let entrypointPath: string | undefined;
  let sha256: string | undefined;
  if (revisionDir !== undefined) {
    const manifestPath = NodePath.join(revisionDir, "manifest.json");
    try {
      const parsed: unknown = JSON.parse(await NodeFSP.readFile(manifestPath, "utf8"));
      if (isRecord(parsed) && typeof parsed.entrypoint === "string") {
        const candidate = NodePath.resolve(revisionDir, parsed.entrypoint);
        if (await pathExists(candidate)) {
          entrypointPath = candidate;
          if (typeof parsed.sha256 === "string" && SHA256_PATTERN.test(parsed.sha256)) {
            sha256 = parsed.sha256;
          }
        }
      }
    } catch {
      // Optional manifest.
    }
  }

  return {
    revision: previousRevision,
    ...(revisionDir === undefined ? {} : { revisionDir }),
    ...(entrypointPath === undefined ? {} : { entrypointPath }),
    ...(sha256 === undefined ? {} : { sha256 }),
  };
}

/**
 * Runs a candidate binary in isolated trial mode. Requires a matching IPC `prepared` message
 * carrying `updateId`, `revision`, `role`, `baseDir`, and `nonce` — never treats a silent exit 0
 * as sufficient. On timeout or error, waits for verified child exit and `server-owner.sqlite`
 * release before returning so rollback can never race a still-running writer.
 */
export async function runTrialCandidateProcess(input: {
  readonly command: string;
  readonly args?: ReadonlyArray<string>;
  readonly baseDir: string;
  readonly attemptId: string;
  readonly revision: string;
  readonly fromRevision: string;
  readonly role: StableUpdateHostRole;
  readonly env?: Readonly<NodeJS.ProcessEnv>;
  readonly replaceEnv?: boolean;
  readonly timeoutMs?: number;
  readonly graceMs?: number;
  readonly onSpawned?: (identity: VerifiedProcessIdentity) => Promise<void>;
}): Promise<void> {
  if (isServerOwnerLockHeld(input.baseDir)) {
    throw new Error("Cannot start trial while another server holds server-owner.sqlite.");
  }
  const timeoutMs = input.timeoutMs ?? TRIAL_TIMEOUT_MS;
  const graceMs = input.graceMs ?? TERMINATE_GRACE_MS;
  const resolvedBaseDir = normalizePathForCompare(input.baseDir);
  const nonce = NodeCrypto.randomUUID();
  const trialContext: StableUpdateTrialContext = {
    attemptId: input.attemptId,
    revision: input.revision,
    fromRevision: input.fromRevision,
    role: input.role,
    baseDir: resolvedBaseDir,
    nonce,
  };
  const childEnv: NodeJS.ProcessEnv = {
    ...(input.replaceEnv === true ? {} : process.env),
    ...input.env,
    T3CODE_HOME: input.baseDir,
    [STABLE_UPDATE_TRIAL_CONTEXT_ENV]: JSON.stringify(trialContext),
    [STABLE_UPDATE_REVISION_ENV]: input.revision,
    [STABLE_UPDATE_ROLE_ENV]: input.role,
  };
  delete childEnv[STABLE_UPDATE_ACTIVE_CONTEXT_ENV];
  // Detached Electron desktop workers run under ELECTRON_RUN_AS_NODE=1; actual AppImage launches must not inherit it.
  if (input.role === "desktop") {
    delete childEnv.ELECTRON_RUN_AS_NODE;
  }
  const paths = stableUpdatePaths(resolvedBaseDir, input.attemptId);
  const trialLaunchFile = paths.trialLaunchFile!;
  const installerIdentity = readCurrentProcessIdentity();
  const wroteTrialTicket =
    installerIdentity !== undefined && isSqliteLockHeld(paths.installerLockFile);
  if (wroteTrialTicket && installerIdentity !== undefined) {
    await NodeFSP.mkdir(paths.attemptDir!, { recursive: true, mode: 0o700 });
    const trialTicket: StableUpdateTrialLaunchTicket = {
      version: 1,
      attemptId: input.attemptId,
      revision: input.revision,
      role: input.role,
      baseDir: resolvedBaseDir,
      nonce,
      installer: installerIdentity,
      createdAt: new Date().toISOString(),
    };
    await replaceFileDurably(trialLaunchFile, `${JSON.stringify(trialTicket, null, 2)}\n`);
  }

  const cleanupTrialTicket = async () => {
    if (!wroteTrialTicket) return;
    try {
      const existingTicket = readTrialLaunchTicket(resolvedBaseDir, input.attemptId);
      if (existingTicket?.nonce === nonce) {
        await NodeFSP.rm(trialLaunchFile, { force: true });
        await syncDirectory(NodePath.dirname(trialLaunchFile));
      }
    } catch {}
  };

  try {
    const child = NodeChildProcess.spawn(input.command, [...(input.args ?? [])], {
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    });

    let stderrTail = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      stderrTail = `${stderrTail}${chunk.toString("utf8")}`.slice(-4_000);
    });

    let preparedReceived = false;
    let timedOut = false;
    let spawnError: Error | undefined;
    let exitedEarly = false;
    let stopping = false;
    let onChildSettled: (() => void) | undefined;

    const childIdentity =
      child.pid === undefined
        ? undefined
        : (() => {
            const startTime = readLinuxProcessStartTime(child.pid);
            return startTime === undefined ? undefined : { pid: child.pid, startTime };
          })();

    const stopChildSafely = async (): Promise<void> => {
      if (stopping) return;
      stopping = true;
      if (child.exitCode !== null || child.signalCode !== null) return;
      if (child.connected && child.send !== undefined) {
        try {
          child.send({ type: "stop" }, () => undefined);
        } catch {}
      }
      if (childIdentity !== undefined) {
        await stopVerifiedProcessIdentity({ target: childIdentity, graceMs }).catch(
          () => undefined,
        );
        return;
      }
      child.kill("SIGTERM");
      const exited = await waitForCondition(
        () => child.exitCode !== null || child.signalCode !== null,
        graceMs,
      );
      if (!exited && child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
        await waitForCondition(() => child.exitCode !== null || child.signalCode !== null, graceMs);
      }
    };

    let stopPromise: Promise<void> | undefined;

    // Attach IPC/error/exit listeners immediately after spawn so fast-exiting candidates cannot
    // race past `await input.onSpawned(...)` and leave the trial waiter unsettled.
    child.on("message", (raw: unknown) => {
      if (!isRecord(raw) || raw.type !== "prepared") return;
      if (
        raw.updateId === input.attemptId &&
        raw.revision === input.revision &&
        raw.role === input.role &&
        typeof raw.baseDir === "string" &&
        normalizePathForCompare(raw.baseDir) === resolvedBaseDir &&
        raw.nonce === nonce
      ) {
        preparedReceived = true;
        stopPromise = stopChildSafely();
      }
    });
    child.once("error", (error) => {
      spawnError = error;
      onChildSettled?.();
    });
    child.once("exit", () => {
      exitedEarly = true;
      onChildSettled?.();
    });

    if (childIdentity !== undefined && input.onSpawned !== undefined) {
      await input.onSpawned(childIdentity);
    }

    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        resolve();
      };

      const timeout = setTimeout(() => {
        timedOut = true;
        stopPromise = stopChildSafely().finally(done);
      }, timeoutMs);
      timeout.unref();

      onChildSettled = done;
      if (
        spawnError !== undefined ||
        exitedEarly ||
        child.exitCode !== null ||
        child.signalCode !== null
      ) {
        done();
      }
    });

    if (stopPromise !== undefined) {
      await stopPromise;
    }

    // Never return while the trial child is still alive or still holding server-owner.sqlite.
    if (childIdentity !== undefined && !isProcessProvenExited(childIdentity)) {
      await stopVerifiedProcessIdentity({ target: childIdentity, graceMs });
    }
    const lockFree = await waitForCondition(() => !isServerOwnerLockHeld(input.baseDir), graceMs);
    if (!lockFree) {
      throw new Error("Trial process still holds server-owner.sqlite; refusing to proceed.");
    }

    if (spawnError !== undefined) {
      throw spawnError;
    }
    if (timedOut) {
      throw new Error(`Candidate trial timed out after ${timeoutMs}ms.`);
    }
    if (!preparedReceived) {
      throw new Error(
        `Candidate trial exited without matching prepared evidence (exit=${String(child.exitCode ?? child.signalCode)}): ${stderrTail.trim()}`,
      );
    }
  } finally {
    await cleanupTrialTicket();
  }
}

function parseActiveReadyRecord(
  raw: unknown,
  expected: {
    readonly attemptId: string;
    readonly revision: string;
    readonly role: StableUpdateHostRole;
    readonly resolvedBaseDir: string;
    readonly nonce: string;
  },
): StableUpdateActiveReadyRecord | undefined {
  if (!isRecord(raw)) return undefined;
  if (
    raw.type !== "active-ready" ||
    raw.attemptId !== expected.attemptId ||
    raw.revision !== expected.revision ||
    raw.role !== expected.role ||
    typeof raw.baseDir !== "string" ||
    normalizePathForCompare(raw.baseDir) !== expected.resolvedBaseDir ||
    raw.nonce !== expected.nonce ||
    typeof raw.pid !== "number" ||
    !Number.isSafeInteger(raw.pid) ||
    raw.pid < 1 ||
    !isBootQualifiedStartTime(raw.startTime)
  ) {
    return undefined;
  }
  return {
    type: "active-ready",
    attemptId: expected.attemptId,
    revision: expected.revision,
    role: expected.role,
    baseDir: raw.baseDir,
    nonce: expected.nonce,
    pid: raw.pid,
    startTime: raw.startTime.trim(),
    ...(typeof raw.environmentId === "string" && raw.environmentId.trim() !== ""
      ? { environmentId: raw.environmentId.trim() }
      : {}),
    ...(typeof raw.origin === "string" && raw.origin.trim() !== ""
      ? { origin: raw.origin.trim() }
      : {}),
    ...(typeof raw.controlToken === "string" && raw.controlToken.trim() !== ""
      ? { controlToken: raw.controlToken.trim() }
      : {}),
    ...(typeof raw.phase1Recovered === "boolean" ? { phase1Recovered: raw.phase1Recovered } : {}),
  };
}

async function verifyActiveHttpEndpoint(ready: StableUpdateActiveReadyRecord): Promise<void> {
  if (ready.origin === undefined) return;
  const targetUrl =
    ready.controlToken !== undefined
      ? new URL("/_mesura/stable-update/status", ready.origin)
      : new URL("/.well-known/t3/environment", ready.origin);
  const response = await fetch(targetUrl, {
    method: "GET",
    headers:
      ready.controlToken === undefined
        ? {}
        : { "x-mesura-stable-update-token": ready.controlToken },
    signal: AbortSignal.timeout(5_000),
  });
  if (!response.ok) {
    throw new Error(`Active process readiness probe failed with HTTP ${response.status}.`);
  }
  if (ready.controlToken !== undefined) {
    const body = (await response.json()) as unknown;
    if (
      !isRecord(body) ||
      body.ok !== true ||
      body.revision !== ready.revision ||
      typeof body.baseDir !== "string" ||
      normalizePathForCompare(body.baseDir) !== normalizePathForCompare(ready.baseDir) ||
      (body.stateDir !== undefined &&
        ready.stateDir !== undefined &&
        (typeof body.stateDir !== "string" ||
          normalizePathForCompare(body.stateDir) !== normalizePathForCompare(ready.stateDir))) ||
      (body.pid !== undefined && body.pid !== ready.pid) ||
      (body.startTime !== undefined && body.startTime !== ready.startTime) ||
      (body.role !== undefined && body.role !== ready.role)
    ) {
      throw new Error("Active server status response did not match expected home or revision.");
    }
  }
}

/**
 * Spawns the selected revision in active mode (detached, without trial context) and confirms
 * positive readiness matching `(role, baseDir, attemptId, revision, nonce)` from a live process
 * that is either the spawned child or its live descendant before returning.
 */
export async function startAndVerifyActiveProcess(input: {
  readonly command: string;
  readonly args?: ReadonlyArray<string>;
  readonly baseDir: string;
  readonly attemptId: string;
  readonly revision: string;
  readonly role: StableUpdateHostRole;
  readonly mode?: "target" | "rollback";
  readonly env?: Readonly<NodeJS.ProcessEnv>;
  readonly replaceEnv?: boolean;
  readonly timeoutMs?: number;
  readonly spawnProcess?: (spawnInput: {
    readonly command: string;
    readonly args: ReadonlyArray<string>;
    readonly env: Readonly<NodeJS.ProcessEnv>;
  }) => Promise<NodeChildProcess.ChildProcess>;
}): Promise<StableUpdateActiveReadyRecord> {
  const timeoutMs = input.timeoutMs ?? STABLE_UPDATE_ACTIVE_READY_TIMEOUT_MS;
  const mode = input.mode ?? "target";
  const resolvedBaseDir = normalizePathForCompare(input.baseDir);
  const paths = stableUpdatePaths(resolvedBaseDir, input.attemptId);
  const nonce = NodeCrypto.randomUUID();
  const readyFile = NodePath.join(paths.attemptDir!, `active-ready-${nonce}.json`);
  const activeLaunchFile = paths.activeLaunchFile!;
  await NodeFSP.mkdir(paths.attemptDir!, { recursive: true, mode: 0o700 });
  await NodeFSP.rm(readyFile, { force: true });

  const installerIdentity = readCurrentProcessIdentity();
  if (installerIdentity !== undefined) {
    const ticket: StableUpdateActiveLaunchTicket = {
      version: 1,
      attemptId: input.attemptId,
      revision: input.revision,
      role: input.role,
      baseDir: resolvedBaseDir,
      mode,
      nonce,
      readyFile,
      installer: installerIdentity,
      createdAt: new Date().toISOString(),
    };
    await replaceFileDurably(activeLaunchFile, `${JSON.stringify(ticket, null, 2)}\n`);
  }

  const cleanupLaunchTicket = async () => {
    try {
      const existing = readActiveLaunchTicket(input.baseDir, input.attemptId);
      if (existing?.nonce === nonce) {
        await NodeFSP.rm(activeLaunchFile, { force: true });
        await syncDirectory(NodePath.dirname(activeLaunchFile));
      }
    } catch {}
  };

  try {
    const activeContext: StableUpdateActiveLaunchContext = {
      attemptId: input.attemptId,
      revision: input.revision,
      role: input.role,
      baseDir: resolvedBaseDir,
      nonce,
      readyFile,
    };

    const childEnv: NodeJS.ProcessEnv = {
      ...(input.replaceEnv === true ? {} : process.env),
      ...input.env,
      T3CODE_HOME: input.baseDir,
      [STABLE_UPDATE_ACTIVE_CONTEXT_ENV]: JSON.stringify(activeContext),
      [STABLE_UPDATE_REVISION_ENV]: input.revision,
      [STABLE_UPDATE_ROLE_ENV]: input.role,
    };
    delete childEnv[STABLE_UPDATE_TRIAL_CONTEXT_ENV];
    // Detached Electron desktop workers run under ELECTRON_RUN_AS_NODE=1; actual AppImage launches (including rollback) must not inherit it.
    if (input.role === "desktop") {
      delete childEnv.ELECTRON_RUN_AS_NODE;
    }

    const child =
      input.spawnProcess !== undefined
        ? await input.spawnProcess({
            command: input.command,
            args: [...(input.args ?? [])],
            env: childEnv,
          })
        : NodeChildProcess.spawn(input.command, [...(input.args ?? [])], {
            detached: true,
            stdio: ["ignore", "ignore", "pipe"],
            env: childEnv,
          });

    const childIdentity =
      child.pid === undefined
        ? undefined
        : (() => {
            const startTime = readLinuxProcessStartTime(child.pid);
            return startTime === undefined ? undefined : { pid: child.pid, startTime };
          })();

    let stderrTail = "";
    const onStderr = (chunk: Buffer) => {
      stderrTail = `${stderrTail}${chunk.toString("utf8")}`.slice(-4_000);
    };
    child.stderr?.on("data", onStderr);

    const tryReadReady = (): StableUpdateActiveReadyRecord | undefined => {
      try {
        const raw = NodeFS.readFileSync(readyFile, "utf8");
        const parsed = parseActiveReadyRecord(JSON.parse(raw), {
          attemptId: input.attemptId,
          revision: input.revision,
          role: input.role,
          resolvedBaseDir,
          nonce,
        });
        if (parsed === undefined) return undefined;
        // Require the ready PID to be alive AND either the spawned process or its live descendant.
        if (childIdentity !== undefined) {
          if (
            !isSameOrLiveDescendantProcess(
              { pid: parsed.pid, startTime: parsed.startTime },
              childIdentity,
            )
          ) {
            return undefined;
          }
        }
        return parsed;
      } catch {
        return undefined;
      }
    };

    let readyRecord: StableUpdateActiveReadyRecord | undefined;
    let failure: Error | undefined;

    await new Promise<void>((resolve) => {
      let settled = false;
      let watcher: NodeFS.FSWatcher | undefined;

      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        clearInterval(checkTimer);
        try {
          watcher?.close();
        } catch {}
        if (err !== undefined) failure = err;
        resolve();
      };

      const probe = () => {
        const parsed = tryReadReady();
        if (parsed !== undefined) {
          readyRecord = parsed;
          finish();
        }
      };

      try {
        watcher = NodeFS.watch(paths.attemptDir!, () => probe());
        watcher.on("error", () => undefined);
      } catch {
        // Fallback check timer below still catches readyFile creation.
      }
      const checkTimer = setInterval(probe, 40);
      checkTimer.unref();

      const timeout = setTimeout(() => {
        finish(
          new Error(
            `Active process for ${input.role}@${input.revision} did not report readiness within ${timeoutMs}ms: ${stderrTail.trim()}`,
          ),
        );
      }, timeoutMs);
      timeout.unref();

      const handleExit = (code: number | null, signal: NodeJS.Signals | null) => {
        // A process that exited cannot hold a live active runtime; reject if no live descendant exists.
        const parsed = tryReadReady();
        if (parsed !== undefined) {
          readyRecord = parsed;
          finish();
        } else {
          finish(
            new Error(
              `Active process for ${input.role}@${input.revision} exited without matching readiness evidence (exit=${String(code ?? signal)}): ${stderrTail.trim()}`,
            ),
          );
        }
      };

      child.once("error", (error) => finish(error));
      child.once("exit", handleExit);

      probe();
      if (child.exitCode !== null || child.signalCode !== null) {
        handleExit(child.exitCode, child.signalCode);
      }
    });

    // Detach stderr listener and unref detached children so a live active child does not hold an
    // independent installer open. Keep launcher-managed children attached to their supervisor.
    child.stderr?.off("data", onStderr);
    if (input.spawnProcess === undefined) {
      child.stderr?.destroy();
    }

    if (failure !== undefined || readyRecord === undefined) {
      if (childIdentity !== undefined && !isProcessProvenExited(childIdentity)) {
        await stopVerifiedProcessIdentity({ target: childIdentity }).catch(() => undefined);
      }
      await NodeFSP.rm(readyFile, { force: true }).catch(() => undefined);
      throw failure ?? new Error(`Active readiness verification failed for ${input.revision}.`);
    }

    // Persist the validated active-ready record at the canonical attempt path for inventory recovery.
    await replaceFileDurably(paths.activeReadyFile!, `${JSON.stringify(readyRecord, null, 2)}\n`);
    await NodeFSP.rm(readyFile, { force: true }).catch(() => undefined);

    try {
      await verifyActiveHttpEndpoint(readyRecord);
    } catch (cause) {
      if (childIdentity !== undefined && !isProcessProvenExited(childIdentity)) {
        await stopVerifiedProcessIdentity({ target: childIdentity }).catch(() => undefined);
      }
      throw cause;
    }

    if (input.spawnProcess === undefined) {
      child.unref();
    }
    return readyRecord;
  } finally {
    await cleanupLaunchTicket();
  }
}

export async function readLatestActiveReadyRecord(
  baseDir: string,
  attemptId: string,
): Promise<StableUpdateActiveReadyRecord | undefined> {
  const paths = stableUpdatePaths(baseDir, attemptId);
  try {
    const parsed: unknown = JSON.parse(await NodeFSP.readFile(paths.activeReadyFile!, "utf8"));
    if (
      !isRecord(parsed) ||
      parsed.type !== "active-ready" ||
      parsed.attemptId !== attemptId ||
      typeof parsed.revision !== "string" ||
      (parsed.role !== "vigilia" && parsed.role !== "desktop") ||
      typeof parsed.baseDir !== "string" ||
      typeof parsed.nonce !== "string" ||
      typeof parsed.pid !== "number" ||
      !isBootQualifiedStartTime(parsed.startTime)
    ) {
      return undefined;
    }
    return {
      type: "active-ready",
      attemptId: parsed.attemptId,
      revision: parsed.revision,
      role: parsed.role,
      baseDir: parsed.baseDir,
      nonce: parsed.nonce,
      pid: parsed.pid,
      startTime: parsed.startTime.trim(),
      ...(typeof parsed.environmentId === "string" ? { environmentId: parsed.environmentId } : {}),
      ...(typeof parsed.origin === "string" ? { origin: parsed.origin } : {}),
      ...(typeof parsed.controlToken === "string" ? { controlToken: parsed.controlToken } : {}),
      ...(typeof parsed.phase1Recovered === "boolean"
        ? { phase1Recovered: parsed.phase1Recovered }
        : {}),
    };
  } catch {
    return undefined;
  }
}

export interface Phase1InventoryInspection {
  readonly present: boolean;
  readonly environmentId?: string;
  readonly attemptStatus?: string;
  readonly pendingThreadIds: ReadonlyArray<string>;
  readonly resumedThreadIds: ReadonlyArray<string>;
}

/** Reads real Phase 1 stable-update inventory from `mesura_stable_update_attempts`/`turns`. */
export function inspectPhase1Inventory(input: {
  readonly databasePaths: ReadonlyArray<string>;
  readonly attemptId: string;
  readonly environmentId?: string;
}): Phase1InventoryInspection {
  for (const dbPath of input.databasePaths) {
    if (!NodeFS.existsSync(dbPath)) continue;
    const db = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
    try {
      if (!sqliteTableExists(db, "mesura_stable_update_attempts")) continue;
      const attempt = (
        input.environmentId === undefined
          ? db
              .prepare(
                "SELECT environment_id, status FROM mesura_stable_update_attempts WHERE update_id = ? LIMIT 1",
              )
              .get(input.attemptId)
          : db
              .prepare(
                "SELECT environment_id, status FROM mesura_stable_update_attempts WHERE environment_id = ? AND update_id = ? LIMIT 1",
              )
              .get(input.environmentId, input.attemptId)
      ) as { readonly environment_id?: unknown; readonly status?: unknown } | undefined;
      if (attempt === undefined) {
        return { present: false, pendingThreadIds: [], resumedThreadIds: [] };
      }
      const envId =
        typeof attempt.environment_id === "string" ? attempt.environment_id : input.environmentId;
      const turns = sqliteTableExists(db, "mesura_stable_update_turns")
        ? ((envId === undefined
            ? db
                .prepare(
                  "SELECT thread_id, outcome FROM mesura_stable_update_turns WHERE update_id = ?",
                )
                .all(input.attemptId)
            : db
                .prepare(
                  "SELECT thread_id, outcome FROM mesura_stable_update_turns WHERE environment_id = ? AND update_id = ?",
                )
                .all(envId, input.attemptId)) as ReadonlyArray<{
            readonly thread_id?: unknown;
            readonly outcome?: unknown;
          }>)
        : [];
      const pendingThreadIds: Array<string> = [];
      const resumedThreadIds: Array<string> = [];
      for (const turn of turns) {
        if (typeof turn.thread_id !== "string") continue;
        if (turn.outcome === "pending") pendingThreadIds.push(turn.thread_id);
        else if (turn.outcome === "resumed") resumedThreadIds.push(turn.thread_id);
      }
      return {
        present: true,
        ...(envId === undefined ? {} : { environmentId: envId }),
        ...(typeof attempt.status === "string" ? { attemptStatus: attempt.status } : {}),
        pendingThreadIds,
        resumedThreadIds,
      };
    } finally {
      db.close();
    }
  }
  return { present: false, pendingThreadIds: [], resumedThreadIds: [] };
}

/**
 * Coordinates Phase 1 inventory recovery or targeted thread retry through the running server's
 * local control endpoint. Only the running server calls Phase 1 `recover` or `retryTurn`; the
 * installer never writes Phase 1 tables or sends prompts to agents.
 */
export async function recoverInventoryViaRunningServer(input: {
  readonly baseDir: string;
  readonly attemptId: string;
  readonly phase1UpdateId?: string;
  readonly environmentId?: string;
  readonly revision: string;
  readonly databasePaths: ReadonlyArray<string>;
  readonly threadId?: string;
  readonly originalRunId?: string;
}): Promise<void> {
  const phase1UpdateId = input.phase1UpdateId ?? input.attemptId;
  const expectedEnvId = input.environmentId ?? readEnvironmentIdFile(input.baseDir);
  const ready = await readLatestActiveReadyRecord(input.baseDir, input.attemptId);
  const control = readServerControlRecord(input.baseDir);

  let origin: string | undefined;
  let token: string | undefined;
  let serverPid: number | undefined;
  let serverStartTime: string | undefined;

  if (
    ready !== undefined &&
    ready.revision === input.revision &&
    ready.origin !== undefined &&
    ready.controlToken !== undefined
  ) {
    origin = ready.origin;
    token = ready.controlToken;
    serverPid = ready.pid;
    serverStartTime = ready.startTime;
  } else if (
    control !== undefined &&
    (control.revision === undefined || control.revision === input.revision)
  ) {
    origin = control.origin;
    token = control.token;
    serverPid = control.pid;
    serverStartTime = control.startTime;
  }

  if (origin !== undefined && token !== undefined) {
    if (serverPid !== undefined && serverStartTime !== undefined) {
      const observed = observeLinuxProcessIdentity(serverPid);
      if (typeof observed !== "object" || observed.startTime !== serverStartTime) {
        throw new Error(
          `Running server ${serverPid} exited before Phase 1 inventory recovery completed.`,
        );
      }
    }
    const endpoint =
      input.threadId === undefined
        ? "/_mesura/stable-update/recover"
        : "/_mesura/stable-update/retry-turn";
    const response = await fetch(new URL(endpoint, origin), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-mesura-stable-update-token": token,
      },
      body: JSON.stringify({
        updateId: phase1UpdateId,
        ...(input.threadId === undefined ? {} : { threadId: input.threadId }),
        ...(input.originalRunId === undefined ? {} : { originalRunId: input.originalRunId }),
      }),
      signal: AbortSignal.timeout(30_000),
    });
    const body = (await response.json().catch(() => undefined)) as unknown;
    if (!response.ok || !isRecord(body)) {
      const detail = isRecord(body) && typeof body.error === "string" ? body.error : "";
      throw new Error(
        `Server Phase 1 ${input.threadId === undefined ? "recover" : "retry-turn"} failed (HTTP ${response.status}): ${detail}`,
      );
    }
    if (
      expectedEnvId !== undefined &&
      typeof body.environmentId === "string" &&
      body.environmentId !== expectedEnvId
    ) {
      throw new Error(
        `Server reported inventory for environment ${body.environmentId}, expected ${expectedEnvId}.`,
      );
    }
    if (typeof body.revision === "string" && body.revision !== input.revision) {
      throw new Error(`Server reported revision ${body.revision}, expected ${input.revision}.`);
    }
    if (input.threadId === undefined) {
      if (body.recovered !== true) {
        throw new Error("Server did not confirm Phase 1 inventory recovery.");
      }
    } else {
      if (body.retried !== true || body.threadId !== input.threadId) {
        throw new Error(`Server did not confirm targeted retry for thread ${input.threadId}.`);
      }
    }
    return;
  }

  // Without a live server control endpoint, targeted thread retry is impossible (only the server can call retryTurn).
  if (input.threadId !== undefined) {
    throw new Error(
      `Cannot execute Phase 1 retryTurn for thread ${input.threadId}: no live server control endpoint for revision ${input.revision}.`,
    );
  }

  // Verify SQLite Phase 1 inventory when no control endpoint was published (e.g. idle synthetic active executable).
  const inspection = inspectPhase1Inventory({
    databasePaths: input.databasePaths,
    attemptId: phase1UpdateId,
    ...(expectedEnvId === undefined ? {} : { environmentId: expectedEnvId }),
  });
  if (inspection.present && inspection.attemptStatus === "cut") {
    throw new Error(
      `Phase 1 attempt ${phase1UpdateId} is still in status 'cut'; active server did not recover its inventory.`,
    );
  }
}

export async function preflightStableUpdate(input: {
  readonly role: StableUpdateHostRole;
  readonly attemptId: string;
  readonly baseDir: string;
  readonly packageDirectory: string | undefined;
  readonly databasePaths?: ReadonlyArray<string>;
  readonly platform?: string;
  readonly arch?: string;
  readonly skipMigrationCheck?: boolean;
  readonly host: Pick<
    StableUpdateHost,
    "availableBytes" | "checkMigration" | "inspectWork" | "selectedRevision" | "installedVersion"
  >;
}): Promise<
  | { readonly ok: true; readonly pkg: VerifiedStablePackage; readonly previousRevision: string }
  | { readonly ok: false; readonly reason: StableUpdateRefusalReason; readonly revision: string }
> {
  const safeSelectedRevision = async () =>
    input.host.selectedRevision().catch(() => "0".repeat(40));
  const pathError = validateStableUpdatePaths({
    baseDir: input.baseDir,
    attemptId: input.attemptId,
    ...(input.databasePaths === undefined ? {} : { databasePaths: input.databasePaths }),
  });
  if (pathError !== undefined) {
    return { ok: false, reason: "unsafe-path", revision: await safeSelectedRevision() };
  }
  const paths = stableUpdatePaths(input.baseDir, input.attemptId);
  if (isSqliteLockHeld(paths.installerLockFile)) {
    return { ok: false, reason: "concurrent-activation", revision: await safeSelectedRevision() };
  }
  const activePointer = await readActiveStableUpdateAttempt(input.baseDir);
  if (activePointer !== undefined && activePointer.attemptId !== input.attemptId) {
    const other = await readStableUpdateAttemptState(input.baseDir, activePointer.attemptId);
    if (other !== undefined && !isTerminalPhase(other.phase)) {
      return { ok: false, reason: "concurrent-activation", revision: await safeSelectedRevision() };
    }
  }
  const existing = await readStableUpdateAttemptState(input.baseDir, input.attemptId);
  if (existing !== undefined && existing.phase === "rolled-back") {
    return { ok: false, reason: "invalid-request", revision: await safeSelectedRevision() };
  }
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone update launcher has no Effect runtime.
  const platform = input.platform ?? process.platform;
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone update launcher has no Effect runtime.
  const arch = input.arch ?? process.arch;
  const databasePaths = input.databasePaths ?? defaultDatabasePaths(input.baseDir);
  const previousRevision = await safeSelectedRevision();
  const checked = await runPreflight({
    role: input.role,
    baseDir: input.baseDir,
    packageDirectory: input.packageDirectory,
    databasePaths,
    platform,
    arch,
    ...(input.skipMigrationCheck === true ? { skipMigrationCheck: true } : {}),
    host: input.host,
  });
  if (!checked.ok) {
    return { ok: false, reason: checked.reason, revision: previousRevision };
  }
  return { ok: true, pkg: checked.pkg, previousRevision };
}

async function runPreflight(input: {
  readonly role: StableUpdateHostRole;
  readonly baseDir: string;
  readonly packageDirectory: string | undefined;
  readonly databasePaths: ReadonlyArray<string>;
  readonly platform: string;
  readonly arch: string;
  readonly skipMigrationCheck?: boolean;
  readonly host: Pick<
    StableUpdateHost,
    "availableBytes" | "checkMigration" | "inspectWork" | "installedVersion"
  >;
}): Promise<
  | { readonly ok: true; readonly pkg: VerifiedStablePackage }
  | { readonly ok: false; readonly reason: StableUpdateBlocker }
> {
  if (input.packageDirectory === undefined) {
    return { ok: false, reason: "package-identity" };
  }
  const verified = await verifyStablePackage({
    packageDirectory: input.packageDirectory,
    role: input.role,
    platform: input.platform,
    arch: input.arch,
  });
  if (!verified.ok) return verified;

  if (verified.pkg.minCompatibleVersion !== undefined) {
    const floor = parseSemver(verified.pkg.minCompatibleVersion);
    let installedVersion: string | undefined;
    try {
      installedVersion =
        input.host.installedVersion !== undefined
          ? await input.host.installedVersion()
          : await readInstalledStableVersion(input.baseDir);
    } catch {
      return { ok: false, reason: "incompatible" };
    }
    const parsedInstalled = installedVersion !== undefined ? parseSemver(installedVersion) : null;
    if (
      floor === null ||
      parsedInstalled === null ||
      compareSemverVersions(installedVersion!, verified.pkg.minCompatibleVersion) < 0
    ) {
      return { ok: false, reason: "incompatible" };
    }
  }

  const dbBytes = await measureDatabaseFamilyBytes(input.databasePaths);
  const computedRequiredBytes = Math.max(
    STABLE_UPDATE_MIN_DISK_HEADROOM_BYTES,
    Math.ceil(dbBytes * 1.1) +
      verified.pkg.totalPackageBytes +
      STABLE_UPDATE_MIN_DISK_HEADROOM_BYTES,
  );
  const requiredBytes = Math.max(computedRequiredBytes, verified.pkg.requiredDiskBytes ?? 0);
  let availableBytes: number;
  try {
    availableBytes = await input.host.availableBytes();
  } catch {
    return { ok: false, reason: "disk-space" };
  }
  if (!Number.isFinite(availableBytes) || availableBytes < requiredBytes) {
    return { ok: false, reason: "disk-space" };
  }

  if (input.skipMigrationCheck !== true) {
    let migrationOk: boolean;
    try {
      migrationOk = await input.host.checkMigration(verified.pkg);
    } catch {
      return { ok: false, reason: "migration" };
    }
    if (!migrationOk) {
      return { ok: false, reason: "migration" };
    }
  }

  let work: StableUpdateWorkState;
  try {
    work = await input.host.inspectWork(verified.pkg);
  } catch {
    return { ok: false, reason: "active-use" };
  }
  if (
    !isRecord(work) ||
    !Array.isArray(work.unsavedDrafts) ||
    !Array.isArray(work.activeTerminals) ||
    typeof work.inUse !== "boolean"
  ) {
    return { ok: false, reason: "active-use" };
  }
  if (work.unsavedDrafts.length > 0) return { ok: false, reason: "draft" };
  if (work.activeTerminals.length > 0) return { ok: false, reason: "terminal" };
  if (work.inUse) return { ok: false, reason: "active-use" };

  return { ok: true, pkg: verified.pkg };
}

/**
 * Crash-safe local stable-update state machine shared by Vigilia and Linux desktop.
 * Holds exclusive installer and owner locks through snapshot/restore, verifies positive trial and
 * active readiness, and never rolls back past durable confirmation or downgrades on old retries.
 */
export async function runStableUpdateMachine(
  input: StableUpdateRunInput,
): Promise<StableUpdateOutcome> {
  const safeSelectedRevision = async () =>
    input.host.selectedRevision().catch(() => "0".repeat(40));

  const pathError = validateStableUpdatePaths({
    baseDir: input.baseDir,
    attemptId: input.attemptId,
    ...(input.databasePaths === undefined ? {} : { databasePaths: input.databasePaths }),
  });
  if (pathError !== undefined) {
    return { status: "refused", revision: await safeSelectedRevision(), reason: "unsafe-path" };
  }

  const paths = stableUpdatePaths(input.baseDir, input.attemptId);
  const snapshotDir = paths.snapshotDir!;
  const restoreMarkerFile = paths.restoreMarkerFile!;
  const lock = tryAcquireSqliteExclusiveLock(paths.installerLockFile, 0);
  if (lock === undefined) {
    return {
      status: "refused",
      revision: await safeSelectedRevision(),
      reason: "concurrent-activation",
    };
  }

  let ownerGuardLock: { readonly close: () => void } | undefined;
  const releaseOwnerGuard = () => {
    ownerGuardLock?.close();
    ownerGuardLock = undefined;
  };
  const acquireOwnerGuard = (busyTimeoutMs = 250) => {
    if (ownerGuardLock !== undefined) return;
    const acquired = tryAcquireSqliteExclusiveLock(paths.serverOwnerLockFile, busyTimeoutMs);
    if (acquired === undefined) {
      throw new Error(
        `Cannot claim exclusive ownership of ${paths.serverOwnerLockFile}: another server or trial still owns this home.`,
      );
    }
    ownerGuardLock = acquired;
  };

  try {
    // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone update launcher has no Effect runtime.
    const platform = input.platform ?? process.platform;
    // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone update launcher has no Effect runtime.
    const arch = input.arch ?? process.arch;
    const databasePaths = input.databasePaths ?? defaultDatabasePaths(input.baseDir);

    const existing = await readStableUpdateAttemptState(input.baseDir, input.attemptId);
    const activePointer = await readActiveStableUpdateAttempt(input.baseDir);

    const discardStaleReadinessEvidence = async (): Promise<void> => {
      if (paths.activeReadyFile !== undefined) {
        await NodeFSP.rm(paths.activeReadyFile, { force: true }).catch(() => undefined);
      }
      const staleControl = readServerControlRecord(input.baseDir);
      if (
        staleControl !== undefined &&
        isProcessProvenExited({ pid: staleControl.pid, startTime: staleControl.startTime })
      ) {
        await NodeFSP.rm(paths.serverControlFile, { force: true }).catch(() => undefined);
      }
    };

    const reconcileActiveRuntime = async (
      expectedRevision: string,
    ): Promise<"adopt" | "launch-required"> => {
      const selected = await input.host.selectedRevision();
      if (!isServerOwnerLockHeld(input.baseDir)) {
        await discardStaleReadinessEvidence();
        return "launch-required";
      }

      if (selected !== expectedRevision) {
        throw new Error(
          `Another active runtime holds ${paths.serverOwnerLockFile} while selected revision is ${selected} (expected ${expectedRevision}); refusing to overwrite an active runtime.`,
        );
      }

      const resolvedBaseDir = normalizePathForCompare(input.baseDir);
      const ready = await readLatestActiveReadyRecord(input.baseDir, input.attemptId);
      if (
        ready !== undefined &&
        ready.revision === expectedRevision &&
        ready.role === input.role &&
        normalizePathForCompare(ready.baseDir) === resolvedBaseDir
      ) {
        const readyIdentity: VerifiedProcessIdentity = {
          pid: ready.pid,
          startTime: ready.startTime,
        };
        const ownerCheck = await resolveVerifiedLiveServerOwner({
          baseDir: input.baseDir,
          expectedOwner: readyIdentity,
        });
        if (ownerCheck.ok && ownerCheck.owner !== undefined) {
          await verifyActiveHttpEndpoint(ready);
          return "adopt";
        }
      }

      const control = readServerControlRecord(input.baseDir);
      if (
        control !== undefined &&
        control.revision === expectedRevision &&
        (control.role === undefined || control.role === input.role)
      ) {
        const controlIdentity: VerifiedProcessIdentity = {
          pid: control.pid,
          startTime: control.startTime,
        };
        const ownerCheck = await resolveVerifiedLiveServerOwner({
          baseDir: input.baseDir,
          expectedOwner: controlIdentity,
        });
        if (ownerCheck.ok && ownerCheck.owner !== undefined) {
          await verifyActiveHttpEndpoint({
            type: "active-ready",
            attemptId: input.attemptId,
            revision: expectedRevision,
            role: input.role,
            baseDir: control.baseDir,
            ...(control.stateDir === undefined ? {} : { stateDir: control.stateDir }),
            nonce: "adopted",
            pid: control.pid,
            startTime: control.startTime,
            environmentId: control.environmentId,
            origin: control.origin,
            controlToken: control.token,
          });
          return "adopt";
        }
      }

      throw new Error(
        `A live process holds ${paths.serverOwnerLockFile} that could not be verified as ${input.role}@${expectedRevision}; refusing to launch over an active runtime.`,
      );
    };

    const finishRollbackAfterRestore = async (
      state: StableUpdateAttemptState,
    ): Promise<StableUpdateOutcome> => {
      // Release owner guard right before adopting or booting the previous active version.
      releaseOwnerGuard();
      const reconciliation = await reconcileActiveRuntime(state.previousRevision);
      if (reconciliation === "launch-required") {
        await input.host.startActive(state.previousRevision, undefined, {
          mode: "rollback",
          state,
        });
      }
      const readyAt = state.readyAt ?? new Date().toISOString();
      await input.host.recoverInventory(state.previousRevision, undefined, { state });
      const finalState = await writeStableUpdateAttemptState(input.baseDir, {
        ...state,
        readyAt,
        phase: "rolled-back",
      });
      await clearActiveStableUpdateAttempt(input.baseDir, finalState.attemptId);
      return { status: "rolled-back", revision: finalState.previousRevision };
    };

    const executeRollback = async (
      state: StableUpdateAttemptState,
      reason: string,
    ): Promise<StableUpdateOutcome> => {
      // Durable restore-complete barrier: once the previous runtime was allowed to boot and accept
      // writes, NEVER restore the original snapshot again.
      if (state.phase === "rollback-restored" && !(await pathExists(restoreMarkerFile))) {
        return await finishRollbackAfterRestore(state);
      }

      // Stop any trial process still alive from an interrupted trial before touching live DBs.
      if (state.activeTrialProcess !== undefined) {
        if (!isProcessProvenExited(state.activeTrialProcess)) {
          await stopVerifiedProcessIdentity({ target: state.activeTrialProcess });
        }
      }
      if (!state.shutdownConfirmed && isServerOwnerLockHeld(input.baseDir)) {
        await input.host.stopPrevious();
      }

      // Protect live SQLite files against any concurrent writer or new server during rollback restore.
      acquireOwnerGuard(TERMINATE_GRACE_MS);

      let current = await writeStableUpdateAttemptState(input.baseDir, {
        ...state,
        phase: "rolling-back",
        failureReason: reason,
      });
      const hasValidSnapshot = (await readValidSnapshotManifest(snapshotDir)) !== undefined;
      if (current.snapshotComplete || hasValidSnapshot || (await pathExists(restoreMarkerFile))) {
        await restoreImmutableSnapshot({
          snapshotDir,
          restoreMarkerPath: restoreMarkerFile,
        });
      } else {
        await NodeFSP.rm(`${snapshotDir}.staging`, { recursive: true, force: true }).catch(
          () => undefined,
        );
        const existingDbs: Array<string> = [];
        for (const dbPath of current.databasePaths) {
          if (await pathExists(dbPath)) existingDbs.push(dbPath);
        }
        verifySqliteIntegrity(existingDbs);
      }

      // Persist durable restore-complete barrier BEFORE releasing the owner lock or booting the
      // previous runtime so a crash after the previous runtime accepts writes never restores again.
      current = await writeStableUpdateAttemptState(input.baseDir, {
        ...current,
        phase: "rollback-restored",
      });

      return await finishRollbackAfterRestore(current);
    };

    const finishPostConfirmation = async (
      state: StableUpdateAttemptState,
      pkg?: VerifiedStablePackage,
    ): Promise<StableUpdateOutcome> => {
      let current = state;
      const reconciliation = await reconcileActiveRuntime(current.targetRevision);
      if (reconciliation === "launch-required") {
        await input.host.startActive(current.targetRevision, pkg, {
          mode: "target",
          state: current,
        });
        current = await writeStableUpdateAttemptState(input.baseDir, {
          ...current,
          phase: "active-started",
          readyAt: current.readyAt ?? new Date().toISOString(),
        });
      } else if (current.readyAt === undefined) {
        current = await writeStableUpdateAttemptState(input.baseDir, {
          ...current,
          readyAt: new Date().toISOString(),
        });
      }
      if (current.phase !== "recovering-inventory") {
        current = await writeStableUpdateAttemptState(input.baseDir, {
          ...current,
          phase: "recovering-inventory",
        });
      }
      await input.host.recoverInventory(current.targetRevision, undefined, { state: current });
      current = await writeStableUpdateAttemptState(input.baseDir, {
        ...current,
        phase: "committed",
      });
      await clearActiveStableUpdateAttempt(input.baseDir, current.attemptId);
      return { status: "committed", revision: current.targetRevision };
    };

    const resolveHandoffPendingRecovery = async (
      state: StableUpdateAttemptState,
      reason: string,
    ): Promise<StableUpdateOutcome> => {
      // Determine whether the parent cut was actually sealed before the handoff aborted.
      if (state.role === "vigilia" && !(await pathExists(restoreMarkerFile))) {
        const phase1 = assessPhase1PreflightFromSqlite({
          databasePaths: state.databasePaths,
          ...(state.environmentId === undefined ? {} : { environmentId: state.environmentId }),
          updateId: state.phase1UpdateId ?? state.attemptId,
          packageId: state.packageId,
        });
        if (!phase1.matchedSealedCut) {
          await NodeFSP.rm(paths.attemptStateFile!, { force: true }).catch(() => undefined);
          await clearActiveStableUpdateAttempt(input.baseDir, state.attemptId);
          return { status: "rolled-back", revision: state.previousRevision };
        }
      }
      return await executeRollback(state, reason);
    };

    const continueFromShutdown = async (
      state: StableUpdateAttemptState,
      pkg: VerifiedStablePackage,
    ): Promise<StableUpdateOutcome> => {
      let current = state;
      if (!current.snapshotComplete) {
        acquireOwnerGuard(TERMINATE_GRACE_MS);
        current = await writeStableUpdateAttemptState(input.baseDir, {
          ...current,
          phase: "snapshotting",
        });
        await createImmutableSnapshot({
          snapshotDir,
          databasePaths: current.databasePaths,
          cloneFile: input.host.cloneFile,
        });
        current = await writeStableUpdateAttemptState(input.baseDir, {
          ...current,
          phase: "snapshot-complete",
          snapshotComplete: true,
        });
      }

      // Release owner guard so the isolated trial process can take exclusive ownership.
      releaseOwnerGuard();

      current = await writeStableUpdateAttemptState(input.baseDir, {
        ...current,
        phase: "trial",
      });
      try {
        await input.host.startTrial(pkg, {
          onSpawned: async (identity) => {
            current = await writeStableUpdateAttemptState(input.baseDir, {
              ...current,
              activeTrialProcess: identity,
            });
          },
        });
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause);
        return executeRollback(current, message);
      }

      // Durable confirmation barrier: once persisted, rollback is permanently forbidden.
      current = await writeStableUpdateAttemptState(input.baseDir, {
        ...current,
        phase: "confirmed",
        confirmedAt: new Date().toISOString(),
      });
      return await finishPostConfirmation(current, pkg);
    };

    if (input.action === "rollback") {
      if (existing === undefined) {
        return {
          status: "refused",
          revision: await input.host.selectedRevision(),
          reason: "no-active-attempt",
        };
      }
      if (isPostConfirmationPhase(existing.phase)) {
        return {
          status: "refused",
          revision: existing.targetRevision,
          reason: "already-committed",
        };
      }
      if (existing.phase === "rolled-back") {
        return { status: "rolled-back", revision: existing.previousRevision };
      }
      return await executeRollback(existing, "explicit-rollback");
    }

    if (input.action === "retry-thread") {
      const selected = await input.host.selectedRevision();
      if (
        existing === undefined ||
        !isPostConfirmationPhase(existing.phase) ||
        input.threadId === undefined ||
        input.threadId.trim() === ""
      ) {
        return {
          status: "refused",
          revision: selected,
          reason: "invalid-request",
        };
      }
      // An older attempt's retry must never downgrade or change a newer selected revision.
      if (selected !== existing.targetRevision) {
        return {
          status: "refused",
          revision: selected,
          reason: "invalid-request",
        };
      }
      await input.host.recoverInventory(existing.targetRevision, input.threadId, {
        state: existing,
        ...(input.originalRunId === undefined ? {} : { originalRunId: input.originalRunId }),
      });
      const retried = existing.retriedThreadIds.includes(input.threadId)
        ? existing.retriedThreadIds
        : [...existing.retriedThreadIds, input.threadId];
      await writeStableUpdateAttemptState(input.baseDir, {
        ...existing,
        phase: "committed",
        retriedThreadIds: retried,
      });
      return { status: "committed", revision: existing.targetRevision };
    }

    if (input.action === "recover") {
      if (existing === undefined) {
        return {
          status: "refused",
          revision: await input.host.selectedRevision(),
          reason: "no-active-attempt",
        };
      }
      if (existing.phase === "committed") {
        const selected = await input.host.selectedRevision();
        if (selected !== existing.targetRevision) {
          return { status: "refused", revision: selected, reason: "already-committed" };
        }
        return { status: "committed", revision: existing.targetRevision };
      }
      if (existing.phase === "rolled-back") {
        return { status: "rolled-back", revision: existing.previousRevision };
      }
      if (existing.phase === "handoff-pending") {
        return await resolveHandoffPendingRecovery(existing, "recovered-handoff-pending");
      }
      if (isPostConfirmationPhase(existing.phase)) {
        return await finishPostConfirmation(existing);
      }
      return await executeRollback(existing, "recovered-before-confirmation");
    }

    // Action: "activate"
    if (activePointer !== undefined && activePointer.attemptId !== input.attemptId) {
      const other = await readStableUpdateAttemptState(input.baseDir, activePointer.attemptId);
      if (other !== undefined && !isTerminalPhase(other.phase)) {
        return {
          status: "refused",
          revision: await input.host.selectedRevision(),
          reason: "concurrent-activation",
        };
      }
    }

    if (existing !== undefined) {
      if (existing.phase === "committed") {
        const selected = await input.host.selectedRevision();
        if (selected !== existing.targetRevision) {
          return { status: "refused", revision: selected, reason: "already-committed" };
        }
        return { status: "committed", revision: existing.targetRevision };
      }
      if (existing.phase === "rolled-back") {
        // Protect replay: a new activation after a completed rollback must use a fresh attemptId
        // so it can never reuse the rolled-back attempt's stale snapshot over newer writes.
        return {
          status: "refused",
          revision: await input.host.selectedRevision(),
          reason: "invalid-request",
        };
      }
      if (isPostConfirmationPhase(existing.phase)) {
        return await finishPostConfirmation(existing);
      }
      if (existing.phase === "handoff-pending") {
        return await resolveHandoffPendingRecovery(existing, "interrupted-during-handoff");
      }
      if (existing.phase === "preparing-shutdown") {
        return await executeRollback(existing, "interrupted-during-shutdown");
      }
      if (existing.phase === "shutdown-confirmed" || existing.phase === "snapshotting") {
        const verified = await verifyStablePackage({
          packageDirectory: input.packageDirectory ?? existing.packageDirectory,
          role: input.role,
          platform,
          arch,
        });
        if (
          !verified.ok ||
          verified.pkg.revision !== existing.targetRevision ||
          verified.pkg.packageId !== existing.packageId
        ) {
          return await executeRollback(existing, "package-changed-after-shutdown");
        }
        return await continueFromShutdown(existing, verified.pkg);
      }
      if (
        existing.phase === "snapshot-complete" ||
        existing.phase === "trial" ||
        existing.phase === "rolling-back" ||
        existing.phase === "rollback-restored"
      ) {
        return await executeRollback(existing, "interrupted-before-confirmation");
      }
    }

    const sendCoordinatedHandoffMessage = (message: Record<string, unknown>): void => {
      if (input.handoffCoordinated !== true) return;
      if (process.connected && process.send !== undefined) {
        try {
          process.send(message);
        } catch {}
      }
    };

    const disconnectCoordinatedHandoff = (): void => {
      if (input.handoffCoordinated !== true || input.keepIpcConnected === true) return;
      if (process.connected && process.disconnect !== undefined) {
        try {
          process.disconnect();
        } catch {}
      }
    };

    const requestCoordinatedCutCommit = (
      pkg: VerifiedStablePackage,
    ): Promise<
      | { readonly kind: "committed"; readonly startedAt?: string }
      | { readonly kind: "rejected" }
      | { readonly kind: "disconnected" }
    > => {
      if (input.handoffCoordinated !== true) return Promise.resolve({ kind: "committed" });
      if (!process.connected || process.send === undefined) {
        return Promise.resolve({ kind: "disconnected" });
      }
      return new Promise((resolve) => {
        let settled = false;
        const finish = (
          outcome:
            | { readonly kind: "committed"; readonly startedAt?: string }
            | { readonly kind: "rejected" }
            | { readonly kind: "disconnected" },
        ) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          process.off("message", onMessage);
          process.off("disconnect", onDisconnect);
          resolve(outcome);
        };
        const onMessage = (raw: unknown) => {
          if (!isRecord(raw) || raw.attemptId !== input.attemptId) return;
          if (raw.type === "handoff-confirm-alive") {
            try {
              process.send?.({ type: "handoff-alive", attemptId: input.attemptId });
            } catch {
              finish({ kind: "disconnected" });
            }
            return;
          }
          if (raw.type === "handoff-commit" && typeof raw.ok === "boolean") {
            if (!raw.ok) {
              finish({ kind: "rejected" });
              return;
            }
            const startedAt =
              typeof raw.startedAt === "string" && Number.isFinite(Date.parse(raw.startedAt))
                ? raw.startedAt
                : undefined;
            finish({
              kind: "committed",
              ...(startedAt === undefined ? {} : { startedAt }),
            });
          }
        };
        const onDisconnect = () => finish({ kind: "disconnected" });
        const timer = setTimeout(() => finish({ kind: "disconnected" }), 30_000);
        timer.unref();
        process.on("message", onMessage);
        process.on("disconnect", onDisconnect);
        try {
          process.send?.({
            type: "handoff-ready",
            attemptId: input.attemptId,
            packageId: pkg.packageId,
            revision: pkg.revision,
          });
        } catch {
          finish({ kind: "disconnected" });
        }
      });
    };

    if (input.handoffCoordinated === true && (!process.connected || process.send === undefined)) {
      return {
        status: "refused",
        revision: await safeSelectedRevision(),
        reason: "invalid-request",
      };
    }

    const previousRevision = await input.host.selectedRevision();
    const preflight = await runPreflight({
      role: input.role,
      baseDir: input.baseDir,
      packageDirectory: input.packageDirectory,
      databasePaths,
      platform,
      arch,
      host: input.host,
    });
    if (!preflight.ok) {
      sendCoordinatedHandoffMessage({
        type: "handoff-refused",
        attemptId: input.attemptId,
        reason: preflight.reason,
      });
      disconnectCoordinatedHandoff();
      return { status: "refused", revision: previousRevision, reason: preflight.reason };
    }

    // Stage target immutably and journal full launch/previous metadata BEFORE stopping the owner
    // so crashes during shutdown or after confirmation never depend on the source package directory.
    const stagedTarget = await stageVerifiedPackage(input.baseDir, preflight.pkg);
    const previousTarget = await resolvePreviousTargetInfo(input.baseDir, previousRevision);
    const environmentId = input.environmentId ?? readEnvironmentIdFile(input.baseDir);
    const phase1UpdateId = input.phase1UpdateId ?? input.attemptId;

    const cutStartedAt = new Date().toISOString();
    const baseAttemptRecord: StableUpdateAttemptState = {
      version: 1,
      attemptId: input.attemptId,
      role: input.role,
      previousRevision,
      targetRevision: preflight.pkg.revision,
      packageId: preflight.pkg.packageId,
      packageDirectory: preflight.pkg.packageDirectory,
      databasePaths,
      phase: input.handoffCoordinated === true ? "handoff-pending" : "preparing-shutdown",
      shutdownConfirmed: false,
      snapshotComplete: false,
      startedAt: cutStartedAt,
      ...(environmentId === undefined ? {} : { environmentId }),
      phase1UpdateId,
      ...(input.previousOwner === undefined ? {} : { previousOwner: input.previousOwner }),
      ...(input.previousAppOwner === undefined ? {} : { previousAppOwner: input.previousAppOwner }),
      stagedTarget,
      previousTarget,
      ...(input.launchSpec === undefined ? {} : { launchSpec: input.launchSpec }),
      retriedThreadIds: [],
      updatedAt: cutStartedAt,
    };

    // Persist recoverable handoff intent BEFORE sending `handoff-ready` so even a crash between
    // parent cut commit and `handoff-owned` always leaves a durable recovery path.
    let preparingState = await writeStableUpdateAttemptState(input.baseDir, baseAttemptRecord);
    await writeActiveStableUpdateAttempt(input.baseDir, {
      attemptId: input.attemptId,
      role: input.role,
      updatedAt: new Date().toISOString(),
    });

    if (input.handoffCoordinated === true) {
      const commitOutcome = await requestCoordinatedCutCommit(preflight.pkg);
      if (commitOutcome.kind === "rejected") {
        await NodeFSP.rm(paths.attemptStateFile!, { force: true }).catch(() => undefined);
        await clearActiveStableUpdateAttempt(input.baseDir, input.attemptId);
        disconnectCoordinatedHandoff();
        return { status: "refused", revision: previousRevision, reason: "active-use" };
      }
      if (commitOutcome.kind === "disconnected") {
        disconnectCoordinatedHandoff();
        const recovered = await resolveHandoffPendingRecovery(
          preparingState,
          "handoff-parent-disconnected",
        );
        if (recovered.status === "rolled-back" && !(await pathExists(paths.attemptStateFile!))) {
          return { status: "refused", revision: previousRevision, reason: "active-use" };
        }
        return recovered;
      }
      const resolvedStartedAt = commitOutcome.startedAt ?? preparingState.startedAt;
      preparingState = await writeStableUpdateAttemptState(input.baseDir, {
        ...preparingState,
        phase: "preparing-shutdown",
        ...(resolvedStartedAt === undefined ? {} : { startedAt: resolvedStartedAt }),
      });
    }

    sendCoordinatedHandoffMessage({
      type: "handoff-owned",
      attemptId: input.attemptId,
    });
    disconnectCoordinatedHandoff();
    await input.host.stopPrevious();

    // Immediately claim server-owner.sqlite exclusive ownership so no other server can open the
    // databases while snapshotting.
    acquireOwnerGuard(TERMINATE_GRACE_MS);

    const state = await writeStableUpdateAttemptState(input.baseDir, {
      ...preparingState,
      phase: "shutdown-confirmed",
      shutdownConfirmed: true,
    });
    return await continueFromShutdown(state, preflight.pkg);
  } finally {
    releaseOwnerGuard();
    lock.close();
  }
}

export interface CoordinatedDetachedHandoffResult {
  readonly status: "handed-off" | "refused";
  readonly pid?: number;
  readonly reason?: StableUpdateRefusalReason;
}

/**
 * Coordinates a detached installer launch over IPC so `onCommitCut` runs only after the worker
 * holds `installer.lock.sqlite`, passes revalidation, and stages the package. Ensures the worker
 * exits before returning a pre-cut refusal or error.
 */
export async function coordinateDetachedInstallerHandoff(input: {
  readonly execPath: string;
  readonly args: ReadonlyArray<string>;
  readonly env: Readonly<NodeJS.ProcessEnv>;
  readonly attemptId: string;
  readonly onCommitCut: () => Promise<boolean>;
  readonly timeoutMs?: number;
}): Promise<CoordinatedDetachedHandoffResult> {
  const timeoutMs = input.timeoutMs ?? 30_000;
  const childEnv: NodeJS.ProcessEnv = { ...input.env };
  delete childEnv[STABLE_UPDATE_ACTIVE_CONTEXT_ENV];
  delete childEnv[STABLE_UPDATE_TRIAL_CONTEXT_ENV];

  const child = NodeChildProcess.spawn(input.execPath, [...input.args], {
    detached: true,
    stdio: ["ignore", "ignore", "pipe", "ipc"],
    env: childEnv,
  });

  let stderrTail = "";
  const onStderr = (chunk: Buffer) => {
    stderrTail = `${stderrTail}${chunk.toString("utf8")}`.slice(-4_000);
  };
  child.stderr?.on("data", onStderr);

  const detachChildIo = () => {
    child.stderr?.off("data", onStderr);
    child.stderr?.destroy();
    if (child.connected) {
      try {
        child.disconnect();
      } catch {}
    }
  };

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => {
      child.off("spawn", onSpawn);
      reject(error);
    };
    const onSpawn = () => {
      child.off("error", onError);
      resolve();
    };
    child.once("error", onError);
    child.once("spawn", onSpawn);
  }).catch((cause) => {
    detachChildIo();
    throw cause;
  });

  const childIdentity =
    child.pid === undefined
      ? undefined
      : (() => {
          const startTime = readLinuxProcessStartTime(child.pid);
          return startTime === undefined ? undefined : { pid: child.pid, startTime };
        })();

  const waitForChildExit = async (): Promise<void> => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(done, TERMINATE_GRACE_MS);
      timer.unref();
      child.once("exit", done);
    });
    if (childIdentity !== undefined && !isProcessProvenExited(childIdentity)) {
      await stopVerifiedProcessIdentity({ target: childIdentity }).catch(() => undefined);
    }
  };

  let childDisconnected = false;
  let childExited = false;
  let childExitDetail = "";
  child.once("disconnect", () => {
    childDisconnected = true;
  });
  child.once("exit", (code, signal) => {
    childExited = true;
    childExitDetail = String(code ?? signal);
  });

  const isWorkerChannelAlive = (): boolean =>
    !childDisconnected &&
    !childExited &&
    child.connected &&
    child.exitCode === null &&
    child.signalCode === null &&
    (childIdentity === undefined || !isProcessProvenExited(childIdentity));

  let cutCommitted = false;

  try {
    const outcome = await new Promise<
      | { readonly kind: "ready" }
      | { readonly kind: "refused"; readonly reason: StableUpdateRefusalReason }
      | { readonly kind: "error"; readonly error: Error }
    >((resolve) => {
      let settled = false;
      const finish = (
        value:
          | { readonly kind: "ready" }
          | { readonly kind: "refused"; readonly reason: StableUpdateRefusalReason }
          | { readonly kind: "error"; readonly error: Error },
      ) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.off("message", onMessage);
        child.off("exit", onExit);
        child.off("disconnect", onDisconnect);
        child.off("error", onError);
        resolve(value);
      };
      const onMessage = (raw: unknown) => {
        if (!isRecord(raw) || raw.attemptId !== input.attemptId) return;
        if (raw.type === "handoff-ready") {
          finish({ kind: "ready" });
          return;
        }
        if (raw.type === "handoff-refused") {
          const reason =
            typeof raw.reason === "string"
              ? (raw.reason as StableUpdateRefusalReason)
              : "active-use";
          finish({ kind: "refused", reason });
        }
      };
      const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
        finish({
          kind: "error",
          error: new Error(
            `Detached stable-update installer exited before handoff ready (exit=${String(code ?? signal)}): ${stderrTail.trim()}`,
          ),
        });
      };
      const onDisconnect = () => {
        finish({
          kind: "error",
          error: new Error(
            `Detached stable-update installer disconnected before handoff ready: ${stderrTail.trim()}`,
          ),
        });
      };
      const onError = (error: Error) => finish({ kind: "error", error });
      const timer = setTimeout(() => {
        finish({
          kind: "error",
          error: new Error(
            `Detached stable-update installer did not reach handoff ready within ${timeoutMs}ms: ${stderrTail.trim()}`,
          ),
        });
      }, timeoutMs);
      timer.unref();
      child.on("message", onMessage);
      child.once("exit", onExit);
      child.once("disconnect", onDisconnect);
      child.once("error", onError);
    });

    if (outcome.kind === "refused") {
      detachChildIo();
      await waitForChildExit();
      return { status: "refused", reason: outcome.reason };
    }
    if (outcome.kind === "error") {
      detachChildIo();
      await waitForChildExit();
      throw outcome.error;
    }

    // Confirm the worker is still alive and responsive over IPC before running onCommitCut.
    if (!isWorkerChannelAlive()) {
      detachChildIo();
      await waitForChildExit();
      throw new Error(
        `Detached stable-update installer exited or disconnected right after handoff-ready (exit=${childExitDetail}): ${stderrTail.trim()}`,
      );
    }
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        child.off("message", onMessage);
        child.off("disconnect", onDisconnect);
        child.off("exit", onExit);
        child.off("error", onError);
      };
      const succeed = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      };
      const fail = (error: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      };
      const onMessage = (raw: unknown) => {
        if (isRecord(raw) && raw.type === "handoff-alive" && raw.attemptId === input.attemptId) {
          succeed();
        }
      };
      const onDisconnect = () =>
        fail(
          new Error(
            `Detached stable-update installer disconnected before cut commit: ${stderrTail.trim()}`,
          ),
        );
      const onExit = (code: number | null, signal: NodeJS.Signals | null) =>
        fail(
          new Error(
            `Detached stable-update installer exited before cut commit (exit=${String(code ?? signal)}): ${stderrTail.trim()}`,
          ),
        );
      const onError = (error: Error) => fail(error);
      const timer = setTimeout(
        () =>
          fail(
            new Error(
              `Detached stable-update installer did not confirm liveness before cut commit: ${stderrTail.trim()}`,
            ),
          ),
        timeoutMs,
      );
      timer.unref();
      child.on("message", onMessage);
      child.once("disconnect", onDisconnect);
      child.once("exit", onExit);
      child.once("error", onError);
      try {
        const ok = child.send?.({ type: "handoff-confirm-alive", attemptId: input.attemptId });
        if (!ok) {
          fail(new Error("Could not send handoff-confirm-alive to detached installer."));
        }
      } catch (cause) {
        fail(cause instanceof Error ? cause : new Error(String(cause)));
      }
    });

    const cutStartedAt = new Date().toISOString();
    let commitOk = false;
    try {
      commitOk = await input.onCommitCut();
    } catch (cause) {
      if (child.connected && child.send !== undefined) {
        try {
          child.send({ type: "handoff-commit", attemptId: input.attemptId, ok: false });
        } catch {}
      }
      detachChildIo();
      await waitForChildExit();
      throw cause;
    }

    if (!commitOk) {
      if (child.connected && child.send !== undefined) {
        try {
          child.send({ type: "handoff-commit", attemptId: input.attemptId, ok: false });
        } catch {}
      }
      detachChildIo();
      await waitForChildExit();
      return { status: "refused", reason: "active-use" };
    }

    // Commit point crossed: from here on, never reopen admission or report pre-cut refusal.
    cutCommitted = true;

    if (!isWorkerChannelAlive()) {
      detachChildIo();
      await waitForChildExit();
      throw new Error(
        `Detached stable-update installer exited before confirming handoff-owned ownership (exit=${childExitDetail}): ${stderrTail.trim()}`,
      );
    }

    const ownedPromise = new Promise<void>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        child.off("message", onMessage);
        child.off("disconnect", onDisconnect);
        child.off("exit", onExit);
        child.off("error", onError);
      };
      const succeed = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      };
      const fail = (error: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      };
      const onMessage = (raw: unknown) => {
        if (isRecord(raw) && raw.type === "handoff-owned" && raw.attemptId === input.attemptId) {
          succeed();
        }
      };
      const onDisconnect = () =>
        fail(
          new Error(
            `Detached stable-update installer disconnected before handoff-owned confirmation: ${stderrTail.trim()}`,
          ),
        );
      const onExit = (code: number | null, signal: NodeJS.Signals | null) =>
        fail(
          new Error(
            `Detached stable-update installer exited before handoff-owned confirmation (exit=${String(code ?? signal)}): ${stderrTail.trim()}`,
          ),
        );
      const onError = (error: Error) => fail(error);
      const timer = setTimeout(
        () =>
          fail(
            new Error(
              `Detached stable-update installer timed out waiting for handoff-owned confirmation: ${stderrTail.trim()}`,
            ),
          ),
        10_000,
      );
      timer.unref();
      child.on("message", onMessage);
      child.once("disconnect", onDisconnect);
      child.once("exit", onExit);
      child.once("error", onError);
    });

    let sentCommit = false;
    if (child.connected && child.send !== undefined) {
      try {
        sentCommit = child.send({
          type: "handoff-commit",
          attemptId: input.attemptId,
          ok: true,
          startedAt: cutStartedAt,
        });
      } catch {
        sentCommit = false;
      }
    }
    if (!sentCommit) {
      detachChildIo();
      await waitForChildExit();
      throw new Error(
        `Failed to deliver handoff-commit to detached stable-update installer before handoff-owned confirmation: ${stderrTail.trim()}`,
      );
    }
    await ownedPromise;
    detachChildIo();
    child.unref();
    return {
      status: "handed-off",
      ...(child.pid === undefined ? {} : { pid: child.pid }),
    };
  } catch (cause) {
    if (!cutCommitted) {
      detachChildIo();
      await waitForChildExit();
    }
    throw cause;
  }
}

export function defaultCloneFile(source: string, destination: string): Promise<boolean> {
  return cloneFileReflink(source, destination);
}
