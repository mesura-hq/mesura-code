// oxlint-disable effecttsgo/node-builtin-import -- Inspecting host mount points and symlinks for Linux bubblewrap isolation uses node:fs/node:path/node:os synchronously.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import { LIVE_STATE_HOME_DIR_NAMES } from "@t3tools/shared/stateHome";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

const SYSTEM_TOP_LEVEL_LINKS: ReadonlyArray<string> = ["/bin", "/sbin", "/lib", "/lib64"];

const SAFE_ETC_ENTRIES: ReadonlyArray<string> = [
  "/etc/ld.so.cache",
  "/etc/ld.so.conf",
  "/etc/ld.so.conf.d",
  "/etc/resolv.conf",
  "/etc/hosts",
  "/etc/nsswitch.conf",
  "/etc/localtime",
  "/etc/ssl",
  "/etc/ca-certificates",
  "/etc/pki",
  "/etc/alternatives",
];

/** Host tools that could publish, escalate privileges, control services, or reach remote hosts. */
export const BWRAP_MASKED_HOST_TOOLS: ReadonlyArray<string> = [
  "/usr/bin/gh",
  "/usr/bin/ssh",
  "/usr/bin/scp",
  "/usr/bin/sftp",
  "/usr/bin/rsync",
  "/usr/bin/sudo",
  "/usr/bin/su",
  "/usr/bin/doas",
  "/usr/bin/systemctl",
  "/usr/bin/journalctl",
  "/usr/bin/tailscale",
  "/usr/bin/docker",
  "/usr/bin/podman",
  "/usr/bin/flatpak",
  "/usr/bin/curl",
  "/usr/bin/wget",
  "/usr/bin/nc",
  "/usr/bin/ncat",
];

const BROAD_SYSTEM_ROOTS: ReadonlySet<string> = new Set([
  "/",
  "/home",
  "/root",
  "/tmp",
  "/var",
  "/run",
  "/etc",
  "/opt",
  "/usr",
  "/usr/local",
]);

const BROAD_HOME_CONTAINERS: ReadonlyArray<string> = [
  ".local",
  ".local/share",
  ".config",
  ".cache",
  ".npm",
  ".pnpm",
  ".bun",
  ".cargo",
  ".nvm",
  ".fnm",
  ".volta",
  ".asdf",
  ".mise",
];

const DEFAULT_SENSITIVE_HOME_ENTRIES: ReadonlyArray<string> = [
  ".codex",
  ".claude",
  ".gemini",
  ...LIVE_STATE_HOME_DIR_NAMES,
  ".ssh",
  ".gnupg",
  ".aws",
  ".kube",
  ".docker",
  ".config/gh",
  ".netrc",
];

const OFFLINE_STRIPPED_ENV_KEYS: ReadonlyArray<string> = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "http_proxy",
  "https_proxy",
  "ALL_PROXY",
  "all_proxy",
  "CODEX_HOME",
  "CLAUDE_CONFIG_DIR",
  "OPENAI_API_KEY",
  "CODEX_API_KEY",
  "ANTHROPIC_API_KEY",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
];

const PROVIDER_AUTH_ALLOWLIST: Readonly<Record<"codex" | "claudeAgent", ReadonlyArray<string>>> = {
  codex: ["auth.json"],
  claudeAgent: [".credentials.json"],
};

const MAX_STAGED_AUTH_FILE_BYTES = 256 * 1024;

export interface BwrapSandboxAvailability {
  readonly ok: boolean;
  readonly bwrapPath?: string;
  readonly reason?: string;
}

