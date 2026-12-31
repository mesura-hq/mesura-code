// oxlint-disable effecttsgo/node-builtin-import -- Streaming binary package transfer, loopback bridge discovery, and durable single-use repair ledger use Node filesystem primitives matching verifyStablePackage.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as NodeStream from "@effect/platform-node/NodeStream";
import { AuthSessionId, EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ORCHESTRATION_PROTOCOL_VERSION } from "@t3tools/contracts/environment";
import {
  STABLE_UPDATE_COORDINATOR_ENV_ID,
  STABLE_UPDATE_PEER_ROUTES,
  StableUpdatePeerAttemptStateResponse,
  StableUpdatePeerCancelResponse,
  StableUpdatePeerHandoffRefusal,
  StableUpdatePeerHandoffResponse,
  StableUpdatePeerPreloadFinalizeResponse,
  StableUpdatePeerReceiptResponse,
  StableUpdatePeerRepairConfirmResponse,
  StableUpdatePeerStatusResponse,
  type StableUpdateConnectionKind,
  type StableUpdateHostPendingReason,
  type StableUpdateSupervisorRepairTarget,
} from "@t3tools/contracts/stableUpdates";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  findPendingStableUpdateAttempt,
  readCurrentProcessIdentity,
  readSelectedRevisionFile,
  STABLE_UPDATE_ROLE_ENV,
  stableUpdatePaths,
  trustedCoordinatorBindingPath,
  verifyStablePackage,
  type StableUpdateHostRole,
  type StableUpdatePreflightEvidence,
  type StableUpdateWorkState,
} from "@t3tools/shared/stableUpdateInstaller";
import { replaceFileDurably } from "@t3tools/shared/stableUpdateSnapshot";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProviderRuntimeRecovery from "../orchestration-v2/ProviderRuntimeRecoveryService.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import {
  clearHostAttemptClaim,
  collectRealLocalWorkSnapshot,
  inspectLocalHostAttemptState,
  isValidRevision,
  performLocalVigiliaHandoff,
  readLocalHostInstallationReceipt,
  StableUpdatePreCutBlockerError,
  writeHostAttemptClaim,
  type HostAttemptJournalState,
  type LocalWorkStateSnapshot,
  type StableUpdateHostObservation,
  type StableUpdateInstallerReceipt,
  type StableUpdateInstallerRequest,
} from "./distribution.ts";
import { cancelServerStableUpdateCut, prepareServerStableUpdateCut } from "./handoff.ts";
import * as Inventory from "./inventory.ts";
import {
  StableUpdateRepairConfirmRegistry,
  SupervisorPortError,
  type SupervisorPeerAuditDescriptor,
  type SupervisorPeerHostEvidence,
  type SupervisorPeerPort,
  type SupervisorPeerRepairConfirmRequest,
  type SupervisorPeerRepairContext,
} from "./supervisorTools.ts";
import { detectHostNetworkConnection, StableUpdateWorkEvidence } from "./workEvidence.ts";

const NO_STORE = { "cache-control": "no-store", pragma: "no-cache" } as const;
const MAX_JSON_BODY_BYTES = 128 * 1024;
const DEFAULT_MAX_PRELOAD_FILE_BYTES = 1024 * 1024 * 1024; // 1 GiB upper bound for AppImage artifacts.
const DEFAULT_PRELOAD_INCOMING_TTL_MS = 60 * 60 * 1_000;
const REPAIR_LEDGER_FILE_NAME = "peer-repair-ledger.json";
export const COORDINATOR_ENVIRONMENT_ID_HEADER = "x-mesura-coordinator-environment-id" as const;

const decodeUnknownJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const decodeStatusResponse = Schema.decodeUnknownEffect(StableUpdatePeerStatusResponse);
const decodePreloadFinalizeResponse = Schema.decodeUnknownEffect(
  StableUpdatePeerPreloadFinalizeResponse,
);
const decodeHandoffResponse = Schema.decodeUnknownEffect(StableUpdatePeerHandoffResponse);
const decodeCancelResponse = Schema.decodeUnknownEffect(StableUpdatePeerCancelResponse);
const decodeRepairConfirmResponse = Schema.decodeUnknownEffect(
  StableUpdatePeerRepairConfirmResponse,
);
const decodeReceiptResponse = Schema.decodeUnknownEffect(StableUpdatePeerReceiptResponse);
const decodeAttemptStateResponse = Schema.decodeUnknownEffect(StableUpdatePeerAttemptStateResponse);
const decodeHandoffRefusal = Schema.decodeUnknownEffect(StableUpdatePeerHandoffRefusal);

const TrustedCoordinatorBindingSchema = Schema.Struct({
  version: Schema.Literal(1),
  coordinatorEnvironmentId: Schema.String,
  sessionId: AuthSessionId,
  maintenanceAuthorized: Schema.Boolean,
});
export type TrustedStableUpdateCoordinatorBinding = typeof TrustedCoordinatorBindingSchema.Type;

const decodeTrustedCoordinatorBinding = Schema.decodeUnknownEffect(
  Schema.fromJsonString(TrustedCoordinatorBindingSchema),
);
const encodeTrustedCoordinatorBinding = Schema.encodeEffect(
  Schema.fromJsonString(TrustedCoordinatorBindingSchema),
);

const DesktopBridgeRecordSchema = Schema.Struct({
  version: Schema.Literal(1),
  pid: Schema.Int,
  startTime: Schema.String,
  baseDir: Schema.String,
  stateDir: Schema.String,
  origin: Schema.String,
  token: Schema.String,
  updatedAt: Schema.String,
});
const decodeDesktopBridgeRecord = Schema.decodeUnknownEffect(
  Schema.fromJsonString(DesktopBridgeRecordSchema),
);

const ServerControlRecordSchema = Schema.Struct({
  version: Schema.Literal(1),
  origin: Schema.String,
  token: Schema.String,
});
const decodeServerControlRecord = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ServerControlRecordSchema),
);

const DesktopBridgeResponseSchema = Schema.Struct({
  status: Schema.String,
  reason: Schema.optional(Schema.String),
});
const decodeDesktopBridgeResponse = Schema.decodeUnknownEffect(DesktopBridgeResponseSchema);

class PeerTransportIoError extends Schema.TaggedError<PeerTransportIoError>()(
  "PeerTransportIoError",
  {
    operation: Schema.String,
    cause: Schema.Defect(),
  },
) {}

type RepairLedgerEntryStatus = "in-flight" | "applied";

interface RepairLedgerEntry {
  readonly key: string;
  readonly updateId: string;
  readonly requestId: string;
  readonly attemptId: string;
  readonly threadId: string;
  readonly originalRunId: string;
  readonly status: RepairLedgerEntryStatus;
  readonly updatedAt: string;
}

