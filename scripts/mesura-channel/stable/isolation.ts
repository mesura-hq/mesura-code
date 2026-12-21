// oxlint-disable effecttsgo/node-builtin-import -- Standalone stable bootstrap and rehearsal helpers run directly under Node outside Effect.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  INSTALLED_T3_CODE_HOME_DIR_NAME,
  LIVE_STATE_HOME_DIR_NAMES,
} from "../../../packages/shared/src/stateHome.ts";
import { SIDE_BY_SIDE_CHANNELS } from "../config.ts";

const REVISION_PATTERN = /^[0-9a-f]{40}$/u;
const ENVIRONMENT_ID_PATTERN = /^[A-Za-z0-9._:@-]{1,160}$/u;

export interface RefusalResult {
  readonly status: "refused";
  readonly reason: string;
  readonly message: string;
  readonly details?: Readonly<Record<string, unknown>>;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isValidRevision(value: unknown): value is string {
  return typeof value === "string" && REVISION_PATTERN.test(value);
}

export function isValidEnvironmentId(value: unknown): value is string {
  return typeof value === "string" && ENVIRONMENT_ID_PATTERN.test(value);
}

export function isPathInsideDirectory(parentReal: string, candidateReal: string): boolean {
  return candidateReal === parentReal || candidateReal.startsWith(`${parentReal}${NodePath.sep}`);
}

/**
 * Resolves `targetPath` even when its leaf (or intermediate directories) do not exist yet,
 * following every existing symlink component (including multi-hop dangling symlinks) so ancestor
 * aliases cannot escape `rootReal`.
 */
export function resolvePathThroughExistingAncestors(targetPath: string, depth = 0): string {
  if (depth > 40) {
    throw new Error(`Exceeded symlink resolution depth for ${targetPath}.`);
  }
  const absolute = NodePath.resolve(targetPath);
  const trailingSegments: Array<string> = [];
  let cursor = absolute;

  while (true) {
    try {
      const real = NodeFS.realpathSync(cursor);
      return trailingSegments.length === 0
        ? real
        : NodePath.resolve(real, ...trailingSegments.reverse());
    } catch (cause) {
      const code = (cause as NodeJS.ErrnoException | undefined)?.code;
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        throw cause;
      }
      // If `cursor` is a dangling symlink itself, inspect its link target recursively rather than skipping it.
      try {
        const lstat = NodeFS.lstatSync(cursor);
        if (lstat.isSymbolicLink()) {
          const linkTarget = NodeFS.readlinkSync(cursor);
          const parentReal = NodeFS.realpathSync(NodePath.dirname(cursor));
          const resolvedLink = NodePath.resolve(parentReal, linkTarget);
          const nextPath =
            trailingSegments.length === 0
              ? resolvedLink
              : NodePath.resolve(resolvedLink, ...trailingSegments.reverse());
          return resolvePathThroughExistingAncestors(nextPath, depth + 1);
        }
      } catch {
        // Path segment genuinely does not exist yet.
      }
      const parent = NodePath.dirname(cursor);
      if (parent === cursor) {
        return absolute;
      }
      trailingSegments.push(NodePath.basename(cursor));
      cursor = parent;
    }
  }
}

function collectLiveHomeRoots(realRoot: string): ReadonlyArray<string> {
  const roots = new Set<string>();
  const passwdHome = safePasswdHomedir();
  if (passwdHome !== undefined) {
    roots.add(passwdHome);
  }
  const envHome = process.env.HOME?.trim();
  if (envHome) {
    const resolvedEnvHome = safeRealpath(envHome);
    // An isolated test harness sets HOME inside `--root` (e.g., `<root>/home`).
    // Only treat `HOME` as a live home when it does not live inside the supplied isolation root.
    if (!isPathInsideDirectory(realRoot, resolvedEnvHome) || resolvedEnvHome === realRoot) {
      roots.add(resolvedEnvHome);
    }
  }
  return [...roots];
}

