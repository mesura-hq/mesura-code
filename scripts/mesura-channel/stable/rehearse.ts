// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Standalone stable-update rehearsal CLI runs directly under Node outside Effect.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";

import type { StableUpdateCoordinatorOptions } from "../../../apps/server/src/stableUpdates/coordinatorCore.ts";
import type {
  StableUpdateHostObservation,
  StableUpdateInstallerReceipt,
} from "../../../apps/server/src/stableUpdates/distribution.ts";
import {
  checkSqliteMigrationReadiness,
  defaultCloneFile,
  defaultDatabasePaths,
  readAvailableBytes,
  readSelectedRevisionFile,
  stageVerifiedPackage,
  stableUpdatePaths,
  switchCurrentRevisionLink,
  verifyStablePackage,
  writeSelectedRevisionFile,
  type StableUpdateHost,
  type StableUpdateHostRole,
  type StableUpdateOutcome,
} from "../../../packages/shared/src/stableUpdateInstaller.ts";
import { replaceFileDurably } from "../../../packages/shared/src/stableUpdateSnapshot.ts";
import {
  isValidCheckoutSourceIdentity,
  isValidWebAssetsDigest,
  type CheckoutSourceIdentity,
  type WebAssetsDigest,
} from "./buildProvenance.ts";
import {
  assertDerivedHostPathsContained,
  assertPathContainedInRoot,
  isRecord,
  isValidEnvironmentId,
  isValidRevision,
  parseFlagArgs,
  readStringFlag,
  validateIsolationRoot,
  type RefusalResult,
} from "./isolation.ts";
import type {
  RehearsalInventoryTurnRecord,
  RehearsalPreparedOrchestration,
  RehearsalProviderEvidence,
  RehearsalProviderScript,
} from "./rehearsalOrchestration.ts";

const REHEARSAL_STATE_SUBDIR = "rehearsal-state";
const REHEARSAL_JOURNAL_FILE = "rehearsal.json";
const REHEARSAL_TRUSTED_SOURCE = "https://example.invalid/mesura-code";
const PROVIDER_EVIDENCE_MAX_AGE_MS = 24 * 60 * 60 * 1_000;
const MAX_FUTURE_CLOCK_SKEW_MS = 60_000;

export const NORMAL_DOWNTIME_TARGET_MS = {
  minimum: 10_000,
  maximum: 30_000,
} as const;

export const BROWSER_RELOAD_REQUIRED_CHECKS = [
  "coordinator-temporarily-unreachable",
  "same-pinned-operation",
  "unsent-draft-preserved",
  "no-second-authorization",
] as const;

export type ObservedInterval =
  | {
      readonly status: "measured";
      readonly startedAt: string;
      readonly finishedAt: string;
      readonly durationMs: number;
    }
  | {
      readonly status: "pending" | "unknown";
      readonly reason: string;
    };

export interface RehearsalHostConfig {
  readonly role: StableUpdateHostRole;
  readonly environmentId: string;
  readonly userHome: string;
  readonly baseDir: string;
  readonly packageDirectory: string;
}

export interface RehearsalScenario {
  readonly hosts: ReadonlyArray<RehearsalHostConfig>;
  readonly candidate: {
    readonly revision: string;
    readonly packages: Readonly<Record<StableUpdateHostRole, string>>;
  };
  readonly nextMain: {
    readonly revision: string;
    readonly packages: Readonly<Record<StableUpdateHostRole, string>>;
  };
  readonly disconnectAfterAuthorization: string;
  readonly migrationFailureOn: StableUpdateHostRole;
  readonly interruptRecoveryOn: StableUpdateHostRole;
  readonly providerScript: RehearsalProviderScript;
}

export interface RehearsalCheckpoint {
  readonly kind: string;
  readonly observedAt: string;
  readonly revision?: string;
  readonly environmentId?: string;
  readonly installedRevision?: string;
  readonly requestedRevision?: string;
  readonly updateId?: string;
}

export interface RehearsalInventoryRecoveryReport {
  readonly status: "measured" | "unknown" | "failed";
  readonly mode: "runtime-control-recovered" | "unobserved";
  readonly seededTurnCount: number;
  readonly recoveredTurnCount: number;
  readonly pendingTurnCount: number;
  readonly attemptStatus: string | null;
  readonly observedViaControlEndpoint: boolean;
  readonly reason?: string;
}

export interface RehearsalHostReport {
  readonly role: StableUpdateHostRole;
  readonly environmentId: string;
  readonly baseDir: string;
  readonly previousRevision: string;
  readonly trialRevision?: string;
  readonly installedRevision: string;
  readonly installation: "committed" | "rolled-back" | "pending" | "cancelled";
  readonly failure?: string;
  readonly recoveryInterruptions: number;
  readonly committedDataBefore: ReadonlyArray<ReadonlyArray<string>>;
  readonly committedDataAfter: ReadonlyArray<ReadonlyArray<string>>;
  readonly originalInventory?: ReadonlyArray<RehearsalInventoryTurnRecord>;
  readonly recoveredTurns?: ReadonlyArray<RehearsalInventoryTurnRecord>;
  readonly inventoryRecovery?: RehearsalInventoryRecoveryReport;
}

export interface ProviderDeploymentEvidence {
  readonly status: "missing" | "synthetic-only" | "blocked" | "failed" | "inconclusive" | "passed";
  readonly reason?: string;
  readonly observedAt?: string;
  readonly revision?: string;
  readonly isolatedProjectDir?: string;
}

export interface BrowserReloadReport {
  readonly status: "pending" | "passed" | "failed";
  readonly requiredChecks: ReadonlyArray<string>;
  readonly observedAt?: string;
  readonly authorizeCount?: number;
  readonly reason?: string;
}

export interface RehearsalTimingReport {
  readonly source: "simulated-rehearsal" | "packaged-isolated";
  readonly preparation: ObservedInterval;
  readonly hosts: Readonly<
    Record<
      string,
      {
        readonly transfer: ObservedInterval;
        readonly downtime: ObservedInterval;
        readonly lastAgentRecovery: ObservedInterval;
        readonly activeRetry?: ObservedInterval;
      }
    >
  >;
  readonly targets: {
    readonly normalDowntimeMs: { readonly minimum: number; readonly maximum: number };
    readonly preCutBlockerWaitMs: number;
  };
  readonly historicalReferenceMeasurements: {
    readonly note: string;
    readonly vigiliaMedianBuildMs: number;
    readonly vigiliaServerMedianBuildMs: number;
    readonly laptopUncompressedTransferMs: number;
    readonly laptopAppReadyToBackendReadyMedianMs: number;
  };
  readonly pendingObservations: ReadonlyArray<string>;
}

export interface RehearsalReport {
  readonly status: "ok";
  readonly runKind: "synthetic-rehearsal" | "packaged-real";
  readonly updateId: string;
  readonly authorizedRevision: string;
  readonly authorizationCount: number;
  readonly checkpoints: ReadonlyArray<RehearsalCheckpoint>;
  readonly hosts: ReadonlyArray<RehearsalHostReport>;
  readonly providerRehearsal?: RehearsalProviderEvidence;
  readonly timing: RehearsalTimingReport;
  readonly browserReload: BrowserReloadReport;
  readonly deployment: {
    readonly ready: boolean;
    readonly blockers: ReadonlyArray<string>;
    readonly providers: {
      readonly codex: ProviderDeploymentEvidence;
      readonly claude: ProviderDeploymentEvidence;
    };
  };
}

interface PersistedRehearsalJournal {
  readonly version: 1;
  readonly root: string;
  readonly runKind: "synthetic-rehearsal" | "packaged-real";
  readonly updateId: string;
  readonly authorizedRevision: string;
  readonly authorizationCount: number;
  readonly scenario?: RehearsalScenario;
  readonly coordinatorStateDir: string;
  readonly pauseBeforeCut?: string;
  readonly checkpoints: ReadonlyArray<RehearsalCheckpoint>;
  readonly hosts: ReadonlyArray<RehearsalHostReport>;
  readonly pendingOrchestration?: Readonly<Record<string, RehearsalPreparedOrchestration>>;
  readonly providerRehearsal?: RehearsalProviderEvidence;
  readonly timing: RehearsalTimingReport;
  readonly browserReload: BrowserReloadReport;
}

const RECOVERY_INTERRUPTED_ERROR_PREFIX = "phase6-rehearsal-recovery-interrupted:";

function makeRecoveryInterruptedError(environmentId: string): Error {
  return new Error(`${RECOVERY_INTERRUPTED_ERROR_PREFIX}${environmentId}`);
}

function isRecoveryInterruptedError(cause: unknown, environmentId: string): boolean {
  return (
    cause instanceof Error &&
    cause.message === `${RECOVERY_INTERRUPTED_ERROR_PREFIX}${environmentId}`
  );
}

function refuse(
  reason: string,
  message: string,
  details?: Readonly<Record<string, unknown>>,
): RefusalResult {
  return details === undefined
    ? { status: "refused", reason, message }
    : { status: "refused", reason, message, details };
}

function measureInterval(startedMs: number, finishedMsRaw = Date.now()): ObservedInterval {
  const finishedMs = Math.max(startedMs, finishedMsRaw);
  return {
    status: "measured",
    startedAt: new Date(startedMs).toISOString(),
    finishedAt: new Date(finishedMs).toISOString(),
    durationMs: finishedMs - startedMs,
  };
}

function readDatabaseRows(
  databasePaths: ReadonlyArray<string>,
): ReadonlyArray<ReadonlyArray<string>> {
  return databasePaths.map((dbPath) => {
    using db = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
    const integrity = db.prepare("PRAGMA integrity_check").get() as
      | { readonly integrity_check?: string }
      | undefined;
    if (integrity?.integrity_check !== "ok") {
      throw new Error(`SQLite integrity check failed for ${dbPath}.`);
    }
    const rows = db
      .prepare("SELECT event FROM events ORDER BY rowid")
      .all() as unknown as ReadonlyArray<{
      readonly event: string;
    }>;
    return rows.map((row) => String(row.event));
  });
}

function appendDatabaseEvent(databasePaths: ReadonlyArray<string>, event: string): void {
  for (const dbPath of databasePaths) {
    using db = new NodeSqlite.DatabaseSync(dbPath);
    db.prepare("INSERT INTO events VALUES (?)").run(event);
  }
}

function readHostEnvironmentId(baseDir: string): string | undefined {
  try {
    const raw = NodeFS.readFileSync(stableUpdatePaths(baseDir).environmentIdFile, "utf8").trim();
    return raw.length > 0 ? raw : undefined;
  } catch {
    return undefined;
  }
}

function parseTurnSpec(
  raw: unknown,
): { readonly threadId: string; readonly originalRunId: string } | undefined {
  if (
    !isRecord(raw) ||
    typeof raw.threadId !== "string" ||
    raw.threadId.trim() === "" ||
    typeof raw.originalRunId !== "string" ||
    raw.originalRunId.trim() === ""
  ) {
    return undefined;
  }
  return { threadId: raw.threadId.trim(), originalRunId: raw.originalRunId.trim() };
}

function parseScenario(
  realRoot: string,
  raw: unknown,
):
  | { readonly ok: true; readonly scenario: RehearsalScenario }
  | { readonly ok: false; readonly refusal: RefusalResult } {
  if (
    !isRecord(raw) ||
    !Array.isArray(raw.hosts) ||
    !isRecord(raw.candidate) ||
    !isRecord(raw.nextMain)
  ) {
    return {
      ok: false,
      refusal: refuse(
        "invalid-scenario",
        "Scenario must define hosts, candidate, nextMain, and providerScript.",
      ),
    };
  }

  const hosts: Array<RehearsalHostConfig> = [];
  for (const entry of raw.hosts) {
    if (
      !isRecord(entry) ||
      (entry.role !== "vigilia" && entry.role !== "desktop") ||
      !isValidEnvironmentId(entry.environmentId)
    ) {
      return {
        ok: false,
        refusal: refuse("invalid-scenario", "Each host must have valid role and environmentId."),
      };
    }
    const userHome = assertPathContainedInRoot(realRoot, entry.userHome, `${entry.role}.userHome`);
    if (!userHome.ok) return userHome;
    const baseDir = assertDerivedHostPathsContained({
      realRoot,
      baseDir: typeof entry.baseDir === "string" ? entry.baseDir : "",
      labelPrefix: entry.role,
    });
    if (!baseDir.ok) return baseDir;
    const pkgDir = assertPathContainedInRoot(
      realRoot,
      entry.packageDirectory,
      `${entry.role}.packageDirectory`,
    );
    if (!pkgDir.ok) return pkgDir;
    const diskEnvId = readHostEnvironmentId(baseDir.baseDir);
    if (diskEnvId !== entry.environmentId) {
      return {
        ok: false,
        refusal: refuse(
          "host-identity-mismatch",
          `Host ${entry.role} environment-id (${diskEnvId ?? "missing"}) does not match scenario (${entry.environmentId}).`,
        ),
      };
    }
    hosts.push({
      role: entry.role,
      environmentId: entry.environmentId,
      userHome: userHome.resolved,
      baseDir: baseDir.baseDir,
      packageDirectory: pkgDir.resolved,
    });
  }

  const vigiliaCount = hosts.filter((host) => host.role === "vigilia").length;
  const desktopCount = hosts.filter((host) => host.role === "desktop").length;
  if (hosts.length !== 2 || vigiliaCount !== 1 || desktopCount !== 1) {
    return {
      ok: false,
      refusal: refuse(
        "invalid-scenario",
        "Scenario must include exactly one vigilia and one desktop host.",
      ),
    };
  }
  if (hosts[0]!.environmentId === hosts[1]!.environmentId) {
    return {
      ok: false,
      refusal: refuse(
        "host-identity-mismatch",
        "Vigilia and desktop hosts must have distinct identities.",
      ),
    };
  }

  const parseRelease = (
    release: Record<string, unknown>,
    label: string,
  ):
    | {
        readonly ok: true;
        readonly value: {
          readonly revision: string;
          readonly packages: Readonly<Record<StableUpdateHostRole, string>>;
        };
      }
    | { readonly ok: false; readonly refusal: RefusalResult } => {
    if (!isValidRevision(release.revision) || !isRecord(release.packages)) {
      return {
        ok: false,
        refusal: refuse(
          "invalid-scenario",
          `${label} must include a 40-char revision and packages map.`,
        ),
      };
    }
    const vigiliaPkg = assertPathContainedInRoot(
      realRoot,
      release.packages.vigilia,
      `${label}.packages.vigilia`,
    );
    if (!vigiliaPkg.ok) return vigiliaPkg;
    const desktopPkg = assertPathContainedInRoot(
      realRoot,
      release.packages.desktop,
      `${label}.packages.desktop`,
    );
    if (!desktopPkg.ok) return desktopPkg;
    return {
      ok: true,
      value: {
        revision: release.revision,
        packages: {
          vigilia: vigiliaPkg.resolved,
          desktop: desktopPkg.resolved,
        },
      },
    };
  };

  const candidate = parseRelease(raw.candidate, "candidate");
  if (!candidate.ok) return candidate;
  const nextMain = parseRelease(raw.nextMain, "nextMain");
  if (!nextMain.ok) return nextMain;

  if (
    typeof raw.disconnectAfterAuthorization !== "string" ||
    !hosts.some((host) => host.environmentId === raw.disconnectAfterAuthorization) ||
    (raw.migrationFailureOn !== "vigilia" && raw.migrationFailureOn !== "desktop") ||
    (raw.interruptRecoveryOn !== "vigilia" && raw.interruptRecoveryOn !== "desktop")
  ) {
    return {
      ok: false,
      refusal: refuse(
        "invalid-scenario",
        "Scenario must specify valid disconnectAfterAuthorization, migrationFailureOn, and interruptRecoveryOn.",
      ),
    };
  }

  if (!isRecord(raw.providerScript)) {
    return {
      ok: false,
      refusal: refuse("invalid-scenario", "Scenario must include providerScript."),
    };
  }
  const parent = parseTurnSpec(raw.providerScript.parent);
  const delegationBase = parseTurnSpec(raw.providerScript.delegation);
  const delegationParent =
    isRecord(raw.providerScript.delegation) &&
    typeof raw.providerScript.delegation.parentThreadId === "string"
      ? raw.providerScript.delegation.parentThreadId.trim()
      : "";
  const queuedMessageId =
    typeof raw.providerScript.queuedMessageId === "string"
      ? raw.providerScript.queuedMessageId.trim()
      : "";
  const confirmedWriteId =
    typeof raw.providerScript.confirmedWriteId === "string"
      ? raw.providerScript.confirmedWriteId.trim()
      : "";
  if (
    parent === undefined ||
    delegationBase === undefined ||
    delegationParent === "" ||
    queuedMessageId === "" ||
    confirmedWriteId === ""
  ) {
    return {
      ok: false,
      refusal: refuse(
        "invalid-scenario",
        "providerScript requires parent, delegation, queuedMessageId, and confirmedWriteId.",
      ),
    };
  }

  let approval: RehearsalProviderScript["approval"];
  if (raw.providerScript.approval !== undefined) {
    const approvalBase = parseTurnSpec(raw.providerScript.approval);
    const requestId =
      isRecord(raw.providerScript.approval) &&
      typeof raw.providerScript.approval.requestId === "string"
        ? raw.providerScript.approval.requestId.trim()
        : "";
    if (approvalBase === undefined || requestId === "") {
      return {
        ok: false,
        refusal: refuse(
          "invalid-scenario",
          "providerScript.approval requires threadId, originalRunId, and requestId.",
        ),
      };
    }
    approval = { ...approvalBase, requestId };
  }

  return {
    ok: true,
    scenario: {
      hosts,
      candidate: candidate.value,
      nextMain: nextMain.value,
      disconnectAfterAuthorization: raw.disconnectAfterAuthorization,
      migrationFailureOn: raw.migrationFailureOn,
      interruptRecoveryOn: raw.interruptRecoveryOn,
      providerScript: {
        parent,
        delegation: { ...delegationBase, parentThreadId: delegationParent },
        queuedMessageId,
        ...(approval === undefined ? {} : { approval }),
        confirmedWriteId,
      },
    },
  };
}