interface RepairLedgerState {
  readonly version: 1;
  readonly entries: Readonly<Record<string, RepairLedgerEntry>>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSafeRelativePath(relPath: string): boolean {
  if (relPath.trim() === "" || relPath.includes("\0") || NodePath.isAbsolute(relPath)) {
    return false;
  }
  const segments = relPath.split(/[\\/]/u);
  return segments.every((segment) => segment !== "" && segment !== "." && segment !== "..");
}

function isDevOrLabEnvironment(env: Readonly<NodeJS.ProcessEnv>, baseDir: string): boolean {
  const channel = env.MESURA_CHANNEL?.trim().toLowerCase();
  if (channel === "dev" || channel === "lab") return true;
  const baseName = NodePath.basename(baseDir).toLowerCase();
  return baseName === ".mesura-code-dev" || baseName === ".mesura-code-lab";
}

function preloadedRootDir(stateDir: string): string {
  return NodePath.join(stateDir, "stable-updates", "preloaded");
}

function preloadedIncomingDir(stateDir: string, revision: string): string {
  return NodePath.join(preloadedRootDir(stateDir), `${revision}.incoming`);
}

function preloadedRevisionDir(stateDir: string, revision: string): string {
  return NodePath.join(preloadedRootDir(stateDir), revision);
}

function repairLedgerPath(stateDir: string): string {
  return NodePath.join(stateDir, "stable-updates", REPAIR_LEDGER_FILE_NAME);
}

export { trustedCoordinatorBindingPath };

export const readTrustedCoordinatorBinding = Effect.fn(
  "StableUpdates.transport.readTrustedCoordinatorBinding",
)(function* (
  stateDir: string,
): Effect.fn.Return<TrustedStableUpdateCoordinatorBinding | undefined> {
  const filePath = trustedCoordinatorBindingPath(stateDir);
  const raw = yield* Effect.tryPromise({
    try: () => NodeFSP.readFile(filePath, "utf8"),
    catch: (cause) => new PeerTransportIoError({ operation: "read-binding", cause }),
  }).pipe(Effect.option);
  if (raw._tag === "None") return undefined;
  const decoded = yield* decodeTrustedCoordinatorBinding(raw.value).pipe(Effect.option);
  return decoded._tag === "Some" ? decoded.value : undefined;
});

export const writeTrustedCoordinatorBinding = Effect.fn(
  "StableUpdates.transport.writeTrustedCoordinatorBinding",
)(function* (stateDir: string, binding: TrustedStableUpdateCoordinatorBinding) {
  const filePath = trustedCoordinatorBindingPath(stateDir);
  const encoded = yield* encodeTrustedCoordinatorBinding(binding).pipe(
    Effect.mapError((cause) => new PeerTransportIoError({ operation: "encode-binding", cause })),
  );
  yield* Effect.tryPromise({
    try: () => replaceFileDurably(filePath, `${encoded}\n`),
    catch: (cause) => new PeerTransportIoError({ operation: "write-binding", cause }),
  });
});

async function readRepairLedger(stateDir: string): Promise<RepairLedgerState> {
  try {
    const raw: unknown = JSON.parse(await NodeFSP.readFile(repairLedgerPath(stateDir), "utf8"));
    if (isRecord(raw) && raw.version === 1 && isRecord(raw.entries)) {
      return {
        version: 1,
        entries: raw.entries as Readonly<Record<string, RepairLedgerEntry>>,
      };
    }
  } catch {
    // Missing or unreadable ledger starts empty.
  }
  return { version: 1, entries: {} };
}

async function writeRepairLedger(stateDir: string, state: RepairLedgerState): Promise<void> {
  await replaceFileDurably(repairLedgerPath(stateDir), `${JSON.stringify(state, null, 2)}\n`);
}

async function promotePreloadedRevisionAtomically(
  incomingDir: string,
  finalDir: string,
): Promise<void> {
  await NodeFSP.mkdir(NodePath.dirname(finalDir), { recursive: true, mode: 0o700 });
  if (!NodeFS.existsSync(finalDir)) {
    await NodeFSP.rename(incomingDir, finalDir);
    return;
  }
  const backupDir = `${finalDir}.prev-${NodeCrypto.randomBytes(6).toString("hex")}`;
  await NodeFSP.rename(finalDir, backupDir);
  try {
    await NodeFSP.rename(incomingDir, finalDir);
  } catch (cause) {
    await NodeFSP.rename(backupDir, finalDir).catch(() => undefined);
    throw cause;
  }
  await NodeFSP.rm(backupDir, { recursive: true, force: true }).catch(() => undefined);
}

/**
 * Bounds laptop preloaded storage: retains `retainRevisions`, the selected revision, and pending
 * local attempt revisions, while pruning superseded directories and expired `.incoming`/`.prev-*`.
 */
export async function pruneLaptopPreloadStorage(input: {
  readonly stateDir: string;
  readonly baseDir: string;
  readonly retainRevisions: ReadonlySet<string>;
  readonly activeIncomingRevision?: string;
  readonly nowMs: number;
  readonly incomingTtlMs?: number;
}): Promise<ReadonlyArray<string>> {
  const root = preloadedRootDir(input.stateDir);
  let entries: ReadonlyArray<NodeFS.Dirent>;
  try {
    entries = await NodeFSP.readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }

  const protectedRevisions = new Set<string>(input.retainRevisions);
  const selected = await readSelectedRevisionFile(input.baseDir, "").catch(() => "");
  if (isValidRevision(selected)) {
    protectedRevisions.add(selected);
  }
  const pendingAttempt = await findPendingStableUpdateAttempt(input.baseDir).catch(() => undefined);
  if (pendingAttempt?.state !== undefined) {
    if (isValidRevision(pendingAttempt.state.targetRevision)) {
      protectedRevisions.add(pendingAttempt.state.targetRevision);
    }
    if (isValidRevision(pendingAttempt.state.previousRevision)) {
      protectedRevisions.add(pendingAttempt.state.previousRevision);
    }
  }

  const incomingTtlMs = input.incomingTtlMs ?? DEFAULT_PRELOAD_INCOMING_TTL_MS;
  const removed: Array<string> = [];

  for (const entry of entries) {
    const fullPath = NodePath.join(root, entry.name);
    if (entry.name.endsWith(".incoming")) {
      const rev = entry.name.slice(0, -".incoming".length);
      if (rev === input.activeIncomingRevision) continue;
      const stat = await NodeFSP.stat(fullPath).catch(() => undefined);
      const ageMs = stat !== undefined ? input.nowMs - stat.mtimeMs : incomingTtlMs + 1;
      if (ageMs >= incomingTtlMs || !protectedRevisions.has(rev)) {
        await NodeFSP.rm(fullPath, { recursive: true, force: true }).catch(() => undefined);
        removed.push(entry.name);
      }
      continue;
    }
    if (entry.name.includes(".prev-")) {
      const stat = await NodeFSP.stat(fullPath).catch(() => undefined);
      const ageMs = stat !== undefined ? input.nowMs - stat.mtimeMs : incomingTtlMs + 1;
      if (ageMs >= incomingTtlMs) {
        await NodeFSP.rm(fullPath, { recursive: true, force: true }).catch(() => undefined);
        removed.push(entry.name);
      }
      continue;
    }
    if (isValidRevision(entry.name) && !protectedRevisions.has(entry.name)) {
      await NodeFSP.rm(fullPath, { recursive: true, force: true }).catch(() => undefined);
      removed.push(entry.name);
    }
  }

  return removed;
}

const refusal = (status: number, error: string, detail?: string) =>
  HttpServerResponse.jsonUnsafe(detail === undefined ? { error } : { error, detail }, {
    status,
    headers: NO_STORE,
  });

function mapBusyReason(work: StableUpdateWorkState | undefined): StableUpdateHostPendingReason {
  if (work === undefined) return "active-use";
  if (work.unsavedDrafts.length > 0) return "draft";
  if (work.activeTerminals.length > 0) return "terminal";
  return "active-use";
}

function mapDetailToPendingReason(detail: string | undefined): StableUpdateHostPendingReason {
  switch (detail) {
    case "draft":
      return "draft";
    case "terminal":
      return "terminal";
    case "metered":
      return "metered";
    case "unknown":
    case "unknown-network":
      return "unknown-network";
    case "offline":
      return "offline";
    case "incompatible":
      return "incompatible";
    case "blocker-timeout":
      return "blocker-timeout";
    case "package-identity":
    case "package-integrity":
    case "package_metadata_mismatch":
    case "migration":
    case "disk-space":
      return "verification-failed";
    default:
      return "active-use";
  }
}

export interface PeerStableUpdateLocalHooks {
  readonly role?: StableUpdateHostRole;
  readonly platform?: string;
  readonly arch?: string;
  readonly maxPreloadFileBytes?: number;
  readonly preloadIncomingTtlMs?: number;
  readonly trustedCoordinator?: TrustedStableUpdateCoordinatorBinding;
  readonly readInstalledRevision?: () => Effect.Effect<string>;
  readonly readConnectionKind?: () => Effect.Effect<StableUpdateConnectionKind>;
  readonly readWorkState?: () => Effect.Effect<StableUpdateWorkState | undefined>;
  readonly readWorkSnapshot?: () => Effect.Effect<LocalWorkStateSnapshot | undefined>;
  readonly performHandoff?: (input: {
    readonly updateId: string;
    readonly revision: string;
    readonly packageId: string;
    readonly expectedManifestSha256?: string;
    readonly packageDirectory: string;
    readonly work: StableUpdateWorkState;
    readonly allowRestartAfterDeferral?: boolean;
  }) => Effect.Effect<
    | { readonly status: "handed-off" | "provisional" }
    | { readonly status: "blocked" | "deferred" | "refused"; readonly reason: string }
  >;
  readonly cancelCut?: (
    updateId: string,
  ) => Effect.Effect<
    | { readonly status: "cancelled" | "not-found"; readonly admissionReopened: boolean }
    | { readonly status: "already-cut" }
  >;
  readonly readReceipt?: (
    updateId: string,
  ) => Effect.Effect<StableUpdateInstallerReceipt | undefined>;
  readonly readAttemptState?: (
    updateId: string,
  ) => Effect.Effect<{ readonly state: HostAttemptJournalState; readonly phase?: string }>;
  readonly confirmRepairAuthorization?: (
    input: SupervisorPeerRepairConfirmRequest,
  ) => Effect.Effect<{ readonly authorized: boolean; readonly reason?: string }>;
  readonly retryTurn?: (input: {
    readonly environmentId: string;
    readonly updateId: string;
    readonly threadId: ThreadId;
    readonly originalRunId: RunId;
  }) => Effect.Effect<void, SupervisorPortError>;
  /** Optional test hook to inject deterministic mid-stream disk failures without crashing Node. */
  readonly onWritePreloadChunk?: (bytesSoFar: number) => Promise<void>;
}

const isStableUpdatePreCutBlockerError = Schema.is(StableUpdatePreCutBlockerError);

/**
 * Authenticates paired-peer stable-update requests by binding to the pairing `sessionId`,
 * coordinator `environmentId`, and `maintenanceAuthorized` grant; rejects browsers and Dev/Lab.
 */
const admitStableUpdatePeer = Effect.fn("StableUpdates.transport.admitPeer")(function* (input: {
  readonly stateDir: string;
  readonly baseDir: string;
  readonly env: Readonly<NodeJS.ProcessEnv>;
  readonly trustedCoordinator?: TrustedStableUpdateCoordinatorBinding;
}) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  if (request.headers.origin !== undefined) {
    return refusal(403, "origin_not_allowed");
  }
  if (isDevOrLabEnvironment(input.env, input.baseDir)) {
    return refusal(403, "stable_role_disabled");
  }

  const binding =
    input.trustedCoordinator ?? (yield* readTrustedCoordinatorBinding(input.stateDir));
  if (
    binding === undefined ||
    !binding.maintenanceAuthorized ||
    binding.coordinatorEnvironmentId.trim() === ""
  ) {
    return refusal(403, "coordinator_not_configured");
  }

  const pinnedEnvCoordinatorId = input.env[STABLE_UPDATE_COORDINATOR_ENV_ID]?.trim() ?? "";
  if (
    pinnedEnvCoordinatorId.length > 0 &&
    binding.coordinatorEnvironmentId !== pinnedEnvCoordinatorId
  ) {
    return refusal(403, "untrusted_coordinator");
  }

  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const settings = yield* ServerSettings.ServerSettingsService;
  const client = yield* auth.authenticateMcpClient(request).pipe(Effect.option);
  if (client._tag === "None") {
    return refusal(401, "unauthorized");
  }
  if (!client.value.peerLink) {
    return refusal(403, "not_a_link_session");
  }
  if (settings.managedPolicy?.limits?.linkedEnvironments === false) {
    return refusal(403, "linked_environments_off");
  }

  // Bind strictly to authenticated pairing session identity + coordinator environmentId,
  // never to display label.
  const presentedEnvId = request.headers[COORDINATOR_ENVIRONMENT_ID_HEADER];
  if (
    client.value.sessionId !== binding.sessionId ||
    typeof presentedEnvId !== "string" ||
    presentedEnvId.trim() !== binding.coordinatorEnvironmentId
  ) {
    return refusal(403, "untrusted_coordinator");
  }

  return { request, client: client.value, binding };
});

const readJsonBody = Effect.fn("StableUpdates.transport.readJsonBody")(function* (
  request: HttpServerRequest.HttpServerRequest,
): Effect.fn.Return<Record<string, unknown> | undefined> {
  const text = yield* request.text.pipe(Effect.orElseSucceed(() => undefined));
  if (text === undefined || Buffer.byteLength(text, "utf8") > MAX_JSON_BODY_BYTES) {
    return undefined;
  }
  const parsed = yield* decodeUnknownJson(text).pipe(Effect.orElseSucceed(() => undefined));
  return isRecord(parsed) ? parsed : undefined;
});

/**
 * Streams an incoming artifact file directly into a scoped temporary FileHandle with a strict byte
 * cap and live mid-transfer network-metering checks. Using a scoped FileHandle eliminates
 * EventEmitter unhandled `'error'` races across the entire write lifetime and guarantees `.tmp-*`
 * cleanup on disk errors, chunked overflow, or metering changes.
 */
const streamPreloadBodyToFile = Effect.fn("StableUpdates.transport.streamPreloadBodyToFile")(
  function* (input: {
    readonly request: HttpServerRequest.HttpServerRequest;
    readonly destPath: string;
    readonly mode: number;
    readonly maxBytes: number;
    readonly checkConnection?: Effect.Effect<StableUpdateConnectionKind>;
    readonly onWriteChunk?: (bytesSoFar: number) => Promise<void>;
  }): Effect.fn.Return<
    | { readonly ok: true; readonly bytes: number }
    | {
        readonly ok: false;
        readonly status: number;
        readonly error: string;
        readonly detail?: string;
      }
  > {
    const contentLengthHeader = input.request.headers["content-length"];
    if (typeof contentLengthHeader === "string") {
      const declaredLength = Number.parseInt(contentLengthHeader, 10);
      if (Number.isFinite(declaredLength) && declaredLength > input.maxBytes) {
        return { ok: false as const, status: 413, error: "payload_too_large" };
      }
    }

    const tmpPath = `${input.destPath}.tmp-${NodeCrypto.randomBytes(6).toString("hex")}`;
    const preparedDir = yield* Effect.tryPromise({
      try: () => NodeFSP.mkdir(NodePath.dirname(input.destPath), { recursive: true, mode: 0o700 }),
      catch: (cause) => new PeerTransportIoError({ operation: "mkdir-preload", cause }),
    }).pipe(Effect.option);
    if (preparedDir._tag === "None") {
      return { ok: false as const, status: 500, error: "preload_write_failed" };
    }

    let totalBytes = 0;
    let overflowed = false;
    let abortedNetwork: StableUpdateConnectionKind | undefined;
    let renamed = false;

    const writeAll = async (handle: NodeFSP.FileHandle, chunk: Uint8Array): Promise<void> => {
      let offset = 0;
      while (offset < chunk.byteLength) {
        const { bytesWritten } = await handle.write(chunk, offset, chunk.byteLength - offset);
        if (bytesWritten <= 0) {
          throw new Error("Short write while streaming preload artifact.");
        }
        offset += bytesWritten;
      }
    };

    const streamExit = yield* Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* Effect.acquireRelease(
          Effect.tryPromise({
            try: () => NodeFSP.open(tmpPath, "wx", input.mode),
            catch: (cause) => new PeerTransportIoError({ operation: "open-preload-tmp", cause }),
          }),
          (openHandle) =>
            Effect.promise(async () => {
              await openHandle.close().catch(() => undefined);
              if (!renamed) {
                await NodeFSP.rm(tmpPath, { force: true }).catch(() => undefined);
              }
            }),
        );

        yield* input.request.stream.pipe(
          Stream.runForEach((chunk) =>
            Effect.gen(function* () {
              totalBytes += chunk.byteLength;
              if (totalBytes > input.maxBytes) {
                overflowed = true;
                return yield* new PeerTransportIoError({
                  operation: "preload-size-limit",
                  cause: new Error("Payload exceeds max preload size."),
                });
              }
              if (input.checkConnection !== undefined) {
                const liveConn = yield* input.checkConnection;
                if (liveConn !== "unmetered") {
                  abortedNetwork = liveConn;
                  return yield* new PeerTransportIoError({
                    operation: "preload-network-changed",
                    cause: new Error(`Link changed to ${liveConn} during preload.`),
                  });
                }
              }
              yield* Effect.tryPromise({
                try: async () => {
                  if (input.onWriteChunk !== undefined) {
                    await input.onWriteChunk(totalBytes);
                  }
                  await writeAll(handle, chunk);
                },
                catch: (cause) => new PeerTransportIoError({ operation: "preload-write", cause }),
              });
            }),
          ),
        );

        yield* Effect.tryPromise({
          try: async () => {
            await handle.sync();
            await handle.close();
            await NodeFSP.rename(tmpPath, input.destPath);
            renamed = true;
          },
          catch: (cause) => new PeerTransportIoError({ operation: "preload-finalize-file", cause }),
        });
      }),
    ).pipe(Effect.result);

    if (streamExit._tag === "Failure") {
      if (overflowed) {
        return { ok: false as const, status: 413, error: "payload_too_large" };
      }
      if (abortedNetwork !== undefined) {
        return {
          ok: false as const,
          status: 409,
          error: "network_not_unmetered",
          detail: abortedNetwork,
        };
      }
      return { ok: false as const, status: 500, error: "preload_write_failed" };
    }
    return { ok: true as const, bytes: totalBytes };
  },
);

