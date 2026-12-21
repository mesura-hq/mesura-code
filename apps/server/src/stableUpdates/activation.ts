// oxlint-disable effecttsgo/node-builtin-import -- Standalone Vigilia stable-update entry point runs outside Effect.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import {
  findPendingStableUpdateAttempt,
  readActiveRuntimeRecord,
  readSelectedRevisionFile,
  runStableUpdateMachine,
  stableUpdatePaths,
  verifyActiveStableUpdateLaunchBypass,
  verifyStablePackage,
  verifyStagedArtifact,
  type StableUpdateAction,
  type StableUpdateHost,
  type StableUpdateLaunchSpec,
  type StableUpdateOutcome,
  type StableUpdatePreflightEvidence,
  type VerifiedProcessIdentity,
} from "@t3tools/shared/stableUpdateInstaller";
import { pathExists } from "@t3tools/shared/stableUpdateSnapshot";

import { createVigiliaStableUpdateHost, type VigiliaStableUpdateHostOptions } from "./installer.ts";
import { STABLE_LAUNCHER_OWNED_FLAG } from "./vigiliaLauncherCutover.ts";

export interface VigiliaStableUpdateInput {
  readonly role?: "vigilia";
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
  readonly preflightEvidence?: StableUpdatePreflightEvidence;
  readonly preflightMaxAgeMs?: number;
  readonly preflightNowMs?: number;
  readonly previousOwner?: VerifiedProcessIdentity;
  readonly handoffCoordinated?: boolean;
  readonly launcherOwned?: boolean;
  readonly trialCommand?: string;
  readonly trialArgs?: ReadonlyArray<string>;
  readonly trialEnv?: Readonly<NodeJS.ProcessEnv>;
  readonly replaceEnv?: boolean;
  readonly trialTimeoutMs?: number;
  readonly activeCommand?: string;
  readonly activeArgs?: ReadonlyArray<string>;
  readonly activeEnv?: Readonly<NodeJS.ProcessEnv>;
  readonly activeReadyTimeoutMs?: number;
  readonly previousActiveCommand?: string;
  readonly previousActiveArgs?: ReadonlyArray<string>;
  readonly onStartActive?: VigiliaStableUpdateHostOptions["onStartActive"];
  readonly onRecoverInventory?: VigiliaStableUpdateHostOptions["onRecoverInventory"];
  readonly host?: Partial<StableUpdateHost>;
}

