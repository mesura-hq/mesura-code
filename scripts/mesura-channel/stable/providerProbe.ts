// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- Explicitly opt-in isolated Codex/Claude probe CLI runs outside CI and default tests.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { replaceFileDurably } from "../../../packages/shared/src/stableUpdateSnapshot.ts";
import { computeCheckoutSourceIdentity, type CheckoutSourceIdentity } from "./buildProvenance.ts";
import {
  assertPathContainedInRoot,
  isValidRevision,
  parseFlagArgs,
  readStringFlag,
  validateIsolationRoot,
  type RefusalResult,
} from "./isolation.ts";

export type RealProbeProvider = "codex" | "claude";
export type ScriptedProbeScenario =
  | "pass-all"
  | "missing-activity"
  | "stop-lost"
  | "stop-raced-completion"
  | "child-stop-lost"
  | "delegated-stop-effect-failed"
  | "child-completed-before-stop"
  | "auto-approve"
  | "wrong-blocker-not-approval"
  | "duplicate-queue"
  | "queued-no-provider-delivery"
  | "delegation-missing"
  | "process-exit-unconfirmed";

const VALID_SCRIPTED_SCENARIOS = new Set<ScriptedProbeScenario>([
  "pass-all",
  "missing-activity",
  "stop-lost",
  "stop-raced-completion",
  "child-stop-lost",
  "delegated-stop-effect-failed",
  "child-completed-before-stop",
  "auto-approve",
  "wrong-blocker-not-approval",
  "duplicate-queue",
  "queued-no-provider-delivery",
  "delegation-missing",
  "process-exit-unconfirmed",
]);

export interface RealProviderProbeChecks {
  readonly reattachment: {
    readonly ok: boolean;
    readonly threadId: string;
    readonly originalRunId: string;
    readonly continuationRunId: string;
    readonly accepted: boolean;
    readonly activityObserved: boolean;
    readonly processExitVerified?: boolean;
  };
  readonly stopControl: {
    readonly ok: boolean;
    readonly stopConfirmed: boolean;
    readonly outcome: string;
    readonly parentStopCommandId?: string;
    readonly parentInterruptEffectStatus?: string;
    readonly delegatedStopEffectStatus?: string;
    readonly childStateBeforeStop?: "active" | "completed-before-stop" | "other";
    readonly childStopConfirmed?: boolean;
    readonly childStopOutcome?: string;
  };
  readonly delegation: {
    readonly ok: boolean;
    readonly parentThreadId: string;
    readonly childThreadId: string;
    readonly originalRunId?: string;
    readonly continuationRunId: string;
    readonly accepted: boolean;
    readonly activityObserved: boolean;
  };
  readonly queuedMessage: {
    readonly ok: boolean;
    readonly messageId: string;
    readonly acceptedCount: number;
    readonly deliveryCount: number;
  };
  readonly pendingApproval: {
    readonly ok: boolean;
    readonly requestId: string;
    readonly outcome: string;
    readonly responseCount: number;
    readonly cutBlocked: boolean;
  };
}

export interface ProviderProbeObservation {
  readonly status: "blocked" | "failed" | "passed";
  readonly mode: "real-provider" | "scripted-probe";
  readonly synthetic: boolean;
  readonly provider: RealProbeProvider;
  readonly model?: string;
  readonly revision: string;
  readonly observedAt: string;
  readonly isolatedProjectDir: string;
  readonly provenance?: {
    readonly sourceIdentity: CheckoutSourceIdentity;
  };
  readonly reason?: string;
  readonly checks?: RealProviderProbeChecks;
}

export interface ProviderProbeReport {
  readonly status: "ok" | "blocked" | "failed";
  readonly mode: "real-provider" | "scripted-probe";
  readonly synthetic: boolean;
  readonly observedAt: string;
  readonly revision: string;
  readonly root: string;
  readonly provenance?: {
    readonly sourceIdentity: CheckoutSourceIdentity;
  };
  readonly codex?: ProviderProbeObservation;
  readonly claude?: ProviderProbeObservation;
}

