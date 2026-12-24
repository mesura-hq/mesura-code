// oxlint-disable effecttsgo/node-builtin-import -- Async git evidence queries, SEA detection, and detached installer path resolution cross the Node host boundary.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeSea from "node:sea";
import * as NodeURL from "node:url";

import { ORCHESTRATION_PROTOCOL_VERSION } from "@t3tools/contracts/environment";
import {
  StableUpdateHostPendingReason,
  type StableUpdateConnectionKind,
  type StableUpdateInstallationOutcome,
  type StableUpdatePeerLiveAttempt,
  type StableUpdatePullRequest,
  type StableUpdatePullRequestInterval,
} from "@t3tools/contracts/stableUpdates";
import type { TerminalSummary } from "@t3tools/contracts/terminal";
import {
  isSameOrLiveDescendantProcess,
  readCurrentProcessIdentity,
  readSelectedRevisionFile,
  readStableUpdateAttemptState,
  stableUpdatePaths,
  verifyStablePackage,
  type StableUpdateHostRole,
  type StableUpdateRefusalReason,
  type StableUpdateWorkState,
  type VerifiedProcessIdentity,
  type VerifiedStablePackage,
} from "@t3tools/shared/stableUpdateInstaller";
import { replaceFileDurably } from "@t3tools/shared/stableUpdateSnapshot";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import { prepareServerStableUpdateCut, sealAndHandoffServerStableUpdate } from "./handoff.ts";
import type {
  StableUpdateAttemptStatus,
  StableUpdateInventory,
  StableUpdateLifecycle,
} from "./inventory.ts";

/**
 * Typed error representing a known pre-cut refusal, Phase 1 blocker, or Phase 1 deferral where
 * NO cut was sealed and NO detached installer took ownership. The coordinator distinguishes this
 * from uncertain post-dispatch failures so 5-minute blocker waits, cancellation, and explicit
 * retry keep working without marking a pre-cut wait as an uncertain handoff.
 */
export class StableUpdatePreCutBlockerError extends Schema.TaggedError<StableUpdatePreCutBlockerError>()(
  "StableUpdatePreCutBlockerError",
  {
    kind: Schema.Literals(["blocked", "deferred", "refused", "preload-damaged"]),
    reason: StableUpdateHostPendingReason,
    message: Schema.String,
  },
) {}

export interface LocalWorkStateSnapshot {
  readonly work: StableUpdateWorkState;
  readonly observedAt: string;
}

/**
 * Combines live server terminal metadata with explicit client draft/use evidence while preserving
 * the original observation timestamp (`observedAt`). Returns `undefined` when either terminal
 * metadata or client draft/use evidence is absent so preflight fails closed.
 */
export function collectRealLocalWorkSnapshot(input: {
  readonly terminals:
    | ReadonlyArray<Pick<TerminalSummary, "terminalId" | "threadId" | "status">>
    | undefined;
  readonly clientWorkEvidence:
    | {
        readonly unsavedDrafts: ReadonlyArray<string>;
        readonly inUse: boolean;
        readonly reportedAtMs?: number;
        readonly observedAtMs?: number;
      }
    | undefined;
}): LocalWorkStateSnapshot | undefined {
  if (input.terminals === undefined || input.clientWorkEvidence === undefined) {
    return undefined;
  }
  const activeTerminals = input.terminals
    .filter((terminal) => terminal.status === "running")
    .map((terminal) => `${terminal.threadId}:${terminal.terminalId}`);
  const observedAtMs =
    input.clientWorkEvidence.observedAtMs ?? input.clientWorkEvidence.reportedAtMs;
  const observedAt =
    observedAtMs !== undefined && Number.isFinite(observedAtMs)
      ? DateTime.formatIso(DateTime.makeUnsafe(observedAtMs))
      : // oxlint-disable-next-line effecttsgo/global-date -- Fallback only when caller supplies synthetic evidence without reportedAtMs.
        new Date().toISOString();
  return {
    work: {
      unsavedDrafts: [...input.clientWorkEvidence.unsavedDrafts],
      activeTerminals,
      inUse: input.clientWorkEvidence.inUse,
    },
    observedAt,
  };
}

export function collectRealLocalWorkState(input: {
  readonly terminals:
    | ReadonlyArray<Pick<TerminalSummary, "terminalId" | "threadId" | "status">>
    | undefined;
  readonly clientWorkEvidence:
    | {
        readonly unsavedDrafts: ReadonlyArray<string>;
        readonly inUse: boolean;
        readonly reportedAtMs?: number;
        readonly observedAtMs?: number;
      }
    | undefined;
}): StableUpdateWorkState | undefined {
  return collectRealLocalWorkSnapshot(input)?.work;
}

const REVISION_PATTERN = /^[0-9a-f]{40}$/;
const ZERO_REVISION = "0".repeat(40);

const VALID_ATTEMPT_STATUSES = new Set<StableUpdateAttemptStatus>([
  "draining",
  "deferred",
  "cancelled",
  "cut",
  "recovering",
]);

const VALID_TURN_OUTCOMES = new Set(["pending", "resumed", "completed", "stopped", "skipped"]);

export const DEFAULT_REQUIRED_CI_WORKFLOW_PATH = ".github/workflows/ci.yml" as const;
export const DEFAULT_REQUIRED_CI_WORKFLOW_FILE = "ci.yml" as const;
export const DEFAULT_REQUIRED_CI_BRANCH = "main" as const;
export const DEFAULT_REQUIRED_CI_EVENT = "push" as const;
export const DEFAULT_REQUIRED_CI_CHECKS: ReadonlyArray<string> = ["Check"];

export interface StableUpdateCheckEvidence {
  readonly revision: string;
  readonly status: "passed" | "failed";
}

export interface StableUpdateHostObservation {
  readonly installedRevision: string;
  readonly installedPackageId?: string;
  readonly installedManifestSha256?: string;
  readonly orchestrationProtocolVersion?: number;
  readonly supportedProtocolVersions?: ReadonlyArray<number>;
  readonly connection: StableUpdateConnectionKind;
  readonly work: StableUpdateWorkState | undefined;
  readonly activeAttempt?: StableUpdatePeerLiveAttempt;
}

export interface StableUpdateInstallerRequest {
  readonly environmentId: string;
  readonly updateId: string;
  readonly revision: string;
  readonly packageId: string;
  readonly expectedManifestSha256?: string;
  readonly packageDirectory: string;
  readonly allowRestartAfterDeferral?: boolean;
}

export interface StableUpdateInstallerReceipt {
  readonly requestedRevision: string;
  readonly installedRevision: string;
  readonly installation: StableUpdateInstallationOutcome;
  readonly startedAt?: string;
  readonly finishedAt: string;
  readonly readyAt?: string | null;
  readonly inventory: StableUpdateInventory;
}

export type HostAttemptJournalState = "not-received" | "in-progress" | "terminal";

export function isValidRevision(value: unknown): value is string {
  return typeof value === "string" && REVISION_PATTERN.test(value) && value !== ZERO_REVISION;
}