function rehearsalStateDir(realRoot: string): string {
  return NodePath.join(realRoot, REHEARSAL_STATE_SUBDIR);
}

function rehearsalJournalPath(realRoot: string): string {
  return NodePath.join(rehearsalStateDir(realRoot), REHEARSAL_JOURNAL_FILE);
}

async function readJournal(
  realRoot: string,
): Promise<
  | { readonly ok: true; readonly journal: PersistedRehearsalJournal | undefined }
  | { readonly ok: false; readonly refusal: RefusalResult }
> {
  const stateDirCheck = assertPathContainedInRoot(
    realRoot,
    rehearsalStateDir(realRoot),
    "rehearsalStateDir",
  );
  if (!stateDirCheck.ok) return stateDirCheck;
  const journalPathCheck = assertPathContainedInRoot(
    realRoot,
    rehearsalJournalPath(realRoot),
    "rehearsalJournal",
  );
  if (!journalPathCheck.ok) return journalPathCheck;

  try {
    const lstat = NodeFS.lstatSync(journalPathCheck.resolved);
    if (!lstat.isFile() || lstat.isSymbolicLink()) {
      return {
        ok: false,
        refusal: refuse(
          "destination-outside-root",
          `Rehearsal journal at ${journalPathCheck.resolved} is not a regular file inside ${realRoot}.`,
        ),
      };
    }
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT") return { ok: true, journal: undefined };
    return {
      ok: false,
      refusal: refuse(
        "rehearsal-state-unreadable",
        `Failed to inspect rehearsal journal: ${cause instanceof Error ? cause.message : String(cause)}`,
      ),
    };
  }

  try {
    const raw = await NodeFSP.readFile(journalPathCheck.resolved, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (isRecord(parsed) && parsed.version === 1) {
      return { ok: true, journal: parsed as unknown as PersistedRehearsalJournal };
    }
    return { ok: true, journal: undefined };
  } catch {
    return { ok: true, journal: undefined };
  }
}

/**
 * P1-1: Revalidates EVERY path stored in a persisted rehearsal journal against the current
 * `--root` before `stop`, `recover`, or `report` reads or writes anything on resume.
 */
function validateJournalPathsForResume(
  realRoot: string,
  journal: PersistedRehearsalJournal,
): { readonly ok: true } | { readonly ok: false; readonly refusal: RefusalResult } {
  const rootPathCheck = assertPathContainedInRoot(realRoot, journal.root, "journal.root");
  if (!rootPathCheck.ok) return rootPathCheck;
  if (rootPathCheck.resolved !== realRoot) {
    return {
      ok: false,
      refusal: refuse(
        "destination-outside-root",
        `Journal root (${rootPathCheck.resolved}) does not match active isolation root (${realRoot}).`,
      ),
    };
  }
  const coordDirCheck = assertPathContainedInRoot(
    realRoot,
    journal.coordinatorStateDir,
    "journal.coordinatorStateDir",
  );
  if (!coordDirCheck.ok) return coordDirCheck;

  if (Array.isArray(journal.hosts)) {
    for (const host of journal.hosts) {
      if (!isRecord(host) || typeof host.baseDir !== "string") {
        return {
          ok: false,
          refusal: refuse("invalid-journal", "Journal host entry is missing baseDir."),
        };
      }
      const hostCheck = assertDerivedHostPathsContained({
        realRoot,
        baseDir: host.baseDir,
        labelPrefix: `journal.host.${String(host.role ?? "unknown")}`,
      });
      if (!hostCheck.ok) return hostCheck;
    }
  }

  if (journal.scenario !== undefined) {
    for (const host of journal.scenario.hosts) {
      const userHomeCheck = assertPathContainedInRoot(
        realRoot,
        host.userHome,
        `journal.scenario.${host.role}.userHome`,
      );
      if (!userHomeCheck.ok) return userHomeCheck;
      const hostBaseCheck = assertDerivedHostPathsContained({
        realRoot,
        baseDir: host.baseDir,
        labelPrefix: `journal.scenario.${host.role}`,
      });
      if (!hostBaseCheck.ok) return hostBaseCheck;
      const pkgCheck = assertPathContainedInRoot(
        realRoot,
        host.packageDirectory,
        `journal.scenario.${host.role}.packageDirectory`,
      );
      if (!pkgCheck.ok) return pkgCheck;
    }
    for (const [label, pkgMap] of [
      ["journal.scenario.candidate.packages", journal.scenario.candidate.packages],
      ["journal.scenario.nextMain.packages", journal.scenario.nextMain.packages],
    ] as const) {
      for (const role of ["vigilia", "desktop"] as const) {
        const check = assertPathContainedInRoot(realRoot, pkgMap[role], `${label}.${role}`);
        if (!check.ok) return check;
      }
    }
  }

  if (isRecord(journal.pendingOrchestration)) {
    for (const [envId, pending] of Object.entries(journal.pendingOrchestration)) {
      if (!isRecord(pending) || typeof pending.dbPath !== "string") {
        return {
          ok: false,
          refusal: refuse(
            "invalid-journal",
            `Journal pendingOrchestration[${envId}] is missing dbPath.`,
          ),
        };
      }
      for (const suffix of ["", "-wal", "-shm"] as const) {
        const check = assertPathContainedInRoot(
          realRoot,
          `${pending.dbPath}${suffix}`,
          `journal.pendingOrchestration.${envId}.dbPath${suffix}`,
        );
        if (!check.ok) return check;
      }
    }
  }

  return { ok: true };
}

async function writeJournal(journal: PersistedRehearsalJournal): Promise<void> {
  const stateDirCheck = assertPathContainedInRoot(
    journal.root,
    rehearsalStateDir(journal.root),
    "rehearsalStateDir",
  );
  if (!stateDirCheck.ok) throw new Error(stateDirCheck.refusal.message);
  const targetCheck = assertPathContainedInRoot(
    journal.root,
    rehearsalJournalPath(journal.root),
    "rehearsalJournal",
  );
  if (!targetCheck.ok) throw new Error(targetCheck.refusal.message);
  await NodeFSP.mkdir(NodePath.dirname(targetCheck.resolved), { recursive: true, mode: 0o700 });
  await replaceFileDurably(targetCheck.resolved, `${JSON.stringify(journal, null, 2)}\n`);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/u;

function isSha256Hex(value: unknown): value is string {
  return typeof value === "string" && SHA256_HEX_PATTERN.test(value);
}

function isRegularFileContainedInRoot(
  realRoot: string,
  candidatePath: unknown,
  label: string,
):
  | { readonly ok: true; readonly resolved: string }
  | { readonly ok: false; readonly reason: string } {
  const contained = assertPathContainedInRoot(realRoot, candidatePath, label);
  if (!contained.ok) {
    return { ok: false, reason: contained.refusal.reason };
  }
  try {
    const lstat = NodeFS.lstatSync(contained.resolved);
    if (!lstat.isFile() || lstat.isSymbolicLink()) {
      return { ok: false, reason: "not-a-regular-file" };
    }
    return { ok: true, resolved: contained.resolved };
  } catch {
    return { ok: false, reason: "missing-file" };
  }
}

function isExistingDirContainedInRoot(
  realRoot: string,
  candidatePath: unknown,
  label: string,
):
  | { readonly ok: true; readonly resolved: string }
  | { readonly ok: false; readonly reason: string } {
  const contained = assertPathContainedInRoot(realRoot, candidatePath, label);
  if (!contained.ok) {
    return { ok: false, reason: contained.refusal.reason };
  }
  try {
    const stat = NodeFS.statSync(contained.resolved);
    if (!stat.isDirectory()) {
      return { ok: false, reason: "not-a-directory" };
    }
    return { ok: true, resolved: contained.resolved };
  } catch {
    return { ok: false, reason: "missing-directory" };
  }
}

function parseObservedIntervalOrUnknown(raw: unknown, fallbackReason: string): ObservedInterval {
  if (isValidMeasuredInterval(raw)) {
    return {
      status: "measured",
      startedAt: raw.startedAt,
      finishedAt: raw.finishedAt,
      durationMs: raw.durationMs,
    };
  }
  if (isRecord(raw) && (raw.status === "pending" || raw.status === "unknown")) {
    return {
      status: raw.status,
      reason: isNonEmptyString(raw.reason) ? raw.reason.trim() : fallbackReason,
    };
  }
  return { status: "unknown", reason: fallbackReason };
}

function parseInventoryRecoveryReport(raw: unknown): RehearsalInventoryRecoveryReport | undefined {
  if (!isRecord(raw)) return undefined;
  if (raw.status !== "measured" && raw.status !== "unknown" && raw.status !== "failed") {
    return undefined;
  }
  if (raw.mode !== "runtime-control-recovered" && raw.mode !== "unobserved") {
    return undefined;
  }
  if (
    typeof raw.seededTurnCount !== "number" ||
    !Number.isInteger(raw.seededTurnCount) ||
    raw.seededTurnCount < 0 ||
    typeof raw.recoveredTurnCount !== "number" ||
    !Number.isInteger(raw.recoveredTurnCount) ||
    raw.recoveredTurnCount < 0 ||
    typeof raw.pendingTurnCount !== "number" ||
    !Number.isInteger(raw.pendingTurnCount) ||
    raw.pendingTurnCount < 0 ||
    typeof raw.observedViaControlEndpoint !== "boolean" ||
    (raw.attemptStatus !== null && typeof raw.attemptStatus !== "string")
  ) {
    return undefined;
  }
  return {
    status: raw.status,
    mode: raw.mode,
    seededTurnCount: raw.seededTurnCount,
    recoveredTurnCount: raw.recoveredTurnCount,
    pendingTurnCount: raw.pendingTurnCount,
    attemptStatus: raw.attemptStatus,
    observedViaControlEndpoint: raw.observedViaControlEndpoint,
    ...(isNonEmptyString(raw.reason) ? { reason: raw.reason.trim() } : {}),
  };
}

function isMeasuredInventoryRecovery(
  report: RehearsalInventoryRecoveryReport | undefined,
): report is RehearsalInventoryRecoveryReport {
  return (
    report !== undefined &&
    report.status === "measured" &&
    report.mode === "runtime-control-recovered" &&
    report.observedViaControlEndpoint === true &&
    report.seededTurnCount >= 1 &&
    report.recoveredTurnCount === report.seededTurnCount &&
    report.pendingTurnCount === 0 &&
    report.attemptStatus === "recovering"
  );
}

function intervalsMatch(
  left: Extract<ObservedInterval, { readonly status: "measured" }>,
  right: unknown,
): boolean {
  return (
    isValidMeasuredInterval(right) &&
    right.startedAt === left.startedAt &&
    right.finishedAt === left.finishedAt &&
    right.durationMs === left.durationMs
  );
}

/**
 * Evaluates external provider evidence strictly and fails closed on missing, synthetic, blocked,
 * failed, stale, incomplete, or inconsistent evidence. A caller-supplied `ready: true` or bare
 * `{ status: "passed" }` without verifiable real probe fields can never prove readiness.
 */
export function evaluateProviderEvidenceEntry(
  rawEntry: unknown,
  expectedRevision: string | undefined,
  expectedProvider?: "codex" | "claude",
  realRoot?: string,
): ProviderDeploymentEvidence {
  if (rawEntry === undefined || rawEntry === null) {
    return { status: "missing", reason: "no-real-provider-evidence" };
  }
  if (!isRecord(rawEntry) || !isNonEmptyString(rawEntry.status)) {
    return { status: "inconclusive", reason: "malformed-provider-evidence" };
  }

  const status = rawEntry.status.trim();
  const suppliedReason = isNonEmptyString(rawEntry.reason) ? rawEntry.reason.trim() : undefined;

  if (
    status === "missing" ||
    status === "synthetic-only" ||
    status === "blocked" ||
    status === "failed" ||
    status === "inconclusive"
  ) {
    return {
      status,
      ...(suppliedReason === undefined ? {} : { reason: suppliedReason }),
    };
  }

  if (status !== "passed") {
    return { status: "inconclusive", reason: suppliedReason ?? `unsupported-status:${status}` };
  }

  // Strict verification for any claim of `status: "passed"`.
  if (rawEntry.synthetic !== false || rawEntry.mode !== "real-provider") {
    return {
      status: "synthetic-only",
      reason: "provider-evidence-not-real-provider",
    };
  }
  if (!isValidRevision(rawEntry.revision)) {
    return { status: "inconclusive", reason: "missing-verified-revision" };
  }
  if (expectedRevision !== undefined && rawEntry.revision !== expectedRevision) {
    return {
      status: "inconclusive",
      reason: "stale-provider-evidence-revision-mismatch",
      revision: rawEntry.revision,
    };
  }
  if (!isNonEmptyString(rawEntry.observedAt)) {
    return { status: "inconclusive", reason: "missing-observation-timestamp" };
  }
  const observedMs = Date.parse(rawEntry.observedAt);
  const nowMs = Date.now();
  if (
    !Number.isFinite(observedMs) ||
    observedMs > nowMs + MAX_FUTURE_CLOCK_SKEW_MS ||
    nowMs - observedMs > PROVIDER_EVIDENCE_MAX_AGE_MS
  ) {
    return {
      status: "inconclusive",
      reason: "stale-or-invalid-observation-timestamp",
      observedAt: rawEntry.observedAt,
    };
  }
  if (!isNonEmptyString(rawEntry.isolatedProjectDir)) {
    return { status: "inconclusive", reason: "missing-isolated-project-dir" };
  }

  const checks = isRecord(rawEntry.checks) ? rawEntry.checks : undefined;
  if (checks === undefined) {
    return { status: "inconclusive", reason: "unverifiable-provider-evidence" };
  }
  if (expectedProvider !== undefined && rawEntry.provider !== expectedProvider) {
    return {
      status: "failed",
      reason: `provider-identity-mismatch:expected-${expectedProvider}`,
    };
  }

  let verifiedProjectDir = rawEntry.isolatedProjectDir;
  if (realRoot !== undefined) {
    const dirCheck = isExistingDirContainedInRoot(
      realRoot,
      rawEntry.isolatedProjectDir,
      `${expectedProvider ?? "provider"}.isolatedProjectDir`,
    );
    if (!dirCheck.ok) {
      return {
        status: "inconclusive",
        reason: `invalid-isolated-project-dir:${dirCheck.reason}`,
        observedAt: rawEntry.observedAt,
        revision: rawEntry.revision,
      };
    }
    verifiedProjectDir = dirCheck.resolved;
  }

  const reattachment = isRecord(checks.reattachment) ? checks.reattachment : undefined;
  const stopControl = isRecord(checks.stopControl) ? checks.stopControl : undefined;
  const delegation = isRecord(checks.delegation) ? checks.delegation : undefined;
  const queuedMessage = isRecord(checks.queuedMessage) ? checks.queuedMessage : undefined;
  const pendingApproval = isRecord(checks.pendingApproval) ? checks.pendingApproval : undefined;

  const reattachmentOk =
    reattachment !== undefined &&
    reattachment.ok === true &&
    reattachment.accepted === true &&
    reattachment.activityObserved === true &&
    (reattachment.processExitVerified === undefined || reattachment.processExitVerified === true) &&
    isNonEmptyString(reattachment.threadId) &&
    isNonEmptyString(reattachment.originalRunId) &&
    isNonEmptyString(reattachment.continuationRunId) &&
    reattachment.continuationRunId !== reattachment.originalRunId;
  const stopChildOk =
    stopControl !== undefined &&
    (stopControl.childStateBeforeStop === "completed-before-stop"
      ? stopControl.delegatedStopEffectStatus === undefined ||
        stopControl.delegatedStopEffectStatus === "succeeded"
      : (stopControl.childStopConfirmed === undefined || stopControl.childStopConfirmed === true) &&
        (stopControl.delegatedStopEffectStatus === undefined ||
          stopControl.delegatedStopEffectStatus === "succeeded") &&
        (stopControl.parentInterruptEffectStatus === undefined ||
          stopControl.parentInterruptEffectStatus === "succeeded"));
  const stopOk =
    stopControl !== undefined &&
    stopControl.ok === true &&
    stopControl.stopConfirmed === true &&
    stopControl.outcome === "stopped" &&
    stopChildOk;
  const delegationOk =
    delegation !== undefined &&
    delegation.ok === true &&
    delegation.accepted === true &&
    delegation.activityObserved === true &&
    isNonEmptyString(delegation.parentThreadId) &&
    isNonEmptyString(delegation.childThreadId) &&
    isNonEmptyString(delegation.continuationRunId) &&
    delegation.childThreadId !== delegation.parentThreadId &&
    (reattachment === undefined ||
      (delegation.parentThreadId === reattachment.threadId &&
        delegation.continuationRunId !== reattachment.originalRunId &&
        delegation.continuationRunId !== reattachment.continuationRunId)) &&
    (delegation.originalRunId === undefined ||
      (isNonEmptyString(delegation.originalRunId) &&
        delegation.continuationRunId !== delegation.originalRunId));
  const queuedOk =
    queuedMessage !== undefined &&
    queuedMessage.ok === true &&
    isNonEmptyString(queuedMessage.messageId) &&
    queuedMessage.acceptedCount === 1 &&
    queuedMessage.deliveryCount === 1;
  const approvalOk =
    pendingApproval !== undefined &&
    pendingApproval.ok === true &&
    isNonEmptyString(pendingApproval.requestId) &&
    pendingApproval.outcome === "pending" &&
    pendingApproval.responseCount === 0 &&
    pendingApproval.cutBlocked === true;

  if (!reattachmentOk || !stopOk || !delegationOk || !queuedOk || !approvalOk) {
    const failedChecks = [
      !reattachmentOk ? "reattachment" : undefined,
      !stopOk ? "stop-control" : undefined,
      !delegationOk ? "delegation" : undefined,
      !queuedOk ? "queued-message" : undefined,
      !approvalOk ? "pending-approval" : undefined,
    ].filter((entry): entry is string => entry !== undefined);
    return {
      status: "failed",
      reason: `incomplete-provider-checks:${failedChecks.join(",")}`,
      observedAt: rawEntry.observedAt,
      revision: rawEntry.revision,
    };
  }

  return {
    status: "passed",
    observedAt: rawEntry.observedAt,
    revision: rawEntry.revision,
    isolatedProjectDir: verifiedProjectDir,
  };
}

function evaluateProviderEnvelope(
  raw: unknown,
  expectedRevision: string | undefined,
):
  | { readonly ok: true; readonly sourceIdentity: CheckoutSourceIdentity }
  | {
      readonly ok: false;
      readonly status: "missing" | "synthetic-only" | "blocked" | "failed" | "inconclusive";
      readonly reason: string;
    } {
  if (raw === undefined || raw === null) {
    return { ok: false, status: "missing", reason: "no-real-provider-evidence" };
  }
  if (!isRecord(raw)) {
    return { ok: false, status: "inconclusive", reason: "malformed-provider-evidence-envelope" };
  }
  if (raw.synthetic === true || raw.mode === "scripted-probe") {
    return {
      ok: false,
      status: "synthetic-only",
      reason: "provider-envelope-not-real-provider",
    };
  }
  const suppliedReason = isNonEmptyString(raw.reason) ? raw.reason.trim() : undefined;
  if (raw.status === "failed") {
    return {
      ok: false,
      status: "failed",
      reason: suppliedReason ?? "provider-envelope-failed",
    };
  }
  if (raw.status === "blocked") {
    return {
      ok: false,
      status: "blocked",
      reason: suppliedReason ?? "provider-envelope-blocked",
    };
  }
  if (raw.status !== "ok") {
    return {
      ok: false,
      status: "inconclusive",
      reason: "provider-envelope-status-not-ok",
    };
  }
  if (raw.mode !== "real-provider" || raw.synthetic !== false) {
    return {
      ok: false,
      status: "synthetic-only",
      reason: "provider-envelope-not-real-provider",
    };
  }
  if (!isValidRevision(raw.revision)) {
    return { ok: false, status: "inconclusive", reason: "missing-provider-envelope-revision" };
  }
  if (expectedRevision !== undefined && raw.revision !== expectedRevision) {
    return {
      ok: false,
      status: "inconclusive",
      reason: "stale-provider-envelope-revision-mismatch",
    };
  }
  if (!isFreshEvidenceTimestamp(raw.observedAt)) {
    return {
      ok: false,
      status: "inconclusive",
      reason: "stale-or-invalid-provider-envelope-timestamp",
    };
  }
  const provenance = isRecord(raw.provenance) ? raw.provenance : undefined;
  if (
    provenance === undefined ||
    !isValidCheckoutSourceIdentity(provenance.sourceIdentity, expectedRevision)
  ) {
    return {
      ok: false,
      status: "inconclusive",
      reason: "provider-envelope-source-identity-unverified",
    };
  }
  return { ok: true, sourceIdentity: provenance.sourceIdentity };
}

function collectProviderCorrelationTokens(rawEntry: unknown): ReadonlySet<string> {
  const tokens = new Set<string>();
  if (!isRecord(rawEntry) || !isRecord(rawEntry.checks)) return tokens;
  const { reattachment, delegation, queuedMessage, pendingApproval } = rawEntry.checks;
  if (isRecord(reattachment)) {
    if (isNonEmptyString(reattachment.threadId)) tokens.add(`thread:${reattachment.threadId}`);
    if (isNonEmptyString(reattachment.originalRunId)) {
      tokens.add(`run:${reattachment.originalRunId}`);
    }
    if (isNonEmptyString(reattachment.continuationRunId)) {
      tokens.add(`run:${reattachment.continuationRunId}`);
    }
  }
  if (isRecord(delegation)) {
    if (isNonEmptyString(delegation.childThreadId))
      tokens.add(`thread:${delegation.childThreadId}`);
    if (isNonEmptyString(delegation.continuationRunId)) {
      tokens.add(`run:${delegation.continuationRunId}`);
    }
  }
  if (isRecord(queuedMessage) && isNonEmptyString(queuedMessage.messageId)) {
    tokens.add(`msg:${queuedMessage.messageId}`);
  }
  if (isRecord(pendingApproval) && isNonEmptyString(pendingApproval.requestId)) {
    tokens.add(`req:${pendingApproval.requestId}`);
  }
  return tokens;
}

function isFreshEvidenceTimestamp(raw: unknown): raw is string {
  if (!isNonEmptyString(raw)) return false;
  const observedMs = Date.parse(raw);
  const nowMs = Date.now();
  return (
    Number.isFinite(observedMs) &&
    observedMs <= nowMs + MAX_FUTURE_CLOCK_SKEW_MS &&
    nowMs - observedMs <= PROVIDER_EVIDENCE_MAX_AGE_MS
  );
}

function isValidMeasuredInterval(
  raw: unknown,
): raw is Extract<ObservedInterval, { readonly status: "measured" }> {
  if (!isRecord(raw) || raw.status !== "measured") return false;
  if (!isNonEmptyString(raw.startedAt) || !isNonEmptyString(raw.finishedAt)) return false;
  if (
    typeof raw.durationMs !== "number" ||
    !Number.isFinite(raw.durationMs) ||
    raw.durationMs < 0
  ) {
    return false;
  }
  const startMs = Date.parse(raw.startedAt);
  const endMs = Date.parse(raw.finishedAt);
  return Number.isFinite(startMs) && Number.isFinite(endMs) && raw.durationMs === endMs - startMs;
}

export interface PackagedDeploymentEvidence {
  readonly status: "missing" | "synthetic-only" | "failed" | "inconclusive" | "passed";
  readonly reason?: string;
  readonly observedAt?: string;
  readonly revision?: string;
  readonly buildIdentity?: {
    readonly sourceIdentity: CheckoutSourceIdentity;
    readonly webAssets: WebAssetsDigest;
  };
  readonly preparation?: ObservedInterval;
  readonly hostReports?: ReadonlyArray<RehearsalHostReport>;
  readonly hostTimings?: Readonly<
    Record<
      string,
      {
        readonly transfer: ObservedInterval;
        readonly downtime: ObservedInterval;
        readonly lastAgentRecovery: ObservedInterval;
        readonly activeRetry?: ObservedInterval;
      }
    >
  >;
}

function extractPackagedHostsAndTimings(raw: unknown): {
  readonly preparation?: ObservedInterval;
  readonly hostReports?: ReadonlyArray<RehearsalHostReport>;
  readonly hostTimings?: Readonly<
    Record<
      string,
      {
        readonly transfer: ObservedInterval;
        readonly downtime: ObservedInterval;
        readonly lastAgentRecovery: ObservedInterval;
        readonly activeRetry?: ObservedInterval;
      }
    >
  >;
} {
  if (!isRecord(raw)) return {};
  const preparation =
    raw.preparation === undefined
      ? undefined
      : parseObservedIntervalOrUnknown(raw.preparation, "package-preparation-not-measured");
  if (!Array.isArray(raw.hosts)) {
    return preparation === undefined ? {} : { preparation };
  }
  const hostReports: Array<RehearsalHostReport> = [];
  const hostTimings: Record<
    string,
    {
      readonly transfer: ObservedInterval;
      readonly downtime: ObservedInterval;
      readonly lastAgentRecovery: ObservedInterval;
    }
  > = {};

  for (const host of raw.hosts) {
    if (
      !isRecord(host) ||
      (host.role !== "vigilia" && host.role !== "desktop") ||
      !isValidEnvironmentId(host.environmentId)
    ) {
      continue;
    }
    const fileInspection = isRecord(host.fileInspection) ? host.fileInspection : undefined;
    const launch = isRecord(host.launchVerification) ? host.launchVerification : undefined;
    const timings = launch !== undefined && isRecord(launch.timings) ? launch.timings : undefined;
    const inventoryRecovery =
      launch === undefined ? undefined : parseInventoryRecoveryReport(launch.inventoryRecovery);
    const installationRaw = launch?.installation;
    const installation: RehearsalHostReport["installation"] =
      installationRaw === "committed" ||
      installationRaw === "rolled-back" ||
      installationRaw === "cancelled" ||
      installationRaw === "pending"
        ? installationRaw
        : launch?.executed === true && launch.ok === true
          ? "committed"
          : "pending";
    const previousRevision =
      fileInspection !== undefined && isNonEmptyString(fileInspection.priorRevision)
        ? fileInspection.priorRevision
        : "";
    const installedRevision =
      launch !== undefined && isNonEmptyString(launch.selectedRevision)
        ? launch.selectedRevision
        : previousRevision;
    const trialRevision = isNonEmptyString(host.revision) ? host.revision : undefined;
    const failure =
      launch !== undefined && isNonEmptyString(launch.reason) ? launch.reason : undefined;
    const baseDir = launch !== undefined && isNonEmptyString(launch.baseDir) ? launch.baseDir : "";

    hostReports.push({
      role: host.role,
      environmentId: host.environmentId,
      baseDir,
      previousRevision,
      ...(trialRevision === undefined ? {} : { trialRevision }),
      installedRevision,
      installation,
      ...(failure === undefined ? {} : { failure }),
      recoveryInterruptions: 0,
      committedDataBefore: [],
      committedDataAfter: [],
      ...(inventoryRecovery === undefined ? {} : { inventoryRecovery }),
    });
    const executed = launch?.executed === true;
    const inventoryMeasured = isMeasuredInventoryRecovery(inventoryRecovery);
    hostTimings[host.environmentId] = {
      transfer: executed
        ? parseObservedIntervalOrUnknown(timings?.transfer, "transfer-not-measured")
        : { status: "unknown", reason: "launch-not-executed" },
      downtime: executed
        ? parseObservedIntervalOrUnknown(timings?.downtime, "downtime-not-measured")
        : { status: "unknown", reason: "launch-not-executed" },
      lastAgentRecovery:
        executed && (inventoryRecovery === undefined || inventoryMeasured)
          ? parseObservedIntervalOrUnknown(
              timings?.lastAgentRecovery,
              inventoryRecovery?.reason ?? "last-agent-recovery-not-measured",
            )
          : {
              status: "unknown",
              reason: !executed
                ? "launch-not-executed"
                : (inventoryRecovery?.reason ?? "inventory-recovery-not-measured"),
            },
    };
  }

  return {
    ...(preparation === undefined ? {} : { preparation }),
    ...(hostReports.length === 0 ? {} : { hostReports }),
    ...(Object.keys(hostTimings).length === 0 ? {} : { hostTimings }),
  };
}

function verifyDurableLaunchReceiptOnDisk(input: {
  readonly realRoot: string;
  readonly hostBaseDir: unknown;
  readonly receiptPath: unknown;
  readonly expectedAttemptStatePath: unknown;
  readonly expectedActiveReadyPath: unknown;
  readonly attemptId: string;
  readonly role: StableUpdateHostRole;
  readonly environmentId: string;
  readonly targetRevision: string;
  readonly packageId: string;
  readonly entrypointSha256: string;
  readonly timings: {
    readonly transfer: Extract<ObservedInterval, { readonly status: "measured" }>;
    readonly downtime: Extract<ObservedInterval, { readonly status: "measured" }>;
    readonly lastAgentRecovery: Extract<ObservedInterval, { readonly status: "measured" }>;
  };
}): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  const baseDirCheck = assertPathContainedInRoot(
    input.realRoot,
    input.hostBaseDir,
    `${input.role}.baseDir`,
  );
  if (!baseDirCheck.ok) {
    return { ok: false, reason: `host-base-dir-${baseDirCheck.refusal.reason}` };
  }
  const canonicalPaths = stableUpdatePaths(baseDirCheck.resolved, input.attemptId);
  const expectedReceiptCanonical = NodePath.join(
    canonicalPaths.attemptDir!,
    "verified-receipt.json",
  );
  const expectedStateCanonical = canonicalPaths.attemptStateFile!;
  const expectedReadyCanonical = canonicalPaths.activeReadyFile!;

  const fileCheck = isRegularFileContainedInRoot(
    input.realRoot,
    input.receiptPath,
    `${input.role}.durableReceiptPath`,
  );
  if (!fileCheck.ok) {
    return { ok: false, reason: `durable-receipt-${fileCheck.reason}` };
  }
  if (fileCheck.resolved !== expectedReceiptCanonical) {
    return { ok: false, reason: "durable-receipt-noncanonical-path" };
  }
  let receipt: unknown;
  try {
    receipt = JSON.parse(NodeFS.readFileSync(fileCheck.resolved, "utf8"));
  } catch {
    return { ok: false, reason: "durable-receipt-unparseable" };
  }
  if (!isRecord(receipt) || receipt.version !== 1) {
    return { ok: false, reason: "durable-receipt-malformed" };
  }
  if (
    receipt.attemptId !== input.attemptId ||
    receipt.environmentId !== input.environmentId ||
    receipt.role !== input.role ||
    receipt.requestedRevision !== input.targetRevision ||
    receipt.installedRevision !== input.targetRevision ||
    receipt.installation !== "committed" ||
    receipt.packageId !== input.packageId ||
    receipt.entrypointSha256 !== input.entrypointSha256
  ) {
    return { ok: false, reason: "durable-receipt-field-mismatch" };
  }
  if (
    typeof receipt.activePid !== "number" ||
    !Number.isSafeInteger(receipt.activePid) ||
    receipt.activePid < 1 ||
    !isNonEmptyString(receipt.activeStartTime) ||
    !isFreshEvidenceTimestamp(receipt.observedAt)
  ) {
    return { ok: false, reason: "durable-receipt-runtime-identity-invalid" };
  }
  const receiptRecovery = parseInventoryRecoveryReport(receipt.inventoryRecovery);
  if (!isMeasuredInventoryRecovery(receiptRecovery)) {
    return { ok: false, reason: "durable-receipt-inventory-recovery-unverified" };
  }
  if (
    !isRecord(receipt.timings) ||
    !intervalsMatch(input.timings.transfer, receipt.timings.transfer) ||
    !intervalsMatch(input.timings.downtime, receipt.timings.downtime) ||
    !intervalsMatch(input.timings.lastAgentRecovery, receipt.timings.lastAgentRecovery)
  ) {
    return { ok: false, reason: "durable-receipt-timings-mismatch" };
  }

  // P1-5: BOTH canonical launcher records (`state.json` and `active-ready.json`) are REQUIRED.
  if (!isNonEmptyString(receipt.attemptStatePath) || !isNonEmptyString(receipt.activeReadyPath)) {
    return { ok: false, reason: "missing-required-launcher-records" };
  }
  if (
    input.expectedAttemptStatePath !== receipt.attemptStatePath ||
    input.expectedActiveReadyPath !== receipt.activeReadyPath
  ) {
    return { ok: false, reason: "launcher-record-path-mismatch" };
  }

  const stateFile = isRegularFileContainedInRoot(
    input.realRoot,
    receipt.attemptStatePath,
    `${input.role}.attemptStatePath`,
  );
  if (!stateFile.ok) {
    return { ok: false, reason: `attempt-state-${stateFile.reason}` };
  }
  if (stateFile.resolved !== expectedStateCanonical) {
    return { ok: false, reason: "attempt-state-noncanonical-path" };
  }
  try {
    const state: unknown = JSON.parse(NodeFS.readFileSync(stateFile.resolved, "utf8"));
    const stagedTarget =
      isRecord(state) && isRecord(state.stagedTarget) ? state.stagedTarget : undefined;
    if (
      !isRecord(state) ||
      state.attemptId !== input.attemptId ||
      state.role !== input.role ||
      state.targetRevision !== input.targetRevision ||
      state.packageId !== input.packageId ||
      state.phase !== "committed" ||
      stagedTarget?.sha256 !== input.entrypointSha256 ||
      !isNonEmptyString(state.confirmedAt) ||
      !isNonEmptyString(state.readyAt) ||
      (state.environmentId !== undefined && state.environmentId !== input.environmentId)
    ) {
      return { ok: false, reason: "attempt-state-mismatch" };
    }
  } catch {
    return { ok: false, reason: "attempt-state-unparseable" };
  }

  const readyFile = isRegularFileContainedInRoot(
    input.realRoot,
    receipt.activeReadyPath,
    `${input.role}.activeReadyPath`,
  );
  if (!readyFile.ok) {
    return { ok: false, reason: `active-ready-${readyFile.reason}` };
  }
  if (readyFile.resolved !== expectedReadyCanonical) {
    return { ok: false, reason: "active-ready-noncanonical-path" };
  }
  try {
    const ready: unknown = JSON.parse(NodeFS.readFileSync(readyFile.resolved, "utf8"));
    if (
      !isRecord(ready) ||
      ready.type !== "active-ready" ||
      ready.attemptId !== input.attemptId ||
      ready.role !== input.role ||
      ready.revision !== input.targetRevision ||
      ready.pid !== receipt.activePid ||
      ready.startTime !== receipt.activeStartTime ||
      (ready.environmentId !== undefined && ready.environmentId !== input.environmentId)
    ) {
      return { ok: false, reason: "active-ready-mismatch" };
    }
    if (isNonEmptyString(ready.baseDir)) {
      const readyBaseCheck = assertPathContainedInRoot(
        input.realRoot,
        ready.baseDir,
        `${input.role}.activeReady.baseDir`,
      );
      if (!readyBaseCheck.ok || readyBaseCheck.resolved !== baseDirCheck.resolved) {
        return { ok: false, reason: "active-ready-base-dir-mismatch" };
      }
    }
  } catch {
    return { ok: false, reason: "active-ready-unparseable" };
  }
  return { ok: true };
}

function verifyFaultScenarioRecordsOnDisk(input: {
  readonly realRoot: string;
  readonly label: string;
  readonly baseDir: unknown;
  readonly attemptId: string;
  readonly role: StableUpdateHostRole;
  readonly expectedPhase: "rolled-back" | "committed";
  readonly expectedActiveRevision: string;
  readonly expectedTargetRevision: string;
  readonly attemptStatePath: unknown;
  readonly activeReadyPath: unknown;
  readonly durableReceiptPath: unknown;
}): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  const baseCheck = assertPathContainedInRoot(
    input.realRoot,
    input.baseDir,
    `${input.label}.baseDir`,
  );
  if (!baseCheck.ok) return { ok: false, reason: `${input.label}-base-dir-outside-root` };
  const canonical = stableUpdatePaths(baseCheck.resolved, input.attemptId);

  const stateFile = isRegularFileContainedInRoot(
    input.realRoot,
    input.attemptStatePath,
    `${input.label}.attemptStatePath`,
  );
  if (!stateFile.ok || stateFile.resolved !== canonical.attemptStateFile) {
    return { ok: false, reason: `${input.label}-attempt-state-invalid` };
  }
  try {
    const state: unknown = JSON.parse(NodeFS.readFileSync(stateFile.resolved, "utf8"));
    if (
      !isRecord(state) ||
      state.attemptId !== input.attemptId ||
      state.role !== input.role ||
      state.phase !== input.expectedPhase ||
      state.targetRevision !== input.expectedTargetRevision ||
      (input.expectedPhase === "rolled-back" &&
        state.previousRevision !== input.expectedActiveRevision)
    ) {
      return { ok: false, reason: `${input.label}-attempt-state-mismatch` };
    }
  } catch {
    return { ok: false, reason: `${input.label}-attempt-state-unparseable` };
  }

  const readyFile = isRegularFileContainedInRoot(
    input.realRoot,
    input.activeReadyPath,
    `${input.label}.activeReadyPath`,
  );
  if (!readyFile.ok || readyFile.resolved !== canonical.activeReadyFile) {
    return { ok: false, reason: `${input.label}-active-ready-invalid` };
  }
  let readyPid: number;
  let readyStartTime: string;
  try {
    const ready: unknown = JSON.parse(NodeFS.readFileSync(readyFile.resolved, "utf8"));
    if (
      !isRecord(ready) ||
      ready.type !== "active-ready" ||
      ready.attemptId !== input.attemptId ||
      ready.role !== input.role ||
      ready.revision !== input.expectedActiveRevision ||
      typeof ready.pid !== "number" ||
      !Number.isSafeInteger(ready.pid) ||
      ready.pid < 1 ||
      !isNonEmptyString(ready.startTime)
    ) {
      return { ok: false, reason: `${input.label}-active-ready-mismatch` };
    }
    readyPid = ready.pid;
    readyStartTime = ready.startTime;
  } catch {
    return { ok: false, reason: `${input.label}-active-ready-unparseable` };
  }

  const receiptFile = isRegularFileContainedInRoot(
    input.realRoot,
    input.durableReceiptPath,
    `${input.label}.durableReceiptPath`,
  );
  if (
    !receiptFile.ok ||
    receiptFile.resolved !== NodePath.join(canonical.attemptDir!, "verified-receipt.json")
  ) {
    return { ok: false, reason: `${input.label}-receipt-invalid` };
  }
  try {
    const receipt: unknown = JSON.parse(NodeFS.readFileSync(receiptFile.resolved, "utf8"));
    if (
      !isRecord(receipt) ||
      receipt.version !== 1 ||
      receipt.attemptId !== input.attemptId ||
      receipt.role !== input.role ||
      receipt.installation !== input.expectedPhase ||
      receipt.installedRevision !== input.expectedActiveRevision ||
      receipt.activePid !== readyPid ||
      receipt.activeStartTime !== readyStartTime
    ) {
      return { ok: false, reason: `${input.label}-receipt-mismatch` };
    }
  } catch {
    return { ok: false, reason: `${input.label}-receipt-unparseable` };
  }

  return { ok: true };
}

