// oxlint-disable effecttsgo/node-builtin-import -- Unique attempt id generation and deploy home fallback use Node crypto/os matching standalone installers.
import * as NodeCrypto from "node:crypto";
import * as NodeOS from "node:os";

import {
  EnvironmentId,
  ORCHESTRATION_PROTOCOL_VERSION,
  type AuthSessionId,
  type RunId,
  STABLE_UPDATE_BLOCKER_WAIT_MS,
  STABLE_UPDATE_CHECKS_API_BASE_URL_ENV,
  STABLE_UPDATE_LAPTOP_ENV_ID,
  STABLE_UPDATE_QUIET_PERIOD_MS,
  STABLE_UPDATE_SOURCE_REPO_ENV,
  STABLE_UPDATE_TRUSTED_SOURCE_DEFAULT,
  STABLE_UPDATE_TRUSTED_SOURCE_ENV,
  type StableUpdateAttempt,
  type StableUpdateBuildPriority,
  StableUpdateCoordinatorError,
  type StableUpdatePullRequest,
  type StableUpdatePullRequestInterval,
  type StableUpdateStatusSnapshot,
  type ThreadId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  readSelectedRevisionFile,
  STABLE_UPDATE_ROLE_ENV,
  type StableUpdateHostRole,
} from "@t3tools/shared/stableUpdateInstaller";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as PlatformError from "effect/PlatformError";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { HttpClient } from "effect/http";

import { prepareStableRevision } from "../../../../scripts/mesura-channel/stable/prepare.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProviderRuntimeRecovery from "../orchestration-v2/ProviderRuntimeRecoveryService.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as ServerRuntimeStartup from "../serverRuntimeStartup.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import {
  checkCandidateReconnectCompatibility,
  collectRealLocalWorkSnapshot,
  evaluateHostCutReadiness,
  inspectLocalHostAttemptState,
  isTrustedSourceOrigin,
  isValidRevision,
  performLocalVigiliaHandoff,
  readAuthoritativeCheckEvidence,
  readAuthoritativePullRequestsInterval,
  readLocalHostInstallationReceipt,
  readTrustedGitMainRevision,
  StableUpdatePreCutBlockerError,
  validateChecksEvidence,
  validateInstallerReceipt,
  verifyHostPackageOnDisk,
  verifyPreparedRelease,
  type HostAttemptJournalState,
  type LocalWorkStateSnapshot,
  type StableUpdateCheckEvidence,
  type StableUpdateHostObservation,
  type StableUpdateInstallerReceipt,
  type StableUpdateInstallerRequest,
} from "./distribution.ts";
import { cancelServerStableUpdateCut, type StableUpdateHandoffError } from "./handoff.ts";
import {
  buildStatusSnapshot,
  collectRetainedRevisions,
  findActiveAttempt,
  isHostTerminal,
  loadCoordinatorState,
  saveCoordinatorState,
  toPublicAttempt,
  toPublicHistory,
  type StoredCoordinatorState,
  type StoredHostAttemptRecord,
  type StoredPreparedRevision,
  type StoredStableUpdateAttempt,
} from "./history.ts";
import type { StableUpdateError } from "./inventory.ts";
import { StableUpdateSupervisorPeerBridge } from "./supervisor.ts";
import type {
  SupervisorPeerAuditDescriptor,
  SupervisorPeerHostEvidence,
  SupervisorPortError,
} from "./supervisorTools.ts";
import { makeCoordinatorSupervisorPeerBridge, makePeerStableUpdateClient } from "./transport.ts";
import { StableUpdateWorkEvidence } from "./workEvidence.ts";

export type StableUpdateCoordinatorPortError =
  | StableUpdateCoordinatorError
  | StableUpdatePreCutBlockerError
  | StableUpdateHandoffError
  | StableUpdateError
  | SupervisorPortError
  | PlatformError.PlatformError;

type PortEffect<A> = Effect.Effect<A, StableUpdateCoordinatorPortError>;

export interface StableUpdateAuthorizationActor {
  readonly sessionId: AuthSessionId | string;
  readonly clientSurface: string | null;
}

export interface StableUpdateBuildRequest {
  readonly revision: string;
  readonly priority: StableUpdateBuildPriority;
}

export type StableUpdateHandoffOutcome = void | { readonly status: "handed-off" | "provisional" };

export interface StableUpdateReconnectCompatibilityContext {
  readonly candidateProtocolVersions?: ReadonlyArray<number>;
  readonly hostObservation: StableUpdateHostObservation;
  readonly peerProtocolVersion?: number;
  readonly peerAlreadyOnCandidate: boolean;
}

export interface StableUpdateCoordinatorOptions {
  readonly stateDirectory: string;
  readonly source: string;
  readonly hosts: { readonly vigilia: string; readonly laptop: string };
  readonly readMain: PortEffect<string>;
  readonly build: (
    request: StableUpdateBuildRequest,
    context?: { readonly retainedRevisions: ReadonlyArray<string> },
  ) => PortEffect<{
    readonly source: string;
    readonly packages: Readonly<Record<string, string>>;
  }>;
  readonly readChecks: (revision: string) => PortEffect<StableUpdateCheckEvidence | undefined>;
  readonly readHost: (environmentId: string) => PortEffect<StableUpdateHostObservation>;
  readonly download: (input: {
    readonly environmentId: string;
    readonly revision: string;
    readonly packageDirectory: string;
    readonly expectedManifestSha256?: string;
    readonly retainedRevisions?: ReadonlyArray<string>;
  }) => PortEffect<string>;
  readonly handoff: (input: StableUpdateInstallerRequest) => PortEffect<StableUpdateHandoffOutcome>;
  readonly readInstallation: (
    environmentId: string,
    updateId: string,
  ) => PortEffect<StableUpdateInstallerReceipt | undefined>;
  readonly readPullRequests: (
    from: string,
    to: string,
  ) => PortEffect<readonly StableUpdatePullRequest[] | StableUpdatePullRequestInterval | undefined>;
  /** Verifies that the configured laptop target is pinned and linked before authorization. */
  readonly verifyTargetLaptop?: PortEffect<void>;
  /** Checks protocol reconnect compatibility right before cutting a host. */
  readonly checkReconnectCompatibility?: (
    environmentId: string,
    revision: string,
    context?: StableUpdateReconnectCompatibilityContext,
  ) => PortEffect<boolean>;
  /** Inspects a host's real installer journal / Phase 1 state to reconcile an uncertain handoff. */
  readonly readHostAttemptState?: (
    environmentId: string,
    updateId: string,
  ) => PortEffect<HostAttemptJournalState | "unreachable">;
  readonly cancelHostCut?: (input: {
    readonly environmentId: string;
    readonly updateId: string;
  }) => PortEffect<void>;
  readonly retryHostTurn?: (input: {
    readonly environmentId: string;
    readonly updateId: string;
    readonly threadId: ThreadId;
    readonly originalRunId?: RunId;
  }) => PortEffect<void>;
  readonly verifyDownloadedLocally?: boolean;
  readonly platform?: string;
  readonly arch?: string;
  readonly quietPeriodMs?: number;
  readonly blockerWaitTimeoutMs?: number;
}

export interface StableUpdateCoordinatorService {
  readonly reconcile: Effect.Effect<void, StableUpdateCoordinatorError>;
  readonly authorize: (input: {
    readonly revision: string;
    readonly actor: StableUpdateAuthorizationActor;
    readonly idempotencyKey?: string;
  }) => Effect.Effect<StableUpdateAttempt, StableUpdateCoordinatorError>;
  readonly history: Effect.Effect<ReadonlyArray<StableUpdateAttempt>, StableUpdateCoordinatorError>;
  readonly status: Effect.Effect<StableUpdateStatusSnapshot, StableUpdateCoordinatorError>;
  readonly cancel: (input: {
    readonly updateId: string;
    readonly environmentId?: string;
    readonly actor: StableUpdateAuthorizationActor;
  }) => Effect.Effect<StableUpdateAttempt, StableUpdateCoordinatorError>;
  readonly retry: (input: {
    readonly updateId: string;
    readonly environmentId: string;
    readonly threadId?: ThreadId;
    readonly originalRunId?: RunId;
    readonly actor: StableUpdateAuthorizationActor;
  }) => Effect.Effect<StableUpdateAttempt, StableUpdateCoordinatorError>;
  readonly readPeerEvidence: (
    updateId: string,
  ) => Effect.Effect<SupervisorPeerHostEvidence | undefined, StableUpdateCoordinatorError>;
  readonly refreshPeerEvidence: (
    updateId: string,
  ) => Effect.Effect<SupervisorPeerHostEvidence | undefined, StableUpdateCoordinatorError>;
  readonly listAvailablePeerUpdates: Effect.Effect<
    ReadonlyArray<SupervisorPeerAuditDescriptor>,
    StableUpdateCoordinatorError
  >;
  readonly subscribePeerReturned: Stream.Stream<string>;
}

export class StableUpdateCoordinator extends Context.Service<
  StableUpdateCoordinator,
  StableUpdateCoordinatorService
>()("t3/stableUpdates/coordinator/StableUpdateCoordinator") {}

const isStableUpdateCoordinatorError = Schema.is(StableUpdateCoordinatorError);
const isStableUpdatePreCutBlockerError = Schema.is(StableUpdatePreCutBlockerError);

function toCoordinatorError(reason: string, cause: unknown): StableUpdateCoordinatorError {
  const message = isStableUpdateCoordinatorError(cause)
    ? cause.message
    : cause instanceof Error
      ? cause.message
      : String(cause);
  return new StableUpdateCoordinatorError({ reason, message });
}

function assertInteractiveUserActor(
  actor: StableUpdateAuthorizationActor | undefined,
): Effect.Effect<
  { readonly sessionId: string; readonly clientSurface: string },
  StableUpdateCoordinatorError
> {
  if (
    actor === undefined ||
    typeof actor.sessionId !== "string" ||
    actor.sessionId.trim() === "" ||
    typeof actor.clientSurface !== "string" ||
    actor.clientSurface.trim() === ""
  ) {
    return Effect.fail(
      new StableUpdateCoordinatorError({
        reason: "unauthenticated-actor",
        message:
          "Explicit user authorization requires an authenticated interactive client session.",
      }),
    );
  }
  return Effect.succeed({
    sessionId: actor.sessionId.trim(),
    clientSurface: actor.clientSurface.trim(),
  });
}

function updateAttemptInList(
  attempts: ReadonlyArray<StoredStableUpdateAttempt>,
  updated: StoredStableUpdateAttempt,
): ReadonlyArray<StoredStableUpdateAttempt> {
  return attempts.map((entry) => (entry.updateId === updated.updateId ? updated : entry));
}

function updateHostInAttempt(
  attempt: StoredStableUpdateAttempt,
  updatedHost: StoredHostAttemptRecord,
): StoredStableUpdateAttempt {
  return {
    ...attempt,
    hosts: attempt.hosts.map((host) =>
      host.environmentId === updatedHost.environmentId ? updatedHost : host,
    ),
  };
}

function withKnownHostRevision(
  state: StoredCoordinatorState,
  environmentId: string,
  revision: string,
): StoredCoordinatorState {
  if (!isValidRevision(revision)) return state;
  if (state.knownHostRevisions[environmentId] === revision) return state;
  return {
    ...state,
    knownHostRevisions: {
      ...state.knownHostRevisions,
      [environmentId]: revision,
    },
  };
}

function withKnownHostProtocol(
  state: StoredCoordinatorState,
  environmentId: string,
  protocolVersion: number | undefined,
): StoredCoordinatorState {
  if (protocolVersion === undefined || !Number.isInteger(protocolVersion) || protocolVersion < 1) {
    return state;
  }
  const existing = state.knownHostProtocolVersions ?? {};
  if (existing[environmentId] === protocolVersion) return state;
  return {
    ...state,
    knownHostProtocolVersions: {
      ...existing,
      [environmentId]: protocolVersion,
    },
  };
}

function invalidateHostDownload(
  state: StoredCoordinatorState,
  environmentId: string,
  revision: string,
): StoredCoordinatorState {
  const hostDownloads = state.downloads[environmentId];
  if (hostDownloads === undefined || hostDownloads[revision] === undefined) return state;
  const nextHostDownloads: Record<string, (typeof hostDownloads)[string]> = {};
  for (const [rev, entry] of Object.entries(hostDownloads)) {
    if (rev !== revision) nextHostDownloads[rev] = entry;
  }
  return {
    ...state,
    downloads: {
      ...state.downloads,
      [environmentId]: nextHostDownloads,
    },
  };
}

function samePeerEvidence(
  left: SupervisorPeerHostEvidence | undefined,
  right: SupervisorPeerHostEvidence,
): boolean {
  if (left === undefined) return false;
  return (
    left.revision === right.revision &&
    left.installation === right.installation &&
    JSON.stringify(left.inventory) === JSON.stringify(right.inventory)
  );
}

type PreparedEnsureResult =
  | { readonly ok: true; readonly prepared: StoredPreparedRevision }
  | { readonly ok: false; readonly reason: string; readonly message: string };

/**
 * Creates a durable stable-update coordinator. `stateLock` guards only short state transitions;
 * builds, downloads, host RPCs, handoffs, cancellations, and PR lookups run outside `stateLock`.
 */