export function normalizeSourceOrigin(value: string): string {
  const trimmed = value.trim();
  const sshMatch = /^git@([^:]+):(.+?)(?:\.git)?\/?$/u.exec(trimmed);
  if (sshMatch !== null) {
    return `https://${sshMatch[1]}/${sshMatch[2]}`.replace(/\/+$/u, "");
  }
  return trimmed.replace(/\.git$/u, "").replace(/\/+$/u, "");
}

export function isTrustedSourceOrigin(candidate: string, trusted: string): boolean {
  const normalizedCandidate = normalizeSourceOrigin(candidate);
  const normalizedTrusted = normalizeSourceOrigin(trusted);
  return normalizedTrusted.length > 0 && normalizedCandidate === normalizedTrusted;
}

export function parseRepositorySlug(sourceOrigin: string):
  | {
      readonly host: string;
      readonly owner: string;
      readonly repo: string;
    }
  | undefined {
  const normalized = normalizeSourceOrigin(sourceOrigin);
  const parsed = URL.parse(normalized);
  if (parsed === null || (parsed.protocol !== "https:" && parsed.protocol !== "http:")) {
    return undefined;
  }
  const segments = parsed.pathname
    .split("/")
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0);
  if (segments.length !== 2) return undefined;
  return {
    host: parsed.hostname.toLowerCase(),
    owner: segments[0]!,
    repo: segments[1]!,
  };
}

export function validateChecksEvidence(
  checks: StableUpdateCheckEvidence | undefined,
  expectedRevision: string,
):
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string; readonly message: string } {
  if (checks === undefined) {
    return {
      ok: false,
      reason: "checks-missing",
      message: `Required checks are missing for revision ${expectedRevision}.`,
    };
  }
  if (!isValidRevision(checks.revision) || checks.revision !== expectedRevision) {
    return {
      ok: false,
      reason: "checks-revision-mismatch",
      message: `Required checks belong to ${checks.revision}, not ${expectedRevision}.`,
    };
  }
  if (checks.status !== "passed") {
    return {
      ok: false,
      reason: "checks-failed",
      message: `Required checks did not pass for revision ${expectedRevision}.`,
    };
  }
  return { ok: true };
}

const GitHubWorkflowRunSchema = Schema.Struct({
  id: Schema.Number,
  name: Schema.optional(Schema.NullOr(Schema.String)),
  path: Schema.optional(Schema.NullOr(Schema.String)),
  head_sha: Schema.String,
  head_branch: Schema.optional(Schema.NullOr(Schema.String)),
  event: Schema.optional(Schema.NullOr(Schema.String)),
  status: Schema.String,
  conclusion: Schema.NullOr(Schema.String),
  html_url: Schema.optional(Schema.NullOr(Schema.String)),
  updated_at: Schema.optional(Schema.NullOr(Schema.String)),
  created_at: Schema.optional(Schema.NullOr(Schema.String)),
});

const GitHubWorkflowRunsResponseSchema = Schema.Struct({
  total_count: Schema.Int,
  workflow_runs: Schema.Array(GitHubWorkflowRunSchema),
});

const GitHubWorkflowJobSchema = Schema.Struct({
  id: Schema.Number,
  run_id: Schema.Number,
  name: Schema.String,
  head_sha: Schema.String,
  status: Schema.String,
  conclusion: Schema.NullOr(Schema.String),
  html_url: Schema.optional(Schema.NullOr(Schema.String)),
  completed_at: Schema.optional(Schema.NullOr(Schema.String)),
});

const GitHubWorkflowJobsResponseSchema = Schema.Struct({
  total_count: Schema.Int,
  jobs: Schema.Array(GitHubWorkflowJobSchema),
});

const decodeGitHubWorkflowRuns = Schema.decodeUnknownEffect(GitHubWorkflowRunsResponseSchema);
const decodeGitHubWorkflowJobs = Schema.decodeUnknownEffect(GitHubWorkflowJobsResponseSchema);

const MAX_FORGE_PAGES = 5;

function matchesExpectedRepoPath(
  htmlUrl: string | null | undefined,
  expectedSlug: string,
): boolean {
  if (typeof htmlUrl !== "string" || htmlUrl.trim().length === 0) return false;
  const parsed = URL.parse(htmlUrl);
  return parsed !== null && parsed.pathname.toLowerCase().startsWith(expectedSlug);
}

function matchesExpectedWorkflowPath(
  observedPath: string | null | undefined,
  expectedWorkflowPath: string,
): boolean {
  if (typeof observedPath !== "string") return false;
  const normalized = observedPath.trim().replace(/^\/+/u, "");
  return normalized === expectedWorkflowPath;
}

/**
 * Evaluates GitHub Actions workflow runs and their exact aggregate job(s) against the trusted
 * repository, `main` `push` workflow path (`.github/workflows/ci.yml`), and pinned commit SHA.
 * Same-name jobs from other workflows, PR events, forks, or non-matching run IDs are ignored.
 */
export function evaluateAuthoritativeWorkflowChecks(input: {
  readonly expectedRevision: string;
  readonly expectedOwner: string;
  readonly expectedRepo: string;
  readonly expectedWorkflowPath?: string;
  readonly expectedBranch?: string;
  readonly expectedEvent?: string;
  readonly requiredChecks?: ReadonlyArray<string>;
  readonly workflowRun: typeof GitHubWorkflowRunSchema.Type | undefined;
  readonly totalJobCount: number;
  readonly jobs: ReadonlyArray<typeof GitHubWorkflowJobSchema.Type>;
}): StableUpdateCheckEvidence | undefined {
  if (!isValidRevision(input.expectedRevision)) return undefined;
  const requiredChecks = input.requiredChecks ?? DEFAULT_REQUIRED_CI_CHECKS;
  if (requiredChecks.length === 0) return undefined;
  const run = input.workflowRun;
  if (run === undefined) return undefined;

  const expectedWorkflowPath = input.expectedWorkflowPath ?? DEFAULT_REQUIRED_CI_WORKFLOW_PATH;
  const expectedBranch = input.expectedBranch ?? DEFAULT_REQUIRED_CI_BRANCH;
  const expectedEvent = input.expectedEvent ?? DEFAULT_REQUIRED_CI_EVENT;
  const expectedSlug = `/${input.expectedOwner.toLowerCase()}/${input.expectedRepo.toLowerCase()}/`;

  if (
    run.head_sha !== input.expectedRevision ||
    run.head_branch !== expectedBranch ||
    run.event !== expectedEvent ||
    !matchesExpectedWorkflowPath(run.path, expectedWorkflowPath) ||
    !matchesExpectedRepoPath(run.html_url, expectedSlug)
  ) {
    return undefined;
  }

  // An in-progress or queued workflow run cannot prove checks passed.
  if (run.status !== "completed") {
    return undefined;
  }

  if (input.totalJobCount <= 0 || input.jobs.length < input.totalJobCount) {
    return undefined;
  }

  const runJobs = input.jobs.filter(
    (job) =>
      job.run_id === run.id &&
      job.head_sha === input.expectedRevision &&
      matchesExpectedRepoPath(job.html_url, expectedSlug),
  );
  if (runJobs.length === 0) return undefined;

  let anyFailed = run.conclusion !== "success";
  for (const requiredName of requiredChecks) {
    const matching = runJobs.filter((job) => job.name === requiredName);
    if (matching.length === 0) {
      return undefined;
    }
    if (matching.some((job) => job.status !== "completed")) {
      return undefined;
    }
    const latest = [...matching].sort((left, right) => {
      const leftTime = left.completed_at ? Date.parse(left.completed_at) : 0;
      const rightTime = right.completed_at ? Date.parse(right.completed_at) : 0;
      if (leftTime !== rightTime) return rightTime - leftTime;
      return right.id - left.id;
    })[0];
    if (latest === undefined || latest.conclusion !== "success") {
      anyFailed = true;
    }
  }

  return {
    revision: input.expectedRevision,
    status: anyFailed ? "failed" : "passed",
  };
}