function safeRealpath(target: string): string {
  try {
    return NodeFS.realpathSync(target);
  } catch {
    return NodePath.resolve(target);
  }
}

function safePasswdHomedir(): string | undefined {
  try {
    const dir = NodeOS.userInfo().homedir?.trim();
    return dir ? safeRealpath(dir) : undefined;
  } catch {
    try {
      const dir = NodeOS.homedir()?.trim();
      return dir ? safeRealpath(dir) : undefined;
    } catch {
      return undefined;
    }
  }
}

/** Rejects live user homes, `~/.mesura-code`, `~/.t3`, Dev/Lab channel homes, and filesystem root. */
export function validateIsolationRoot(
  rawRoot: string | undefined,
):
  | { readonly ok: true; readonly root: string }
  | { readonly ok: false; readonly refusal: RefusalResult } {
  if (
    typeof rawRoot !== "string" ||
    rawRoot.trim() === "" ||
    rawRoot.includes("\0") ||
    !NodePath.isAbsolute(rawRoot)
  ) {
    return {
      ok: false,
      refusal: {
        status: "refused",
        reason: "invalid-root",
        message: "An explicit absolute --root directory is required.",
      },
    };
  }
  let stat: NodeFS.Stats;
  let realRoot: string;
  try {
    stat = NodeFS.statSync(rawRoot);
    if (!stat.isDirectory()) {
      return {
        ok: false,
        refusal: {
          status: "refused",
          reason: "invalid-root",
          message: `Isolation root is not a directory: ${rawRoot}`,
        },
      };
    }
    realRoot = NodeFS.realpathSync(rawRoot);
  } catch {
    return {
      ok: false,
      refusal: {
        status: "refused",
        reason: "invalid-root",
        message: `Isolation root does not exist or is unreadable: ${rawRoot}`,
      },
    };
  }

  if (realRoot === NodePath.parse(realRoot).root) {
    return {
      ok: false,
      refusal: {
        status: "refused",
        reason: "live-root-refused",
        message: "Refusing to use the filesystem root as an isolation root.",
      },
    };
  }

  for (const liveHome of collectLiveHomeRoots(realRoot)) {
    if (realRoot === liveHome) {
      return {
        ok: false,
        refusal: {
          status: "refused",
          reason: "live-root-refused",
          message: `Refusing to use live user home ${liveHome} as an isolation root.`,
        },
      };
    }
    for (const forbiddenSubdir of [
      ...LIVE_STATE_HOME_DIR_NAMES,
      ".local/state/mesura-sync-v046-test",
      ...SIDE_BY_SIDE_CHANNELS.map((channel) => `.mesura-code-channel-${channel}`),
      ...SIDE_BY_SIDE_CHANNELS.map((channel) => `.mesura-code-${channel}`),
    ]) {
      const forbiddenPath = NodePath.join(liveHome, forbiddenSubdir);
      if (
        isPathInsideDirectory(forbiddenPath, realRoot) ||
        isPathInsideDirectory(realRoot, forbiddenPath)
      ) {
        return {
          ok: false,
          refusal: {
            status: "refused",
            reason: "live-root-refused",
            message: `Refusing isolation root overlapping live home path ${forbiddenPath}.`,
          },
        };
      }
    }
  }

  return { ok: true, root: realRoot };
}