export const makeStableUpdateCoordinator = Effect.fn("StableUpdates.makeCoordinator")(function* (
  options: StableUpdateCoordinatorOptions,
): Effect.fn.Return<StableUpdateCoordinatorService, StableUpdateCoordinatorError, Scope.Scope> {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Target host defaults match runtime architecture.
  const platform = options.platform ?? process.platform;
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Target host defaults match runtime architecture.
  const arch = options.arch ?? process.arch;
  const quietPeriodMs = options.quietPeriodMs ?? STABLE_UPDATE_QUIET_PERIOD_MS;
  const blockerWaitTimeoutMs = options.blockerWaitTimeoutMs ?? STABLE_UPDATE_BLOCKER_WAIT_MS;
  const verifyDownloadedLocally = options.verifyDownloadedLocally ?? true;

  const initialState = yield* loadCoordinatorState(options.stateDirectory).pipe(
    Effect.mapError((error) => toCoordinatorError("state-load-failed", error)),
  );
  const stateRef = yield* Ref.make<StoredCoordinatorState>(initialState);
  const stateLock = Semaphore.makeUnsafe(1);
  const peerReturnedPubSub = yield* PubSub.unbounded<string>();

  // Deduplicated in-flight build jobs keyed by revision so a matching background build is reused
  // rather than duplicated or blocking unrelated actions.
  const inFlightBuildsRef = yield* Ref.make<
    ReadonlyMap<string, Deferred.Deferred<PreparedEnsureResult, StableUpdateCoordinatorError>>
  >(new Map());
  // Per-host semaphores serialize slow operations on ONE host without blocking the OTHER host or
  // blocking short state transitions like clicks and cancellations.
  const hostLocks = new Map<string, Semaphore.Semaphore>([
    [options.hosts.vigilia, Semaphore.makeUnsafe(1)],
    [options.hosts.laptop, Semaphore.makeUnsafe(1)],
  ]);
  const getHostLock = (environmentId: string): Semaphore.Semaphore => {
    let existing = hostLocks.get(environmentId);
    if (existing === undefined) {
      existing = Semaphore.makeUnsafe(1);
      hostLocks.set(environmentId, existing);
    }
    return existing;
  };

  /** Runs a short atomic read-modify-persist transition under `stateLock`. */
  const mutateState = <A>(
    fn: (
      current: StoredCoordinatorState,
    ) => Effect.Effect<readonly [StoredCoordinatorState, A], StableUpdateCoordinatorError>,
  ): Effect.Effect<A, StableUpdateCoordinatorError> =>
    stateLock.withPermit(
      Effect.gen(function* () {
        const current = yield* Ref.get(stateRef);
        const [next, value] = yield* fn(current);
        if (next !== current) {
          yield* saveCoordinatorState(options.stateDirectory, next).pipe(
            Effect.mapError((error) => toCoordinatorError("state-save-failed", error)),
          );
          yield* Ref.set(stateRef, next);
        }
        return value;
      }),
    );

  const hostRoleFor = (environmentId: string): StableUpdateHostRole =>
    environmentId === options.hosts.vigilia ? "vigilia" : "desktop";

  const verifyPreparedOnDisk = (prepared: StoredPreparedRevision) =>
    verifyPreparedRelease({
      revision: prepared.revision,
      trustedSource: options.source,
      observedSource: prepared.source,
      hosts: options.hosts,
      packages: {
        [options.hosts.vigilia]: prepared.packages[options.hosts.vigilia]?.packageDirectory ?? "",
        [options.hosts.laptop]: prepared.packages[options.hosts.laptop]?.packageDirectory ?? "",
      },
      platform,
      arch,
    });

  /**
   * Ensures `revision` is built and verified on disk OUTSIDE `stateLock`, deduplicating concurrent
   * callers for the same revision via `inFlightBuildsRef` (so a user click reuses a running
   * background build for the exact same revision).
   */
  const ensurePrepared = Effect.fn("StableUpdates.coordinator.ensurePrepared")(function* (
    revision: string,
    priority: StableUpdateBuildPriority,
  ): Effect.fn.Return<PreparedEnsureResult, StableUpdateCoordinatorError> {
    const existing = (yield* Ref.get(stateRef)).preparedRevisions[revision];
    if (existing !== undefined) {
      const verifiedExisting = yield* verifyPreparedOnDisk(existing);
      if (
        verifiedExisting.ok &&
        (existing.packages[options.hosts.vigilia]?.manifestSha256 === undefined ||
          verifiedExisting.vigilia.manifestSha256 ===
            existing.packages[options.hosts.vigilia]?.manifestSha256) &&
        (existing.packages[options.hosts.laptop]?.manifestSha256 === undefined ||
          verifiedExisting.laptop.manifestSha256 ===
            existing.packages[options.hosts.laptop]?.manifestSha256)
      ) {
        return { ok: true as const, prepared: existing };
      }
    }

    const joined = yield* stateLock.withPermit(
      Effect.gen(function* () {
        const activeMap = yield* Ref.get(inFlightBuildsRef);
        const alreadyRunning = activeMap.get(revision);
        if (alreadyRunning !== undefined) {
          return { owner: false as const, deferred: alreadyRunning };
        }
        const created = yield* Deferred.make<PreparedEnsureResult, StableUpdateCoordinatorError>();
        yield* Ref.update(inFlightBuildsRef, (current) => new Map(current).set(revision, created));
        return { owner: true as const, deferred: created };
      }),
    );

    if (!joined.owner) {
      return yield* Deferred.await(joined.deferred);
    }

    const runBuild = Effect.gen(function* (): Effect.fn.Return<
      PreparedEnsureResult,
      StableUpdateCoordinatorError
    > {
      const snapshot = yield* Ref.get(stateRef);
      const retained = [...collectRetainedRevisions(snapshot), revision];
      const builtResult = yield* Effect.result(
        options.build({ revision, priority }, { retainedRevisions: retained }),
      );
      if (builtResult._tag === "Failure") {
        return {
          ok: false as const,
          reason: "build-failed",
          message: `Build failed for revision ${revision}: ${String(builtResult.failure)}`,
        };
      }

      const verified = yield* verifyPreparedRelease({
        revision,
        trustedSource: options.source,
        observedSource: builtResult.success.source,
        hosts: options.hosts,
        packages: builtResult.success.packages,
        platform,
        arch,
      });
      if (!verified.ok) {
        return verified;
      }

      const nowIso = DateTime.formatIso(yield* DateTime.now);
      const prepared: StoredPreparedRevision = {
        revision,
        source: builtResult.success.source,
        priority,
        preparedAt: nowIso,
        packages: {
          [options.hosts.vigilia]: {
            packageDirectory: verified.vigilia.packageDirectory,
            packageId: verified.vigilia.packageId,
            sha256: verified.vigilia.sha256,
            manifestSha256: verified.vigilia.manifestSha256,
            ...(verified.vigilia.supportedProtocolVersions === undefined
              ? {}
              : { supportedProtocolVersions: verified.vigilia.supportedProtocolVersions }),
            ...(verified.vigilia.version === undefined
              ? {}
              : { version: verified.vigilia.version }),
          },
          [options.hosts.laptop]: {
            packageDirectory: verified.laptop.packageDirectory,
            packageId: verified.laptop.packageId,
            sha256: verified.laptop.sha256,
            manifestSha256: verified.laptop.manifestSha256,
            ...(verified.laptop.supportedProtocolVersions === undefined
              ? {}
              : { supportedProtocolVersions: verified.laptop.supportedProtocolVersions }),
            ...(verified.laptop.version === undefined ? {} : { version: verified.laptop.version }),
          },
        },
      };

      yield* mutateState((latest) =>
        Effect.succeed([
          {
            ...latest,
            preparedRevisions: {
              ...latest.preparedRevisions,
              [revision]: prepared,
            },
          },
          undefined,
        ] as const),
      );
      return { ok: true as const, prepared };
    });

    const exit = yield* Effect.exit(runBuild);
    yield* stateLock.withPermit(
      Ref.update(inFlightBuildsRef, (current) => {
        const next = new Map(current);
        next.delete(revision);
        return next;
      }),
    );
    yield* Deferred.done(joined.deferred, exit);
    return yield* exit;
  });

  const ensureDownloaded = Effect.fn("StableUpdates.coordinator.ensureDownloaded")(function* (
    environmentId: string,
    prepared: StoredPreparedRevision,
    pinned?: {
      readonly packageId?: string;
      readonly sha256?: string;
      readonly manifestSha256?: string;
    },
  ): Effect.fn.Return<
    | {
        readonly ok: true;
        readonly packageDirectory: string;
        readonly packageId: string;
        readonly manifestSha256?: string;
      }
    | { readonly ok: false; readonly reason: string; readonly message: string },
    StableUpdateCoordinatorError
  > {
    const targetPkg = prepared.packages[environmentId];
    if (targetPkg === undefined) {
      return {
        ok: false as const,
        reason: "missing-artifact",
        message: `No prepared package exists for ${environmentId} at ${prepared.revision}.`,
      };
    }
    const expectedPackageId = pinned?.packageId ?? targetPkg.packageId;
    const expectedSha256 = pinned?.sha256 ?? targetPkg.sha256;
    const expectedManifestSha256 = pinned?.manifestSha256 ?? targetPkg.manifestSha256;

    if (environmentId === options.hosts.vigilia) {
      const verifiedLocal = yield* verifyHostPackageOnDisk({
        packageDirectory: targetPkg.packageDirectory,
        role: "vigilia",
        platform,
        arch,
        expectedRevision: prepared.revision,
        expectedPackageId,
        expectedSha256,
        ...(expectedManifestSha256 === undefined ? {} : { expectedManifestSha256 }),
      });
      if (!verifiedLocal.ok) return verifiedLocal;
      return {
        ok: true as const,
        packageDirectory: verifiedLocal.pkg.packageDirectory,
        packageId: verifiedLocal.pkg.packageId,
        manifestSha256: verifiedLocal.pkg.manifestSha256,
      };
    }

    const current = yield* Ref.get(stateRef);
    const cached = current.downloads[environmentId]?.[prepared.revision];
    if (
      cached !== undefined &&
      cached.packageId === expectedPackageId &&
      (expectedManifestSha256 === undefined ||
        cached.manifestSha256 === undefined ||
        cached.manifestSha256 === expectedManifestSha256)
    ) {
      if (!verifyDownloadedLocally) {
        return {
          ok: true as const,
          packageDirectory: cached.packageDirectory,
          packageId: cached.packageId,
          ...(expectedManifestSha256 === undefined
            ? {}
            : { manifestSha256: expectedManifestSha256 }),
        };
      }
      const verifiedCached = yield* verifyHostPackageOnDisk({
        packageDirectory: cached.packageDirectory,
        role: "desktop",
        platform,
        arch,
        expectedRevision: prepared.revision,
        expectedPackageId,
        expectedSha256,
        ...(expectedManifestSha256 === undefined ? {} : { expectedManifestSha256 }),
      });
      if (verifiedCached.ok) {
        return {
          ok: true as const,
          packageDirectory: verifiedCached.pkg.packageDirectory,
          packageId: verifiedCached.pkg.packageId,
          manifestSha256: verifiedCached.pkg.manifestSha256,
        };
      }
    }

    // Re-verify source package on Vigilia right before transferring to laptop.
    const verifiedSource = yield* verifyHostPackageOnDisk({
      packageDirectory: targetPkg.packageDirectory,
      role: "desktop",
      platform,
      arch,
      expectedRevision: prepared.revision,
      expectedPackageId,
      expectedSha256,
      ...(expectedManifestSha256 === undefined ? {} : { expectedManifestSha256 }),
    });
    if (!verifiedSource.ok) return verifiedSource;

    const retainedRevisions = [...collectRetainedRevisions(current), prepared.revision];
    const downloadResult = yield* Effect.result(
      options.download({
        environmentId,
        revision: prepared.revision,
        packageDirectory: targetPkg.packageDirectory,
        expectedManifestSha256: verifiedSource.pkg.manifestSha256,
        retainedRevisions,
      }),
    );
    if (downloadResult._tag === "Failure") {
      return {
        ok: false as const,
        reason: "download-failed",
        message: `Download to ${environmentId} failed: ${String(downloadResult.failure)}`,
      };
    }

    let finalPackageDirectory = downloadResult.success;
    if (verifyDownloadedLocally) {
      const verifiedDownload = yield* verifyHostPackageOnDisk({
        packageDirectory: downloadResult.success,
        role: "desktop",
        platform,
        arch,
        expectedRevision: prepared.revision,
        expectedPackageId,
        expectedSha256,
        expectedManifestSha256: verifiedSource.pkg.manifestSha256,
      });
      if (!verifiedDownload.ok) return verifiedDownload;
      finalPackageDirectory = verifiedDownload.pkg.packageDirectory;
    }

    const nowIso = DateTime.formatIso(yield* DateTime.now);
    yield* mutateState((latest) => {
      const hostDownloads = latest.downloads[environmentId] ?? {};
      return Effect.succeed([
        {
          ...latest,
          downloads: {
            ...latest.downloads,
            [environmentId]: {
              ...hostDownloads,
              [prepared.revision]: {
                environmentId,
                revision: prepared.revision,
                packageDirectory: finalPackageDirectory,
                packageId: verifiedSource.pkg.packageId,
                sha256: verifiedSource.pkg.sha256,
                manifestSha256: verifiedSource.pkg.manifestSha256,
                downloadedAt: nowIso,
              },
            },
          },
        },
        undefined,
      ] as const);
    });
    return {
      ok: true as const,
      packageDirectory: finalPackageDirectory,
      packageId: verifiedSource.pkg.packageId,
      manifestSha256: verifiedSource.pkg.manifestSha256,
    };
  });

  /**
   * Reads and validates a host installation receipt OUTSIDE `stateLock` and returns the proposed
   * host update without mutating state yet. Handles both initial terminal receipt consumption AND
   * subsequent inventory refreshes for already-terminal laptop receipts (P1-18).
   */
  const fetchValidatedReceiptUpdate = Effect.fn("StableUpdates.coordinator.fetchReceiptUpdate")(
    function* (attempt: StoredStableUpdateAttempt, host: StoredHostAttemptRecord) {
      const isInitialConsume =
        host.status === "pending" &&
        (host.handoffState === "handed-off" || host.handoffState === "dispatching") &&
        host.handedOffPackageId !== undefined;
      const isLaptopEvidenceRefresh =
        host.environmentId === options.hosts.laptop &&
        (host.status === "committed" || host.status === "rolled-back") &&
        host.handedOffPackageId !== undefined &&
        (host.peerEvidence === undefined ||
          host.peerEvidence.installation === undefined ||
          host.peerEvidence.inventory.turns.some((turn) => turn.outcome === "pending"));
      if (!isInitialConsume && !isLaptopEvidenceRefresh) {
        return undefined;
      }

      const receiptResult = yield* Effect.result(
        options.readInstallation(host.environmentId, attempt.updateId),
      );
      if (receiptResult._tag === "Failure" || receiptResult.success === undefined) {
        return undefined;
      }
      const receipt = receiptResult.success;
      const expectedBaseline = host.cutPreviousRevision ?? host.previousRevision;
      const validation = validateInstallerReceipt({
        receipt,
        expectedEnvironmentId: host.environmentId,
        expectedUpdateId: attempt.updateId,
        expectedRevision: attempt.revision,
        expectedPreviousRevision: expectedBaseline,
        expectedPackageId: host.handedOffPackageId!,
      });
      if (!validation.ok) {
        if (!isInitialConsume) return undefined;
        return {
          kind: "invalid" as const,
          updateId: attempt.updateId,
          environmentId: host.environmentId,
        };
      }

      const peerEvidence: SupervisorPeerHostEvidence | undefined =
        host.environmentId === options.hosts.laptop
          ? {
              revision: receipt.installedRevision,
              installation: receipt.installation,
              inventory: receipt.inventory,
              findings: host.peerEvidence?.findings ?? [],
              rawLog: `${host.environmentId} ${receipt.installation} ${receipt.installedRevision}`,
            }
          : host.peerEvidence;

      if (
        isLaptopEvidenceRefresh &&
        peerEvidence !== undefined &&
        samePeerEvidence(host.peerEvidence, peerEvidence)
      ) {
        return undefined;
      }

      return {
        kind: "valid" as const,
        isInitialConsume,
        updateId: attempt.updateId,
        environmentId: host.environmentId,
        receipt,
        peerEvidence,
      };
    },
  );

  /**
   * Advances ONE host for the active authorized attempt inside its per-host lock (so Vigilia and
   * Laptop progress concurrently and never stall each other or user actions).
   */
  const advanceHostForActiveAttempt = Effect.fn("StableUpdates.coordinator.advanceHost")(function* (
    attemptId: string,
    hostId: string,
  ) {
    return yield* getHostLock(hostId).withPermit(
      Effect.gen(function* () {
        const snapshot = yield* Ref.get(stateRef);
        const currentAttempt = snapshot.attempts.find((entry) => entry.updateId === attemptId);
        let hostRecord = currentAttempt?.hosts.find((entry) => entry.environmentId === hostId);
        if (currentAttempt === undefined || hostRecord === undefined) return;

        // P1-10: Pending cancellation MUST be completed before any cut can ever proceed.
        if (hostRecord.cancelPending === true) {
          if (options.cancelHostCut === undefined) {
            yield* mutateState((latest) => {
              const att = latest.attempts.find((e) => e.updateId === attemptId);
              const h = att?.hosts.find((e) => e.environmentId === hostId);
              if (att === undefined || h === undefined || isHostTerminal(h.status)) {
                return Effect.succeed([latest, undefined] as const);
              }
              const cancelled: StoredHostAttemptRecord = {
                ...h,
                status: "cancelled",
                pendingReason: "cancelled",
                cancelPending: false,
              };
              return Effect.succeed([
                {
                  ...latest,
                  attempts: updateAttemptInList(
                    latest.attempts,
                    updateHostInAttempt(att, cancelled),
                  ),
                },
                undefined,
              ] as const);
            });
            return;
          }
          const cancelRes = yield* Effect.result(
            options.cancelHostCut({ environmentId: hostId, updateId: attemptId }),
          );
          if (cancelRes._tag === "Success") {
            yield* mutateState((latest) => {
              const att = latest.attempts.find((e) => e.updateId === attemptId);
              const h = att?.hosts.find((e) => e.environmentId === hostId);
              if (att === undefined || h === undefined || isHostTerminal(h.status)) {
                return Effect.succeed([latest, undefined] as const);
              }
              const cancelled: StoredHostAttemptRecord = {
                ...h,
                status: "cancelled",
                pendingReason: "cancelled",
                cancelPending: false,
              };
              return Effect.succeed([
                {
                  ...latest,
                  attempts: updateAttemptInList(
                    latest.attempts,
                    updateHostInAttempt(att, cancelled),
                  ),
                },
                undefined,
              ] as const);
            });
          }
          return;
        }

        if (hostRecord.status !== "pending") return;
        if (hostRecord.handoffState === "handed-off") return;

        // P1-6 & P1-15: Reconcile ambiguous or provisional `dispatching` states automatically
        // against the receiver's durable journal / claim on reconcile and reconnect!
        if (hostRecord.handoffState === "dispatching") {
          if (options.readHostAttemptState !== undefined) {
            const journalRes = yield* Effect.result(
              options.readHostAttemptState(hostId, attemptId),
            );
            const journalState =
              journalRes._tag === "Success" ? journalRes.success : ("unreachable" as const);
            if (journalState === "in-progress") {
              yield* mutateState((latest) => {
                const att = latest.attempts.find((e) => e.updateId === attemptId);
                const h = att?.hosts.find((e) => e.environmentId === hostId);
                if (
                  att === undefined ||
                  h === undefined ||
                  h.status !== "pending" ||
                  h.handoffState !== "dispatching"
                ) {
                  return Effect.succeed([latest, undefined] as const);
                }
                const promoted: StoredHostAttemptRecord = {
                  ...h,
                  handoffState: "handed-off",
                  pendingReason: "awaiting-receipt",
                };
                return Effect.succeed([
                  {
                    ...latest,
                    attempts: updateAttemptInList(
                      latest.attempts,
                      updateHostInAttempt(att, promoted),
                    ),
                  },
                  undefined,
                ] as const);
              });
              return;
            }
            if (journalState === "terminal") {
              const receiptUpdate = yield* fetchValidatedReceiptUpdate(currentAttempt, hostRecord);
              if (receiptUpdate !== undefined && receiptUpdate.kind === "valid") {
                const peerWake = yield* mutateState((latest) => {
                  const att = latest.attempts.find((e) => e.updateId === attemptId);
                  const h = att?.hosts.find((e) => e.environmentId === hostId);
                  if (att === undefined || h === undefined || isHostTerminal(h.status)) {
                    return Effect.succeed([latest, undefined] as const);
                  }
                  const completed: StoredHostAttemptRecord = {
                    ...h,
                    installedRevision: receiptUpdate.receipt.installedRevision,
                    status: receiptUpdate.receipt.installation,
                    handoffState: "handed-off",
                    ...(receiptUpdate.receipt.startedAt === undefined
                      ? {}
                      : { startedAt: receiptUpdate.receipt.startedAt }),
                    finishedAt: receiptUpdate.receipt.finishedAt,
                    ...(receiptUpdate.peerEvidence === undefined
                      ? {}
                      : { peerEvidence: receiptUpdate.peerEvidence }),
                  };
                  delete (completed as { pendingReason?: unknown }).pendingReason;
                  let next = withKnownHostRevision(
                    latest,
                    hostId,
                    receiptUpdate.receipt.installedRevision,
                  );
                  next = {
                    ...next,
                    attempts: updateAttemptInList(
                      next.attempts,
                      updateHostInAttempt(att, completed),
                    ),
                  };
                  return Effect.succeed([
                    next,
                    hostId === options.hosts.laptop ? attemptId : undefined,
                  ] as const);
                });
                if (peerWake !== undefined) {
                  yield* PubSub.publish(peerReturnedPubSub, peerWake);
                }
              }
              return;
            }
            if (journalState === "not-received") {
              // Receiver PROVED it never accepted the attempt: clear dispatching and continue to
              // replay the exact same attempt ID cleanly!
              const resetHost = yield* mutateState((latest) => {
                const att = latest.attempts.find((e) => e.updateId === attemptId);
                const h = att?.hosts.find((e) => e.environmentId === hostId);
                if (
                  att === undefined ||
                  h === undefined ||
                  h.status !== "pending" ||
                  h.handoffState !== "dispatching"
                ) {
                  return Effect.succeed([latest, undefined] as const);
                }
                const reset: StoredHostAttemptRecord = {
                  environmentId: h.environmentId,
                  role: h.role,
                  previousRevision: h.previousRevision,
                  installedRevision: h.installedRevision,
                  status: "pending",
                  handoffState: "not-started",
                  ...(h.expectedPackageId === undefined
                    ? {}
                    : { expectedPackageId: h.expectedPackageId }),
                  ...(h.expectedSha256 === undefined ? {} : { expectedSha256: h.expectedSha256 }),
                  ...(h.expectedManifestSha256 === undefined
                    ? {}
                    : { expectedManifestSha256: h.expectedManifestSha256 }),
                  ...(h.blockerWaitStartedAtMs === undefined
                    ? {}
                    : { blockerWaitStartedAtMs: h.blockerWaitStartedAtMs }),
                  ...(h.explicitRetryPending === undefined
                    ? {}
                    : { explicitRetryPending: h.explicitRetryPending }),
                  pullRequests: h.pullRequests,
                  ...(h.peerEvidence === undefined ? {} : { peerEvidence: h.peerEvidence }),
                };
                return Effect.succeed([
                  {
                    ...latest,
                    attempts: updateAttemptInList(latest.attempts, updateHostInAttempt(att, reset)),
                  },
                  reset,
                ] as const);
              });
              if (resetHost === undefined) return;
              hostRecord = resetHost;
            } else {
              // Unreachable: mark uncertain-handoff and retry reconciliation on next pass.
              yield* mutateState((latest) => {
                const att = latest.attempts.find((e) => e.updateId === attemptId);
                const h = att?.hosts.find((e) => e.environmentId === hostId);
                if (
                  att === undefined ||
                  h === undefined ||
                  h.status !== "pending" ||
                  h.handoffState !== "dispatching" ||
                  h.pendingReason === "uncertain-handoff"
                ) {
                  return Effect.succeed([latest, undefined] as const);
                }
                const flagged: StoredHostAttemptRecord = {
                  ...h,
                  pendingReason: "uncertain-handoff",
                };
                return Effect.succeed([
                  {
                    ...latest,
                    attempts: updateAttemptInList(
                      latest.attempts,
                      updateHostInAttempt(att, flagged),
                    ),
                  },
                  undefined,
                ] as const);
              });
              return;
            }
          } else {
            yield* mutateState((latest) => {
              const att = latest.attempts.find((e) => e.updateId === attemptId);
              const h = att?.hosts.find((e) => e.environmentId === hostId);
              if (
                att === undefined ||
                h === undefined ||
                h.status !== "pending" ||
                h.handoffState !== "dispatching" ||
                h.pendingReason === "uncertain-handoff"
              ) {
                return Effect.succeed([latest, undefined] as const);
              }
              const flagged: StoredHostAttemptRecord = {
                ...h,
                pendingReason: "uncertain-handoff",
              };
              return Effect.succeed([
                {
                  ...latest,
                  attempts: updateAttemptInList(latest.attempts, updateHostInAttempt(att, flagged)),
                },
                undefined,
              ] as const);
            });
            return;
          }
        }

        const prepared = (yield* Ref.get(stateRef)).preparedRevisions[currentAttempt.revision];
        if (
          prepared === undefined ||
          !isTrustedSourceOrigin(currentAttempt.source, options.source) ||
          currentAttempt.checksVerifiedForRevision !== currentAttempt.revision
        ) {
          return;
        }

        // Read live host observation OUTSIDE stateLock.
        const hostObsResult = yield* Effect.result(options.readHost(hostId));
        const hostObs: StableUpdateHostObservation =
          hostObsResult._tag === "Success"
            ? hostObsResult.success
            : {
                installedRevision: hostRecord.installedRevision,
                connection: "offline",
                work: undefined,
              };

        // P1-19: Refresh actual host baseline BEFORE claiming the attempt (even if a stale cached
        // SHA was recorded while offline), invalidating any stale PR interval when baseline moves!
        if (hostObs.connection !== "offline" && isValidRevision(hostObs.installedRevision)) {
          const updatedBaseline = yield* mutateState((latest) => {
            let next = withKnownHostRevision(latest, hostId, hostObs.installedRevision);
            next = withKnownHostProtocol(next, hostId, hostObs.orchestrationProtocolVersion);
            const att = next.attempts.find((e) => e.updateId === attemptId);
            const h = att?.hosts.find((e) => e.environmentId === hostId);
            if (
              att === undefined ||
              h === undefined ||
              h.status !== "pending" ||
              h.handoffState !== "not-started"
            ) {
              return Effect.succeed([next, h] as const);
            }
            if (h.previousRevision !== hostObs.installedRevision) {
              const refreshedHost: StoredHostAttemptRecord = {
                ...h,
                previousRevision: hostObs.installedRevision,
                installedRevision: hostObs.installedRevision,
                pullRequests: { complete: false, entries: [] },
              };
              next = {
                ...next,
                attempts: updateAttemptInList(
                  next.attempts,
                  updateHostInAttempt(att, refreshedHost),
                ),
              };
              return Effect.succeed([next, refreshedHost] as const);
            }
            return Effect.succeed([next, h] as const);
          });
          if (updatedBaseline !== undefined) {
            hostRecord = updatedBaseline;
          }
        }

        // P1-7: Skip the cut when the host ALREADY runs the exact authorized revision/package.
        if (
          hostObs.connection !== "offline" &&
          isValidRevision(hostObs.installedRevision) &&
          hostObs.installedRevision === currentAttempt.revision &&
          (hostObs.installedManifestSha256 === undefined ||
            hostRecord.expectedManifestSha256 === undefined ||
            hostObs.installedManifestSha256 === hostRecord.expectedManifestSha256)
        ) {
          const skippedAtIso = DateTime.formatIso(yield* DateTime.now);
          yield* mutateState((latest) => {
            const att = latest.attempts.find((e) => e.updateId === attemptId);
            const h = att?.hosts.find((e) => e.environmentId === hostId);
            if (
              att === undefined ||
              h === undefined ||
              h.status !== "pending" ||
              h.cancelPending === true
            ) {
              return Effect.succeed([latest, undefined] as const);
            }
            const alreadyCommitted: StoredHostAttemptRecord = {
              environmentId: h.environmentId,
              role: h.role,
              previousRevision: currentAttempt.revision,
              cutPreviousRevision: currentAttempt.revision,
              installedRevision: currentAttempt.revision,
              status: "committed",
              handoffState: "handed-off",
              finishedAt: skippedAtIso,
              pullRequests: { complete: true, entries: [] },
              ...(h.peerEvidence === undefined ? {} : { peerEvidence: h.peerEvidence }),
            };
            let next = withKnownHostRevision(latest, hostId, currentAttempt.revision);
            next = {
              ...next,
              attempts: updateAttemptInList(
                next.attempts,
                updateHostInAttempt(att, alreadyCommitted),
              ),
            };
            return Effect.succeed([next, undefined] as const);
          });
          return;
        }

        const readiness = evaluateHostCutReadiness(hostObs);
        if (!readiness.ready) {
          // P1-4: Capture FRESH clock time RIGHT WHEN the host reports the blocker!
          const blockerNowMs = yield* Clock.currentTimeMillis;
          if (!readiness.isBlocker) {
            yield* mutateState((latest) => {
              const att = latest.attempts.find((e) => e.updateId === attemptId);
              const h = att?.hosts.find((e) => e.environmentId === hostId);
              if (
                att === undefined ||
                h === undefined ||
                h.status !== "pending" ||
                h.cancelPending === true
              ) {
                return Effect.succeed([latest, undefined] as const);
              }
              const offlineHost: StoredHostAttemptRecord = {
                ...h,
                status: "pending",
                pendingReason: readiness.reason,
              };
              delete (offlineHost as { blockerWaitStartedAtMs?: unknown }).blockerWaitStartedAtMs;
              return Effect.succeed([
                {
                  ...latest,
                  attempts: updateAttemptInList(
                    latest.attempts,
                    updateHostInAttempt(att, offlineHost),
                  ),
                },
                undefined,
              ] as const);
            });
            return;
          }

          const latestHost = (yield* Ref.get(stateRef)).attempts
            .find((e) => e.updateId === attemptId)
            ?.hosts.find((e) => e.environmentId === hostId);
          if (
            latestHost === undefined ||
            latestHost.status !== "pending" ||
            latestHost.cancelPending
          ) {
            return;
          }
          const waitStartedAtMs = latestHost.blockerWaitStartedAtMs ?? blockerNowMs;
          if (blockerNowMs - waitStartedAtMs >= blockerWaitTimeoutMs) {
            let cancelConfirmed = true;
            if (options.cancelHostCut !== undefined) {
              const cancelExit = yield* Effect.result(
                options.cancelHostCut({ environmentId: hostId, updateId: attemptId }),
              );
              cancelConfirmed = cancelExit._tag === "Success";
            }
            yield* mutateState((latest) => {
              const att = latest.attempts.find((e) => e.updateId === attemptId);
              const h = att?.hosts.find((e) => e.environmentId === hostId);
              if (
                att === undefined ||
                h === undefined ||
                h.status !== "pending" ||
                h.cancelPending === true
              ) {
                return Effect.succeed([latest, undefined] as const);
              }
              const deferredHost: StoredHostAttemptRecord = {
                ...h,
                status: "deferred",
                pendingReason: readiness.reason,
                blockerWaitStartedAtMs: waitStartedAtMs,
                explicitRetryPending: false,
                ...(!cancelConfirmed ? { cancelPending: false } : {}),
                deferredAt: DateTime.formatIso(DateTime.makeUnsafe(blockerNowMs)),
              };
              return Effect.succeed([
                {
                  ...latest,
                  attempts: updateAttemptInList(
                    latest.attempts,
                    updateHostInAttempt(att, deferredHost),
                  ),
                },
                undefined,
              ] as const);
            });
          } else {
            yield* mutateState((latest) => {
              const att = latest.attempts.find((e) => e.updateId === attemptId);
              const h = att?.hosts.find((e) => e.environmentId === hostId);
              if (
                att === undefined ||
                h === undefined ||
                h.status !== "pending" ||
                h.cancelPending === true
              ) {
                return Effect.succeed([latest, undefined] as const);
              }
              const blockedHost: StoredHostAttemptRecord = {
                ...h,
                status: "pending",
                pendingReason: readiness.reason,
                blockerWaitStartedAtMs: waitStartedAtMs,
              };
              return Effect.succeed([
                {
                  ...latest,
                  attempts: updateAttemptInList(
                    latest.attempts,
                    updateHostInAttempt(att, blockedHost),
                  ),
                },
                undefined,
              ] as const);
            });
          }
          return;
        }

        // Enforce unmetered policy whenever the laptop still needs the pinned revision transferred.
        if (hostId === options.hosts.laptop) {
          const cachedDownload = (yield* Ref.get(stateRef)).downloads[hostId]?.[
            currentAttempt.revision
          ];
          if (cachedDownload === undefined && hostObs.connection !== "unmetered") {
            yield* mutateState((latest) => {
              const att = latest.attempts.find((e) => e.updateId === attemptId);
              const h = att?.hosts.find((e) => e.environmentId === hostId);
              if (
                att === undefined ||
                h === undefined ||
                h.status !== "pending" ||
                h.cancelPending === true
              ) {
                return Effect.succeed([latest, undefined] as const);
              }
              const networkHost: StoredHostAttemptRecord = {
                ...h,
                status: "pending",
                pendingReason: hostObs.connection === "metered" ? "metered" : "unknown-network",
              };
              return Effect.succeed([
                {
                  ...latest,
                  attempts: updateAttemptInList(
                    latest.attempts,
                    updateHostInAttempt(att, networkHost),
                  ),
                },
                undefined,
              ] as const);
            });
            return;
          }
        }

        // P1-9: Check candidate reconnect compatibility against clients & remaining peer version.
        {
          const latestForCompat = yield* Ref.get(stateRef);
          const otherHostId =
            hostId === options.hosts.vigilia ? options.hosts.laptop : options.hosts.vigilia;
          const otherHostRecord = latestForCompat.attempts
            .find((e) => e.updateId === attemptId)
            ?.hosts.find((e) => e.environmentId === otherHostId);
          const candidateProtocolVersions = prepared.packages[hostId]?.supportedProtocolVersions;
          const peerProtocolVersion = latestForCompat.knownHostProtocolVersions?.[otherHostId];
          const peerAlreadyOnCandidate = otherHostRecord?.status === "committed";
          const compatOk =
            options.checkReconnectCompatibility !== undefined
              ? yield* Effect.result(
                  options.checkReconnectCompatibility(hostId, currentAttempt.revision, {
                    ...(candidateProtocolVersions === undefined
                      ? {}
                      : { candidateProtocolVersions }),
                    hostObservation: hostObs,
                    ...(peerProtocolVersion === undefined ? {} : { peerProtocolVersion }),
                    peerAlreadyOnCandidate,
                  }),
                ).pipe(Effect.map((res) => res._tag === "Success" && res.success))
              : candidateProtocolVersions !== undefined
                ? checkCandidateReconnectCompatibility({
                    targetRole: hostRecord.role,
                    candidateProtocolVersions,
                    ...(hostObs.orchestrationProtocolVersion === undefined
                      ? {}
                      : { localProtocolVersion: hostObs.orchestrationProtocolVersion }),
                    ...(peerProtocolVersion === undefined ? {} : { peerProtocolVersion }),
                    peerAlreadyOnCandidate,
                  })
                : true;
          if (!compatOk) {
            yield* mutateState((latest) => {
              const att = latest.attempts.find((e) => e.updateId === attemptId);
              const h = att?.hosts.find((e) => e.environmentId === hostId);
              if (
                att === undefined ||
                h === undefined ||
                h.status !== "pending" ||
                h.cancelPending === true
              ) {
                return Effect.succeed([latest, undefined] as const);
              }
              const incompatibleHost: StoredHostAttemptRecord = {
                ...h,
                status: "pending",
                pendingReason: "incompatible",
              };
              return Effect.succeed([
                {
                  ...latest,
                  attempts: updateAttemptInList(
                    latest.attempts,
                    updateHostInAttempt(att, incompatibleHost),
                  ),
                },
                undefined,
              ] as const);
            });
            return;
          }
        }

        const targetPkg = yield* ensureDownloaded(hostId, prepared, {
          ...(hostRecord.expectedPackageId === undefined
            ? {}
            : { packageId: hostRecord.expectedPackageId }),
          ...(hostRecord.expectedSha256 === undefined ? {} : { sha256: hostRecord.expectedSha256 }),
          ...(hostRecord.expectedManifestSha256 === undefined
            ? {}
            : { manifestSha256: hostRecord.expectedManifestSha256 }),
        });
        if (!targetPkg.ok) {
          yield* mutateState((latest) => {
            const att = latest.attempts.find((e) => e.updateId === attemptId);
            const h = att?.hosts.find((e) => e.environmentId === hostId);
            if (
              att === undefined ||
              h === undefined ||
              h.status !== "pending" ||
              h.cancelPending === true
            ) {
              return Effect.succeed([latest, undefined] as const);
            }
            const failedHost: StoredHostAttemptRecord = {
              ...h,
              status: "pending",
              pendingReason: "verification-failed",
            };
            return Effect.succeed([
              {
                ...latest,
                attempts: updateAttemptInList(
                  latest.attempts,
                  updateHostInAttempt(att, failedHost),
                ),
              },
              undefined,
            ] as const);
          });
          return;
        }

        // Atomically transition to `dispatching` under `stateLock` ONLY if the host was NOT
        // cancelled or changed while slow I/O ran! Lock `cutPreviousRevision` here (P1-19).
        const handoffNowIso = DateTime.formatIso(yield* DateTime.now);
        const dispatchClaim = yield* mutateState((latest) => {
          const att = latest.attempts.find((e) => e.updateId === attemptId);
          const h = att?.hosts.find((e) => e.environmentId === hostId);
          if (
            att === undefined ||
            h === undefined ||
            h.status !== "pending" ||
            h.handoffState !== "not-started" ||
            h.cancelPending === true
          ) {
            return Effect.succeed([latest, undefined] as const);
          }
          const allowRestartAfterDeferral = h.explicitRetryPending === true;
          const dispatchingHost: StoredHostAttemptRecord = {
            ...h,
            cutPreviousRevision: h.previousRevision,
            status: "pending",
            pendingReason: "handoff-in-flight",
            handoffState: "dispatching",
            handedOffPackageId: targetPkg.packageId,
            handedOffPackageDirectory: targetPkg.packageDirectory,
            ...(targetPkg.manifestSha256 === undefined
              ? {}
              : { expectedManifestSha256: targetPkg.manifestSha256 }),
            startedAt: handoffNowIso,
          };
          return Effect.succeed([
            {
              ...latest,
              attempts: updateAttemptInList(
                latest.attempts,
                updateHostInAttempt(att, dispatchingHost),
              ),
            },
            { dispatchingHost, allowRestartAfterDeferral } as const,
          ] as const);
        });
        if (dispatchClaim === undefined) return;

        // Dispatch handoff OUTSIDE `stateLock`!
        const handoffExit = yield* Effect.result(
          options.handoff({
            environmentId: hostId,
            updateId: attemptId,
            revision: currentAttempt.revision,
            packageId: targetPkg.packageId,
            ...(targetPkg.manifestSha256 === undefined
              ? {}
              : { expectedManifestSha256: targetPkg.manifestSha256 }),
            packageDirectory: targetPkg.packageDirectory,
            ...(dispatchClaim.allowRestartAfterDeferral ? { allowRestartAfterDeferral: true } : {}),
          }),
        );

        if (handoffExit._tag === "Success") {
          const isProvisional =
            handoffExit.success !== undefined && handoffExit.success.status === "provisional";
          yield* mutateState((latest) => {
            const att = latest.attempts.find((e) => e.updateId === attemptId);
            const h = att?.hosts.find((e) => e.environmentId === hostId);
            if (att === undefined || h === undefined || isHostTerminal(h.status)) {
              return Effect.succeed([latest, undefined] as const);
            }
            // P1-15: Provisional desktop response keeps `handoffState: "dispatching"` so the next
            // reconcile verifies real installer ownership against the local journal.
            const finalizedHost: StoredHostAttemptRecord = isProvisional
              ? {
                  ...h,
                  handoffState: "dispatching",
                  pendingReason: "handoff-in-flight",
                  explicitRetryPending: false,
                }
              : {
                  ...h,
                  handoffState: "handed-off",
                  pendingReason: "awaiting-receipt",
                  explicitRetryPending: false,
                };
            return Effect.succeed([
              {
                ...latest,
                attempts: updateAttemptInList(
                  latest.attempts,
                  updateHostInAttempt(att, finalizedHost),
                ),
              },
              undefined,
            ] as const);
          });
          return;
        }

        if (isStableUpdatePreCutBlockerError(handoffExit.failure)) {
          const blocker = handoffExit.failure;
          // P1-4: Capture FRESH clock time RIGHT WHEN the pre-cut blocker is reported!
          const blockerNowMs = yield* Clock.currentTimeMillis;

          if (blocker.kind === "preload-damaged") {
            // P1-22: Invalidate the missing/damaged laptop preload cache entry so the next
            // reconcile re-transfers the verified package once the laptop confirms unmetered!
            yield* mutateState((latest) => {
              const cleaned = invalidateHostDownload(latest, hostId, currentAttempt.revision);
              const att = cleaned.attempts.find((e) => e.updateId === attemptId);
              const h = att?.hosts.find((e) => e.environmentId === hostId);
              if (att === undefined || h === undefined || isHostTerminal(h.status)) {
                return Effect.succeed([cleaned, undefined] as const);
              }
              const reverted: StoredHostAttemptRecord = {
                environmentId: h.environmentId,
                role: h.role,
                previousRevision: h.previousRevision,
                installedRevision: h.installedRevision,
                status: "pending",
                pendingReason: "verification-failed",
                handoffState: "not-started",
                ...(h.expectedPackageId === undefined
                  ? {}
                  : { expectedPackageId: h.expectedPackageId }),
                ...(h.expectedSha256 === undefined ? {} : { expectedSha256: h.expectedSha256 }),
                ...(h.expectedManifestSha256 === undefined
                  ? {}
                  : { expectedManifestSha256: h.expectedManifestSha256 }),
                pullRequests: h.pullRequests,
                ...(h.peerEvidence === undefined ? {} : { peerEvidence: h.peerEvidence }),
              };
              return Effect.succeed([
                {
                  ...cleaned,
                  attempts: updateAttemptInList(
                    cleaned.attempts,
                    updateHostInAttempt(att, reverted),
                  ),
                },
                undefined,
              ] as const);
            });
            return;
          }

          let shouldCancelOnTimeout = false;
          const waitStartedAtMs =
            dispatchClaim.dispatchingHost.blockerWaitStartedAtMs ?? blockerNowMs;
          if (
            blocker.kind === "blocked" &&
            blockerNowMs - waitStartedAtMs >= blockerWaitTimeoutMs
          ) {
            shouldCancelOnTimeout = true;
            if (options.cancelHostCut !== undefined) {
              yield* options
                .cancelHostCut({ environmentId: hostId, updateId: attemptId })
                .pipe(Effect.ignore);
            }
          }

          yield* mutateState((latest) => {
            const att = latest.attempts.find((e) => e.updateId === attemptId);
            const h = att?.hosts.find((e) => e.environmentId === hostId);
            if (att === undefined || h === undefined || isHostTerminal(h.status)) {
              return Effect.succeed([latest, undefined] as const);
            }
            const baseReverted: StoredHostAttemptRecord = {
              environmentId: h.environmentId,
              role: h.role,
              previousRevision: h.previousRevision,
              installedRevision: h.installedRevision,
              status: "pending",
              handoffState: "not-started",
              ...(h.cancelPending === true ? { cancelPending: true } : {}),
              ...(h.expectedPackageId === undefined
                ? {}
                : { expectedPackageId: h.expectedPackageId }),
              ...(h.expectedSha256 === undefined ? {} : { expectedSha256: h.expectedSha256 }),
              ...(h.expectedManifestSha256 === undefined
                ? {}
                : { expectedManifestSha256: h.expectedManifestSha256 }),
              pullRequests: h.pullRequests,
              ...(h.peerEvidence === undefined ? {} : { peerEvidence: h.peerEvidence }),
            };
            let finalizedHost: StoredHostAttemptRecord;
            if (h.cancelPending === true) {
              finalizedHost = { ...baseReverted, pendingReason: "cancelling" };
            } else if (blocker.kind === "deferred") {
              finalizedHost = {
                ...baseReverted,
                status: "deferred",
                pendingReason: blocker.reason,
                deferredAt: DateTime.formatIso(DateTime.makeUnsafe(blockerNowMs)),
              };
            } else if (blocker.kind === "blocked") {
              if (shouldCancelOnTimeout) {
                finalizedHost = {
                  ...baseReverted,
                  status: "deferred",
                  pendingReason: blocker.reason,
                  blockerWaitStartedAtMs: waitStartedAtMs,
                  deferredAt: DateTime.formatIso(DateTime.makeUnsafe(blockerNowMs)),
                };
              } else {
                finalizedHost = {
                  ...baseReverted,
                  status: "pending",
                  pendingReason: blocker.reason,
                  blockerWaitStartedAtMs: waitStartedAtMs,
                };
              }
            } else {
              finalizedHost = {
                ...baseReverted,
                status: "pending",
                pendingReason: blocker.reason,
              };
            }
            return Effect.succeed([
              {
                ...latest,
                attempts: updateAttemptInList(
                  latest.attempts,
                  updateHostInAttempt(att, finalizedHost),
                ),
              },
              undefined,
            ] as const);
          });
          return;
        }

        // Transport drop / unknown failure after dispatch: stay `dispatching` (`uncertain-handoff`)
        // until automatic reconciliation against the receiver's claim/journal resolves it.
        yield* mutateState((latest) => {
          const att = latest.attempts.find((e) => e.updateId === attemptId);
          const h = att?.hosts.find((e) => e.environmentId === hostId);
          if (att === undefined || h === undefined || isHostTerminal(h.status)) {
            return Effect.succeed([latest, undefined] as const);
          }
          const uncertainHost: StoredHostAttemptRecord = {
            ...h,
            handoffState: "dispatching",
            pendingReason: "uncertain-handoff",
          };
          return Effect.succeed([
            {
              ...latest,
              attempts: updateAttemptInList(
                latest.attempts,
                updateHostInAttempt(att, uncertainHost),
              ),
            },
            undefined,
          ] as const);
        });
      }),
    );
  });

  const reconcile = Effect.gen(function* () {
    // 1. Observe main branch and run low-priority background preparation after 15 quiet minutes.
    const mainResult = yield* Effect.result(options.readMain);
    if (mainResult._tag === "Success" && isValidRevision(mainResult.success)) {
      const currentMain = mainResult.success;
      const obsNowMs = yield* Clock.currentTimeMillis;
      const shouldCheckBackgroundBuild = yield* mutateState((state) => {
        if (state.observedMain === undefined || state.observedMain.revision !== currentMain) {
          return Effect.succeed([
            {
              ...state,
              observedMain: { revision: currentMain, changedAtMs: obsNowMs },
            },
            false,
          ] as const);
        }
        const quietElapsed =
          obsNowMs - state.observedMain.changedAtMs >= quietPeriodMs &&
          state.preparedRevisions[currentMain] === undefined;
        return Effect.succeed([state, quietElapsed] as const);
      });

      if (shouldCheckBackgroundBuild) {
        const [vigiliaObs, laptopObs] = yield* Effect.all(
          [
            Effect.result(options.readHost(options.hosts.vigilia)),
            Effect.result(options.readHost(options.hosts.laptop)),
          ],
          { concurrency: 2 },
        );
        yield* mutateState((state) => {
          let updated = state;
          if (vigiliaObs._tag === "Success") {
            updated = withKnownHostRevision(
              updated,
              options.hosts.vigilia,
              vigiliaObs.success.installedRevision,
            );
            updated = withKnownHostProtocol(
              updated,
              options.hosts.vigilia,
              vigiliaObs.success.orchestrationProtocolVersion,
            );
          }
          if (laptopObs._tag === "Success") {
            updated = withKnownHostRevision(
              updated,
              options.hosts.laptop,
              laptopObs.success.installedRevision,
            );
            updated = withKnownHostProtocol(
              updated,
              options.hosts.laptop,
              laptopObs.success.orchestrationProtocolVersion,
            );
          }
          return Effect.succeed([updated, undefined] as const);
        });
        const needsBuild =
          (vigiliaObs._tag === "Success" && vigiliaObs.success.installedRevision !== currentMain) ||
          (laptopObs._tag === "Success" && laptopObs.success.installedRevision !== currentMain) ||
          vigiliaObs._tag === "Failure";
        if (needsBuild) {
          yield* ensurePrepared(currentMain, "background");
        }
      }
    }

    // 2. Consume terminal receipts & refresh pending peer inventories (OUTSIDE stateLock), then
    //    persist updated evidence BEFORE publishing peerReturnedPubSub wakes.
    {
      const snapshot = yield* Ref.get(stateRef);
      const targets: Array<{
        readonly attempt: StoredStableUpdateAttempt;
        readonly host: StoredHostAttemptRecord;
      }> = [];
      for (const attempt of snapshot.attempts) {
        for (const host of attempt.hosts) {
          targets.push({ attempt, host });
        }
      }
      const updates = yield* Effect.forEach(
        targets,
        ({ attempt, host }) => fetchValidatedReceiptUpdate(attempt, host),
        { concurrency: 2 },
      );
      const nonEmpty = updates.filter(
        (entry): entry is NonNullable<typeof entry> => entry !== undefined,
      );
      if (nonEmpty.length > 0) {
        const peerWakesToPublish = yield* mutateState((latest) => {
          let attempts = latest.attempts;
          const knownHostRevisions: Record<string, string> = { ...latest.knownHostRevisions };
          const wakes: Array<string> = [];
          for (const update of nonEmpty) {
            const att = attempts.find((e) => e.updateId === update.updateId);
            const h = att?.hosts.find((e) => e.environmentId === update.environmentId);
            if (att === undefined || h === undefined) continue;
            if (update.kind === "invalid") {
              if (h.status !== "pending") continue;
              const flagged: StoredHostAttemptRecord = {
                ...h,
                pendingReason: "verification-failed",
              };
              attempts = updateAttemptInList(attempts, updateHostInAttempt(att, flagged));
              continue;
            }
            const nextHost: StoredHostAttemptRecord = update.isInitialConsume
              ? {
                  environmentId: h.environmentId,
                  role: h.role,
                  previousRevision: h.cutPreviousRevision ?? h.previousRevision,
                  ...(h.cutPreviousRevision === undefined
                    ? {}
                    : { cutPreviousRevision: h.cutPreviousRevision }),
                  installedRevision: update.receipt.installedRevision,
                  status: update.receipt.installation,
                  handoffState: "handed-off",
                  ...(h.handedOffPackageId === undefined
                    ? {}
                    : { handedOffPackageId: h.handedOffPackageId }),
                  ...(h.handedOffPackageDirectory === undefined
                    ? {}
                    : { handedOffPackageDirectory: h.handedOffPackageDirectory }),
                  ...(h.expectedPackageId === undefined
                    ? {}
                    : { expectedPackageId: h.expectedPackageId }),
                  ...(h.expectedSha256 === undefined ? {} : { expectedSha256: h.expectedSha256 }),
                  ...(h.expectedManifestSha256 === undefined
                    ? {}
                    : { expectedManifestSha256: h.expectedManifestSha256 }),
                  ...(update.receipt.startedAt === undefined
                    ? {}
                    : { startedAt: update.receipt.startedAt }),
                  finishedAt: update.receipt.finishedAt,
                  pullRequests: h.pullRequests,
                  ...(update.peerEvidence === undefined
                    ? {}
                    : { peerEvidence: update.peerEvidence }),
                }
              : {
                  ...h,
                  ...(update.peerEvidence === undefined
                    ? {}
                    : { peerEvidence: update.peerEvidence }),
                };
            if (isValidRevision(nextHost.installedRevision)) {
              knownHostRevisions[nextHost.environmentId] = nextHost.installedRevision;
            }
            attempts = updateAttemptInList(attempts, updateHostInAttempt(att, nextHost));
            if (update.environmentId === options.hosts.laptop) {
              wakes.push(update.updateId);
            }
          }
          return Effect.succeed([{ ...latest, attempts, knownHostRevisions }, wakes] as const);
        });
        for (const wakeUpdateId of peerWakesToPublish) {
          yield* PubSub.publish(peerReturnedPubSub, wakeUpdateId);
        }
      }
    }

    // 3. Complete preparation/checks validation for the active authorized attempt (P1-5) and advance
    //    Vigilia and Laptop independently in parallel (P1-4).
    {
      const active = findActiveAttempt(yield* Ref.get(stateRef));
      if (active !== undefined) {
        const needsValidation =
          active.checksVerifiedForRevision !== active.revision ||
          (yield* Ref.get(stateRef)).preparedRevisions[active.revision] === undefined ||
          active.hosts.some((host) => host.expectedManifestSha256 === undefined);

        if (needsValidation) {
          // Verify authoritative checks first (OUTSIDE stateLock).
          let checksPassed = active.checksVerifiedForRevision === active.revision;
          if (!checksPassed) {
            const checksRes = yield* Effect.result(options.readChecks(active.revision));
            if (checksRes._tag === "Success") {
              const validation = validateChecksEvidence(checksRes.success, active.revision);
              checksPassed = validation.ok;
            }
          }

          if (!checksPassed) {
            yield* mutateState((latest) => {
              const att = latest.attempts.find((e) => e.updateId === active.updateId);
              if (att === undefined) return Effect.succeed([latest, undefined] as const);
              const flagged: StoredStableUpdateAttempt = {
                ...att,
                hosts: att.hosts.map((h) =>
                  h.status === "pending" && h.handoffState === "not-started" && !h.cancelPending
                    ? { ...h, pendingReason: "verification-failed" as const }
                    : h,
                ),
              };
              return Effect.succeed([
                { ...latest, attempts: updateAttemptInList(latest.attempts, flagged) },
                undefined,
              ] as const);
            });
          } else {
            const preparedRes = yield* ensurePrepared(active.revision, "interactive");
            if (!preparedRes.ok) {
              yield* mutateState((latest) => {
                const att = latest.attempts.find((e) => e.updateId === active.updateId);
                if (att === undefined) return Effect.succeed([latest, undefined] as const);
                const flagged: StoredStableUpdateAttempt = {
                  ...att,
                  checksVerifiedForRevision: active.revision,
                  hosts: att.hosts.map((h) =>
                    h.status === "pending" && h.handoffState === "not-started" && !h.cancelPending
                      ? { ...h, pendingReason: "verification-failed" as const }
                      : h,
                  ),
                };
                return Effect.succeed([
                  { ...latest, attempts: updateAttemptInList(latest.attempts, flagged) },
                  undefined,
                ] as const);
              });
            } else {
              // Pin each host's verified packageId, sha256, and full manifestSha256 durably (P1-8)!
              yield* mutateState((latest) => {
                const att = latest.attempts.find((e) => e.updateId === active.updateId);
                if (att === undefined) return Effect.succeed([latest, undefined] as const);
                const pinnedAttempt: StoredStableUpdateAttempt = {
                  ...att,
                  source: preparedRes.prepared.source,
                  checksVerifiedForRevision: active.revision,
                  hosts: att.hosts.map((h) => {
                    const pkg = preparedRes.prepared.packages[h.environmentId];
                    if (pkg === undefined) return h;
                    const updated: StoredHostAttemptRecord = {
                      ...h,
                      expectedPackageId: h.expectedPackageId ?? pkg.packageId,
                      expectedSha256: h.expectedSha256 ?? pkg.sha256,
                      ...(h.expectedManifestSha256 !== undefined
                        ? {}
                        : pkg.manifestSha256 !== undefined
                          ? { expectedManifestSha256: pkg.manifestSha256 }
                          : {}),
                    };
                    if (
                      updated.pendingReason === "verification-failed" &&
                      updated.handoffState === "not-started"
                    ) {
                      delete (updated as { pendingReason?: unknown }).pendingReason;
                    }
                    return updated;
                  }),
                };
                return Effect.succeed([
                  { ...latest, attempts: updateAttemptInList(latest.attempts, pinnedAttempt) },
                  undefined,
                ] as const);
              });
            }
          }
        }

        // Advance both hosts concurrently so a slow/offline laptop NEVER blocks Vigilia (P1-4)!
        yield* Effect.forEach(
          [options.hosts.vigilia, options.hosts.laptop],
          (hostId) => advanceHostForActiveAttempt(active.updateId, hostId),
          { concurrency: 2 },
        );
      }
    }

    // 4. Background preload onto the laptop ONLY on confirmed unmetered links when no authorized
    //    attempt is pending for it.
    {
      const state = yield* Ref.get(stateRef);
      const active = findActiveAttempt(state);
      const laptopActiveHost = active?.hosts.find(
        (host) => host.environmentId === options.hosts.laptop,
      );
      const laptopHasPendingAttempt =
        laptopActiveHost !== undefined &&
        (laptopActiveHost.status === "pending" || laptopActiveHost.status === "deferred");
      if (!laptopHasPendingAttempt && state.observedMain !== undefined) {
        const prepared = state.preparedRevisions[state.observedMain.revision];
        if (
          prepared !== undefined &&
          state.downloads[options.hosts.laptop]?.[prepared.revision] === undefined
        ) {
          yield* getHostLock(options.hosts.laptop).withPermit(
            Effect.gen(function* () {
              const laptopObsResult = yield* Effect.result(options.readHost(options.hosts.laptop));
              if (laptopObsResult._tag === "Success") {
                yield* mutateState((latest) => {
                  let updated = withKnownHostRevision(
                    latest,
                    options.hosts.laptop,
                    laptopObsResult.success.installedRevision,
                  );
                  updated = withKnownHostProtocol(
                    updated,
                    options.hosts.laptop,
                    laptopObsResult.success.orchestrationProtocolVersion,
                  );
                  return Effect.succeed([updated, undefined] as const);
                });
                if (
                  laptopObsResult.success.connection === "unmetered" &&
                  laptopObsResult.success.installedRevision !== prepared.revision
                ) {
                  yield* ensureDownloaded(options.hosts.laptop, prepared);
                }
              }
            }),
          );
        }
      }
    }

    // 5. Backfill incomplete PR intervals for every host history entry OUTSIDE `stateLock`, ONLY
    //    once `previousRevision` is proven valid (and never marking incomplete forge results final).
    {
      const state = yield* Ref.get(stateRef);
      const prWork: Array<{
        readonly updateId: string;
        readonly environmentId: string;
        readonly from: string;
        readonly to: string;
      }> = [];
      for (const attempt of state.attempts) {
        for (const host of attempt.hosts) {
          if (host.pullRequests.complete) continue;
          const baseline = host.cutPreviousRevision ?? host.previousRevision;
          if (!isValidRevision(baseline)) continue;
          prWork.push({
            updateId: attempt.updateId,
            environmentId: host.environmentId,
            from: baseline,
            to: attempt.revision,
          });
        }
      }
      if (prWork.length > 0) {
        const results = yield* Effect.forEach(
          prWork,
          (item) =>
            Effect.result(options.readPullRequests(item.from, item.to)).pipe(
              Effect.map((res) => ({ item, res })),
            ),
          { concurrency: 1 },
        );
        const resolved: Array<{
          readonly item: (typeof prWork)[number];
          readonly value: readonly StableUpdatePullRequest[] | StableUpdatePullRequestInterval;
        }> = [];
        for (const entry of results) {
          if (entry.res._tag === "Success" && entry.res.success !== undefined) {
            resolved.push({ item: entry.item, value: entry.res.success });
          }
        }
        if (resolved.length > 0) {
          yield* mutateState((latest) => {
            let attempts = latest.attempts;
            for (const { item, value } of resolved) {
              const att = attempts.find((e) => e.updateId === item.updateId);
              const h = att?.hosts.find((e) => e.environmentId === item.environmentId);
              if (att === undefined || h === undefined) continue;
              const currentBaseline = h.cutPreviousRevision ?? h.previousRevision;
              if (currentBaseline !== item.from) continue;
              const interval: StableUpdatePullRequestInterval =
                "complete" in value
                  ? { complete: value.complete, entries: [...value.entries] }
                  : { complete: true, entries: [...value] };
              const updatedHost: StoredHostAttemptRecord = {
                ...h,
                pullRequests: interval,
              };
              attempts = updateAttemptInList(attempts, updateHostInAttempt(att, updatedHost));
            }
            return Effect.succeed([{ ...latest, attempts }, undefined] as const);
          });
        }
      }
    }
  });

  /**
   * Persists the authorized attempt durably before slow checks, builds, or host reads so restarts
   * never lose the click, and deduplicates against `idempotencyKey` even after completion.
   */
  const authorize = Effect.fn("StableUpdates.coordinator.authorize")(function* (input: {
    readonly revision: string;
    readonly actor: StableUpdateAuthorizationActor;
    readonly idempotencyKey?: string;
  }): Effect.fn.Return<StableUpdateAttempt, StableUpdateCoordinatorError> {
    const actor = yield* assertInteractiveUserActor(input.actor);
    if (!isValidRevision(input.revision)) {
      return yield* new StableUpdateCoordinatorError({
        reason: "invalid-revision",
        message: `Revision ${input.revision} is not a valid 40-character commit SHA.`,
      });
    }
    const normalizedIdempotencyKey =
      typeof input.idempotencyKey === "string" && input.idempotencyKey.trim() !== ""
        ? input.idempotencyKey.trim()
        : undefined;

    if (options.verifyTargetLaptop !== undefined) {
      yield* options.verifyTargetLaptop.pipe(
        Effect.mapError((cause) =>
          isStableUpdateCoordinatorError(cause)
            ? cause
            : toCoordinatorError("laptop-not-configured", cause),
        ),
      );
    }

    // Fast path under stateLock: check durable idempotency key (even for completed attempts!)
    // and active attempt deduplication before touching git/network.
    const preCheck = yield* stateLock.withPermit(
      Effect.gen(function* () {
        const state = yield* Ref.get(stateRef);
        if (normalizedIdempotencyKey !== undefined) {
          const matched = state.attempts.find(
            (entry) => entry.idempotencyKey === normalizedIdempotencyKey,
          );
          if (matched !== undefined) {
            if (matched.revision !== input.revision) {
              return yield* new StableUpdateCoordinatorError({
                reason: "idempotency-key-conflict",
                message: `Idempotency key ${normalizedIdempotencyKey} already belongs to revision ${matched.revision}.`,
              });
            }
            return { kind: "existing" as const, attempt: matched };
          }
        }
        const active = findActiveAttempt(state);
        if (active !== undefined) {
          if (active.revision === input.revision) {
            return { kind: "existing" as const, attempt: active };
          }
          return yield* new StableUpdateCoordinatorError({
            reason: "attempt-in-progress",
            message: `Stable update ${active.updateId} for ${active.revision} is already in progress.`,
          });
        }
        return { kind: "new" as const };
      }),
    );
    if (preCheck.kind === "existing") {
      return toPublicAttempt(preCheck.attempt);
    }

    // Verify requested revision matches current trusted main OUTSIDE stateLock.
    const mainResult = yield* Effect.result(options.readMain);
    if (mainResult._tag === "Failure" || !isValidRevision(mainResult.success)) {
      return yield* new StableUpdateCoordinatorError({
        reason: "main-unreadable",
        message: "Could not read trusted current main revision before authorizing.",
      });
    }
    if (mainResult.success !== input.revision) {
      return yield* new StableUpdateCoordinatorError({
        reason: "revision-not-current-main",
        message: `Requested revision ${input.revision} does not match current main ${mainResult.success}.`,
      });
    }

    // Durably persist the authorized revision & exact host pair under stateLock BEFORE any slow
    // checks, builds, or host reads (P1-5). Re-check active/idempotency inside stateLock to make
    // concurrent double-clicks strictly single-attempt.
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    const persistedAttempt = yield* mutateState((latest) => {
      if (normalizedIdempotencyKey !== undefined) {
        const matched = latest.attempts.find(
          (entry) => entry.idempotencyKey === normalizedIdempotencyKey,
        );
        if (matched !== undefined) {
          if (matched.revision !== input.revision) {
            return Effect.fail(
              new StableUpdateCoordinatorError({
                reason: "idempotency-key-conflict",
                message: `Idempotency key ${normalizedIdempotencyKey} already belongs to revision ${matched.revision}.`,
              }),
            );
          }
          return Effect.succeed([latest, matched] as const);
        }
      }
      const active = findActiveAttempt(latest);
      if (active !== undefined) {
        if (active.revision === input.revision) {
          return Effect.succeed([latest, active] as const);
        }
        return Effect.fail(
          new StableUpdateCoordinatorError({
            reason: "attempt-in-progress",
            message: `Stable update ${active.updateId} for ${active.revision} is already in progress.`,
          }),
        );
      }

      const vigiliaPrevious = latest.knownHostRevisions[options.hosts.vigilia] ?? "";
      const laptopPrevious = latest.knownHostRevisions[options.hosts.laptop] ?? "";
      const prepared = latest.preparedRevisions[input.revision];
      const vigiliaPkg = prepared?.packages[options.hosts.vigilia];
      const laptopPkg = prepared?.packages[options.hosts.laptop];
      const updateId = `stable-${input.revision.slice(0, 8)}-${NodeCrypto.randomBytes(6).toString("hex")}`;
      const attempt: StoredStableUpdateAttempt = {
        updateId,
        revision: input.revision,
        ...(normalizedIdempotencyKey === undefined
          ? {}
          : { idempotencyKey: normalizedIdempotencyKey }),
        source: prepared?.source ?? options.source,
        // Always left unverified until reconcile validates authoritative checks for this revision.
        checksVerifiedForRevision: "",
        authorizedAt: nowIso,
        authorizedBySessionId: actor.sessionId,
        authorizedBySurface: actor.clientSurface,
        hosts: [
          {
            environmentId: options.hosts.vigilia,
            role: hostRoleFor(options.hosts.vigilia),
            previousRevision: vigiliaPrevious,
            installedRevision: vigiliaPrevious,
            status: "pending",
            handoffState: "not-started",
            ...(vigiliaPkg === undefined
              ? {}
              : {
                  expectedPackageId: vigiliaPkg.packageId,
                  expectedSha256: vigiliaPkg.sha256,
                  ...(vigiliaPkg.manifestSha256 === undefined
                    ? {}
                    : { expectedManifestSha256: vigiliaPkg.manifestSha256 }),
                }),
            pullRequests: { complete: false, entries: [] },
          },
          {
            environmentId: options.hosts.laptop,
            role: hostRoleFor(options.hosts.laptop),
            previousRevision: laptopPrevious,
            installedRevision: laptopPrevious,
            status: "pending",
            handoffState: "not-started",
            ...(laptopPkg === undefined
              ? {}
              : {
                  expectedPackageId: laptopPkg.packageId,
                  expectedSha256: laptopPkg.sha256,
                  ...(laptopPkg.manifestSha256 === undefined
                    ? {}
                    : { expectedManifestSha256: laptopPkg.manifestSha256 }),
                }),
            pullRequests: { complete: false, entries: [] },
          },
        ],
      };

      return Effect.succeed([
        {
          ...latest,
          attempts: [...latest.attempts, attempt],
        },
        attempt,
      ] as const);
    });

    return toPublicAttempt(persistedAttempt);
  });

  /**
   * Marks `cancelPending` durably before calling `cancelHostCut` outside `stateLock`, and moves
   * to terminal `"cancelled"` only after the host confirms admission reopened.
   */
  const cancel = Effect.fn("StableUpdates.coordinator.cancel")(function* (input: {
    readonly updateId: string;
    readonly environmentId?: string;
    readonly actor: StableUpdateAuthorizationActor;
  }): Effect.fn.Return<StableUpdateAttempt, StableUpdateCoordinatorError> {
    yield* assertInteractiveUserActor(input.actor);

    const eligibleHostIds = yield* mutateState((state) => {
      const attempt = state.attempts.find((entry) => entry.updateId === input.updateId);
      if (attempt === undefined) {
        return Effect.fail(
          new StableUpdateCoordinatorError({
            reason: "attempt-not-found",
            message: `No stable update attempt ${input.updateId} exists.`,
          }),
        );
      }
      const targeted: Array<string> = [];
      let updatedAttempt = attempt;
      for (const host of attempt.hosts) {
        if (input.environmentId !== undefined && host.environmentId !== input.environmentId) {
          continue;
        }
        if (
          (host.status === "pending" && host.handoffState === "not-started") ||
          host.status === "deferred"
        ) {
          targeted.push(host.environmentId);
          const pendingCancelHost: StoredHostAttemptRecord = {
            ...host,
            status: "pending",
            pendingReason: "cancelling",
            cancelPending: true,
          };
          updatedAttempt = updateHostInAttempt(updatedAttempt, pendingCancelHost);
        }
      }
      if (targeted.length === 0) {
        return Effect.fail(
          new StableUpdateCoordinatorError({
            reason: "cancel-not-allowed",
            message: `Stable update ${input.updateId} has already cut or completed for the requested host(s).`,
          }),
        );
      }
      return Effect.succeed([
        { ...state, attempts: updateAttemptInList(state.attempts, updatedAttempt) },
        targeted,
      ] as const);
    });

    // Deliver remote/local cancellation confirmations OUTSIDE `stateLock`!
    const confirmedHostIds: Array<string> = [];
    for (const hostId of eligibleHostIds) {
      if (options.cancelHostCut === undefined) {
        confirmedHostIds.push(hostId);
        continue;
      }
      const res = yield* Effect.result(
        options.cancelHostCut({ environmentId: hostId, updateId: input.updateId }),
      );
      if (res._tag === "Success") {
        confirmedHostIds.push(hostId);
      }
    }

    const finalAttempt = yield* mutateState((latest) => {
      const attempt = latest.attempts.find((entry) => entry.updateId === input.updateId);
      if (attempt === undefined) {
        return Effect.fail(
          new StableUpdateCoordinatorError({
            reason: "attempt-not-found",
            message: `No stable update attempt ${input.updateId} exists.`,
          }),
        );
      }
      if (confirmedHostIds.length === 0) {
        return Effect.succeed([latest, attempt] as const);
      }
      let updatedAttempt = attempt;
      for (const hostId of confirmedHostIds) {
        const host = updatedAttempt.hosts.find((entry) => entry.environmentId === hostId);
        if (host === undefined || isHostTerminal(host.status)) continue;
        const cancelledHost: StoredHostAttemptRecord = {
          environmentId: host.environmentId,
          role: host.role,
          previousRevision: host.previousRevision,
          installedRevision: host.installedRevision,
          status: "cancelled",
          pendingReason: "cancelled",
          handoffState: host.handoffState,
          cancelPending: false,
          ...(host.handedOffPackageId === undefined
            ? {}
            : { handedOffPackageId: host.handedOffPackageId }),
          ...(host.handedOffPackageDirectory === undefined
            ? {}
            : { handedOffPackageDirectory: host.handedOffPackageDirectory }),
          ...(host.startedAt === undefined ? {} : { startedAt: host.startedAt }),
          ...(host.finishedAt === undefined ? {} : { finishedAt: host.finishedAt }),
          pullRequests: host.pullRequests,
          ...(host.peerEvidence === undefined ? {} : { peerEvidence: host.peerEvidence }),
        };
        updatedAttempt = updateHostInAttempt(updatedAttempt, cancelledHost);
      }
      return Effect.succeed([
        { ...latest, attempts: updateAttemptInList(latest.attempts, updatedAttempt) },
        updatedAttempt,
      ] as const);
    });

    return toPublicAttempt(finalAttempt);
  });

  const retry = Effect.fn("StableUpdates.coordinator.retry")(function* (input: {
    readonly updateId: string;
    readonly environmentId: string;
    readonly threadId?: ThreadId;
    readonly originalRunId?: RunId;
    readonly actor: StableUpdateAuthorizationActor;
  }): Effect.fn.Return<StableUpdateAttempt, StableUpdateCoordinatorError> {
    yield* assertInteractiveUserActor(input.actor);

    const snapshot = yield* Ref.get(stateRef);
    const attempt = snapshot.attempts.find((entry) => entry.updateId === input.updateId);
    if (attempt === undefined) {
      return yield* new StableUpdateCoordinatorError({
        reason: "attempt-not-found",
        message: `No stable update attempt ${input.updateId} exists.`,
      });
    }
    const host = attempt.hosts.find((entry) => entry.environmentId === input.environmentId);
    if (host === undefined) {
      return yield* new StableUpdateCoordinatorError({
        reason: "host-not-found",
        message: `Host ${input.environmentId} is not part of attempt ${input.updateId}.`,
      });
    }

    if (input.threadId !== undefined) {
      if (options.retryHostTurn === undefined) {
        return yield* new StableUpdateCoordinatorError({
          reason: "retry-turn-unsupported",
          message: "Turn-level retry is not wired in this coordinator instance.",
        });
      }
      yield* options
        .retryHostTurn({
          environmentId: input.environmentId,
          updateId: input.updateId,
          threadId: input.threadId,
          ...(input.originalRunId === undefined ? {} : { originalRunId: input.originalRunId }),
        })
        .pipe(Effect.mapError((cause) => toCoordinatorError("retry-turn-failed", cause)));
      return toPublicAttempt(attempt);
    }

    // Reconcile uncertain or handed-off dispatches against real host journal OUTSIDE stateLock
    // before allowing any re-arming.
    if (host.handoffState === "dispatching" || host.handoffState === "handed-off") {
      const receiptUpdate = yield* fetchValidatedReceiptUpdate(attempt, host);
      if (receiptUpdate !== undefined && receiptUpdate.kind === "valid") {
        const [updatedAttempt, wakeId] = yield* mutateState((latest) => {
          const att = latest.attempts.find((e) => e.updateId === input.updateId);
          const h = att?.hosts.find((e) => e.environmentId === input.environmentId);
          if (att === undefined || h === undefined) {
            return Effect.succeed([latest, [attempt, undefined] as const] as const);
          }
          const completed: StoredHostAttemptRecord = {
            ...h,
            previousRevision: h.cutPreviousRevision ?? h.previousRevision,
            installedRevision: receiptUpdate.receipt.installedRevision,
            status: receiptUpdate.receipt.installation,
            handoffState: "handed-off",
            ...(receiptUpdate.receipt.startedAt === undefined
              ? {}
              : { startedAt: receiptUpdate.receipt.startedAt }),
            finishedAt: receiptUpdate.receipt.finishedAt,
            ...(receiptUpdate.peerEvidence === undefined
              ? {}
              : { peerEvidence: receiptUpdate.peerEvidence }),
          };
          delete (completed as { pendingReason?: unknown }).pendingReason;
          const nextAtt = updateHostInAttempt(att, completed);
          let next = withKnownHostRevision(
            latest,
            completed.environmentId,
            completed.installedRevision,
          );
          next = { ...next, attempts: updateAttemptInList(next.attempts, nextAtt) };
          return Effect.succeed([
            next,
            [
              nextAtt,
              completed.environmentId === options.hosts.laptop ? att.updateId : undefined,
            ] as const,
          ] as const);
        });
        if (wakeId !== undefined) {
          yield* PubSub.publish(peerReturnedPubSub, wakeId);
        }
        return toPublicAttempt(updatedAttempt);
      }

      if (options.readHostAttemptState !== undefined) {
        const journalResult = yield* Effect.result(
          options.readHostAttemptState(host.environmentId, attempt.updateId),
        );
        const journalState =
          journalResult._tag === "Success" ? journalResult.success : ("unreachable" as const);
        if (journalState === "in-progress") {
          const updatedAttempt = yield* mutateState((latest) => {
            const att = latest.attempts.find((e) => e.updateId === input.updateId);
            const h = att?.hosts.find((e) => e.environmentId === input.environmentId);
            if (att === undefined || h === undefined) {
              return Effect.succeed([latest, attempt] as const);
            }
            const awaitingHost: StoredHostAttemptRecord = {
              ...h,
              handoffState: "handed-off",
              pendingReason: "awaiting-receipt",
            };
            const nextAtt = updateHostInAttempt(att, awaitingHost);
            return Effect.succeed([
              { ...latest, attempts: updateAttemptInList(latest.attempts, nextAtt) },
              nextAtt,
            ] as const);
          });
          return toPublicAttempt(updatedAttempt);
        }
        if (journalState !== "not-received") {
          return yield* new StableUpdateCoordinatorError({
            reason: "uncertain-handoff-unreconciled",
            message: `Cannot replay uncertain handoff for ${input.environmentId}: real host journal state is ${journalState}.`,
          });
        }
      }
    }

    const updatedAttempt = yield* mutateState((latest) => {
      const att = latest.attempts.find((e) => e.updateId === input.updateId);
      const h = att?.hosts.find((e) => e.environmentId === input.environmentId);
      if (att === undefined || h === undefined) {
        return Effect.fail(
          new StableUpdateCoordinatorError({
            reason: "attempt-not-found",
            message: `No stable update attempt ${input.updateId} exists.`,
          }),
        );
      }
      const retryable =
        h.cancelPending !== true &&
        (h.status === "deferred" ||
          (h.status === "pending" &&
            (h.pendingReason === "uncertain-handoff" ||
              h.pendingReason === "active-use" ||
              h.pendingReason === "draft" ||
              h.pendingReason === "terminal")));
      if (!retryable) {
        return Effect.fail(
          new StableUpdateCoordinatorError({
            reason: "retry-not-allowed",
            message: `Host ${input.environmentId} in status ${h.status} cannot be retried.`,
          }),
        );
      }
      const rearmedHost: StoredHostAttemptRecord = {
        environmentId: h.environmentId,
        role: h.role,
        previousRevision: h.previousRevision,
        installedRevision: h.installedRevision,
        status: "pending",
        handoffState: "not-started",
        explicitRetryPending: h.status === "deferred",
        ...(h.expectedPackageId === undefined ? {} : { expectedPackageId: h.expectedPackageId }),
        ...(h.expectedSha256 === undefined ? {} : { expectedSha256: h.expectedSha256 }),
        ...(h.expectedManifestSha256 === undefined
          ? {}
          : { expectedManifestSha256: h.expectedManifestSha256 }),
        pullRequests: h.pullRequests,
        ...(h.peerEvidence === undefined ? {} : { peerEvidence: h.peerEvidence }),
      };
      const nextAtt = updateHostInAttempt(att, rearmedHost);
      return Effect.succeed([
        { ...latest, attempts: updateAttemptInList(latest.attempts, nextAtt) },
        nextAtt,
      ] as const);
    });
    return toPublicAttempt(updatedAttempt);
  });

  const refreshPeerEvidence = Effect.fn("StableUpdates.coordinator.refreshPeerEvidence")(function* (
    updateId: string,
  ): Effect.fn.Return<SupervisorPeerHostEvidence | undefined, StableUpdateCoordinatorError> {
    const state = yield* Ref.get(stateRef);
    const attempt = state.attempts.find((entry) => entry.updateId === updateId);
    const laptopHost = attempt?.hosts.find((entry) => entry.environmentId === options.hosts.laptop);
    if (attempt === undefined || laptopHost === undefined) return undefined;
    if (laptopHost.handedOffPackageId === undefined) return laptopHost.peerEvidence;

    const receiptResult = yield* Effect.result(
      options.readInstallation(options.hosts.laptop, updateId),
    );
    if (receiptResult._tag === "Failure" || receiptResult.success === undefined) {
      return laptopHost.peerEvidence;
    }
    const receipt = receiptResult.success;
    const expectedBaseline = laptopHost.cutPreviousRevision ?? laptopHost.previousRevision;
    const validation = validateInstallerReceipt({
      receipt,
      expectedEnvironmentId: options.hosts.laptop,
      expectedUpdateId: attempt.updateId,
      expectedRevision: attempt.revision,
      expectedPreviousRevision: expectedBaseline,
      expectedPackageId: laptopHost.handedOffPackageId,
    });
    if (!validation.ok) return laptopHost.peerEvidence;

    const nextEvidence: SupervisorPeerHostEvidence = {
      revision: receipt.installedRevision,
      installation: receipt.installation,
      inventory: receipt.inventory,
      findings: laptopHost.peerEvidence?.findings ?? [],
      rawLog: `${options.hosts.laptop} ${receipt.installation} ${receipt.installedRevision}`,
    };

    const changed = yield* mutateState((latest) => {
      const att = latest.attempts.find((e) => e.updateId === updateId);
      const h = att?.hosts.find((e) => e.environmentId === options.hosts.laptop);
      if (att === undefined || h === undefined) {
        return Effect.succeed([latest, false] as const);
      }
      if (samePeerEvidence(h.peerEvidence, nextEvidence)) {
        return Effect.succeed([latest, false] as const);
      }
      const updatedHost: StoredHostAttemptRecord = {
        ...h,
        peerEvidence: nextEvidence,
      };
      return Effect.succeed([
        {
          ...latest,
          attempts: updateAttemptInList(latest.attempts, updateHostInAttempt(att, updatedHost)),
        },
        true,
      ] as const);
    });
    if (changed) {
      yield* PubSub.publish(peerReturnedPubSub, updateId);
    }
    return nextEvidence;
  });

  const listAvailablePeerUpdates = Ref.get(stateRef).pipe(
    Effect.map((state): ReadonlyArray<SupervisorPeerAuditDescriptor> => {
      const descriptors: Array<SupervisorPeerAuditDescriptor> = [];
      for (const attempt of state.attempts) {
        const laptopHost = attempt.hosts.find(
          (host) => host.environmentId === options.hosts.laptop,
        );
        if (
          laptopHost !== undefined &&
          laptopHost.peerEvidence !== undefined &&
          (laptopHost.status === "committed" || laptopHost.status === "rolled-back")
        ) {
          descriptors.push({
            updateId: attempt.updateId,
            revision: laptopHost.installedRevision,
            attemptedRevision: attempt.revision,
            previousRevision: laptopHost.cutPreviousRevision ?? laptopHost.previousRevision,
            installation: laptopHost.status,
          });
        }
      }
      return descriptors;
    }),
  );

  return {
    reconcile,
    authorize,
    history: Ref.get(stateRef).pipe(Effect.map(toPublicHistory)),
    status: Effect.gen(function* () {
      const state = yield* Ref.get(stateRef);
      const hostObservations = yield* Effect.forEach(
        [options.hosts.vigilia, options.hosts.laptop],
        (environmentId) =>
          Effect.result(options.readHost(environmentId)).pipe(
            Effect.map((result) => ({
              environmentId,
              role: hostRoleFor(environmentId),
              ...(result._tag === "Success"
                ? {
                    ...(isValidRevision(result.success.installedRevision)
                      ? { installedRevision: result.success.installedRevision }
                      : state.knownHostRevisions[environmentId] !== undefined
                        ? { installedRevision: state.knownHostRevisions[environmentId] }
                        : {}),
                    connection: result.success.connection,
                  }
                : {
                    ...(state.knownHostRevisions[environmentId] !== undefined
                      ? { installedRevision: state.knownHostRevisions[environmentId] }
                      : {}),
                    connection: "offline" as const,
                  }),
            })),
          ),
        { concurrency: 2 },
      );
      return buildStatusSnapshot({ state, quietPeriodMs, hostObservations });
    }),
    cancel,
    retry,
    readPeerEvidence: (updateId) =>
      Ref.get(stateRef).pipe(
        Effect.map((state) => {
          const attempt = state.attempts.find((entry) => entry.updateId === updateId);
          return attempt?.hosts.find((host) => host.environmentId === options.hosts.laptop)
            ?.peerEvidence;
        }),
      ),
    refreshPeerEvidence,
    listAvailablePeerUpdates,
    subscribePeerReturned: Stream.fromPubSub(peerReturnedPubSub),
  };
});