/**
 * Reads `.github/workflows/ci.yml` runs on `main` `push` for the pinned SHA and verifies the
 * required aggregate job (`Check`). Fails closed on transport errors, non-200, or wrong workflow.
 */
export const readAuthoritativeCheckEvidence = Effect.fn(
  "StableUpdates.distribution.readAuthoritativeChecks",
)(function* (input: {
  readonly httpClient: HttpClient.HttpClient;
  readonly trustedSource: string;
  readonly revision: string;
  readonly workflowFile?: string;
  readonly workflowPath?: string;
  readonly branch?: string;
  readonly event?: string;
  readonly requiredChecks?: ReadonlyArray<string>;
  readonly apiBaseUrl?: string;
  readonly authToken?: string;
}): Effect.fn.Return<StableUpdateCheckEvidence | undefined> {
  if (!isValidRevision(input.revision)) return undefined;
  const slug = parseRepositorySlug(input.trustedSource);
  if (slug === undefined) return undefined;

  const baseUrl =
    input.apiBaseUrl !== undefined && input.apiBaseUrl.trim().length > 0
      ? input.apiBaseUrl.trim().replace(/\/+$/u, "")
      : slug.host === "github.com"
        ? "https://api.github.com"
        : undefined;
  if (baseUrl === undefined) return undefined;

  const workflowFile = input.workflowFile ?? DEFAULT_REQUIRED_CI_WORKFLOW_FILE;
  const workflowPath = input.workflowPath ?? DEFAULT_REQUIRED_CI_WORKFLOW_PATH;
  const branch = input.branch ?? DEFAULT_REQUIRED_CI_BRANCH;
  const event = input.event ?? DEFAULT_REQUIRED_CI_EVENT;
  const expectedSlug = `/${slug.owner.toLowerCase()}/${slug.repo.toLowerCase()}/`;

  const headers: Record<string, string> = {
    accept: "application/vnd.github+json",
    "user-agent": "mesura-code-stable-coordinator",
  };
  if (input.authToken !== undefined && input.authToken.trim().length > 0) {
    headers.authorization = `Bearer ${input.authToken.trim()}`;
  }

  const allWorkflowRuns: Array<typeof GitHubWorkflowRunSchema.Type> = [];
  let expectedRunTotal = 0;
  for (let page = 1; page <= MAX_FORGE_PAGES; page += 1) {
    const runsUrl = `${baseUrl}/repos/${encodeURIComponent(slug.owner)}/${encodeURIComponent(slug.repo)}/actions/workflows/${encodeURIComponent(workflowFile)}/runs?head_sha=${input.revision}&branch=${encodeURIComponent(branch)}&event=${encodeURIComponent(event)}&per_page=100&page=${page}`;
    const response = yield* input.httpClient
      .execute(HttpClientRequest.get(runsUrl).pipe(HttpClientRequest.setHeaders(headers)))
      .pipe(Effect.option);
    if (response._tag === "None" || response.value.status !== 200) {
      return undefined;
    }
    const rawJson = yield* response.value.json.pipe(Effect.option);
    if (rawJson._tag === "None") return undefined;
    const decoded = yield* decodeGitHubWorkflowRuns(rawJson.value).pipe(Effect.option);
    if (decoded._tag === "None") return undefined;
    expectedRunTotal = decoded.value.total_count;
    allWorkflowRuns.push(...decoded.value.workflow_runs);
    if (allWorkflowRuns.length >= expectedRunTotal || decoded.value.workflow_runs.length === 0) {
      break;
    }
  }
  if (expectedRunTotal <= 0 || allWorkflowRuns.length < expectedRunTotal) {
    return undefined;
  }

  const matchingRuns = allWorkflowRuns.filter(
    (run) =>
      run.head_sha === input.revision &&
      run.head_branch === branch &&
      run.event === event &&
      matchesExpectedWorkflowPath(run.path, workflowPath) &&
      matchesExpectedRepoPath(run.html_url, expectedSlug),
  );
  if (matchingRuns.length === 0) return undefined;
  // If any matching run for this SHA is still running, evidence is incomplete.
  if (matchingRuns.some((run) => run.status !== "completed")) {
    return undefined;
  }

  const latestRun = [...matchingRuns].sort((left, right) => {
    const leftTime = left.updated_at
      ? Date.parse(left.updated_at)
      : left.created_at
        ? Date.parse(left.created_at)
        : 0;
    const rightTime = right.updated_at
      ? Date.parse(right.updated_at)
      : right.created_at
        ? Date.parse(right.created_at)
        : 0;
    if (leftTime !== rightTime) return rightTime - leftTime;
    return right.id - left.id;
  })[0];
  if (latestRun === undefined) return undefined;

  const allJobs: Array<typeof GitHubWorkflowJobSchema.Type> = [];
  let expectedJobTotal = 0;
  for (let page = 1; page <= MAX_FORGE_PAGES; page += 1) {
    const jobsUrl = `${baseUrl}/repos/${encodeURIComponent(slug.owner)}/${encodeURIComponent(slug.repo)}/actions/runs/${encodeURIComponent(String(latestRun.id))}/jobs?per_page=100&page=${page}`;
    const response = yield* input.httpClient
      .execute(HttpClientRequest.get(jobsUrl).pipe(HttpClientRequest.setHeaders(headers)))
      .pipe(Effect.option);
    if (response._tag === "None" || response.value.status !== 200) {
      return undefined;
    }
    const rawJson = yield* response.value.json.pipe(Effect.option);
    if (rawJson._tag === "None") return undefined;
    const decoded = yield* decodeGitHubWorkflowJobs(rawJson.value).pipe(Effect.option);
    if (decoded._tag === "None") return undefined;
    expectedJobTotal = decoded.value.total_count;
    allJobs.push(...decoded.value.jobs);
    if (allJobs.length >= expectedJobTotal || decoded.value.jobs.length === 0) {
      break;
    }
  }

  return evaluateAuthoritativeWorkflowChecks({
    expectedRevision: input.revision,
    expectedOwner: slug.owner,
    expectedRepo: slug.repo,
    expectedWorkflowPath: workflowPath,
    expectedBranch: branch,
    expectedEvent: event,
    ...(input.requiredChecks === undefined ? {} : { requiredChecks: input.requiredChecks }),
    workflowRun: latestRun,
    totalJobCount: expectedJobTotal,
    jobs: allJobs,
  });
});