export function evaluatePackagedEvidence(
  raw: unknown,
  expectedRevision: string | undefined,
  options?: {
    readonly realRoot?: string;
    readonly expectedHostRoles?: ReadonlyMap<string, StableUpdateHostRole>;
  },
): PackagedDeploymentEvidence {
  if (raw === undefined || raw === null) {
    return { status: "missing", reason: "no-packaged-evidence" };
  }
  const extracted = extractPackagedHostsAndTimings(raw);
  const fail = (
    status: Exclude<PackagedDeploymentEvidence["status"], "missing" | "passed">,
    reason: string,
    extra?: { readonly revision?: string },
  ): PackagedDeploymentEvidence => ({
    status,
    reason,
    ...(extra?.revision === undefined ? {} : { revision: extra.revision }),
    ...extracted,
  });

  if (!isRecord(raw) || !isNonEmptyString(raw.status)) {
    return fail("inconclusive", "malformed-packaged-evidence");
  }
  if (
    raw.synthetic !== false ||
    raw.mode === "synthetic-executable-rehearsal" ||
    raw.runKind === "synthetic-rehearsal"
  ) {
    return fail("synthetic-only", "packaged-evidence-not-real-packaged");
  }
  if (
    raw.status === "failed" ||
    raw.mode === "packaged-launch-failed" ||
    raw.runKind === "packaged-launch-failed"
  ) {
    const failedInventoryHost = Array.isArray(raw.hosts)
      ? raw.hosts.find(
          (host) =>
            isRecord(host) &&
            isRecord(host.launchVerification) &&
            isRecord(host.launchVerification.inventoryRecovery) &&
            host.launchVerification.inventoryRecovery.status === "failed",
        )
      : undefined;
    if (failedInventoryHost !== undefined && isRecord(failedInventoryHost)) {
      const role =
        failedInventoryHost.role === "vigilia" || failedInventoryHost.role === "desktop"
          ? failedInventoryHost.role
          : "host";
      const recoveryReason =
        isRecord(failedInventoryHost.launchVerification) &&
        isRecord(failedInventoryHost.launchVerification.inventoryRecovery) &&
        isNonEmptyString(failedInventoryHost.launchVerification.inventoryRecovery.reason)
          ? failedInventoryHost.launchVerification.inventoryRecovery.reason.trim()
          : "inventory-recovery-failed";
      return fail("failed", `packaged-inventory-recovery-failed:${role}:${recoveryReason}`);
    }
    return fail("failed", "packaged-launch-failed");
  }
  if (raw.mode === "file-inspection-only" || raw.runKind === "file-inspection-only") {
    return fail("inconclusive", "packaged-file-inspection-only");
  }
  if (raw.mode === "packaged-launch-only" || raw.runKind === "packaged-launch-only") {
    return fail("inconclusive", "packaged-launch-only-incomplete-measurements");
  }
  if (raw.mode !== "packaged-real" || raw.runKind !== "packaged-real") {
    return fail("inconclusive", "packaged-evidence-mode-unrecognized");
  }
  if (raw.status !== "passed" || raw.verifiedForDeployment !== true) {
    return fail("failed", "packaged-verification-not-passed");
  }
  if (!isValidRevision(raw.targetRevision)) {
    return fail("inconclusive", "missing-packaged-target-revision");
  }
  if (expectedRevision !== undefined && raw.targetRevision !== expectedRevision) {
    return fail("inconclusive", "stale-packaged-evidence-revision-mismatch", {
      revision: raw.targetRevision,
    });
  }
  if (!isFreshEvidenceTimestamp(raw.observedAt)) {
    return fail("inconclusive", "stale-or-invalid-packaged-timestamp");
  }
  if (
    (isRecord(raw.preparation) && raw.preparation.source === "file-inspection") ||
    !isValidMeasuredInterval(raw.preparation)
  ) {
    return fail("inconclusive", "missing-packaged-preparation-timing");
  }
  if (!Array.isArray(raw.hosts) || raw.hosts.length !== 2) {
    return fail("inconclusive", "incomplete-packaged-hosts");
  }

  // P1-6: Require verifiable build identity (matched checkout source identity + bundled web assets).
  const rawBuildIdentity = isRecord(raw.buildIdentity) ? raw.buildIdentity : undefined;
  const rawBuildSource = rawBuildIdentity?.sourceIdentity;
  const rawBuildWebAssets = rawBuildIdentity?.webAssets;
  const rawBuildPackages =
    rawBuildIdentity !== undefined && isRecord(rawBuildIdentity.packages)
      ? rawBuildIdentity.packages
      : undefined;
  if (
    rawBuildIdentity === undefined ||
    rawBuildIdentity.version !== 1 ||
    rawBuildIdentity.revision !== raw.targetRevision ||
    !isValidCheckoutSourceIdentity(rawBuildSource, raw.targetRevision) ||
    !isValidWebAssetsDigest(rawBuildWebAssets) ||
    rawBuildPackages === undefined ||
    !isRecord(rawBuildPackages.vigilia) ||
    !isRecord(rawBuildPackages.desktop)
  ) {
    return fail("inconclusive", "missing-or-unverified-packaged-build-identity");
  }

  const seenRoles = new Set<string>();
  const seenEnvIds = new Set<string>();
  const seenPackageIds = new Set<string>();
  const hostBaselineRevisions = new Map<string, string>();
  const hostEnvByRole = new Map<StableUpdateHostRole, string>();
  for (const host of raw.hosts) {
    if (
      !isRecord(host) ||
      (host.role !== "vigilia" && host.role !== "desktop") ||
      !isValidEnvironmentId(host.environmentId) ||
      host.revision !== raw.targetRevision ||
      !isNonEmptyString(host.packageId) ||
      host.classifiedAs !== "real-packaged-artifact"
    ) {
      return fail("inconclusive", "malformed-packaged-host-entry");
    }
    if (seenRoles.has(host.role) || seenEnvIds.has(host.environmentId)) {
      return fail("inconclusive", "duplicate-packaged-host-or-role");
    }
    if (seenPackageIds.has(host.packageId)) {
      return fail("inconclusive", "duplicate-packaged-package-id");
    }
    seenRoles.add(host.role);
    seenEnvIds.add(host.environmentId);
    seenPackageIds.add(host.packageId);
    hostEnvByRole.set(host.role, host.environmentId);
    if (options?.expectedHostRoles !== undefined) {
      const expectedRole = options.expectedHostRoles.get(host.environmentId);
      if (expectedRole !== host.role) {
        return fail("inconclusive", "packaged-host-identity-mismatch");
      }
    }

    const fileInspection = isRecord(host.fileInspection) ? host.fileInspection : undefined;
    const launch = isRecord(host.launchVerification) ? host.launchVerification : undefined;
    const entrypointSha256 =
      fileInspection !== undefined && isSha256Hex(fileInspection.entrypointSha256)
        ? fileInspection.entrypointSha256
        : undefined;
    const expectedArtifactOk =
      fileInspection !== undefined &&
      entrypointSha256 !== undefined &&
      fileInspection.ok === true &&
      fileInspection.revision === raw.targetRevision &&
      fileInspection.packageId === host.packageId &&
      fileInspection.isElfBinary === true &&
      fileInspection.isRealPackagedBinary === true &&
      fileInspection.onDiskEnvironmentId === host.environmentId &&
      ((host.role === "vigilia" && fileInspection.artifactKind === "server-runtime") ||
        (host.role === "desktop" &&
          (fileInspection.artifactKind === "linux-appimage" ||
            fileInspection.artifactKind === "linux-bundle")));
    if (!expectedArtifactOk || entrypointSha256 === undefined) {
      return fail("synthetic-only", `packaged-artifact-unverified:${host.role}`);
    }

    // Correlate host package identity against buildIdentity.packages.
    const buildPkg = rawBuildPackages[host.role];
    if (
      !isRecord(buildPkg) ||
      buildPkg.packageId !== host.packageId ||
      buildPkg.entrypointSha256 !== entrypointSha256
    ) {
      return fail("inconclusive", `packaged-build-identity-mismatch:${host.role}`);
    }

    // P1-4: Require a distinct verified real baseline package on BOTH hosts.
    if (
      !isValidRevision(fileInspection.priorRevision) ||
      fileInspection.priorRevision === raw.targetRevision ||
      fileInspection.priorIsRealPackagedBinary !== true
    ) {
      return fail("inconclusive", `missing-verified-baseline-package:${host.role}`);
    }
    hostBaselineRevisions.set(host.role, fileInspection.priorRevision);

    const timings = launch !== undefined && isRecord(launch.timings) ? launch.timings : undefined;
    const transferTiming =
      timings !== undefined && isValidMeasuredInterval(timings.transfer)
        ? timings.transfer
        : undefined;
    const downtimeTiming =
      timings !== undefined && isValidMeasuredInterval(timings.downtime)
        ? timings.downtime
        : undefined;
    const recoveryTiming =
      timings !== undefined && isValidMeasuredInterval(timings.lastAgentRecovery)
        ? timings.lastAgentRecovery
        : undefined;
    const attemptId =
      launch !== undefined && isNonEmptyString(launch.attemptId) ? launch.attemptId : undefined;
    const inventoryRecovery =
      launch === undefined ? undefined : parseInventoryRecoveryReport(launch.inventoryRecovery);
    const vigiliaRuntimeOk =
      host.role !== "vigilia" || launch?.activeRuntimeRevision === raw.targetRevision;
    const dataBefore =
      launch !== undefined && isRecord(launch.dataBefore) ? launch.dataBefore : undefined;
    const dataAfter =
      launch !== undefined && isRecord(launch.dataAfter) ? launch.dataAfter : undefined;
    const dataPreservedOk =
      launch?.preCutDataPreserved === true &&
      dataBefore?.integrityOk === true &&
      dataAfter?.integrityOk === true;
    // P2-1: Enforce non-overlapping timing boundaries (transfer <= downtime <= lastAgentRecovery).
    const timingOrderOk =
      transferTiming !== undefined &&
      downtimeTiming !== undefined &&
      recoveryTiming !== undefined &&
      Date.parse(downtimeTiming.startedAt) >= Date.parse(transferTiming.finishedAt) &&
      Date.parse(recoveryTiming.startedAt) >= Date.parse(downtimeTiming.finishedAt);

    const launchOk =
      launch !== undefined &&
      attemptId !== undefined &&
      transferTiming !== undefined &&
      downtimeTiming !== undefined &&
      recoveryTiming !== undefined &&
      timingOrderOk &&
      dataPreservedOk &&
      launch.executed === true &&
      launch.ok === true &&
      launch.installation === "committed" &&
      launch.usedDefaultLauncher === true &&
      launch.trialIpcVerified === true &&
      launch.activeReadyVerified === true &&
      launch.durableReceiptVerified === true &&
      launch.priorPackageVerified === true &&
      launch.priorPackageImmutable === true &&
      launch.selectedRevision === raw.targetRevision &&
      launch.currentLinkMatchesStaged === true &&
      launch.stagedPayloadMatchesManifest === true &&
      launch.environmentId === host.environmentId &&
      isNonEmptyString(launch.attemptStatePath) &&
      isNonEmptyString(launch.activeReadyPath) &&
      vigiliaRuntimeOk;
    if (
      !launchOk ||
      attemptId === undefined ||
      transferTiming === undefined ||
      downtimeTiming === undefined ||
      recoveryTiming === undefined
    ) {
      return fail(
        "failed",
        !timingOrderOk
          ? `packaged-timing-overlap:${host.role}`
          : !dataPreservedOk
            ? `packaged-data-comparison-unverified:${host.role}`
            : `packaged-launch-unverified:${host.role}`,
      );
    }
    if (!isMeasuredInventoryRecovery(inventoryRecovery)) {
      return fail("failed", `packaged-inventory-recovery-unverified:${host.role}`);
    }
    if (options?.realRoot !== undefined) {
      const receiptCheck = verifyDurableLaunchReceiptOnDisk({
        realRoot: options.realRoot,
        hostBaseDir: launch.baseDir,
        receiptPath: launch.durableReceiptPath,
        expectedAttemptStatePath: launch.attemptStatePath,
        expectedActiveReadyPath: launch.activeReadyPath,
        attemptId,
        role: host.role,
        environmentId: host.environmentId,
        targetRevision: raw.targetRevision,
        packageId: host.packageId,
        entrypointSha256,
        timings: {
          transfer: transferTiming,
          downtime: downtimeTiming,
          lastAgentRecovery: recoveryTiming,
        },
      });
      if (!receiptCheck.ok) {
        return fail("failed", `packaged-receipt-invalid:${host.role}:${receiptCheck.reason}`);
      }
    } else if (
      !isNonEmptyString(launch.durableReceiptPath) ||
      !isNonEmptyString(launch.attemptStatePath) ||
      !isNonEmptyString(launch.activeReadyPath)
    ) {
      return fail("failed", `packaged-receipt-missing:${host.role}`);
    }
  }

  if (!seenRoles.has("vigilia") || !seenRoles.has("desktop")) {
    return fail("inconclusive", "missing-packaged-role");
  }

  // P1-4: Require coordinated rollout (peer outage, later main, laptop reconnect) AND both
  // packaged fault scenarios (pre-confirmation migration rollback + post-confirmation interrupted recovery).
  const coordRollout = isRecord(raw.coordinatedRollout) ? raw.coordinatedRollout : undefined;
  const rolloutCheckpoints =
    coordRollout !== undefined && Array.isArray(coordRollout.checkpoints)
      ? coordRollout.checkpoints.filter((cp): cp is Record<string, unknown> => isRecord(cp))
      : [];
  const rolloutKinds = rolloutCheckpoints.map((cp) => cp.kind).join(",");
  const offlineCp = rolloutCheckpoints.find((cp) => cp.kind === "peer-offline");
  const mainCp = rolloutCheckpoints.find((cp) => cp.kind === "main-advanced");
  const reconnectCp = rolloutCheckpoints.find((cp) => cp.kind === "peer-reconnected");
  const rolloutOk =
    coordRollout !== undefined &&
    coordRollout.executed === true &&
    coordRollout.passed === true &&
    coordRollout.authorizationCount === 1 &&
    coordRollout.authorizedRevision === raw.targetRevision &&
    isValidRevision(coordRollout.nextMainRevision) &&
    coordRollout.nextMainRevision !== raw.targetRevision &&
    rolloutKinds === "authorized,peer-offline,main-advanced,peer-reconnected" &&
    offlineCp?.installedRevision === hostBaselineRevisions.get("desktop") &&
    mainCp?.revision === coordRollout.nextMainRevision &&
    reconnectCp?.requestedRevision === raw.targetRevision &&
    coordRollout.offlineHostId === hostEnvByRole.get("desktop");
  if (!rolloutOk) {
    return fail("inconclusive", "missing-or-failed-packaged-coordinated-rollout");
  }

  const faultScenarios = isRecord(raw.faultScenarios) ? raw.faultScenarios : undefined;
  const mig =
    faultScenarios !== undefined && isRecord(faultScenarios.migrationRollback)
      ? faultScenarios.migrationRollback
      : undefined;
  const migRole = mig?.role === "vigilia" || mig?.role === "desktop" ? mig.role : undefined;
  const migBefore = mig !== undefined && isRecord(mig.dataBefore) ? mig.dataBefore : undefined;
  const migAfter = mig !== undefined && isRecord(mig.dataAfter) ? mig.dataAfter : undefined;
  const migOk =
    mig !== undefined &&
    migRole !== undefined &&
    mig.executed === true &&
    mig.passed === true &&
    isNonEmptyString(mig.attemptId) &&
    mig.candidateRevision === raw.targetRevision &&
    isValidRevision(mig.baselineRevision) &&
    mig.baselineRevision === hostBaselineRevisions.get(migRole) &&
    mig.installation === "rolled-back" &&
    mig.selectedRevision === mig.baselineRevision &&
    mig.currentLinkMatchesBaseline === true &&
    mig.activeReadyVerified === true &&
    mig.priorPackageImmutable === true &&
    mig.preCutDataPreserved === true &&
    mig.dirtyTrialWriteErased === true &&
    migBefore?.integrityOk === true &&
    migAfter?.integrityOk === true &&
    isNonEmptyString(mig.attemptStatePath) &&
    isNonEmptyString(mig.activeReadyPath) &&
    isNonEmptyString(mig.durableReceiptPath);
  if (!migOk || migRole === undefined) {
    return fail("inconclusive", "missing-or-failed-packaged-migration-rollback");
  }
  if (options?.realRoot !== undefined) {
    const migDiskCheck = verifyFaultScenarioRecordsOnDisk({
      realRoot: options.realRoot,
      label: "migration-rollback",
      baseDir: mig.baseDir,
      attemptId: mig.attemptId as string,
      role: migRole,
      expectedPhase: "rolled-back",
      expectedActiveRevision: mig.baselineRevision as string,
      expectedTargetRevision: raw.targetRevision,
      attemptStatePath: mig.attemptStatePath,
      activeReadyPath: mig.activeReadyPath,
      durableReceiptPath: mig.durableReceiptPath,
    });
    if (!migDiskCheck.ok) {
      return fail("failed", `packaged-fault-records-invalid:${migDiskCheck.reason}`);
    }
  }

  const rec =
    faultScenarios !== undefined && isRecord(faultScenarios.interruptedRecovery)
      ? faultScenarios.interruptedRecovery
      : undefined;
  const recRole = rec?.role === "vigilia" || rec?.role === "desktop" ? rec.role : undefined;
  const recBefore = rec !== undefined && isRecord(rec.dataBefore) ? rec.dataBefore : undefined;
  const recAfter = rec !== undefined && isRecord(rec.dataAfter) ? rec.dataAfter : undefined;
  const recInventory =
    rec === undefined ? undefined : parseInventoryRecoveryReport(rec.inventoryRecovery);
  const recInterval =
    rec !== undefined && isValidMeasuredInterval(rec.lastAgentRecovery)
      ? rec.lastAgentRecovery
      : undefined;
  const recFirstReadyPreserved =
    isNonEmptyString(rec?.firstReadyAt) &&
    recInterval !== undefined &&
    Date.parse(recInterval.startedAt) === Date.parse(rec.firstReadyAt);
  const recOk =
    rec !== undefined &&
    recRole !== undefined &&
    rec.executed === true &&
    rec.passed === true &&
    isNonEmptyString(rec.attemptId) &&
    rec.candidateRevision === raw.targetRevision &&
    isValidRevision(rec.baselineRevision) &&
    rec.baselineRevision === hostBaselineRevisions.get(recRole) &&
    rec.installation === "committed" &&
    rec.selectedRevision === raw.targetRevision &&
    rec.currentLinkMatchesStaged === true &&
    typeof rec.recoveryInterruptions === "number" &&
    rec.recoveryInterruptions >= 1 &&
    rec.phaseObservedDuringInterruption === "recovering-inventory" &&
    rec.activeReadyVerified === true &&
    rec.priorPackageImmutable === true &&
    rec.preCutDataPreserved === true &&
    rec.postConfirmationDataPreserved === true &&
    recBefore?.integrityOk === true &&
    recAfter?.integrityOk === true &&
    isMeasuredInventoryRecovery(recInventory) &&
    recFirstReadyPreserved &&
    isNonEmptyString(rec.attemptStatePath) &&
    isNonEmptyString(rec.activeReadyPath) &&
    isNonEmptyString(rec.durableReceiptPath);
  if (!recOk || recRole === undefined) {
    return fail("inconclusive", "missing-or-failed-packaged-interrupted-recovery");
  }
  if (options?.realRoot !== undefined) {
    const recDiskCheck = verifyFaultScenarioRecordsOnDisk({
      realRoot: options.realRoot,
      label: "interrupted-recovery",
      baseDir: rec.baseDir,
      attemptId: rec.attemptId as string,
      role: recRole,
      expectedPhase: "committed",
      expectedActiveRevision: raw.targetRevision,
      expectedTargetRevision: raw.targetRevision,
      attemptStatePath: rec.attemptStatePath,
      activeReadyPath: rec.activeReadyPath,
      durableReceiptPath: rec.durableReceiptPath,
    });
    if (!recDiskCheck.ok) {
      return fail("failed", `packaged-fault-records-invalid:${recDiskCheck.reason}`);
    }
  }

  return {
    status: "passed",
    observedAt: raw.observedAt,
    revision: raw.targetRevision,
    buildIdentity: {
      sourceIdentity: rawBuildSource,
      webAssets: rawBuildWebAssets,
    },
    ...extracted,
  };
}

