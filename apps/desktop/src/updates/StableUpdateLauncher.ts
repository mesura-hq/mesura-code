// oxlint-disable effecttsgo/node-builtin-import -- Standalone Linux desktop update launcher runs in plain Node without Electron or Effect.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import {
  checkSqliteMigrationReadiness,
  confirmVerifiedProcessExited,
  defaultCloneFile,
  defaultDatabasePaths,
  findPendingStableUpdateAttempt,
  inspectLocalWorkEvidence,
  isServerOwnerLockHeld,
  readAvailableBytes,
  readInstalledStableVersion,
  readSelectedRevisionFile,
  recoverInventoryViaRunningServer,
  resolveExternalDesktopInstallArtifactPath,
  runStableUpdateMachine,
  runTrialCandidateProcess,
  STABLE_UPDATE_ACTIVE_CONTEXT_ENV,
  STABLE_UPDATE_TRIAL_CONTEXT_ENV,
  stageVerifiedPackage,
  stableUpdatePaths,
  startAndVerifyActiveProcess,
  stopVerifiedServerOwner,
  switchCurrentRevisionLink,
  verifyActiveStableUpdateLaunchBypass,
  verifyStagedArtifact,
  writeSelectedRevisionFile,
  type StableUpdateAction,
  type StableUpdateHost,
  type StableUpdateLaunchSpec,
  type StableUpdateOutcome,
  type StableUpdatePreflightEvidence,
  type VerifiedProcessIdentity,
  type VerifiedStablePackage,
} from "@t3tools/shared/stableUpdateInstaller";
import {
  pathExists,
  sha256File,
  syncDirectory,
  syncFile,
} from "@t3tools/shared/stableUpdateSnapshot";

import packageJson from "../../package.json" with { type: "json" };

export const MESURA_DESKTOP_TRIAL_FLAG = "--mesura-stable-update-trial" as const;

export interface LinuxDesktopStableUpdateHostOptions {
  readonly baseDir: string;
  readonly attemptId: string;
  readonly databasePaths?: ReadonlyArray<string>;
  readonly installArtifactPath?: string;
  readonly environmentId?: string;
  readonly phase1UpdateId?: string;
  readonly preflightEvidence?: StableUpdatePreflightEvidence;
  readonly preflightMaxAgeMs?: number;
  readonly preflightNowMs?: number;
  readonly previousOwner?: VerifiedProcessIdentity;
  readonly previousAppOwner?: VerifiedProcessIdentity;
  readonly installedVersion?: string;
  readonly handoffCoordinated?: boolean;
  readonly skipSqlitePhase1Check?: boolean;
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
  readonly onStartActive?: (input: {
    readonly revision: string;
    readonly revisionDir: string;
    readonly mode: "target" | "rollback";
    readonly installArtifactPath?: string;
    readonly pkg?: VerifiedStablePackage;
  }) => Promise<void>;
  readonly onRecoverInventory?: (input: {
    readonly revision: string;
    readonly attemptId: string;
    readonly threadId?: string;
    readonly originalRunId?: string;
  }) => Promise<void>;
}

async function copyFileDurably(source: string, destination: string): Promise<void> {
  const dir = NodePath.dirname(destination);
  await NodeFSP.mkdir(dir, { recursive: true, mode: 0o700 });
  const tempPath = NodePath.join(
    dir,
    `.${NodePath.basename(destination)}.${process.pid}.${NodeCrypto.randomUUID()}.tmp`,
  );
  try {
    await NodeFSP.copyFile(source, tempPath);
    const sourceStat = await NodeFSP.stat(source);
    await NodeFSP.chmod(tempPath, sourceStat.mode & 0o777);
    await syncFile(tempPath);
    await NodeFSP.rename(tempPath, destination);
    await syncDirectory(dir);
  } finally {
    await NodeFSP.rm(tempPath, { force: true }).catch(() => undefined);
  }
}

