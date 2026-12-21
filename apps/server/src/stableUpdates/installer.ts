// oxlint-disable effecttsgo/node-builtin-import -- Standalone Vigilia installer runs outside the Effect runtime.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import {
  checkSqliteMigrationReadiness,
  defaultCloneFile,
  defaultDatabasePaths,
  inspectLocalWorkEvidence,
  isServerOwnerLockHeld,
  readAvailableBytes,
  readInstalledStableVersion,
  readSelectedRevisionFile,
  recoverInventoryViaRunningServer,
  runTrialCandidateProcess,
  STABLE_UPDATE_ACTIVE_CONTEXT_ENV,
  STABLE_UPDATE_TRIAL_CONTEXT_ENV,
  stageVerifiedPackage,
  stableUpdatePaths,
  startAndVerifyActiveProcess,
  stopVerifiedServerOwner,
  switchCurrentRevisionLink,
  verifyStagedArtifact,
  writeActiveRuntimeRecord,
  writeSelectedRevisionFile,
  type StableUpdateHost,
  type StableUpdatePreflightEvidence,
  type VerifiedProcessIdentity,
  type VerifiedStablePackage,
} from "@t3tools/shared/stableUpdateInstaller";
import { pathExists, sha256File } from "@t3tools/shared/stableUpdateSnapshot";

import packageJson from "../../package.json" with { type: "json" };
import { prepareVigiliaSnapshotDirectory } from "./snapshot.ts";
import { requestLauncherOwnedStartActive } from "./vigiliaLauncherCutover.ts";

export interface VigiliaStableUpdateHostOptions {
  readonly baseDir: string;
  readonly attemptId: string;
  readonly databasePaths?: ReadonlyArray<string>;
  readonly environmentId?: string;
  readonly phase1UpdateId?: string;
  readonly preflightEvidence?: StableUpdatePreflightEvidence;
  readonly preflightMaxAgeMs?: number;
  readonly preflightNowMs?: number;
  readonly previousOwner?: VerifiedProcessIdentity;
  readonly allowSelfOwner?: boolean;
  readonly installedVersion?: string;
  readonly handoffCoordinated?: boolean;
  readonly launcherOwned?: boolean;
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
    readonly attemptId: string;
    readonly revision: string;
    readonly revisionDir: string;
    readonly mode: "target" | "rollback";
    readonly command?: string;
    readonly args?: ReadonlyArray<string>;
    readonly pkg?: VerifiedStablePackage;
  }) => Promise<void>;
  readonly onRecoverInventory?: (input: {
    readonly revision: string;
    readonly attemptId: string;
    readonly threadId?: string;
    readonly originalRunId?: string;
  }) => Promise<void>;
}