function evaluateBrowserReloadEvidence(
  raw: unknown,
  fallback: BrowserReloadReport,
  expectedRevision: string | undefined,
  packagedBuildIdentity?: {
    readonly sourceIdentity: CheckoutSourceIdentity;
    readonly webAssets: WebAssetsDigest;
  },
): BrowserReloadReport {
  if (raw === undefined || raw === null) return fallback;
  if (
    !isRecord(raw) ||
    raw.status !== "passed" ||
    raw.mode !== "built-web-playwright" ||
    raw.synthetic === true ||
    (raw.setupMode !== "self-contained-two-host" && raw.setupMode !== "external-backend")
  ) {
    return {
      status: "failed",
      requiredChecks: [...BROWSER_RELOAD_REQUIRED_CHECKS],
      reason:
        isRecord(raw) && isNonEmptyString(raw.reason)
          ? raw.reason
          : "unverifiable-browser-reload-evidence",
    };
  }
  if (!isValidRevision(raw.revision)) {
    return {
      status: "failed",
      requiredChecks: [...BROWSER_RELOAD_REQUIRED_CHECKS],
      reason: "missing-browser-reload-revision",
    };
  }
  if (expectedRevision !== undefined && raw.revision !== expectedRevision) {
    return {
      status: "failed",
      requiredChecks: [...BROWSER_RELOAD_REQUIRED_CHECKS],
      reason: "stale-browser-reload-revision-mismatch",
    };
  }
  if (!isFreshEvidenceTimestamp(raw.observedAt)) {
    return {
      status: "failed",
      requiredChecks: [...BROWSER_RELOAD_REQUIRED_CHECKS],
      reason: "stale-or-invalid-browser-reload-timestamp",
    };
  }
  // P1-6: Require verified checkout source identity + fresh built web dist digest matching packaged build.
  const provenance = isRecord(raw.provenance) ? raw.provenance : undefined;
  if (
    provenance === undefined ||
    !isValidCheckoutSourceIdentity(provenance.sourceIdentity, expectedRevision) ||
    !isValidWebAssetsDigest(provenance.webDist) ||
    provenance.webDist.freshAgainstSources !== true
  ) {
    return {
      status: "failed",
      requiredChecks: [...BROWSER_RELOAD_REQUIRED_CHECKS],
      reason: "browser-reload-provenance-unverified",
    };
  }
  if (packagedBuildIdentity !== undefined) {
    if (
      provenance.sourceIdentity.workingTreeSha !==
      packagedBuildIdentity.sourceIdentity.workingTreeSha
    ) {
      return {
        status: "failed",
        requiredChecks: [...BROWSER_RELOAD_REQUIRED_CHECKS],
        reason: "browser-reload-source-tree-mismatch",
      };
    }
    if (
      provenance.webDist.bundleSha256 !== packagedBuildIdentity.webAssets.bundleSha256 ||
      provenance.webDist.indexHtmlSha256 !== packagedBuildIdentity.webAssets.indexHtmlSha256
    ) {
      return {
        status: "failed",
        requiredChecks: [...BROWSER_RELOAD_REQUIRED_CHECKS],
        reason: "browser-reload-web-assets-digest-mismatch",
      };
    }
  }
  const checks = isRecord(raw.checks) ? raw.checks : undefined;
  const outageRejectionsOk =
    typeof raw.outageRejections === "number" &&
    Number.isInteger(raw.outageRejections) &&
    raw.outageRejections >= 1;
  const allChecksPassed =
    checks !== undefined &&
    BROWSER_RELOAD_REQUIRED_CHECKS.every((key) => checks[key] === true) &&
    raw.renderedEditorVerified === true &&
    raw.authorizeCount === 1 &&
    raw.outboundAuthorizeRequests === 1 &&
    outageRejectionsOk &&
    isNonEmptyString(raw.pinnedUpdateId);
  if (!allChecksPassed) {
    return {
      status: "failed",
      requiredChecks: [...BROWSER_RELOAD_REQUIRED_CHECKS],
      reason: "incomplete-browser-reload-checks",
    };
  }
  return {
    status: "passed",
    requiredChecks: [...BROWSER_RELOAD_REQUIRED_CHECKS],
    observedAt: raw.observedAt,
    authorizeCount: 1,
  };
}