function resolveBwrapBinary(explicitPath?: string): string | undefined {
  const candidates = explicitPath?.trim()
    ? [explicitPath.trim()]
    : ["/usr/bin/bwrap", "/bin/bwrap", "/usr/local/bin/bwrap"];
  for (const candidate of candidates) {
    try {
      NodeFS.accessSync(candidate, NodeFS.constants.X_OK);
      if (NodeFS.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // Try next candidate.
    }
  }
  return undefined;
}

function resolveTrueBinary(): string {
  for (const candidate of ["/usr/bin/true", "/bin/true"]) {
    try {
      NodeFS.accessSync(candidate, NodeFS.constants.X_OK);
      return candidate;
    } catch {
      // Try next candidate.
    }
  }
  return "/usr/bin/true";
}

function appendSystemRuntimeMounts(args: Array<string>): void {
  args.push("--ro-bind", "/usr", "/usr");
  for (const entry of SYSTEM_TOP_LEVEL_LINKS) {
    let stat: NodeFS.Stats;
    try {
      stat = NodeFS.lstatSync(entry);
    } catch {
      continue;
    }
    if (stat.isSymbolicLink()) {
      try {
        args.push("--symlink", NodeFS.readlinkSync(entry), entry);
      } catch {
        // Skip unreadable symlink.
      }
    } else if (stat.isDirectory()) {
      args.push("--ro-bind", entry, entry);
    }
  }
  try {
    if (NodeFS.statSync("/nix").isDirectory()) {
      args.push("--ro-bind", "/nix", "/nix");
    }
  } catch {
    // Host is not Nix-based.
  }
}

function appendSafeEtcMounts(args: Array<string>): void {
  for (const etcPath of SAFE_ETC_ENTRIES) {
    try {
      const resolved = NodeFS.realpathSync(etcPath);
      args.push("--ro-bind", resolved, etcPath);
    } catch {
      // Optional entry absent on this distribution.
    }
  }
}

function isSameOrChildPath(parent: string, child: string): boolean {
  const normalizedParent = NodePath.resolve(parent);
  const normalizedChild = NodePath.resolve(child);
  return (
    normalizedChild === normalizedParent ||
    normalizedChild.startsWith(`${normalizedParent}${NodePath.sep}`)
  );
}

function collectSensitiveRoots(
  hostHomes: ReadonlyArray<string>,
  explicitSensitivePaths?: ReadonlyArray<string>,
): ReadonlyArray<string> {
  const roots = new Set<string>();
  const add = (rawPath: string | undefined) => {
    if (!rawPath || rawPath.trim().length === 0) return;
    const normalized = NodePath.resolve(rawPath.trim());
    roots.add(normalized);
    try {
      roots.add(NodeFS.realpathSync(normalized));
    } catch {
      // Path may not exist yet; keep normalized form so ancestors are still protected.
    }
  };

  for (const home of hostHomes) {
    if (!home || home.trim().length === 0) continue;
    const normalizedHome = NodePath.resolve(home);
    for (const rel of DEFAULT_SENSITIVE_HOME_ENTRIES) {
      add(NodePath.join(normalizedHome, rel));
    }
  }
  for (const sensitive of explicitSensitivePaths ?? []) {
    add(sensitive);
  }
  return [...roots];
}

function isBroadSensitiveRoot(candidate: string, hostHomes: ReadonlyArray<string>): boolean {
  const normalized = NodePath.resolve(candidate);
  if (BROAD_SYSTEM_ROOTS.has(normalized)) {
    return true;
  }
  for (const home of hostHomes) {
    if (!home || home.trim().length === 0) continue;
    const normalizedHome = NodePath.resolve(home);
    if (normalized === normalizedHome) {
      return true;
    }
    for (const container of BROAD_HOME_CONTAINERS) {
      if (normalized === NodePath.resolve(normalizedHome, container)) {
        return true;
      }
    }
  }
  return false;
}

function isBroadOrSensitiveDirectory(
  candidate: string,
  hostHomes: ReadonlyArray<string>,
  sensitiveRoots: ReadonlyArray<string>,
): boolean {
  const normalized = NodePath.resolve(candidate);
  if (isBroadSensitiveRoot(normalized, hostHomes)) {
    return true;
  }
  for (const sensitive of sensitiveRoots) {
    // Never mount a sensitive path itself, anything inside it, OR any ancestor directory that
    // contains it (preventing a runtime prefix mount from reintroducing a profile tree).
    if (isSameOrChildPath(sensitive, normalized) || isSameOrChildPath(normalized, sensitive)) {
      return true;
    }
  }
  return false;
}

function isInsideSensitivePath(candidate: string, sensitiveRoots: ReadonlyArray<string>): boolean {
  const normalized = NodePath.resolve(candidate);
  for (const sensitive of sensitiveRoots) {
    if (isSameOrChildPath(sensitive, normalized)) {
      return true;
    }
  }
  return false;
}

function hasSharedNodeLibrary(libDir: string): boolean {
  try {
    if (!NodeFS.statSync(libDir).isDirectory()) return false;
    return NodeFS.readdirSync(libDir).some((entry) => entry.startsWith("libnode"));
  } catch {
    return false;
  }
}

/**
 * Collects minimal read-only runtime paths needed to execute `executablePath` (and Node.js when
 * running script fixtures or JS-backed CLIs) outside `/usr`. Never accepts arbitrary extra mounts
 * and never mounts broad prefixes or any directory containing sensitive provider profile paths.
 */
export function collectRuntimeReadOnlyPaths(input: {
  readonly executablePath: string;
  readonly managedVersionDirectory?: string | null;
  readonly includeNodeRuntime?: boolean;
  readonly sensitivePaths?: ReadonlyArray<string>;
  readonly hostHomeDir?: string;
}): ReadonlyArray<string> {
  const hostHomes = [NodeOS.homedir(), input.hostHomeDir].filter(
    (entry): entry is string => typeof entry === "string" && entry.trim().length > 0,
  );
  const sensitiveRoots = collectSensitiveRoots(hostHomes, input.sensitivePaths);
  const seen = new Set<string>();
  const mounts: Array<string> = [];

  const addFileMount = (rawPath: string | null | undefined) => {
    if (!rawPath) return;
    let resolved: string;
    try {
      resolved = NodeFS.realpathSync(rawPath);
      if (!NodeFS.statSync(resolved).isFile()) return;
    } catch {
      return;
    }
    if (resolved === "/usr" || resolved.startsWith("/usr/")) return;
    if (isBroadSensitiveRoot(resolved, hostHomes)) return;
    if (isInsideSensitivePath(resolved, sensitiveRoots)) return;
    if (seen.has(resolved)) return;
    seen.add(resolved);
    mounts.push(resolved);
  };

  const addDirectoryMount = (rawPath: string | null | undefined) => {
    if (!rawPath) return;
    let resolved: string;
    try {
      resolved = NodeFS.realpathSync(rawPath);
      if (!NodeFS.statSync(resolved).isDirectory()) return;
    } catch {
      return;
    }
    if (resolved === "/usr" || resolved.startsWith("/usr/")) return;
    if (isBroadOrSensitiveDirectory(resolved, hostHomes, sensitiveRoots)) return;
    if (seen.has(resolved)) return;
    seen.add(resolved);
    mounts.push(resolved);
  };

  if (input.managedVersionDirectory) {
    addDirectoryMount(input.managedVersionDirectory);
  }
  addFileMount(input.executablePath);

  if (input.includeNodeRuntime !== false) {
    try {
      const realNode = NodeFS.realpathSync(process.execPath);
      // Bind only the Node binary itself; only add a sibling lib/ directory when libnode* exists
      // and neither the runtime prefix nor lib/ can expose a broad root or sensitive profile path.
      addFileMount(realNode);
      const binDir = NodePath.dirname(realNode);
      const parentDir = NodePath.dirname(binDir);
      if (
        NodePath.basename(binDir) === "bin" &&
        !isBroadOrSensitiveDirectory(parentDir, hostHomes, sensitiveRoots)
      ) {
        const libDir = NodePath.join(parentDir, "lib");
        if (hasSharedNodeLibrary(libDir)) {
          addDirectoryMount(libDir);
        }
      }
    } catch {
      // Ignore if process.execPath cannot be resolved.
    }
  }

  return mounts;
}

/**
 * Copies ONLY the minimal allowlisted regular auth file (`auth.json` for Codex, `.credentials.json`
 * for Claude) from `sourceProfileDir` into a fresh `0o700` ephemeral profile directory.
 * Never mounts the source profile, never follows symlinks, and never copies nested markers,
 * hooks, settings, conversations, or unrelated files.
 */
export function stageIsolatedProviderAuthProfile(input: {
  readonly driver: "codex" | "claudeAgent";
  readonly sourceProfileDir: string | undefined;
  readonly targetProfileDir: string;
}): { readonly stagedFiles: ReadonlyArray<string> } {
  NodeFS.mkdirSync(input.targetProfileDir, { recursive: true, mode: 0o700 });
  if (!input.sourceProfileDir || input.sourceProfileDir.trim().length === 0) {
    return { stagedFiles: [] };
  }
  const stagedFiles: Array<string> = [];
  for (const fileName of PROVIDER_AUTH_ALLOWLIST[input.driver]) {
    const sourcePath = NodePath.join(input.sourceProfileDir, fileName);
    let stat: NodeFS.Stats;
    try {
      stat = NodeFS.lstatSync(sourcePath);
    } catch {
      continue;
    }
    if (!stat.isFile() || stat.size > MAX_STAGED_AUTH_FILE_BYTES) {
      continue;
    }
    try {
      const content = NodeFS.readFileSync(sourcePath);
      const destPath = NodePath.join(input.targetProfileDir, fileName);
      NodeFS.writeFileSync(destPath, content, { mode: 0o600 });
      stagedFiles.push(fileName);
    } catch {
      // Ignore unreadable source auth file; client will fail closed if auth is required.
    }
  }
  return { stagedFiles };
}

/**
 * Builds a minimal allowlisted environment for a sandboxed trusted provider client.
 * Never inherits ambient host credentials, tokens, SSH sockets, or desktop session variables.
 */
export function buildScrubbedSandboxEnv(input: {
  readonly homeDir: string;
  readonly executablePath?: string;
  readonly baseEnv?: Readonly<NodeJS.ProcessEnv>;
  readonly extraEnv?: Readonly<Record<string, string | undefined>>;
}): NodeJS.ProcessEnv {
  const pathParts: Array<string> = [];
  const pushPathDir = (dir: string | undefined) => {
    if (!dir || pathParts.includes(dir)) return;
    pathParts.push(dir);
  };

  try {
    pushPathDir(NodePath.dirname(NodeFS.realpathSync(process.execPath)));
  } catch {
    // Ignore if unavailable.
  }
  if (input.executablePath) {
    try {
      pushPathDir(NodePath.dirname(NodeFS.realpathSync(input.executablePath)));
    } catch {
      pushPathDir(NodePath.dirname(input.executablePath));
    }
  }
  pushPathDir("/usr/local/bin");
  pushPathDir("/usr/bin");
  pushPathDir("/bin");

  const env: NodeJS.ProcessEnv = {
    PATH: pathParts.join(":"),
    HOME: input.homeDir,
    USER: "mesura-supervisor",
    TMPDIR: "/tmp",
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
    NO_PROXY: "127.0.0.1,localhost,::1",
    no_proxy: "127.0.0.1,localhost,::1",
  };

  for (const safeKey of ["SSL_CERT_FILE", "SSL_CERT_DIR", "HTTP_PROXY", "HTTPS_PROXY"] as const) {
    const value = input.baseEnv?.[safeKey];
    if (typeof value === "string" && value.trim().length > 0) {
      env[safeKey] = value;
    }
  }

  if (input.extraEnv !== undefined) {
    for (const [key, value] of Object.entries(input.extraEnv)) {
      if (value === undefined) {
        delete env[key];
      } else {
        env[key] = value;
      }
    }
  }
  return env;
}

/**
 * Builds an offline-only scrubbed environment with ZERO provider auth, ZERO profile pointers,
 * and ZERO proxy variables for executing repository or model-supplied verification code.
 */
export function buildOfflineSandboxEnv(input: {
  readonly executablePath?: string;
}): NodeJS.ProcessEnv {
  const env = buildScrubbedSandboxEnv({
    homeDir: "/sandbox/home",
    ...(input.executablePath === undefined ? {} : { executablePath: input.executablePath }),
    extraEnv: {
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_TERMINAL_PROMPT: "0",
      GIT_SSH_COMMAND: "/usr/bin/false",
      GIT_ALLOW_PROTOCOL: "",
    },
  });
  for (const key of OFFLINE_STRIPPED_ENV_KEYS) {
    delete env[key];
  }
  return env;
}

/**
 * Verifies that Linux bubblewrap (`bwrap`) can create an unprivileged isolated namespace on this host.
 * Fails closed on non-Linux hosts or when kernel user namespaces / `bwrap` are unavailable.
 */
export const probeBwrapAvailability = Effect.fn("StableUpdateSupervisor.probeBwrapAvailability")(
  function* (input: {
    readonly platform: NodeJS.Platform;
    readonly bwrapBinaryPath?: string;
  }): Effect.fn.Return<BwrapSandboxAvailability, never, ChildProcessSpawner.ChildProcessSpawner> {
    if (input.platform !== "linux") {
      return {
        ok: false,
        reason: `Linux bubblewrap (bwrap) isolation is unavailable on platform ${input.platform}.`,
      };
    }
    const bwrapPath = resolveBwrapBinary(input.bwrapBinaryPath);
    if (bwrapPath === undefined) {
      return {
        ok: false,
        reason: "Linux bubblewrap (bwrap) binary was not found on this host.",
      };
    }
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const args: Array<string> = [
      "--die-with-parent",
      "--new-session",
      "--unshare-all",
      "--proc",
      "/proc",
      "--dev",
      "/dev",
      "--tmpfs",
      "/tmp",
    ];
    appendSystemRuntimeMounts(args);
    args.push("--", resolveTrueBinary());

    const exitCode = yield* Effect.scoped(
      spawner
        .spawn(
          ChildProcess.make(bwrapPath, args, {
            extendEnv: false,
            env: { PATH: "/usr/bin:/bin" },
            shell: false,
            forceKillAfter: "1 second",
          }),
        )
        .pipe(Effect.flatMap((child) => child.exitCode)),
    ).pipe(
      Effect.timeoutOption("5 seconds"),
      Effect.map((opt) => Option.getOrElse(opt, () => -1)),
      Effect.orElseSucceed(() => -1),
    );
    if (Number(exitCode) !== 0) {
      return {
        ok: false,
        reason: `Linux bubblewrap (bwrap) preflight failed with exit code ${String(exitCode)}.`,
      };
    }
    return { ok: true, bwrapPath };
  },
);

function appendCommonSandboxIsolationArgs(args: Array<string>, maskHostTools: boolean): void {
  appendSystemRuntimeMounts(args);
  appendSafeEtcMounts(args);

  // Mask /usr/local/bin with an empty tmpfs so host-installed local tools are invisible.
  try {
    if (NodeFS.statSync("/usr/local/bin").isDirectory()) {
      args.push("--tmpfs", "/usr/local/bin");
    }
  } catch {
    // Ignore if absent.
  }

  if (maskHostTools) {
    args.push(...hostToolMaskArgs(BWRAP_MASKED_HOST_TOOLS));
  }
}

export function hostToolMaskArgs(tools: ReadonlyArray<string>): Array<string> {
  // Debian alternatives can put several symlinks between nc and its executable.
  // Bubblewrap rejects symlink destinations. Mask the target once for all aliases.
  const targets = new Set<string>();
  for (const tool of tools) {
    if (NodeFS.existsSync(tool)) targets.add(NodeFS.realpathSync(tool));
  }
  return Array.from(targets).flatMap((target) => ["--ro-bind", "/dev/null", target]);
}

function normalizeSpawnEnv(env: Readonly<NodeJS.ProcessEnv>): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === "string") {
      clean[key] = value;
    }
  }
  return clean;
}