interface ProbeRunnerModule {
  readonly runStableUpdateProviderProbe: (request: {
    readonly provider: RealProbeProvider;
    readonly revision: string;
    readonly isolatedRoot: string;
    readonly mode: "real-provider" | "scripted-probe";
    readonly confirmRealProvider?: boolean;
    readonly scriptedScenario?: ScriptedProbeScenario;
    readonly model?: string;
    readonly timeoutMs?: number;
  }) => Promise<ProviderProbeObservation>;
}

// Dynamic runtime URL keeps `scripts/tsconfig.json` isolated from `apps/server/src/orchestration-v2/*`
// while running the exact server Phase 1 lifecycle and real Codex/Claude adapters in-process.
const PROBE_RUNNER_MODULE_URL = new URL(
  "../../../apps/server/src/orchestration-v2/testkit/StableUpdateProviderProbe.ts",
  import.meta.url,
).href;

let cachedProbeRunner: Promise<ProbeRunnerModule> | undefined;

function loadProbeRunner(): Promise<ProbeRunnerModule> {
  cachedProbeRunner ??= import(PROBE_RUNNER_MODULE_URL) as Promise<ProbeRunnerModule>;
  return cachedProbeRunner;
}

function refuse(reason: string, message: string): RefusalResult {
  return { status: "refused", reason, message };
}

function checkProviderCliAvailable(provider: RealProbeProvider): {
  readonly available: boolean;
  readonly version?: string;
} {
  const probe = NodeChildProcess.spawnSync(provider, ["--version"], {
    encoding: "utf8",
    timeout: 5_000,
    killSignal: "SIGKILL",
  });
  if (probe.error !== undefined || probe.status !== 0) {
    return { available: false };
  }
  return { available: true, version: probe.stdout.trim() || "detected" };
}

function parseProviderSelection(
  providerFlag: string | undefined,
  providersFlag: string | undefined,
): ReadonlyArray<RealProbeProvider> | undefined {
  const raw = providerFlag ?? providersFlag;
  if (raw === undefined) return undefined;
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === "both") return ["codex", "claude"];
  if (trimmed === "codex") return ["codex"];
  if (trimmed === "claude") return ["claude"];
  const parts = trimmed
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (parts.length === 0) return undefined;
  const out: Array<RealProbeProvider> = [];
  for (const part of parts) {
    if (part !== "codex" && part !== "claude") return undefined;
    if (!out.includes(part)) out.push(part);
  }
  return out;
}

/**
 * Runs the bounded isolated Codex/Claude probe driver against the real Phase 1 lifecycle.
 * Real mode requires `--confirm-real-provider` outside CI/Vitest; scripted mode always marks
 * `synthetic: true` and is rejected by `rehearse report`.
 */
