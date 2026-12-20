// oxlint-disable effecttsgo/node-builtin-import -- Resolves the packaged CJS worker path and writes durable serializable handoff requests.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  coordinateDetachedInstallerHandoff,
  findPendingStableUpdateAttempt,
  findPendingStableUpdateAttemptSync,
  isSqliteLockHeld,
  preflightStableUpdate,
  readCurrentProcessIdentity,
  STABLE_UPDATE_ACTIVE_CONTEXT_ENV,
  stableUpdatePaths,
  verifyActiveStableUpdateLaunchBypassSync,
  type StableUpdateOutcome,
  type StableUpdatePreflightEvidence,
  type StableUpdateRefusalReason,
  type VerifiedProcessIdentity,
} from "@t3tools/shared/stableUpdateInstaller";
import { replaceFileDurably } from "@t3tools/shared/stableUpdateSnapshot";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import { ownsSharedDesktopIntegrations } from "../app/mesuraChannel.ts";
import * as DesktopState from "../app/DesktopState.ts";
import * as DesktopBackendManager from "../backend/DesktopBackendManager.ts";
import * as DesktopBackendPool from "../backend/DesktopBackendPool.ts";
import * as DesktopSshEnvironment from "../ssh/DesktopSshEnvironment.ts";
import {
  createLinuxDesktopStableUpdateHost,
  recoverPendingDesktopStableUpdate,
  runStableUpdate,
  spawnDetachedDesktopStableUpdate,
  type DesktopStableUpdateInput,
} from "./StableUpdateLauncher.ts";