/**
 * Builds the peer HTTP routes that let Vigilia inspect status, stream large package files
 * out-of-band (never in WebSocket snapshots), trigger verified local handoffs through the real
 * Phase 1 + Phase 2 desktop bridge or Vigilia installer, inspect attempt state, read durable
 * receipts, and execute single-use supervisor turn repairs.
 */
export function makePeerStableUpdateRoutes(hooks?: PeerStableUpdateLocalHooks) {
  const repairLock = Semaphore.makeUnsafe(1);
  const maxPreloadFileBytes = hooks?.maxPreloadFileBytes ?? DEFAULT_MAX_PRELOAD_FILE_BYTES;

  const resolveContext = Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const env = yield* HostProcess.Environment;
    const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
    const environmentId = yield* serverEnvironment.getEnvironmentId;
    const envRole = env[STABLE_UPDATE_ROLE_ENV]?.trim();
    const role: StableUpdateHostRole =
      hooks?.role ??
      (envRole === "vigilia" || envRole === "desktop"
        ? envRole
        : config.mode === "desktop"
          ? "desktop"
          : "vigilia");
    // oxlint-disable-next-line t3code/no-global-process-runtime -- Matches target host architecture for package verification.
    const platform = hooks?.platform ?? process.platform;
    // oxlint-disable-next-line t3code/no-global-process-runtime -- Matches target host architecture for package verification.
    const arch = hooks?.arch ?? process.arch;
    return { config, env, environmentId, role, platform, arch };
  });

  const readCurrentConnection = Effect.fn("StableUpdates.transport.readCurrentConnection")(
    function* (role: StableUpdateHostRole): Effect.fn.Return<StableUpdateConnectionKind> {
      if (hooks?.readConnectionKind !== undefined) {
        return yield* hooks.readConnectionKind();
      }
      if (role === "vigilia") {
        return "unmetered" as const;
      }
      // Authoritative receiving-host metering probe: NEVER let a remote browser's connection
      // report override the receiving laptop's own metered link state.
      return yield* detectHostNetworkConnection();
    },
  );

  const readCurrentWorkSnapshot = Effect.fn("StableUpdates.transport.readCurrentWorkSnapshot")(
    function* (): Effect.fn.Return<LocalWorkStateSnapshot | undefined> {
      if (hooks?.readWorkSnapshot !== undefined) {
        return yield* hooks.readWorkSnapshot();
      }
      if (hooks?.readWorkState !== undefined) {
        const work = yield* hooks.readWorkState();
        if (work === undefined) return undefined;
        return { work, observedAt: DateTime.formatIso(yield* DateTime.now) };
      }
      const terminalManager = yield* Effect.serviceOption(TerminalManager.TerminalManager);
      const evidenceService = yield* Effect.serviceOption(StableUpdateWorkEvidence);
      const terminals =
        terminalManager._tag === "Some"
          ? yield* terminalManager.value.listMetadata.pipe(Effect.orElseSucceed(() => undefined))
          : undefined;
      const clientWorkEvidence =
        evidenceService._tag === "Some" ? yield* evidenceService.value.readFresh() : undefined;
      return collectRealLocalWorkSnapshot({ terminals, clientWorkEvidence });
    },
  );

  const statusRoute = HttpRouter.add(
    "GET",
    STABLE_UPDATE_PEER_ROUTES.status,
    Effect.gen(function* () {
      const ctx = yield* resolveContext;
      const admitted = yield* admitStableUpdatePeer({
        stateDir: ctx.config.stateDir,
        baseDir: ctx.config.baseDir,
        env: ctx.env,
        ...(hooks?.trustedCoordinator === undefined
          ? {}
          : { trustedCoordinator: hooks.trustedCoordinator }),
      });
      if (HttpServerResponse.isHttpServerResponse(admitted)) return admitted;

      const installedRevision = yield* hooks?.readInstalledRevision !== undefined
        ? hooks.readInstalledRevision()
        : Effect.promise(() => readSelectedRevisionFile(ctx.config.baseDir, ""));
      const connection = yield* readCurrentConnection(ctx.role);
      const workSnapshot = yield* readCurrentWorkSnapshot();
      const sqlClient = yield* Effect.serviceOption(SqlClient.SqlClient);
      const activePhase1 =
        sqlClient._tag === "Some"
          ? yield* Inventory.findLatestActiveHostAttempt(sqlClient.value, ctx.environmentId).pipe(
              Effect.orElseSucceed(() => undefined),
            )
          : undefined;
      const activeAttempt =
        activePhase1 === undefined
          ? undefined
          : activePhase1.status === "draining"
            ? {
                updateId: activePhase1.updateId,
                phase: "waiting" as const,
                waitExpiresAt: activePhase1.deadlineAt,
                ...(activePhase1.blockers[0] === undefined
                  ? {}
                  : {
                      blocker: {
                        kind: activePhase1.blockers[0].kind,
                        threadId: activePhase1.blockers[0].threadId,
                        expiresAt: activePhase1.deadlineAt,
                      },
                    }),
              }
            : {
                updateId: activePhase1.updateId,
                phase: "cut" as const,
              };
      return HttpServerResponse.jsonUnsafe(
        {
          environmentId: ctx.environmentId,
          role: ctx.role,
          installedRevision,
          orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
          supportedProtocolVersions: [ORCHESTRATION_PROTOCOL_VERSION],
          connection,
          ...(workSnapshot === undefined ? {} : { work: workSnapshot.work }),
          ...(activeAttempt === undefined ? {} : { activeAttempt }),
        },
        { headers: NO_STORE },
      );
    }),
  );

  const preloadFileRoute = HttpRouter.add(
    "POST",
    STABLE_UPDATE_PEER_ROUTES.preloadFile,
    Effect.gen(function* () {
      const ctx = yield* resolveContext;
      const admitted = yield* admitStableUpdatePeer({
        stateDir: ctx.config.stateDir,
        baseDir: ctx.config.baseDir,
        env: ctx.env,
        ...(hooks?.trustedCoordinator === undefined
          ? {}
          : { trustedCoordinator: hooks.trustedCoordinator }),
      });
      if (HttpServerResponse.isHttpServerResponse(admitted)) return admitted;

      // Enforce unmetered policy at transfer time too, never trusting the caller alone.
      const connection = yield* readCurrentConnection(ctx.role);
      if (connection !== "unmetered") {
        return refusal(409, "network_not_unmetered", connection);
      }

      const params = new URLSearchParams(admitted.request.url.split("?", 2)[1] ?? "");
      const revision = params.get("revision") ?? "";
      const relPath = params.get("file") ?? "";
      const modeParam = params.get("executable") === "1" ? 0o700 : 0o600;
      if (!isValidRevision(revision) || !isSafeRelativePath(relPath)) {
        return refusal(400, "invalid_preload_file_request");
      }
      const incomingDir = preloadedIncomingDir(ctx.config.stateDir, revision);
      const destPath = NodePath.resolve(incomingDir, relPath);
      const relativeCheck = NodePath.relative(incomingDir, destPath);
      if (relativeCheck.startsWith("..") || NodePath.isAbsolute(relativeCheck)) {
        return refusal(400, "unsafe_path");
      }

      // Prune expired partial transfers before writing new incoming bytes.
      const nowMs = yield* Clock.currentTimeMillis;
      yield* Effect.promise(() =>
        pruneLaptopPreloadStorage({
          stateDir: ctx.config.stateDir,
          baseDir: ctx.config.baseDir,
          retainRevisions: new Set<string>([revision]),
          activeIncomingRevision: revision,
          nowMs,
          ...(hooks?.preloadIncomingTtlMs === undefined
            ? {}
            : { incomingTtlMs: hooks.preloadIncomingTtlMs }),
        }),
      );

      const streamed = yield* streamPreloadBodyToFile({
        request: admitted.request,
        destPath,
        mode: modeParam,
        maxBytes: maxPreloadFileBytes,
        checkConnection: readCurrentConnection(ctx.role),
        ...(hooks?.onWritePreloadChunk === undefined
          ? {}
          : { onWriteChunk: hooks.onWritePreloadChunk }),
      });
      if (!streamed.ok) {
        return refusal(streamed.status, streamed.error, streamed.detail);
      }
      return HttpServerResponse.jsonUnsafe(
        { ok: true, revision, file: relPath, bytes: streamed.bytes },
        { headers: NO_STORE },
      );
    }),
  );

  const preloadFinalizeRoute = HttpRouter.add(
    "POST",
    STABLE_UPDATE_PEER_ROUTES.preloadFinalize,
    Effect.gen(function* () {
      const ctx = yield* resolveContext;
      const admitted = yield* admitStableUpdatePeer({
        stateDir: ctx.config.stateDir,
        baseDir: ctx.config.baseDir,
        env: ctx.env,
        ...(hooks?.trustedCoordinator === undefined
          ? {}
          : { trustedCoordinator: hooks.trustedCoordinator }),
      });
      if (HttpServerResponse.isHttpServerResponse(admitted)) return admitted;

      const connection = yield* readCurrentConnection(ctx.role);
      if (connection !== "unmetered") {
        return refusal(409, "network_not_unmetered", connection);
      }

      const body = yield* readJsonBody(admitted.request);
      if (
        body === undefined ||
        !isValidRevision(body.revision) ||
        typeof body.expectedEnvironmentId !== "string" ||
        typeof body.expectedPackageId !== "string"
      ) {
        return refusal(400, "invalid_preload_finalize_request");
      }
      if (body.expectedEnvironmentId !== ctx.environmentId) {
        return refusal(403, "environment_mismatch");
      }

      const expectedManifestSha256 =
        typeof body.expectedManifestSha256 === "string" &&
        /^[0-9a-f]{64}$/u.test(body.expectedManifestSha256)
          ? body.expectedManifestSha256
          : undefined;
      const incomingDir = preloadedIncomingDir(ctx.config.stateDir, body.revision);
      const verified = yield* Effect.promise(() =>
        verifyStablePackage({
          packageDirectory: incomingDir,
          role: ctx.role,
          platform: ctx.platform,
          arch: ctx.arch,
        }),
      );
      if (
        !verified.ok ||
        verified.pkg.revision !== body.revision ||
        verified.pkg.packageId !== body.expectedPackageId ||
        (expectedManifestSha256 !== undefined &&
          verified.pkg.manifestSha256 !== expectedManifestSha256)
      ) {
        yield* Effect.promise(() =>
          NodeFSP.rm(incomingDir, { recursive: true, force: true }).catch(() => undefined),
        );
        return refusal(
          422,
          "package_verification_failed",
          verified.ok ? "package_metadata_mismatch" : verified.reason,
        );
      }

      // Keep any previous verified copy intact until the verified replacement is atomically swapped in.
      const finalDir = preloadedRevisionDir(ctx.config.stateDir, body.revision);
      const promoted = yield* Effect.tryPromise({
        try: () => promotePreloadedRevisionAtomically(incomingDir, finalDir),
        catch: (cause) => new PeerTransportIoError({ operation: "promote-preload", cause }),
      }).pipe(Effect.option);
      if (promoted._tag === "None") {
        yield* Effect.promise(() =>
          NodeFSP.rm(incomingDir, { recursive: true, force: true }).catch(() => undefined),
        );
        return refusal(500, "preload_promote_failed");
      }

      // Prune superseded preloaded revisions while preserving the newly promoted candidate,
      // coordinator-retained revisions, currently installed revision, and any recoverable attempt.
      const retainSet = new Set<string>([body.revision]);
      if (Array.isArray(body.retainRevisions)) {
        for (const rev of body.retainRevisions) {
          if (isValidRevision(rev)) retainSet.add(rev);
        }
      }
      const pruneNowMs = yield* Clock.currentTimeMillis;
      yield* Effect.promise(() =>
        pruneLaptopPreloadStorage({
          stateDir: ctx.config.stateDir,
          baseDir: ctx.config.baseDir,
          retainRevisions: retainSet,
          nowMs: pruneNowMs,
          ...(hooks?.preloadIncomingTtlMs === undefined
            ? {}
            : { incomingTtlMs: hooks.preloadIncomingTtlMs }),
        }),
      );

      return HttpServerResponse.jsonUnsafe(
        {
          ok: true,
          packageDirectory: finalDir,
          packageId: verified.pkg.packageId,
          sha256: verified.pkg.sha256,
          manifestSha256: verified.pkg.manifestSha256,
        },
        { headers: NO_STORE },
      );
    }),
  );

  const handoffRoute = HttpRouter.add(
    "POST",
    STABLE_UPDATE_PEER_ROUTES.handoff,
    Effect.gen(function* () {
      const ctx = yield* resolveContext;
      const admitted = yield* admitStableUpdatePeer({
        stateDir: ctx.config.stateDir,
        baseDir: ctx.config.baseDir,
        env: ctx.env,
        ...(hooks?.trustedCoordinator === undefined
          ? {}
          : { trustedCoordinator: hooks.trustedCoordinator }),
      });
      if (HttpServerResponse.isHttpServerResponse(admitted)) return admitted;

      const body = yield* readJsonBody(admitted.request);
      if (
        body === undefined ||
        typeof body.updateId !== "string" ||
        body.updateId.trim() === "" ||
        !isValidRevision(body.revision) ||
        typeof body.packageId !== "string" ||
        body.packageId.trim() === "" ||
        typeof body.expectedEnvironmentId !== "string"
      ) {
        return refusal(400, "invalid_handoff_request");
      }
      if (body.expectedEnvironmentId !== ctx.environmentId) {
        return refusal(403, "environment_mismatch");
      }

      const updateId = body.updateId.trim();
      const revision = body.revision;
      const packageId = body.packageId;
      const allowRestartAfterDeferral = body.allowRestartAfterDeferral === true;
      const expectedManifestSha256 =
        typeof body.expectedManifestSha256 === "string" &&
        /^[0-9a-f]{64}$/u.test(body.expectedManifestSha256)
          ? body.expectedManifestSha256
          : undefined;
      const recovery = yield* Effect.serviceOption(
        ProviderRuntimeRecovery.ProviderRuntimeRecoveryService,
      );

      // Durable idempotency check before repeating any handoff.
      const existingAttempt = yield* hooks?.readAttemptState !== undefined
        ? hooks.readAttemptState(updateId)
        : inspectLocalHostAttemptState({
            baseDir: ctx.config.baseDir,
            environmentId: ctx.environmentId,
            updateId,
            ...(recovery._tag === "Some" ? { lifecycle: recovery.value.stableUpdates } : {}),
          });
      if (existingAttempt.state === "in-progress" || existingAttempt.state === "terminal") {
        return HttpServerResponse.jsonUnsafe(
          { ok: true, status: "handed-off" },
          { headers: NO_STORE },
        );
      }

      const packageDirectory = preloadedRevisionDir(ctx.config.stateDir, body.revision);
      const verified = yield* Effect.promise(() =>
        verifyStablePackage({
          packageDirectory,
          role: ctx.role,
          platform: ctx.platform,
          arch: ctx.arch,
        }),
      );
      if (
        !verified.ok ||
        verified.pkg.revision !== body.revision ||
        verified.pkg.packageId !== body.packageId ||
        (expectedManifestSha256 !== undefined &&
          verified.pkg.manifestSha256 !== expectedManifestSha256)
      ) {
        return refusal(
          422,
          "preload_missing_or_damaged",
          verified.ok ? "package_metadata_mismatch" : verified.reason,
        );
      }

      const workSnapshot = yield* readCurrentWorkSnapshot();
      const work = workSnapshot?.work;
      if (
        workSnapshot === undefined ||
        work === undefined ||
        work.unsavedDrafts.length > 0 ||
        work.activeTerminals.length > 0 ||
        work.inUse
      ) {
        return refusal(409, "host_busy", mapBusyReason(work));
      }

      if (hooks?.performHandoff !== undefined) {
        const result = yield* hooks.performHandoff({
          updateId,
          revision: body.revision,
          packageId: body.packageId,
          ...(expectedManifestSha256 === undefined ? {} : { expectedManifestSha256 }),
          packageDirectory,
          work,
          allowRestartAfterDeferral,
        });
        if (result.status === "blocked") {
          return refusal(409, "phase1_blocked", result.reason);
        }
        if (result.status === "deferred") {
          return refusal(409, "phase1_deferred", result.reason);
        }
        if (result.status === "provisional") {
          return HttpServerResponse.jsonUnsafe(
            { ok: true, status: "provisional" },
            { status: 202, headers: NO_STORE },
          );
        }
        if (result.status === "refused") {
          return refusal(409, "handoff_refused", result.reason);
        }
        return HttpServerResponse.jsonUnsafe(
          { ok: true, status: "handed-off" },
          { headers: NO_STORE },
        );
      }

      if (recovery._tag === "None") {
        return refusal(503, "recovery_service_unavailable");
      }

      if (ctx.role === "desktop") {
        // Desktop production path: persist durable receiver claim, run Phase 1 cut lifecycle
        // (without auto-restarting deferred attempts), require a valid server control callback,
        // and invoke the Electron loopback bridge to seal `cut` and stop backends.
        const existingPhase1 = yield* recovery.value.stableUpdates
          .read({ environmentId: ctx.environmentId, updateId })
          .pipe(Effect.orElseSucceed(() => undefined));
        if (existingPhase1?.status === "deferred" && !allowRestartAfterDeferral) {
          return refusal(409, "phase1_deferred", "blocker-timeout");
        }

        const owner = readCurrentProcessIdentity();
        if (owner === undefined) {
          return refusal(500, "missing_process_identity");
        }

        const claimNowIso = DateTime.formatIso(yield* DateTime.now);
        yield* Effect.promise(() =>
          writeHostAttemptClaim(ctx.config.baseDir, {
            version: 1,
            updateId,
            environmentId: ctx.environmentId,
            revision,
            packageId,
            manifestSha256: verified.pkg.manifestSha256,
            status: "claimed",
            owner,
            updatedAt: claimNowIso,
          }),
        );
        const clearClaim = () =>
          Effect.promise(() => clearHostAttemptClaim(ctx.config.baseDir, updateId));

        const prepared = yield* prepareServerStableUpdateCut({
          lifecycle: recovery.value.stableUpdates,
          environmentId: ctx.environmentId,
          attemptId: updateId,
          role: "desktop",
          packageDirectory,
          expectedPackageId: body.packageId,
          ...(expectedManifestSha256 === undefined ? {} : { expectedManifestSha256 }),
          platform: ctx.platform,
          arch: ctx.arch,
        }).pipe(Effect.option);
        if (prepared._tag === "None") {
          yield* clearClaim();
          return refusal(500, "phase1_prepare_failed");
        }
        if (prepared.value.status === "blocked") {
          yield* clearClaim();
          return refusal(409, "phase1_blocked", "active-use");
        }
        if (prepared.value.status === "deferred") {
          yield* clearClaim();
          return refusal(409, "phase1_deferred", "blocker-timeout");
        }
        if (prepared.value.status === "refused") {
          yield* clearClaim();
          return refusal(422, "preload_missing_or_damaged", prepared.value.reason);
        }

        const paths = stableUpdatePaths(ctx.config.baseDir, updateId, ctx.config.stateDir);
        const bridgeRaw = yield* Effect.tryPromise({
          try: () => NodeFSP.readFile(paths.desktopHandoffBridgeFile, "utf8"),
          catch: (cause) => new PeerTransportIoError({ operation: "read-desktop-bridge", cause }),
        }).pipe(Effect.option);
        const bridgeRecord =
          bridgeRaw._tag === "Some"
            ? yield* decodeDesktopBridgeRecord(bridgeRaw.value).pipe(Effect.option)
            : ({ _tag: "None" } as const);
        if (bridgeRecord._tag === "None") {
          yield* cancelServerStableUpdateCut({
            lifecycle: recovery.value.stableUpdates,
            environmentId: ctx.environmentId,
            attemptId: updateId,
          }).pipe(Effect.ignore);
          yield* clearClaim();
          return refusal(503, "desktop_handoff_bridge_unavailable");
        }

        const controlRaw = yield* Effect.tryPromise({
          try: () => NodeFSP.readFile(paths.serverControlFile, "utf8"),
          catch: (cause) => new PeerTransportIoError({ operation: "read-server-control", cause }),
        }).pipe(Effect.option);
        const controlRecord =
          controlRaw._tag === "Some"
            ? yield* decodeServerControlRecord(controlRaw.value).pipe(Effect.option)
            : ({ _tag: "None" } as const);
        // P1-14: Require a valid local server seal callback; never hand off to desktop bridge without it.
        if (controlRecord._tag === "None") {
          yield* cancelServerStableUpdateCut({
            lifecycle: recovery.value.stableUpdates,
            environmentId: ctx.environmentId,
            attemptId: updateId,
          }).pipe(Effect.ignore);
          yield* clearClaim();
          return refusal(503, "desktop_seal_callback_unavailable");
        }

        // P1-12: Preserve the genuine work-evidence observation timestamp rather than stamping `now`.
        const preflightEvidence: StableUpdatePreflightEvidence = {
          attemptId: updateId,
          environmentId: ctx.environmentId,
          revision: body.revision,
          packageId: body.packageId,
          owner,
          unsavedDrafts: work.unsavedDrafts,
          activeTerminals: work.activeTerminals,
          inUse: false,
          recordedAt: workSnapshot.observedAt,
        };

        const httpClientOpt = yield* Effect.serviceOption(HttpClient.HttpClient);
        if (httpClientOpt._tag === "None") {
          yield* cancelServerStableUpdateCut({
            lifecycle: recovery.value.stableUpdates,
            environmentId: ctx.environmentId,
            attemptId: updateId,
          }).pipe(Effect.ignore);
          yield* clearClaim();
          return refusal(503, "desktop_handoff_bridge_unavailable");
        }

        const bridgeReq = HttpClientRequest.post(
          `${bridgeRecord.value.origin}/_mesura/desktop/stable-update/handoff`,
        ).pipe(
          HttpClientRequest.setHeaders({
            "x-mesura-desktop-handoff-token": bridgeRecord.value.token,
          }),
          HttpClientRequest.bodyJsonUnsafe({
            attemptId: updateId,
            packageDirectory,
            environmentId: ctx.environmentId,
            phase1UpdateId: updateId,
            previousOwner: owner,
            preflightEvidence,
            sealCallbackUrl: `${controlRecord.value.origin}/_mesura/stable-update/seal-cut`,
            sealCallbackToken: controlRecord.value.token,
          }),
        );

        const bridgeRes = yield* httpClientOpt.value.execute(bridgeReq).pipe(Effect.option);
        if (bridgeRes._tag === "None") {
          yield* cancelServerStableUpdateCut({
            lifecycle: recovery.value.stableUpdates,
            environmentId: ctx.environmentId,
            attemptId: updateId,
          }).pipe(Effect.ignore);
          yield* clearClaim();
          return refusal(503, "desktop_handoff_bridge_unavailable");
        }
        if (bridgeRes.value.status === 202) {
          // P1-15: Provisional response before installer confirms `handoff-owned`.
          return HttpServerResponse.jsonUnsafe(
            { ok: true, status: "provisional" },
            { status: 202, headers: NO_STORE },
          );
        }
        if (bridgeRes.value.status === 200) {
          yield* Effect.promise(() =>
            writeHostAttemptClaim(ctx.config.baseDir, {
              version: 1,
              updateId,
              environmentId: ctx.environmentId,
              revision,
              packageId,
              manifestSha256: verified.pkg.manifestSha256,
              status: "handed-off",
              owner,
              updatedAt: claimNowIso,
            }),
          );
          return HttpServerResponse.jsonUnsafe(
            { ok: true, status: "handed-off" },
            { headers: NO_STORE },
          );
        }
        yield* cancelServerStableUpdateCut({
          lifecycle: recovery.value.stableUpdates,
          environmentId: ctx.environmentId,
          attemptId: updateId,
        }).pipe(Effect.ignore);
        yield* clearClaim();
        const bridgeJson = yield* bridgeRes.value.json.pipe(Effect.option);
        const bridgeDecoded =
          bridgeJson._tag === "Some"
            ? yield* decodeDesktopBridgeResponse(bridgeJson.value).pipe(Effect.option)
            : ({ _tag: "None" } as const);
        const refusalReason =
          bridgeDecoded._tag === "Some" ? bridgeDecoded.value.reason : "desktop_handoff_failed";
        const isWorkBlocker =
          refusalReason === "draft" ||
          refusalReason === "terminal" ||
          refusalReason === "active-use";
        return refusal(409, isWorkBlocker ? "phase1_blocked" : "handoff_refused", refusalReason);
      }

      const handoffExit = yield* performLocalVigiliaHandoff({
        lifecycle: recovery.value.stableUpdates,
        baseDir: ctx.config.baseDir,
        environmentId: ctx.environmentId,
        request: {
          environmentId: ctx.environmentId,
          updateId,
          revision: body.revision,
          packageId: body.packageId,
          ...(expectedManifestSha256 === undefined ? {} : { expectedManifestSha256 }),
          packageDirectory,
          allowRestartAfterDeferral,
        },
        work,
        workObservedAt: workSnapshot.observedAt,
        readFreshWorkState: readCurrentWorkSnapshot(),
        platform: ctx.platform,
        arch: ctx.arch,
      }).pipe(Effect.result);

      if (handoffExit._tag === "Failure") {
        if (isStableUpdatePreCutBlockerError(handoffExit.failure)) {
          const errorCode =
            handoffExit.failure.kind === "blocked"
              ? "phase1_blocked"
              : handoffExit.failure.kind === "deferred"
                ? "phase1_deferred"
                : "handoff_refused";
          return refusal(409, errorCode, handoffExit.failure.reason);
        }
        return refusal(500, "handoff_failed");
      }

      return HttpServerResponse.jsonUnsafe(
        { ok: true, status: "handed-off" },
        { headers: NO_STORE },
      );
    }),
  );

  const cancelRoute = HttpRouter.add(
    "POST",
    STABLE_UPDATE_PEER_ROUTES.cancel,
    Effect.gen(function* () {
      const ctx = yield* resolveContext;
      const admitted = yield* admitStableUpdatePeer({
        stateDir: ctx.config.stateDir,
        baseDir: ctx.config.baseDir,
        env: ctx.env,
        ...(hooks?.trustedCoordinator === undefined
          ? {}
          : { trustedCoordinator: hooks.trustedCoordinator }),
      });
      if (HttpServerResponse.isHttpServerResponse(admitted)) return admitted;

      const body = yield* readJsonBody(admitted.request);
      if (
        body === undefined ||
        typeof body.updateId !== "string" ||
        body.updateId.trim() === "" ||
        typeof body.expectedEnvironmentId !== "string"
      ) {
        return refusal(400, "invalid_cancel_request");
      }
      if (body.expectedEnvironmentId !== ctx.environmentId) {
        return refusal(403, "environment_mismatch");
      }
      const updateId = body.updateId.trim();
      const requireActive = body.requireActive === true;

      if (hooks?.cancelCut !== undefined) {
        const result = yield* hooks.cancelCut(updateId);
        if (result.status === "already-cut" || (requireActive && result.status === "not-found")) {
          return refusal(
            409,
            "cancel_not_allowed",
            result.status === "already-cut" ? "already_cut" : "not_draining",
          );
        }
        yield* Effect.promise(() => clearHostAttemptClaim(ctx.config.baseDir, updateId));
        return HttpServerResponse.jsonUnsafe(
          { ok: true, status: result.status, admissionReopened: result.admissionReopened },
          { headers: NO_STORE },
        );
      }

      const recovery = yield* Effect.serviceOption(
        ProviderRuntimeRecovery.ProviderRuntimeRecoveryService,
      );
      if (recovery._tag === "None") {
        return refusal(503, "recovery_service_unavailable");
      }

      const existing = yield* recovery.value.stableUpdates
        .read({ environmentId: ctx.environmentId, updateId })
        .pipe(Effect.orElseSucceed(() => undefined));
      if (existing === undefined) {
        if (requireActive) {
          return refusal(409, "cancel_not_allowed", "not_draining");
        }
        yield* Effect.promise(() => clearHostAttemptClaim(ctx.config.baseDir, updateId));
        return HttpServerResponse.jsonUnsafe(
          { ok: true, status: "not-found", admissionReopened: true },
          { headers: NO_STORE },
        );
      }
      if (existing.status === "cut" || existing.status === "recovering") {
        return refusal(409, "cancel_not_allowed", "already_cut");
      }

      const cancelExit = yield* cancelServerStableUpdateCut({
        lifecycle: recovery.value.stableUpdates,
        environmentId: ctx.environmentId,
        attemptId: updateId,
      }).pipe(Effect.result);
      if (cancelExit._tag === "Failure") {
        return refusal(409, "cancel_not_allowed", "already_cut");
      }
      yield* Effect.promise(() => clearHostAttemptClaim(ctx.config.baseDir, updateId));
      return HttpServerResponse.jsonUnsafe(
        { ok: true, status: "cancelled", admissionReopened: true },
        { headers: NO_STORE },
      );
    }),
  );

  const attemptStateRoute = HttpRouter.add(
    "GET",
    STABLE_UPDATE_PEER_ROUTES.attemptState,
    Effect.gen(function* () {
      const ctx = yield* resolveContext;
      const admitted = yield* admitStableUpdatePeer({
        stateDir: ctx.config.stateDir,
        baseDir: ctx.config.baseDir,
        env: ctx.env,
        ...(hooks?.trustedCoordinator === undefined
          ? {}
          : { trustedCoordinator: hooks.trustedCoordinator }),
      });
      if (HttpServerResponse.isHttpServerResponse(admitted)) return admitted;

      const params = new URLSearchParams(admitted.request.url.split("?", 2)[1] ?? "");
      const updateId = params.get("updateId")?.trim() ?? "";
      if (updateId === "") {
        return refusal(400, "invalid_attempt_state_request");
      }

      const recovery = yield* Effect.serviceOption(
        ProviderRuntimeRecovery.ProviderRuntimeRecoveryService,
      );
      const attemptState = yield* hooks?.readAttemptState !== undefined
        ? hooks.readAttemptState(updateId)
        : inspectLocalHostAttemptState({
            baseDir: ctx.config.baseDir,
            environmentId: ctx.environmentId,
            updateId,
            ...(recovery._tag === "Some" ? { lifecycle: recovery.value.stableUpdates } : {}),
          });
      return HttpServerResponse.jsonUnsafe(attemptState, { headers: NO_STORE });
    }),
  );

  const receiptRoute = HttpRouter.add(
    "GET",
    STABLE_UPDATE_PEER_ROUTES.receipt,
    Effect.gen(function* () {
      const ctx = yield* resolveContext;
      const admitted = yield* admitStableUpdatePeer({
        stateDir: ctx.config.stateDir,
        baseDir: ctx.config.baseDir,
        env: ctx.env,
        ...(hooks?.trustedCoordinator === undefined
          ? {}
          : { trustedCoordinator: hooks.trustedCoordinator }),
      });
      if (HttpServerResponse.isHttpServerResponse(admitted)) return admitted;

      const params = new URLSearchParams(admitted.request.url.split("?", 2)[1] ?? "");
      const updateId = params.get("updateId")?.trim() ?? "";
      if (updateId === "") {
        return refusal(400, "invalid_receipt_request");
      }

      const receipt = yield* hooks?.readReceipt !== undefined
        ? hooks.readReceipt(updateId)
        : Effect.serviceOption(ProviderRuntimeRecovery.ProviderRuntimeRecoveryService).pipe(
            Effect.flatMap((recovery) =>
              recovery._tag === "None"
                ? Effect.undefined
                : readLocalHostInstallationReceipt({
                    baseDir: ctx.config.baseDir,
                    environmentId: ctx.environmentId,
                    updateId,
                    lifecycle: recovery.value.stableUpdates,
                  }),
            ),
          );
      return HttpServerResponse.jsonUnsafe({ receipt: receipt ?? null }, { headers: NO_STORE });
    }),
  );

  const repairRoute = HttpRouter.add(
    "POST",
    STABLE_UPDATE_PEER_ROUTES.repair,
    Effect.gen(function* () {
      const ctx = yield* resolveContext;
      const admitted = yield* admitStableUpdatePeer({
        stateDir: ctx.config.stateDir,
        baseDir: ctx.config.baseDir,
        env: ctx.env,
        ...(hooks?.trustedCoordinator === undefined
          ? {}
          : { trustedCoordinator: hooks.trustedCoordinator }),
      });
      if (HttpServerResponse.isHttpServerResponse(admitted)) return admitted;

      const body = yield* readJsonBody(admitted.request);
      if (
        body === undefined ||
        typeof body.updateId !== "string" ||
        body.updateId.trim() === "" ||
        typeof body.environmentId !== "string" ||
        typeof body.threadId !== "string" ||
        body.threadId.trim() === "" ||
        typeof body.originalRunId !== "string" ||
        body.originalRunId.trim() === "" ||
        typeof body.requestId !== "string" ||
        body.requestId.trim() === "" ||
        typeof body.attemptId !== "string" ||
        body.attemptId.trim() === "" ||
        typeof body.expiresAt !== "string"
      ) {
        return refusal(400, "invalid_repair_request");
      }
      if (body.environmentId !== ctx.environmentId) {
        return refusal(403, "environment_mismatch");
      }
      const nowMs = yield* Clock.currentTimeMillis;
      const expiresAtMs = Date.parse(body.expiresAt);
      if (!Number.isFinite(expiresAtMs) || expiresAtMs <= nowMs) {
        return refusal(403, "repair_authorization_expired");
      }

      const updateId = body.updateId.trim();
      const requestId = body.requestId.trim();
      const attemptId = body.attemptId.trim();
      const threadId = ThreadId.make(body.threadId.trim());
      const originalRunId = RunId.make(body.originalRunId.trim());
      const key = `${updateId}:${requestId}`;

      const confirmRepairGrantAtCommit = Effect.fn(
        "StableUpdates.transport.confirmRepairGrantAtCommit",
      )(function* (
        req: SupervisorPeerRepairConfirmRequest,
      ): Effect.fn.Return<{ readonly authorized: boolean; readonly reason?: string }> {
        if (hooks?.confirmRepairAuthorization !== undefined) {
          return yield* hooks.confirmRepairAuthorization(req);
        }
        const peerLinksOpt = yield* Effect.serviceOption(PeerLinks.PeerLinks);
        const httpClientOpt = yield* Effect.serviceOption(HttpClient.HttpClient);
        if (peerLinksOpt._tag === "None" || httpClientOpt._tag === "None") {
          // Fail closed when the receiver cannot confirm live grant revocation with the coordinator.
          return { authorized: false, reason: "grant_authority_unavailable" };
        }
        const resolvedCoordinator = yield* peerLinksOpt.value
          .resolve(EnvironmentId.make(admitted.binding.coordinatorEnvironmentId))
          .pipe(Effect.option);
        if (resolvedCoordinator._tag === "None") {
          return { authorized: false, reason: "coordinator_unreachable" };
        }
        const confirmReq = HttpClientRequest.post(
          `${resolvedCoordinator.value.url}${STABLE_UPDATE_PEER_ROUTES.repairConfirm}`,
        ).pipe(
          HttpClientRequest.setHeaders({
            authorization: `Bearer ${resolvedCoordinator.value.token}`,
            [COORDINATOR_ENVIRONMENT_ID_HEADER]: ctx.environmentId,
          }),
          HttpClientRequest.bodyJsonUnsafe(req),
        );
        const confirmRes = yield* httpClientOpt.value.execute(confirmReq).pipe(Effect.option);
        if (confirmRes._tag === "None" || confirmRes.value.status !== 200) {
          return { authorized: false, reason: "grant_confirm_failed" };
        }
        const rawJson = yield* confirmRes.value.json.pipe(Effect.option);
        if (rawJson._tag === "None") {
          return { authorized: false, reason: "grant_confirm_invalid" };
        }
        const decoded = yield* decodeRepairConfirmResponse(rawJson.value).pipe(Effect.option);
        if (decoded._tag === "None") {
          return { authorized: false, reason: "grant_confirm_invalid" };
        }
        return {
          authorized: decoded.value.authorized,
          ...(decoded.value.reason === undefined ? {} : { reason: decoded.value.reason }),
        };
      });

      return yield* repairLock.withPermit(
        Effect.gen(function* () {
          // P1-16: Re-check expiry AFTER acquiring repairLock so a request queued behind another
          // operation cannot commit after its authorization expired.
          const commitNowMs = yield* Clock.currentTimeMillis;
          if (expiresAtMs <= commitNowMs) {
            return refusal(403, "repair_authorization_expired");
          }

          const ledger = yield* Effect.promise(() => readRepairLedger(ctx.config.stateDir));
          const existing = ledger.entries[key];
          if (existing !== undefined) {
            if (existing.status === "applied") {
              return HttpServerResponse.jsonUnsafe(
                { ok: true, status: "already-applied", requestId },
                { headers: NO_STORE },
              );
            }
            return refusal(409, "repair_uncertain");
          }

          // P1-16: Resolve current single-use grant claim & revocation (Stop / failover) at the
          // exact commit boundary inside repairLock before writing `in-flight` or retrying the turn.
          const confirmed = yield* confirmRepairGrantAtCommit({
            updateId,
            environmentId: ctx.environmentId,
            threadId,
            originalRunId,
            requestId,
            attemptId,
          });
          if (!confirmed.authorized) {
            return refusal(
              403,
              "repair_authorization_revoked",
              confirmed.reason ?? "revoked_at_commit",
            );
          }

          const startedAt = DateTime.formatIso(DateTime.makeUnsafe(commitNowMs));
          const inFlightLedger: RepairLedgerState = {
            version: 1,
            entries: {
              ...ledger.entries,
              [key]: {
                key,
                updateId,
                requestId,
                attemptId,
                threadId,
                originalRunId,
                status: "in-flight",
                updatedAt: startedAt,
              },
            },
          };
          yield* Effect.promise(() => writeRepairLedger(ctx.config.stateDir, inFlightLedger));

          const recoveryOpt = yield* Effect.serviceOption(
            ProviderRuntimeRecovery.ProviderRuntimeRecoveryService,
          );
          const executeRepair: Effect.Effect<void, SupervisorPortError> =
            hooks?.retryTurn !== undefined
              ? hooks.retryTurn({
                  environmentId: ctx.environmentId,
                  updateId,
                  threadId,
                  originalRunId,
                })
              : recoveryOpt._tag === "None"
                ? Effect.fail(
                    new SupervisorPortError({
                      operation: "repair",
                      reason: "recovery_service_unavailable",
                    }),
                  )
                : recoveryOpt.value.stableUpdates
                    .retryTurn(
                      { environmentId: ctx.environmentId, updateId },
                      { threadId, originalRunId },
                    )
                    .pipe(
                      Effect.mapError(
                        (cause) =>
                          new SupervisorPortError({
                            operation: "repair",
                            reason: cause.message,
                            cause,
                          }),
                      ),
                    );

          const result = yield* Effect.result(executeRepair);
          if (result._tag === "Failure") {
            return refusal(409, "repair_failed");
          }

          const finishedAt = DateTime.formatIso(yield* DateTime.now);
          const appliedLedger: RepairLedgerState = {
            version: 1,
            entries: {
              ...inFlightLedger.entries,
              [key]: {
                key,
                updateId,
                requestId,
                attemptId,
                threadId,
                originalRunId,
                status: "applied",
                updatedAt: finishedAt,
              },
            },
          };
          yield* Effect.promise(() => writeRepairLedger(ctx.config.stateDir, appliedLedger));
          return HttpServerResponse.jsonUnsafe(
            { ok: true, status: "applied", requestId },
            { headers: NO_STORE },
          );
        }),
      );
    }),
  );

  const repairConfirmRoute = HttpRouter.add(
    "POST",
    STABLE_UPDATE_PEER_ROUTES.repairConfirm,
    Effect.gen(function* () {
      const ctx = yield* resolveContext;
      const request = yield* HttpServerRequest.HttpServerRequest;
      if (request.headers.origin !== undefined) {
        return refusal(403, "origin_not_allowed");
      }
      if (isDevOrLabEnvironment(ctx.env, ctx.config.baseDir)) {
        return refusal(403, "stable_role_disabled");
      }
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const settings = yield* ServerSettings.ServerSettingsService;
      const client = yield* auth.authenticateMcpClient(request).pipe(Effect.option);
      if (client._tag === "None") {
        return refusal(401, "unauthorized");
      }
      if (!client.value.peerLink) {
        return refusal(403, "not_a_link_session");
      }
      if (settings.managedPolicy?.limits?.linkedEnvironments === false) {
        return refusal(403, "linked_environments_off");
      }
      const body = yield* readJsonBody(request);
      if (
        body === undefined ||
        typeof body.updateId !== "string" ||
        body.updateId.trim() === "" ||
        typeof body.environmentId !== "string" ||
        body.environmentId.trim() === "" ||
        typeof body.threadId !== "string" ||
        body.threadId.trim() === "" ||
        typeof body.originalRunId !== "string" ||
        body.originalRunId.trim() === "" ||
        typeof body.requestId !== "string" ||
        body.requestId.trim() === "" ||
        typeof body.attemptId !== "string" ||
        body.attemptId.trim() === ""
      ) {
        return refusal(400, "invalid_repair_confirm_request");
      }
      const presentedPeerEnvId = request.headers[COORDINATOR_ENVIRONMENT_ID_HEADER];
      if (
        typeof presentedPeerEnvId !== "string" ||
        presentedPeerEnvId.trim() !== body.environmentId.trim()
      ) {
        return refusal(403, "environment_mismatch");
      }
      const confirmReq: SupervisorPeerRepairConfirmRequest = {
        updateId: body.updateId.trim(),
        environmentId: body.environmentId.trim(),
        threadId: ThreadId.make(body.threadId.trim()),
        originalRunId: RunId.make(body.originalRunId.trim()),
        requestId: body.requestId.trim(),
        attemptId: body.attemptId.trim(),
      };
      const confirmResult =
        hooks?.confirmRepairAuthorization !== undefined
          ? yield* hooks.confirmRepairAuthorization(confirmReq)
          : yield* Effect.serviceOption(StableUpdateRepairConfirmRegistry).pipe(
              Effect.flatMap((registry) =>
                registry._tag === "None"
                  ? Effect.succeed({ authorized: false, reason: "supervisor_unavailable" })
                  : registry.value.confirm(confirmReq),
              ),
            );
      return HttpServerResponse.jsonUnsafe(confirmResult, { headers: NO_STORE });
    }),
  );

  return Layer.mergeAll(
    statusRoute,
    preloadFileRoute,
    preloadFinalizeRoute,
    handoffRoute,
    cancelRoute,
    attemptStateRoute,
    receiptRoute,
    repairRoute,
    repairConfirmRoute,
  );
}