/**
 * Checks whether cutting `targetRole` to a candidate carrying `candidateProtocolVersions` keeps
 * reconnection working for both active clients and the peer that will remain installed during a
 * split-version rollout. Fails closed when candidate protocol metadata is missing or incompatible.
 */
export function checkCandidateReconnectCompatibility(input: {
  readonly targetRole: StableUpdateHostRole;
  readonly candidateProtocolVersions: ReadonlyArray<number> | undefined;
  readonly localProtocolVersion?: number;
  readonly clientProtocolVersions?: ReadonlyArray<number>;
  readonly peerProtocolVersion?: number;
  readonly peerAlreadyOnCandidate?: boolean;
  readonly peerCapabilitiesCompatible?: boolean;
}): boolean {
  const supported = input.candidateProtocolVersions;
  if (supported === undefined || supported.length === 0) {
    return false;
  }
  const supportedSet = new Set(supported);
  const localProtocol = input.localProtocolVersion ?? ORCHESTRATION_PROTOCOL_VERSION;

  if (input.targetRole === "vigilia") {
    // Active clients connecting to Vigilia require an exact orchestration protocol match.
    const requiredClientVersions =
      input.clientProtocolVersions !== undefined && input.clientProtocolVersions.length > 0
        ? input.clientProtocolVersions
        : [localProtocol];
    for (const clientVersion of requiredClientVersions) {
      if (!supportedSet.has(clientVersion)) {
        return false;
      }
    }
    // If the laptop has not yet committed the candidate, Vigilia must remain compatible with the
    // laptop's running protocol version so the laptop can reconnect and finish its own update.
    if (input.peerAlreadyOnCandidate !== true) {
      const peerVersion = input.peerProtocolVersion ?? localProtocol;
      if (!supportedSet.has(peerVersion)) {
        return false;
      }
    }
    return true;
  }

  // Laptop cut: must support peer link capabilities AND remain compatible with Vigilia's installed
  // protocol version (whether Vigilia is still on its previous version or already on the candidate).
  if (input.peerCapabilitiesCompatible === false) {
    return false;
  }
  const vigiliaProtocol = input.peerProtocolVersion ?? localProtocol;
  return supportedSet.has(vigiliaProtocol);
}

export const verifyHostPackageOnDisk = Effect.fn("StableUpdates.distribution.verifyHostPackage")(
  function* (input: {
    readonly packageDirectory: string;
    readonly role: StableUpdateHostRole;
    readonly platform: string;
    readonly arch: string;
    readonly expectedRevision: string;
    readonly expectedPackageId?: string;
    readonly expectedSha256?: string;
    readonly expectedManifestSha256?: string;
  }): Effect.fn.Return<
    | { readonly ok: true; readonly pkg: VerifiedStablePackage }
    | { readonly ok: false; readonly reason: string; readonly message: string }
  > {
    const verified = yield* Effect.promise(() =>
      verifyStablePackage({
        packageDirectory: input.packageDirectory,
        role: input.role,
        platform: input.platform,
        arch: input.arch,
      }),
    );
    if (!verified.ok) {
      return {
        ok: false,
        reason: verified.reason,
        message: `Package verification failed for ${input.role}: ${verified.reason}.`,
      };
    }
    if (verified.pkg.revision !== input.expectedRevision) {
      return {
        ok: false,
        reason: "revision-mismatch",
        message: `Package for ${input.role} carries revision ${verified.pkg.revision}, expected ${input.expectedRevision}.`,
      };
    }
    if (
      input.expectedPackageId !== undefined &&
      verified.pkg.packageId !== input.expectedPackageId
    ) {
      return {
        ok: false,
        reason: "package-identity",
        message: `Package id ${verified.pkg.packageId} does not match expected ${input.expectedPackageId}.`,
      };
    }
    if (input.expectedSha256 !== undefined && verified.pkg.sha256 !== input.expectedSha256) {
      return {
        ok: false,
        reason: "package-integrity",
        message: `Package digest for ${input.role} changed since verification.`,
      };
    }
    if (
      input.expectedManifestSha256 !== undefined &&
      verified.pkg.manifestSha256 !== input.expectedManifestSha256
    ) {
      return {
        ok: false,
        reason: "package-integrity",
        message: `Package manifest digest for ${input.role} changed since verification.`,
      };
    }
    return { ok: true, pkg: verified.pkg };
  },
);

export const verifyPreparedRelease = Effect.fn("StableUpdates.distribution.verifyPreparedRelease")(
  function* (input: {
    readonly revision: string;
    readonly trustedSource: string;
    readonly observedSource: string;
    readonly hosts: { readonly vigilia: string; readonly laptop: string };
    readonly packages: Readonly<Record<string, string>>;
    readonly platform: string;
    readonly arch: string;
  }): Effect.fn.Return<
    | {
        readonly ok: true;
        readonly vigilia: VerifiedStablePackage;
        readonly laptop: VerifiedStablePackage;
      }
    | { readonly ok: false; readonly reason: string; readonly message: string }
  > {
    if (!isValidRevision(input.revision)) {
      return {
        ok: false,
        reason: "invalid-revision",
        message: `Revision ${input.revision} is not a 40-character commit SHA.`,
      };
    }
    if (!isTrustedSourceOrigin(input.observedSource, input.trustedSource)) {
      return {
        ok: false,
        reason: "untrusted-source",
        message: `Prepared source ${input.observedSource} does not match trusted origin ${input.trustedSource}.`,
      };
    }
    const vigiliaDir = input.packages[input.hosts.vigilia];
    const laptopDir = input.packages[input.hosts.laptop];
    if (vigiliaDir === undefined || laptopDir === undefined) {
      return {
        ok: false,
        reason: "missing-artifact",
        message: `Prepared build for ${input.revision} is missing host package paths.`,
      };
    }
    const vigiliaVerified = yield* verifyHostPackageOnDisk({
      packageDirectory: vigiliaDir,
      role: "vigilia",
      platform: input.platform,
      arch: input.arch,
      expectedRevision: input.revision,
    });
    if (!vigiliaVerified.ok) return vigiliaVerified;

    const laptopVerified = yield* verifyHostPackageOnDisk({
      packageDirectory: laptopDir,
      role: "desktop",
      platform: input.platform,
      arch: input.arch,
      expectedRevision: input.revision,
    });
    if (!laptopVerified.ok) return laptopVerified;

    return {
      ok: true,
      vigilia: vigiliaVerified.pkg,
      laptop: laptopVerified.pkg,
    };
  },
);