/** Ensures `candidatePath` and every resolved symlink ancestor remain strictly beneath `realRoot` and never target Dev/Lab/T3 paths. */
export function assertPathContainedInRoot(
  realRoot: string,
  candidatePath: unknown,
  label: string,
):
  | { readonly ok: true; readonly resolved: string }
  | { readonly ok: false; readonly refusal: RefusalResult } {
  if (
    typeof candidatePath !== "string" ||
    candidatePath.trim() === "" ||
    candidatePath.includes("\0") ||
    !NodePath.isAbsolute(candidatePath)
  ) {
    return {
      ok: false,
      refusal: {
        status: "refused",
        reason: "destination-outside-root",
        message: `${label} must be a non-empty absolute path inside ${realRoot}.`,
      },
    };
  }

  // Check lexical resolution first so obvious traversal attempts are caught even before symlink resolution.
  const lexical = NodePath.resolve(candidatePath);
  if (!isPathInsideDirectory(realRoot, lexical)) {
    return {
      ok: false,
      refusal: {
        status: "refused",
        reason: "destination-outside-root",
        message: `${label} (${candidatePath}) escapes isolation root ${realRoot}.`,
      },
    };
  }

  let realResolved: string;
  try {
    realResolved = resolvePathThroughExistingAncestors(candidatePath);
  } catch (cause) {
    return {
      ok: false,
      refusal: {
        status: "refused",
        reason: "destination-outside-root",
        message: `Failed to resolve ${label} (${candidatePath}): ${cause instanceof Error ? cause.message : String(cause)}`,
      },
    };
  }

  if (!isPathInsideDirectory(realRoot, realResolved)) {
    return {
      ok: false,
      refusal: {
        status: "refused",
        reason: "destination-outside-root",
        message: `${label} (${candidatePath}) resolves to ${realResolved}, outside isolation root ${realRoot}.`,
      },
    };
  }

  // Never permit targeting Dev/Lab channel homes or upstream T3 homes even inside a synthetic root.
  const relSegments = NodePath.relative(realRoot, realResolved).split(NodePath.sep);
  for (const segment of relSegments) {
    const lower = segment.toLowerCase();
    if (
      lower === INSTALLED_T3_CODE_HOME_DIR_NAME ||
      lower === ".mesura-code-channel-dev" ||
      lower === ".mesura-code-channel-lab" ||
      lower === ".mesura-code-dev" ||
      lower === ".mesura-code-lab" ||
      lower === "mesura-code-dev" ||
      lower === "mesura-code-lab" ||
      lower === "mesura-channel-dev.service" ||
      lower === "mesura-channel-dev.timer"
    ) {
      return {
        ok: false,
        refusal: {
          status: "refused",
          reason: "protected-channel-path",
          message: `${label} targets a protected Dev/Lab or T3 Code path (${segment}).`,
        },
      };
    }
  }

  return { ok: true, resolved: realResolved };
}

/**
 * Validates that every derived userdata, database, settings, runtime, and stable-update path
 * beneath `baseDir` (including existing symlink ancestors) stays strictly inside `realRoot`.
 * Permits controlled internal `runtime/stable-update/current` symlinks ONLY when they resolve
 * inside `<baseDir>/runtime/stable-update/revisions/` and inside `realRoot`.
 */
