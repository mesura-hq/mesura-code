// oxlint-disable effecttsgo/node-builtin-import -- Handoff writes durable preflight/request JSON files for the detached standalone installer.
import * as NodePath from "node:path";

import {
  coordinateDetachedInstallerHandoff,
  preflightStableUpdate,
  readCurrentProcessIdentity,
  stableUpdatePaths,
  verifyStablePackage,
  type StableUpdateHostRole,
  type StableUpdatePreflightEvidence,
  type StableUpdateRefusalReason,
  type StableUpdateWorkState,
  type VerifiedStablePackage,
} from "@t3tools/shared/stableUpdateInstaller";
import { replaceFileDurably } from "@t3tools/shared/stableUpdateSnapshot";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import type { StableUpdateInventory, StableUpdateLifecycle } from "./inventory.ts";
import { createVigiliaStableUpdateHost } from "./installer.ts";
import {
  isVigiliaLauncherControlled,
  requestVigiliaLauncherCutover,
} from "./vigiliaLauncherCutover.ts";

function formatJsonPretty(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

export class StableUpdateHandoffError extends Schema.TaggedError<StableUpdateHandoffError>()(
  "StableUpdateHandoffError",
  {
    operation: Schema.Literals(["identity", "write-evidence", "write-request", "spawn-installer"]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Stable update handoff failed during ${this.operation}.`;
  }
}

export interface PrepareServerStableUpdateInput {
  readonly lifecycle: StableUpdateLifecycle;
  readonly environmentId: string;
  readonly attemptId: string;
  readonly role: StableUpdateHostRole;
  readonly packageDirectory: string;
  readonly expectedPackageId?: string;
  readonly expectedManifestSha256?: string;
  readonly platform?: string;
  readonly arch?: string;
}

export type PrepareServerStableUpdateResult =
  | {
      readonly status: "draining";
      readonly pkg: VerifiedStablePackage;
      readonly inventory: StableUpdateInventory;
    }
  | {
      readonly status: "blocked" | "deferred";
      readonly pkg: VerifiedStablePackage;
      readonly inventory: StableUpdateInventory;
    }
  | {
      readonly status: "refused";
      readonly reason: "package-identity" | "package-integrity" | "incompatible";
    };

/**
 * Begins the server-owned Phase 1 cut lifecycle for a verified local package. When blockers
 * remain (approvals, secrets, uncertain operations, unrecoverable sessions) the caller can
 * inspect them, Stop threads, cancel via `cancelServerStableUpdateCut`, or let the 5-minute
 * deadline defer the cut while keeping the running version operational.
 */
export const prepareServerStableUpdateCut = Effect.fn("StableUpdates.prepareCut")(function* (
  input: PrepareServerStableUpdateInput,
) {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Handoff verifies target package against host platform/arch.
  const platform = input.platform ?? process.platform;
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Handoff verifies target package against host platform/arch.
  const arch = input.arch ?? process.arch;
  const verified = yield* Effect.promise(() =>
    verifyStablePackage({
      packageDirectory: input.packageDirectory,
      role: input.role,
      platform,
      arch,
    }),
  );
  if (!verified.ok) {
    return { status: "refused" as const, reason: verified.reason };
  }
  if (input.expectedPackageId !== undefined && verified.pkg.packageId !== input.expectedPackageId) {
    return { status: "refused" as const, reason: "package-identity" as const };
  }
  if (
    input.expectedManifestSha256 !== undefined &&
    verified.pkg.manifestSha256 !== input.expectedManifestSha256
  ) {
    return { status: "refused" as const, reason: "package-integrity" as const };
  }

  const key = { environmentId: input.environmentId, updateId: input.attemptId };
  yield* input.lifecycle.begin({ ...key, packageId: verified.pkg.packageId });
  const inventory = yield* input.lifecycle.read(key);
  if (inventory.status === "deferred") {
    return { status: "deferred" as const, pkg: verified.pkg, inventory };
  }
  if (inventory.blockers.length > 0) {
    return { status: "blocked" as const, pkg: verified.pkg, inventory };
  }
  return { status: "draining" as const, pkg: verified.pkg, inventory };
});

export const cancelServerStableUpdateCut = Effect.fn("StableUpdates.cancelCut")(function* (input: {
  readonly lifecycle: StableUpdateLifecycle;
  readonly environmentId: string;
  readonly attemptId: string;
}) {
  yield* input.lifecycle.cancel({
    environmentId: input.environmentId,
    updateId: input.attemptId,
  });
});

export interface SealAndHandoffInput {
  readonly lifecycle: StableUpdateLifecycle;
  readonly environmentId: string;
  readonly attemptId: string;
  readonly role: StableUpdateHostRole;
  readonly baseDir: string;
  readonly pkg: VerifiedStablePackage;
  readonly databasePaths?: ReadonlyArray<string>;
  readonly installArtifactPath?: string;
  readonly unsavedDrafts?: ReadonlyArray<string>;
  readonly activeTerminals?: ReadonlyArray<string>;
  readonly inUse?: boolean;
  /** Original observation timestamp of the work evidence (never fabricated at handoff time). */
  readonly workObservedAt?: string;
  /** Re-reads authoritative local work state immediately before sealing `cut`. */
  readonly readFreshWorkState?: Effect.Effect<
    { readonly work: StableUpdateWorkState; readonly observedAt: string } | undefined
  >;
  readonly activeCommand?: string;
  readonly activeArgs?: ReadonlyArray<string>;
  readonly previousActiveCommand?: string;
  readonly previousActiveArgs?: ReadonlyArray<string>;
  readonly trialArgs?: ReadonlyArray<string>;
  readonly trialEnv?: Readonly<NodeJS.ProcessEnv>;
  readonly detachedInstaller?: {
    readonly command?: string;
    readonly entryPath: string;
    readonly argsPrefix?: ReadonlyArray<string>;
    readonly env?: Readonly<NodeJS.ProcessEnv>;
  };
}

export type SealAndHandoffResult =
  | {
      readonly status: "handed-off";
      readonly inventory: StableUpdateInventory;
      readonly evidence: StableUpdatePreflightEvidence;
      readonly requestFile: string;
      readonly installerPid?: number;
    }
  | {
      readonly status: "refused";
      readonly reason: StableUpdateRefusalReason;
      readonly inventory?: StableUpdateInventory;
    };

/**
 * Validates preflight, work evidence, and Phase 1 draining state before writing handoff files or
 * sealing `cut`. With `detachedInstaller`, seals `cut` only after the worker holds
 * `installer.lock.sqlite`, revalidates, and stages the package; never reopens admission after `cut`.
 */
export const sealAndHandoffServerStableUpdate = Effect.fn("StableUpdates.sealAndHandoff")(
  function* (input: SealAndHandoffInput) {
    const key = { environmentId: input.environmentId, updateId: input.attemptId };
    const cancelDrainingIfPossible = input.lifecycle.cancel(key).pipe(Effect.ignore);

    const owner = readCurrentProcessIdentity();
    if (owner === undefined) {
      yield* cancelDrainingIfPossible;
      return yield* new StableUpdateHandoffError({
        operation: "identity",
        cause: new Error(
          "Cannot seal stable update handoff without boot-qualified server process identity.",
        ),
      });
    }

    // Missing work evidence must NEVER be treated as empty drafts/terminals.
    if (input.unsavedDrafts === undefined || input.activeTerminals === undefined) {
      yield* cancelDrainingIfPossible;
      return { status: "refused" as const, reason: "active-use" as const };
    }
    if (input.unsavedDrafts.length > 0) {
      yield* cancelDrainingIfPossible;
      return { status: "refused" as const, reason: "draft" as const };
    }
    if (input.activeTerminals.length > 0) {
      yield* cancelDrainingIfPossible;
      return { status: "refused" as const, reason: "terminal" as const };
    }
    if (input.inUse === true) {
      yield* cancelDrainingIfPossible;
      return { status: "refused" as const, reason: "active-use" as const };
    }

    const currentInventory = yield* input.lifecycle.read(key);
    if (currentInventory.status !== "draining") {
      return {
        status: "refused" as const,
        reason: "active-use" as const,
        inventory: currentInventory,
      };
    }
    if (currentInventory.packageId !== input.pkg.packageId) {
      yield* cancelDrainingIfPossible;
      return {
        status: "refused" as const,
        reason: "package-identity" as const,
        inventory: currentInventory,
      };
    }
    if (currentInventory.blockers.length > 0) {
      yield* cancelDrainingIfPossible;
      return {
        status: "refused" as const,
        reason: "active-use" as const,
        inventory: currentInventory,
      };
    }

    const recordedAt = input.workObservedAt ?? DateTime.formatIso(yield* DateTime.now);
    const evidence: StableUpdatePreflightEvidence = {
      attemptId: input.attemptId,
      environmentId: input.environmentId,
      revision: input.pkg.revision,
      packageId: input.pkg.packageId,
      owner,
      unsavedDrafts: input.unsavedDrafts,
      activeTerminals: input.activeTerminals,
      inUse: false,
      recordedAt,
    };

    // Run fast non-blocking preflight BEFORE writing files or sealing the cut.
    // When handing off to a detached installer worker, skip running PRAGMA quick_check on the
    // live server process so the detached worker executes the single authoritative SQLite check.
    const preflightHost = createVigiliaStableUpdateHost({
      baseDir: input.baseDir,
      attemptId: input.attemptId,
      ...(input.databasePaths === undefined ? {} : { databasePaths: input.databasePaths }),
      environmentId: input.environmentId,
      phase1UpdateId: input.attemptId,
      preflightEvidence: evidence,
      previousOwner: owner,
      allowSelfOwner: true,
      handoffCoordinated: true,
      ...(input.detachedInstaller !== undefined ? { skipSqlitePhase1Check: true } : {}),
    });
    const preflight = yield* Effect.promise(() =>
      preflightStableUpdate({
        role: input.role,
        attemptId: input.attemptId,
        baseDir: input.baseDir,
        packageDirectory: input.pkg.packageDirectory,
        ...(input.databasePaths === undefined ? {} : { databasePaths: input.databasePaths }),
        ...(input.detachedInstaller !== undefined ? { skipMigrationCheck: true } : {}),
        host: preflightHost,
      }),
    );
    if (!preflight.ok) {
      yield* cancelDrainingIfPossible;
      return {
        status: "refused" as const,
        reason: preflight.reason,
        inventory: currentInventory,
      };
    }

    const paths = stableUpdatePaths(input.baseDir, input.attemptId);
    const writeEvidenceExit = yield* Effect.tryPromise({
      try: () => replaceFileDurably(paths.preflightEvidenceFile, formatJsonPretty(evidence)),
      catch: (cause) => new StableUpdateHandoffError({ operation: "write-evidence", cause }),
    }).pipe(Effect.exit);
    if (Exit.isFailure(writeEvidenceExit)) {
      yield* cancelDrainingIfPossible;
      return yield* Effect.failCause(writeEvidenceExit.cause);
    }

    const coordinatedMode = input.detachedInstaller !== undefined;
    const requestFile = NodePath.join(paths.attemptDir!, "handoff-request.json");
    const requestPayload = {
      action: "activate" as const,
      role: input.role,
      attemptId: input.attemptId,
      environmentId: input.environmentId,
      phase1UpdateId: input.attemptId,
      baseDir: input.baseDir,
      packageDirectory: input.pkg.packageDirectory,
      ...(coordinatedMode ? { handoffCoordinated: true } : {}),
      ...(input.databasePaths === undefined ? {} : { databasePaths: input.databasePaths }),
      ...(input.installArtifactPath === undefined
        ? {}
        : { installArtifactPath: input.installArtifactPath }),
      previousOwner: owner,
      preflightEvidence: evidence,
      ...(input.activeCommand === undefined ? {} : { activeCommand: input.activeCommand }),
      ...(input.activeArgs === undefined ? {} : { activeArgs: input.activeArgs }),
      ...(input.previousActiveCommand === undefined
        ? {}
        : { previousActiveCommand: input.previousActiveCommand }),
      ...(input.previousActiveArgs === undefined
        ? {}
        : { previousActiveArgs: input.previousActiveArgs }),
      ...(input.trialArgs === undefined ? {} : { trialArgs: input.trialArgs }),
      ...(input.trialEnv === undefined ? {} : { trialEnv: input.trialEnv }),
    };

    const writeRequestExit = yield* Effect.tryPromise({
      try: () => replaceFileDurably(requestFile, formatJsonPretty(requestPayload)),
      catch: (cause) => new StableUpdateHandoffError({ operation: "write-request", cause }),
    }).pipe(Effect.exit);
    if (Exit.isFailure(writeRequestExit)) {
      yield* cancelDrainingIfPossible;
      return yield* Effect.failCause(writeRequestExit.cause);
    }

    const recheckWorkBeforeSeal = Effect.gen(function* (): Effect.fn.Return<
      StableUpdateRefusalReason | undefined
    > {
      if (input.readFreshWorkState === undefined) return undefined;
      const fresh = yield* input.readFreshWorkState.pipe(Effect.orElseSucceed(() => undefined));
      if (fresh === undefined) return "active-use";
      if (fresh.work.unsavedDrafts.length > 0) return "draft";
      if (fresh.work.activeTerminals.length > 0) return "terminal";
      if (fresh.work.inUse) return "active-use";
      return undefined;
    });

    if (input.detachedInstaller === undefined) {
      const workBlocker = yield* recheckWorkBeforeSeal;
      if (workBlocker !== undefined) {
        yield* cancelDrainingIfPossible;
        return {
          status: "refused" as const,
          reason: workBlocker,
          inventory: currentInventory,
        } satisfies SealAndHandoffResult;
      }
      yield* input.lifecycle.sealCut(key);
      const inventory = yield* input.lifecycle.read(key);
      return {
        status: "handed-off" as const,
        inventory,
        evidence,
        requestFile,
      } satisfies SealAndHandoffResult;
    }

    const runWithContext = Effect.runPromiseExitWith(yield* Effect.context<never>());
    const detached = input.detachedInstaller;
    const args = [
      ...(detached.argsPrefix ?? []),
      ...(detached.entryPath === "" ? [] : [NodePath.resolve(detached.entryPath)]),
      "--request-file",
      NodePath.resolve(requestFile),
    ];

    let cutSealed = false;
    let sealRefusalReason: StableUpdateRefusalReason | undefined;
    const useLauncherCutover = input.role === "vigilia" && isVigiliaLauncherControlled();

    const handoffExit = yield* Effect.tryPromise({
      try: async () => {
        if (useLauncherCutover) {
          return await requestVigiliaLauncherCutover({
            attemptId: input.attemptId,
            requestFile: NodePath.resolve(requestFile),
            installerCommand: detached.command ?? process.execPath,
            installerArgs: args,
            onCommitCut: async () => {
              const blockerExit = await runWithContext(recheckWorkBeforeSeal);
              if (Exit.isFailure(blockerExit)) {
                sealRefusalReason = "active-use";
                return { ok: false as const, reason: "active-use" as const };
              }
              if (blockerExit.value !== undefined) {
                sealRefusalReason = blockerExit.value;
                return { ok: false as const, reason: blockerExit.value };
              }
              const startedAtExit = await runWithContext(DateTime.now);
              const startedAt = DateTime.formatIso(
                Exit.isSuccess(startedAtExit) ? startedAtExit.value : DateTime.nowUnsafe(),
              );
              const sealExit = await runWithContext(input.lifecycle.sealCut(key));
              if (Exit.isFailure(sealExit)) {
                sealRefusalReason = "active-use";
                return { ok: false as const, reason: "active-use" as const };
              }
              cutSealed = true;
              return { ok: true as const, startedAt };
            },
          });
        }
        return await coordinateDetachedInstallerHandoff({
          execPath: detached.command ?? process.execPath,
          args,
          env: { ...process.env, ...detached.env },
          attemptId: input.attemptId,
          onCommitCut: async () => {
            const blockerExit = await runWithContext(recheckWorkBeforeSeal);
            if (Exit.isFailure(blockerExit)) {
              sealRefusalReason = "active-use";
              return false;
            }
            if (blockerExit.value !== undefined) {
              sealRefusalReason = blockerExit.value;
              return false;
            }
            const sealExit = await runWithContext(input.lifecycle.sealCut(key));
            if (Exit.isFailure(sealExit)) {
              return false;
            }
            cutSealed = true;
            return true;
          },
        });
      },
      catch: (cause) => new StableUpdateHandoffError({ operation: "spawn-installer", cause }),
    }).pipe(Effect.exit);

    if (Exit.isFailure(handoffExit)) {
      if (!cutSealed) {
        yield* cancelDrainingIfPossible;
      }
      return yield* Effect.failCause(handoffExit.cause);
    }

    const coordinated = handoffExit.value;
    if (coordinated.status === "refused") {
      if (!cutSealed) {
        yield* cancelDrainingIfPossible;
      }
      const latestInventory = yield* input.lifecycle
        .read(key)
        .pipe(Effect.orElseSucceed(() => currentInventory));
      return {
        status: "refused" as const,
        reason: sealRefusalReason ?? coordinated.reason ?? "active-use",
        inventory: latestInventory,
      } satisfies SealAndHandoffResult;
    }

    const inventory = yield* input.lifecycle.read(key);
    return {
      status: "handed-off" as const,
      inventory,
      evidence,
      requestFile,
      ...(coordinated.pid === undefined ? {} : { installerPid: coordinated.pid }),
    } satisfies SealAndHandoffResult;
  },
);
