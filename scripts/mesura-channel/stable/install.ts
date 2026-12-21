// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Standalone stable-channel bootstrap CLI runs directly under Node outside Effect.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { isTrustedSourceOrigin } from "../../../apps/server/src/stableUpdates/distribution.ts";
import {
  findPendingStableUpdateAttempt,
  readActiveRuntimeRecord,
  readSelectedRevisionFile,
  stageVerifiedPackage,
  stableUpdatePaths,
  switchCurrentRevisionLink,
  trustedCoordinatorBindingPath,
  verifyStablePackage,
  writeActiveRuntimeRecord,
  writeSelectedRevisionFile,
  type StableUpdateHostRole,
  type VerifiedStablePackage,
} from "../../../packages/shared/src/stableUpdateInstaller.ts";
import {
  pathExists,
  replaceFileDurably,
} from "../../../packages/shared/src/stableUpdateSnapshot.ts";
import { LAPTOP_STABLE_LAUNCHER } from "../config.ts";
import { vigiliaStableServiceEnvironment } from "./config.ts";
import {
  assertDerivedHostPathsContained,
  assertPathContainedInRoot,
  isPathInsideDirectory,
  isRecord,
  isValidEnvironmentId,
  isValidRevision,
  parseFlagArgs,
  readStringFlag,
  shellSingleQuote,
  systemdQuoteArg,
  validateIsolationRoot,
  writeExecutableDurably,
  type RefusalResult,
} from "./isolation.ts";

export const VIGILIA_STABLE_UNIT_NAME = "mesura-vigilia-stable.service" as const;
const DESKTOP_LAUNCHER_MARKER = "# mesura-stable-launcher-v1" as const;
const SYSTEMD_TEMPLATE_PATH = NodeURL.fileURLToPath(
  new URL("../systemd/mesura-vigilia-stable.service", import.meta.url),
);

export interface StableInstallHostPlan {
  readonly role: StableUpdateHostRole;
  readonly environmentId: string;
  readonly userHome: string;
  readonly baseDir: string;
  readonly packageDirectory: string;
  readonly platform?: string;
  readonly arch?: string;
}

export interface StableInstallCoordinatorPlan {
  readonly environmentId: string;
  readonly laptopEnvironmentId: string;
  readonly sourceCheckout: string;
  readonly trustedSource: string;
}

export interface StableInstallPlan {
  readonly hosts: ReadonlyArray<StableInstallHostPlan>;
  readonly coordinator: StableInstallCoordinatorPlan;
}

export interface StableInstallHostOutcome {
  readonly role: StableUpdateHostRole;
  readonly environmentId: string;
  readonly baseDir: string;
  readonly revision: string;
  readonly packageId: string;
  readonly currentLink: string;
  readonly entrypointPath: string;
  readonly unitPath?: string;
  readonly vigiliaEnvFile?: string;
  readonly launcherPath?: string;
  readonly rollbackBackupPath?: string;
}

export interface StableInstallSuccess {
  readonly status: "installed";
  readonly root: string;
  readonly coordinator: {
    readonly environmentId: string;
    readonly laptopEnvironmentId: string;
    readonly sourceCheckout: string;
    readonly trustedSource: string;
  };
  readonly hosts: ReadonlyArray<StableInstallHostOutcome>;
}

export type StableInstallResult = StableInstallSuccess | RefusalResult;

function refuse(
  reason: string,
  message: string,
  details?: Readonly<Record<string, unknown>>,
): RefusalResult {
  return details === undefined
    ? { status: "refused", reason, message }
    : { status: "refused", reason, message, details };
}

function readRegularFileText(filePath: string): string | undefined {
  try {
    const lstat = NodeFS.lstatSync(filePath);
    if (!lstat.isFile() || lstat.isSymbolicLink()) return undefined;
    return NodeFS.readFileSync(filePath, "utf8");
  } catch {
    return undefined;
  }
}

function readGitOriginUrl(sourceCheckout: string): {
  readonly isGitRepo: boolean;
  readonly originUrl?: string;
} {
  const gitEnv: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_ALLOW_PROTOCOL: "file",
  };
  const check = NodeChildProcess.spawnSync(
    "git",
    ["-C", sourceCheckout, "rev-parse", "--git-dir"],
    {
      env: gitEnv,
      encoding: "utf8",
      timeout: 5_000,
      killSignal: "SIGKILL",
    },
  );
  if (check.error !== undefined || check.status !== 0) {
    return { isGitRepo: false };
  }
  const origin = NodeChildProcess.spawnSync(
    "git",
    ["-C", sourceCheckout, "config", "--get", "remote.origin.url"],
    {
      env: gitEnv,
      encoding: "utf8",
      timeout: 5_000,
      killSignal: "SIGKILL",
    },
  );
  if (origin.error !== undefined || origin.status !== 0) {
    return { isGitRepo: true };
  }
  const url = origin.stdout.trim();
  return url.length > 0 ? { isGitRepo: true, originUrl: url } : { isGitRepo: true };
}