/** Builds the real local Linux desktop host operations used when no test double overrides them. */
export function createLinuxDesktopStableUpdateHost(
  options: LinuxDesktopStableUpdateHostOptions,
): StableUpdateHost {
  const databasePaths = options.databasePaths ?? defaultDatabasePaths(options.baseDir);
  const paths = stableUpdatePaths(options.baseDir, options.attemptId);
  const externalInstallArtifactPath = resolveExternalDesktopInstallArtifactPath(
    options.baseDir,
    options.installArtifactPath,
  );

  return {
    selectedRevision: () => readSelectedRevisionFile(options.baseDir),
    installedVersion: () =>
      readInstalledStableVersion(options.baseDir, options.installedVersion ?? packageJson.version),
    availableBytes: async () => {
      const stateFree = await readAvailableBytes(paths.root);
      if (externalInstallArtifactPath === undefined) return stateFree;
      const artifactFree = await readAvailableBytes(NodePath.dirname(externalInstallArtifactPath));
      return Math.min(stateFree, artifactFree);
    },
    checkMigration: (pkg) => checkSqliteMigrationReadiness(databasePaths, pkg),
    inspectWork: (pkg) =>
      inspectLocalWorkEvidence({
        baseDir: options.baseDir,
        databasePaths,
        attemptId: options.attemptId,
        ...(options.phase1UpdateId === undefined ? {} : { phase1UpdateId: options.phase1UpdateId }),
        ...(options.environmentId === undefined ? {} : { environmentId: options.environmentId }),
        ...(pkg === undefined ? {} : { pkg }),
        ...(options.preflightEvidence === undefined
          ? {}
          : { preflightEvidence: options.preflightEvidence }),
        ...(options.preflightMaxAgeMs === undefined
          ? {}
          : { preflightMaxAgeMs: options.preflightMaxAgeMs }),
        ...(options.preflightNowMs === undefined ? {} : { preflightNowMs: options.preflightNowMs }),
        ...(options.previousOwner === undefined ? {} : { previousOwner: options.previousOwner }),
        ...(options.handoffCoordinated === true ? { allowDrainingCleanAttempt: true } : {}),
        ...(options.skipSqlitePhase1Check === true ? { skipSqlitePhase1Check: true } : {}),
      }),
    stopPrevious: async () => {
      await stopVerifiedServerOwner({
        baseDir: options.baseDir,
        ...(options.previousOwner === undefined ? {} : { expectedOwner: options.previousOwner }),
      });
      if (options.previousAppOwner !== undefined) {
        await confirmVerifiedProcessExited({ target: options.previousAppOwner });
      }
    },
    cloneFile: (source, destination) => defaultCloneFile(source, destination),
    startTrial: async (pkg, callbacks) => {
      const fromRevision = await readSelectedRevisionFile(options.baseDir);
      const staged = await stageVerifiedPackage(options.baseDir, pkg);
      const args =
        options.trialArgs !== undefined
          ? options.trialArgs
          : options.trialCommand === undefined && pkg.artifactKind === "linux-appimage"
            ? [MESURA_DESKTOP_TRIAL_FLAG]
            : undefined;
      await runTrialCandidateProcess({
        command: options.trialCommand ?? staged.entrypointPath,
        ...(args === undefined ? {} : { args }),
        baseDir: options.baseDir,
        attemptId: options.attemptId,
        revision: pkg.revision,
        fromRevision,
        role: "desktop",
        ...(options.trialEnv === undefined ? {} : { env: options.trialEnv }),
        ...(options.replaceEnv === true ? { replaceEnv: true } : {}),
        ...(options.trialTimeoutMs === undefined ? {} : { timeoutMs: options.trialTimeoutMs }),
        ...(callbacks?.onSpawned === undefined ? {} : { onSpawned: callbacks.onSpawned }),
      });
    },
    startActive: async (revision, pkg, context) => {
      const installArtifactPath = resolveExternalDesktopInstallArtifactPath(
        options.baseDir,
        externalInstallArtifactPath ?? context?.state.launchSpec?.installArtifactPath,
      );
      const mode =
        context?.mode ??
        (pkg !== undefined || revision === context?.state.targetRevision ? "target" : "rollback");
      const attemptBackup = NodePath.join(paths.attemptDir!, "previous-artifact");

      if (mode === "target") {
        if (options.onStartActive === undefined && isServerOwnerLockHeld(options.baseDir)) {
          throw new Error(
            `Refusing to install or launch desktop revision ${revision} over an active runtime holding ${paths.serverOwnerLockFile}.`,
          );
        }
        // Post-confirmation / target activation ALWAYS uses the immutable staged target with
        // digest verification — never falls back to previous bytes when packageDirectory is absent.
        const staged =
          context?.state.stagedTarget !== undefined
            ? {
                ...(await verifyStagedArtifact(context.state.stagedTarget)),
                sha256: context.state.stagedTarget.sha256,
              }
            : pkg !== undefined
              ? await stageVerifiedPackage(options.baseDir, pkg)
              : undefined;
        if (staged === undefined) {
          throw new Error(
            `Cannot activate desktop revision ${revision}: immutable staged target metadata is missing.`,
          );
        }

        if (installArtifactPath !== undefined) {
          const previousBackup = `${installArtifactPath}.prev`;
          if ((await pathExists(installArtifactPath)) && !(await pathExists(attemptBackup))) {
            const currentDigest = await sha256File(installArtifactPath);
            if (currentDigest.sha256 !== staged.sha256) {
              await copyFileDurably(installArtifactPath, attemptBackup);
              await copyFileDurably(attemptBackup, previousBackup);
            }
          }
          await copyFileDurably(staged.entrypointPath, installArtifactPath);

          // Never report committed if installed bytes differ from the confirmed target digest.
          const installedDigest = await sha256File(installArtifactPath);
          if (installedDigest.sha256 !== staged.sha256) {
            throw new Error(
              `Installed desktop artifact checksum mismatch at ${installArtifactPath}: expected ${staged.sha256}, got ${installedDigest.sha256}.`,
            );
          }
        }

        const revisionDir = await switchCurrentRevisionLink(
          options.baseDir,
          revision,
          staged.revisionDir,
        );
        await writeSelectedRevisionFile(options.baseDir, revision);

        const currentLinkTarget = await NodeFSP.readlink(paths.currentLink);
        const selected = await readSelectedRevisionFile(options.baseDir);
        if (currentLinkTarget !== revisionDir || selected !== revision) {
          throw new Error(
            `Desktop activation verification failed for ${revision}: link=${currentLinkTarget}, selected=${selected}.`,
          );
        }

        if (options.onStartActive !== undefined) {
          await options.onStartActive({
            revision,
            revisionDir,
            mode,
            ...(installArtifactPath === undefined ? {} : { installArtifactPath }),
            ...(pkg === undefined ? {} : { pkg }),
          });
          return;
        }

        const command =
          options.activeCommand ??
          context?.state.launchSpec?.activeCommand ??
          installArtifactPath ??
          staged.entrypointPath;
        const args = options.activeArgs ?? context?.state.launchSpec?.activeArgs;
        await startAndVerifyActiveProcess({
          command,
          ...(args === undefined ? {} : { args }),
          baseDir: options.baseDir,
          attemptId: options.attemptId,
          revision,
          role: "desktop",
          mode: "target",
          ...((options.activeEnv ?? options.trialEnv)
            ? { env: options.activeEnv ?? options.trialEnv }
            : {}),
          ...(options.replaceEnv === true ? { replaceEnv: true } : {}),
          ...(options.activeReadyTimeoutMs === undefined
            ? {}
            : { timeoutMs: options.activeReadyTimeoutMs }),
        });
        return;
      }

      // Rollback mode (strictly pre-confirmation): restore previous artifact if replaced and boot it.
      if (options.onStartActive === undefined && isServerOwnerLockHeld(options.baseDir)) {
        throw new Error(
          `Refusing to restore or launch desktop rollback revision ${revision} over an active runtime holding ${paths.serverOwnerLockFile}.`,
        );
      }
      if (installArtifactPath !== undefined && (await pathExists(attemptBackup))) {
        await copyFileDurably(attemptBackup, installArtifactPath);
      }

      const prevDir = context?.state.previousTarget?.revisionDir ?? paths.revisionDir(revision);
      let revisionDir = prevDir;
      if (await pathExists(prevDir)) {
        revisionDir = await switchCurrentRevisionLink(options.baseDir, revision, prevDir);
      }
      await writeSelectedRevisionFile(options.baseDir, revision);

      if (options.onStartActive !== undefined) {
        await options.onStartActive({
          revision,
          revisionDir,
          mode,
          ...(installArtifactPath === undefined ? {} : { installArtifactPath }),
        });
        return;
      }

      const prevCommand =
        options.previousActiveCommand ??
        context?.state.launchSpec?.previousActiveCommand ??
        installArtifactPath ??
        context?.state.previousTarget?.entrypointPath;
      if (prevCommand === undefined || !(await pathExists(prevCommand))) {
        throw new Error(
          `Cannot complete desktop rollback to ${revision}: previous active artifact is missing or unreachable.`,
        );
      }
      const prevArgs = options.previousActiveArgs ?? context?.state.launchSpec?.previousActiveArgs;
      await startAndVerifyActiveProcess({
        command: prevCommand,
        ...(prevArgs === undefined ? {} : { args: prevArgs }),
        baseDir: options.baseDir,
        attemptId: options.attemptId,
        revision,
        role: "desktop",
        mode: "rollback",
        ...((options.activeEnv ?? options.trialEnv)
          ? { env: options.activeEnv ?? options.trialEnv }
          : {}),
        ...(options.replaceEnv === true ? { replaceEnv: true } : {}),
        ...(options.activeReadyTimeoutMs === undefined
          ? {}
          : { timeoutMs: options.activeReadyTimeoutMs }),
      });
    },
    recoverInventory: async (revision, threadId, context) => {
      if (options.onRecoverInventory !== undefined) {
        await options.onRecoverInventory({
          revision,
          attemptId: options.attemptId,
          ...(threadId === undefined ? {} : { threadId }),
          ...(context?.originalRunId === undefined ? {} : { originalRunId: context.originalRunId }),
        });
        return;
      }
      const phase1UpdateId =
        options.phase1UpdateId ?? context?.state.phase1UpdateId ?? options.attemptId;
      const environmentId = options.environmentId ?? context?.state.environmentId;
      await recoverInventoryViaRunningServer({
        baseDir: options.baseDir,
        attemptId: options.attemptId,
        phase1UpdateId,
        ...(environmentId === undefined ? {} : { environmentId }),
        revision,
        databasePaths,
        ...(threadId === undefined ? {} : { threadId }),
        ...(context?.originalRunId === undefined ? {} : { originalRunId: context.originalRunId }),
      });
    },
  };
}

