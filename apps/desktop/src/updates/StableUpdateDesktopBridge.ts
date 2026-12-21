// oxlint-disable effecttsgo/node-builtin-import -- Resolves the packaged CJS worker path, hosts the loopback-only desktop handoff bridge, and writes durable serializable handoff requests.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";

import {
  coordinateDetachedInstallerHandoff,
  findPendingStableUpdateAttempt,
  findPendingStableUpdateAttemptSync,
  isSqliteLockHeld,
  preflightStableUpdate,
  readCurrentProcessIdentity,
  resolveExternalDesktopInstallArtifactPath,
  STABLE_UPDATE_ACTIVE_CONTEXT_ENV,
  stableUpdatePaths,
  verifyActiveStableUpdateLaunchBypassSync,
  type StableUpdateOutcome,
  type StableUpdatePreflightEvidence,
  type StableUpdateRefusalReason,
  type VerifiedProcessIdentity,
} from "@t3tools/shared/stableUpdateInstaller";
import { replaceFileDurably, syncDirectory } from "@t3tools/shared/stableUpdateSnapshot";
import * as Config from "effect/Config";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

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
    const installArtifactPath = resolveExternalDesktopInstallArtifactPath(
      environment.baseDir,
      state.launchSpec?.installArtifactPath ?? effectiveEnv.APPIMAGE?.trim(),
    );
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

  const installArtifactPath = resolveExternalDesktopInstallArtifactPath(
    environment.baseDir,
    input.installArtifactPath,
  );
  const preflightHost = createLinuxDesktopStableUpdateHost({
    baseDir: environment.baseDir,
    attemptId: input.attemptId,
    ...(input.databasePaths === undefined ? {} : { databasePaths: input.databasePaths }),
    ...(installArtifactPath === undefined ? {} : { installArtifactPath }),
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
    ...(installArtifactPath === undefined ? {} : { installArtifactPath }),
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

const DESKTOP_BRIDGE_MAX_BODY_BYTES = 128 * 1024;
const DESKTOP_BRIDGE_LOOPBACK_ADDRS = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

export interface DesktopStableUpdateHandoffBridgeRecord {
  readonly version: 1;
  readonly pid: number;
  readonly startTime: string;
  readonly baseDir: string;
  readonly stateDir: string;
  readonly origin: string;
  readonly token: string;
  readonly updatedAt: string;
}

const DesktopHandoffBridgeRequestSchema = Schema.Struct({
  attemptId: Schema.String,
  packageDirectory: Schema.String,
  environmentId: Schema.optional(Schema.String),
  phase1UpdateId: Schema.optional(Schema.String),
  installArtifactPath: Schema.optional(Schema.String),
  databasePaths: Schema.optional(Schema.Array(Schema.String)),
  previousOwner: Schema.optional(
    Schema.Struct({
      pid: Schema.Int,
      startTime: Schema.String,
    }),
  ),
  preflightEvidence: Schema.Struct({
    attemptId: Schema.String,
    environmentId: Schema.optional(Schema.String),
    revision: Schema.String,
    packageId: Schema.String,
    owner: Schema.Struct({
      pid: Schema.Int,
      startTime: Schema.String,
    }),
    unsavedDrafts: Schema.Array(Schema.String),
    activeTerminals: Schema.Array(Schema.String),
    inUse: Schema.Boolean,
    recordedAt: Schema.optional(Schema.String),
  }),
  sealCallbackUrl: Schema.String,
  sealCallbackToken: Schema.String,
});

const decodeDesktopHandoffBridgeRequest = Schema.decodeUnknownSync(
  Schema.fromJsonString(DesktopHandoffBridgeRequestSchema),
);

function constantTimeTokenEquals(left: string, right: string): boolean {
  const leftBuf = Buffer.from(left, "utf8");
  const rightBuf = Buffer.from(right, "utf8");
  if (leftBuf.length !== rightBuf.length) return false;
  return NodeCrypto.timingSafeEqual(leftBuf, rightBuf);
}

function isAuthorizedDesktopBridgeRequest(
  req: NodeHttp.IncomingMessage,
  expectedToken: string,
): boolean {
  const remoteAddress = req.socket.remoteAddress;
  if (remoteAddress === undefined || !DESKTOP_BRIDGE_LOOPBACK_ADDRS.has(remoteAddress)) {
    return false;
  }
  if (
    req.headers["cf-ray"] !== undefined ||
    req.headers["x-forwarded-for"] !== undefined ||
    req.headers["forwarded"] !== undefined ||
    req.headers.origin !== undefined
  ) {
    return false;
  }
  const presented = req.headers["x-mesura-desktop-handoff-token"];
  return typeof presented === "string" && constantTimeTokenEquals(presented, expectedToken);
}

async function readDesktopBridgeBody(req: NodeHttp.IncomingMessage): Promise<string | undefined> {
  const chunks: Array<Buffer> = [];
  let totalBytes = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer);
    totalBytes += buf.byteLength;
    if (totalBytes > DESKTOP_BRIDGE_MAX_BODY_BYTES) return undefined;
    chunks.push(buf);
  }
  return chunks.length === 0 ? undefined : Buffer.concat(chunks).toString("utf8");
}