export async function runProviderProbes(input: {
  readonly root: string;
  readonly provider: RealProbeProvider | "both" | ReadonlyArray<RealProbeProvider>;
  readonly revision: string;
  readonly confirmRealProvider: boolean;
  readonly scriptedScenario?: ScriptedProbeScenario;
  readonly codexModel?: string;
  readonly claudeModel?: string;
  readonly sourceRepoDir?: string;
  readonly candidatePathsFile?: string;
  readonly outputPath?: string;
  readonly timeoutMs?: number;
}): Promise<ProviderProbeReport | RefusalResult> {
  const isScripted = input.scriptedScenario !== undefined;
  if (isScripted && !VALID_SCRIPTED_SCENARIOS.has(input.scriptedScenario)) {
    return refuse(
      "invalid-scripted-scenario",
      `Unsupported --scripted-scenario ${String(input.scriptedScenario)}.`,
    );
  }

  if (!isScripted) {
    if (process.env.CI === "true" || process.env.VITEST === "true") {
      return refuse(
        "ci-and-test-execution-forbidden",
        "Real Codex and Claude probes are forbidden under CI or automated test runs.",
      );
    }
    if (!input.confirmRealProvider) {
      return refuse(
        "explicit-opt-in-required",
        "Real provider probes require explicit --confirm-real-provider opt-in.",
      );
    }
  }

  const rootCheck = validateIsolationRoot(input.root);
  if (!rootCheck.ok) return rootCheck.refusal;
  const realRoot = rootCheck.root;

  if (!isValidRevision(input.revision)) {
    return refuse("invalid-revision", "probe-providers requires a valid 40-char hex --revision.");
  }

  // P1-6: Record and verify the checkout source identity actually executing the provider probe.
  const sourceCheck = computeCheckoutSourceIdentity({
    expectedRevision: input.revision,
    ...(input.sourceRepoDir === undefined ? {} : { repoRoot: input.sourceRepoDir }),
    ...(input.candidatePathsFile === undefined
      ? {}
      : { candidatePathsFile: input.candidatePathsFile }),
  });
  if (!isScripted) {
    if (!sourceCheck.ok) {
      return refuse(sourceCheck.reason, sourceCheck.message);
    }
    if (!sourceCheck.identity.matched) {
      return refuse(
        "source-revision-mismatch",
        `Checkout at ${sourceCheck.identity.repoRoot} (workingTree=${sourceCheck.identity.workingTreeSha}, head=${sourceCheck.identity.headCommitSha}, dirty=${String(sourceCheck.identity.dirty)}) does not match requested --revision ${input.revision}.`,
      );
    }
  }
  const provenance = sourceCheck.ok ? { sourceIdentity: sourceCheck.identity } : undefined;

  let resolvedOutput: string | undefined;
  if (input.outputPath !== undefined) {
    const outCheck = assertPathContainedInRoot(realRoot, input.outputPath, "output");
    if (!outCheck.ok) return outCheck.refusal;
    resolvedOutput = outCheck.resolved;
  }

  const providers: ReadonlyArray<RealProbeProvider> = Array.isArray(input.provider)
    ? input.provider
    : input.provider === "both"
      ? ["codex", "claude"]
      : [input.provider];
  const timeoutMs = input.timeoutMs ?? 120_000;
  const runner = await loadProbeRunner();

  let codex: ProviderProbeObservation | undefined;
  let claude: ProviderProbeObservation | undefined;

  for (const provider of providers) {
    let observation: ProviderProbeObservation;
    if (!isScripted && !checkProviderCliAvailable(provider).available) {
      observation = {
        status: "blocked",
        mode: "real-provider",
        synthetic: false,
        provider,
        revision: input.revision,
        observedAt: new Date().toISOString(),
        isolatedProjectDir: "",
        reason: `provider-cli-unavailable:${provider}`,
      };
    } else {
      const model = provider === "codex" ? input.codexModel : input.claudeModel;
      observation = await runner.runStableUpdateProviderProbe({
        provider,
        revision: input.revision,
        isolatedRoot: realRoot,
        mode: isScripted ? "scripted-probe" : "real-provider",
        confirmRealProvider: !isScripted && input.confirmRealProvider,
        ...(input.scriptedScenario === undefined
          ? {}
          : { scriptedScenario: input.scriptedScenario }),
        ...(model === undefined ? {} : { model }),
        timeoutMs,
      });
    }
    const enrichedObservation: ProviderProbeObservation =
      provenance === undefined ? observation : { ...observation, provenance };
    if (provider === "codex") codex = enrichedObservation;
    else claude = enrichedObservation;
  }

  const observations = [codex, claude].filter(
    (entry): entry is ProviderProbeObservation => entry !== undefined,
  );
  const overallStatus: ProviderProbeReport["status"] = observations.every(
    (entry) => entry.status === "passed",
  )
    ? "ok"
    : observations.some((entry) => entry.status === "failed")
      ? "failed"
      : "blocked";

  const report: ProviderProbeReport = {
    status: overallStatus,
    mode: isScripted ? "scripted-probe" : "real-provider",
    synthetic: isScripted,
    observedAt: new Date().toISOString(),
    revision: input.revision,
    root: realRoot,
    ...(provenance === undefined ? {} : { provenance }),
    ...(codex === undefined ? {} : { codex }),
    ...(claude === undefined ? {} : { claude }),
  };

  if (resolvedOutput !== undefined) {
    await NodeFSP.mkdir(NodePath.dirname(resolvedOutput), { recursive: true, mode: 0o700 });
    await replaceFileDurably(resolvedOutput, `${JSON.stringify(report, null, 2)}\n`);
  }
  return report;
}