export type HostCutReadiness =
  | { readonly ready: true }
  | {
      readonly ready: false;
      readonly reason: StableUpdateHostPendingReason;
      readonly isBlocker: boolean;
    };

export function evaluateHostCutReadiness(host: StableUpdateHostObservation): HostCutReadiness {
  if (host.connection === "offline") {
    return { ready: false, reason: "offline", isBlocker: false };
  }
  // Missing work evidence must never be treated as idle.
  if (
    host.work === undefined ||
    !Array.isArray(host.work.unsavedDrafts) ||
    !Array.isArray(host.work.activeTerminals) ||
    typeof host.work.inUse !== "boolean"
  ) {
    return { ready: false, reason: "active-use", isBlocker: true };
  }
  if (host.work.unsavedDrafts.length > 0) {
    return { ready: false, reason: "draft", isBlocker: true };
  }
  if (host.work.activeTerminals.length > 0) {
    return { ready: false, reason: "terminal", isBlocker: true };
  }
  if (host.work.inUse) {
    return { ready: false, reason: "active-use", isBlocker: true };
  }
  return { ready: true };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function validateInstallerReceipt(input: {
  readonly receipt: StableUpdateInstallerReceipt;
  readonly expectedEnvironmentId: string;
  readonly expectedUpdateId: string;
  readonly expectedRevision: string;
  readonly expectedPreviousRevision: string;
  readonly expectedPackageId: string;
}): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  const { receipt } = input;
  if (!isRecord(receipt)) {
    return { ok: false, reason: "invalid-receipt-shape" };
  }
  if (receipt.requestedRevision !== input.expectedRevision) {
    return { ok: false, reason: "receipt-requested-revision-mismatch" };
  }
  if (receipt.installation !== "committed" && receipt.installation !== "rolled-back") {
    return { ok: false, reason: "receipt-invalid-installation" };
  }
  if (!isValidRevision(receipt.installedRevision)) {
    return { ok: false, reason: "receipt-invalid-installed-revision" };
  }
  if (
    receipt.installation === "committed" &&
    receipt.installedRevision !== input.expectedRevision
  ) {
    return { ok: false, reason: "receipt-committed-revision-mismatch" };
  }
  if (
    receipt.installation === "rolled-back" &&
    (!isValidRevision(input.expectedPreviousRevision) ||
      receipt.installedRevision !== input.expectedPreviousRevision)
  ) {
    return { ok: false, reason: "receipt-rollback-revision-mismatch" };
  }
  if (typeof receipt.finishedAt !== "string") {
    return { ok: false, reason: "receipt-missing-timestamps" };
  }
  const finishedMs = Date.parse(receipt.finishedAt);
  if (!Number.isFinite(finishedMs)) {
    return { ok: false, reason: "receipt-invalid-timestamps" };
  }
  if (receipt.startedAt !== undefined) {
    if (typeof receipt.startedAt !== "string") {
      return { ok: false, reason: "receipt-invalid-timestamps" };
    }
    const startedMs = Date.parse(receipt.startedAt);
    if (!Number.isFinite(startedMs) || finishedMs < startedMs) {
      return { ok: false, reason: "receipt-invalid-timestamps" };
    }
  }
  const inventory = receipt.inventory;
  if (!isRecord(inventory)) {
    return { ok: false, reason: "receipt-missing-inventory" };
  }
  if (inventory.environmentId !== input.expectedEnvironmentId) {
    return { ok: false, reason: "receipt-environment-mismatch" };
  }
  if (inventory.updateId !== input.expectedUpdateId) {
    return { ok: false, reason: "receipt-update-id-mismatch" };
  }
  if (inventory.packageId !== input.expectedPackageId) {
    return { ok: false, reason: "receipt-package-id-mismatch" };
  }
  if (
    typeof inventory.status !== "string" ||
    !VALID_ATTEMPT_STATUSES.has(inventory.status as StableUpdateAttemptStatus)
  ) {
    return { ok: false, reason: "receipt-invalid-inventory-status" };
  }
  if (!Array.isArray(inventory.blockers) || !Array.isArray(inventory.turns)) {
    return { ok: false, reason: "receipt-invalid-inventory-lists" };
  }
  for (const turn of inventory.turns) {
    if (
      !isRecord(turn) ||
      typeof turn.threadId !== "string" ||
      turn.threadId.trim() === "" ||
      typeof turn.originalRunId !== "string" ||
      turn.originalRunId.trim() === "" ||
      typeof turn.outcome !== "string" ||
      !VALID_TURN_OUTCOMES.has(turn.outcome)
    ) {
      return { ok: false, reason: "receipt-invalid-inventory-turn" };
    }
  }
  return { ok: true };
}

function runGitAsync(
  repoPath: string,
  args: ReadonlyArray<string>,
  timeoutMs = 15_000,
): Promise<string | undefined> {
  return new Promise((resolve) => {
    NodeChildProcess.execFile(
      "git",
      ["-C", repoPath, ...args],
      { encoding: "utf8", timeout: timeoutMs },
      (error, stdout) => {
        if (error !== null) {
          resolve(undefined);
          return;
        }
        resolve(stdout.trim());
      },
    );
  });
}

/**
 * Reads the live trusted `main` commit SHA asynchronously via `git ls-remote` + fetch into
 * `refs/remotes/origin/main` without modifying the working checkout.
 */
export const readTrustedGitMainRevision = Effect.fn("StableUpdates.distribution.readGitMain")(
  function* (
    repoPath: string,
    options?: {
      readonly trustedSource?: string;
      readonly remote?: string;
      readonly branch?: string;
    },
  ): Effect.fn.Return<string | undefined> {
    const remote = options?.remote ?? "origin";
    const branch = options?.branch ?? "main";
    return yield* Effect.promise(async () => {
      const originUrl = await runGitAsync(repoPath, ["remote", "get-url", remote]);
      if (options?.trustedSource !== undefined) {
        if (originUrl === undefined || !isTrustedSourceOrigin(originUrl, options.trustedSource)) {
          return undefined;
        }
      }

      if (originUrl !== undefined) {
        const lsRemote = await runGitAsync(repoPath, [
          "ls-remote",
          "--heads",
          remote,
          `refs/heads/${branch}`,
        ]);
        const remoteSha = lsRemote?.split(/\s+/u)[0]?.trim();
        if (remoteSha !== undefined && isValidRevision(remoteSha)) {
          const hasCommit = await runGitAsync(repoPath, [
            "cat-file",
            "-e",
            `${remoteSha}^{commit}`,
          ]);
          if (hasCommit === undefined) {
            await runGitAsync(
              repoPath,
              [
                "fetch",
                "--no-tags",
                "-q",
                remote,
                `+refs/heads/${branch}:refs/remotes/${remote}/${branch}`,
              ],
              30_000,
            );
          }
          return remoteSha;
        }
        // When a trusted remote is required and live query fails, fail closed instead of reading
        // a potentially stale local branch ref.
        if (options?.trustedSource !== undefined) {
          return undefined;
        }
      }

      const remoteTracking = await runGitAsync(repoPath, [
        "rev-parse",
        "--verify",
        "-q",
        `refs/remotes/${remote}/${branch}^{commit}`,
      ]);
      if (remoteTracking !== undefined && isValidRevision(remoteTracking)) return remoteTracking;

      const localHead = await runGitAsync(repoPath, [
        "rev-parse",
        "--verify",
        "-q",
        `refs/heads/${branch}^{commit}`,
      ]);
      if (localHead !== undefined && isValidRevision(localHead)) return localHead;

      return undefined;
    });
  },
);