export interface DesktopStableUpdateInput {
  readonly role?: "desktop";
  readonly action: StableUpdateAction;
  readonly attemptId: string;
  readonly baseDir: string;
  readonly packageDirectory?: string;
  readonly databasePaths?: ReadonlyArray<string>;
  readonly installArtifactPath?: string;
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
  readonly previousAppOwner?: VerifiedProcessIdentity;
  readonly installedVersion?: string;
  readonly handoffCoordinated?: boolean;
  readonly skipSqlitePhase1Check?: boolean;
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
  readonly onStartActive?: LinuxDesktopStableUpdateHostOptions["onStartActive"];
  readonly onRecoverInventory?: LinuxDesktopStableUpdateHostOptions["onRecoverInventory"];
  readonly host?: Partial<StableUpdateHost>;
}

/** Node-callable entry point for Linux desktop local stable activation, rollback, recovery, and thread retry. */
export async function runStableUpdate(
  input: DesktopStableUpdateInput,
): Promise<StableUpdateOutcome> {
  const realHost = createLinuxDesktopStableUpdateHost({
    baseDir: input.baseDir,
    attemptId: input.attemptId,
    ...(input.databasePaths === undefined ? {} : { databasePaths: input.databasePaths }),
    ...(input.installArtifactPath === undefined
      ? {}
      : { installArtifactPath: input.installArtifactPath }),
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
    ...(input.previousAppOwner === undefined ? {} : { previousAppOwner: input.previousAppOwner }),
    ...(input.handoffCoordinated === undefined
      ? {}
      : { handoffCoordinated: input.handoffCoordinated }),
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
    ...(input.installArtifactPath === undefined
      ? {}
      : { installArtifactPath: input.installArtifactPath }),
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
    role: "desktop",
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
    ...(input.previousAppOwner === undefined ? {} : { previousAppOwner: input.previousAppOwner }),
    ...(input.handoffCoordinated === undefined
      ? {}
      : { handoffCoordinated: input.handoffCoordinated }),
    launchSpec,
    host,
  });
}