export async function runProviderProbeCli(argv: ReadonlyArray<string>): Promise<{
  readonly exitCode: number;
  readonly payload: ProviderProbeReport | RefusalResult;
}> {
  const { flags } = parseFlagArgs(argv);
  const root = readStringFlag(flags, "root");
  if (root === undefined) {
    return {
      exitCode: 1,
      payload: refuse("invalid-root", "probe-providers requires --root <dir>."),
    };
  }
  const providers = parseProviderSelection(
    readStringFlag(flags, "provider"),
    readStringFlag(flags, "providers"),
  );
  if (providers === undefined) {
    return {
      exitCode: 1,
      payload: refuse(
        "invalid-provider",
        "probe-providers requires --provider codex | claude | both.",
      ),
    };
  }
  const revision = readStringFlag(flags, "revision");
  if (revision === undefined) {
    return {
      exitCode: 1,
      payload: refuse("invalid-revision", "probe-providers requires --revision <40-char-sha>."),
    };
  }
  const confirmRealProvider = flags.get("confirm-real-provider") === true;
  const scriptedScenarioRaw = readStringFlag(flags, "scripted-scenario");
  if (
    scriptedScenarioRaw !== undefined &&
    !VALID_SCRIPTED_SCENARIOS.has(scriptedScenarioRaw as ScriptedProbeScenario)
  ) {
    return {
      exitCode: 1,
      payload: refuse(
        "invalid-scripted-scenario",
        `Unsupported --scripted-scenario ${scriptedScenarioRaw}.`,
      ),
    };
  }
  const codexModel = readStringFlag(flags, "codex-model");
  const claudeModel = readStringFlag(flags, "claude-model");
  const sourceRepoDir = readStringFlag(flags, "source-repo");
  const candidatePathsFile = readStringFlag(flags, "candidate-paths-file");
  const outputPath = readStringFlag(flags, "output");
  const timeoutRaw = readStringFlag(flags, "timeout-ms");
  const timeoutMs = timeoutRaw === undefined ? undefined : Number.parseInt(timeoutRaw, 10);

  const result = await runProviderProbes({
    root,
    provider: providers,
    revision,
    confirmRealProvider,
    ...(scriptedScenarioRaw === undefined
      ? {}
      : { scriptedScenario: scriptedScenarioRaw as ScriptedProbeScenario }),
    ...(codexModel === undefined ? {} : { codexModel }),
    ...(claudeModel === undefined ? {} : { claudeModel }),
    ...(sourceRepoDir === undefined ? {} : { sourceRepoDir }),
    ...(candidatePathsFile === undefined ? {} : { candidatePathsFile }),
    ...(outputPath === undefined ? {} : { outputPath }),
    ...(timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? { timeoutMs }
      : {}),
  });
  return {
    exitCode: result.status === "ok" ? 0 : 1,
    payload: result,
  };
}

if (
  process.argv[1] !== undefined &&
  NodePath.resolve(process.argv[1]) === NodePath.resolve(NodeURL.fileURLToPath(import.meta.url))
) {
  void runProviderProbeCli(process.argv.slice(2)).then(
    ({ exitCode, payload }) => {
      process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
      process.exitCode = exitCode;
    },
    (cause: unknown) => {
      process.stdout.write(
        `${JSON.stringify(refuse("unexpected-error", cause instanceof Error ? cause.message : String(cause)), null, 2)}\n`,
      );
      process.exitCode = 1;
    },
  );
}