function toSystemdHomePath(userHome: string, targetPath: string): string {
  const rel = NodePath.relative(userHome, targetPath);
  if (rel === "") return "%h";
  if (!rel.startsWith("..") && !NodePath.isAbsolute(rel)) {
    return `%h/${rel.split(NodePath.sep).join("/")}`;
  }
  return targetPath;
}

function renderVigiliaEnvFile(input: {
  readonly sourceCheckout: string;
  readonly trustedSource: string;
  readonly laptopEnvironmentId: string;
}): string {
  const env = vigiliaStableServiceEnvironment(input.sourceCheckout, {
    trustedSource: input.trustedSource,
    laptopEnvironmentId: input.laptopEnvironmentId,
  });
  return (
    Object.entries(env)
      .map(([key, value]) => `${key}=${value}`)
      .join("\n") + "\n"
  );
}

function renderVigiliaSystemdUnit(input: {
  readonly userHome: string;
  readonly baseDir: string;
  readonly currentLink: string;
  readonly entrypoint: string;
  readonly vigiliaEnvFile: string;
  readonly sourceCheckout: string;
  readonly trustedSource: string;
}): string {
  const template = NodeFS.readFileSync(SYSTEMD_TEMPLATE_PATH, "utf8");
  const baseDirSpec = toSystemdHomePath(input.userHome, input.baseDir);
  const envFileSpec = toSystemdHomePath(input.userHome, input.vigiliaEnvFile);
  const currentEntrypoint = toSystemdHomePath(
    input.userHome,
    NodePath.join(input.currentLink, input.entrypoint),
  );
  const execStart = `${systemdQuoteArg(currentEntrypoint)} __service-launcher --base-dir ${systemdQuoteArg(baseDirSpec)}`;
  const replacements: ReadonlyArray<readonly [RegExp, string]> = [
    [/^WorkingDirectory=.*$/m, `WorkingDirectory=${baseDirSpec}`],
    [
      /^Environment=MESURA_STABLE_UPDATE_ROLE=.*$/m,
      "Environment=MESURA_STABLE_UPDATE_ROLE=vigilia",
    ],
    [
      /^Environment=MESURA_STABLE_UPDATE_SOURCE_REPO=.*$/m,
      `Environment=MESURA_STABLE_UPDATE_SOURCE_REPO=${input.sourceCheckout}`,
    ],
    [
      /^Environment=MESURA_STABLE_UPDATE_TRUSTED_SOURCE=.*$/m,
      `Environment=MESURA_STABLE_UPDATE_TRUSTED_SOURCE=${input.trustedSource}`,
    ],
    [/^EnvironmentFile=.*$/m, `EnvironmentFile=-${envFileSpec}`],
    [/^ExecStart=.*$/m, `ExecStart=${execStart}`],
  ];
  let rendered = template;
  for (const [pattern, replacement] of replacements) {
    if (!pattern.test(rendered)) {
      throw new Error(`Systemd unit template is missing expected directive matching ${pattern}.`);
    }
    rendered = rendered.replace(pattern, () => replacement);
  }
  return rendered.endsWith("\n") ? rendered : `${rendered}\n`;
}

/**
 * Renders an idempotent POSIX `/bin/sh` stable desktop launcher that executes the active
 * revision through `runtime/stable-update/current`, reading `"entrypoint"` from its manifest
 * using pure shell built-ins so it works under minimal `PATH` and paths containing spaces.
 */