/** Node-callable entry point for Vigilia local stable activation, rollback, recovery, and thread retry. */
export async function runStableUpdate(
  input: VigiliaStableUpdateInput,
): Promise<StableUpdateOutcome> {
  const realHost = createVigiliaStableUpdateHost({
    baseDir: input.baseDir,
    attemptId: input.attemptId,
    ...(input.databasePaths === undefined ? {} : { databasePaths: input.databasePaths }),
    ...(input.environmentId === undefined ? {} : { environmentId: input.environmentId }),
    ...(input.phase1UpdateId === undefined ? {} : { phase1UpdateId: input.phase1UpdateId }),
    ...(input.preflightEvidence === undefined
      ? {}
      : { preflightEvidence: input.preflightEvidence }),
    ...(input.preflightMaxAgeMs === undefined
      ? {}
      : { preflightMaxAgeMs: input.preflightMaxAgeMs }),
    ...(input.preflightNowMs === undefined ? {} : { preflightNowMs: input.preflightNowMs }),
    ...(input.previousOwner === undefined ? {} : { previousOwner: input.previousOwner }),
    ...(input.handoffCoordinated === undefined
      ? {}
      : { handoffCoordinated: input.handoffCoordinated }),
    ...(input.launcherOwned === undefined ? {} : { launcherOwned: input.launcherOwned }),
    ...(input.trialCommand === undefined ? {} : { trialCommand: input.trialCommand }),
    ...(input.trialArgs === undefined ? {} : { trialArgs: input.trialArgs }),
    ...(input.trialEnv === undefined ? {} : { trialEnv: input.trialEnv }),
    ...(input.replaceEnv === true ? { replaceEnv: true } : {}),
    ...(input.trialTimeoutMs === undefined ? {} : { trialTimeoutMs: input.trialTimeoutMs }),
    ...(input.activeCommand === undefined ? {} : { activeCommand: input.activeCommand }),
    ...(input.activeArgs === undefined ? {} : { activeArgs: input.activeArgs }),
    ...(input.activeEnv === undefined ? {} : { activeEnv: input.activeEnv }),
    ...(input.activeReadyTimeoutMs === undefined
      ? {}
      : { activeReadyTimeoutMs: input.activeReadyTimeoutMs }),
    ...(input.previousActiveCommand === undefined
      ? {}
      : { previousActiveCommand: input.previousActiveCommand }),
    ...(input.previousActiveArgs === undefined
      ? {}
      : { previousActiveArgs: input.previousActiveArgs }),
    ...(input.onStartActive === undefined ? {} : { onStartActive: input.onStartActive }),
    ...(input.onRecoverInventory === undefined
      ? {}
      : { onRecoverInventory: input.onRecoverInventory }),
  });

  const host: StableUpdateHost = {
    selectedRevision: input.host?.selectedRevision ?? realHost.selectedRevision,
    ...(input.host?.installedVersion !== undefined
      ? { installedVersion: input.host.installedVersion }
      : realHost.installedVersion !== undefined
        ? { installedVersion: realHost.installedVersion }
        : {}),
    availableBytes: input.host?.availableBytes ?? realHost.availableBytes,
    checkMigration: input.host?.checkMigration ?? realHost.checkMigration,
    inspectWork: input.host?.inspectWork ?? realHost.inspectWork,
    stopPrevious: input.host?.stopPrevious ?? realHost.stopPrevious,
    cloneFile: input.host?.cloneFile ?? realHost.cloneFile,
    startTrial: input.host?.startTrial ?? realHost.startTrial,
    startActive: input.host?.startActive ?? realHost.startActive,
    recoverInventory: input.host?.recoverInventory ?? realHost.recoverInventory,
  };

  const launchSpec: StableUpdateLaunchSpec = {
    ...(input.trialCommand === undefined ? {} : { trialCommand: input.trialCommand }),
    ...(input.trialArgs === undefined ? {} : { trialArgs: input.trialArgs }),
    ...(input.activeCommand === undefined ? {} : { activeCommand: input.activeCommand }),
    ...(input.activeArgs === undefined ? {} : { activeArgs: input.activeArgs }),
    ...(input.previousActiveCommand === undefined
      ? {}
      : { previousActiveCommand: input.previousActiveCommand }),
    ...(input.previousActiveArgs === undefined
      ? {}
      : { previousActiveArgs: input.previousActiveArgs }),
    ...(input.environmentId === undefined ? {} : { environmentId: input.environmentId }),
    ...(input.phase1UpdateId === undefined ? {} : { phase1UpdateId: input.phase1UpdateId }),
  };

  return runStableUpdateMachine({
    role: "vigilia",
    action: input.action,
    attemptId: input.attemptId,
    baseDir: input.baseDir,
    ...(input.packageDirectory === undefined ? {} : { packageDirectory: input.packageDirectory }),
    ...(input.databasePaths === undefined ? {} : { databasePaths: input.databasePaths }),
    ...(input.threadId === undefined ? {} : { threadId: input.threadId }),
    ...(input.originalRunId === undefined ? {} : { originalRunId: input.originalRunId }),
    ...(input.platform === undefined ? {} : { platform: input.platform }),
    ...(input.arch === undefined ? {} : { arch: input.arch }),
    ...(input.environmentId === undefined ? {} : { environmentId: input.environmentId }),
    ...(input.phase1UpdateId === undefined ? {} : { phase1UpdateId: input.phase1UpdateId }),
    ...(input.previousOwner === undefined ? {} : { previousOwner: input.previousOwner }),
    ...(input.handoffCoordinated === undefined
      ? {}
      : { handoffCoordinated: input.handoffCoordinated }),
    ...(input.launcherOwned === true ? { keepIpcConnected: true } : {}),
    launchSpec,
    host,
  });
}

/**
 * Recovers an interrupted Vigilia stable-update attempt or incomplete restore on startup.
 * Throws if an incomplete restore or dangling active pointer cannot be recovered so an ordinary
 * server never boots past an incomplete restore.
 */
export async function recoverPendingVigiliaStableUpdate(
  baseDir: string,
  host?: Partial<StableUpdateHost>,
  options?: {
    readonly env?: Readonly<NodeJS.ProcessEnv>;
    readonly onStartActive?: VigiliaStableUpdateHostOptions["onStartActive"];
  },
): Promise<StableUpdateOutcome | undefined> {
  const pending = await findPendingStableUpdateAttempt(baseDir, "vigilia");
  if (pending === undefined) return undefined;
  if (
    await verifyActiveStableUpdateLaunchBypass({
      baseDir,
      role: "vigilia",
      ...(options?.env === undefined ? {} : { env: options.env }),
    })
  ) {
    return undefined;
  }
  if (pending.state === undefined) {
    throw new Error(
      `Incomplete Vigilia stable-update state for attempt ${pending.attemptId} (restoreMarker=${String(pending.hasRestoreMarker)}); refusing to start ordinary server.`,
    );
  }
  const { state } = pending;
  const outcome = await runStableUpdate({
    role: "vigilia",
    action: "recover",
    attemptId: state.attemptId,
    baseDir,
    packageDirectory: state.packageDirectory,
    databasePaths: state.databasePaths,
    ...(state.environmentId === undefined ? {} : { environmentId: state.environmentId }),
    ...(state.phase1UpdateId === undefined ? {} : { phase1UpdateId: state.phase1UpdateId }),
    ...(state.previousOwner === undefined ? {} : { previousOwner: state.previousOwner }),
    ...(state.launchSpec?.activeCommand === undefined
      ? {}
      : { activeCommand: state.launchSpec.activeCommand }),
    ...(state.launchSpec?.activeArgs === undefined
      ? {}
      : { activeArgs: state.launchSpec.activeArgs }),
    ...(state.launchSpec?.previousActiveCommand === undefined
      ? {}
      : { previousActiveCommand: state.launchSpec.previousActiveCommand }),
    ...(state.launchSpec?.previousActiveArgs === undefined
      ? {}
      : { previousActiveArgs: state.launchSpec.previousActiveArgs }),
    ...(host === undefined ? {} : { host }),
    ...(options?.onStartActive === undefined ? {} : { onStartActive: options.onStartActive }),
  });
  if (outcome.status === "refused") {
    throw new Error(
      `Pending Vigilia stable-update attempt ${state.attemptId} could not be recovered (${outcome.reason ?? "refused"}); refusing to start ordinary server.`,
    );
  }
  return outcome;
}

