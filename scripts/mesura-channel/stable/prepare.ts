// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Standalone stable preparation planner and async out-of-process worker runs outside Effect.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeSea from "node:sea";
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeURL from "node:url";

import { ORCHESTRATION_PROTOCOL_VERSION } from "../../../packages/contracts/src/environment.ts";
import {
  STABLE_UPDATE_CHANNEL,
  STABLE_UPDATE_PRODUCT,
  verifyStablePackage,
  type StableUpdateArtifactKind,
  type StableUpdateHostRole,
  type VerifiedStablePackage,
} from "../../../packages/shared/src/stableUpdateInstaller.ts";
import {
  replaceFileDurably,
  sha256File,
} from "../../../packages/shared/src/stableUpdateSnapshot.ts";
import { shellCommand } from "../shell.ts";
import { isLocalArchLinuxHost } from "./archLibatomic.ts";
import {
  STABLE_BUILD_LOCK,
  STABLE_BUILD_MEMORY,
  STABLE_BUILD_WORKLOAD,
  STABLE_BUILD_WORKLOAD_NAME,
  STABLE_DEPLOY_WORKTREE,
  STABLE_SOURCE_REPOSITORY,
  vigiliaStablePreparationPaths,
} from "./config.ts";

const REVISION_PATTERN = /^[0-9a-f]{40}$/;

/** Set by the `flock` wrapper; the worker refuses `--in-workload` without it. */
export const STABLE_PREPARE_LOCK_HELD_ENV = "MESURA_STABLE_PREPARE_LOCK_HELD";

/** Internal CLI subcommand used by packaged/bundled hosts to re-enter the preparation worker. */
export const STABLE_PREPARE_WORKER_COMMAND = "__stable-prepare-worker";

export type StablePreparationPriority = "background" | "interactive";

export interface StablePreparationInput {
  readonly revision: string;
  readonly priority: StablePreparationPriority;
  readonly deployHome: string;
  readonly sourceRepository?: string;
  readonly trustedSource: string;
  readonly worktree?: string;
  /** Optional fallback version; candidate's checked-out `apps/server/package.json` version always takes precedence. */
  readonly version?: string;
  readonly minCompatibleVersion?: string;
  readonly retainedRevisions?: ReadonlyArray<string>;
  /** Override lock file path (defaults to `/tmp/mesura-stable-prepare.lock`). */
  readonly lockPath?: string;
  /** Override workload launcher binary (defaults to `mesura-agent-service`). */
  readonly workloadCommand?: string;
  /** When false, skips `mesura-agent-service` and runs under `flock` directly in an isolated subprocess (for synthetic tests). */
  readonly useWorkload?: boolean;
  /** Optional extra PATH prefix for isolated synthetic toolchains. */
  readonly toolBinDir?: string;
  /** Skip nvm/vite-plus login shell sourcing when running against synthetic build fixtures. */
  readonly useHostToolchain?: boolean;
  /** Optional AbortSignal to cancel an in-flight out-of-process build cleanly. */
  readonly signal?: AbortSignal;
  /** Optional worker runtime overrides for isolated packaged/SEA dispatch tests. */
  readonly workerExecPath?: string;
  readonly workerIsSea?: boolean;
  readonly workerModuleUrl?: string;
  /**
   * Local Arch Linux server builds only: verify system libatomic via `ldd` + `pacman -Qo` instead
   * of Ubuntu `dpkg-query` + `patchelf` bundling. Defaults to true only on a local Arch Linux x64
   * host; false everywhere else so portable CI packaging stays unchanged.
   */
  readonly useSystemLibatomic?: boolean;
  /**
   * Optional explicit glibc build ceiling (e.g. `"2.44"`) carried ONLY into the desktop AppImage
   * build (`T3CODE_GLIBC_BUILD_CEILING`). Never set implicitly so portability floors are never
   * raised without an explicit target-host decision.
   */
  readonly desktopGlibcBuildCeiling?: string;
}

export interface StablePreparationPlan {
  readonly revision: string;
  readonly priority: StablePreparationPriority;
  readonly sourceRepository: string;
  readonly trustedSource: string;
  readonly worktree: string;
  readonly workload: string;
  readonly workloadName: string;
  readonly memory: string;
  readonly lockPath: string;
  readonly niceLevel: number;
  readonly ioSchedulingClass: "idle" | "best-effort";
  readonly revisionRoot: string;
  readonly vigiliaPackageDir: string;
  readonly desktopPackageDir: string;
  readonly logPath: string;
  readonly serverBuildArgs: ReadonlyArray<string>;
  readonly desktopBuildArgs: ReadonlyArray<string>;
  readonly useWorkload: boolean;
  readonly useHostToolchain: boolean;
  readonly useSystemLibatomic: boolean;
  readonly desktopGlibcBuildCeiling?: string;
  readonly toolBinDir?: string;
  readonly fallbackVersion?: string;
  readonly minCompatibleVersion?: string;
}

export interface PreparedStableArtifacts {
  readonly revision: string;
  readonly source: string;
  readonly priority: StablePreparationPriority;
  readonly preparedAt: string;
  readonly vigilia: VerifiedStablePackage;
  readonly desktop: VerifiedStablePackage;
}

function normalizeOrigin(origin: string): string {
  return origin
    .trim()
    .replace(/\.git$/u, "")
    .replace(/\/+$/u, "");
}

function spawnAsync(
  command: string,
  args: ReadonlyArray<string>,
  options: {
    readonly cwd?: string | undefined;
    readonly env?: Readonly<NodeJS.ProcessEnv> | undefined;
    readonly signal?: AbortSignal | undefined;
    readonly logStream?: NodeFS.WriteStream | undefined;
  } = {},
): Promise<{ readonly stdout: string; readonly stderr: string }> {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(new Error(`Command ${command} aborted before start.`));
      return;
    }
    const child = NodeChildProcess.spawn(command, [...args], {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const stdoutChunks: Array<Buffer> = [];
    const stderrChunks: Array<Buffer> = [];
    child.stdout?.on("data", (chunk: Buffer) => {
      stdoutChunks.push(chunk);
      options.logStream?.write(chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderrChunks.push(chunk);
      options.logStream?.write(chunk);
    });

    const onAbort = () => {
      child.kill("SIGTERM");
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });

    child.once("error", (error) => {
      options.signal?.removeEventListener("abort", onAbort);
      reject(error);
    });
    child.once("exit", (code, signal) => {
      options.signal?.removeEventListener("abort", onAbort);
      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      const stderr = Buffer.concat(stderrChunks).toString("utf8");
      if (code === 0) {
        resolve({ stdout, stderr });
        return;
      }
      const detail = stderr.trim() || stdout.trim() || `signal=${String(signal)}`;
      reject(
        new Error(`${command} ${args.join(" ")} exited with status ${String(code)}: ${detail}`),
      );
    });
  });
}