export function renderDesktopStableLauncher(input: {
  readonly baseDir: string;
  readonly currentLink: string;
}): string {
  const paths = stableUpdatePaths(input.baseDir);
  return [
    "#!/bin/sh",
    DESKTOP_LAUNCHER_MARKER,
    "# Managed by scripts/mesura-channel/stable/install.ts; preserves updates and rollback via current symlink.",
    "set -eu",
    `base_dir=${shellSingleQuote(input.baseDir)}`,
    `current=${shellSingleQuote(input.currentLink)}`,
    `selected_file=${shellSingleQuote(paths.selectedRevisionFile)}`,
    `revisions_dir=${shellSingleQuote(paths.revisionsDir)}`,
    'target_dir="$current"',
    'if [ -f "$selected_file" ]; then',
    '  selected_rev=""',
    '  IFS= read -r selected_rev < "$selected_file" || true',
    '  case "$selected_rev" in',
    "    [0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f])",
    '      if [ ! -d "$target_dir" ] && [ -d "$revisions_dir/$selected_rev" ]; then',
    '        target_dir="$revisions_dir/$selected_rev"',
    "      fi",
    "      ;;",
    "  esac",
    "fi",
    'manifest_file="$target_dir/manifest.json"',
    'if [ ! -f "$manifest_file" ]; then',
    '  echo "mesura-stable-launcher: missing manifest at $manifest_file" >&2',
    "  exit 1",
    "fi",
    'manifest=""',
    'while IFS= read -r line || [ -n "$line" ]; do',
    '  manifest="$manifest$line"',
    'done < "$manifest_file"',
    'case "$manifest" in',
    "  *'\"entrypoint\"'*|*'\"entrypoint\"'*) ;;",
    "esac",
    'after="${manifest#*\\"entrypoint\\"}"',
    'if [ "$after" = "$manifest" ]; then',
    '  echo "mesura-stable-launcher: manifest has no entrypoint field" >&2',
    "  exit 1",
    "fi",
    'after="${after#*:}"',
    'after="${after#*\\"}"',
    'entrypoint="${after%%\\"*}"',
    'case "$entrypoint" in',
    '  ""|/*|*..*|*\\*)',
    '    echo "mesura-stable-launcher: unsafe entrypoint $entrypoint" >&2',
    "    exit 1",
    "    ;;",
    "esac",
    'executable="$target_dir/$entrypoint"',
    'if [ ! -f "$executable" ] || [ ! -x "$executable" ]; then',
    '  echo "mesura-stable-launcher: executable missing or not executable at $executable" >&2',
    "  exit 1",
    "fi",
    "unset ELECTRON_RUN_AS_NODE APPIMAGE APPDIR ARGV0 OWD LD_LIBRARY_PATH T3CODE_PORT",
    'export T3CODE_HOME="$base_dir"',
    'export T3CODE_DESKTOP_LAUNCHER_PATH="$0"',
    'exec "$executable" "$@"',
    "",
  ].join("\n");
}

function parsePlan(
  raw: unknown,
):
  | { readonly ok: true; readonly plan: StableInstallPlan }
  | { readonly ok: false; readonly refusal: RefusalResult } {
  if (!isRecord(raw) || !Array.isArray(raw.hosts) || !isRecord(raw.coordinator)) {
    return {
      ok: false,
      refusal: refuse(
        "invalid-plan",
        "Install plan must contain a hosts array and coordinator object.",
      ),
    };
  }
  const hosts: Array<StableInstallHostPlan> = [];
  for (const entry of raw.hosts) {
    if (
      !isRecord(entry) ||
      (entry.role !== "vigilia" && entry.role !== "desktop") ||
      !isValidEnvironmentId(entry.environmentId) ||
      typeof entry.userHome !== "string" ||
      typeof entry.baseDir !== "string" ||
      typeof entry.packageDirectory !== "string"
    ) {
      return {
        ok: false,
        refusal: refuse(
          "invalid-plan",
          "Each host entry must include role, environmentId, userHome, baseDir, and packageDirectory.",
        ),
      };
    }
    hosts.push({
      role: entry.role,
      environmentId: entry.environmentId,
      userHome: entry.userHome,
      baseDir: entry.baseDir,
      packageDirectory: entry.packageDirectory,
      ...(typeof entry.platform === "string" ? { platform: entry.platform } : {}),
      ...(typeof entry.arch === "string" ? { arch: entry.arch } : {}),
    });
  }

  const { coordinator } = raw;
  if (
    !isValidEnvironmentId(coordinator.environmentId) ||
    !isValidEnvironmentId(coordinator.laptopEnvironmentId) ||
    typeof coordinator.sourceCheckout !== "string" ||
    typeof coordinator.trustedSource !== "string" ||
    coordinator.trustedSource.trim() === ""
  ) {
    return {
      ok: false,
      refusal: refuse(
        "invalid-plan",
        "Coordinator plan must specify environmentId, laptopEnvironmentId, sourceCheckout, and trustedSource.",
      ),
    };
  }

  return {
    ok: true,
    plan: {
      hosts,
      coordinator: {
        environmentId: coordinator.environmentId,
        laptopEnvironmentId: coordinator.laptopEnvironmentId,
        sourceCheckout: coordinator.sourceCheckout,
        trustedSource: coordinator.trustedSource.trim(),
      },
    },
  };
}