const GitHubCommitPullSchema = Schema.Struct({
  number: Schema.Int,
  title: Schema.String,
  html_url: Schema.String,
  merged_at: Schema.optional(Schema.NullOr(Schema.String)),
});
const decodeGitHubCommitPulls = Schema.decodeUnknownEffect(Schema.Array(GitHubCommitPullSchema));

/**
 * Resolves PR associations and verbatim titles for `(fromRevision..toRevision)` via git ancestry
 * and `/commits/{sha}/pulls`. Keeps `complete: false` or `undefined` when unverified.
 */
export const readAuthoritativePullRequestsInterval = Effect.fn(
  "StableUpdates.distribution.readAuthoritativePullRequests",
)(function* (input: {
  readonly httpClient: HttpClient.HttpClient;
  readonly repoPath: string;
  readonly trustedSource: string;
  readonly fromRevision: string;
  readonly toRevision: string;
  readonly apiBaseUrl?: string;
  readonly authToken?: string;
}): Effect.fn.Return<StableUpdatePullRequestInterval | undefined> {
  if (!isValidRevision(input.fromRevision) || !isValidRevision(input.toRevision)) {
    return undefined;
  }
  const slug = parseRepositorySlug(input.trustedSource);
  if (slug === undefined) {
    return undefined;
  }
  if (input.fromRevision === input.toRevision) {
    return { complete: true, entries: [] };
  }
  const baseUrl =
    input.apiBaseUrl !== undefined && input.apiBaseUrl.trim().length > 0
      ? input.apiBaseUrl.trim().replace(/\/+$/u, "")
      : slug.host === "github.com"
        ? "https://api.github.com"
        : undefined;
  if (baseUrl === undefined) {
    return undefined;
  }

  // Verify both commits exist locally and `fromRevision` is an ancestor of `toRevision`.
  const commits = yield* Effect.promise(async (): Promise<ReadonlyArray<string> | undefined> => {
    const ancestor = await runGitAsync(input.repoPath, [
      "merge-base",
      "--is-ancestor",
      input.fromRevision,
      input.toRevision,
    ]);
    if (ancestor === undefined) {
      return undefined;
    }
    const raw = await runGitAsync(input.repoPath, [
      "rev-list",
      "--first-parent",
      "--reverse",
      `${input.fromRevision}..${input.toRevision}`,
    ]);
    if (raw === undefined) return undefined;
    return raw
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter((line) => isValidRevision(line));
  });
  if (commits === undefined) {
    return undefined;
  }

  const headers: Record<string, string> = {
    accept: "application/vnd.github+json",
    "user-agent": "mesura-code-stable-coordinator",
  };
  if (input.authToken !== undefined && input.authToken.trim().length > 0) {
    headers.authorization = `Bearer ${input.authToken.trim()}`;
  }
  const expectedPullPrefix = `/${slug.owner.toLowerCase()}/${slug.repo.toLowerCase()}/pull/`;

  const entries: Array<StableUpdatePullRequest> = [];
  const seen = new Set<number>();
  let allVerified = true;

  for (const commitSha of commits) {
    const url = `${baseUrl}/repos/${encodeURIComponent(slug.owner)}/${encodeURIComponent(slug.repo)}/commits/${commitSha}/pulls?per_page=100`;
    const response = yield* input.httpClient
      .execute(HttpClientRequest.get(url).pipe(HttpClientRequest.setHeaders(headers)))
      .pipe(Effect.option);
    if (response._tag === "None" || response.value.status !== 200) {
      allVerified = false;
      continue;
    }
    const rawJson = yield* response.value.json.pipe(Effect.option);
    if (rawJson._tag === "None") {
      allVerified = false;
      continue;
    }
    const decoded = yield* decodeGitHubCommitPulls(rawJson.value).pipe(Effect.option);
    if (decoded._tag === "None") {
      allVerified = false;
      continue;
    }
    for (const pr of decoded.value) {
      if (!Number.isInteger(pr.number) || pr.number <= 0 || pr.title.trim() === "") {
        continue;
      }
      const parsedUrl = URL.parse(pr.html_url);
      if (parsedUrl === null || !parsedUrl.pathname.toLowerCase().startsWith(expectedPullPrefix)) {
        continue;
      }
      if (!seen.has(pr.number)) {
        seen.add(pr.number);
        entries.push({
          number: pr.number,
          title: pr.title,
          url: pr.html_url,
        });
      }
    }
  }

  return {
    complete: allVerified,
    entries,
  };
});

export interface HostAttemptClaimRecord {
  readonly version: 1;
  readonly updateId: string;
  readonly environmentId: string;
  readonly revision: string;
  readonly packageId: string;
  readonly manifestSha256?: string;
  readonly status: "claimed" | "handed-off";
  readonly owner?: VerifiedProcessIdentity;
  readonly updatedAt: string;
}

function hostAttemptClaimPath(baseDir: string, updateId: string): string {
  const paths = stableUpdatePaths(baseDir);
  return NodePath.join(paths.root, "claims", `${updateId}.json`);
}

export async function readHostAttemptClaim(
  baseDir: string,
  updateId: string,
): Promise<HostAttemptClaimRecord | undefined> {
  try {
    const raw: unknown = JSON.parse(
      await NodeFSP.readFile(hostAttemptClaimPath(baseDir, updateId), "utf8"),
    );
    if (
      isRecord(raw) &&
      raw.version === 1 &&
      raw.updateId === updateId &&
      typeof raw.environmentId === "string" &&
      typeof raw.revision === "string" &&
      typeof raw.packageId === "string" &&
      (raw.status === "claimed" || raw.status === "handed-off") &&
      typeof raw.updatedAt === "string"
    ) {
      return raw as unknown as HostAttemptClaimRecord;
    }
  } catch {
    // Missing or unreadable claim file.
  }
  return undefined;
}

export async function writeHostAttemptClaim(
  baseDir: string,
  claim: HostAttemptClaimRecord,
): Promise<void> {
  await replaceFileDurably(
    hostAttemptClaimPath(baseDir, claim.updateId),
    `${JSON.stringify(claim, null, 2)}\n`,
  );
}

export async function clearHostAttemptClaim(baseDir: string, updateId: string): Promise<void> {
  await NodeFSP.rm(hostAttemptClaimPath(baseDir, updateId), { force: true }).catch(() => undefined);
}

/**
 * Inspects the real local detached installer journal, Phase 1 inventory, and durable receiver
 * claim to classify whether an update handoff has not been received, is currently in progress,
 * or reached a terminal state.
 */