/**
 * Recovers an interrupted Linux desktop stable-update attempt or incomplete restore on startup.
 * Throws if an incomplete restore or dangling active pointer cannot be recovered so the desktop
 * app never opens an ordinary backend past an incomplete restore.
 */
export async function recoverPendingDesktopStableUpdate(
  baseDir: string,
  options?: {
    readonly installArtifactPath?: string;
    readonly env?: Readonly<NodeJS.ProcessEnv>;
    readonly host?: Partial<StableUpdateHost>;
  },
): Promise<StableUpdateOutcome | undefined> {
  const pending = await findPendingStableUpdateAttempt(baseDir, "desktop");
  if (pending === undefined) return undefined;
  if (
    await verifyActiveStableUpdateLaunchBypass({
      baseDir,
      role: "desktop",
      ...(options?.env === undefined ? {} : { env: options.env }),
    })
  ) {
    return undefined;
  }
  if (pending.state === undefined) {
    throw new Error(
      `Incomplete desktop stable-update state for attempt ${pending.attemptId} (restoreMarker=${String(pending.hasRestoreMarker)}); refusing to open ordinary backend.`,
    );
  }
  const { state } = pending;
  const installArtifactPath = options?.installArtifactPath ?? state.launchSpec?.installArtifactPath;
  const outcome = await runStableUpdate({
    role: "desktop",
    action: "recover",
    attemptId: state.attemptId,
    baseDir,
    packageDirectory: state.packageDirectory,
    databasePaths: state.databasePaths,
    ...(installArtifactPath === undefined ? {} : { installArtifactPath }),
    ...(state.environmentId === undefined ? {} : { environmentId: state.environmentId }),
    ...(state.phase1UpdateId === undefined ? {} : { phase1UpdateId: state.phase1UpdateId }),
    ...(state.previousOwner === undefined ? {} : { previousOwner: state.previousOwner }),
    ...(state.previousAppOwner === undefined ? {} : { previousAppOwner: state.previousAppOwner }),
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
    ...(options?.host === undefined ? {} : { host: options.host }),
  });
  if (outcome.status === "refused") {
    throw new Error(
      `Pending desktop stable-update attempt ${state.attemptId} could not be recovered (${outcome.reason ?? "refused"}); refusing to open ordinary backend.`,
    );
  }
  return outcome;
}