/** Default production peer stable-update HTTP routes mounted on the server router. */
export const layerPeerStableUpdateRoutes = makePeerStableUpdateRoutes();

export interface PeerStableUpdateClient {
  readonly readHostStatus: (
    environmentId: string,
    fallbackInstalledRevision: string,
  ) => Effect.Effect<StableUpdateHostObservation>;
  readonly preloadPackage: (input: {
    readonly environmentId: string;
    readonly revision: string;
    readonly packageDirectory: string;
    readonly expectedManifestSha256?: string;
    readonly retainRevisions?: ReadonlyArray<string>;
    readonly role?: StableUpdateHostRole;
    readonly platform?: string;
    readonly arch?: string;
  }) => Effect.Effect<string, SupervisorPortError>;
  readonly handoff: (
    input: StableUpdateInstallerRequest,
  ) => Effect.Effect<
    { readonly status: "handed-off" | "provisional" },
    SupervisorPortError | StableUpdatePreCutBlockerError
  >;
  readonly cancelCut: (input: {
    readonly environmentId: string;
    readonly updateId: string;
  }) => Effect.Effect<void, SupervisorPortError>;
  readonly readAttemptState: (
    environmentId: string,
    updateId: string,
  ) => Effect.Effect<HostAttemptJournalState | "unreachable">;
  readonly readReceipt: (
    environmentId: string,
    updateId: string,
  ) => Effect.Effect<StableUpdateInstallerReceipt | undefined>;
  readonly repairTurn: (
    target: StableUpdateSupervisorRepairTarget,
    context?: SupervisorPeerRepairContext,
  ) => Effect.Effect<void, SupervisorPortError>;
}