/**
 * Wraps a trusted client in Linux `bwrap` with empty tmpfs host roots and minimal mounts.
 * Inherits the scrubbed allowlisted `env` via `extendEnv: false` so credentials and proxy
 * values are never serialized into `bwrap` argv.
 */
export function wrapSpawnInBwrapSandbox(input: {
  readonly bwrapPath: string;
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
  readonly env: Readonly<NodeJS.ProcessEnv>;
  readonly writablePaths: ReadonlyArray<string>;
  readonly readOnlyPaths: ReadonlyArray<string>;
  readonly allowNetwork: boolean;
  readonly maskHostTools: boolean;
}): AcpSessionRuntime.AcpSpawnInput {
  const hostHomes = [NodeOS.homedir()];
  const bwrapArgs: Array<string> = [
    "--die-with-parent",
    "--new-session",
    "--unshare-all",
    ...(input.allowNetwork ? ["--share-net"] : []),
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    "--tmpfs",
    "/tmp",
    "--tmpfs",
    "/run",
    "--tmpfs",
    "/home",
    "--tmpfs",
    "/root",
    "--tmpfs",
    "/var",
  ];

  appendCommonSandboxIsolationArgs(bwrapArgs, input.maskHostTools);

  const boundReadOnly = new Set<string>();
  for (const roPath of input.readOnlyPaths) {
    const resolved = NodePath.resolve(roPath);
    if (isBroadSensitiveRoot(resolved, hostHomes)) {
      throw new Error(`Refusing broad read-only mount inside sandbox: ${resolved}`);
    }
    if (boundReadOnly.has(resolved)) continue;
    boundReadOnly.add(resolved);
    bwrapArgs.push("--ro-bind", resolved, resolved);
  }

  // If the command itself is a symlink pointing to a mounted realPath, also expose the symlink path.
  try {
    const realCommand = NodeFS.realpathSync(input.command);
    if (
      realCommand !== input.command &&
      !input.command.startsWith("/usr/") &&
      !boundReadOnly.has(input.command)
    ) {
      bwrapArgs.push("--ro-bind", realCommand, input.command);
    }
  } catch {
    // Ignore if command is resolved from PATH inside sandbox.
  }

  const boundWritable = new Set<string>();
  for (const rwPath of input.writablePaths) {
    const resolved = NodePath.resolve(rwPath);
    if (isBroadSensitiveRoot(resolved, hostHomes)) {
      throw new Error(`Refusing broad writable mount inside sandbox: ${resolved}`);
    }
    if (boundWritable.has(resolved)) continue;
    boundWritable.add(resolved);
    bwrapArgs.push("--bind", resolved, resolved);
  }

  const spawnEnv = normalizeSpawnEnv(input.env);
  bwrapArgs.push("--chdir", NodePath.resolve(input.cwd));
  if (!Object.hasOwn(spawnEnv, "XDG_RUNTIME_DIR")) {
    bwrapArgs.push("--unsetenv", "XDG_RUNTIME_DIR");
  }
  bwrapArgs.push("--", input.command, ...input.args);

  return {
    command: input.bwrapPath,
    args: bwrapArgs,
    cwd: input.cwd,
    env: spawnEnv,
    extendEnv: false,
    shell: false,
  };
}