export function assertDerivedHostPathsContained(input: {
  readonly realRoot: string;
  readonly baseDir: string;
  readonly labelPrefix: string;
  readonly extraPaths?: ReadonlyArray<readonly [string, string]>;
}):
  | { readonly ok: true; readonly baseDir: string }
  | { readonly ok: false; readonly refusal: RefusalResult } {
  const baseCheck = assertPathContainedInRoot(
    input.realRoot,
    input.baseDir,
    `${input.labelPrefix}.baseDir`,
  );
  if (!baseCheck.ok) return baseCheck;
  const resolvedBase = baseCheck.resolved;

  const derivedChecks: Array<readonly [string, string]> = [
    ["userdata", NodePath.join(resolvedBase, "userdata")],
    ["userdata.environmentId", NodePath.join(resolvedBase, "userdata", "environment-id")],
    ["userdata.settings", NodePath.join(resolvedBase, "userdata", "settings.json")],
    ["userdata.stateSqlite", NodePath.join(resolvedBase, "userdata", "state.sqlite")],
    ["userdata.stateSqliteWal", NodePath.join(resolvedBase, "userdata", "state.sqlite-wal")],
    ["userdata.stateSqliteShm", NodePath.join(resolvedBase, "userdata", "state.sqlite-shm")],
    ["userdata.stateV2Sqlite", NodePath.join(resolvedBase, "userdata", "statev2.sqlite")],
    ["userdata.stateV2SqliteWal", NodePath.join(resolvedBase, "userdata", "statev2.sqlite-wal")],
    ["userdata.stateV2SqliteShm", NodePath.join(resolvedBase, "userdata", "statev2.sqlite-shm")],
    ["userdata.stableUpdates", NodePath.join(resolvedBase, "userdata", "stable-updates")],
    [
      "userdata.trustedCoordinator",
      NodePath.join(resolvedBase, "userdata", "stable-updates", "trusted-coordinator.json"),
    ],
    [
      "userdata.serverControl",
      NodePath.join(resolvedBase, "userdata", "stable-update-control.json"),
    ],
    ["userdata.serverOwnerLock", NodePath.join(resolvedBase, "userdata", "server-owner.sqlite")],
    ["userdata.serverRuntime", NodePath.join(resolvedBase, "userdata", "server-runtime.json")],
    ["userdata.providerProcesses", NodePath.join(resolvedBase, "userdata", "provider-processes")],
    ["userdata.secrets", NodePath.join(resolvedBase, "userdata", "secrets")],
    ["userdata.providerAuth", NodePath.join(resolvedBase, "userdata", "provider-auth")],
    ["runtime", NodePath.join(resolvedBase, "runtime")],
    ["runtime.stableUpdate", NodePath.join(resolvedBase, "runtime", "stable-update")],
    [
      "runtime.stableUpdate.revisions",
      NodePath.join(resolvedBase, "runtime", "stable-update", "revisions"),
    ],
    [
      "runtime.stableUpdate.attempts",
      NodePath.join(resolvedBase, "runtime", "stable-update", "attempts"),
    ],
    [
      "runtime.stableUpdate.selectedRevision",
      NodePath.join(resolvedBase, "runtime", "stable-update", "selected-revision"),
    ],
    [
      "runtime.stableUpdate.activeRuntime",
      NodePath.join(resolvedBase, "runtime", "stable-update", "active-runtime.json"),
    ],
    [
      "runtime.stableUpdate.activeAttempt",
      NodePath.join(resolvedBase, "runtime", "stable-update", "active-attempt.json"),
    ],
    [
      "runtime.stableUpdate.installerLock",
      NodePath.join(resolvedBase, "runtime", "stable-update", "installer.lock.sqlite"),
    ],
    [
      "runtime.stableUpdate.current",
      NodePath.join(resolvedBase, "runtime", "stable-update", "current"),
    ],
    ["stableUpdates", NodePath.join(resolvedBase, "stable-updates")],
    ["stableUpdates.vigiliaEnv", NodePath.join(resolvedBase, "stable-updates", "vigilia.env")],
    ["rehearsalWorkspace", NodePath.join(resolvedBase, "rehearsal-workspace")],
    ...(input.extraPaths ?? []),
  ];

  for (const [suffix, target] of derivedChecks) {
    const check = assertPathContainedInRoot(
      input.realRoot,
      target,
      `${input.labelPrefix}.${suffix}`,
    );
    if (!check.ok) return check;
  }

  // Controlled internal revision symlink check: if `current` exists as a symlink, it must point
  // strictly inside `<baseDir>/runtime/stable-update/revisions` (never elsewhere inside or outside root).
  const revisionsDir = resolvePathThroughExistingAncestors(
    NodePath.join(resolvedBase, "runtime", "stable-update", "revisions"),
  );
  const currentLink = NodePath.join(resolvedBase, "runtime", "stable-update", "current");
  try {
    const lstat = NodeFS.lstatSync(currentLink);
    if (lstat.isSymbolicLink()) {
      const resolvedTarget = resolvePathThroughExistingAncestors(currentLink);
      if (
        !isPathInsideDirectory(input.realRoot, resolvedTarget) ||
        !isPathInsideDirectory(revisionsDir, resolvedTarget) ||
        resolvedTarget === revisionsDir
      ) {
        return {
          ok: false,
          refusal: {
            status: "refused",
            reason: "destination-outside-root",
            message: `${input.labelPrefix}.current symlink resolves to ${resolvedTarget}, outside managed revisions directory ${revisionsDir}.`,
          },
        };
      }
    }
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException | undefined)?.code;
    if (code !== "ENOENT" && code !== "ENOTDIR") {
      return {
        ok: false,
        refusal: {
          status: "refused",
          reason: "destination-outside-root",
          message: `Failed to inspect ${input.labelPrefix}.current: ${cause instanceof Error ? cause.message : String(cause)}`,
        },
      };
    }
  }

  return { ok: true, baseDir: resolvedBase };
}