/**
 * Paired peer HTTP client on Vigilia. Resolves the target host through `PeerLinks.resolve`
 * (verifying environment identity before sending any bearer token), sends Vigilia's own
 * `coordinatorEnvironmentId`, streams package files out-of-band over HTTP without buffering full
 * archives in RAM, and schema-decodes every untrusted peer response.
 */
export function makePeerStableUpdateClient(deps: {
  readonly coordinatorEnvironmentId: string;
  readonly peerLinks: PeerLinks.PeerLinks["Service"];
  readonly httpClient: HttpClient.HttpClient;
}): PeerStableUpdateClient {
  const resolveLink = Effect.fn("StableUpdates.peerClient.resolveLink")(function* (
    environmentId: string,
    operation: string,
  ) {
    return yield* deps.peerLinks.resolve(EnvironmentId.make(environmentId)).pipe(
      Effect.mapError(
        (cause) =>
          new SupervisorPortError({
            operation,
            reason: `Could not reach linked host ${environmentId}.`,
            cause,
          }),
      ),
    );
  });

  const peerHeaders = (token: string) => ({
    authorization: `Bearer ${token}`,
    [COORDINATOR_ENVIRONMENT_ID_HEADER]: deps.coordinatorEnvironmentId,
  });

  const readHostStatus = Effect.fn("StableUpdates.peerClient.readHostStatus")(function* (
    environmentId: string,
    fallbackInstalledRevision: string,
  ): Effect.fn.Return<StableUpdateHostObservation> {
    const resolved = yield* deps.peerLinks
      .resolve(EnvironmentId.make(environmentId))
      .pipe(Effect.option);
    if (resolved._tag === "None") {
      return {
        installedRevision: fallbackInstalledRevision,
        connection: "offline" as const,
        work: undefined,
      };
    }
    const request = HttpClientRequest.get(
      `${resolved.value.url}${STABLE_UPDATE_PEER_ROUTES.status}`,
    ).pipe(HttpClientRequest.setHeaders(peerHeaders(resolved.value.token)));
    const response = yield* deps.httpClient.execute(request).pipe(Effect.option);
    if (response._tag === "None" || response.value.status !== 200) {
      return {
        installedRevision: fallbackInstalledRevision,
        connection: "offline" as const,
        work: undefined,
      };
    }
    const rawJson = yield* response.value.json.pipe(Effect.option);
    if (rawJson._tag === "None") {
      return {
        installedRevision: fallbackInstalledRevision,
        connection: "unknown" as const,
        work: undefined,
      };
    }
    const decoded = yield* decodeStatusResponse(rawJson.value).pipe(Effect.option);
    if (decoded._tag === "None" || decoded.value.environmentId !== environmentId) {
      return {
        installedRevision: fallbackInstalledRevision,
        connection: "unknown" as const,
        work: undefined,
      };
    }
    const installedRevision = isValidRevision(decoded.value.installedRevision)
      ? decoded.value.installedRevision
      : fallbackInstalledRevision;
    return {
      installedRevision,
      ...(decoded.value.installedPackageId === undefined
        ? {}
        : { installedPackageId: decoded.value.installedPackageId }),
      ...(decoded.value.installedManifestSha256 === undefined
        ? {}
        : { installedManifestSha256: decoded.value.installedManifestSha256 }),
      ...(decoded.value.orchestrationProtocolVersion === undefined
        ? {}
        : { orchestrationProtocolVersion: decoded.value.orchestrationProtocolVersion }),
      ...(decoded.value.supportedProtocolVersions === undefined
        ? {}
        : { supportedProtocolVersions: decoded.value.supportedProtocolVersions }),
      connection: decoded.value.connection,
      work: decoded.value.work,
      ...(decoded.value.activeAttempt === undefined
        ? {}
        : { activeAttempt: decoded.value.activeAttempt }),
    };
  });

  const preloadPackage = Effect.fn("StableUpdates.peerClient.preloadPackage")(function* (input: {
    readonly environmentId: string;
    readonly revision: string;
    readonly packageDirectory: string;
    readonly expectedManifestSha256?: string;
    readonly retainRevisions?: ReadonlyArray<string>;
    readonly role?: StableUpdateHostRole;
    readonly platform?: string;
    readonly arch?: string;
  }): Effect.fn.Return<string, SupervisorPortError> {
    const resolved = yield* resolveLink(input.environmentId, "preload");
    const role = input.role ?? "desktop";
    // oxlint-disable-next-line t3code/no-global-process-runtime -- Matches target package architecture during transfer.
    const platform = input.platform ?? process.platform;
    // oxlint-disable-next-line t3code/no-global-process-runtime -- Matches target package architecture during transfer.
    const arch = input.arch ?? process.arch;
    const verified = yield* Effect.promise(() =>
      verifyStablePackage({
        packageDirectory: input.packageDirectory,
        role,
        platform,
        arch,
      }),
    );
    if (
      !verified.ok ||
      verified.pkg.revision !== input.revision ||
      (input.expectedManifestSha256 !== undefined &&
        verified.pkg.manifestSha256 !== input.expectedManifestSha256)
    ) {
      return yield* new SupervisorPortError({
        operation: "preload",
        reason: `Local package verification failed before transfer (${verified.ok ? "manifest-mismatch" : verified.reason}).`,
      });
    }

    const filesToUpload = new Set<string>(["manifest.json", verified.pkg.entrypoint]);
    for (const file of verified.pkg.files) {
      filesToUpload.add(file.path);
    }

    for (const relPath of filesToUpload) {
      const fullPath = NodePath.join(verified.pkg.packageDirectory, relPath);
      const stat = yield* Effect.tryPromise({
        try: () => NodeFSP.stat(fullPath),
        catch: (cause) =>
          new SupervisorPortError({
            operation: "preload",
            reason: `Failed to stat ${relPath} before peer transfer.`,
            cause,
          }),
      });
      const isExecutable = (stat.mode & 0o111) !== 0 ? "1" : "0";
      const uploadUrl = `${resolved.url}${STABLE_UPDATE_PEER_ROUTES.preloadFile}?revision=${encodeURIComponent(input.revision)}&file=${encodeURIComponent(relPath)}&executable=${isExecutable}`;
      const fileStream = NodeStream.fromReadable({
        evaluate: () => NodeFS.createReadStream(fullPath),
        onError: (cause) =>
          new SupervisorPortError({
            operation: "preload",
            reason: `Failed to stream ${relPath} during peer transfer.`,
            cause,
          }),
      });
      const uploadReq = HttpClientRequest.post(uploadUrl).pipe(
        HttpClientRequest.setHeaders({
          ...peerHeaders(resolved.token),
          "content-type": "application/octet-stream",
        }),
        HttpClientRequest.bodyStream(fileStream, {
          contentType: "application/octet-stream",
          contentLength: stat.size,
        }),
      );
      const uploadRes = yield* deps.httpClient.execute(uploadReq).pipe(
        Effect.mapError(
          (cause) =>
            new SupervisorPortError({
              operation: "preload",
              reason: `Failed to transfer ${relPath} to ${input.environmentId}.`,
              cause,
            }),
        ),
      );
      if (uploadRes.status !== 200) {
        return yield* new SupervisorPortError({
          operation: "preload",
          reason: `Peer rejected package file ${relPath} with HTTP ${uploadRes.status}.`,
        });
      }
    }

    const finalizeReq = HttpClientRequest.post(
      `${resolved.url}${STABLE_UPDATE_PEER_ROUTES.preloadFinalize}`,
    ).pipe(
      HttpClientRequest.setHeaders(peerHeaders(resolved.token)),
      HttpClientRequest.bodyJsonUnsafe({
        revision: input.revision,
        expectedEnvironmentId: input.environmentId,
        expectedPackageId: verified.pkg.packageId,
        expectedManifestSha256: verified.pkg.manifestSha256,
        ...(input.retainRevisions === undefined ? {} : { retainRevisions: input.retainRevisions }),
      }),
    );
    const finalizeRes = yield* deps.httpClient.execute(finalizeReq).pipe(
      Effect.mapError(
        (cause) =>
          new SupervisorPortError({
            operation: "preload",
            reason: `Failed to finalize preload on ${input.environmentId}.`,
            cause,
          }),
      ),
    );
    if (finalizeRes.status !== 200) {
      return yield* new SupervisorPortError({
        operation: "preload",
        reason: `Peer finalize failed with HTTP ${finalizeRes.status}.`,
      });
    }
    const rawFinalized = yield* finalizeRes.json.pipe(
      Effect.mapError(
        (cause) =>
          new SupervisorPortError({
            operation: "preload",
            reason: "Invalid JSON response from peer preload finalize.",
            cause,
          }),
      ),
    );
    const decoded = yield* decodePreloadFinalizeResponse(rawFinalized).pipe(
      Effect.mapError(
        (cause) =>
          new SupervisorPortError({
            operation: "preload",
            reason: "Peer preload finalize response did not match contract schema.",
            cause,
          }),
      ),
    );
    // P1-8: Compare returned packageId, entrypoint sha256, AND full manifestSha256 against the
    // locally verified release; never discard finalize digests.
    if (
      decoded.packageId !== verified.pkg.packageId ||
      decoded.sha256 !== verified.pkg.sha256 ||
      decoded.manifestSha256 !== verified.pkg.manifestSha256
    ) {
      return yield* new SupervisorPortError({
        operation: "preload",
        reason: `Peer finalized package digest mismatch for ${input.revision}.`,
      });
    }
    return decoded.packageDirectory;
  });

  const handoff = Effect.fn("StableUpdates.peerClient.handoff")(function* (
    input: StableUpdateInstallerRequest,
  ): Effect.fn.Return<
    { readonly status: "handed-off" | "provisional" },
    SupervisorPortError | StableUpdatePreCutBlockerError
  > {
    const resolved = yield* resolveLink(input.environmentId, "handoff");
    const req = HttpClientRequest.post(`${resolved.url}${STABLE_UPDATE_PEER_ROUTES.handoff}`).pipe(
      HttpClientRequest.setHeaders(peerHeaders(resolved.token)),
      HttpClientRequest.bodyJsonUnsafe({
        updateId: input.updateId,
        revision: input.revision,
        packageId: input.packageId,
        ...(input.expectedManifestSha256 === undefined
          ? {}
          : { expectedManifestSha256: input.expectedManifestSha256 }),
        expectedEnvironmentId: input.environmentId,
        allowRestartAfterDeferral: input.allowRestartAfterDeferral === true,
      }),
    );
    const res = yield* deps.httpClient.execute(req).pipe(
      Effect.mapError(
        (cause) =>
          new SupervisorPortError({
            operation: "handoff",
            reason: `Failed to dispatch handoff to ${input.environmentId}.`,
            cause,
          }),
      ),
    );
    if (res.status === 200 || res.status === 202) {
      const rawJson = yield* res.json.pipe(Effect.option);
      const parsed =
        rawJson._tag === "Some"
          ? yield* decodeHandoffResponse(rawJson.value).pipe(Effect.option)
          : ({ _tag: "None" } as const);
      const status =
        res.status === 202 || (parsed._tag === "Some" && parsed.value.status === "provisional")
          ? ("provisional" as const)
          : ("handed-off" as const);
      return { status };
    }
    if (res.status === 409 || res.status === 422) {
      const rawRefusal = yield* res.json.pipe(Effect.option);
      const parsed =
        rawRefusal._tag === "Some"
          ? yield* decodeHandoffRefusal(rawRefusal.value).pipe(Effect.option)
          : ({ _tag: "None" } as const);
      if (parsed._tag === "Some") {
        const { error, detail } = parsed.value;
        if (error === "phase1_deferred") {
          return yield* new StableUpdatePreCutBlockerError({
            kind: "deferred",
            reason: "blocker-timeout",
            message: `Peer ${input.environmentId} deferred cut at 5-minute blocker deadline.`,
          });
        }
        if (error === "phase1_blocked" || error === "host_busy") {
          return yield* new StableUpdatePreCutBlockerError({
            kind: "blocked",
            reason: mapDetailToPendingReason(detail),
            message: `Peer ${input.environmentId} blocked before cut (${error}:${detail ?? "active-use"}).`,
          });
        }
        if (error === "preload_missing_or_damaged") {
          return yield* new StableUpdatePreCutBlockerError({
            kind: "preload-damaged",
            reason: "verification-failed",
            message: `Peer ${input.environmentId} preloaded copy is missing or damaged (${detail ?? "package-integrity"}).`,
          });
        }
        if (error === "handoff_refused" || error === "package_verification_failed") {
          return yield* new StableUpdatePreCutBlockerError({
            kind: "refused",
            reason: mapDetailToPendingReason(detail),
            message: `Peer ${input.environmentId} refused pre-cut handoff (${error}:${detail ?? "refused"}).`,
          });
        }
      }
    }
    return yield* new SupervisorPortError({
      operation: "handoff",
      reason: `Peer ${input.environmentId} returned HTTP ${res.status} for handoff.`,
    });
  });

  const cancelCut = Effect.fn("StableUpdates.peerClient.cancelCut")(function* (input: {
    readonly environmentId: string;
    readonly updateId: string;
    readonly requireActive?: boolean;
  }): Effect.fn.Return<void, SupervisorPortError> {
    const resolved = yield* resolveLink(input.environmentId, "cancel");
    const req = HttpClientRequest.post(`${resolved.url}${STABLE_UPDATE_PEER_ROUTES.cancel}`).pipe(
      HttpClientRequest.setHeaders(peerHeaders(resolved.token)),
      HttpClientRequest.bodyJsonUnsafe({
        updateId: input.updateId,
        expectedEnvironmentId: input.environmentId,
        ...(input.requireActive === true ? { requireActive: true } : {}),
      }),
    );
    const res = yield* deps.httpClient.execute(req).pipe(
      Effect.mapError(
        (cause) =>
          new SupervisorPortError({
            operation: "cancel",
            reason: `Failed to cancel pending cut on ${input.environmentId}.`,
            cause,
          }),
      ),
    );
    if (res.status !== 200) {
      return yield* new SupervisorPortError({
        operation: "cancel",
        reason: `Peer ${input.environmentId} refused cancellation with HTTP ${res.status}.`,
      });
    }
    const rawJson = yield* res.json.pipe(
      Effect.mapError(
        (cause) =>
          new SupervisorPortError({
            operation: "cancel",
            reason: `Invalid JSON response from ${input.environmentId} cancel endpoint.`,
            cause,
          }),
      ),
    );
    const decoded = yield* decodeCancelResponse(rawJson).pipe(
      Effect.mapError(
        (cause) =>
          new SupervisorPortError({
            operation: "cancel",
            reason: `Peer ${input.environmentId} cancel response did not match contract schema.`,
            cause,
          }),
      ),
    );
    if (!decoded.admissionReopened) {
      return yield* new SupervisorPortError({
        operation: "cancel",
        reason: `Peer ${input.environmentId} did not confirm admission reopened.`,
      });
    }
  });

  const readAttemptState = Effect.fn("StableUpdates.peerClient.readAttemptState")(function* (
    environmentId: string,
    updateId: string,
  ): Effect.fn.Return<HostAttemptJournalState | "unreachable"> {
    const resolved = yield* deps.peerLinks
      .resolve(EnvironmentId.make(environmentId))
      .pipe(Effect.option);
    if (resolved._tag === "None") return "unreachable" as const;
    const req = HttpClientRequest.get(
      `${resolved.value.url}${STABLE_UPDATE_PEER_ROUTES.attemptState}?updateId=${encodeURIComponent(updateId)}`,
    ).pipe(HttpClientRequest.setHeaders(peerHeaders(resolved.value.token)));
    const res = yield* deps.httpClient.execute(req).pipe(Effect.option);
    if (res._tag === "None" || res.value.status !== 200) return "unreachable" as const;
    const rawJson = yield* res.value.json.pipe(Effect.option);
    if (rawJson._tag === "None") return "unreachable" as const;
    const decoded = yield* decodeAttemptStateResponse(rawJson.value).pipe(Effect.option);
    return decoded._tag === "Some" ? decoded.value.state : ("unreachable" as const);
  });

  const readReceipt = Effect.fn("StableUpdates.peerClient.readReceipt")(function* (
    environmentId: string,
    updateId: string,
  ): Effect.fn.Return<StableUpdateInstallerReceipt | undefined> {
    const resolved = yield* deps.peerLinks
      .resolve(EnvironmentId.make(environmentId))
      .pipe(Effect.option);
    if (resolved._tag === "None") return undefined;
    const req = HttpClientRequest.get(
      `${resolved.value.url}${STABLE_UPDATE_PEER_ROUTES.receipt}?updateId=${encodeURIComponent(updateId)}`,
    ).pipe(HttpClientRequest.setHeaders(peerHeaders(resolved.value.token)));
    const res = yield* deps.httpClient.execute(req).pipe(Effect.option);
    if (res._tag === "None" || res.value.status !== 200) return undefined;
    const rawJson = yield* res.value.json.pipe(Effect.option);
    if (rawJson._tag === "None") return undefined;
    const decoded = yield* decodeReceiptResponse(rawJson.value).pipe(Effect.option);
    if (decoded._tag === "None" || decoded.value.receipt === null) {
      return undefined;
    }
    const rawReceipt = decoded.value.receipt;
    return {
      requestedRevision: rawReceipt.requestedRevision,
      installedRevision: rawReceipt.installedRevision,
      installation: rawReceipt.installation,
      ...(rawReceipt.startedAt === undefined ? {} : { startedAt: rawReceipt.startedAt }),
      finishedAt: rawReceipt.finishedAt,
      ...(rawReceipt.readyAt === undefined ? {} : { readyAt: rawReceipt.readyAt }),
      inventory: {
        environmentId: rawReceipt.inventory.environmentId,
        updateId: rawReceipt.inventory.updateId,
        packageId: rawReceipt.inventory.packageId,
        status: rawReceipt.inventory.status,
        blockers: rawReceipt.inventory.blockers,
        turns: rawReceipt.inventory.turns.map((turn) => ({
          threadId: turn.threadId,
          originalRunId: turn.originalRunId,
          ...(turn.continuationRunId === undefined
            ? {}
            : { continuationRunId: turn.continuationRunId }),
          outcome: turn.outcome,
        })),
      },
    };
  });

  const assertRepairAuthorized = Effect.fn("StableUpdates.peerClient.assertRepairAuthorized")(
    function* (context: SupervisorPeerRepairContext, stage: string) {
      const nowMs = yield* Clock.currentTimeMillis;
      const expiresAtMs = Date.parse(context.expiresAt);
      if (!Number.isFinite(expiresAtMs) || expiresAtMs <= nowMs) {
        return yield* new SupervisorPortError({
          operation: "repair",
          reason: `Supervisor repair authorization expired ${stage}.`,
        });
      }
      const stillAuthorized = yield* context.isStillAuthorized;
      if (!stillAuthorized) {
        return yield* new SupervisorPortError({
          operation: "repair",
          reason: `Supervisor repair authorization was revoked ${stage}.`,
        });
      }
    },
  );

  const repairTurn = Effect.fn("StableUpdates.peerClient.repairTurn")(function* (
    target: StableUpdateSupervisorRepairTarget,
    context?: SupervisorPeerRepairContext,
  ): Effect.fn.Return<void, SupervisorPortError> {
    if (context === undefined) {
      return yield* new SupervisorPortError({
        operation: "repair",
        reason: "Peer repair requires an explicit supervisor repair authorization context.",
      });
    }
    yield* assertRepairAuthorized(context, "before peer resolution");

    const resolved = yield* resolveLink(target.environmentId, "repair");

    // Re-check authorization and expiry AFTER peer resolution so a Stop/failover during resolution
    // never dispatches an unauthorized repair over the network.
    yield* assertRepairAuthorized(context, "during peer resolution");

    const req = HttpClientRequest.post(`${resolved.url}${STABLE_UPDATE_PEER_ROUTES.repair}`).pipe(
      HttpClientRequest.setHeaders(peerHeaders(resolved.token)),
      HttpClientRequest.bodyJsonUnsafe({
        updateId: target.updateId,
        environmentId: target.environmentId,
        threadId: target.threadId,
        originalRunId: target.originalRunId,
        attemptId: context.attemptId,
        requestId: context.requestId,
        expiresAt: context.expiresAt,
      }),
    );
    const res = yield* deps.httpClient.execute(req).pipe(
      Effect.mapError(
        (cause) =>
          new SupervisorPortError({
            operation: "repair",
            reason: `Failed to deliver single-use repair to ${target.environmentId}.`,
            cause,
          }),
      ),
    );
    if (res.status !== 200) {
      return yield* new SupervisorPortError({
        operation: "repair",
        reason: `Peer ${target.environmentId} refused repair with HTTP ${res.status}.`,
      });
    }
  });

  return {
    readHostStatus,
    preloadPackage,
    handoff,
    cancelCut,
    readAttemptState,
    readReceipt,
    repairTurn,
  };
}