/** Spawns an independent detached desktop installer process that survives Electron exiting. */
export function spawnDetachedDesktopStableUpdate(input: {
  readonly entryPath: string;
  readonly requestFile: string;
  readonly execPath?: string;
  readonly env?: Readonly<NodeJS.ProcessEnv>;
}): { readonly pid: number | undefined } {
  const childEnv: NodeJS.ProcessEnv = { ...process.env, ...input.env, ELECTRON_RUN_AS_NODE: "1" };
  delete childEnv[STABLE_UPDATE_ACTIVE_CONTEXT_ENV];
  delete childEnv[STABLE_UPDATE_TRIAL_CONTEXT_ENV];
  const child = NodeChildProcess.spawn(
    input.execPath ?? process.execPath,
    [NodePath.resolve(input.entryPath), "--request-file", NodePath.resolve(input.requestFile)],
    {
      detached: true,
      stdio: "ignore",
      env: childEnv,
    },
  );
  child.unref();
  return { pid: child.pid };
}

export async function runDesktopStableUpdateCli(
  args: ReadonlyArray<string>,
): Promise<StableUpdateOutcome> {
  const flagIndex = args.indexOf("--request-file");
  const requestPath = flagIndex === -1 ? args[0] : args[flagIndex + 1];
  if (requestPath === undefined) {
    throw new Error("Missing desktop stable-update request file path.");
  }
  const raw = await NodeFSP.readFile(requestPath, "utf8");
  const parsed = JSON.parse(raw) as DesktopStableUpdateInput;
  return runStableUpdate(parsed);
}

const isDirectEntry =
  typeof process.argv[1] === "string" &&
  ((typeof __filename === "string" &&
    NodePath.resolve(process.argv[1]) === NodePath.resolve(__filename)) ||
    (typeof import.meta?.url === "string" &&
      import.meta.url.startsWith("file:") &&
      NodePath.resolve(process.argv[1]) ===
        NodePath.resolve(NodeURL.fileURLToPath(import.meta.url))));

if (isDirectEntry) {
  void runDesktopStableUpdateCli(process.argv.slice(2)).then(
    (outcome) => {
      process.stdout.write(`${JSON.stringify(outcome)}\n`);
    },
    (cause: unknown) => {
      process.stderr.write(`${cause instanceof Error ? cause.message : String(cause)}\n`);
      process.exitCode = 1;
    },
  );
}