/** Builds the real local Vigilia host operations used when no test double overrides them. */
export function createVigiliaStableUpdateHost(
  options: VigiliaStableUpdateHostOptions,
): StableUpdateHost {
  const databasePaths = options.databasePaths ?? defaultDatabasePaths(options.baseDir);
  const paths = stableUpdatePaths(options.baseDir, options.attemptId);

  return {
    selectedRevision: () => readSelectedRevisionFile(options.baseDir),
    installedVersion: () =>
      readInstalledStableVersion(options.baseDir, options.installedVersion ?? packageJson.version),
    availableBytes: async () => {
      await prepareVigiliaSnapshotDirectory(paths.snapshotDir!, databasePaths);
      return readAvailableBytes(paths.root);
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
        ...(options.allowSelfOwner === true ? { allowSelfOwner: true } : {}),
        ...(options.handoffCoordinated === true ? { allowDrainingCleanAttempt: true } : {}),
        ...(options.skipSqlitePhase1Check === true ? { skipSqlitePhase1Check: true } : {}),
      }),
    stopPrevious: () =>
      stopVerifiedServerOwner({
        baseDir: options.baseDir,
        ...(options.previousOwner === undefined ? {} : { expectedOwner: options.previousOwner }),
      }),
    cloneFile: (source, destination) => defaultCloneFile(source, destination),
    startTrial: async (pkg, callbacks) => {
      const fromRevision = await readSelectedRevisionFile(options.baseDir);
      const staged = await stageVerifiedPackage(options.baseDir, pkg);
      await runTrialCandidateProcess({
        command: options.trialCommand ?? staged.entrypointPath,
        ...(options.trialArgs === undefined ? {} : { args: options.trialArgs }),
        baseDir: options.baseDir,
        attemptId: options.attemptId,
        revision: pkg.revision,
        fromRevision,
        role: "vigilia",
        ...(options.trialEnv === undefined ? {} : { env: options.trialEnv }),
        ...(options.replaceEnv === true ? { replaceEnv: true } : {}),
        ...(options.trialTimeoutMs === undefined ? {} : { timeoutMs: options.trialTimeoutMs }),
        ...(callbacks?.onSpawned === undefined ? {} : { onSpawned: callbacks.onSpawned }),
      });
    },
    startActive: async (revision, pkg, context) => {
      const mode =
        context?.mode ??
        (pkg !== undefined || revision === context?.state.targetRevision ? "target" : "rollback");

      if (mode === "target") {
        if (options.onStartActive === undefined && isServerOwnerLockHeld(options.baseDir)) {
          throw new Error(
            `Refusing to launch Vigilia revision ${revision}: another server still holds ${paths.serverOwnerLockFile}.`,
          );
        }
        const staged =
          context?.state.stagedTarget !== undefined
            ? {
                ...(await verifyStagedArtifact(context.state.stagedTarget)),
                sha256: context.state.stagedTarget.sha256,
                version: context.state.stagedTarget.version ?? pkg?.version,
              }
            : pkg !== undefined
              ? await stageVerifiedPackage(options.baseDir, pkg)
              : undefined;
        if (staged === undefined) {
          throw new Error(
            `Cannot activate Vigilia revision ${revision}: immutable staged target metadata is missing.`,
          );
        }
        const revisionDir = await switchCurrentRevisionLink(
          options.baseDir,
          revision,
          staged.revisionDir,
        );
        await writeSelectedRevisionFile(options.baseDir, revision);

        const command =
          options.activeCommand ??
          context?.state.launchSpec?.activeCommand ??
          staged.entrypointPath;
        const args = options.activeArgs ?? context?.state.launchSpec?.activeArgs;
        await writeActiveRuntimeRecord(options.baseDir, {
          version: 1,
          revision,
          revisionDir,
          entrypointPath: staged.entrypointPath,
          sha256: staged.sha256,
          command,
          ...(args === undefined ? {} : { args }),
          ...(staged.version === undefined ? {} : { packageVersion: staged.version }),
          // oxlint-disable-next-line effecttsgo/global-date -- Standalone installer writes plain ISO timestamps.
          updatedAt: new Date().toISOString(),
        });

        // Verify the published symlink and selected revision match the confirmed target.
        const currentLinkTarget = await NodeFSP.readlink(paths.currentLink);
        const selected = await readSelectedRevisionFile(options.baseDir);
        if (currentLinkTarget !== revisionDir || selected !== revision) {
          throw new Error(
            `Vigilia activation verification failed for ${revision}: link=${currentLinkTarget}, selected=${selected}.`,
          );
        }

        if (options.onStartActive !== undefined) {
          await options.onStartActive({
            attemptId: options.attemptId,
            revision,
            revisionDir,
            mode,
            command,
            ...(args === undefined ? {} : { args }),
            ...(pkg === undefined ? {} : { pkg }),
          });
          return;
        }

        if (options.launcherOwned === true) {
          await requestLauncherOwnedStartActive({
            attemptId: options.attemptId,
            revision,
            mode: "target",
            command,
            args: args ?? [],
            ...((options.activeEnv ?? options.trialEnv)
              ? { env: options.activeEnv ?? options.trialEnv }
              : {}),
            ...(options.activeReadyTimeoutMs === undefined
              ? {}
              : { timeoutMs: options.activeReadyTimeoutMs }),
          });
          return;
        }

        await startAndVerifyActiveProcess({
          command,
          ...(args === undefined ? {} : { args }),
          baseDir: options.baseDir,
          attemptId: options.attemptId,
          revision,
          role: "vigilia",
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

      // Rollback mode: restore link & selected revision to previousRevision and boot it active.
      if (options.onStartActive === undefined && isServerOwnerLockHeld(options.baseDir)) {
        throw new Error(
          `Refusing to launch Vigilia rollback revision ${revision}: another server still holds ${paths.serverOwnerLockFile}.`,
        );
      }
      const prevDir = context?.state.previousTarget?.revisionDir ?? paths.revisionDir(revision);
      let revisionDir = prevDir;
      if (await pathExists(prevDir)) {
        revisionDir = await switchCurrentRevisionLink(options.baseDir, revision, prevDir);
      }
      await writeSelectedRevisionFile(options.baseDir, revision);

      const prevCommand =
        options.previousActiveCommand ??
        context?.state.launchSpec?.previousActiveCommand ??
        context?.state.previousTarget?.entrypointPath;
      const prevArgs = options.previousActiveArgs ?? context?.state.launchSpec?.previousActiveArgs;
      if (
        prevCommand !== undefined &&
        (await pathExists(prevCommand)) &&
        (await pathExists(revisionDir))
      ) {
        const prevEntrypoint = context?.state.previousTarget?.entrypointPath ?? prevCommand;
        const prevSha =
          context?.state.previousTarget?.sha256 ??
          (await sha256File(prevEntrypoint)
            .then((d) => d.sha256)
            .catch(() => undefined));
        if (prevSha !== undefined) {
          await writeActiveRuntimeRecord(options.baseDir, {
            version: 1,
            revision,
            revisionDir,
            entrypointPath: prevEntrypoint,
            sha256: prevSha,
            command: prevCommand,
            ...(prevArgs === undefined ? {} : { args: prevArgs }),
            // oxlint-disable-next-line effecttsgo/global-date -- Standalone installer writes plain ISO timestamps.
            updatedAt: new Date().toISOString(),
          });
        }
      } else {
        await NodeFSP.rm(paths.activeRuntimeFile, { force: true }).catch(() => undefined);
      }

      if (options.onStartActive !== undefined) {
        await options.onStartActive({
          attemptId: options.attemptId,
          revision,
          revisionDir,
          mode,
          ...(prevCommand === undefined ? {} : { command: prevCommand }),
          ...(prevArgs === undefined ? {} : { args: prevArgs }),
        });
        return;
      }

      if (prevCommand === undefined || !(await pathExists(prevCommand))) {
        throw new Error(
          `Cannot complete Vigilia rollback to ${revision}: previous active entrypoint is missing or unreachable.`,
        );
      }
      if (options.launcherOwned === true) {
        await requestLauncherOwnedStartActive({
          attemptId: options.attemptId,
          revision,
          mode: "rollback",
          command: prevCommand,
          args: prevArgs ?? [],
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
      await startAndVerifyActiveProcess({
        command: prevCommand,
        ...(prevArgs === undefined ? {} : { args: prevArgs }),
        baseDir: options.baseDir,
        attemptId: options.attemptId,
        revision,
        role: "vigilia",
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

/** Spawns an independent detached Vigilia installer process that survives the parent exiting. */
export function spawnDetachedVigiliaStableUpdate(input: {
  readonly execPath?: string;
  readonly entryPath: string;
  readonly argsPrefix?: ReadonlyArray<string>;
  readonly requestFile: string;
  readonly env?: Readonly<NodeJS.ProcessEnv>;
}): { readonly pid: number | undefined } {
  const args = [
    ...(input.argsPrefix ?? []),
    ...(input.entryPath === "" ? [] : [NodePath.resolve(input.entryPath)]),
    "--request-file",
    NodePath.resolve(input.requestFile),
  ];
  const childEnv: NodeJS.ProcessEnv = { ...process.env, ...input.env };
  delete childEnv[STABLE_UPDATE_ACTIVE_CONTEXT_ENV];
  delete childEnv[STABLE_UPDATE_TRIAL_CONTEXT_ENV];
  const child = NodeChildProcess.spawn(input.execPath ?? process.execPath, args, {
    detached: true,
    stdio: "ignore",
    env: childEnv,
  });
  child.unref();
  return { pid: child.pid };
}