/**
 * Wraps offline verification inside a strictly offline Linux `bwrap` namespace (no `--share-net`,
 * masked host tools, `/workspace/.git` read-only) with a scrubbed offline environment passed via
 * `extendEnv: false` (zero auth, zero proxy vars, no `--setenv` argv serialization).
 */
export function wrapOfflineCommandInBwrapSandbox(input: {
  readonly bwrapPath: string;
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly workspaceHostPath: string;
  readonly sandboxHomeHostPath: string;
  readonly runtimeReadOnlyPaths: ReadonlyArray<string>;
  readonly readOnlyWorkspaceSubpaths?: ReadonlyArray<string>;
  readonly hostHomeDir?: string;
}): AcpSessionRuntime.AcpSpawnInput {
  const hostHomes = [NodeOS.homedir(), input.hostHomeDir].filter(
    (entry): entry is string => typeof entry === "string" && entry.trim().length > 0,
  );
  const bwrapArgs: Array<string> = [
    "--die-with-parent",
    "--new-session",
    "--unshare-all",
    "--proc",
    "/proc",
    "--dev",
    "/dev",
    "--tmpfs",
    "/tmp",
    "--tmpfs",
    "/run",
    "--tmpfs",
    "/home",
    "--tmpfs",
    "/root",
    "--tmpfs",
    "/var",
  ];

  appendCommonSandboxIsolationArgs(bwrapArgs, true);

  const boundReadOnly = new Set<string>();
  for (const roPath of input.runtimeReadOnlyPaths) {
    const resolved = NodePath.resolve(roPath);
    if (isBroadSensitiveRoot(resolved, hostHomes)) {
      throw new Error(`Refusing broad read-only mount inside offline sandbox: ${resolved}`);
    }
    if (boundReadOnly.has(resolved)) continue;
    boundReadOnly.add(resolved);
    bwrapArgs.push("--ro-bind", resolved, resolved);
  }

  try {
    const realCommand = NodeFS.realpathSync(input.command);
    if (
      realCommand !== input.command &&
      !input.command.startsWith("/usr/") &&
      !boundReadOnly.has(input.command)
    ) {
      bwrapArgs.push("--ro-bind", realCommand, input.command);
    }
  } catch {
    // Ignore if command is resolved from PATH inside sandbox.
  }

  const resolvedHome = NodePath.resolve(input.sandboxHomeHostPath);
  const resolvedWorkspace = NodePath.resolve(input.workspaceHostPath);
  if (
    isBroadSensitiveRoot(resolvedHome, hostHomes) ||
    isBroadSensitiveRoot(resolvedWorkspace, hostHomes)
  ) {
    throw new Error("Refusing broad writable mount inside offline sandbox.");
  }

  bwrapArgs.push("--bind", resolvedHome, "/sandbox/home");
  bwrapArgs.push("--bind", resolvedWorkspace, "/workspace");

  // Overlay .git (and any configured subpaths) read-only so model code cannot alter .git/config or hooks.
  for (const relSubpath of input.readOnlyWorkspaceSubpaths ?? [".git"]) {
    const hostSubpath = NodePath.join(resolvedWorkspace, relSubpath);
    try {
      if (NodeFS.existsSync(hostSubpath)) {
        bwrapArgs.push("--ro-bind", hostSubpath, NodePath.posix.join("/workspace", relSubpath));
      }
    } catch {
      // Skip absent subpath.
    }
  }

  const offlineEnv = normalizeSpawnEnv(buildOfflineSandboxEnv({ executablePath: input.command }));
  bwrapArgs.push("--chdir", "/workspace");
  if (!Object.hasOwn(offlineEnv, "XDG_RUNTIME_DIR")) {
    bwrapArgs.push("--unsetenv", "XDG_RUNTIME_DIR");
  }
  bwrapArgs.push("--", input.command, ...input.args);

  return {
    command: input.bwrapPath,
    args: bwrapArgs,
    cwd: resolvedWorkspace,
    env: offlineEnv,
    extendEnv: false,
    shell: false,
  };
}