export const inspectLocalHostAttemptState = Effect.fn(
  "StableUpdates.distribution.inspectLocalHostAttemptState",
)(function* (input: {
  readonly baseDir: string;
  readonly environmentId: string;
  readonly updateId: string;
  readonly lifecycle?: StableUpdateLifecycle;
}): Effect.fn.Return<{
  readonly state: HostAttemptJournalState;
  readonly phase?: string;
}> {
  const attempt = yield* Effect.promise(() =>
    readStableUpdateAttemptState(input.baseDir, input.updateId),
  );
  if (attempt !== undefined) {
    if (attempt.phase === "committed" || attempt.phase === "rolled-back") {
      return { state: "terminal" as const, phase: attempt.phase };
    }
    return { state: "in-progress" as const, phase: attempt.phase };
  }
  if (input.lifecycle !== undefined) {
    const inventory = yield* input.lifecycle
      .read({ environmentId: input.environmentId, updateId: input.updateId })
      .pipe(Effect.orElseSucceed(() => undefined));
    if (
      inventory !== undefined &&
      (inventory.status === "cut" || inventory.status === "recovering")
    ) {
      return { state: "in-progress" as const, phase: inventory.status };
    }
  }
  const claim = yield* Effect.promise(() => readHostAttemptClaim(input.baseDir, input.updateId));
  if (claim !== undefined) {
    // If the claim was written by a server process that already exited BEFORE sealing Phase 1 `cut`
    // or starting an installer journal, the cut never happened; clear the stale claim and report
    // `not-received` so the coordinator can safely replay the exact same attempt.
    const ownerAlive =
      claim.owner === undefined ? true : isSameOrLiveDescendantProcess(claim.owner, claim.owner);
    if (ownerAlive) {
      return { state: "in-progress" as const, phase: claim.status };
    }
    yield* Effect.promise(() => clearHostAttemptClaim(input.baseDir, input.updateId));
  }
  return { state: "not-received" as const };
});

/**
 * Reads a real local host installation receipt by combining the Phase 2 detached installer journal
 * with the Phase 1 durable turn inventory. Uses the real cut `startedAt` and `readyAt` timestamps
 * from the installer journal and keeps unknown `startedAt` explicit (`undefined`) rather than
 * fabricating zero downtime from `finishedAt`.
 */
export const readLocalHostInstallationReceipt = Effect.fn(
  "StableUpdates.distribution.readLocalReceipt",
)(function* (input: {
  readonly baseDir: string;
  readonly environmentId: string;
  readonly updateId: string;
  readonly lifecycle: StableUpdateLifecycle;
}): Effect.fn.Return<StableUpdateInstallerReceipt | undefined> {
  const attempt = yield* Effect.promise(() =>
    readStableUpdateAttemptState(input.baseDir, input.updateId),
  );
  if (attempt === undefined) return undefined;
  if (attempt.phase !== "committed" && attempt.phase !== "rolled-back") {
    return undefined;
  }
  const inventory = yield* input.lifecycle
    .read({
      environmentId: input.environmentId,
      updateId: input.updateId,
    })
    .pipe(Effect.orElseSucceed(() => undefined));
  if (inventory === undefined) return undefined;

  const installedRevision =
    attempt.phase === "committed"
      ? attempt.targetRevision
      : attempt.previousRevision ||
        (yield* Effect.promise(() => readSelectedRevisionFile(input.baseDir)));
  const hasVerifiedReadyAt =
    attempt.readyAt !== undefined && Number.isFinite(Date.parse(attempt.readyAt));
  const rawFinishedAt = hasVerifiedReadyAt ? attempt.readyAt! : attempt.updatedAt;
  const finishedMs = Date.parse(rawFinishedAt);
  const rawStartedAt = attempt.startedAt;
  const startedMs = rawStartedAt !== undefined ? Date.parse(rawStartedAt) : Number.NaN;
  const startedAt =
    rawStartedAt !== undefined &&
    Number.isFinite(startedMs) &&
    Number.isFinite(finishedMs) &&
    startedMs <= finishedMs
      ? rawStartedAt
      : undefined;
  return {
    requestedRevision: attempt.targetRevision,
    installedRevision,
    installation: attempt.phase,
    ...(startedAt === undefined ? {} : { startedAt }),
    finishedAt: rawFinishedAt,
    readyAt: hasVerifiedReadyAt ? attempt.readyAt! : null,
    inventory,
  };
});

/**
 * Resolves the detached Vigilia installer command contract through `bin.ts __stable-update`
 * (or the packaged SEA executable's own `__stable-update` entrypoint), never a sibling source
 * `activation.ts`.
 */
export function resolveVigiliaDetachedInstallerSpec(options?: {
  readonly isSea?: boolean;
  readonly execPath?: string;
  readonly moduleUrl?: string;
}): {
  readonly command: string;
  readonly entryPath: string;
  readonly argsPrefix: ReadonlyArray<string>;
} {
  const execPath = options?.execPath ?? process.execPath;
  const isSea = options?.isSea ?? NodeSea.isSea();
  if (isSea) {
    return {
      command: execPath,
      entryPath: "",
      argsPrefix: ["__stable-update"],
    };
  }
  const moduleUrl = options?.moduleUrl ?? import.meta.url;
  const moduleDir = NodePath.dirname(NodeURL.fileURLToPath(moduleUrl));
  const candidates = [
    NodePath.resolve(moduleDir, "..", "bin.mjs"),
    NodePath.resolve(moduleDir, "bin.mjs"),
    NodePath.resolve(moduleDir, "..", "bin.ts"),
  ];
  const binEntry =
    candidates.find((candidate) => NodeFS.existsSync(candidate)) ??
    candidates[candidates.length - 1]!;
  return {
    command: execPath,
    entryPath: "",
    argsPrefix: [binEntry, "__stable-update"],
  };
}

function mapRefusalReasonToPendingReason(
  reason: StableUpdateRefusalReason | string,
): StableUpdateHostPendingReason {
  switch (reason) {
    case "draft":
      return "draft";
    case "terminal":
      return "terminal";
    case "incompatible":
      return "incompatible";
    case "package-identity":
    case "package-integrity":
    case "migration":
    case "disk-space":
      return "verification-failed";
    default:
      return "active-use";
  }
}

/**
 * Runs Phase 1 cut lifecycle and Phase 2 detached Vigilia handoff (`__stable-update`).
 * Fails with `StableUpdatePreCutBlockerError` on pre-cut blockers/deferrals/refusals and treats
 * already-cut attempts idempotently.
 */