function formatJsonPretty(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

/**
 * Resolves the standalone desktop stable-update worker entry point. Packaged Electron builds
 * bundle `dist-electron/updates/StableUpdateLauncher.cjs`; source/dev runs fall back to `.ts`.
 */
export function resolveDesktopStableUpdateWorkerPath(dirname: string): string {
  const candidates = [
    NodePath.join(dirname, "updates", "StableUpdateLauncher.cjs"),
    NodePath.join(dirname, "StableUpdateLauncher.cjs"),
    NodePath.resolve(dirname, "..", "updates", "StableUpdateLauncher.cjs"),
    NodePath.join(dirname, "updates", "StableUpdateLauncher.ts"),
    NodePath.resolve(dirname, "..", "updates", "StableUpdateLauncher.ts"),
    NodePath.join(dirname, "StableUpdateLauncher.ts"),
  ];
  return (
    candidates.find((candidate) => NodeFS.existsSync(candidate)) ??
    candidates[candidates.length - 1]!
  );
}

/**
 * Synchronous pre-lock startup guard called BEFORE `app.requestSingleInstanceLock()` so recovery
 * never yields before Electron registers custom schemes and never holds the lock the replacement needs.
 */
export function handlePendingDesktopStableUpdateBeforeSingleInstanceLock(input: {
  readonly environment: DesktopEnvironment.DesktopEnvironment["Service"];
  readonly env?: Readonly<NodeJS.ProcessEnv>;
  readonly workerDirname: string;
  readonly execPath?: string;
}): "proceed" | "yield-and-quit" {
  const { environment } = input;
  if (
    environment.platform !== "linux" ||
    !ownsSharedDesktopIntegrations(environment) ||
    typeof environment.baseDir !== "string" ||
    environment.baseDir.trim() === ""
  ) {
    return "proceed";
  }

  const pending = findPendingStableUpdateAttemptSync(environment.baseDir, "desktop");
  if (pending === undefined) {
    return "proceed";
  }

  const effectiveEnv = input.env ?? process.env;
  if (
    verifyActiveStableUpdateLaunchBypassSync({
      baseDir: environment.baseDir,
      role: "desktop",
      env: effectiveEnv,
    })
  ) {
    return "proceed";
  }

  const paths = stableUpdatePaths(environment.baseDir, pending.attemptId);
  if (isSqliteLockHeld(paths.installerLockFile)) {
    return "yield-and-quit";
  }

  if (pending.state === undefined) {
    return "yield-and-quit";
  }

  const entryPath = resolveDesktopStableUpdateWorkerPath(input.workerDirname);
  if (NodeFS.existsSync(entryPath) && paths.attemptDir !== undefined) {
    const { state } = pending;
    const installArtifactPath =
      state.launchSpec?.installArtifactPath ?? effectiveEnv.APPIMAGE?.trim() ?? undefined;
    const recoveryRequestFile = NodePath.join(paths.attemptDir, "recovery-request.json");
    const requestPayload = {
      action: "recover" as const,
      role: "desktop" as const,
      attemptId: state.attemptId,
      baseDir: environment.baseDir,
      packageDirectory: state.packageDirectory,
      databasePaths: state.databasePaths,
      ...(installArtifactPath === undefined || installArtifactPath === ""
        ? {}
        : { installArtifactPath }),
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
    };
    try {
      NodeFS.mkdirSync(paths.attemptDir, { recursive: true, mode: 0o700 });
      const tmpPath = `${recoveryRequestFile}.${process.pid}.tmp`;
      NodeFS.writeFileSync(tmpPath, formatJsonPretty(requestPayload), { mode: 0o600 });
      NodeFS.renameSync(tmpPath, recoveryRequestFile);
      spawnDetachedDesktopStableUpdate({
        entryPath,
        requestFile: recoveryRequestFile,
        ...(input.execPath === undefined ? {} : { execPath: input.execPath }),
        env: effectiveEnv,
      });
    } catch {
      // Fail closed: still yield-and-quit without acquiring the single-instance lock.
    }
  }

  return "yield-and-quit";
}

/**
 * Recovers an unfinished Linux stable-update attempt or incomplete restore on startup BEFORE
 * the local backend opens the databases. No-ops only when no pending attempt or restore marker
 * exists (or on non-stable channels). Failures propagate so startup never opens an ordinary
 * backend past an incomplete restore.
 */
export const recoverPendingLocalStableUpdate = Effect.fn(
  "desktop.stableUpdates.recoverPendingLocal",
)(function* (options?: {
  readonly installArtifactPath?: string | undefined;
  readonly env?: Readonly<NodeJS.ProcessEnv> | undefined;
}) {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  if (environment.platform !== "linux" || !ownsSharedDesktopIntegrations(environment)) {
    return undefined;
  }
  const pending = yield* Effect.promise(() =>
    findPendingStableUpdateAttempt(environment.baseDir, "desktop"),
  );
  if (pending === undefined) return undefined;
  const installArtifactPath = options?.installArtifactPath;
  const configuredActiveContext = yield* Config.String(STABLE_UPDATE_ACTIVE_CONTEXT_ENV).pipe(
    Config.option,
    Effect.orElseSucceed(() => Option.none<string>()),
  );
  const env =
    options?.env ??
    (Option.isSome(configuredActiveContext)
      ? { [STABLE_UPDATE_ACTIVE_CONTEXT_ENV]: configuredActiveContext.value }
      : undefined);
  return yield* Effect.promise(() =>
    recoverPendingDesktopStableUpdate(environment.baseDir, {
      ...(installArtifactPath === undefined ? {} : { installArtifactPath }),
      ...(env === undefined ? {} : { env }),
    }),
  );
});

export interface HandoffLocalStableUpdateInput {
  readonly attemptId: string;
  readonly packageDirectory: string;
  readonly databasePaths?: ReadonlyArray<string>;
  readonly installArtifactPath?: string;
  readonly environmentId?: string;
  readonly phase1UpdateId?: string;
  readonly preflightEvidence?: StableUpdatePreflightEvidence;
  readonly preflightMaxAgeMs?: number;
  readonly preflightNowMs?: number;
  readonly previousOwner?: VerifiedProcessIdentity;
  readonly previousAppOwner?: VerifiedProcessIdentity;
  readonly trialCommand?: string;
  readonly trialArgs?: ReadonlyArray<string>;
  readonly trialEnv?: Readonly<NodeJS.ProcessEnv>;
  readonly activeCommand?: string;
  readonly activeArgs?: ReadonlyArray<string>;
  readonly activeEnv?: Readonly<NodeJS.ProcessEnv>;
  readonly previousActiveCommand?: string;
  readonly previousActiveArgs?: ReadonlyArray<string>;
  readonly workerEntryPath?: string;
  readonly execPath?: string;
  readonly workerEnv?: Readonly<NodeJS.ProcessEnv>;
  readonly onCommitBeforeShutdown?: () => Promise<void>;
}

export class DesktopStableUpdateHandoffError extends Schema.TaggedError<DesktopStableUpdateHandoffError>()(
  "DesktopStableUpdateHandoffError",
  {
    operation: Schema.Literals(["missing-worker", "write-request", "spawn-worker"]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Desktop stable-update handoff failed during ${this.operation}.`;
  }
}

export type HandoffLocalStableUpdateResult =
  | {
      readonly status: "handed-off";
      readonly requestFile: string;
      readonly entryPath: string;
      readonly pid: number | undefined;
    }
  | {
      readonly status: "refused";
      readonly revision: string;
      readonly reason: StableUpdateRefusalReason;
    };

/**
 * Validates preflight and work evidence before touching the running app, writes the serializable
 * handoff request, and sets `quitting` / stops backends and tunnels only after the detached worker
 * holds `installer.lock.sqlite`, revalidates, and stages the verified package.
 */
export const handoffLocalStableUpdate = Effect.fn("desktop.stableUpdates.handoffLocal")(function* (
  input: HandoffLocalStableUpdateInput,
): Effect.fn.Return<
  HandoffLocalStableUpdateResult,
  DesktopStableUpdateHandoffError,
  | DesktopEnvironment.DesktopEnvironment
  | DesktopBackendPool.DesktopBackendPool
  | DesktopSshEnvironment.DesktopSshEnvironment
  | DesktopState.DesktopState
> {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const pool = yield* DesktopBackendPool.DesktopBackendPool;
  const sshEnvironment = yield* DesktopSshEnvironment.DesktopSshEnvironment;
  const desktopState = yield* DesktopState.DesktopState;
  const runWithContext = Effect.runPromiseWith(yield* Effect.context<never>());

  const preflightHost = createLinuxDesktopStableUpdateHost({
    baseDir: environment.baseDir,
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
    handoffCoordinated: true,
    skipSqlitePhase1Check: true,
  });

  // Run fast non-blocking preflight in the Electron main process; delegate the single authoritative
  // SQLite PRAGMA quick_check to the detached installer worker before handoff-ready.
  const preflight = yield* Effect.promise(() =>
    preflightStableUpdate({
      role: "desktop",
      attemptId: input.attemptId,
      baseDir: environment.baseDir,
      packageDirectory: input.packageDirectory,
      ...(input.databasePaths === undefined ? {} : { databasePaths: input.databasePaths }),
      skipMigrationCheck: true,
      host: preflightHost,
    }),
  );
  if (!preflight.ok) {
    return {
      status: "refused" as const,
      revision: preflight.revision,
      reason: preflight.reason,
    };
  }

  const entryPath = input.workerEntryPath ?? resolveDesktopStableUpdateWorkerPath(__dirname);
  if (!NodeFS.existsSync(entryPath)) {
    return yield* new DesktopStableUpdateHandoffError({
      operation: "missing-worker",
      cause: new Error(`Missing desktop stable-update worker entry at ${entryPath}.`),
    });
  }

  const previousAppOwner = input.previousAppOwner ?? readCurrentProcessIdentity();
  const paths = stableUpdatePaths(environment.baseDir, input.attemptId);
  const requestFile = NodePath.join(paths.attemptDir!, "handoff-request.json");
  const requestPayload = {
    action: "activate" as const,
    role: "desktop" as const,
    attemptId: input.attemptId,
    baseDir: environment.baseDir,
    packageDirectory: input.packageDirectory,
    handoffCoordinated: true,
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
    ...(previousAppOwner === undefined ? {} : { previousAppOwner }),
    ...(input.trialCommand === undefined ? {} : { trialCommand: input.trialCommand }),
    ...(input.trialArgs === undefined ? {} : { trialArgs: input.trialArgs }),
    ...(input.trialEnv === undefined ? {} : { trialEnv: input.trialEnv }),
    ...(input.activeCommand === undefined ? {} : { activeCommand: input.activeCommand }),
    ...(input.activeArgs === undefined ? {} : { activeArgs: input.activeArgs }),
    ...(input.activeEnv === undefined ? {} : { activeEnv: input.activeEnv }),
    ...(input.previousActiveCommand === undefined
      ? {}
      : { previousActiveCommand: input.previousActiveCommand }),
    ...(input.previousActiveArgs === undefined
      ? {}
      : { previousActiveArgs: input.previousActiveArgs }),
  };

  yield* Effect.tryPromise({
    try: () => replaceFileDurably(requestFile, formatJsonPretty(requestPayload)),
    catch: (cause) => new DesktopStableUpdateHandoffError({ operation: "write-request", cause }),
  });

  const stopLocalAppForCut = Effect.gen(function* () {
    if (input.onCommitBeforeShutdown !== undefined) {
      yield* Effect.promise(() => input.onCommitBeforeShutdown!());
    }
    const instances = yield* pool.list;
    yield* Effect.all(
      [
        Ref.set(desktopState.quitting, true),
        Effect.forEach(
          instances,
          (instance) =>
            instance.stop({
              timeout: DesktopBackendManager.BACKEND_QUIT_STOP_TIMEOUT,
            }),
          { concurrency: "unbounded" },
        ),
        sshEnvironment.closeAllTunnels,
      ],
      { concurrency: "unbounded", discard: true },
    );
  });

  const coordinated = yield* Effect.tryPromise({
    try: () =>
      coordinateDetachedInstallerHandoff({
        execPath: input.execPath ?? process.execPath,
        args: [NodePath.resolve(entryPath), "--request-file", NodePath.resolve(requestFile)],
        env: { ...process.env, ...input.workerEnv, ELECTRON_RUN_AS_NODE: "1" },
        attemptId: input.attemptId,
        onCommitCut: async () => {
          await runWithContext(stopLocalAppForCut);
          return true;
        },
      }),
    catch: (cause) => new DesktopStableUpdateHandoffError({ operation: "spawn-worker", cause }),
  });

  if (coordinated.status === "refused") {
    return {
      status: "refused" as const,
      revision: preflight.previousRevision,
      reason: coordinated.reason ?? "active-use",
    };
  }

  return {
    status: "handed-off" as const,
    requestFile,
    entryPath,
    pid: coordinated.pid,
  };
});

/**
 * Stops pooled local backends and SSH tunnels before running the standalone Linux desktop
 * stable-update installer. Never enables automatic updates.
 */
export const activateLocalStableUpdate = Effect.fn("desktop.stableUpdates.activateLocal")(
  function* (
    input: Omit<DesktopStableUpdateInput, "role" | "baseDir">,
  ): Effect.fn.Return<
    StableUpdateOutcome,
    never,
    | DesktopEnvironment.DesktopEnvironment
    | DesktopBackendPool.DesktopBackendPool
    | DesktopSshEnvironment.DesktopSshEnvironment
    | DesktopState.DesktopState
  > {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const pool = yield* DesktopBackendPool.DesktopBackendPool;
    const sshEnvironment = yield* DesktopSshEnvironment.DesktopSshEnvironment;
    const desktopState = yield* DesktopState.DesktopState;
    const runWithContext = Effect.runPromiseWith(yield* Effect.context<never>());

    const stopLocalBackends = Effect.gen(function* () {
      const instances = yield* pool.list;
      yield* Effect.all(
        [
          Ref.set(desktopState.quitting, true),
          Effect.forEach(
            instances,
            (instance) =>
              instance.stop({
                timeout: DesktopBackendManager.BACKEND_QUIT_STOP_TIMEOUT,
              }),
            { concurrency: "unbounded" },
          ),
          sshEnvironment.closeAllTunnels,
        ],
        { concurrency: "unbounded", discard: true },
      );
    });

    return yield* Effect.promise(() =>
      runStableUpdate({
        ...input,
        role: "desktop",
        baseDir: environment.baseDir,
        host: {
          ...input.host,
          stopPrevious: input.host?.stopPrevious ?? (() => runWithContext(stopLocalBackends)),
        },
      }),
    );
  },
);
