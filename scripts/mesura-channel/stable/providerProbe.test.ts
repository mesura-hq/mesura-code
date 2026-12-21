// oxlint-disable effecttsgo/node-builtin-import -- Isolated Phase 6 provider probe and browser reload CLI unit tests.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { afterEach, describe, expect, it } from "vite-plus/test";

import { runBrowserReloadCli } from "./browserReload.ts";
import { computeCheckoutSourceIdentity } from "./buildProvenance.ts";
import { runProviderProbeCli, runProviderProbes } from "./providerProbe.ts";
import { reportRehearsal } from "./rehearse.ts";

const REVISION = "d".repeat(40);
const tempRoots: Array<string> = [];

function makeTempRoot(prefix: string): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

afterEach(() => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()!;
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Phase 6 provider probe driver and browser reload CLI guards", () => {
  it("refuses real-provider execution under Vitest or without --confirm-real-provider", async () => {
    const root = makeTempRoot("mesura-p6-probe-refuse-");
    const refused = await runProviderProbes({
      root,
      provider: "both",
      revision: REVISION,
      confirmRealProvider: true,
    });
    expect(refused).toMatchObject({
      status: "refused",
      reason: "ci-and-test-execution-forbidden",
    });

    const cli = await runProviderProbeCli([
      "--root",
      root,
      "--provider",
      "codex",
      "--revision",
      REVISION,
    ]);
    expect(cli.exitCode).toBe(1);
    expect(cli.payload.status).toBe("refused");
  });

  it("exercises the real Phase 1 lifecycle via scripted-probe for codex and never lets synthetic output pass rehearse report", async () => {
    const root = makeTempRoot("mesura-p6-probe-codex-");
    const outPath = NodePath.join(root, "provider-probe.json");

    const cli = await runProviderProbeCli([
      "--root",
      root,
      "--provider",
      "codex",
      "--revision",
      REVISION,
      "--scripted-scenario",
      "pass-all",
      "--output",
      outPath,
    ]);
    expect(cli.exitCode).toBe(0);
    if (cli.payload.status !== "ok") {
      throw new Error(`Expected ok scripted probe, got ${JSON.stringify(cli.payload)}`);
    }
    expect(cli.payload.mode).toBe("scripted-probe");
    expect(cli.payload.synthetic).toBe(true);
    expect(cli.payload.codex?.status).toBe("passed");
    expect(cli.payload.codex?.checks?.reattachment.ok).toBe(true);
    expect(cli.payload.codex?.checks?.reattachment.activityObserved).toBe(true);
    expect(cli.payload.codex?.checks?.reattachment.continuationRunId).not.toBe(
      cli.payload.codex?.checks?.reattachment.originalRunId,
    );
    expect(cli.payload.codex?.checks?.stopControl).toMatchObject({
      ok: true,
      stopConfirmed: true,
      outcome: "stopped",
      parentInterruptEffectStatus: "succeeded",
      delegatedStopEffectStatus: "succeeded",
      childStateBeforeStop: "active",
      childStopConfirmed: true,
      childStopOutcome: "stopped",
    });
    expect(cli.payload.codex?.checks?.stopControl.parentStopCommandId).toEqual(expect.any(String));
    expect(cli.payload.codex?.checks?.delegation.ok).toBe(true);
    expect(cli.payload.codex?.checks?.queuedMessage).toMatchObject({
      ok: true,
      acceptedCount: 1,
      deliveryCount: 1,
    });
    expect(cli.payload.codex?.checks?.pendingApproval).toMatchObject({
      ok: true,
      outcome: "pending",
      responseCount: 0,
      cutBlocked: true,
    });

    // Verify the unified scoped EffectWorker daemon actually executed approval cleanup interrupt,
    // Gen 2 Stop (`provider-turn.interrupt` + `delegated-tasks.stop`), and queued `provider-turn.start`,
    // leaving zero pending attempt_count=0 stop effects and creating no approval marker side effect.
    const projectDir = cli.payload.codex!.isolatedProjectDir;
    const stateDir = NodePath.join(NodePath.dirname(projectDir), "state");
    expect(NodeFS.existsSync(NodePath.join(projectDir, "approval-probe-marker.tmp"))).toBe(false);
    {
      using approvalDb = new NodeSqlite.DatabaseSync(NodePath.join(stateDir, "approval.sqlite"), {
        readOnly: true,
      });
      const approvalInterrupts = approvalDb
        .prepare(
          "SELECT status, attempt_count FROM orchestration_v2_effect_outbox WHERE effect_type = 'provider-turn.interrupt'",
        )
        .all() as unknown as ReadonlyArray<{
        readonly status: string;
        readonly attempt_count: number;
      }>;
      expect(approvalInterrupts.length).toBeGreaterThanOrEqual(1);
      expect(
        approvalInterrupts.every(
          (row) => row.status !== "pending" && Number(row.attempt_count) >= 1,
        ),
      ).toBe(true);
    }
    {
      using orchDb = new NodeSqlite.DatabaseSync(NodePath.join(stateDir, "orchestration.sqlite"), {
        readOnly: true,
      });
      const stopRows = orchDb
        .prepare(
          "SELECT effect_type, status, attempt_count FROM orchestration_v2_effect_outbox WHERE effect_type IN ('provider-turn.interrupt', 'delegated-tasks.stop')",
        )
        .all() as unknown as ReadonlyArray<{
        readonly effect_type: string;
        readonly status: string;
        readonly attempt_count: number;
      }>;
      expect(stopRows.some((row) => row.effect_type === "provider-turn.interrupt")).toBe(true);
      expect(stopRows.some((row) => row.effect_type === "delegated-tasks.stop")).toBe(true);
      expect(
        stopRows.every((row) => row.status !== "pending" && Number(row.attempt_count) >= 1),
      ).toBe(true);
    }

    const report = await reportRehearsal({
      root,
      revision: REVISION,
      providerEvidencePath: outPath,
    });
    if (report.status !== "ok") {
      throw new Error(`Expected report ok, got ${JSON.stringify(report)}`);
    }
    expect(report.deployment.ready).toBe(false);
    expect(report.deployment.providers.codex.status).toBe("synthetic-only");
    expect(report.deployment.providers.claude.status).toBe("missing");
  });

  it("exercises the real Phase 1 lifecycle via scripted-probe for claude", async () => {
    const root = makeTempRoot("mesura-p6-probe-claude-");
    const cli = await runProviderProbeCli([
      "--root",
      root,
      "--provider",
      "claude",
      "--revision",
      REVISION,
      "--scripted-scenario",
      "pass-all",
    ]);
    expect(cli.exitCode).toBe(0);
    if (cli.payload.status !== "ok") {
      throw new Error(`Expected ok scripted probe, got ${JSON.stringify(cli.payload)}`);
    }
    expect(cli.payload.claude?.status).toBe("passed");
    expect(cli.payload.claude?.mode).toBe("scripted-probe");
    expect(cli.payload.claude?.synthetic).toBe(true);
    expect(cli.payload.claude?.checks?.reattachment.ok).toBe(true);
    expect(cli.payload.claude?.checks?.stopControl.ok).toBe(true);
    expect(cli.payload.claude?.checks?.delegation.ok).toBe(true);
    expect(cli.payload.claude?.checks?.queuedMessage.ok).toBe(true);
    expect(cli.payload.claude?.checks?.pendingApproval.ok).toBe(true);
  });

  it.each([
    { scenario: "missing-activity", expectedReason: "reattachment" },
    { scenario: "stop-lost", expectedReason: "stop-control" },
    { scenario: "stop-raced-completion", expectedReason: "stop-control" },
    { scenario: "child-stop-lost", expectedReason: "stop-control" },
    { scenario: "delegated-stop-effect-failed", expectedReason: "stop-control" },
    { scenario: "auto-approve", expectedReason: "pending-approval" },
    { scenario: "wrong-blocker-not-approval", expectedReason: "pending-approval" },
    { scenario: "duplicate-queue", expectedReason: "queued-message" },
    { scenario: "queued-no-provider-delivery", expectedReason: "queued-message" },
    { scenario: "delegation-missing", expectedReason: "delegation" },
    { scenario: "process-exit-unconfirmed", expectedReason: "process-exit-unconfirmed" },
  ] as const)("fails closed on $scenario", async ({ scenario, expectedReason }) => {
    const root = makeTempRoot(`mesura-p6-probe-${scenario}-`);
    const cli = await runProviderProbeCli([
      "--root",
      root,
      "--provider",
      "codex",
      "--revision",
      REVISION,
      "--scripted-scenario",
      scenario,
    ]);
    expect(cli.exitCode).toBe(1);
    if (cli.payload.status === "refused") {
      throw new Error(`Unexpected refusal for ${scenario}: ${cli.payload.message}`);
    }
    expect(cli.payload.status).toBe("failed");
    expect(cli.payload.codex?.status).toBe("failed");
    expect(cli.payload.codex?.reason).toContain(expectedReason);
    if (scenario === "queued-no-provider-delivery") {
      expect(cli.payload.codex?.checks?.queuedMessage.deliveryCount).toBe(0);
    }
    if (scenario === "wrong-blocker-not-approval") {
      expect(cli.payload.codex?.checks?.pendingApproval.cutBlocked).toBe(false);
    }
    if (scenario === "process-exit-unconfirmed") {
      expect(cli.payload.codex?.checks?.reattachment.processExitVerified).toBe(false);
    }
    if (scenario === "stop-raced-completion") {
      expect(cli.payload.codex?.checks?.stopControl).toMatchObject({
        ok: false,
        stopConfirmed: false,
      });
    }
    if (scenario === "child-stop-lost") {
      expect(cli.payload.codex?.checks?.stopControl).toMatchObject({
        ok: false,
        stopConfirmed: false,
        childStateBeforeStop: "active",
        childStopConfirmed: false,
      });
    }
    if (scenario === "delegated-stop-effect-failed") {
      expect(cli.payload.codex?.checks?.stopControl).toMatchObject({
        ok: false,
        stopConfirmed: false,
        delegatedStopEffectStatus: "failed",
      });
    }
  });

  it("distinguishes normal delegated child completion before Stop from active child Stop (P1-7)", async () => {
    const root = makeTempRoot("mesura-p6-probe-child-done-");
    const cli = await runProviderProbeCli([
      "--root",
      root,
      "--provider",
      "codex",
      "--revision",
      REVISION,
      "--scripted-scenario",
      "child-completed-before-stop",
    ]);
    expect(cli.exitCode).toBe(0);
    if (cli.payload.status !== "ok") {
      throw new Error(`Expected ok probe, got ${JSON.stringify(cli.payload)}`);
    }
    expect(cli.payload.codex?.checks?.stopControl).toMatchObject({
      ok: true,
      stopConfirmed: true,
      outcome: "stopped",
      delegatedStopEffectStatus: "succeeded",
      childStateBeforeStop: "completed-before-stop",
      childStopConfirmed: false,
      childStopOutcome: "completed-before-stop",
    });
  });

  it("verifies dirty candidate checkout tree provenance without mutating .git/index and rejects stale or mismatched web-dist in browser-reload (P1-6)", async () => {
    const root = makeTempRoot("mesura-p6-provenance-");
    const repoDir = NodePath.join(root, "repo");
    NodeFS.mkdirSync(NodePath.join(repoDir, "apps", "web", "src"), { recursive: true });
    const git = (args: ReadonlyArray<string>, extraEnv?: NodeJS.ProcessEnv) => {
      const res = NodeChildProcess.spawnSync("git", ["-C", repoDir, ...args], {
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@example.invalid",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@example.invalid",
          GIT_CONFIG_NOSYSTEM: "1",
          ...extraEnv,
        },
        encoding: "utf8",
      });
      if (res.status !== 0) {
        throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
      }
      return res.stdout.trim();
    };
    git(["init", "-q", "-b", "main"]);
    const srcFile = NodePath.join(repoDir, "apps", "web", "src", "App.tsx");
    NodeFS.writeFileSync(srcFile, "export const v = 1;\n");
    git(["add", "."]);
    git(["commit", "-q", "-m", "base"]);
    const headCommit = git(["rev-parse", "HEAD"]);
    const indexBefore = NodeFS.readFileSync(NodePath.join(repoDir, ".git", "index"));

    // Clean commit matches both commit SHA and tree SHA.
    const cleanCheck = computeCheckoutSourceIdentity({
      repoRoot: repoDir,
      expectedRevision: headCommit,
    });
    expect(cleanCheck.ok).toBe(true);
    if (cleanCheck.ok) {
      expect(cleanCheck.identity.matched).toBe(true);
      expect(cleanCheck.identity.matchedBy).toBe("clean-head-commit");
      expect(cleanCheck.identity.dirty).toBe(false);
    }

    // Dirty candidate tree MUST reject HEAD commit SHA and match only the exact temp-index write-tree SHA.
    NodeFS.writeFileSync(srcFile, "export const v = 2;\n");
    const dirtyHeadCheck = computeCheckoutSourceIdentity({
      repoRoot: repoDir,
      expectedRevision: headCommit,
    });
    expect(dirtyHeadCheck.ok).toBe(true);
    if (dirtyHeadCheck.ok) {
      expect(dirtyHeadCheck.identity.dirty).toBe(true);
      expect(dirtyHeadCheck.identity.matched).toBe(false);
      const dirtyTree = dirtyHeadCheck.identity.workingTreeSha;
      const dirtyMatch = computeCheckoutSourceIdentity({
        repoRoot: repoDir,
        expectedRevision: dirtyTree,
      });
      expect(dirtyMatch.ok && dirtyMatch.identity.matched).toBe(true);
      expect(dirtyMatch.ok ? dirtyMatch.identity.matchedBy : "").toBe("working-tree");

      // Real .git/index was never mutated.
      expect(NodeFS.readFileSync(NodePath.join(repoDir, ".git", "index"))).toEqual(indexBefore);

      // Prepare web dist older than srcFile -> browser-reload MUST refuse with stale-web-dist.
      const distDir = NodePath.join(root, "dist");
      NodeFS.mkdirSync(NodePath.join(distDir, "assets"), { recursive: true });
      const distIndex = NodePath.join(distDir, "index.html");
      NodeFS.writeFileSync(distIndex, "<html>v2</html>\n");
      NodeFS.writeFileSync(NodePath.join(distDir, "assets", "app.js"), "console.log(2);\n");
      const srcMtimeSec = NodeFS.statSync(srcFile).mtimeMs / 1000;
      NodeFS.utimesSync(distIndex, srcMtimeSec - 60, srcMtimeSec - 60);

      const staleRes = await runBrowserReloadCli([
        "--root",
        root,
        "--web-dist",
        distDir,
        "--source-repo",
        repoDir,
        "--revision",
        dirtyTree,
      ]);
      expect(staleRes.exitCode).toBe(1);
      expect(staleRes.payload).toMatchObject({ status: "refused", reason: "stale-web-dist" });

      // Mismatched revision against dirty tree -> refused with source-revision-mismatch.
      const mismatchRes = await runBrowserReloadCli([
        "--root",
        root,
        "--web-dist",
        distDir,
        "--source-repo",
        repoDir,
        "--revision",
        headCommit,
      ]);
      expect(mismatchRes.exitCode).toBe(1);
      expect(mismatchRes.payload).toMatchObject({
        status: "refused",
        reason: "source-revision-mismatch",
      });

      // Fresh dist that does not match --vigilia-package client/ -> refused with web-dist-package-mismatch.
      NodeFS.utimesSync(distIndex, srcMtimeSec + 60, srcMtimeSec + 60);
      const vigPkgDir = NodePath.join(root, "vig-pkg");
      NodeFS.mkdirSync(NodePath.join(vigPkgDir, "client", "assets"), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(vigPkgDir, "client", "index.html"), "<html>v1</html>\n");
      NodeFS.writeFileSync(
        NodePath.join(vigPkgDir, "client", "assets", "app.js"),
        "console.log(1);\n",
      );
      const swapRes = await runBrowserReloadCli([
        "--root",
        root,
        "--web-dist",
        distDir,
        "--vigilia-package",
        vigPkgDir,
        "--source-repo",
        repoDir,
        "--revision",
        dirtyTree,
      ]);
      expect(swapRes.exitCode).toBe(1);
      expect(swapRes.payload).toMatchObject({
        status: "refused",
        reason: "web-dist-package-mismatch",
      });
    }
  });

  it("writes isolated disposable Claude approval settings requiring Bash/Write/Edit approval without touching host settings", async () => {
    const root = makeTempRoot("mesura-p6-claude-settings-");
    const probeModuleUrl = new URL(
      "../../../apps/server/src/orchestration-v2/testkit/StableUpdateProviderProbe.ts",
      import.meta.url,
    ).href;
    const probeMod = (await import(probeModuleUrl)) as {
      readonly writeIsolatedClaudeApprovalSettings: (stateBaseDir: string) => {
        readonly settingsPath: string;
        readonly launchArgs: string;
      };
    };
    const result = probeMod.writeIsolatedClaudeApprovalSettings(root);
    expect(result.settingsPath.startsWith(root)).toBe(true);
    expect(result.launchArgs).toContain("--settings");
    const parsed = JSON.parse(NodeFS.readFileSync(result.settingsPath, "utf8")) as {
      readonly permissions: { readonly ask: ReadonlyArray<string> };
    };
    expect(parsed.permissions.ask).toEqual(["Bash", "Write", "Edit"]);
  });

  it("allocates unique per-run disposable directories without following fixed probe-projects/probe-state symlinks or overwriting operator files", async () => {
    const root = makeTempRoot("mesura-p6-probe-paths-");
    const outsideDir = makeTempRoot("mesura-p6-probe-outside-");
    const sentinel = NodePath.join(outsideDir, "sentinel.txt");
    NodeFS.writeFileSync(sentinel, "do-not-touch\n");

    // Pre-create symlinks at the old fixed paths pointing outside root.
    NodeFS.symlinkSync(outsideDir, NodePath.join(root, "probe-projects"));
    NodeFS.symlinkSync(outsideDir, NodePath.join(root, "probe-state"));

    const first = await runProviderProbeCli([
      "--root",
      root,
      "--provider",
      "codex",
      "--revision",
      REVISION,
      "--scripted-scenario",
      "pass-all",
    ]);
    const second = await runProviderProbeCli([
      "--root",
      root,
      "--provider",
      "codex",
      "--revision",
      REVISION,
      "--scripted-scenario",
      "pass-all",
    ]);
    expect(first.exitCode).toBe(0);
    expect(second.exitCode).toBe(0);
    if (first.payload.status !== "ok" || second.payload.status !== "ok") {
      throw new Error("Expected ok scripted probe runs");
    }
    expect(first.payload.codex?.isolatedProjectDir).not.toBe(
      second.payload.codex?.isolatedProjectDir,
    );
    expect(NodeFS.readFileSync(sentinel, "utf8")).toBe("do-not-touch\n");
    expect(NodeFS.existsSync(NodePath.join(outsideDir, "codex"))).toBe(false);

    // Direct testkit module call also enforces CI/Vitest refusal and opt-in guards.
    const probeModuleUrl = new URL(
      "../../../apps/server/src/orchestration-v2/testkit/StableUpdateProviderProbe.ts",
      import.meta.url,
    ).href;
    const probeMod = (await import(probeModuleUrl)) as {
      readonly runStableUpdateProviderProbe: (req: Record<string, unknown>) => Promise<{
        readonly status: string;
        readonly reason?: string;
      }>;
    };
    const directReal = await probeMod.runStableUpdateProviderProbe({
      provider: "codex",
      revision: REVISION,
      isolatedRoot: root,
      mode: "real-provider",
      confirmRealProvider: true,
    });
    expect(directReal).toMatchObject({
      status: "blocked",
      reason: "ci-and-test-execution-forbidden",
    });
    const directLiveHome = await probeMod.runStableUpdateProviderProbe({
      provider: "codex",
      revision: REVISION,
      isolatedRoot: NodeOS.userInfo().homedir,
      mode: "scripted-probe",
      scriptedScenario: "pass-all",
    });
    expect(directLiveHome).toMatchObject({
      status: "blocked",
      reason: "live-root-refused",
    });
  });

  it("preserves a preexisting browser-reload directory inside --root", async () => {
    const root = makeTempRoot("mesura-p6-reload-preserve-");
    const operatorDir = NodePath.join(root, "browser-reload");
    NodeFS.mkdirSync(operatorDir, { recursive: true });
    const sentinel = NodePath.join(operatorDir, "operator-notes.txt");
    NodeFS.writeFileSync(sentinel, "keep-me\n");

    // Triggering browser-reload against an invalid/missing dist fails cleanly without touching operatorDir.
    const res = await runBrowserReloadCli([
      "--root",
      root,
      "--revision",
      REVISION,
      "--web-dist",
      NodePath.join(root, "missing-dist"),
    ]);
    expect(res.exitCode).toBe(1);
    expect(NodeFS.readFileSync(sentinel, "utf8")).toBe("keep-me\n");
  });

  it("refuses non-loopback backend-origin, missing coordinator-state in external mode, and missing web-dist in browser-reload CLI", async () => {
    const root = makeTempRoot("mesura-p6-reload-guards-");
    const fakeDist = NodePath.join(root, "dist");
    NodeFS.mkdirSync(fakeDist, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(fakeDist, "index.html"), "<!doctype html>\n");

    const missingDist = await runBrowserReloadCli([
      "--root",
      root,
      "--revision",
      REVISION,
      "--web-dist",
      NodePath.join(root, "does-not-exist"),
    ]);
    expect(missingDist.exitCode).toBe(1);
    expect(missingDist.payload).toMatchObject({
      status: "refused",
      reason: "web-dist-missing",
    });

    const nonLoopback = await runBrowserReloadCli([
      "--root",
      root,
      "--revision",
      REVISION,
      "--web-dist",
      fakeDist,
      "--backend-origin",
      "https://vigilia.example.com:8443",
    ]);
    expect(nonLoopback.exitCode).toBe(1);
    expect(nonLoopback.payload).toMatchObject({
      status: "refused",
      reason: "non-loopback-origin-refused",
    });

    const missingCoordState = await runBrowserReloadCli([
      "--root",
      root,
      "--revision",
      REVISION,
      "--web-dist",
      fakeDist,
      "--backend-origin",
      "http://127.0.0.1:43210",
    ]);
    expect(missingCoordState.exitCode).toBe(1);
    expect(missingCoordState.payload).toMatchObject({
      status: "refused",
      reason: "missing-coordinator-state",
    });
  });
});