async function collectRelativeFiles(rootDir: string, currentDir = rootDir): Promise<Array<string>> {
  const entries = await NodeFSP.readdir(currentDir, { withFileTypes: true });
  const files: Array<string> = [];
  for (const entry of entries) {
    const fullPath = NodePath.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await collectRelativeFiles(rootDir, fullPath)));
    } else if (entry.isFile()) {
      const rel = NodePath.relative(rootDir, fullPath).split(NodePath.sep).join("/");
      if (rel !== "manifest.json") {
        files.push(rel);
      }
    }
  }
  return files.sort();
}

async function readCandidateSupportedProtocolVersions(
  worktree: string,
): Promise<ReadonlyArray<number>> {
  const envFile = NodePath.join(worktree, "packages/contracts/src/environment.ts");
  try {
    const raw = await NodeFSP.readFile(envFile, "utf8");
    const match = /\bORCHESTRATION_PROTOCOL_VERSION\s*=\s*(\d+)\b/u.exec(raw);
    if (match !== null) {
      const version = Number.parseInt(match[1] ?? "", 10);
      if (Number.isInteger(version) && version >= 1) {
        return [version];
      }
    }
  } catch {
    // Minimal synthetic worktrees without packages/contracts default to current protocol version.
  }
  return [ORCHESTRATION_PROTOCOL_VERSION];
}

/**
 * Detects whether the checked-out pinned revision's `scripts/build-cli-archive.ts` supports
 * `--use-system-libatomic` so preparing earlier pinned revisions preserves their earlier CLI.
 */