const DEFAULT_RECONCILE_INTERVAL = Duration.seconds(30);

/**
 * Production Vigilia stable-update coordinator and supervisor peer-bridge layer.
 * Activates ONLY when running in Vigilia stable role (`MESURA_STABLE_UPDATE_ROLE=vigilia`)
 * outside desktop mode — never on desktop or Dev/Lab channels.
 */
export const layerStableUpdateCoordinatorAndPeerBridge: Layer.Layer<
  never,
  never,
  | ServerConfig.ServerConfig
  | ServerRuntimeStartup.ServerRuntimeStartup
  | ServerEnvironment.ServerEnvironment
  | ProviderRuntimeRecovery.ProviderRuntimeRecoveryService
  | PeerLinks.PeerLinks
  | HttpClient.HttpClient
> = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const env = yield* HostProcess.Environment;
    if (config.mode === "desktop" || env[STABLE_UPDATE_ROLE_ENV]?.trim() !== "vigilia") {
      return Layer.empty;
    }

    const startup = yield* ServerRuntimeStartup.ServerRuntimeStartup;
    const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
    const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
    const peerLinks = yield* PeerLinks.PeerLinks;
    const httpClient = yield* HttpClient.HttpClient;
    const terminalManager = yield* Effect.serviceOption(TerminalManager.TerminalManager);
    const workEvidence = yield* Effect.serviceOption(StableUpdateWorkEvidence);

    const vigiliaEnvironmentId = yield* serverEnvironment.getEnvironmentId;
    const configuredLaptopId = env[STABLE_UPDATE_LAPTOP_ENV_ID]?.trim() ?? "";

    // Pin trusted source independently of the checkout's own git config.
    const trustedSource =
      env[STABLE_UPDATE_TRUSTED_SOURCE_ENV] !== undefined
        ? env[STABLE_UPDATE_TRUSTED_SOURCE_ENV].trim()
        : STABLE_UPDATE_TRUSTED_SOURCE_DEFAULT;
    const sourceRepo = env[STABLE_UPDATE_SOURCE_REPO_ENV]?.trim() ?? "";
    const checksApiBaseUrl = env[STABLE_UPDATE_CHECKS_API_BASE_URL_ENV]?.trim() || undefined;
    const checksAuthToken = env.GITHUB_TOKEN?.trim() || env.GH_TOKEN?.trim() || undefined;
    const deployHome = env.HOME?.trim() || NodeOS.homedir();

    const peerClient = makePeerStableUpdateClient({
      coordinatorEnvironmentId: vigiliaEnvironmentId,
      peerLinks,
      httpClient,
    });

    const readLocalWorkSnapshot = Effect.fn("StableUpdates.vigilia.readLocalWorkSnapshot")(
      function* (): Effect.fn.Return<LocalWorkStateSnapshot | undefined> {
        const terminals =
          terminalManager._tag === "Some"
            ? yield* terminalManager.value.listMetadata.pipe(Effect.orElseSucceed(() => undefined))
            : undefined;
        const clientWorkEvidence =
          workEvidence._tag === "Some" ? yield* workEvidence.value.readFresh() : undefined;
        return collectRealLocalWorkSnapshot({ terminals, clientWorkEvidence });
      },
    );

    const verifyTargetLaptop = Effect.fn("StableUpdates.vigilia.verifyTargetLaptop")(function* () {
      if (configuredLaptopId === "" || configuredLaptopId === vigiliaEnvironmentId) {
        return yield* new StableUpdateCoordinatorError({
          reason: "laptop-not-configured",
          message:
            "MESURA_STABLE_UPDATE_LAPTOP_ENVIRONMENT_ID must pin the paired laptop environment ID.",
        });
      }
      const linked = yield* peerLinks.get(EnvironmentId.make(configuredLaptopId)).pipe(
        Effect.mapError(
          (cause) =>
            new StableUpdateCoordinatorError({
              reason: "laptop-link-unreadable",
              message: `Could not verify paired link for laptop ${configuredLaptopId}: ${cause.message}`,
            }),
        ),
      );
      if (linked._tag === "None") {
        return yield* new StableUpdateCoordinatorError({
          reason: "laptop-not-linked",
          message: `Configured laptop ${configuredLaptopId} is not paired in PeerLinks.`,
        });
      }
    });

    const coordinator = yield* makeStableUpdateCoordinator({
      stateDirectory: config.stateDir,
      source: trustedSource,
      hosts: { vigilia: vigiliaEnvironmentId, laptop: configuredLaptopId },
      verifyDownloadedLocally: false,
      verifyTargetLaptop: verifyTargetLaptop(),
      readMain:
        sourceRepo.length > 0
          ? readTrustedGitMainRevision(sourceRepo, { trustedSource }).pipe(
              Effect.filterOrFail(
                (rev): rev is string => rev !== undefined,
                () =>
                  new StableUpdateCoordinatorError({
                    reason: "main-unreadable",
                    message: `Could not resolve trusted main from ${sourceRepo}.`,
                  }),
              ),
            )
          : Effect.fail(
              new StableUpdateCoordinatorError({
                reason: "source-repo-unconfigured",
                message: "MESURA_STABLE_UPDATE_SOURCE_REPO is not configured.",
              }),
            ),
      build: (request, context) =>
        Effect.tryPromise({
          try: (signal) =>
            prepareStableRevision({
              revision: request.revision,
              priority: request.priority,
              deployHome,
              sourceRepository: sourceRepo,
              trustedSource,
              signal,
              ...(context?.retainedRevisions === undefined
                ? {}
                : { retainedRevisions: context.retainedRevisions }),
            }),
          catch: (cause) => toCoordinatorError("prepare-failed", cause),
        }).pipe(
          Effect.map((prepared) => ({
            source: prepared.source,
            packages: {
              [vigiliaEnvironmentId]: prepared.vigilia.packageDirectory,
              [configuredLaptopId]: prepared.desktop.packageDirectory,
            },
          })),
        ),
      readChecks: (revision) =>
        readAuthoritativeCheckEvidence({
          httpClient,
          trustedSource,
          revision,
          ...(checksApiBaseUrl === undefined ? {} : { apiBaseUrl: checksApiBaseUrl }),
          ...(checksAuthToken === undefined ? {} : { authToken: checksAuthToken }),
        }),
      readHost: (environmentId) =>
        environmentId === vigiliaEnvironmentId
          ? Effect.gen(function* () {
              const installedRevision = yield* Effect.promise(() =>
                readSelectedRevisionFile(config.baseDir, ""),
              );
              const snapshot = yield* readLocalWorkSnapshot();
              return {
                installedRevision,
                orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
                supportedProtocolVersions: [ORCHESTRATION_PROTOCOL_VERSION],
                connection: "unmetered" as const,
                work: snapshot?.work,
              };
            })
          : environmentId === ""
            ? Effect.succeed({
                installedRevision: "",
                connection: "offline" as const,
                work: undefined,
              })
            : peerClient.readHostStatus(environmentId, ""),
      checkReconnectCompatibility: Effect.fn("StableUpdates.checkReconnectCompatibility")(
        function* (environmentId, _revision, compatContext) {
          const clientProtocolVersions =
            workEvidence._tag === "Some"
              ? yield* workEvidence.value.readActiveProtocolVersions
              : [ORCHESTRATION_PROTOCOL_VERSION];
          if (environmentId === vigiliaEnvironmentId) {
            return checkCandidateReconnectCompatibility({
              targetRole: "vigilia",
              candidateProtocolVersions: compatContext?.candidateProtocolVersions,
              localProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
              clientProtocolVersions,
              ...(compatContext?.peerProtocolVersion === undefined
                ? {}
                : { peerProtocolVersion: compatContext.peerProtocolVersion }),
              peerAlreadyOnCandidate: compatContext?.peerAlreadyOnCandidate === true,
            });
          }
          const capabilitiesOk = yield* peerLinks.resolve(EnvironmentId.make(environmentId)).pipe(
            Effect.map(
              (resolved) =>
                resolved.capabilities.linkFence === true &&
                resolved.capabilities.mcpModeLimitHeader === true,
            ),
            Effect.orElseSucceed(() => false),
          );
          return checkCandidateReconnectCompatibility({
            targetRole: "desktop",
            candidateProtocolVersions: compatContext?.candidateProtocolVersions,
            localProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
            peerProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
            peerAlreadyOnCandidate: compatContext?.peerAlreadyOnCandidate === true,
            peerCapabilitiesCompatible: capabilitiesOk,
          });
        },
      ),
      download: (input) =>
        peerClient.preloadPackage({
          environmentId: input.environmentId,
          revision: input.revision,
          packageDirectory: input.packageDirectory,
          ...(input.expectedManifestSha256 === undefined
            ? {}
            : { expectedManifestSha256: input.expectedManifestSha256 }),
          ...(input.retainedRevisions === undefined
            ? {}
            : { retainRevisions: input.retainedRevisions }),
          role: "desktop",
        }),
      handoff: (request) =>
        request.environmentId === vigiliaEnvironmentId
          ? readLocalWorkSnapshot().pipe(
              Effect.flatMap((snapshot) =>
                performLocalVigiliaHandoff({
                  lifecycle: recovery.stableUpdates,
                  baseDir: config.baseDir,
                  environmentId: vigiliaEnvironmentId,
                  request,
                  work: snapshot?.work,
                  ...(snapshot?.observedAt === undefined
                    ? {}
                    : { workObservedAt: snapshot.observedAt }),
                  readFreshWorkState: readLocalWorkSnapshot(),
                }),
              ),
              Effect.as({ status: "handed-off" as const }),
            )
          : peerClient.handoff(request),
      readHostAttemptState: (environmentId, updateId) =>
        environmentId === vigiliaEnvironmentId
          ? inspectLocalHostAttemptState({
              baseDir: config.baseDir,
              environmentId: vigiliaEnvironmentId,
              updateId,
              lifecycle: recovery.stableUpdates,
            }).pipe(Effect.map((result) => result.state))
          : peerClient.readAttemptState(environmentId, updateId),
      readInstallation: (environmentId, updateId) =>
        environmentId === vigiliaEnvironmentId
          ? readLocalHostInstallationReceipt({
              baseDir: config.baseDir,
              environmentId: vigiliaEnvironmentId,
              updateId,
              lifecycle: recovery.stableUpdates,
            })
          : peerClient.readReceipt(environmentId, updateId),
      readPullRequests: (from, to) =>
        sourceRepo.length > 0 && trustedSource.length > 0
          ? readAuthoritativePullRequestsInterval({
              httpClient,
              repoPath: sourceRepo,
              trustedSource,
              fromRevision: from,
              toRevision: to,
              ...(checksApiBaseUrl === undefined ? {} : { apiBaseUrl: checksApiBaseUrl }),
              ...(checksAuthToken === undefined ? {} : { authToken: checksAuthToken }),
            })
          : Effect.undefined,
      cancelHostCut: ({ environmentId, updateId }) =>
        environmentId === vigiliaEnvironmentId
          ? cancelServerStableUpdateCut({
              lifecycle: recovery.stableUpdates,
              environmentId,
              attemptId: updateId,
            })
          : peerClient.cancelCut({ environmentId, updateId }),
      retryHostTurn: ({ environmentId, updateId, threadId, originalRunId }) =>
        environmentId === vigiliaEnvironmentId && originalRunId !== undefined
          ? recovery.stableUpdates.retryTurn(
              { environmentId, updateId },
              { threadId, originalRunId },
            )
          : Effect.fail(
              new StableUpdateCoordinatorError({
                reason: "remote-retry-unsupported",
                message: "Remote turn retry must go through authorized supervisor repair.",
              }),
            ),
    }).pipe(Effect.orDie);

    // Run durable server-owned reconciliation in the background after startup so a browser
    // disconnect never interrupts preparation, preloading, handoff, or receipt tracking.
    yield* startup.awaitCommandReady.pipe(
      Effect.andThen(
        coordinator.reconcile.pipe(
          Effect.ignore,
          Effect.repeat(Schedule.spaced(DEFAULT_RECONCILE_INTERVAL)),
        ),
      ),
      Effect.ignoreCause,
      Effect.forkScoped,
    );

    const coordinatorLayer = Layer.succeed(StableUpdateCoordinator, coordinator);
    if (configuredLaptopId === "" || configuredLaptopId === vigiliaEnvironmentId) {
      return coordinatorLayer as Layer.Layer<never>;
    }

    const peerBridge = makeCoordinatorSupervisorPeerBridge({
      environmentId: configuredLaptopId,
      readEvidence: coordinator.refreshPeerEvidence,
      listAvailableUpdates: coordinator.listAvailablePeerUpdates,
      repairTurn: peerClient.repairTurn,
      onRepairApplied: (updateId) => coordinator.refreshPeerEvidence(updateId).pipe(Effect.asVoid),
      subscribePeerReturned: coordinator.subscribePeerReturned,
    });

    return Layer.merge(
      coordinatorLayer,
      Layer.succeed(StableUpdateSupervisorPeerBridge, peerBridge),
    ) as Layer.Layer<never>;
  }),
);