function sendDesktopBridgeJson(
  res: NodeHttp.ServerResponse,
  status: number,
  payload: unknown,
): Promise<void> {
  return new Promise((resolve) => {
    const body = JSON.stringify(payload);
    res.writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      "content-length": String(Buffer.byteLength(body)),
      "cache-control": "no-store",
    });
    res.end(body, () => resolve());
  });
}

async function invokeLoopbackSealCut(input: {
  readonly url: string;
  readonly token: string;
  readonly updateId: string;
  readonly environmentId?: string;
  readonly owner?: { readonly pid: number; readonly startTime: string };
}): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }> {
  const parsed = URL.parse(input.url);
  if (
    parsed === null ||
    parsed.protocol !== "http:" ||
    parsed.hostname !== "127.0.0.1" ||
    parsed.pathname !== "/_mesura/stable-update/seal-cut"
  ) {
    return { ok: false, reason: "invalid-seal-callback" };
  }
  try {
    // oxlint-disable-next-line effecttsgo/global-fetch -- Local loopback seal-cut callback inside the Electron main-process handoff boundary.
    const response = await fetch(parsed.href, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-mesura-stable-update-token": input.token,
      },
      body: JSON.stringify({
        updateId: input.updateId,
        ...(input.environmentId === undefined ? {} : { environmentId: input.environmentId }),
        ...(input.owner === undefined ? {} : { owner: input.owner }),
      }),
    });
    if (response.status === 200) {
      return { ok: true };
    }
    const body = (await response.json().catch(() => undefined)) as { reason?: unknown } | undefined;
    return {
      ok: false,
      reason: typeof body?.reason === "string" ? body.reason : "seal-cut-refused",
    };
  } catch {
    return { ok: false, reason: "seal-cut-unreachable" };
  }
}

async function verifyServerControlCallback(input: {
  readonly baseDir: string;
  readonly stateDir: string;
  readonly sealCallbackUrl: string;
  readonly sealCallbackToken: string;
  readonly owner: { readonly pid: number; readonly startTime: string };
}): Promise<boolean> {
  const paths = stableUpdatePaths(input.baseDir, undefined, input.stateDir);
  try {
    const raw = JSON.parse(await NodeFSP.readFile(paths.serverControlFile, "utf8")) as Record<
      string,
      unknown
    >;
    if (
      typeof raw !== "object" ||
      raw === null ||
      raw.version !== 1 ||
      typeof raw.origin !== "string" ||
      typeof raw.token !== "string" ||
      raw.pid !== input.owner.pid ||
      raw.startTime !== input.owner.startTime
    ) {
      return false;
    }
    return (
      `${raw.origin}/_mesura/stable-update/seal-cut` === input.sealCallbackUrl &&
      constantTimeTokenEquals(raw.token, input.sealCallbackToken)
    );
  } catch {
    return false;
  }
}

async function removeBridgeRecordIfOwned(
  filePath: string,
  pid: number,
  startTime: string,
): Promise<void> {
  try {
    const raw: unknown = JSON.parse(await NodeFSP.readFile(filePath, "utf8"));
    if (
      typeof raw === "object" &&
      raw !== null &&
      (raw as { pid?: unknown }).pid === pid &&
      (raw as { startTime?: unknown }).startTime === startTime
    ) {
      await NodeFSP.rm(filePath, { force: true });
      await syncDirectory(NodePath.dirname(filePath));
    }
  } catch {}
}

export interface DesktopStableUpdateHandoffBridgeOptions {
  readonly workerEntryPath?: string;
  readonly execPath?: string;
  readonly workerEnv?: Readonly<NodeJS.ProcessEnv>;
  readonly installArtifactPath?: string;
}

/**
 * Starts the Electron main-process loopback-only handoff bridge server so the paired local server
 * (`transport.ts`) can trigger the real Phase 2 `handoffLocalStableUpdate` and atomically seal
 * Phase 1 `cut` via `onCommitBeforeShutdown` before backends and tunnels stop.
 */