/**
 * Resolves the confirmed durable Vigilia stable runtime selection (`selected-revision` +
 * `active-runtime.json` / `current` symlink) so the managed service launcher restarts the
 * confirmed revision instead of a superseded `service-state.json` version.
 */
export async function resolveVigiliaStableActiveSpawn(baseDir: string): Promise<
  | {
      readonly revision: string;
      readonly command: string;
      readonly args: ReadonlyArray<string>;
    }
  | undefined
> {
  const selected = await readSelectedRevisionFile(baseDir, "");
  if (!/^[0-9a-f]{40}$/.test(selected)) return undefined;

  const record = await readActiveRuntimeRecord(baseDir);
  if (record !== undefined && record.revision === selected && (await pathExists(record.command))) {
    const manifestPath = NodePath.join(record.revisionDir, "manifest.json");
    if (await pathExists(manifestPath)) {
      const verified = await verifyStablePackage({
        packageDirectory: record.revisionDir,
        role: "vigilia",
        // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone launcher has no Effect runtime.
        platform: process.platform,
        // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone launcher has no Effect runtime.
        arch: process.arch,
      });
      if (
        verified.ok &&
        verified.pkg.revision === selected &&
        verified.pkg.sha256 === record.sha256
      ) {
        return {
          revision: selected,
          command: record.command,
          args: record.args ?? [],
        };
      }
    } else {
      await verifyStagedArtifact({
        revision: record.revision,
        revisionDir: record.revisionDir,
        entrypoint: NodePath.relative(record.revisionDir, record.entrypointPath),
        entrypointPath: record.entrypointPath,
        sha256: record.sha256,
        packageId: `vigilia:${record.revision}:${record.sha256.slice(0, 12)}`,
      });
      return {
        revision: selected,
        command: record.command,
        args: record.args ?? [],
      };
    }
  }

  const paths = stableUpdatePaths(baseDir);
  let revDir: string | undefined;
  try {
    const linkTarget = await NodeFSP.readlink(paths.currentLink);
    const resolved = NodePath.resolve(NodePath.dirname(paths.currentLink), linkTarget);
    if (await pathExists(resolved)) revDir = resolved;
  } catch {
    // Fall back to direct revisions/<selected> directory.
  }
  revDir ??= paths.revisionDir(selected);
  if (!(await pathExists(revDir))) return undefined;

  const verified = await verifyStablePackage({
    packageDirectory: revDir,
    role: "vigilia",
    // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone launcher has no Effect runtime.
    platform: process.platform,
    // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone launcher has no Effect runtime.
    arch: process.arch,
  });
  if (!verified.ok || verified.pkg.revision !== selected) return undefined;
  return {
    revision: selected,
    command: verified.pkg.entrypointPath,
    args: [],
  };
}

export async function runStableUpdateCli(
  args: ReadonlyArray<string>,
): Promise<StableUpdateOutcome> {
  const launcherOwned = args.includes(STABLE_LAUNCHER_OWNED_FLAG);
  const flagIndex = args.indexOf("--request-file");
  const requestPath = flagIndex === -1 ? args[0] : args[flagIndex + 1];
  if (requestPath === undefined) {
    throw new Error("Missing stable-update request file path.");
  }
  const raw = await NodeFSP.readFile(requestPath, "utf8");
  const parsed = JSON.parse(raw) as VigiliaStableUpdateInput;
  return runStableUpdate({
    ...parsed,
    ...(launcherOwned ? { launcherOwned: true } : {}),
  });
}

if (
  process.argv[1] !== undefined &&
  NodePath.resolve(process.argv[1]) === NodePath.resolve(NodeURL.fileURLToPath(import.meta.url))
) {
  void runStableUpdateCli(process.argv.slice(2)).then(
    (outcome) => {
      process.stdout.write(`${JSON.stringify(outcome)}\n`);
    },
    (cause: unknown) => {
      process.stderr.write(`${cause instanceof Error ? cause.message : String(cause)}\n`);
      process.exitCode = 1;
    },
  );
}