/** Linux `struct sockaddr_un.sun_path` is 108 bytes including the trailing NUL terminator. */
export const LINUX_UNIX_SOCKET_MAX_PATH_BYTES = 107;
/** Observed Chromium Linux `ProcessSingleton` socket suffix appended to `TMPDIR`. */
export const CHROMIUM_SINGLETON_SOCKET_SUFFIX = "/scoped_dirXXXXXX/SingletonSocket";
/** Longest Linux desktop runtime socket suffix appended to `XDG_RUNTIME_DIR` (max 7-digit PID). */
export const DESKTOP_RUNTIME_SOCKET_SUFFIX = "/symmetria-mesura-threads-4194304.sock";

const ISOLATED_HOMES_DIRNAME = ".h";
const ISOLATED_HOME_PREFIX = "r";
const ISOLATED_TMP_SUBDIR = "t";
const ISOLATED_RUNTIME_SUBDIR = "r";

/**
 * Validates that an isolated child launch inside `realRoot` will keep both Chromium's
 * `TMPDIR/scoped_dirXXXXXX/SingletonSocket` and Desktop's `XDG_RUNTIME_DIR` socket within
 * Linux's 107-byte `AF_UNIX` `sun_path` limit, before any host mutation runs.
 */
export function validateIsolatedDesktopSocketPathBudget(realRoot: string):
  | {
      readonly ok: true;
      readonly estimatedChromiumSocketPathBytes: number;
      readonly estimatedRuntimeSocketPathBytes: number;
      readonly maxSocketPathBytes: number;
      readonly maxRootBytes: number;
    }
  | { readonly ok: false; readonly refusal: RefusalResult } {
  const normalizedRoot = NodePath.resolve(realRoot);
  const rootBytes = Buffer.byteLength(normalizedRoot, "utf8");
  const sampleHome = NodePath.join(
    normalizedRoot,
    ISOLATED_HOMES_DIRNAME,
    `${ISOLATED_HOME_PREFIX}XXXXXX`,
  );
  const sampleChromiumSocketPath = `${NodePath.join(sampleHome, ISOLATED_TMP_SUBDIR)}${CHROMIUM_SINGLETON_SOCKET_SUFFIX}`;
  const sampleRuntimeSocketPath = `${NodePath.join(sampleHome, ISOLATED_RUNTIME_SUBDIR)}${DESKTOP_RUNTIME_SOCKET_SUFFIX}`;
  const estimatedChromiumSocketPathBytes = Buffer.byteLength(sampleChromiumSocketPath, "utf8");
  const estimatedRuntimeSocketPathBytes = Buffer.byteLength(sampleRuntimeSocketPath, "utf8");
  const worstCaseSuffixBytes = Math.max(
    estimatedChromiumSocketPathBytes - rootBytes,
    estimatedRuntimeSocketPathBytes - rootBytes,
  );
  const maxRootBytes = LINUX_UNIX_SOCKET_MAX_PATH_BYTES - worstCaseSuffixBytes;
  const worstCaseBytes = Math.max(
    estimatedChromiumSocketPathBytes,
    estimatedRuntimeSocketPathBytes,
  );
  if (worstCaseBytes > LINUX_UNIX_SOCKET_MAX_PATH_BYTES) {
    return {
      ok: false,
      refusal: {
        status: "refused",
        reason: "isolation-root-too-long-for-socket",
        message: `Isolation root ${normalizedRoot} (${rootBytes} UTF-8 bytes) exceeds the Linux AF_UNIX socket path budget (estimated Chromium SingletonSocket ${estimatedChromiumSocketPathBytes} bytes, runtime socket ${estimatedRuntimeSocketPathBytes} bytes, limit ${LINUX_UNIX_SOCKET_MAX_PATH_BYTES} bytes). Re-run with a shorter --root (at most ${maxRootBytes} UTF-8 bytes, for example mktemp -d /tmp/mesura-p6.XXXXXX).`,
        details: {
          realRoot: normalizedRoot,
          rootBytes,
          estimatedChromiumSocketPathBytes,
          estimatedRuntimeSocketPathBytes,
          maxSocketPathBytes: LINUX_UNIX_SOCKET_MAX_PATH_BYTES,
          maxRootBytes,
        },
      },
    };
  }
  return {
    ok: true,
    estimatedChromiumSocketPathBytes,
    estimatedRuntimeSocketPathBytes,
    maxSocketPathBytes: LINUX_UNIX_SOCKET_MAX_PATH_BYTES,
    maxRootBytes,
  };
}