export const startDesktopStableUpdateHandoffBridge = Effect.fn(
  "desktop.stableUpdates.startHandoffBridge",
)(function* (
  options?: DesktopStableUpdateHandoffBridgeOptions,
): Effect.fn.Return<
  DesktopStableUpdateHandoffBridgeRecord | undefined,
  never,
  | DesktopEnvironment.DesktopEnvironment
  | DesktopBackendPool.DesktopBackendPool
  | DesktopSshEnvironment.DesktopSshEnvironment
  | DesktopState.DesktopState
  | Scope.Scope
> {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  if (environment.platform !== "linux" || !ownsSharedDesktopIntegrations(environment)) {
    return undefined;
  }

  const identity = readCurrentProcessIdentity();
  if (identity === undefined) return undefined;

  const fullContext = yield* Effect.context<
    | DesktopEnvironment.DesktopEnvironment
    | DesktopBackendPool.DesktopBackendPool
    | DesktopSshEnvironment.DesktopSshEnvironment
    | DesktopState.DesktopState
  >();
  const runPromise = Effect.runPromiseWith(fullContext);
  const token = NodeCrypto.randomBytes(32).toString("hex");

  const bridgeServer = NodeHttp.createServer((req, res) => {
    void (async () => {
      if (!isAuthorizedDesktopBridgeRequest(req, token)) {
        res.writeHead(403);
        res.end();
        return;
      }
      const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      if (req.method !== "POST" || pathname !== "/_mesura/desktop/stable-update/handoff") {
        res.writeHead(404);
        res.end();
        return;
      }
      const rawBody = await readDesktopBridgeBody(req);
      if (rawBody === undefined) {
        await sendDesktopBridgeJson(res, 400, { status: "refused", reason: "invalid-request" });
        return;
      }
      let decoded: typeof DesktopHandoffBridgeRequestSchema.Type;
      try {
        decoded = decodeDesktopHandoffBridgeRequest(rawBody);
      } catch {
        await sendDesktopBridgeJson(res, 400, { status: "refused", reason: "invalid-request" });
        return;
      }

      // Validate that the seal callback belongs to the live local server owner and matches the attempt.
      if (
        decoded.attemptId !== decoded.preflightEvidence.attemptId ||
        (decoded.previousOwner !== undefined &&
          (decoded.previousOwner.pid !== decoded.preflightEvidence.owner.pid ||
            decoded.previousOwner.startTime !== decoded.preflightEvidence.owner.startTime))
      ) {
        await sendDesktopBridgeJson(res, 409, {
          status: "refused",
          reason: "owner-or-attempt-mismatch",
        });
        return;
      }
      const validControlCallback = await verifyServerControlCallback({
        baseDir: environment.baseDir,
        stateDir: environment.stateDir,
        sealCallbackUrl: decoded.sealCallbackUrl,
        sealCallbackToken: decoded.sealCallbackToken,
        owner: decoded.preflightEvidence.owner,
      });
      if (!validControlCallback) {
        await sendDesktopBridgeJson(res, 409, {
          status: "refused",
          reason: "invalid-seal-callback",
        });
        return;
      }

      const installArtifactPath = resolveExternalDesktopInstallArtifactPath(
        environment.baseDir,
        decoded.installArtifactPath ?? options?.installArtifactPath ?? process.env.APPIMAGE?.trim(),
      );

      const preflightEvidence = {
        attemptId: decoded.preflightEvidence.attemptId,
        ...(decoded.preflightEvidence.environmentId === undefined
          ? {}
          : { environmentId: decoded.preflightEvidence.environmentId }),
        revision: decoded.preflightEvidence.revision,
        packageId: decoded.preflightEvidence.packageId,
        owner: decoded.preflightEvidence.owner,
        unsavedDrafts: decoded.preflightEvidence.unsavedDrafts,
        activeTerminals: decoded.preflightEvidence.activeTerminals,
        inUse: decoded.preflightEvidence.inUse,
        ...(decoded.preflightEvidence.recordedAt === undefined
          ? {}
          : { recordedAt: decoded.preflightEvidence.recordedAt }),
      };

      let responseSent = false;
      let sealRefusalReason: string | undefined;
      try {
        const result = await runPromise(
          handoffLocalStableUpdate({
            attemptId: decoded.attemptId,
            packageDirectory: decoded.packageDirectory,
            ...(decoded.databasePaths === undefined
              ? {}
              : { databasePaths: decoded.databasePaths }),
            ...(installArtifactPath === undefined || installArtifactPath === ""
              ? {}
              : { installArtifactPath }),
            ...(decoded.environmentId === undefined
              ? {}
              : { environmentId: decoded.environmentId }),
            ...(decoded.phase1UpdateId === undefined
              ? {}
              : { phase1UpdateId: decoded.phase1UpdateId }),
            preflightEvidence,
            ...(decoded.previousOwner === undefined
              ? {}
              : { previousOwner: decoded.previousOwner }),
            ...(options?.workerEntryPath === undefined
              ? {}
              : { workerEntryPath: options.workerEntryPath }),
            ...(options?.execPath === undefined ? {} : { execPath: options.execPath }),
            ...(options?.workerEnv === undefined ? {} : { workerEnv: options.workerEnv }),
            onCommitBeforeShutdown: async () => {
              const sealResult = await invokeLoopbackSealCut({
                url: decoded.sealCallbackUrl,
                token: decoded.sealCallbackToken,
                updateId: decoded.phase1UpdateId ?? decoded.attemptId,
                ...(decoded.environmentId === undefined
                  ? {}
                  : { environmentId: decoded.environmentId }),
                owner: decoded.preflightEvidence.owner,
              });
              if (!sealResult.ok) {
                sealRefusalReason = sealResult.reason;
                throw new Error(
                  `Failed to seal Phase 1 cut on local desktop server (${sealResult.reason}).`,
                );
              }
              // Report a PROVISIONAL committing status before stopping the local backend: final
              // installer ownership (`handoff-owned`) happens only after backends stop, so the
              // coordinator reconciles provisional dispatches against the local installer journal.
              if (!responseSent && !res.headersSent) {
                responseSent = true;
                await sendDesktopBridgeJson(res, 202, { status: "handoff-committing" });
              }
            },
          }),
        );
        if (!responseSent && !res.headersSent) {
          responseSent = true;
          if (result.status === "handed-off") {
            await sendDesktopBridgeJson(res, 200, { status: "handed-off", pid: result.pid });
          } else {
            await sendDesktopBridgeJson(res, 409, {
              status: "refused",
              reason: sealRefusalReason ?? result.reason,
            });
          }
        }
      } catch (cause) {
        if (!responseSent && !res.headersSent) {
          responseSent = true;
          if (sealRefusalReason !== undefined) {
            await sendDesktopBridgeJson(res, 409, {
              status: "refused",
              reason: sealRefusalReason,
            });
          } else {
            await sendDesktopBridgeJson(res, 500, {
              status: "error",
              reason: cause instanceof Error ? cause.message : String(cause),
            });
          }
        }
      }
    })();
  });

  const port = yield* Effect.promise(
    () =>
      new Promise<number>((resolve, reject) => {
        bridgeServer.once("error", reject);
        bridgeServer.listen(0, "127.0.0.1", () => {
          bridgeServer.off("error", reject);
          const addr = bridgeServer.address();
          if (addr === null || typeof addr === "string") {
            reject(new Error("Could not bind loopback desktop handoff bridge."));
            return;
          }
          resolve(addr.port);
        });
      }),
  );
  bridgeServer.unref();

  yield* Effect.addFinalizer(() =>
    Effect.promise(
      () =>
        new Promise<void>((resolve) => {
          bridgeServer.closeAllConnections();
          bridgeServer.close(() => resolve());
        }),
    ),
  );

  const paths = stableUpdatePaths(environment.baseDir, undefined, environment.stateDir);
  const record: DesktopStableUpdateHandoffBridgeRecord = {
    version: 1,
    pid: identity.pid,
    startTime: identity.startTime,
    baseDir: environment.baseDir,
    stateDir: environment.stateDir,
    origin: `http://127.0.0.1:${port}`,
    token,
    updatedAt: DateTime.formatIso(yield* DateTime.now),
  };
  yield* Effect.promise(() =>
    replaceFileDurably(paths.desktopHandoffBridgeFile, formatJsonPretty(record)),
  );
  yield* Effect.addFinalizer(() =>
    Effect.promise(() =>
      removeBridgeRecordIfOwned(paths.desktopHandoffBridgeFile, identity.pid, identity.startTime),
    ),
  );

  return record;
});

/** Mounted in `apps/desktop/src/main.ts` so the Linux stable desktop accepts verified handoffs. */
export const layerDesktopStableUpdateHandoffBridge = Layer.effectDiscard(
  startDesktopStableUpdateHandoffBridge().pipe(Effect.asVoid),
);