function buildReport(
  journal: PersistedRehearsalJournal,
  externalEvidence?: {
    readonly packagedRaw?: unknown;
    readonly providersRaw?: unknown;
    readonly browserReloadRaw?: unknown;
    readonly externalOnly?: boolean;
  },
): RehearsalReport {
  const realRoot = journal.root;
  const expectedHostRoles =
    journal.hosts.length === 2
      ? new Map(journal.hosts.map((host) => [host.environmentId, host.role]))
      : undefined;
  const packaged = evaluatePackagedEvidence(
    externalEvidence?.packagedRaw,
    journal.authorizedRevision,
    {
      realRoot,
      ...(expectedHostRoles === undefined ? {} : { expectedHostRoles }),
    },
  );

  const providersObj = isRecord(externalEvidence?.providersRaw)
    ? externalEvidence.providersRaw
    : {};
  let codex = evaluateProviderEvidenceEntry(
    providersObj.codex,
    journal.authorizedRevision,
    "codex",
    realRoot,
  );
  let claude = evaluateProviderEvidenceEntry(
    providersObj.claude,
    journal.authorizedRevision,
    "claude",
    realRoot,
  );
  const providerEnvelope = evaluateProviderEnvelope(
    externalEvidence?.providersRaw,
    journal.authorizedRevision,
  );
  if (!providerEnvelope.ok && externalEvidence?.providersRaw !== undefined) {
    if (codex.status === "passed") {
      codex = { status: providerEnvelope.status, reason: providerEnvelope.reason };
    }
    if (claude.status === "passed") {
      claude = { status: providerEnvelope.status, reason: providerEnvelope.reason };
    }
  }
  // P1-6: Cross-check provider probe source tree against packaged candidate build identity.
  if (providerEnvelope.ok && packaged.buildIdentity !== undefined) {
    const expectedTree = packaged.buildIdentity.sourceIdentity.workingTreeSha;
    if (providerEnvelope.sourceIdentity.workingTreeSha !== expectedTree) {
      if (codex.status === "passed") {
        codex = { status: "inconclusive", reason: "provider-source-tree-mismatch" };
      }
      if (claude.status === "passed") {
        claude = { status: "inconclusive", reason: "provider-source-tree-mismatch" };
      }
    }
    for (const [key, rawEntry] of [
      ["codex", providersObj.codex],
      ["claude", providersObj.claude],
    ] as const) {
      const entryProv =
        isRecord(rawEntry) && isRecord(rawEntry.provenance)
          ? rawEntry.provenance.sourceIdentity
          : undefined;
      if (
        !isValidCheckoutSourceIdentity(entryProv, journal.authorizedRevision) ||
        entryProv.workingTreeSha !== expectedTree
      ) {
        if (key === "codex" && codex.status === "passed") {
          codex = { status: "inconclusive", reason: "provider-entry-source-tree-mismatch" };
        }
        if (key === "claude" && claude.status === "passed") {
          claude = { status: "inconclusive", reason: "provider-entry-source-tree-mismatch" };
        }
      }
    }
  }
  if (codex.status === "passed" && claude.status === "passed") {
    const codexTokens = collectProviderCorrelationTokens(providersObj.codex);
    const claudeTokens = collectProviderCorrelationTokens(providersObj.claude);
    const sharedDir =
      codex.isolatedProjectDir !== undefined &&
      claude.isolatedProjectDir !== undefined &&
      codex.isolatedProjectDir === claude.isolatedProjectDir;
    const sharedToken = [...codexTokens].some((token) => claudeTokens.has(token));
    if (sharedDir || sharedToken) {
      codex = { status: "failed", reason: "duplicate-cross-provider-evidence" };
      claude = { status: "failed", reason: "duplicate-cross-provider-evidence" };
    }
  }

  const browserReload = evaluateBrowserReloadEvidence(
    externalEvidence?.browserReloadRaw,
    journal.browserReload,
    journal.authorizedRevision,
    packaged.buildIdentity,
  );

  const externalOnly = externalEvidence?.externalOnly === true;
  const hasVerifiedPackaged = packaged.status === "passed" || journal.runKind === "packaged-real";
  const effectiveRunKind: RehearsalReport["runKind"] = hasVerifiedPackaged
    ? "packaged-real"
    : "synthetic-rehearsal";

  const reportHosts: ReadonlyArray<RehearsalHostReport> =
    externalOnly && packaged.hostReports !== undefined ? packaged.hostReports : journal.hosts;

  const reportTiming: RehearsalTimingReport = externalOnly
    ? (() => {
        const preparation = packaged.preparation ?? {
          status: "unknown",
          reason:
            externalEvidence?.packagedRaw === undefined
              ? "no-packaged-evidence"
              : "package-preparation-not-measured",
        };
        const hostsTiming = packaged.hostTimings ?? {};
        const pendingObservations: Array<string> = [];
        if (preparation.status !== "measured") {
          pendingObservations.push("real-packaged-preparation");
        }
        const hostEntries = Object.values(hostsTiming);
        if (hostEntries.length !== 2 || hostEntries.some((h) => h.transfer.status !== "measured")) {
          pendingObservations.push("real-packaged-transfer");
        }
        if (hostEntries.length !== 2 || hostEntries.some((h) => h.downtime.status !== "measured")) {
          pendingObservations.push("real-packaged-downtime");
        }
        if (
          hostEntries.length !== 2 ||
          hostEntries.some((h) => h.lastAgentRecovery.status !== "measured")
        ) {
          pendingObservations.push("real-packaged-last-agent-recovery");
        }
        if (browserReload.status !== "passed") {
          pendingObservations.push("real-browser-document-reload");
        }
        if (codex.status !== "passed") {
          pendingObservations.push("real-codex-provider-probe");
        }
        if (claude.status !== "passed") {
          pendingObservations.push("real-claude-provider-probe");
        }
        return {
          ...journal.timing,
          source: packaged.status === "passed" ? "packaged-isolated" : journal.timing.source,
          preparation,
          hosts: hostsTiming,
          pendingObservations,
        };
      })()
    : journal.timing;

  const authorizationCount = externalOnly
    ? browserReload.status === "passed" && typeof browserReload.authorizeCount === "number"
      ? browserReload.authorizeCount
      : 0
    : journal.authorizationCount;

  const blockers: Array<string> = [];
  if (!hasVerifiedPackaged) {
    blockers.push(
      packaged.status === "missing"
        ? "synthetic-rehearsal-only"
        : `packaged-${packaged.status}${packaged.reason === undefined ? "" : `:${packaged.reason}`}`,
    );
  }
  if (browserReload.status !== "passed") {
    blockers.push(
      `browser-reload-${browserReload.status}${browserReload.reason === undefined ? "" : `:${browserReload.reason}`}`,
    );
  }
  if (!providerEnvelope.ok && externalEvidence?.providersRaw !== undefined) {
    blockers.push(`provider-envelope-${providerEnvelope.status}:${providerEnvelope.reason}`);
  }
  if (codex.status !== "passed") {
    blockers.push(`codex-${codex.status}${codex.reason === undefined ? "" : `:${codex.reason}`}`);
  }
  if (claude.status !== "passed") {
    blockers.push(
      `claude-${claude.status}${claude.reason === undefined ? "" : `:${claude.reason}`}`,
    );
  }
  if (reportHosts.length !== 2) {
    blockers.push("incomplete-host-outcomes");
  }
  // Never silently override a failure or incomplete timing on either host or a prior journal.
  for (const host of reportHosts) {
    if (host.installation !== "committed") {
      blockers.push(`host-${host.environmentId}-${host.installation}`);
    }
    const hostTiming = reportTiming.hosts[host.environmentId];
    if (
      hostTiming === undefined ||
      hostTiming.transfer.status !== "measured" ||
      hostTiming.downtime.status !== "measured" ||
      hostTiming.lastAgentRecovery.status !== "measured"
    ) {
      blockers.push(`host-${host.environmentId}-timing-incomplete`);
    }
  }
  if (reportTiming.preparation.status !== "measured") {
    blockers.push(
      `preparation-${reportTiming.preparation.status}:${reportTiming.preparation.reason}`,
    );
  }
  if (authorizationCount !== 1) {
    blockers.push(`authorization-count-unverified:${authorizationCount}`);
  }

  return {
    status: "ok",
    runKind: effectiveRunKind,
    updateId: journal.updateId,
    authorizedRevision: journal.authorizedRevision,
    authorizationCount,
    checkpoints: journal.checkpoints,
    hosts: reportHosts,
    ...(journal.providerRehearsal === undefined
      ? {}
      : { providerRehearsal: journal.providerRehearsal }),
    timing: reportTiming,
    browserReload,
    deployment: {
      ready: blockers.length === 0,
      blockers: [...new Set(blockers)],
      providers: {
        codex,
        claude,
      },
    },
  };
}