export async function pinnedArchiveSupportsUseSystemLibatomic(worktree: string): Promise<boolean> {
  const archiveScriptPath = NodePath.join(worktree, "scripts", "build-cli-archive.ts");
  try {
    const source = await NodeFSP.readFile(archiveScriptPath, "utf8");
    return /["']use-system-libatomic["']|--use-system-libatomic/u.test(source);
  } catch {
    return false;
  }
}

async function readCandidateVersion(worktree: string, fallback?: string): Promise<string> {
  for (const rel of ["apps/server/package.json", "package.json"]) {
    const fullPath = NodePath.join(worktree, rel);
    try {
      const parsed = JSON.parse(await NodeFSP.readFile(fullPath, "utf8")) as {
        version?: unknown;
      };
      if (typeof parsed.version === "string" && parsed.version.trim().length > 0) {
        return parsed.version.trim();
      }
    } catch {
      // Try next package manifest.
    }
  }
  if (fallback !== undefined && fallback.trim().length > 0) {
    return fallback.trim();
  }
  throw new Error(`Could not determine candidate version from ${worktree}.`);
}

function toolchainShellPrefix(nodeVersion: string): string {
  return [
    'source "$HOME/.nvm/nvm.sh" >/dev/null',
    `nvm use ${nodeVersion} >/dev/null`,
    `[ "$(node -v)" = v${nodeVersion} ] || { echo "node $(node -v) is not .nvmrc ${nodeVersion}" >&2; exit 1; }`,
    '. "$HOME/.config/vite-plus/env"',
    'export PATH="$PWD/node_modules/.bin:$PATH"',
  ].join("\n");
}

export function planStablePreparation(input: StablePreparationInput): StablePreparationPlan {
  if (!REVISION_PATTERN.test(input.revision)) {
    throw new Error(`Stable preparation requires a 40-hex commit SHA, got ${input.revision}.`);
  }
  if (
    input.desktopGlibcBuildCeiling !== undefined &&
    !/^\d+\.\d+$/u.test(input.desktopGlibcBuildCeiling)
  ) {
    throw new Error(
      `desktopGlibcBuildCeiling must be major.minor (e.g. "2.44"), got ${JSON.stringify(input.desktopGlibcBuildCeiling)}.`,
    );
  }
  const paths = vigiliaStablePreparationPaths(input.deployHome);
  const revisionRoot = paths.revisionRoot(input.revision);
  const vigiliaPackageDir = paths.vigiliaPackageDir(input.revision);
  const desktopPackageDir = paths.desktopPackageDir(input.revision);
  const worktree = input.worktree ?? STABLE_DEPLOY_WORKTREE;
  const sourceRepository = input.sourceRepository ?? STABLE_SOURCE_REPOSITORY;
  const useSystemLibatomic = input.useSystemLibatomic ?? isLocalArchLinuxHost();

  return {
    revision: input.revision,
    priority: input.priority,
    sourceRepository,
    trustedSource: input.trustedSource,
    worktree,
    workload: input.workloadCommand ?? STABLE_BUILD_WORKLOAD,
    workloadName: STABLE_BUILD_WORKLOAD_NAME,
    memory: STABLE_BUILD_MEMORY,
    lockPath: input.lockPath ?? STABLE_BUILD_LOCK,
    niceLevel: input.priority === "background" ? 10 : 0,
    ioSchedulingClass: input.priority === "background" ? "idle" : "best-effort",
    revisionRoot,
    vigiliaPackageDir,
    desktopPackageDir,
    logPath: paths.buildLog,
    serverBuildArgs: [
      NodePath.join("scripts", "build-cli-archive.ts"),
      "--platform",
      "linux",
      "--arch",
      "x64",
      "--version",
      input.version ?? "0.0.0",
      ...(useSystemLibatomic ? ["--use-system-libatomic"] : []),
      "--output-dir",
      vigiliaPackageDir,
    ],
    desktopBuildArgs: [
      NodePath.join("scripts", "build-desktop-artifact.ts"),
      "--platform",
      "linux",
      "--target",
      "AppImage",
      "--arch",
      "x64",
      "--channel",
      "stable",
      "--output-dir",
      desktopPackageDir,
    ],
    useWorkload: input.useWorkload ?? true,
    useHostToolchain: input.useHostToolchain ?? true,
    useSystemLibatomic,
    ...(input.desktopGlibcBuildCeiling === undefined
      ? {}
      : { desktopGlibcBuildCeiling: input.desktopGlibcBuildCeiling }),
    ...(input.toolBinDir === undefined ? {} : { toolBinDir: input.toolBinDir }),
    ...(input.version === undefined ? {} : { fallbackVersion: input.version }),
    ...(input.minCompatibleVersion === undefined
      ? {}
      : { minCompatibleVersion: input.minCompatibleVersion }),
  };
}

/**
 * Resolves how the out-of-process preparation worker is launched:
 * - Packaged SEA executable (`t3`): `[execPath, "__stable-prepare-worker"]` (never a module file path).
 * - Source execution (`prepare.ts`): `[execPath, "/.../prepare.ts"]` (preserves source-mode behavior).
 * - Bundled non-SEA host (`dist/bin.mjs`): `[execPath, "/.../bin.mjs", "__stable-prepare-worker"]`.
 */
export function resolveStablePreparationWorkerEntry(input?: {
  readonly execPath?: string;
  readonly isSea?: boolean;
  readonly moduleUrl?: string;
  readonly scriptPath?: string;
  readonly entryPath?: string | undefined;
}): { readonly command: string; readonly argsPrefix: ReadonlyArray<string> } {
  const command = input?.execPath ?? process.execPath;
  const isSea = input?.isSea ?? NodeSea.isSea();
  if (isSea) {
    return {
      command,
      argsPrefix: [STABLE_PREPARE_WORKER_COMMAND],
    };
  }
  if (input?.scriptPath !== undefined) {
    return {
      command,
      argsPrefix: [input.scriptPath],
    };
  }
  const moduleUrl = input?.moduleUrl ?? import.meta.url;
  if (moduleUrl.startsWith("file:")) {
    try {
      const modulePath = NodePath.resolve(NodeURL.fileURLToPath(moduleUrl));
      if (NodePath.basename(modulePath) === "prepare.ts" && NodeFS.existsSync(modulePath)) {
        return {
          command,
          argsPrefix: [modulePath],
        };
      }
      const bundledBin = NodePath.resolve(NodePath.dirname(modulePath), "bin.mjs");
      if (NodeFS.existsSync(bundledBin)) {
        return {
          command,
          argsPrefix: [bundledBin, STABLE_PREPARE_WORKER_COMMAND],
        };
      }
    } catch {
      // Virtual or non-path URLs fall through to CLI subcommand dispatch.
    }
  }
  const entryPath = input !== undefined && "entryPath" in input ? input.entryPath : process.argv[1];
  if (entryPath !== undefined && entryPath !== "") {
    const resolvedEntry = NodePath.resolve(entryPath);
    if (resolvedEntry !== NodePath.resolve(command) && NodeFS.existsSync(resolvedEntry)) {
      return {
        command,
        argsPrefix: [resolvedEntry, STABLE_PREPARE_WORKER_COMMAND],
      };
    }
  }
  return {
    command,
    argsPrefix: [STABLE_PREPARE_WORKER_COMMAND],
  };
}

/**
 * Builds the out-of-process invocation for the stable preparation worker under the host workload
 * budget (`mesura-agent-service`), exclusive `flock`, and low-priority scheduling for background
 * builds.
 */
export function buildStablePreparationWorkerCommand(input: {
  readonly plan: StablePreparationPlan;
  readonly runId: string;
  readonly requestFile: string;
  readonly resultFile: string;
  readonly scriptPath?: string;
  readonly execPath?: string;
  readonly isSea?: boolean;
  readonly moduleUrl?: string;
  readonly entryPath?: string | undefined;
}): { readonly command: string; readonly args: ReadonlyArray<string> } {
  const workerEntry = resolveStablePreparationWorkerEntry({
    ...(input.execPath === undefined ? {} : { execPath: input.execPath }),
    ...(input.isSea === undefined ? {} : { isSea: input.isSea }),
    ...(input.moduleUrl === undefined ? {} : { moduleUrl: input.moduleUrl }),
    ...(input.scriptPath === undefined ? {} : { scriptPath: input.scriptPath }),
    ...("entryPath" in input ? { entryPath: input.entryPath } : {}),
  });
  const workerInner: Array<string> = [
    "env",
    `${STABLE_PREPARE_LOCK_HELD_ENV}=${input.runId}`,
    ...(input.plan.priority === "background"
      ? ["nice", "-n", String(input.plan.niceLevel), "ionice", "-c", "3"]
      : []),
    workerEntry.command,
    ...workerEntry.argsPrefix,
    "--in-workload",
    "--run-id",
    input.runId,
    "--request-file",
    input.requestFile,
    "--result-file",
    input.resultFile,
  ];
  const lockedArgs: Array<string> = ["flock", "-w", "3600", input.plan.lockPath, ...workerInner];
  if (input.plan.useWorkload) {
    return {
      command: input.plan.workload,
      args: [input.plan.workloadName, "--memory", input.plan.memory, "--", ...lockedArgs],
    };
  }
  return {
    command: lockedArgs[0]!,
    args: lockedArgs.slice(1),
  };
}

export async function writeVerifiedStablePackageManifest(input: {
  readonly packageDirectory: string;
  readonly role: StableUpdateHostRole;
  readonly revision: string;
  readonly entrypoint: string;
  readonly version: string;
  readonly minCompatibleVersion?: string;
  readonly supportedProtocolVersions?: ReadonlyArray<number>;
  readonly artifactKind: StableUpdateArtifactKind;
  readonly platform?: string;
  readonly arch?: string;
  readonly extraFiles?: ReadonlyArray<string>;
}): Promise<VerifiedStablePackage> {
  const platform = input.platform ?? "linux";
  const arch = input.arch ?? "x64";
  const entrypointPath = NodePath.join(input.packageDirectory, input.entrypoint);
  const entryDigest = await sha256File(entrypointPath);
  const files: Array<{ readonly path: string; readonly sha256: string }> = [
    { path: input.entrypoint, sha256: entryDigest.sha256 },
  ];
  const seenFiles = new Set<string>([input.entrypoint]);
  for (const relPath of [...(input.extraFiles ?? [])].sort()) {
    if (seenFiles.has(relPath)) continue;
    seenFiles.add(relPath);
    const digest = await sha256File(NodePath.join(input.packageDirectory, relPath));
    files.push({ path: relPath, sha256: digest.sha256 });
  }
  const supportedProtocolVersions =
    input.supportedProtocolVersions !== undefined && input.supportedProtocolVersions.length > 0
      ? [...new Set(input.supportedProtocolVersions)].sort((left, right) => left - right)
      : [ORCHESTRATION_PROTOCOL_VERSION];
  // Bind packageId to the full file set and compatibility metadata, never just the main binary.
  const packageFingerprint = NodeCrypto.createHash("sha256")
    .update(
      JSON.stringify({
        product: STABLE_UPDATE_PRODUCT,
        channel: STABLE_UPDATE_CHANNEL,
        revision: input.revision,
        platform,
        arch,
        role: input.role,
        entrypoint: input.entrypoint,
        sha256: entryDigest.sha256,
        files,
        version: input.version,
        minCompatibleVersion: input.minCompatibleVersion ?? null,
        supportedProtocolVersions,
        artifactKind: input.artifactKind,
      }),
    )
    .digest("hex");
  const packageId = `${input.role}:${input.revision}:${packageFingerprint.slice(0, 12)}`;
  const manifest = {
    product: STABLE_UPDATE_PRODUCT,
    channel: STABLE_UPDATE_CHANNEL,
    revision: input.revision,
    platform,
    arch,
    role: input.role,
    entrypoint: input.entrypoint,
    sha256: entryDigest.sha256,
    files,
    packageId,
    version: input.version,
    ...(input.minCompatibleVersion === undefined
      ? {}
      : { minCompatibleVersion: input.minCompatibleVersion }),
    supportedProtocolVersions,
    artifactKind: input.artifactKind,
  };
  await replaceFileDurably(
    NodePath.join(input.packageDirectory, "manifest.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
  const verified = await verifyStablePackage({
    packageDirectory: input.packageDirectory,
    role: input.role,
    platform,
    arch,
  });
  if (!verified.ok) {
    throw new Error(
      `Prepared ${input.role} package for ${input.revision} failed verification (${verified.reason}).`,
    );
  }
  return verified.pkg;
}

/**
 * Removes old prepared revision directories while strictly preserving `keepRevisions` (any
 * authorized pending revision plus the newly prepared revision).
 */
export async function pruneUnretainedStablePreparations(
  revisionsDir: string,
  keepRevisions: ReadonlySet<string>,
): Promise<ReadonlyArray<string>> {
  let entries: ReadonlyArray<string>;
  try {
    entries = await NodeFSP.readdir(revisionsDir);
  } catch {
    return [];
  }
  const removed: Array<string> = [];
  for (const entry of entries) {
    if (entry.startsWith(".staging-") || keepRevisions.has(entry)) continue;
    await NodeFSP.rm(NodePath.join(revisionsDir, entry), { recursive: true, force: true });
    removed.push(entry);
  }
  return removed;
}

interface WorkerRequestPayload {
  readonly runId: string;
  readonly plan: StablePreparationPlan;
  readonly deployHome: string;
  readonly retainedRevisions: ReadonlyArray<string>;
}

async function locateExtractedServerRoot(extractDir: string): Promise<{
  readonly rootDir: string;
  readonly entrypoint: string;
}> {
  const candidates = ["t3", "server-runtime"];
  const direct = await NodeFSP.readdir(extractDir, { withFileTypes: true });
  for (const name of candidates) {
    if (direct.some((entry) => entry.isFile() && entry.name === name)) {
      return { rootDir: extractDir, entrypoint: name };
    }
  }
  for (const entry of direct) {
    if (!entry.isDirectory()) continue;
    const subDir = NodePath.join(extractDir, entry.name);
    const subEntries = await NodeFSP.readdir(subDir, { withFileTypes: true });
    for (const name of candidates) {
      if (subEntries.some((sub) => sub.isFile() && sub.name === name)) {
        return { rootDir: subDir, entrypoint: name };
      }
    }
  }
  throw new Error(`Extracted CLI archive in ${extractDir} contains no runnable server executable.`);
}

async function copyDirectoryContents(sourceDir: string, destDir: string): Promise<void> {
  await NodeFSP.mkdir(destDir, { recursive: true, mode: 0o700 });
  const entries = await NodeFSP.readdir(sourceDir, { withFileTypes: true });
  for (const entry of entries) {
    const src = NodePath.join(sourceDir, entry.name);
    const dst = NodePath.join(destDir, entry.name);
    if (entry.isDirectory()) {
      await copyDirectoryContents(src, dst);
    } else if (entry.isFile()) {
      const stat = await NodeFSP.stat(src);
      await NodeFSP.copyFile(src, dst);
      await NodeFSP.chmod(dst, stat.mode & 0o777);
    } else if (entry.isSymbolicLink()) {
      const target = await NodeFSP.readlink(src);
      await NodeFSP.symlink(target, dst);
    }
  }
}

async function promoteRevisionAtomically(stagingRoot: string, finalRoot: string): Promise<void> {
  await NodeFSP.mkdir(NodePath.dirname(finalRoot), { recursive: true, mode: 0o700 });
  const exists = NodeFS.existsSync(finalRoot);
  if (!exists) {
    await NodeFSP.rename(stagingRoot, finalRoot);
    return;
  }
  const backupRoot = `${finalRoot}.prev-${NodeCrypto.randomBytes(6).toString("hex")}`;
  await NodeFSP.rename(finalRoot, backupRoot);
  try {
    await NodeFSP.rename(stagingRoot, finalRoot);
  } catch (cause) {
    await NodeFSP.rename(backupRoot, finalRoot).catch(() => undefined);
    throw cause;
  }
  await NodeFSP.rm(backupRoot, { recursive: true, force: true }).catch(() => undefined);
}

/**
 * Executes the isolated stable build inside the worker process while holding `flock`:
 * checks clean origin/HEAD, builds server runtime + desktop AppImage into staging,
 * verifies manifests covering every runtime file, and promotes staging atomically.
 */
export async function executeStablePreparationWorker(
  payload: WorkerRequestPayload,
  signal?: AbortSignal,
): Promise<PreparedStableArtifacts> {
  const { plan, runId } = payload;
  if (process.env[STABLE_PREPARE_LOCK_HELD_ENV] !== runId) {
    throw new Error(
      `--in-workload worker requires ${STABLE_PREPARE_LOCK_HELD_ENV}=${runId} held under flock.`,
    );
  }

  await NodeFSP.mkdir(NodePath.dirname(plan.logPath), { recursive: true });
  const logStream = NodeFS.createWriteStream(plan.logPath, { flags: "w" });
  const log = (line: string) => {
    logStream.write(`${new Date().toISOString()} ${line}\n`);
  };

  const paths = vigiliaStablePreparationPaths(payload.deployHome);
  const stagingRoot = NodePath.join(
    paths.revisionsDir,
    `.staging-${plan.revision}-${runId}-${NodeCrypto.randomBytes(4).toString("hex")}`,
  );
  const stagingVigiliaDir = NodePath.join(stagingRoot, "vigilia");
  const stagingDesktopDir = NodePath.join(stagingRoot, "desktop");
  const stagingArchiveDir = NodePath.join(stagingRoot, ".server-archive");
  const stagingExtractDir = NodePath.join(stagingRoot, ".server-extract");
  const stagingResourceMonitorDir = NodePath.join(stagingRoot, ".resource-monitor");

  const baseEnv: NodeJS.ProcessEnv = {
    ...process.env,
    ...(plan.toolBinDir === undefined
      ? {}
      : { PATH: `${plan.toolBinDir}${NodePath.delimiter}${process.env.PATH ?? ""}` }),
  };

  try {
    log(`prepare stable revision ${plan.revision} (priority=${plan.priority}, run=${runId})`);

    const originRaw = (
      await spawnAsync("git", ["-C", plan.sourceRepository, "remote", "get-url", "origin"], {
        env: baseEnv,
        signal,
      })
    ).stdout;
    const observedOrigin = normalizeOrigin(originRaw);
    const expectedOrigin = normalizeOrigin(plan.trustedSource);
    if (expectedOrigin.length === 0 || observedOrigin !== expectedOrigin) {
      throw new Error(
        `Source repository origin ${observedOrigin} does not match trusted origin ${expectedOrigin}.`,
      );
    }

    // Reject dirty source repositories so local edits never leak into a stable candidate.
    const sourceDirty = (
      await spawnAsync("git", ["-C", plan.sourceRepository, "status", "--porcelain"], {
        env: baseEnv,
        signal,
      })
    ).stdout.trim();
    if (sourceDirty.length > 0) {
      throw new Error(`Refusing to prepare from dirty source repository ${plan.sourceRepository}.`);
    }

    // Prepare isolated detached worktree at the exact pinned revision.
    await NodeFSP.mkdir(NodePath.dirname(plan.worktree), { recursive: true });
    if (!NodeFS.existsSync(NodePath.join(plan.worktree, ".git"))) {
      await spawnAsync(
        "git",
        ["-C", plan.sourceRepository, "worktree", "add", "--detach", plan.worktree, plan.revision],
        { env: baseEnv, signal, logStream },
      );
    } else {
      await spawnAsync("git", ["-C", plan.worktree, "checkout", "-q", "--", "pnpm-lock.yaml"], {
        env: baseEnv,
        signal,
      }).catch(() => undefined);
      await spawnAsync("git", ["-C", plan.worktree, "checkout", "-q", "--detach", plan.revision], {
        env: baseEnv,
        signal,
        logStream,
      });
    }

    const worktreeHead = (
      await spawnAsync("git", ["-C", plan.worktree, "rev-parse", "--verify", "HEAD"], {
        env: baseEnv,
        signal,
      })
    ).stdout.trim();
    if (worktreeHead !== plan.revision) {
      throw new Error(
        `Isolated worktree checked out ${worktreeHead}, expected pinned revision ${plan.revision}.`,
      );
    }

    const worktreeDirty = (
      await spawnAsync("git", ["-C", plan.worktree, "status", "--porcelain"], {
        env: baseEnv,
        signal,
      })
    ).stdout.trim();
    if (worktreeDirty.length > 0) {
      throw new Error(`Isolated worktree ${plan.worktree} is dirty; refusing to build.`);
    }

    const candidateVersion = await readCandidateVersion(plan.worktree, plan.fallbackVersion);
    const candidateProtocolVersions = await readCandidateSupportedProtocolVersions(plan.worktree);
    log(`candidate version ${candidateVersion} (protocols=${candidateProtocolVersions.join(",")})`);

    let shellPrefix = "";
    if (plan.useHostToolchain && NodeFS.existsSync(NodePath.join(plan.worktree, ".nvmrc"))) {
      const nodeVersion = (
        await NodeFSP.readFile(NodePath.join(plan.worktree, ".nvmrc"), "utf8")
      ).trim();
      shellPrefix = `${toolchainShellPrefix(nodeVersion)}\n`;
    }

    const runWorktreeBash = async (script: string, extraEnv?: Readonly<NodeJS.ProcessEnv>) => {
      await spawnAsync("bash", ["-c", `set -eo pipefail\n${shellPrefix}${script}`], {
        cwd: plan.worktree,
        env: extraEnv === undefined ? baseEnv : { ...baseEnv, ...extraEnv },
        signal,
        logStream,
      });
    };

    // Install dependencies (when a lockfile or package.json exists), always restoring pnpm-lock.yaml.
    if (NodeFS.existsSync(NodePath.join(plan.worktree, "pnpm-lock.yaml"))) {
      try {
        await runWorktreeBash("pnpm install --frozen-lockfile");
      } finally {
        await spawnAsync("git", ["-C", plan.worktree, "checkout", "-q", "--", "pnpm-lock.yaml"], {
          env: baseEnv,
        }).catch(() => undefined);
      }
    }

    // Build server prerequisites (web client, server bundle, SEA executable, resource monitor)
    // and package the CLI archive into staging.
    await NodeFSP.mkdir(stagingArchiveDir, { recursive: true, mode: 0o700 });
    await NodeFSP.mkdir(stagingExtractDir, { recursive: true, mode: 0o700 });
    await NodeFSP.mkdir(stagingResourceMonitorDir, { recursive: true, mode: 0o700 });
    await NodeFSP.mkdir(stagingVigiliaDir, { recursive: true, mode: 0o700 });
    await NodeFSP.mkdir(stagingDesktopDir, { recursive: true, mode: 0o700 });

    if (NodeFS.existsSync(NodePath.join(plan.worktree, "apps/server/scripts/cli.ts"))) {
      await runWorktreeBash("vp run --filter t3 build");
      await runWorktreeBash("node apps/server/scripts/cli.ts build-exe");
    }

    // Build and stage the resource monitor from the pinned revision before archiving the CLI
    // (mirrors .github/workflows/release-desktop.yml so a reused worktree cannot supply a stale helper).
    const resourceMonitorManifest = NodePath.join(
      plan.worktree,
      "native/resource-monitor/Cargo.toml",
    );
    const resourceMonitorTarget = "x86_64-unknown-linux-gnu";
    const resourceMonitorTargetDir = NodePath.join(stagingResourceMonitorDir, "linux-x64");
    const resourceMonitorArgs: Array<string> = [];
    if (NodeFS.existsSync(resourceMonitorManifest)) {
      await runWorktreeBash(
        `cargo build --locked --release --manifest-path native/resource-monitor/Cargo.toml --target ${resourceMonitorTarget}`,
      );
      const builtResourceMonitor = NodePath.join(
        plan.worktree,
        "native/resource-monitor/target",
        resourceMonitorTarget,
        "release",
        "t3-resource-monitor",
      );
      if (!NodeFS.existsSync(builtResourceMonitor)) {
        throw new Error(
          `Resource monitor build succeeded but expected binary is missing at ${builtResourceMonitor}.`,
        );
      }
      await NodeFSP.mkdir(resourceMonitorTargetDir, { recursive: true, mode: 0o700 });
      const stagedMonitorPath = NodePath.join(resourceMonitorTargetDir, "t3-resource-monitor");
      await NodeFSP.copyFile(builtResourceMonitor, stagedMonitorPath);
      await NodeFSP.chmod(stagedMonitorPath, 0o755);
      resourceMonitorArgs.push("--resource-monitor-dir", stagingResourceMonitorDir);
    }

    const archiveSupportsSystemLibatomic =
      plan.useSystemLibatomic && (await pinnedArchiveSupportsUseSystemLibatomic(plan.worktree));
    if (plan.useSystemLibatomic && !archiveSupportsSystemLibatomic) {
      log(
        "pinned scripts/build-cli-archive.ts does not support --use-system-libatomic; preserving earlier portable archive CLI invocation.",
      );
    }

    const serverArchiveArgs = [
      NodePath.join("scripts", "build-cli-archive.ts"),
      "--platform",
      "linux",
      "--arch",
      "x64",
      "--version",
      candidateVersion,
      ...resourceMonitorArgs,
      ...(archiveSupportsSystemLibatomic ? ["--use-system-libatomic"] : []),
      "--output-dir",
      stagingArchiveDir,
    ];
    await runWorktreeBash(`node ${shellCommand(serverArchiveArgs)}`);

    const archiveEntries = (await NodeFSP.readdir(stagingArchiveDir)).filter((name) =>
      name.endsWith(".tar.gz"),
    );
    if (archiveEntries.length !== 1) {
      throw new Error(
        `Expected one server CLI .tar.gz archive in ${stagingArchiveDir}, found ${archiveEntries.length}.`,
      );
    }
    const archivePath = NodePath.join(stagingArchiveDir, archiveEntries[0]!);
    await spawnAsync("tar", ["-xzf", archivePath, "-C", stagingExtractDir], {
      env: baseEnv,
      signal,
      logStream,
    });

    const extractedServer = await locateExtractedServerRoot(stagingExtractDir);
    await copyDirectoryContents(extractedServer.rootDir, stagingVigiliaDir);

    const serverEntrypointPath = NodePath.join(stagingVigiliaDir, extractedServer.entrypoint);
    const serverStat = await NodeFSP.stat(serverEntrypointPath);
    if ((serverStat.mode & 0o111) === 0) {
      await NodeFSP.chmod(serverEntrypointPath, 0o755);
    }
    const vigiliaFiles = await collectRelativeFiles(stagingVigiliaDir);

    // Build Linux desktop AppImage into staging.
    const desktopBuildArgs = [
      NodePath.join("scripts", "build-desktop-artifact.ts"),
      "--platform",
      "linux",
      "--target",
      "AppImage",
      "--arch",
      "x64",
      "--channel",
      "stable",
      "--output-dir",
      stagingDesktopDir,
    ];
    await runWorktreeBash(
      `node ${shellCommand(desktopBuildArgs)}`,
      plan.desktopGlibcBuildCeiling === undefined
        ? undefined
        : { T3CODE_GLIBC_BUILD_CEILING: plan.desktopGlibcBuildCeiling },
    );

    const desktopEntries = (await NodeFSP.readdir(stagingDesktopDir)).filter((name) =>
      name.endsWith(".AppImage"),
    );
    if (desktopEntries.length !== 1) {
      throw new Error(
        `Expected one desktop AppImage in ${stagingDesktopDir}, found ${desktopEntries.length}.`,
      );
    }
    const desktopEntrypoint = desktopEntries[0]!;
    const desktopEntrypointPath = NodePath.join(stagingDesktopDir, desktopEntrypoint);
    const desktopStat = await NodeFSP.stat(desktopEntrypointPath);
    if ((desktopStat.mode & 0o111) === 0) {
      await NodeFSP.chmod(desktopEntrypointPath, 0o755);
    }
    const desktopFiles = await collectRelativeFiles(stagingDesktopDir);

    // Write and verify manifests inside staging BEFORE touching the final revision directory.
    await writeVerifiedStablePackageManifest({
      packageDirectory: stagingVigiliaDir,
      role: "vigilia",
      revision: plan.revision,
      entrypoint: extractedServer.entrypoint,
      extraFiles: vigiliaFiles,
      version: candidateVersion,
      supportedProtocolVersions: candidateProtocolVersions,
      ...(plan.minCompatibleVersion === undefined
        ? {}
        : { minCompatibleVersion: plan.minCompatibleVersion }),
      artifactKind: "server-runtime",
    });
    await writeVerifiedStablePackageManifest({
      packageDirectory: stagingDesktopDir,
      role: "desktop",
      revision: plan.revision,
      entrypoint: desktopEntrypoint,
      extraFiles: desktopFiles,
      version: candidateVersion,
      supportedProtocolVersions: candidateProtocolVersions,
      ...(plan.minCompatibleVersion === undefined
        ? {}
        : { minCompatibleVersion: plan.minCompatibleVersion }),
      artifactKind: "linux-appimage",
    });

    // Remove temporary archive/extract/resource-monitor scratch directories before atomic promotion.
    await NodeFSP.rm(stagingArchiveDir, { recursive: true, force: true });
    await NodeFSP.rm(stagingExtractDir, { recursive: true, force: true });
    await NodeFSP.rm(stagingResourceMonitorDir, { recursive: true, force: true });

    await promoteRevisionAtomically(stagingRoot, plan.revisionRoot);

    const vigiliaVerified = await verifyStablePackage({
      packageDirectory: plan.vigiliaPackageDir,
      role: "vigilia",
      platform: "linux",
      arch: "x64",
    });
    const desktopVerified = await verifyStablePackage({
      packageDirectory: plan.desktopPackageDir,
      role: "desktop",
      platform: "linux",
      arch: "x64",
    });
    if (!vigiliaVerified.ok || !desktopVerified.ok) {
      throw new Error(
        `Promoted packages failed verification (vigilia=${vigiliaVerified.ok}, desktop=${desktopVerified.ok}).`,
      );
    }

    const keep = new Set<string>([plan.revision, ...payload.retainedRevisions]);
    await pruneUnretainedStablePreparations(paths.revisionsDir, keep);

    const artifacts: PreparedStableArtifacts = {
      revision: plan.revision,
      source: observedOrigin,
      priority: plan.priority,
      preparedAt: new Date().toISOString(),
      vigilia: vigiliaVerified.pkg,
      desktop: desktopVerified.pkg,
    };
    log(
      `prepared vigilia=${vigiliaVerified.pkg.packageId} desktop=${desktopVerified.pkg.packageId}`,
    );
    return artifacts;
  } catch (cause) {
    await NodeFSP.rm(stagingRoot, { recursive: true, force: true }).catch(() => undefined);
    log(`FAILED ${cause instanceof Error ? cause.message : String(cause)}`);
    throw cause;
  } finally {
    await new Promise<void>((resolve) => {
      logStream.end(() => resolve());
    });
  }
}

export interface StablePreparationExecutor {
  readonly readOriginUrl: (sourceRepository: string) => Promise<string>;
  readonly buildArtifacts: (plan: StablePreparationPlan) => Promise<{
    readonly vigiliaEntrypoint: string;
    readonly vigiliaExtraFiles?: ReadonlyArray<string>;
    readonly desktopEntrypoint: string;
    readonly desktopExtraFiles?: ReadonlyArray<string>;
    readonly version?: string;
  }>;
}

/**
 * Default production preparation runner: executes completely out-of-process (never blocking the
 * live server event loop) under the host workload budget (`mesura-agent-service`) and exclusive
 * `flock`, polling or awaiting worker completion cleanly.
 */
async function runDefaultOutOfProcessPreparation(
  input: StablePreparationInput,
  plan: StablePreparationPlan,
): Promise<PreparedStableArtifacts> {
  const paths = vigiliaStablePreparationPaths(input.deployHome);
  await NodeFSP.mkdir(paths.stateRoot, { recursive: true, mode: 0o700 });
  const runId = `${Date.now()}-${process.pid}-${NodeCrypto.randomBytes(4).toString("hex")}`;
  const requestFile = NodePath.join(paths.stateRoot, `prepare-request-${runId}.json`);
  const resultFile = NodePath.join(paths.stateRoot, `prepare-result-${runId}.json`);
  const payload: WorkerRequestPayload = {
    runId,
    plan,
    deployHome: input.deployHome,
    retainedRevisions: input.retainedRevisions ?? [],
  };
  await replaceFileDurably(requestFile, `${JSON.stringify(payload, null, 2)}\n`);

  const { command, args } = buildStablePreparationWorkerCommand({
    plan,
    runId,
    requestFile,
    resultFile,
    ...(input.workerExecPath === undefined ? {} : { execPath: input.workerExecPath }),
    ...(input.workerIsSea === undefined ? {} : { isSea: input.workerIsSea }),
    ...(input.workerModuleUrl === undefined ? {} : { moduleUrl: input.workerModuleUrl }),
  });

  try {
    await spawnAsync(command, args, {
      env: process.env,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    });

    // When launched through `mesura-agent-service`, wait asynchronously until the result file
    // appears or the systemd workload unit exits.
    if (plan.useWorkload && plan.workload === STABLE_BUILD_WORKLOAD) {
      const unit = `mesura-workload-${plan.workloadName}`;
      while (!NodeFS.existsSync(resultFile)) {
        if (input.signal?.aborted) {
          await spawnAsync("systemctl", ["--user", "stop", unit]).catch(() => undefined);
          throw new Error(`Stable preparation for ${plan.revision} was cancelled.`);
        }
        const active = await spawnAsync("systemctl", ["--user", "is-active", "--quiet", unit])
          .then(() => true)
          .catch(() => false);
        if (!active) break;
        await NodeTimersPromises.setTimeout(1_000);
      }
    }

    if (!NodeFS.existsSync(resultFile)) {
      throw new Error(
        `Stable preparation worker for ${plan.revision} did not produce a result file; see ${plan.logPath}.`,
      );
    }
    const parsed = JSON.parse(await NodeFSP.readFile(resultFile, "utf8")) as
      | { readonly ok: true; readonly artifacts: PreparedStableArtifacts }
      | { readonly ok: false; readonly error: string };
    if (!parsed.ok) {
      throw new Error(parsed.error);
    }
    return parsed.artifacts;
  } finally {
    await NodeFSP.rm(requestFile, { force: true }).catch(() => undefined);
    await NodeFSP.rm(resultFile, { force: true }).catch(() => undefined);
  }
}

/**
 * Prepares both Vigilia and Linux desktop stable packages for one pinned revision, verifies origin
 * and package manifests/digests, and preserves retained/authorized revisions during cleanup.
 *
 * When `executor` is omitted, runs the real production out-of-process locked/budgeted worker.
 */
export async function prepareStableRevision(
  input: StablePreparationInput,
  executor?: StablePreparationExecutor,
): Promise<PreparedStableArtifacts> {
  const plan = planStablePreparation(input);
  if (executor === undefined) {
    return runDefaultOutOfProcessPreparation(input, plan);
  }

  const observedOrigin = normalizeOrigin(await executor.readOriginUrl(plan.sourceRepository));
  const expectedOrigin = normalizeOrigin(plan.trustedSource);
  if (expectedOrigin.length === 0 || observedOrigin !== expectedOrigin) {
    throw new Error(
      `Source repository origin ${observedOrigin} does not match trusted origin ${expectedOrigin}.`,
    );
  }

  const paths = vigiliaStablePreparationPaths(input.deployHome);
  const stagingRoot = NodePath.join(
    paths.revisionsDir,
    `.staging-${plan.revision}-${NodeCrypto.randomBytes(6).toString("hex")}`,
  );
  const stagingPlan: StablePreparationPlan = {
    ...plan,
    revisionRoot: stagingRoot,
    vigiliaPackageDir: NodePath.join(stagingRoot, "vigilia"),
    desktopPackageDir: NodePath.join(stagingRoot, "desktop"),
  };

  try {
    const built = await executor.buildArtifacts(stagingPlan);
    const version = built.version ?? input.version ?? "0.0.0";
    await writeVerifiedStablePackageManifest({
      packageDirectory: stagingPlan.vigiliaPackageDir,
      role: "vigilia",
      revision: plan.revision,
      entrypoint: built.vigiliaEntrypoint,
      ...(built.vigiliaExtraFiles === undefined ? {} : { extraFiles: built.vigiliaExtraFiles }),
      version,
      ...(input.minCompatibleVersion === undefined
        ? {}
        : { minCompatibleVersion: input.minCompatibleVersion }),
      artifactKind: "server-runtime",
    });
    await writeVerifiedStablePackageManifest({
      packageDirectory: stagingPlan.desktopPackageDir,
      role: "desktop",
      revision: plan.revision,
      entrypoint: built.desktopEntrypoint,
      ...(built.desktopExtraFiles === undefined ? {} : { extraFiles: built.desktopExtraFiles }),
      version,
      ...(input.minCompatibleVersion === undefined
        ? {}
        : { minCompatibleVersion: input.minCompatibleVersion }),
      artifactKind: "linux-appimage",
    });

    await promoteRevisionAtomically(stagingRoot, plan.revisionRoot);

    const vigilia = await verifyStablePackage({
      packageDirectory: plan.vigiliaPackageDir,
      role: "vigilia",
      platform: "linux",
      arch: "x64",
    });
    const desktop = await verifyStablePackage({
      packageDirectory: plan.desktopPackageDir,
      role: "desktop",
      platform: "linux",
      arch: "x64",
    });
    if (!vigilia.ok || !desktop.ok) {
      throw new Error(`Promoted packages failed verification for ${plan.revision}.`);
    }

    const keep = new Set<string>([plan.revision, ...(input.retainedRevisions ?? [])]);
    await pruneUnretainedStablePreparations(paths.revisionsDir, keep);

    return {
      revision: plan.revision,
      source: observedOrigin,
      priority: plan.priority,
      preparedAt: new Date().toISOString(),
      vigilia: vigilia.pkg,
      desktop: desktop.pkg,
    };
  } catch (cause) {
    await NodeFSP.rm(stagingRoot, { recursive: true, force: true }).catch(() => undefined);
    throw cause;
  }
}

export async function runStablePreparationWorkerCli(args: ReadonlyArray<string>): Promise<void> {
  const getFlag = (flag: string): string | undefined => {
    const index = args.indexOf(flag);
    return index === -1 ? undefined : args[index + 1];
  };
  if (!args.includes("--in-workload")) {
    throw new Error("prepare.ts CLI entry only accepts --in-workload worker invocations.");
  }
  const requestFile = getFlag("--request-file");
  const resultFile = getFlag("--result-file");
  if (requestFile === undefined || resultFile === undefined) {
    throw new Error("Missing --request-file or --result-file for stable preparation worker.");
  }
  const runIdFlag = getFlag("--run-id");
  try {
    const payload = JSON.parse(await NodeFSP.readFile(requestFile, "utf8")) as WorkerRequestPayload;
    if (runIdFlag !== undefined && runIdFlag !== payload.runId) {
      throw new Error(
        `Stable preparation worker --run-id (${runIdFlag}) does not match request payload (${payload.runId}).`,
      );
    }
    const artifacts = await executeStablePreparationWorker(payload);
    await replaceFileDurably(resultFile, `${JSON.stringify({ ok: true, artifacts }, null, 2)}\n`);
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    await replaceFileDurably(
      resultFile,
      `${JSON.stringify({ ok: false, error: message }, null, 2)}\n`,
    ).catch(() => undefined);
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  }
}

/**
 * Returns true ONLY when Node directly executes source `prepare.ts`. Bundled chunks, SEA binaries,
 * virtual module URLs, and ordinary `bin.mjs`/`binMain.mjs` startups always return false so
 * importing this module never triggers worker execution on app startup.
 */
export function isDirectPrepareScriptEntrypoint(input?: {
  readonly isSea?: boolean;
  readonly moduleUrl?: string;
  readonly entryPath?: string | undefined;
}): boolean {
  const isSea = input?.isSea ?? NodeSea.isSea();
  if (isSea) return false;
  const moduleUrl = input?.moduleUrl ?? import.meta.url;
  if (!moduleUrl.startsWith("file:")) return false;
  let modulePath: string;
  try {
    modulePath = NodePath.resolve(NodeURL.fileURLToPath(moduleUrl));
  } catch {
    return false;
  }
  if (NodePath.basename(modulePath) !== "prepare.ts") return false;
  const entryPath = input !== undefined && "entryPath" in input ? input.entryPath : process.argv[1];
  if (entryPath === undefined || entryPath === "") return false;
  const resolvedEntry = NodePath.resolve(entryPath);
  if (resolvedEntry === modulePath) return true;
  try {
    return NodeFS.realpathSync(resolvedEntry) === NodeFS.realpathSync(modulePath);
  } catch {
    return false;
  }
}

if (isDirectPrepareScriptEntrypoint()) {
  void runStablePreparationWorkerCli(process.argv.slice(2));
}