/**
 * Allocates a fresh, short isolated OS home inside `realRoot` (`<realRoot>/.h/rXXXXXX`) and
 * returns an allowlisted process environment so packaged child processes never inherit live HOME,
 * provider credentials, `T3CODE_DEV_AUTH_TOKEN`, or `VITE_*` variables while keeping Linux
 * `TMPDIR` and `XDG_RUNTIME_DIR` socket paths within the 107-byte `sun_path` limit.
 */
export function buildIsolatedChildProcessEnv(input: {
  readonly realRoot: string;
  readonly baseDir: string;
  readonly label: string;
  readonly enforceLinuxSocketPathBudget?: boolean;
}): { readonly osHome: string; readonly env: NodeJS.ProcessEnv } {
  const normalizedRoot = NodePath.resolve(input.realRoot);
  if (input.enforceLinuxSocketPathBudget !== false) {
    const budget = validateIsolatedDesktopSocketPathBudget(normalizedRoot);
    if (!budget.ok) {
      throw new Error(`${budget.refusal.reason}: ${budget.refusal.message}`);
    }
  }
  const homesRoot = NodePath.join(normalizedRoot, ISOLATED_HOMES_DIRNAME);
  NodeFS.mkdirSync(homesRoot, { recursive: true, mode: 0o700 });
  const osHome = NodeFS.mkdtempSync(NodePath.join(homesRoot, ISOLATED_HOME_PREFIX));
  const dirs = {
    tmp: NodePath.join(osHome, ISOLATED_TMP_SUBDIR),
    runtime: NodePath.join(osHome, ISOLATED_RUNTIME_SUBDIR),
    config: NodePath.join(osHome, "c"),
    cache: NodePath.join(osHome, "k"),
    data: NodePath.join(osHome, "d"),
    state: NodePath.join(osHome, "s"),
  };
  for (const dir of Object.values(dirs)) {
    NodeFS.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const userName = process.env.USER ?? process.env.LOGNAME ?? safeUserName();
  const nodeBinDir = NodePath.dirname(process.execPath);
  const pathParts = [nodeBinDir, "/usr/bin", "/bin"];
  const env: NodeJS.ProcessEnv = {
    HOME: osHome,
    USER: userName,
    LOGNAME: userName,
    PATH: [...new Set(pathParts)].join(NodePath.delimiter),
    LANG: process.env.LANG ?? "C.UTF-8",
    TERM: process.env.TERM ?? "dumb",
    XDG_RUNTIME_DIR: dirs.runtime,
    XDG_CACHE_HOME: dirs.cache,
    XDG_DATA_HOME: dirs.data,
    XDG_CONFIG_HOME: dirs.config,
    XDG_STATE_HOME: dirs.state,
    TMPDIR: dirs.tmp,
    T3CODE_HOME: input.baseDir,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
  };
  for (const passthroughKey of [
    "LC_ALL",
    "DISPLAY",
    "XAUTHORITY",
    "DBUS_SESSION_BUS_ADDRESS",
  ] as const) {
    const val = process.env[passthroughKey];
    if (typeof val === "string" && val.length > 0) {
      env[passthroughKey] = val;
    }
  }
  return { osHome, env };
}

/**
 * Safely deletes a single isolated child home only when it resolves strictly beneath
 * `<realRoot>/.h/` and never targets `realRoot` or `.h` itself.
 */
export async function cleanupIsolatedChildProcessHome(
  realRoot: string,
  osHome: string,
): Promise<void> {
  const normalizedRoot = NodePath.resolve(realRoot);
  const homesRoot = NodePath.join(normalizedRoot, ISOLATED_HOMES_DIRNAME);
  let resolvedHomesRoot: string;
  let resolvedTarget: string;
  try {
    resolvedHomesRoot = resolvePathThroughExistingAncestors(homesRoot);
    resolvedTarget = resolvePathThroughExistingAncestors(osHome);
  } catch {
    return;
  }
  if (
    !isPathInsideDirectory(resolvedHomesRoot, resolvedTarget) ||
    resolvedTarget === resolvedHomesRoot ||
    resolvedTarget === normalizedRoot
  ) {
    return;
  }
  await NodeFSP.rm(resolvedTarget, { recursive: true, force: true }).catch(() => undefined);
}

function safeUserName(): string {
  try {
    return NodeOS.userInfo().username;
  } catch {
    return "dev";
  }
}

export function parseFlagArgs(argv: ReadonlyArray<string>): {
  readonly positionals: ReadonlyArray<string>;
  readonly flags: ReadonlyMap<string, string | true>;
} {
  const positionals: Array<string> = [];
  const flags = new Map<string, string | true>();
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]!;
    if (!token.startsWith("--")) {
      positionals.push(token);
      continue;
    }
    const equals = token.indexOf("=");
    if (equals !== -1) {
      flags.set(token.slice(2, equals), token.slice(equals + 1));
      continue;
    }
    const name = token.slice(2);
    const next = argv[index + 1];
    if (next !== undefined && !next.startsWith("--")) {
      flags.set(name, next);
      index += 1;
    } else {
      flags.set(name, true);
    }
  }
  return { positionals, flags };
}