async function ensureBaselineStaged(host: RehearsalHostConfig): Promise<string> {
  const verified = await verifyStablePackage({
    packageDirectory: host.packageDirectory,
    role: host.role,
    platform: "linux",
    arch: "x64",
  });
  if (!verified.ok) {
    throw new Error(
      `Baseline package verification failed for ${host.role} (${host.packageDirectory}): ${verified.reason}`,
    );
  }
  const existingSelected = await readSelectedRevisionFile(host.baseDir, "");
  const paths = stableUpdatePaths(host.baseDir);
  if (existingSelected === verified.pkg.revision && NodeFS.existsSync(paths.currentLink)) {
    return verified.pkg.revision;
  }
  const staged = await stageVerifiedPackage(host.baseDir, verified.pkg);
  await switchCurrentRevisionLink(host.baseDir, verified.pkg.revision, staged.revisionDir);
  await writeSelectedRevisionFile(host.baseDir, verified.pkg.revision);
  return verified.pkg.revision;
}

function makeRehearsalInstallerHost(input: {
  readonly host: RehearsalHostConfig;
  readonly databases: ReadonlyArray<string>;
  readonly failMigration: boolean;
  readonly onDowntimeStarted: (ms: number) => void;
  readonly onDowntimeFinished: (ms: number) => void;
  readonly onRecoverInventory: (revision: string) => Promise<void>;
}): StableUpdateHost {
  const paths = stableUpdatePaths(input.host.baseDir);
  return {
    selectedRevision: () => readSelectedRevisionFile(input.host.baseDir),
    availableBytes: () => readAvailableBytes(paths.root),
    checkMigration: (pkg) => checkSqliteMigrationReadiness(input.databases, pkg),
    inspectWork: async () => ({ unsavedDrafts: [], activeTerminals: [], inUse: false }),
    stopPrevious: async () => {
      input.onDowntimeStarted(Date.now());
    },
    cloneFile: (source, destination) => defaultCloneFile(source, destination),
    startTrial: async (pkg) => {
      await stageVerifiedPackage(input.host.baseDir, pkg);
      if (input.failMigration) {
        appendDatabaseEvent(input.databases, "trial migration");
        throw new Error("rehearsal migration failed");
      }
    },
    startActive: async (revision, pkg, context) => {
      const targetRevisionDir =
        pkg !== undefined
          ? (await stageVerifiedPackage(input.host.baseDir, pkg)).revisionDir
          : (context?.state.previousTarget?.revisionDir ?? paths.revisionDir(revision));
      await switchCurrentRevisionLink(input.host.baseDir, revision, targetRevisionDir);
      await writeSelectedRevisionFile(input.host.baseDir, revision);
      input.onDowntimeFinished(Date.now());
    },
    recoverInventory: async (revision) => {
      await input.onRecoverInventory(revision);
    },
  };
}

async function runHostInstallerAction(input: {
  readonly role: StableUpdateHostRole;
  readonly action: "activate" | "recover" | "rollback";
  readonly attemptId: string;
  readonly hostConfig: RehearsalHostConfig;
  readonly packageDirectory?: string;
  readonly databases: ReadonlyArray<string>;
  readonly installerHost: StableUpdateHost;
}): Promise<StableUpdateOutcome> {
  if (input.role === "vigilia") {
    const { runStableUpdate: runVigiliaStableUpdate } =
      await import("../../../apps/server/src/stableUpdates/activation.ts");
    return runVigiliaStableUpdate({
      role: "vigilia",
      action: input.action,
      attemptId: input.attemptId,
      baseDir: input.hostConfig.baseDir,
      ...(input.packageDirectory === undefined ? {} : { packageDirectory: input.packageDirectory }),
      databasePaths: input.databases,
      environmentId: input.hostConfig.environmentId,
      platform: "linux",
      arch: "x64",
      host: input.installerHost,
    });
  }
  const { runStableUpdate: runDesktopStableUpdate } =
    await import("../../../apps/desktop/src/updates/StableUpdateLauncher.ts");
  return runDesktopStableUpdate({
    role: "desktop",
    action: input.action,
    attemptId: input.attemptId,
    baseDir: input.hostConfig.baseDir,
    ...(input.packageDirectory === undefined ? {} : { packageDirectory: input.packageDirectory }),
    databasePaths: input.databases,
    environmentId: input.hostConfig.environmentId,
    platform: "linux",
    arch: "x64",
    host: input.installerHost,
  });
}

function buildCoordinatorReceipt(input: {
  readonly environmentId: string;
  readonly updateId: string;
  readonly packageId: string;
  readonly requestedRevision: string;
  readonly installedRevision: string;
  readonly installation: "committed" | "rolled-back";
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly turns?: ReadonlyArray<RehearsalInventoryTurnRecord>;
  readonly ThreadIdMake: (value: string) => unknown;
  readonly RunIdMake: (value: string) => unknown;
}): StableUpdateInstallerReceipt {
  return {
    requestedRevision: input.requestedRevision,
    installedRevision: input.installedRevision,
    installation: input.installation,
    startedAt: input.startedAt,
    finishedAt: input.finishedAt,
    inventory: {
      environmentId: input.environmentId,
      updateId: input.updateId,
      packageId: input.packageId,
      status: "recovering",
      blockers: [],
      turns: (input.turns ?? []).map((turn) => ({
        threadId: input.ThreadIdMake(turn.threadId) as never,
        originalRunId: input.RunIdMake(turn.originalRunId) as never,
        ...(turn.continuationRunId === undefined
          ? {}
          : { continuationRunId: input.RunIdMake(turn.continuationRunId) as never }),
        outcome:
          turn.outcome === "resumed" ||
          turn.outcome === "completed" ||
          turn.outcome === "stopped" ||
          turn.outcome === "pending"
            ? turn.outcome
            : "pending",
      })),
    },
  };
}

function enableScopedCompileCache(realRoot: string): void {
  try {
    const cacheDir = NodePath.join(realRoot, REHEARSAL_STATE_SUBDIR, "compile-cache");
    NodeFS.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
    NodeModule.enableCompileCache(cacheDir);
  } catch {
    // Best-effort startup acceleration; ignore if unsupported.
  }
}

async function loadCoordinatorRuntime(realRoot: string) {
  enableScopedCompileCache(realRoot);
  const [
    Clock,
    DateTime,
    NodeCrypto,
    NodeServices,
    contracts,
    Effect,
    Layer,
    Logger,
    coordinatorMod,
  ] = await Promise.all([
    import("effect/Clock"),
    import("effect/DateTime"),
    import("@effect/platform-node/NodeCrypto"),
    import("@effect/platform-node/NodeServices"),
    import("@t3tools/contracts/baseSchemas"),
    import("effect/Effect"),
    import("effect/Layer"),
    import("effect/Logger"),
    import("../../../apps/server/src/stableUpdates/coordinatorCore.ts"),
  ]);
  const nodeLayer = Layer.mergeAll(
    NodeServices.layer,
    NodeCrypto.layer,
    Logger.layer([], { mergeWithExisting: false }),
  );
  return {
    AuthSessionId: contracts.AuthSessionId,
    Clock,
    DateTime,
    RunId: contracts.RunId,
    ThreadId: contracts.ThreadId,
    Effect,
    makeStableUpdateCoordinator: coordinatorMod.makeStableUpdateCoordinator,
    nodeLayer,
  };
}

/**
 * Runs the isolated two-host rehearsal through the real Phase 4 coordinator, real Phase 2 host
 * installers, real SQLite snapshots, and real Phase 1 orchestration/recovery services.
 */