function validateTrustedCoordinatorBinding(input: {
  readonly bindingPath: string;
  readonly expectedCoordinatorId: string;
}): RefusalResult | undefined {
  const rawText = readRegularFileText(input.bindingPath);
  if (rawText === undefined) {
    return refuse(
      "trusted-coordinator-missing",
      `Verified trusted coordinator binding is missing at ${input.bindingPath}.`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return refuse(
      "trusted-coordinator-invalid",
      `Trusted coordinator binding at ${input.bindingPath} is not valid JSON.`,
    );
  }
  if (
    !isRecord(parsed) ||
    parsed.version !== 1 ||
    typeof parsed.coordinatorEnvironmentId !== "string" ||
    parsed.coordinatorEnvironmentId.trim() === "" ||
    typeof parsed.sessionId !== "string" ||
    parsed.sessionId.trim() === "" ||
    typeof parsed.maintenanceAuthorized !== "boolean"
  ) {
    return refuse(
      "trusted-coordinator-invalid",
      `Trusted coordinator binding at ${input.bindingPath} does not satisfy the Phase 4 session contract.`,
    );
  }
  if (parsed.coordinatorEnvironmentId !== input.expectedCoordinatorId) {
    return refuse(
      "coordinator-mismatch",
      `Trusted coordinator ${parsed.coordinatorEnvironmentId} does not match expected coordinator ${input.expectedCoordinatorId}.`,
    );
  }
  if (parsed.maintenanceAuthorized !== true) {
    return refuse(
      "maintenance-scope-missing",
      `Trusted coordinator binding for ${parsed.coordinatorEnvironmentId} does not authorize maintenance scope.`,
    );
  }
  return undefined;
}

async function writeTextIfChanged(filePath: string, content: string): Promise<void> {
  try {
    const existing = await NodeFSP.readFile(filePath, "utf8");
    if (existing === content) return;
  } catch {
    // Write fresh file below.
  }
  await replaceFileDurably(filePath, content);
}

/**
 * Repeatable, pre-validated bootstrap from direct-server (Vigilia) and Linux Electron (Desktop)
 * layouts into isolated stable update roots. Refuses cleanly before any write if any host,
 * path, package, identity, checkout, origin, or pairing check fails.
 */
export async function installStableEnvironment(input: {
  readonly root: string;
  readonly plan: StableInstallPlan;
}): Promise<StableInstallResult> {
  const rootCheck = validateIsolationRoot(input.root);
  if (!rootCheck.ok) return rootCheck.refusal;
  const realRoot = rootCheck.root;

  const vigiliaHosts = input.plan.hosts.filter((host) => host.role === "vigilia");
  const desktopHosts = input.plan.hosts.filter((host) => host.role === "desktop");
  if (vigiliaHosts.length !== 1 || desktopHosts.length !== 1 || input.plan.hosts.length !== 2) {
    return refuse(
      "ambiguous-host-roles",
      "Install plan must contain exactly one vigilia host and one desktop host.",
    );
  }
  const vigiliaHost = vigiliaHosts[0]!;
  const desktopHost = desktopHosts[0]!;

  if (vigiliaHost.environmentId === desktopHost.environmentId) {
    return refuse(
      "ambiguous-host-ownership",
      "Vigilia and desktop hosts must have distinct environment identities.",
    );
  }

  // Validate ALL paths and derived write targets beneath `realRoot` before touching anything.
  const resolvedHosts: Array<{
    readonly host: StableInstallHostPlan;
    readonly userHome: string;
    readonly baseDir: string;
    readonly packageDirectory: string;
    readonly stateDir: string;
    readonly unitPath?: string;
    readonly vigiliaEnvFile?: string;
    readonly launcherPath?: string;
  }> = [];

  for (const host of [vigiliaHost, desktopHost]) {
    const userHomeCheck = assertPathContainedInRoot(
      realRoot,
      host.userHome,
      `${host.role}.userHome`,
    );
    if (!userHomeCheck.ok) return userHomeCheck.refusal;
    const baseDirCheck = assertPathContainedInRoot(realRoot, host.baseDir, `${host.role}.baseDir`);
    if (!baseDirCheck.ok) return baseDirCheck.refusal;
    const pkgCheck = assertPathContainedInRoot(
      realRoot,
      host.packageDirectory,
      `${host.role}.packageDirectory`,
    );
    if (!pkgCheck.ok) return pkgCheck.refusal;

    const derivedCheck = assertDerivedHostPathsContained({
      realRoot,
      baseDir: baseDirCheck.resolved,
      labelPrefix: host.role,
    });
    if (!derivedCheck.ok) return derivedCheck.refusal;

    const stateDir = NodePath.join(baseDirCheck.resolved, "userdata");
    if (host.role === "vigilia") {
      const unitPath = NodePath.join(
        userHomeCheck.resolved,
        ".config",
        "systemd",
        "user",
        VIGILIA_STABLE_UNIT_NAME,
      );
      const vigiliaEnvFile = NodePath.join(baseDirCheck.resolved, "stable-updates", "vigilia.env");
      const unitCheck = assertPathContainedInRoot(realRoot, unitPath, "vigilia.unitPath");
      if (!unitCheck.ok) return unitCheck.refusal;
      const envCheck = assertPathContainedInRoot(realRoot, vigiliaEnvFile, "vigilia.envFile");
      if (!envCheck.ok) return envCheck.refusal;
      resolvedHosts.push({
        host,
        userHome: userHomeCheck.resolved,
        baseDir: baseDirCheck.resolved,
        packageDirectory: pkgCheck.resolved,
        stateDir,
        unitPath: unitCheck.resolved,
        vigiliaEnvFile: envCheck.resolved,
      });
    } else {
      const launcherPath = NodePath.join(userHomeCheck.resolved, LAPTOP_STABLE_LAUNCHER);
      const launcherCheck = assertPathContainedInRoot(realRoot, launcherPath, "desktop.launcher");
      if (!launcherCheck.ok) return launcherCheck.refusal;
      const bindingCheck = assertPathContainedInRoot(
        realRoot,
        trustedCoordinatorBindingPath(stateDir),
        "desktop.trustedCoordinatorBinding",
      );
      if (!bindingCheck.ok) return bindingCheck.refusal;
      resolvedHosts.push({
        host,
        userHome: userHomeCheck.resolved,
        baseDir: baseDirCheck.resolved,
        packageDirectory: pkgCheck.resolved,
        stateDir,
        launcherPath: launcherCheck.resolved,
      });
    }
  }

  const vigilia = resolvedHosts[0]!;
  const desktop = resolvedHosts[1]!;

  if (vigilia.userHome === desktop.userHome || vigilia.baseDir === desktop.baseDir) {
    return refuse(
      "ambiguous-host-ownership",
      "Vigilia and desktop hosts must not share userHome or baseDir.",
    );
  }

  // Validate source checkout and trusted origin.
  const checkoutCheck = assertPathContainedInRoot(
    realRoot,
    input.plan.coordinator.sourceCheckout,
    "coordinator.sourceCheckout",
  );
  if (!checkoutCheck.ok) return checkoutCheck.refusal;

  if (
    !NodeFS.existsSync(checkoutCheck.resolved) ||
    !NodeFS.statSync(checkoutCheck.resolved).isDirectory()
  ) {
    return refuse(
      "source-checkout-missing",
      `Coordinator source checkout does not exist at ${checkoutCheck.resolved}.`,
    );
  }
  const gitInfo = readGitOriginUrl(checkoutCheck.resolved);
  if (!gitInfo.isGitRepo) {
    return refuse(
      "source-checkout-missing",
      `Coordinator source checkout at ${checkoutCheck.resolved} is not a git repository.`,
    );
  }
  if (
    gitInfo.originUrl === undefined ||
    !isTrustedSourceOrigin(gitInfo.originUrl, input.plan.coordinator.trustedSource)
  ) {
    return refuse(
      "source-origin-mismatch",
      `Source checkout origin (${gitInfo.originUrl ?? "missing"}) does not match trusted source ${input.plan.coordinator.trustedSource}.`,
    );
  }

  // Validate coordinator identity and laptop pin.
  if (input.plan.coordinator.environmentId !== vigilia.host.environmentId) {
    return refuse(
      "coordinator-mismatch",
      `Coordinator environmentId (${input.plan.coordinator.environmentId}) does not match Vigilia host (${vigilia.host.environmentId}).`,
    );
  }
  if (input.plan.coordinator.laptopEnvironmentId !== desktop.host.environmentId) {
    return refuse(
      "laptop-pin-mismatch",
      `Pinned laptop environmentId (${input.plan.coordinator.laptopEnvironmentId}) does not match desktop host (${desktop.host.environmentId}).`,
    );
  }

  // Validate durable host identities (never invent environment-id).
  const vigiliaEnvIdRaw = readRegularFileText(stableUpdatePaths(vigilia.baseDir).environmentIdFile);
  if (vigiliaEnvIdRaw === undefined || vigiliaEnvIdRaw.trim() === "") {
    return refuse(
      "vigilia-identity-missing",
      `Vigilia durable environment-id is missing at ${stableUpdatePaths(vigilia.baseDir).environmentIdFile}.`,
    );
  }
  if (vigiliaEnvIdRaw.trim() !== vigilia.host.environmentId) {
    return refuse(
      "coordinator-mismatch",
      `Vigilia durable environment-id (${vigiliaEnvIdRaw.trim()}) does not match plan (${vigilia.host.environmentId}).`,
    );
  }

  const desktopEnvIdRaw = readRegularFileText(stableUpdatePaths(desktop.baseDir).environmentIdFile);
  if (desktopEnvIdRaw === undefined || desktopEnvIdRaw.trim() === "") {
    return refuse(
      "laptop-identity-missing",
      `Desktop durable environment-id is missing at ${stableUpdatePaths(desktop.baseDir).environmentIdFile}.`,
    );
  }
  if (desktopEnvIdRaw.trim() !== desktop.host.environmentId) {
    return refuse(
      "laptop-pin-mismatch",
      `Desktop durable environment-id (${desktopEnvIdRaw.trim()}) does not match pinned laptop (${desktop.host.environmentId}).`,
    );
  }

  // Validate desktop's Phase 4 trusted-coordinator.json binding (never invent or fabricate consent).
  const bindingRefusal = validateTrustedCoordinatorBinding({
    bindingPath: trustedCoordinatorBindingPath(desktop.stateDir),
    expectedCoordinatorId: input.plan.coordinator.environmentId,
  });
  if (bindingRefusal !== undefined) return bindingRefusal;

  // Verify both host packages completely using Phase 2 `verifyStablePackage` before any write.
  const verifiedPackages = new Map<StableUpdateHostRole, VerifiedStablePackage>();
  for (const resolved of resolvedHosts) {
    const pending = await findPendingStableUpdateAttempt(resolved.baseDir, resolved.host.role);
    if (pending !== undefined) {
      return refuse(
        "pending-update-in-progress",
        `Host ${resolved.host.environmentId} has pending stable update attempt ${pending.attemptId}.`,
      );
    }
    const verified = await verifyStablePackage({
      packageDirectory: resolved.packageDirectory,
      role: resolved.host.role,
      platform: resolved.host.platform ?? "linux",
      arch: resolved.host.arch ?? "x64",
    });
    if (!verified.ok) {
      return refuse(
        verified.reason,
        `Package verification failed for ${resolved.host.role} (${resolved.packageDirectory}): ${verified.reason}.`,
      );
    }
    verifiedPackages.set(resolved.host.role, verified.pkg);

    // Ensure the target revision directory itself is contained inside `realRoot`.
    const paths = stableUpdatePaths(resolved.baseDir);
    const targetRevDirCheck = assertPathContainedInRoot(
      realRoot,
      paths.revisionDir(verified.pkg.revision),
      `${resolved.host.role}.targetRevisionDir`,
    );
    if (!targetRevDirCheck.ok) return targetRevDirCheck.refusal;

    // P1-3: Treat any existing managed selection as authoritative. Refuse conflicting or
    // inconsistent managed revisions BEFORE mutating either host.
    const observedManaged = new Map<string, string>();
    const existingSelected = (await readSelectedRevisionFile(resolved.baseDir, "")).trim();
    if (existingSelected.length > 0) {
      if (!isValidRevision(existingSelected)) {
        return refuse(
          "conflicting-managed-revision",
          `Host ${resolved.host.role} has malformed selected-revision (${existingSelected}).`,
          { role: resolved.host.role, environmentId: resolved.host.environmentId },
        );
      }
      observedManaged.set("selected-revision", existingSelected);
    }

    if (NodeFS.existsSync(paths.currentLink)) {
      let currentTargetReal: string;
      try {
        currentTargetReal = NodeFS.realpathSync(paths.currentLink);
      } catch {
        return refuse(
          "conflicting-managed-revision",
          `Host ${resolved.host.role} has an unreadable current revision symlink.`,
          { role: resolved.host.role, environmentId: resolved.host.environmentId },
        );
      }
      const revisionsReal = NodeFS.existsSync(paths.revisionsDir)
        ? NodeFS.realpathSync(paths.revisionsDir)
        : NodePath.resolve(paths.revisionsDir);
      const currentRev = NodePath.basename(currentTargetReal);
      if (
        !isPathInsideDirectory(revisionsReal, currentTargetReal) ||
        NodePath.dirname(currentTargetReal) !== revisionsReal ||
        !isValidRevision(currentRev)
      ) {
        return refuse(
          "conflicting-managed-revision",
          `Host ${resolved.host.role} current link (${currentTargetReal}) does not point to a valid managed revision.`,
          { role: resolved.host.role, environmentId: resolved.host.environmentId },
        );
      }
      observedManaged.set("current", currentRev);
    }

    const existingRuntime = await readActiveRuntimeRecord(resolved.baseDir);
    if (existingRuntime !== undefined) {
      if (!isValidRevision(existingRuntime.revision)) {
        return refuse(
          "conflicting-managed-revision",
          `Host ${resolved.host.role} has malformed active-runtime.json revision (${existingRuntime.revision}).`,
          { role: resolved.host.role, environmentId: resolved.host.environmentId },
        );
      }
      observedManaged.set("active-runtime.json", existingRuntime.revision);
    }

    const distinctManagedRevisions = [...new Set(observedManaged.values())];
    if (distinctManagedRevisions.length > 1) {
      return refuse(
        "conflicting-managed-revision",
        `Host ${resolved.host.role} (${resolved.host.environmentId}) has inconsistent managed revision records (${JSON.stringify(Object.fromEntries(observedManaged))}).`,
        {
          role: resolved.host.role,
          environmentId: resolved.host.environmentId,
          observedManaged: Object.fromEntries(observedManaged),
          requestedRevision: verified.pkg.revision,
        },
      );
    }
    if (
      distinctManagedRevisions.length === 1 &&
      distinctManagedRevisions[0] !== verified.pkg.revision
    ) {
      return refuse(
        "conflicting-managed-revision",
        `Host ${resolved.host.role} (${resolved.host.environmentId}) already has active managed revision ${distinctManagedRevisions[0]}; refusing to select ${verified.pkg.revision}.`,
        {
          role: resolved.host.role,
          environmentId: resolved.host.environmentId,
          activeRevision: distinctManagedRevisions[0],
          requestedRevision: verified.pkg.revision,
        },
      );
    }
  }

  // All preflight checks passed on both hosts. Perform atomic, idempotent staging and launcher setup.
  const outcomes: Array<StableInstallHostOutcome> = [];

  for (const resolved of resolvedHosts) {
    const pkg = verifiedPackages.get(resolved.host.role)!;
    const paths = stableUpdatePaths(resolved.baseDir);
    const staged = await stageVerifiedPackage(resolved.baseDir, pkg);
    const revisionDir = await switchCurrentRevisionLink(
      resolved.baseDir,
      pkg.revision,
      staged.revisionDir,
    );
    const existingSelected = await readSelectedRevisionFile(resolved.baseDir, "");
    if (existingSelected !== pkg.revision) {
      await writeSelectedRevisionFile(resolved.baseDir, pkg.revision);
    }

    if (resolved.host.role === "vigilia") {
      const runtimeArgs =
        pkg.entrypoint === "t3" || pkg.entrypoint === "t3.exe" ? (["serve"] as const) : [];
      const existingRuntime = await readActiveRuntimeRecord(resolved.baseDir);
      const runtimeMatches =
        existingRuntime !== undefined &&
        existingRuntime.revision === pkg.revision &&
        existingRuntime.revisionDir === revisionDir &&
        existingRuntime.entrypointPath === staged.entrypointPath &&
        existingRuntime.sha256 === pkg.sha256 &&
        existingRuntime.command === staged.entrypointPath &&
        JSON.stringify(existingRuntime.args ?? []) === JSON.stringify(runtimeArgs) &&
        existingRuntime.packageVersion === pkg.version;
      if (!runtimeMatches) {
        await writeActiveRuntimeRecord(resolved.baseDir, {
          version: 1,
          revision: pkg.revision,
          revisionDir,
          entrypointPath: staged.entrypointPath,
          sha256: pkg.sha256,
          command: staged.entrypointPath,
          args: runtimeArgs,
          ...(pkg.version === undefined ? {} : { packageVersion: pkg.version }),
          updatedAt: new Date().toISOString(),
        });
      }

      // Preserve reference to any pre-existing direct binary for rollback without mutating it.
      const priorDirectBinary = NodePath.join(resolved.userHome, ".local", "bin", "t3");
      const rollbackBackupPath = NodePath.join(paths.root, "bootstrap-previous-runtime.json");
      if ((await pathExists(priorDirectBinary)) && !(await pathExists(rollbackBackupPath))) {
        await replaceFileDurably(
          rollbackBackupPath,
          `${JSON.stringify({ version: 1, previousExecutable: priorDirectBinary }, null, 2)}\n`,
        );
      }

      const vigiliaEnvBody = renderVigiliaEnvFile({
        sourceCheckout: checkoutCheck.resolved,
        trustedSource: input.plan.coordinator.trustedSource,
        laptopEnvironmentId: input.plan.coordinator.laptopEnvironmentId,
      });
      await writeTextIfChanged(resolved.vigiliaEnvFile!, vigiliaEnvBody);

      const unitBody = renderVigiliaSystemdUnit({
        userHome: resolved.userHome,
        baseDir: resolved.baseDir,
        currentLink: paths.currentLink,
        entrypoint: pkg.entrypoint,
        vigiliaEnvFile: resolved.vigiliaEnvFile!,
        sourceCheckout: checkoutCheck.resolved,
        trustedSource: input.plan.coordinator.trustedSource,
      });
      await writeTextIfChanged(resolved.unitPath!, unitBody);

      outcomes.push({
        role: "vigilia",
        environmentId: resolved.host.environmentId,
        baseDir: resolved.baseDir,
        revision: pkg.revision,
        packageId: pkg.packageId,
        currentLink: paths.currentLink,
        entrypointPath: staged.entrypointPath,
        unitPath: resolved.unitPath!,
        vigiliaEnvFile: resolved.vigiliaEnvFile!,
        ...(NodeFS.existsSync(rollbackBackupPath) ? { rollbackBackupPath } : {}),
      });
    } else {
      // Preserve pre-bootstrap launcher once for rollback without polluting ~/.local/bin.
      const rollbackBackupPath = NodePath.join(paths.root, "bootstrap-previous-launcher.sh");
      if ((await pathExists(resolved.launcherPath!)) && !(await pathExists(rollbackBackupPath))) {
        const previousBody = await NodeFSP.readFile(resolved.launcherPath!, "utf8");
        if (!previousBody.includes(DESKTOP_LAUNCHER_MARKER)) {
          await writeExecutableDurably(rollbackBackupPath, previousBody, 0o700);
        }
      }

      const launcherBody = renderDesktopStableLauncher({
        baseDir: resolved.baseDir,
        currentLink: paths.currentLink,
      });
      const existingLauncher = await NodeFSP.readFile(resolved.launcherPath!, "utf8").catch(
        () => undefined,
      );
      if (existingLauncher !== launcherBody) {
        await writeExecutableDurably(resolved.launcherPath!, launcherBody, 0o700);
      }

      outcomes.push({
        role: "desktop",
        environmentId: resolved.host.environmentId,
        baseDir: resolved.baseDir,
        revision: pkg.revision,
        packageId: pkg.packageId,
        currentLink: paths.currentLink,
        entrypointPath: staged.entrypointPath,
        launcherPath: resolved.launcherPath!,
        ...(NodeFS.existsSync(rollbackBackupPath) ? { rollbackBackupPath } : {}),
      });
    }
  }

  return {
    status: "installed",
    root: realRoot,
    coordinator: {
      environmentId: input.plan.coordinator.environmentId,
      laptopEnvironmentId: input.plan.coordinator.laptopEnvironmentId,
      sourceCheckout: checkoutCheck.resolved,
      trustedSource: input.plan.coordinator.trustedSource,
    },
    hosts: outcomes,
  };
}

export async function runInstallCli(argv: ReadonlyArray<string>): Promise<{
  readonly exitCode: number;
  readonly payload: StableInstallResult;
}> {
  const { flags } = parseFlagArgs(argv);
  const rawRoot = readStringFlag(flags, "root");
  const rootCheck = validateIsolationRoot(rawRoot);
  if (!rootCheck.ok) {
    return { exitCode: 1, payload: rootCheck.refusal };
  }
  const rawPlan = readStringFlag(flags, "plan");
  if (rawPlan === undefined) {
    return {
      exitCode: 1,
      payload: refuse("missing-plan", "Install command requires --plan <path>."),
    };
  }
  const planPathCheck = assertPathContainedInRoot(rootCheck.root, rawPlan, "plan");
  if (!planPathCheck.ok) {
    return { exitCode: 1, payload: planPathCheck.refusal };
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(await NodeFSP.readFile(planPathCheck.resolved, "utf8"));
  } catch (cause) {
    return {
      exitCode: 1,
      payload: refuse(
        "invalid-plan",
        `Failed to read install plan at ${planPathCheck.resolved}: ${cause instanceof Error ? cause.message : String(cause)}`,
      ),
    };
  }
  const parsedPlan = parsePlan(parsedJson);
  if (!parsedPlan.ok) {
    return { exitCode: 1, payload: parsedPlan.refusal };
  }
  const result = await installStableEnvironment({
    root: rootCheck.root,
    plan: parsedPlan.plan,
  });
  return {
    exitCode: result.status === "installed" ? 0 : 1,
    payload: result,
  };
}

if (
  process.argv[1] !== undefined &&
  NodePath.resolve(process.argv[1]) === NodePath.resolve(NodeURL.fileURLToPath(import.meta.url))
) {
  void runInstallCli(process.argv.slice(2)).then(
    ({ exitCode, payload }) => {
      process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
      process.exitCode = exitCode;
    },
    (cause: unknown) => {
      const payload = refuse(
        "unexpected-error",
        cause instanceof Error ? cause.message : String(cause),
      );
      process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
      process.exitCode = 1;
    },
  );
}