export function readStringFlag(
  flags: ReadonlyMap<string, string | true>,
  name: string,
): string | undefined {
  const value = flags.get(name);
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

export function shellSingleQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

/** Quotes a systemd ExecStart argument only when it contains whitespace or systemd quote characters. */
export function systemdQuoteArg(value: string): string {
  if (!/[\s"'\\]/u.test(value)) {
    return value;
  }
  return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

export async function writeExecutableDurably(
  filePath: string,
  content: string,
  mode = 0o700,
): Promise<void> {
  const dir = NodePath.dirname(filePath);
  await NodeFSP.mkdir(dir, { recursive: true, mode: 0o700 });
  const tempPath = NodePath.join(
    dir,
    `.${NodePath.basename(filePath)}.${process.pid}.${NodeCrypto.randomUUID()}.tmp`,
  );
  try {
    const handle = await NodeFSP.open(tempPath, "wx", mode);
    try {
      await handle.writeFile(content, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await NodeFSP.chmod(tempPath, mode);
    await NodeFSP.rename(tempPath, filePath);
    const dirHandle = await NodeFSP.open(dir, "r");
    try {
      await dirHandle.sync();
    } catch {
      // Directory fsync can be unsupported on some filesystems.
    } finally {
      await dirHandle.close();
    }
  } finally {
    await NodeFSP.rm(tempPath, { force: true }).catch(() => undefined);
  }
}