export async function runRehearsal(input: {
  readonly root: string;
  readonly scenarioPath: string;
  readonly pauseBeforeCut?: string;
}): Promise<RehearsalReport | RefusalResult> {
  const rootCheck = validateIsolationRoot(input.root);
  if (!rootCheck.ok) return rootCheck.refusal;
  const realRoot = rootCheck.root;

  const scenarioPathCheck = assertPathContainedInRoot(realRoot, input.scenarioPath, "scenario");
  if (!scenarioPathCheck.ok) return scenarioPathCheck.refusal;

  let rawScenario: unknown;
  try {
    rawScenario = JSON.parse(await NodeFSP.readFile(scenarioPathCheck.resolved, "utf8"));
  } catch (cause) {
    return refuse(
      "invalid-scenario",
      `Failed to read scenario JSON: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }
  const parsed = parseScenario(realRoot, rawScenario);
  if (!parsed.ok) return parsed.refusal;
  const { scenario } = parsed;

  if (
    input.pauseBeforeCut !== undefined &&
    !scenario.hosts.some((host) => host.environmentId === input.pauseBeforeCut)
  ) {
    return refuse(
      "unknown-host",
      `--pause-before-cut host ${input.pauseBeforeCut} does not match any host in the scenario.`,
    );
  }

  const vigiliaHost = scenario.hosts.find((host) => host.role === "vigilia")!;
  const desktopHost = scenario.hosts.find((host) => host.role === "desktop")!;
  const hostById = new Map<string, RehearsalHostConfig>([
    [vigiliaHost.environmentId, vigiliaHost],
    [desktopHost.environmentId, desktopHost],
  ]);

  // Verify candidate packages upfront before mutating anything.
  for (const role of ["vigilia", "desktop"] as const) {
    const check = await verifyStablePackage({
      packageDirectory: scenario.candidate.packages[role],
      role,
      platform: "linux",
      arch: "x64",
    });
    if (!check.ok || check.pkg.revision !== scenario.candidate.revision) {
      return refuse(
        check.ok ? "package-identity" : check.reason,
        `Candidate ${role} package failed verification.`,
      );
    }
  }

  // Stage baselines and record pre-rehearsal durable SQLite rows.
  const previousRevisions = new Map<string, string>();
  const databasesByHost = new Map<string, ReadonlyArray<string>>();
  const committedDataBefore = new Map<string, ReadonlyArray<ReadonlyArray<string>>>();
  for (const host of scenario.hosts) {
    const baselineRev = await ensureBaselineStaged(host);
    previousRevisions.set(host.environmentId, baselineRev);
    const dbs = defaultDatabasePaths(host.baseDir);
    databasesByHost.set(host.environmentId, dbs);
    committedDataBefore.set(host.environmentId, readDatabaseRows(dbs));
  }

  const stateDirCheck = assertPathContainedInRoot(
    realRoot,
    rehearsalStateDir(realRoot),
    "rehearsalStateDir",
  );
  if (!stateDirCheck.ok) return stateDirCheck.refusal;
  const stateDir = stateDirCheck.resolved;
  const coordinatorStateDir = NodePath.join(stateDir, "coordinator");
  await NodeFSP.rm(stateDir, { recursive: true, force: true });
  await NodeFSP.mkdir(coordinatorStateDir, { recursive: true, mode: 0o700 });
  enableScopedCompileCache(realRoot);

  // Live boundary state observed by the real Phase 4 coordinator ports.
  let observedMain = scenario.candidate.revision;
  const hostConnections = new Map<string, "offline" | "unmetered">([
    [vigiliaHost.environmentId, "unmetered"],
    [desktopHost.environmentId, "unmetered"],
  ]);
  const hostInUse = new Map<string, boolean>([
    [vigiliaHost.environmentId, false],
    [desktopHost.environmentId, false],
  ]);
  const receipts = new Map<string, StableUpdateInstallerReceipt>();
  const checkpoints: Array<RehearsalCheckpoint> = [];

  let preparationInterval: ObservedInterval = {
    status: "unknown",
    reason: "preparation-not-started",
  };
  const hostTimings = new Map<
    string,
    {
      transfer: ObservedInterval;
      downtime: ObservedInterval;
      lastAgentRecovery: ObservedInterval;
    }
  >([
    [
      vigiliaHost.environmentId,
      {
        transfer: { status: "unknown", reason: "not-transferred" },
        downtime: { status: "unknown", reason: "not-cut" },
        lastAgentRecovery: { status: "unknown", reason: "not-recovered" },
      },
    ],
    [
      desktopHost.environmentId,
      {
        transfer: { status: "unknown", reason: "not-transferred" },
        downtime: { status: "unknown", reason: "not-cut" },
        lastAgentRecovery: { status: "unknown", reason: "not-recovered" },
      },
    ],
  ]);

  const hostFailure = new Map<string, string>();
  const hostTrialRevision = new Map<string, string>();
  const hostRecoveryInterruptions = new Map<string, number>([
    [vigiliaHost.environmentId, 0],
    [desktopHost.environmentId, 0],
  ]);
  const hostOriginalInventory = new Map<string, ReadonlyArray<RehearsalInventoryTurnRecord>>();
  const hostRecoveredTurns = new Map<string, ReadonlyArray<RehearsalInventoryTurnRecord>>();
  const pendingOrchestration: Record<string, RehearsalPreparedOrchestration> = {};
  let providerRehearsal: RehearsalProviderEvidence | undefined;
  let peerReconnectedRecorded = false;

  const [
    {
      AuthSessionId,
      Clock,
      DateTime,
      RunId,
      ThreadId,
      Effect,
      makeStableUpdateCoordinator,
      nodeLayer,
    },
    { completeOrchestrationRehearsal, prepareAndInterruptOrchestrationRehearsal },
  ] = await Promise.all([loadCoordinatorRuntime(realRoot), import("./rehearsalOrchestration.ts")]);

  const coordinatorOptions: StableUpdateCoordinatorOptions = {
    stateDirectory: coordinatorStateDir,
    source: REHEARSAL_TRUSTED_SOURCE,
    quietPeriodMs: 0,
    hosts: {
      vigilia: vigiliaHost.environmentId,
      laptop: desktopHost.environmentId,
    },
    readMain: Effect.sync(() => observedMain),
    build: Effect.fn("Phase6Rehearsal.build")(function* (request) {
      const startedMs = yield* Clock.currentTimeMillis;
      const pkgSet =
        request.revision === scenario.candidate.revision
          ? scenario.candidate.packages
          : request.revision === scenario.nextMain.revision
            ? scenario.nextMain.packages
            : undefined;
      if (pkgSet === undefined) {
        return yield* Effect.die(
          new Error(`No fixture package set for revision ${request.revision}`),
        );
      }
      const vigiliaCheck = yield* Effect.promise(() =>
        verifyStablePackage({
          packageDirectory: pkgSet.vigilia,
          role: "vigilia",
          platform: "linux",
          arch: "x64",
        }),
      );
      const desktopCheck = yield* Effect.promise(() =>
        verifyStablePackage({
          packageDirectory: pkgSet.desktop,
          role: "desktop",
          platform: "linux",
          arch: "x64",
        }),
      );
      if (!vigiliaCheck.ok || !desktopCheck.ok) {
        return yield* Effect.die(
          new Error(`Package verification failed during build for ${request.revision}`),
        );
      }
      if (request.revision === scenario.candidate.revision) {
        const finishedMs = yield* Clock.currentTimeMillis;
        preparationInterval = measureInterval(startedMs, finishedMs);
      }
      return {
        source: REHEARSAL_TRUSTED_SOURCE,
        packages: {
          [vigiliaHost.environmentId]: pkgSet.vigilia,
          [desktopHost.environmentId]: pkgSet.desktop,
        },
      };
    }),
    readChecks: (revision) => Effect.succeed({ revision, status: "passed" as const }),
    readHost: (environmentId) =>
      Effect.promise(async (): Promise<StableUpdateHostObservation> => {
        const host = hostById.get(environmentId);
        if (host === undefined) {
          throw new Error(`Unknown host ${environmentId}`);
        }
        const installedRevision = await readSelectedRevisionFile(
          host.baseDir,
          previousRevisions.get(environmentId) ?? "",
        );
        return {
          installedRevision,
          connection: hostConnections.get(environmentId) ?? "offline",
          work: {
            unsavedDrafts: [],
            activeTerminals: [],
            inUse: hostInUse.get(environmentId) === true,
          },
        };
      }),
    download: Effect.fn("Phase6Rehearsal.download")(function* (request) {
      const startedMs = yield* Clock.currentTimeMillis;
      const targetDir = NodePath.join(
        stateDir,
        "downloads",
        request.environmentId,
        request.revision,
      );
      yield* Effect.promise(async () => {
        await NodeFSP.rm(targetDir, { recursive: true, force: true });
        await NodeFSP.mkdir(NodePath.dirname(targetDir), { recursive: true, mode: 0o700 });
        await NodeFSP.cp(request.packageDirectory, targetDir, {
          recursive: true,
          dereference: false,
        });
      });
      const timing = hostTimings.get(request.environmentId);
      if (timing !== undefined && request.revision === scenario.candidate.revision) {
        const finishedMs = yield* Clock.currentTimeMillis;
        timing.transfer = measureInterval(startedMs, finishedMs);
      }
      return targetDir;
    }),
    handoff: Effect.fn("Phase6Rehearsal.handoff")(function* (request) {
      const host = hostById.get(request.environmentId);
      if (host === undefined) {
        return yield* Effect.die(new Error(`Unknown handoff host ${request.environmentId}`));
      }
      const timing = hostTimings.get(host.environmentId)!;
      if (
        host.environmentId === scenario.disconnectAfterAuthorization &&
        !peerReconnectedRecorded
      ) {
        peerReconnectedRecorded = true;
        checkpoints.push({
          kind: "peer-reconnected",
          environmentId: host.environmentId,
          requestedRevision: request.revision,
          observedAt: DateTime.formatIso(yield* DateTime.now),
        });
      }

      // Measure local transfer/staging on Vigilia if coordinator did not invoke `download`.
      if (timing.transfer.status !== "measured") {
        const transferStart = yield* Clock.currentTimeMillis;
        const stagedCopy = NodePath.join(
          stateDir,
          "downloads",
          host.environmentId,
          request.revision,
        );
        yield* Effect.promise(async () => {
          await NodeFSP.rm(stagedCopy, { recursive: true, force: true });
          await NodeFSP.mkdir(NodePath.dirname(stagedCopy), { recursive: true, mode: 0o700 });
          await NodeFSP.cp(request.packageDirectory, stagedCopy, {
            recursive: true,
            dereference: false,
          });
        });
        const transferEnd = yield* Clock.currentTimeMillis;
        timing.transfer = measureInterval(transferStart, transferEnd);
      }

      const databases = databasesByHost.get(host.environmentId)!;
      const failMigration = scenario.migrationFailureOn === host.role;
      const shouldInterruptRecovery = scenario.interruptRecoveryOn === host.role;
      hostTrialRevision.set(host.environmentId, request.revision);

      let downtimeStartedMs = yield* Clock.currentTimeMillis;
      let downtimeFinishedMs = downtimeStartedMs;
      let recoveryStartedMs = downtimeFinishedMs;

      const executeActivateAndRecover = async (): Promise<void> => {
        const installerHost = makeRehearsalInstallerHost({
          host,
          databases,
          failMigration,
          onDowntimeStarted: (ms) => {
            downtimeStartedMs = ms;
          },
          onDowntimeFinished: (ms) => {
            downtimeFinishedMs = Math.max(downtimeStartedMs, ms);
            timing.downtime = measureInterval(downtimeStartedMs, downtimeFinishedMs);
          },
          onRecoverInventory: async (revision) => {
            if (revision !== request.revision) {
              // Rollback inventory verification on previous revision.
              return;
            }
            if (!shouldInterruptRecovery) return;
            recoveryStartedMs = downtimeFinishedMs;
            const prepared = await prepareAndInterruptOrchestrationRehearsal({
              stateDir: NodePath.join(stateDir, "orchestration", host.environmentId),
              environmentId: host.environmentId,
              updateId: request.updateId,
              packageId: request.packageId,
              hostDatabases: databases,
              script: scenario.providerScript,
            });
            hostOriginalInventory.set(host.environmentId, prepared.originalInventory);
            pendingOrchestration[host.environmentId] = prepared;
            throw makeRecoveryInterruptedError(host.environmentId);
          },
        });

        let outcome: StableUpdateOutcome;
        let interruptedDuringRecovery = false;
        try {
          outcome = await runHostInstallerAction({
            role: host.role,
            action: "activate",
            attemptId: request.updateId,
            hostConfig: host,
            packageDirectory: request.packageDirectory,
            databases,
            installerHost,
          });
        } catch (cause) {
          if (!isRecoveryInterruptedError(cause, host.environmentId)) {
            throw cause;
          }
          interruptedDuringRecovery = true;
          hostRecoveryInterruptions.set(
            host.environmentId,
            (hostRecoveryInterruptions.get(host.environmentId) ?? 0) + 1,
          );
          outcome = { status: "committed", revision: request.revision };
        }

        if (outcome.status === "rolled-back") {
          hostFailure.set(host.environmentId, "migration");
          timing.lastAgentRecovery = {
            status: "unknown",
            reason: "rolled-back-before-confirmation",
          };
          receipts.set(
            host.environmentId + request.updateId,
            buildCoordinatorReceipt({
              environmentId: host.environmentId,
              updateId: request.updateId,
              packageId: request.packageId,
              requestedRevision: request.revision,
              installedRevision: outcome.revision,
              installation: "rolled-back",
              startedAt: new Date(downtimeStartedMs).toISOString(),
              finishedAt: new Date(downtimeFinishedMs).toISOString(),
              ThreadIdMake: ThreadId.make,
              RunIdMake: RunId.make,
            }),
          );
          return;
        }

        if (interruptedDuringRecovery) {
          const prepared = pendingOrchestration[host.environmentId]!;
          // When `--pause-before-cut` is active, leave final recovery pending so the separate
          // `rehearse recover` process completes it from durable state.
          if (input.pauseBeforeCut !== undefined) {
            timing.lastAgentRecovery = {
              status: "pending",
              reason: "recovery-interrupted-awaiting-host-recover",
            };
            receipts.set(
              host.environmentId + request.updateId,
              buildCoordinatorReceipt({
                environmentId: host.environmentId,
                updateId: request.updateId,
                packageId: request.packageId,
                requestedRevision: request.revision,
                installedRevision: request.revision,
                installation: "committed",
                startedAt: new Date(downtimeStartedMs).toISOString(),
                finishedAt: new Date(downtimeFinishedMs).toISOString(),
                turns: prepared.originalInventory,
                ThreadIdMake: ThreadId.make,
                RunIdMake: RunId.make,
              }),
            );
            return;
          }

          // Re-open the durable post-confirmation attempt via Phase 2 `action: "recover"` and
          // complete Phase 1 recovery from durable SQLite state.
          const recoveryHost = makeRehearsalInstallerHost({
            host,
            databases,
            failMigration: false,
            onDowntimeStarted: () => {},
            onDowntimeFinished: () => {},
            onRecoverInventory: async () => {
              const completed = await completeOrchestrationRehearsal({
                prepared,
                hostDatabases: databases,
              });
              hostRecoveredTurns.set(host.environmentId, completed.recoveredTurns);
              providerRehearsal = completed.providerRehearsal;
              delete pendingOrchestration[host.environmentId];
              timing.lastAgentRecovery = measureInterval(
                recoveryStartedMs,
                Math.max(downtimeFinishedMs, Date.now()),
              );
            },
          });
          const recoveredOutcome = await runHostInstallerAction({
            role: host.role,
            action: "recover",
            attemptId: request.updateId,
            hostConfig: host,
            packageDirectory: request.packageDirectory,
            databases,
            installerHost: recoveryHost,
          });
          if (recoveredOutcome.status !== "committed") {
            throw new Error(
              `Expected post-confirmation recovery to commit on ${host.environmentId}, got ${recoveredOutcome.status}.`,
            );
          }
          const recoveredTurns = hostRecoveredTurns.get(host.environmentId);
          receipts.set(
            host.environmentId + request.updateId,
            buildCoordinatorReceipt({
              environmentId: host.environmentId,
              updateId: request.updateId,
              packageId: request.packageId,
              requestedRevision: request.revision,
              installedRevision: recoveredOutcome.revision,
              installation: "committed",
              startedAt: new Date(downtimeStartedMs).toISOString(),
              finishedAt: new Date(downtimeFinishedMs).toISOString(),
              ...(recoveredTurns === undefined ? {} : { turns: recoveredTurns }),
              ThreadIdMake: ThreadId.make,
              RunIdMake: RunId.make,
            }),
          );
        }
      };

      yield* Effect.promise(executeActivateAndRecover);
    }),
    readInstallation: (environmentId, updateId) =>
      Effect.sync(() => receipts.get(environmentId + updateId)),
    readPullRequests: () => Effect.succeed({ complete: false, entries: [] }),
  };

  const coordinatorProgram = Effect.scoped(
    Effect.gen(function* () {
      const coordinator = yield* makeStableUpdateCoordinator(coordinatorOptions);
      // First reconcile observes main; second reconcile runs quiet-period preparation and
      // background unmetered preload onto the laptop before user authorization.
      yield* coordinator.reconcile;
      yield* coordinator.reconcile;

      // Single explicit interactive authorization pinning `candidate.revision` for both hosts.
      const attempt = yield* coordinator.authorize({
        revision: scenario.candidate.revision,
        actor: {
          sessionId: AuthSessionId.make("phase-six-rehearsal-operator"),
          clientSurface: "desktop",
        },
        idempotencyKey: `phase-six:${scenario.candidate.revision}`,
      });
      checkpoints.push({
        kind: "authorized",
        revision: attempt.revision,
        updateId: attempt.updateId,
        observedAt: DateTime.formatIso(yield* DateTime.now),
      });

      // Drop network for `disconnectAfterAuthorization` so Vigilia proceeds while peer is offline.
      hostConnections.set(scenario.disconnectAfterAuthorization, "offline");
      yield* coordinator.reconcile;
      yield* coordinator.reconcile;

      const offlineHost = hostById.get(scenario.disconnectAfterAuthorization)!;
      const offlineInstalled = yield* Effect.promise(() =>
        readSelectedRevisionFile(
          offlineHost.baseDir,
          previousRevisions.get(offlineHost.environmentId) ?? "",
        ),
      );
      checkpoints.push({
        kind: "peer-offline",
        environmentId: offlineHost.environmentId,
        installedRevision: offlineInstalled,
        observedAt: DateTime.formatIso(yield* DateTime.now),
      });

      // Advance `main` to `nextMain.revision` while the peer is offline.
      observedMain = scenario.nextMain.revision;
      yield* coordinator.reconcile;
      checkpoints.push({
        kind: "main-advanced",
        revision: observedMain,
        observedAt: DateTime.formatIso(yield* DateTime.now),
      });

      // Reconnect the peer. If paused before cut, mark it inUse so coordinator downloads only.
      hostConnections.set(scenario.disconnectAfterAuthorization, "unmetered");
      if (input.pauseBeforeCut !== undefined) {
        hostInUse.set(input.pauseBeforeCut, true);
      }
      yield* coordinator.reconcile;
      yield* coordinator.reconcile;

      if (input.pauseBeforeCut !== undefined) {
        const pausedTiming = hostTimings.get(input.pauseBeforeCut)!;
        if (pausedTiming.downtime.status !== "measured") {
          pausedTiming.downtime = { status: "unknown", reason: "paused-before-cut" };
        }
        if (pausedTiming.lastAgentRecovery.status !== "measured") {
          pausedTiming.lastAgentRecovery = { status: "unknown", reason: "paused-before-cut" };
        }
      }

      const history = yield* coordinator.history;
      return { attempt, history };
    }),
  ).pipe(Effect.provide(nodeLayer));

  const { attempt, history } = await Effect.runPromise(coordinatorProgram);
  const latestAttempt = history.find((entry) => entry.updateId === attempt.updateId) ?? attempt;

  const hostReports: Array<RehearsalHostReport> = [];
  for (const host of scenario.hosts) {
    const coordinatorHost = latestAttempt.hosts.find(
      (entry) => entry.environmentId === host.environmentId,
    );
    const installedRevision = await readSelectedRevisionFile(
      host.baseDir,
      previousRevisions.get(host.environmentId) ?? "",
    );
    const databases = databasesByHost.get(host.environmentId)!;
    const dataAfter = readDatabaseRows(databases);
    const installation: RehearsalHostReport["installation"] =
      coordinatorHost?.status === "committed"
        ? "committed"
        : coordinatorHost?.status === "rolled-back"
          ? "rolled-back"
          : coordinatorHost?.status === "cancelled"
            ? "cancelled"
            : "pending";
    const failure = hostFailure.get(host.environmentId);
    const trialRevision = hostTrialRevision.get(host.environmentId);
    const origInv = hostOriginalInventory.get(host.environmentId);
    const recTurns = hostRecoveredTurns.get(host.environmentId);

    hostReports.push({
      role: host.role,
      environmentId: host.environmentId,
      baseDir: host.baseDir,
      previousRevision: previousRevisions.get(host.environmentId)!,
      ...(trialRevision === undefined ? {} : { trialRevision }),
      installedRevision,
      installation,
      ...(failure === undefined ? {} : { failure }),
      recoveryInterruptions: hostRecoveryInterruptions.get(host.environmentId) ?? 0,
      committedDataBefore: committedDataBefore.get(host.environmentId)!,
      committedDataAfter: dataAfter,
      ...(origInv === undefined ? {} : { originalInventory: origInv }),
      ...(recTurns === undefined ? {} : { recoveredTurns: recTurns }),
    });
  }

  const timing: RehearsalTimingReport = {
    source: "simulated-rehearsal",
    preparation: preparationInterval,
    hosts: Object.fromEntries(
      [...hostTimings.entries()].map(([envId, entry]) => [envId, { ...entry }]),
    ),
    targets: {
      normalDowntimeMs: { ...NORMAL_DOWNTIME_TARGET_MS },
      preCutBlockerWaitMs: 300_000,
    },
    historicalReferenceMeasurements: {
      note: "Historical baseline measurements from actualizacion-estable.md; not observed in this synthetic run.",
      vigiliaMedianBuildMs: 131_000,
      vigiliaServerMedianBuildMs: 43_000,
      laptopUncompressedTransferMs: 23_900,
      laptopAppReadyToBackendReadyMedianMs: 10_300,
    },
    pendingObservations: [
      "real-packaged-preparation",
      "real-packaged-transfer",
      "real-packaged-downtime",
      "real-packaged-last-agent-recovery",
      "real-browser-document-reload",
      "real-codex-provider-probe",
      "real-claude-provider-probe",
    ],
  };

  const journal: PersistedRehearsalJournal = {
    version: 1,
    root: realRoot,
    runKind: "synthetic-rehearsal",
    updateId: latestAttempt.updateId,
    authorizedRevision: latestAttempt.revision,
    authorizationCount: history.length,
    scenario,
    coordinatorStateDir,
    ...(input.pauseBeforeCut === undefined ? {} : { pauseBeforeCut: input.pauseBeforeCut }),
    checkpoints,
    hosts: hostReports,
    ...(Object.keys(pendingOrchestration).length === 0 ? {} : { pendingOrchestration }),
    ...(providerRehearsal === undefined ? {} : { providerRehearsal }),
    timing,
    browserReload: {
      status: "pending",
      requiredChecks: [...BROWSER_RELOAD_REQUIRED_CHECKS],
    },
  };
  await writeJournal(journal);
  return buildReport(journal);
}

/**
 * Re-opens the durable coordinator state in a separate process and cancels pending hosts without
 * rewinding or disturbing already-confirmed hosts or post-confirmation writes.
 */
export async function stopRehearsalRollout(input: {
  readonly root: string;
  readonly updateId: string;
}): Promise<RehearsalReport | RefusalResult> {
  const rootCheck = validateIsolationRoot(input.root);
  if (!rootCheck.ok) return rootCheck.refusal;
  const realRoot = rootCheck.root;

  const journalRead = await readJournal(realRoot);
  if (!journalRead.ok) return journalRead.refusal;
  const journal = journalRead.journal;
  if (journal === undefined) {
    return refuse("rehearsal-state-missing", "No durable rehearsal state exists in this root.");
  }
  const resumeCheck = validateJournalPathsForResume(realRoot, journal);
  if (!resumeCheck.ok) return resumeCheck.refusal;
  if (journal.updateId !== input.updateId) {
    return refuse(
      "update-id-mismatch",
      `Requested updateId ${input.updateId} does not match durable rehearsal ${journal.updateId}.`,
    );
  }

  if (journal.scenario === undefined) {
    return refuse("rehearsal-state-missing", "Durable rehearsal journal has no scenario.");
  }
  const vigiliaHost = journal.scenario.hosts.find((host) => host.role === "vigilia")!;
  const desktopHost = journal.scenario.hosts.find((host) => host.role === "desktop")!;
  const hostById = new Map(journal.scenario.hosts.map((host) => [host.environmentId, host]));

  const { AuthSessionId, Effect, makeStableUpdateCoordinator, nodeLayer } =
    await loadCoordinatorRuntime(realRoot);

  const coordinatorProgram = Effect.scoped(
    Effect.gen(function* () {
      const coordinator = yield* makeStableUpdateCoordinator({
        stateDirectory: journal.coordinatorStateDir,
        source: REHEARSAL_TRUSTED_SOURCE,
        hosts: { vigilia: vigiliaHost.environmentId, laptop: desktopHost.environmentId },
        readMain: Effect.succeed(journal.scenario!.nextMain.revision),
        build: () => Effect.die(new Error("Unexpected build during stop.")),
        readChecks: (revision) => Effect.succeed({ revision, status: "passed" as const }),
        readHost: (environmentId) =>
          Effect.promise(async () => {
            const host = hostById.get(environmentId)!;
            return {
              installedRevision: await readSelectedRevisionFile(host.baseDir, ""),
              connection: "unmetered" as const,
              work: { unsavedDrafts: [], activeTerminals: [], inUse: false },
            };
          }),
        download: () => Effect.die(new Error("Unexpected download during stop.")),
        handoff: () => Effect.die(new Error("Unexpected handoff during stop.")),
        readInstallation: () => Effect.undefined,
        readPullRequests: () => Effect.succeed({ complete: false, entries: [] }),
        cancelHostCut: () => Effect.void,
      });
      return yield* coordinator.cancel({
        updateId: input.updateId,
        actor: {
          sessionId: AuthSessionId.make("phase-six-rehearsal-operator"),
          clientSurface: "desktop",
        },
      });
    }),
  ).pipe(Effect.provide(nodeLayer));

  let cancelledAttempt;
  try {
    cancelledAttempt = await Effect.runPromise(coordinatorProgram);
  } catch (cause) {
    return refuse("cancel-refused", cause instanceof Error ? cause.message : String(cause));
  }

  const updatedHosts: Array<RehearsalHostReport> = [];
  for (const hostReport of journal.hosts) {
    const coordHost = cancelledAttempt.hosts.find(
      (entry) => entry.environmentId === hostReport.environmentId,
    );
    const databases = defaultDatabasePaths(hostReport.baseDir);
    const installedRevision = await readSelectedRevisionFile(
      hostReport.baseDir,
      hostReport.installedRevision,
    );
    updatedHosts.push({
      ...hostReport,
      installedRevision,
      installation:
        coordHost?.status === "cancelled"
          ? "cancelled"
          : coordHost?.status === "committed"
            ? "committed"
            : coordHost?.status === "rolled-back"
              ? "rolled-back"
              : hostReport.installation,
      committedDataAfter: readDatabaseRows(databases),
    });
  }

  const updatedJournal: PersistedRehearsalJournal = {
    ...journal,
    checkpoints: [
      ...journal.checkpoints,
      {
        kind: "rollout-stopped",
        updateId: input.updateId,
        observedAt: new Date().toISOString(),
      },
    ],
    hosts: updatedHosts,
  };
  await writeJournal(updatedJournal);
  return buildReport(updatedJournal);
}

/**
 * Re-opens a single host's durable Phase 2 + Phase 1 recovery state in a separate process and
 * finishes recovering interrupted turns without rewinding or duplicating post-confirmation writes.
 */
export async function recoverRehearsalHost(input: {
  readonly root: string;
  readonly updateId: string;
  readonly hostId: string;
}): Promise<RehearsalReport | RefusalResult> {
  const rootCheck = validateIsolationRoot(input.root);
  if (!rootCheck.ok) return rootCheck.refusal;
  const realRoot = rootCheck.root;

  const journalRead = await readJournal(realRoot);
  if (!journalRead.ok) return journalRead.refusal;
  const journal = journalRead.journal;
  if (journal === undefined) {
    return refuse("rehearsal-state-missing", "No durable rehearsal state exists in this root.");
  }
  const resumeCheck = validateJournalPathsForResume(realRoot, journal);
  if (!resumeCheck.ok) return resumeCheck.refusal;
  if (journal.updateId !== input.updateId) {
    return refuse(
      "update-id-mismatch",
      `Requested updateId ${input.updateId} does not match durable rehearsal ${journal.updateId}.`,
    );
  }
  if (journal.scenario === undefined) {
    return refuse("rehearsal-state-missing", "Durable rehearsal journal has no scenario.");
  }
  const hostConfig = journal.scenario.hosts.find((host) => host.environmentId === input.hostId);
  if (hostConfig === undefined) {
    return refuse(
      "unknown-host",
      `Host ${input.hostId} does not exist in rehearsal ${journal.updateId}.`,
    );
  }
  const diskEnvId = readHostEnvironmentId(hostConfig.baseDir);
  if (diskEnvId !== hostConfig.environmentId) {
    return refuse(
      "host-identity-mismatch",
      `Host ${hostConfig.environmentId} on-disk environment-id (${diskEnvId ?? "missing"}) does not match.`,
    );
  }

  const prepared = journal.pendingOrchestration?.[hostConfig.environmentId];
  if (prepared === undefined) {
    // P2-2: Repeated recovery after completion is idempotent and leaves journal and timings unchanged.
    const existingHost = journal.hosts.find(
      (entry) => entry.environmentId === hostConfig.environmentId,
    );
    const alreadyRecovered =
      existingHost?.installation === "committed" &&
      journal.checkpoints.some(
        (cp) =>
          cp.kind === "host-recovered" &&
          cp.environmentId === hostConfig.environmentId &&
          cp.updateId === journal.updateId,
      );
    if (alreadyRecovered) {
      return buildReport(journal);
    }
    return refuse(
      "no-pending-recovery",
      `Host ${hostConfig.environmentId} has no pending post-confirmation recovery for ${journal.updateId}.`,
    );
  }

  const databases = defaultDatabasePaths(hostConfig.baseDir);
  const previousTiming = journal.timing.hosts[hostConfig.environmentId];
  // P2-1: Keep the original first readiness timestamp (`downtime.finishedAt`) as the start of
  // `lastAgentRecovery` across interruption/resume, and report active retry time separately.
  const firstReadyMs =
    previousTiming?.downtime.status === "measured"
      ? Date.parse(previousTiming.downtime.finishedAt)
      : Date.now();
  const retryStartedMs = Math.max(firstReadyMs, Date.now());
  let completedTurns: ReadonlyArray<RehearsalInventoryTurnRecord> | undefined;
  let completedProviderEvidence: RehearsalProviderEvidence | undefined;

  enableScopedCompileCache(realRoot);
  const { completeOrchestrationRehearsal } = await import("./rehearsalOrchestration.ts");

  const recoveryHost = makeRehearsalInstallerHost({
    host: hostConfig,
    databases,
    failMigration: false,
    onDowntimeStarted: () => {},
    onDowntimeFinished: () => {},
    onRecoverInventory: async () => {
      const completed = await completeOrchestrationRehearsal({
        prepared,
        hostDatabases: databases,
      });
      completedTurns = completed.recoveredTurns;
      completedProviderEvidence = completed.providerRehearsal;
    },
  });

  const outcome = await runHostInstallerAction({
    role: hostConfig.role,
    action: "recover",
    attemptId: journal.updateId,
    hostConfig,
    packageDirectory: journal.scenario.candidate.packages[hostConfig.role],
    databases,
    installerHost: recoveryHost,
  });
  if (outcome.status !== "committed") {
    return refuse(
      "recovery-failed",
      `Recovery on ${hostConfig.environmentId} ended with ${outcome.status} (${outcome.reason ?? "unknown"}).`,
    );
  }

  const recoveryFinishedMs = Math.max(retryStartedMs, firstReadyMs, Date.now());
  const lastAgentRecovery = measureInterval(firstReadyMs, recoveryFinishedMs);
  const activeRetry = measureInterval(retryStartedMs, recoveryFinishedMs);
  const installedRevision = await readSelectedRevisionFile(hostConfig.baseDir, outcome.revision);
  const dataAfter = readDatabaseRows(databases);

  const remainingPending: Record<string, RehearsalPreparedOrchestration> =
    journal.pendingOrchestration === undefined ? {} : { ...journal.pendingOrchestration };
  delete remainingPending[hostConfig.environmentId];

  const updatedHosts = journal.hosts.map((entry) =>
    entry.environmentId !== hostConfig.environmentId
      ? entry
      : {
          ...entry,
          installedRevision,
          installation: "committed" as const,
          committedDataAfter: dataAfter,
          ...(completedTurns === undefined ? {} : { recoveredTurns: completedTurns }),
        },
  );

  const updatedTiming: RehearsalTimingReport = {
    ...journal.timing,
    hosts: {
      ...journal.timing.hosts,
      [hostConfig.environmentId]: {
        transfer: previousTiming?.transfer ?? { status: "unknown", reason: "missing" },
        downtime: previousTiming?.downtime ?? { status: "unknown", reason: "missing" },
        lastAgentRecovery,
        activeRetry,
      },
    },
  };

  // P2-2: Explicitly replace `pendingOrchestration` (removing stale entries when empty).
  const { pendingOrchestration: _previousPending, ...journalWithoutPending } = journal;
  const updatedJournal: PersistedRehearsalJournal = {
    ...journalWithoutPending,
    checkpoints: [
      ...journal.checkpoints,
      {
        kind: "host-recovered",
        environmentId: hostConfig.environmentId,
        updateId: journal.updateId,
        installedRevision,
        observedAt: new Date().toISOString(),
      },
    ],
    hosts: updatedHosts,
    pendingOrchestration: remainingPending,
    ...(completedProviderEvidence === undefined
      ? {}
      : { providerRehearsal: completedProviderEvidence }),
    timing: updatedTiming,
  };
  await writeJournal(updatedJournal);
  return buildReport(updatedJournal);
}

/**
 * Renders the rehearsal and deployment-readiness report, optionally evaluating external
 * `--packaged-evidence`, `--provider-evidence`, and `--browser-reload-evidence` JSON files under
 * strict fail-closed rules. When no prior synthetic `rehearsal.json` journal exists in `--root`,
 * an explicit `--revision <40-char-sha>` allows evaluating real external evidence files directly.
 */
export async function reportRehearsal(input: {
  readonly root: string;
  readonly updateId?: string;
  readonly revision?: string;
  readonly packagedEvidencePath?: string;
  readonly providerEvidencePath?: string;
  readonly browserReloadEvidencePath?: string;
}): Promise<RehearsalReport | RefusalResult> {
  const rootCheck = validateIsolationRoot(input.root);
  if (!rootCheck.ok) return rootCheck.refusal;
  const realRoot = rootCheck.root;

  const journalRead = await readJournal(realRoot);
  if (!journalRead.ok) return journalRead.refusal;
  let journal = journalRead.journal;
  const externalOnly = journal === undefined;
  if (journal !== undefined) {
    const resumeCheck = validateJournalPathsForResume(realRoot, journal);
    if (!resumeCheck.ok) return resumeCheck.refusal;
  }
  if (journal === undefined) {
    if (input.revision === undefined || !isValidRevision(input.revision)) {
      return refuse(
        "rehearsal-state-missing",
        "No durable rehearsal state exists in this root (pass --revision <40-char-sha> to evaluate external evidence files directly).",
      );
    }
    journal = {
      version: 1,
      root: realRoot,
      runKind: "synthetic-rehearsal",
      updateId: `evidence-report:${input.revision.slice(0, 12)}`,
      authorizedRevision: input.revision,
      authorizationCount: 0,
      coordinatorStateDir: NodePath.join(rehearsalStateDir(realRoot), "coordinator"),
      checkpoints: [],
      hosts: [],
      timing: {
        source: "simulated-rehearsal",
        preparation: { status: "unknown", reason: "no-packaged-evidence" },
        hosts: {},
        targets: {
          normalDowntimeMs: { ...NORMAL_DOWNTIME_TARGET_MS },
          preCutBlockerWaitMs: 300_000,
        },
        historicalReferenceMeasurements: {
          note: "Historical baseline measurements from actualizacion-estable.md.",
          vigiliaMedianBuildMs: 131_000,
          vigiliaServerMedianBuildMs: 43_000,
          laptopUncompressedTransferMs: 23_900,
          laptopAppReadyToBackendReadyMedianMs: 10_300,
        },
        pendingObservations: [],
      },
      browserReload: {
        status: "pending",
        requiredChecks: [...BROWSER_RELOAD_REQUIRED_CHECKS],
      },
    };
  } else {
    if (input.updateId !== undefined && journal.updateId !== input.updateId) {
      return refuse(
        "update-id-mismatch",
        `Requested updateId ${input.updateId} does not match durable rehearsal ${journal.updateId}.`,
      );
    }
    if (input.revision !== undefined && journal.authorizedRevision !== input.revision) {
      return refuse(
        "revision-mismatch",
        `Requested revision ${input.revision} does not match durable rehearsal ${journal.authorizedRevision}.`,
      );
    }
  }

  let packagedRaw: unknown;
  if (input.packagedEvidencePath !== undefined) {
    const check = assertPathContainedInRoot(
      realRoot,
      input.packagedEvidencePath,
      "packagedEvidence",
    );
    if (!check.ok) return check.refusal;
    try {
      packagedRaw = JSON.parse(await NodeFSP.readFile(check.resolved, "utf8"));
    } catch (cause) {
      return refuse(
        "invalid-packaged-evidence",
        `Failed to parse packaged evidence: ${cause instanceof Error ? cause.message : String(cause)}`,
      );
    }
  }

  let providersRaw: unknown;
  if (input.providerEvidencePath !== undefined) {
    const check = assertPathContainedInRoot(
      realRoot,
      input.providerEvidencePath,
      "providerEvidence",
    );
    if (!check.ok) return check.refusal;
    try {
      providersRaw = JSON.parse(await NodeFSP.readFile(check.resolved, "utf8"));
    } catch (cause) {
      return refuse(
        "invalid-provider-evidence",
        `Failed to parse provider evidence: ${cause instanceof Error ? cause.message : String(cause)}`,
      );
    }
  }

  let browserReloadRaw: unknown;
  if (input.browserReloadEvidencePath !== undefined) {
    const check = assertPathContainedInRoot(
      realRoot,
      input.browserReloadEvidencePath,
      "browserReloadEvidence",
    );
    if (!check.ok) return check.refusal;
    try {
      browserReloadRaw = JSON.parse(await NodeFSP.readFile(check.resolved, "utf8"));
    } catch (cause) {
      return refuse(
        "invalid-browser-reload-evidence",
        `Failed to parse browser reload evidence: ${cause instanceof Error ? cause.message : String(cause)}`,
      );
    }
  }

  return buildReport(journal, { packagedRaw, providersRaw, browserReloadRaw, externalOnly });
}

export async function verifyPackagedArtifacts(
  input: Parameters<typeof import("./packagedRehearsal.ts").verifyPackagedArtifacts>[0],
) {
  const mod = await import("./packagedRehearsal.ts");
  return mod.verifyPackagedArtifacts(input);
}

export async function runRehearseCli(argv: ReadonlyArray<string>): Promise<{
  readonly exitCode: number;
  readonly payload: unknown;
}> {
  const { positionals, flags } = parseFlagArgs(argv);
  const subcommand = positionals[0];
  const rawRoot = readStringFlag(flags, "root");

  switch (subcommand) {
    case "run": {
      if (rawRoot === undefined) {
        return { exitCode: 1, payload: refuse("invalid-root", "run requires --root <dir>.") };
      }
      const scenarioPath = readStringFlag(flags, "scenario");
      if (scenarioPath === undefined) {
        return {
          exitCode: 1,
          payload: refuse("missing-scenario", "run requires --scenario <path>."),
        };
      }
      const pauseBeforeCut = readStringFlag(flags, "pause-before-cut");
      const result = await runRehearsal({
        root: rawRoot,
        scenarioPath,
        ...(pauseBeforeCut === undefined ? {} : { pauseBeforeCut }),
      });
      return { exitCode: result.status === "ok" ? 0 : 1, payload: result };
    }

    case "stop": {
      if (rawRoot === undefined) {
        return { exitCode: 1, payload: refuse("invalid-root", "stop requires --root <dir>.") };
      }
      const updateId = readStringFlag(flags, "update-id");
      if (updateId === undefined) {
        return {
          exitCode: 1,
          payload: refuse("missing-update-id", "stop requires --update-id <id>."),
        };
      }
      const result = await stopRehearsalRollout({ root: rawRoot, updateId });
      return { exitCode: result.status === "ok" ? 0 : 1, payload: result };
    }

    case "recover": {
      if (rawRoot === undefined) {
        return { exitCode: 1, payload: refuse("invalid-root", "recover requires --root <dir>.") };
      }
      const updateId = readStringFlag(flags, "update-id");
      const hostId = readStringFlag(flags, "host");
      if (updateId === undefined || hostId === undefined) {
        return {
          exitCode: 1,
          payload: refuse(
            "missing-arguments",
            "recover requires --update-id <id> and --host <envId>.",
          ),
        };
      }
      const result = await recoverRehearsalHost({ root: rawRoot, updateId, hostId });
      return { exitCode: result.status === "ok" ? 0 : 1, payload: result };
    }

    case "report": {
      if (rawRoot === undefined) {
        return { exitCode: 1, payload: refuse("invalid-root", "report requires --root <dir>.") };
      }
      const updateId = readStringFlag(flags, "update-id");
      const revision = readStringFlag(flags, "revision");
      const packagedEvidencePath = readStringFlag(flags, "packaged-evidence");
      const providerEvidencePath = readStringFlag(flags, "provider-evidence");
      const browserReloadEvidencePath = readStringFlag(flags, "browser-reload-evidence");
      const result = await reportRehearsal({
        root: rawRoot,
        ...(updateId === undefined ? {} : { updateId }),
        ...(revision === undefined ? {} : { revision }),
        ...(packagedEvidencePath === undefined ? {} : { packagedEvidencePath }),
        ...(providerEvidencePath === undefined ? {} : { providerEvidencePath }),
        ...(browserReloadEvidencePath === undefined ? {} : { browserReloadEvidencePath }),
      });
      return { exitCode: result.status === "ok" ? 0 : 1, payload: result };
    }

    case "verify-packaged": {
      if (rawRoot === undefined) {
        return {
          exitCode: 1,
          payload: refuse("invalid-root", "verify-packaged requires --root <dir>."),
        };
      }
      const planPath = readStringFlag(flags, "plan");
      if (planPath === undefined) {
        return {
          exitCode: 1,
          payload: refuse("missing-plan", "verify-packaged requires --plan <path>."),
        };
      }
      const revision = readStringFlag(flags, "revision");
      const inspectOnly = flags.get("inspect-only") === true;
      const outputPath = readStringFlag(flags, "output");
      const { verifyPackagedArtifacts } = await import("./packagedRehearsal.ts");
      const result = await verifyPackagedArtifacts({
        root: rawRoot,
        planPath,
        ...(revision === undefined ? {} : { revision }),
        ...(inspectOnly ? { inspectOnly: true } : {}),
        ...(outputPath === undefined ? {} : { outputPath }),
      });
      return {
        exitCode: result.status === "ok" || result.status === "passed" ? 0 : 1,
        payload: result,
      };
    }

    case "browser-reload": {
      const mod = await import("./browserReload.ts");
      return mod.runBrowserReloadCli(argv.slice(1));
    }

    case "probe-providers": {
      const mod = await import("./providerProbe.ts");
      return mod.runProviderProbeCli(argv.slice(1));
    }

    default:
      return {
        exitCode: 1,
        payload: refuse(
          "unknown-subcommand",
          `Unknown subcommand "${subcommand ?? ""}". Expected one of: run, stop, recover, report, verify-packaged, browser-reload, probe-providers.`,
        ),
      };
  }
}

if (
  process.argv[1] !== undefined &&
  NodePath.resolve(process.argv[1]) === NodePath.resolve(NodeURL.fileURLToPath(import.meta.url))
) {
  void runRehearseCli(process.argv.slice(2)).then(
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