export const performLocalVigiliaHandoff = Effect.fn(
  "StableUpdates.distribution.performLocalVigiliaHandoff",
)(function* (input: {
  readonly lifecycle: StableUpdateLifecycle;
  readonly baseDir: string;
  readonly environmentId: string;
  readonly request: StableUpdateInstallerRequest;
  readonly work: StableUpdateWorkState | undefined;
  readonly workObservedAt?: string;
  readonly readFreshWorkState?: Effect.Effect<LocalWorkStateSnapshot | undefined>;
  readonly databasePaths?: ReadonlyArray<string>;
  readonly detachedInstaller?: {
    readonly command?: string;
    readonly entryPath: string;
    readonly argsPrefix?: ReadonlyArray<string>;
    readonly env?: Readonly<NodeJS.ProcessEnv>;
  };
  readonly activeArgs?: ReadonlyArray<string>;
  readonly trialArgs?: ReadonlyArray<string>;
  readonly platform?: string;
  readonly arch?: string;
}) {
  // Idempotent receiver check: never start a second installer if this updateId already cut or finished.
  const existingJournal = yield* inspectLocalHostAttemptState({
    baseDir: input.baseDir,
    environmentId: input.environmentId,
    updateId: input.request.updateId,
    lifecycle: input.lifecycle,
  });
  if (existingJournal.state === "in-progress" || existingJournal.state === "terminal") {
    return { status: "handed-off" as const };
  }

  // Never auto-restart a Phase 1 attempt that already hit its 5-minute deferral unless the user
  // issued an explicit retry.
  const existingPhase1 = yield* input.lifecycle
    .read({ environmentId: input.environmentId, updateId: input.request.updateId })
    .pipe(Effect.orElseSucceed(() => undefined));
  if (existingPhase1?.status === "deferred" && input.request.allowRestartAfterDeferral !== true) {
    return yield* new StableUpdatePreCutBlockerError({
      kind: "deferred",
      reason: "blocker-timeout",
      message: `Vigilia stable update ${input.request.updateId} was already deferred at its 5-minute deadline; awaiting explicit retry.`,
    });
  }

  if (input.work === undefined) {
    return yield* new StableUpdatePreCutBlockerError({
      kind: "blocked",
      reason: "active-use",
      message: "Vigilia local work evidence is missing or stale.",
    });
  }

  const ownerIdentity = readCurrentProcessIdentity();
  const claimNowIso = DateTime.formatIso(yield* DateTime.now);
  yield* Effect.promise(() =>
    writeHostAttemptClaim(input.baseDir, {
      version: 1,
      updateId: input.request.updateId,
      environmentId: input.environmentId,
      revision: input.request.revision,
      packageId: input.request.packageId,
      ...(input.request.expectedManifestSha256 === undefined
        ? {}
        : { manifestSha256: input.request.expectedManifestSha256 }),
      status: "claimed",
      ...(ownerIdentity === undefined ? {} : { owner: ownerIdentity }),
      updatedAt: claimNowIso,
    }),
  );

  const prepared = yield* prepareServerStableUpdateCut({
    lifecycle: input.lifecycle,
    environmentId: input.environmentId,
    attemptId: input.request.updateId,
    role: "vigilia",
    packageDirectory: input.request.packageDirectory,
    expectedPackageId: input.request.packageId,
    ...(input.request.expectedManifestSha256 === undefined
      ? {}
      : { expectedManifestSha256: input.request.expectedManifestSha256 }),
    ...(input.platform === undefined ? {} : { platform: input.platform }),
    ...(input.arch === undefined ? {} : { arch: input.arch }),
  });
  if (prepared.status === "deferred") {
    yield* Effect.promise(() => clearHostAttemptClaim(input.baseDir, input.request.updateId));
    return yield* new StableUpdatePreCutBlockerError({
      kind: "deferred",
      reason: "blocker-timeout",
      message: `Vigilia cut ${input.request.updateId} reached its 5-minute blocker deadline and was deferred.`,
    });
  }
  if (prepared.status === "blocked") {
    yield* Effect.promise(() => clearHostAttemptClaim(input.baseDir, input.request.updateId));
    return yield* new StableUpdatePreCutBlockerError({
      kind: "blocked",
      reason: "active-use",
      message: `Vigilia cut ${input.request.updateId} is waiting on ${prepared.inventory.blockers.length} Phase 1 blocker(s).`,
    });
  }
  if (prepared.status === "refused") {
    yield* Effect.promise(() => clearHostAttemptClaim(input.baseDir, input.request.updateId));
    return yield* new StableUpdatePreCutBlockerError({
      kind: "refused",
      reason: mapRefusalReasonToPendingReason(prepared.reason),
      message: `Vigilia cut ${input.request.updateId} refused before cut (${prepared.reason}).`,
    });
  }

  const defaultPackagedArgs =
    prepared.pkg.entrypoint === "t3" || prepared.pkg.entrypoint === "t3.exe"
      ? (["serve"] as const)
      : undefined;
  const detachedSpec = input.detachedInstaller ?? resolveVigiliaDetachedInstallerSpec();

  const handoffResult = yield* sealAndHandoffServerStableUpdate({
    lifecycle: input.lifecycle,
    environmentId: input.environmentId,
    attemptId: input.request.updateId,
    role: "vigilia",
    baseDir: input.baseDir,
    pkg: prepared.pkg,
    ...(input.databasePaths === undefined ? {} : { databasePaths: input.databasePaths }),
    unsavedDrafts: input.work.unsavedDrafts,
    activeTerminals: input.work.activeTerminals,
    inUse: input.work.inUse,
    ...(input.workObservedAt === undefined ? {} : { workObservedAt: input.workObservedAt }),
    ...(input.readFreshWorkState === undefined
      ? {}
      : { readFreshWorkState: input.readFreshWorkState }),
    ...(input.trialArgs !== undefined
      ? { trialArgs: input.trialArgs }
      : defaultPackagedArgs !== undefined
        ? { trialArgs: defaultPackagedArgs }
        : {}),
    ...(input.activeArgs !== undefined
      ? { activeArgs: input.activeArgs }
      : defaultPackagedArgs !== undefined
        ? { activeArgs: defaultPackagedArgs }
        : {}),
    detachedInstaller: detachedSpec,
  });

  if (handoffResult.status === "refused") {
    yield* Effect.promise(() => clearHostAttemptClaim(input.baseDir, input.request.updateId));
    return yield* new StableUpdatePreCutBlockerError({
      kind:
        handoffResult.reason === "draft" ||
        handoffResult.reason === "terminal" ||
        handoffResult.reason === "active-use"
          ? "blocked"
          : "refused",
      reason: mapRefusalReasonToPendingReason(handoffResult.reason),
      message: `Vigilia pre-cut handoff refused (${handoffResult.reason}).`,
    });
  }

  const handedOffNowIso = DateTime.formatIso(yield* DateTime.now);
  yield* Effect.promise(() =>
    writeHostAttemptClaim(input.baseDir, {
      version: 1,
      updateId: input.request.updateId,
      environmentId: input.environmentId,
      revision: input.request.revision,
      packageId: input.request.packageId,
      manifestSha256: prepared.pkg.manifestSha256,
      status: "handed-off",
      ...(ownerIdentity === undefined ? {} : { owner: ownerIdentity }),
      updatedAt: handedOffNowIso,
    }),
  );

  return handoffResult;
});