/**
 * Adapts the coordinator and paired peer transport into `SupervisorPeerPort` for
 * `StableUpdateSupervisorPeerBridge`. Checks `isStillAuthorized` and `expiresAt` at delivery,
 * preserves single-use semantics, lists validated peer receipts for laptop-only audits, refreshes
 * peer inventory evidence after targeted recovery, and surfaces peer reconnect notifications.
 */
export function makeCoordinatorSupervisorPeerBridge<E>(input: {
  readonly environmentId: string;
  readonly readEvidence: (
    updateId: string,
  ) => Effect.Effect<SupervisorPeerHostEvidence | undefined, E>;
  readonly listAvailableUpdates?: Effect.Effect<ReadonlyArray<SupervisorPeerAuditDescriptor>, E>;
  readonly repairTurn: (
    target: StableUpdateSupervisorRepairTarget,
    context?: SupervisorPeerRepairContext,
  ) => Effect.Effect<void, SupervisorPortError>;
  readonly onRepairApplied?: (updateId: string) => Effect.Effect<void, E>;
  readonly subscribePeerReturned?: Stream.Stream<string>;
}): SupervisorPeerPort {
  const read = Effect.fn("StableUpdates.peerBridge.read")(function* (updateId: string) {
    return yield* input.readEvidence(updateId).pipe(
      Effect.mapError(
        (cause) =>
          new SupervisorPortError({
            operation: "read",
            reason: `Could not read validated peer evidence for ${updateId}.`,
            cause,
          }),
      ),
    );
  });

  const listAvailableUpdates =
    input.listAvailableUpdates === undefined
      ? undefined
      : input.listAvailableUpdates.pipe(
          Effect.mapError(
            (cause) =>
              new SupervisorPortError({
                operation: "list",
                reason: "Could not list validated peer update receipts.",
                cause,
              }),
          ),
        );

  const repair = Effect.fn("StableUpdates.peerBridge.repair")(function* (
    target: StableUpdateSupervisorRepairTarget,
    context?: SupervisorPeerRepairContext,
  ) {
    if (target.environmentId !== input.environmentId) {
      return yield* new SupervisorPortError({
        operation: "repair",
        reason: `Repair target ${target.environmentId} does not match bridged peer ${input.environmentId}.`,
      });
    }
    if (context !== undefined) {
      const nowMs = yield* Clock.currentTimeMillis;
      const expiresAtMs = Date.parse(context.expiresAt);
      if (!Number.isFinite(expiresAtMs) || expiresAtMs <= nowMs) {
        return yield* new SupervisorPortError({
          operation: "repair",
          reason: "Supervisor repair authorization expired at delivery.",
        });
      }
      const stillAuthorized = yield* context.isStillAuthorized;
      if (!stillAuthorized) {
        return yield* new SupervisorPortError({
          operation: "repair",
          reason: "Supervisor repair authorization is no longer active at delivery.",
        });
      }
    }
    yield* input.repairTurn(target, context);
    if (input.onRepairApplied !== undefined) {
      yield* input.onRepairApplied(target.updateId).pipe(Effect.ignore);
    }
  });

  return {
    environmentId: input.environmentId,
    read,
    ...(listAvailableUpdates === undefined ? {} : { listAvailableUpdates }),
    repair,
    ...(input.subscribePeerReturned === undefined
      ? {}
      : { subscribePeerReturned: input.subscribePeerReturned }),
  };
}
