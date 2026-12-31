// oxlint-disable effecttsgo/node-builtin-import -- Exercises isolated temporary stable preparation directories, synthetic git checkouts, and systemd unit assertions.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { expect, it } from "vite-plus/test";

import { parseServiceLauncherArgs } from "../../../apps/server/src/cli/serviceLauncher.ts";
import { verifyStablePackage } from "../../../packages/shared/src/stableUpdateInstaller.ts";
import { CHANNEL_DEPLOY_WORKTREE } from "../config.ts";
import {
  isArchLinuxOsRelease,
  isLocalArchLinuxHost,
  parsePacmanOwnerOutput,
  verifyLocalArchSystemLibatomic,
} from "./archLibatomic.ts";
import {
  STABLE_BUILD_LOCK,
  STABLE_BUILD_MEMORY,
  STABLE_BUILD_WORKLOAD,
  STABLE_DEPLOY_WORKTREE,
  STABLE_TRUSTED_SOURCE_REPOSITORY,
  vigiliaStablePreparationPaths,
  vigiliaStableServiceEnvironment,
} from "./config.ts";
import {
  STABLE_PREPARE_WORKER_COMMAND,
  buildStablePreparationWorkerCommand,
  isDirectPrepareScriptEntrypoint,
  planStablePreparation,
  prepareStableRevision,
  resolveStablePreparationWorkerEntry,
} from "./prepare.ts";

const revA = "a".repeat(40);
const revB = "b".repeat(40);
const revC = "c".repeat(40);
const trustedSource = "https://code.example.invalid/fixture/mesura";

function runGit(repo: string, args: ReadonlyArray<string>): string {
  const res = NodeChildProcess.spawnSync("git", ["-C", repo, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Fixture",
      GIT_AUTHOR_EMAIL: "fixture@example.invalid",
      GIT_COMMITTER_NAME: "Fixture",
      GIT_COMMITTER_EMAIL: "fixture@example.invalid",
    },
  });
  expect(res.status, res.stderr).toBe(0);
  return res.stdout.trim();
}

it("plans low-priority background and interactive stable builds isolated from Dev/Lab with workload and flock", () => {
  const bg = planStablePreparation({
    revision: revA,
    priority: "background",
    deployHome: "/fixture/vigilia",
    trustedSource,
    version: "1.2.3",
  });
  expect(bg.worktree).toBe(STABLE_DEPLOY_WORKTREE);
  expect(bg.worktree).not.toBe(CHANNEL_DEPLOY_WORKTREE);
  expect(bg.workload).toBe(STABLE_BUILD_WORKLOAD);
  expect(bg.memory).toBe(STABLE_BUILD_MEMORY);
  expect(bg.lockPath).toBe(STABLE_BUILD_LOCK);
  expect(bg.niceLevel).toBe(10);
  expect(bg.ioSchedulingClass).toBe("idle");
  expect(bg.desktopBuildArgs).toEqual(
    expect.arrayContaining(["--channel", "stable", "--target", "AppImage"]),
  );
  expect(bg.serverBuildArgs).toEqual(
    expect.arrayContaining(["--platform", "linux", "--arch", "x64"]),
  );

  const bgCmd = buildStablePreparationWorkerCommand({
    plan: bg,
    runId: "run-1",
    requestFile: "/tmp/req.json",
    resultFile: "/tmp/res.json",
  });
  expect(bgCmd.command).toBe(STABLE_BUILD_WORKLOAD);
  expect(bgCmd.args).toEqual(
    expect.arrayContaining([
      "--memory",
      STABLE_BUILD_MEMORY,
      "flock",
      STABLE_BUILD_LOCK,
      "nice",
      "-n",
      "10",
      "ionice",
      "-c",
      "3",
      "--in-workload",
    ]),
  );

  const interactive = planStablePreparation({
    revision: revA,
    priority: "interactive",
    deployHome: "/fixture/vigilia",
    trustedSource,
    version: "1.2.3",
  });
  expect(interactive.niceLevel).toBe(0);
  expect(interactive.ioSchedulingClass).toBe("best-effort");
  const interactiveCmd = buildStablePreparationWorkerCommand({
    plan: interactive,
    runId: "run-2",
    requestFile: "/tmp/req.json",
    resultFile: "/tmp/res.json",
  });
  expect(interactiveCmd.args).not.toContain("ionice");
});

it("exercises the default out-of-process preparation executor on a synthetic checkout with runnable candidate, full runtime manifest, dirty check, and atomic promotion", async () => {
  using tmp = NodeFS.mkdtempDisposableSync(
    NodePath.join(NodeOS.tmpdir(), "mesura-stable-default-"),
  );
  const deployHome = NodePath.join(tmp.path, "home");
  const repoDir = NodePath.join(tmp.path, "source-repo");
  const worktreeDir = NodePath.join(tmp.path, "deploy-worktree");
  const toolBinDir = NodePath.join(tmp.path, "bin");
  const lockPath = NodePath.join(tmp.path, "prepare.lock");
  const workloadLog = NodePath.join(tmp.path, "workload-invocation.txt");

  NodeFS.mkdirSync(repoDir, { recursive: true });
  NodeFS.mkdirSync(toolBinDir, { recursive: true });

  // Fake local workload wrapper that records its mesura-agent-service arguments and runs the `--` command.
  const fakeWorkload = NodePath.join(toolBinDir, "fake-workload");
  NodeFS.writeFileSync(
    fakeWorkload,
    `#!/bin/sh
set -eu
printf '%s\n' "$*" > ${JSON.stringify(workloadLog)}
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--" ]; then
    shift
    exec "$@"
  fi
  shift
done
exit 1
`,
    { mode: 0o755 },
  );

  const orderLog = NodePath.join(tmp.path, "build-order.log");
  // Harmless fake local pnpm, vp, and cargo tools. Note vp does NOT create dist/resource-monitor;
  // prepare must build the pinned resource monitor via cargo and pass --resource-monitor-dir.
  NodeFS.writeFileSync(
    NodePath.join(toolBinDir, "pnpm"),
    `#!/bin/sh
echo "synthetic pnpm $*"
`,
    { mode: 0o755 },
  );
  NodeFS.writeFileSync(
    NodePath.join(toolBinDir, "vp"),
    `#!/bin/sh
mkdir -p apps/server/dist/client
printf '<html>candidate</html>\n' > apps/server/dist/client/index.html
printf 'vp-build\n' >> ${JSON.stringify(orderLog)}
`,
    { mode: 0o755 },
  );
  NodeFS.writeFileSync(
    NodePath.join(toolBinDir, "cargo"),
    `#!/bin/sh
set -eu
mkdir -p native/resource-monitor/target/x86_64-unknown-linux-gnu/release
printf '#!/bin/sh\necho resource-monitor\n' > native/resource-monitor/target/x86_64-unknown-linux-gnu/release/t3-resource-monitor
chmod 755 native/resource-monitor/target/x86_64-unknown-linux-gnu/release/t3-resource-monitor
printf 'cargo-resource-monitor %s\n' "$*" >> ${JSON.stringify(orderLog)}
`,
    { mode: 0o755 },
  );

  // Build synthetic source checkout with candidate version 2.3.4-candidate and harmless build scripts.
  runGit(repoDir, ["init", "-q", "-b", "main"]);
  runGit(repoDir, ["remote", "add", "origin", `${trustedSource}.git`]);

  NodeFS.mkdirSync(NodePath.join(repoDir, "apps/server/scripts"), { recursive: true });
  NodeFS.mkdirSync(NodePath.join(repoDir, "native/resource-monitor"), { recursive: true });
  NodeFS.mkdirSync(NodePath.join(repoDir, "scripts"), { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(repoDir, "native/resource-monitor/Cargo.toml"),
    '[package]\nname = "t3-resource-monitor"\nversion = "0.1.0"\n',
  );
  NodeFS.writeFileSync(
    NodePath.join(repoDir, ".gitignore"),
    "apps/server/dist/\napps/server/dist-exe/\nnative/resource-monitor/target/\n",
  );
  NodeFS.writeFileSync(NodePath.join(repoDir, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
  NodeFS.writeFileSync(
    NodePath.join(repoDir, "apps/server/package.json"),
    `${JSON.stringify({ name: "t3", version: "2.3.4-candidate" }, null, 2)}\n`,
  );
  NodeFS.writeFileSync(
    NodePath.join(repoDir, "apps/server/scripts/cli.ts"),
    `import * as fs from "node:fs";
fs.mkdirSync("apps/server/dist-exe", { recursive: true });
fs.writeFileSync(
  "apps/server/dist-exe/t3",
  "#!/bin/sh\\nprintf 't3-candidate 2.3.4-candidate %s\\\\n' \\"$*\\"\\n",
  { mode: 0o755 },
);
`,
  );
  NodeFS.writeFileSync(
    NodePath.join(repoDir, "scripts/build-cli-archive.ts"),
    `import * as cp from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
const args = process.argv.slice(2);
const outIdx = args.indexOf("--output-dir");
const verIdx = args.indexOf("--version");
const rmIdx = args.indexOf("--resource-monitor-dir");
if (rmIdx === -1 || !args[rmIdx + 1]) {
  console.error("Missing required --resource-monitor-dir");
  process.exit(2);
}
const resourceMonitorDir = args[rmIdx + 1];
const monitorBinary = path.join(resourceMonitorDir, "linux-x64", "t3-resource-monitor");
if (!fs.existsSync(monitorBinary)) {
  console.error("Missing staged resource monitor binary at " + monitorBinary);
  process.exit(3);
}
const orderEntries = fs.existsSync(${JSON.stringify(orderLog)})
  ? fs.readFileSync(${JSON.stringify(orderLog)}, "utf8")
  : "";
if (!orderEntries.includes("cargo-resource-monitor")) {
  console.error("build-cli-archive ran before cargo built the resource monitor");
  process.exit(4);
}
fs.appendFileSync(${JSON.stringify(orderLog)}, "build-cli-archive\\n");
const outputDir = args[outIdx + 1];
const version = args[verIdx + 1];
const stem = "t3-" + version + "-linux-x64";
const stageRoot = fs.mkdtempSync(path.join(outputDir, "stage-"));
const bundle = path.join(stageRoot, stem);
fs.mkdirSync(path.join(bundle, "client"), { recursive: true });
fs.mkdirSync(path.join(bundle, "resource-monitor/linux-x64"), { recursive: true });
fs.copyFileSync("apps/server/dist-exe/t3", path.join(bundle, "t3"));
fs.chmodSync(path.join(bundle, "t3"), 0o755);
fs.copyFileSync("apps/server/dist/client/index.html", path.join(bundle, "client/index.html"));
fs.copyFileSync(monitorBinary, path.join(bundle, "resource-monitor/linux-x64/t3-resource-monitor"));
fs.chmodSync(path.join(bundle, "resource-monitor/linux-x64/t3-resource-monitor"), 0o755);
const tarRes = cp.spawnSync("tar", ["-czf", path.join(outputDir, stem + ".tar.gz"), "-C", stageRoot, stem]);
if (tarRes.status !== 0) process.exit(1);
fs.rmSync(stageRoot, { recursive: true, force: true });
`,
  );
  NodeFS.writeFileSync(
    NodePath.join(repoDir, "scripts/build-desktop-artifact.ts"),
    `import * as fs from "node:fs";
import * as path from "node:path";
const args = process.argv.slice(2);
const outIdx = args.indexOf("--output-dir");
const outputDir = args[outIdx + 1];
fs.mkdirSync(outputDir, { recursive: true });
fs.writeFileSync(
  path.join(outputDir, "Mesura-Code-2.3.4-candidate.AppImage"),
  "#!/bin/sh\\necho desktop-candidate\\n",
  { mode: 0o755 },
);
`,
  );
  runGit(repoDir, ["add", "."]);
  runGit(repoDir, ["commit", "-q", "-m", "feat: synthetic candidate"]);
  const candidateSha = runGit(repoDir, ["rev-parse", "HEAD"]);

  // Verify the server event loop stays responsive while default out-of-process preparation runs.
  let timerTicks = 0;
  let polling = true;
  const tickLoop = () => {
    if (!polling) return;
    timerTicks += 1;
    setImmediate(tickLoop);
  };
  setImmediate(tickLoop);
  let prepared;
  try {
    prepared = await prepareStableRevision({
      revision: candidateSha,
      priority: "background",
      deployHome,
      sourceRepository: repoDir,
      trustedSource,
      worktree: worktreeDir,
      lockPath,
      workloadCommand: fakeWorkload,
      useWorkload: true,
      useHostToolchain: false,
      toolBinDir,
    });
  } finally {
    polling = false;
  }

  expect(timerTicks).toBeGreaterThan(0);
  expect(NodeFS.readFileSync(workloadLog, "utf8")).toContain(`--memory ${STABLE_BUILD_MEMORY}`);
  expect(NodeFS.readFileSync(workloadLog, "utf8")).toContain(`flock -w 3600 ${lockPath}`);
  expect(NodeFS.readFileSync(workloadLog, "utf8")).toContain("nice -n 10 ionice -c 3");

  // Candidate version from checked-out apps/server/package.json is used, NOT a stale version.
  expect(prepared.vigilia.version).toBe("2.3.4-candidate");
  expect(prepared.desktop.version).toBe("2.3.4-candidate");

  // Vigilia package entrypoint is the runnable `t3` binary (NEVER a `.tar.gz`), and every runtime
  // file extracted from the archive is hashed into `manifest.json`.
  expect(prepared.vigilia.entrypoint).toBe("t3");
  expect(prepared.vigilia.files.map((f) => f.path)).toEqual(
    expect.arrayContaining([
      "t3",
      "client/index.html",
      "resource-monitor/linux-x64/t3-resource-monitor",
    ]),
  );
  const buildOrderLines = NodeFS.readFileSync(orderLog, "utf8").trim().split("\n");
  expect(
    buildOrderLines.findIndex((line) => line.startsWith("cargo-resource-monitor")),
  ).toBeGreaterThanOrEqual(0);
  expect(
    buildOrderLines.findIndex((line) => line.startsWith("cargo-resource-monitor")),
  ).toBeLessThan(buildOrderLines.indexOf("build-cli-archive"));

  // Executing the packaged Vigilia candidate entrypoint directly succeeds.
  const runCandidate = NodeChildProcess.spawnSync(prepared.vigilia.entrypointPath, ["serve"], {
    encoding: "utf8",
  });
  expect(runCandidate.status).toBe(0);
  expect(runCandidate.stdout.trim()).toBe("t3-candidate 2.3.4-candidate serve");

  // Dirty source repository is rejected without overwriting the already-prepared verified package.
  const existingManifestBeforeDirty = NodeFS.readFileSync(prepared.vigilia.manifestPath, "utf8");
  NodeFS.writeFileSync(NodePath.join(repoDir, "dirty-untracked.txt"), "dirty\n");
  await expect(
    prepareStableRevision({
      revision: candidateSha,
      priority: "interactive",
      deployHome,
      sourceRepository: repoDir,
      trustedSource,
      worktree: worktreeDir,
      lockPath,
      workloadCommand: fakeWorkload,
      useWorkload: true,
      useHostToolchain: false,
      toolBinDir,
    }),
  ).rejects.toThrow("dirty source repository");
  expect(NodeFS.readFileSync(prepared.vigilia.manifestPath, "utf8")).toBe(
    existingManifestBeforeDirty,
  );
  NodeFS.rmSync(NodePath.join(repoDir, "dirty-untracked.txt"));
});

it("prepares verified vigilia and desktop packages, rejects untrusted origins, preserves existing packages on partial failure, and retains authorized revisions", async () => {
  using home = NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "mesura-stable-prep-"));

  const syntheticBuild = async (plan: ReturnType<typeof planStablePreparation>) => {
    NodeFS.mkdirSync(plan.vigiliaPackageDir, { recursive: true });
    NodeFS.mkdirSync(plan.desktopPackageDir, { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(plan.vigiliaPackageDir, "t3"),
      `#!/bin/sh\necho ${plan.revision}\n`,
      { mode: 0o700 },
    );
    NodeFS.writeFileSync(
      NodePath.join(plan.desktopPackageDir, "Mesura-Code.AppImage"),
      `#!/bin/sh\necho ${plan.revision}\n`,
      { mode: 0o700 },
    );
    return {
      vigiliaEntrypoint: "t3",
      desktopEntrypoint: "Mesura-Code.AppImage",
    };
  };

  await expect(
    prepareStableRevision(
      {
        revision: revA,
        priority: "background",
        deployHome: home.path,
        trustedSource,
        version: "1.2.3",
      },
      {
        readOriginUrl: async () => "https://code.example.invalid/fixture/other",
        buildArtifacts: syntheticBuild,
      },
    ),
  ).rejects.toThrow("does not match trusted origin");

  const first = await prepareStableRevision(
    {
      revision: revA,
      priority: "background",
      deployHome: home.path,
      trustedSource,
      version: "1.2.3",
    },
    {
      readOriginUrl: async () => `${trustedSource}.git`,
      buildArtifacts: syntheticBuild,
    },
  );
  expect(
    await verifyStablePackage({
      packageDirectory: first.vigilia.packageDirectory,
      role: "vigilia",
      platform: "linux",
      arch: "x64",
    }),
  ).toMatchObject({ ok: true, pkg: { revision: revA, role: "vigilia" } });
  expect(
    await verifyStablePackage({
      packageDirectory: first.desktop.packageDirectory,
      role: "desktop",
      platform: "linux",
      arch: "x64",
    }),
  ).toMatchObject({ ok: true, pkg: { revision: revA, role: "desktop" } });

  // A partial failure on revA must NOT corrupt or overwrite the already-promoted revA package.
  const priorSha = first.vigilia.sha256;
  await expect(
    prepareStableRevision(
      {
        revision: revA,
        priority: "interactive",
        deployHome: home.path,
        trustedSource,
        version: "1.2.3",
      },
      {
        readOriginUrl: async () => trustedSource,
        buildArtifacts: async (plan) => {
          NodeFS.mkdirSync(plan.vigiliaPackageDir, { recursive: true });
          NodeFS.writeFileSync(NodePath.join(plan.vigiliaPackageDir, "t3"), "corrupt-partial");
          throw new Error("desktop packaging failed mid-build");
        },
      },
    ),
  ).rejects.toThrow("desktop packaging failed mid-build");
  expect(
    await verifyStablePackage({
      packageDirectory: first.vigilia.packageDirectory,
      role: "vigilia",
      platform: "linux",
      arch: "x64",
    }),
  ).toMatchObject({ ok: true, pkg: { revision: revA, sha256: priorSha } });

  // Build revB (unretained later) and then revC while retaining authorized revA.
  await prepareStableRevision(
    {
      revision: revB,
      priority: "background",
      deployHome: home.path,
      trustedSource,
      version: "1.2.4",
      retainedRevisions: [revA],
    },
    {
      readOriginUrl: async () => trustedSource,
      buildArtifacts: syntheticBuild,
    },
  );
  await prepareStableRevision(
    {
      revision: revC,
      priority: "background",
      deployHome: home.path,
      trustedSource,
      version: "1.2.5",
      retainedRevisions: [revA],
    },
    {
      readOriginUrl: async () => trustedSource,
      buildArtifacts: syntheticBuild,
    },
  );

  const paths = vigiliaStablePreparationPaths(home.path);
  expect(NodeFS.existsSync(paths.revisionRoot(revA))).toBe(true);
  expect(NodeFS.existsSync(paths.revisionRoot(revC))).toBe(true);
  expect(NodeFS.existsSync(paths.revisionRoot(revB))).toBe(false);
});

it("wires MESURA_STABLE_UPDATE_ROLE=vigilia, pinned trusted source, vigilia.env, and aligned runtime/stable-update/current ExecStart only in the Vigilia stable unit", () => {
  const env = vigiliaStableServiceEnvironment("/opt/dev/repos/mesura-code", {
    laptopEnvironmentId: "env-laptop-1",
  });
  expect(env).toEqual({
    MESURA_STABLE_UPDATE_ROLE: "vigilia",
    MESURA_STABLE_UPDATE_SOURCE_REPO: "/opt/dev/repos/mesura-code",
    MESURA_STABLE_UPDATE_TRUSTED_SOURCE: STABLE_TRUSTED_SOURCE_REPOSITORY,
    MESURA_STABLE_UPDATE_LAPTOP_ENVIRONMENT_ID: "env-laptop-1",
  });

  const stableUnit = NodeFS.readFileSync(
    new URL("../systemd/mesura-vigilia-stable.service", import.meta.url),
    "utf8",
  );
  expect(stableUnit).toContain("Environment=MESURA_STABLE_UPDATE_ROLE=vigilia");
  expect(stableUnit).toContain("Environment=MESURA_STABLE_UPDATE_SOURCE_REPO=");
  expect(stableUnit).toContain(
    `Environment=MESURA_STABLE_UPDATE_TRUSTED_SOURCE=${STABLE_TRUSTED_SOURCE_REPOSITORY}`,
  );
  expect(stableUnit).toContain("EnvironmentFile=-%h/.mesura-code/stable-updates/vigilia.env");
  expect(stableUnit).toContain(
    "ExecStart=%h/.mesura-code/runtime/stable-update/current/t3 __service-launcher --base-dir %h/.mesura-code",
  );
  const execStartLine = stableUnit.split(/\r?\n/u).find((line) => line.startsWith("ExecStart="));
  expect(execStartLine).toBeDefined();
  const expandedArgs = (execStartLine ?? "")
    .slice("ExecStart=".length)
    .replaceAll("%h", "/fixture/home")
    .trim()
    .split(/\s+/u);
  expect(expandedArgs[1]).toBe("__service-launcher");
  const parsedLauncherOptions = parseServiceLauncherArgs(expandedArgs.slice(2));
  expect(parsedLauncherOptions).toEqual({
    baseDir: "/fixture/home/.mesura-code",
    logFile: undefined,
    serviceUnit: undefined,
  });

  const devUnit = NodeFS.readFileSync(
    new URL("../systemd/mesura-channel-dev.service", import.meta.url),
    "utf8",
  );
  expect(devUnit).not.toContain("MESURA_STABLE_UPDATE_ROLE");
  expect(devUnit).not.toContain("MESURA_STABLE_UPDATE_SOURCE_REPO");
  expect(devUnit).not.toContain("MESURA_STABLE_UPDATE_TRUSTED_SOURCE");
});

it("dispatches the stable preparation worker through packaged t3 CLI (__stable-prepare-worker) with workload guard, flock, and isolated outcome", async () => {
  using tmp = NodeFS.mkdtempDisposableSync(
    NodePath.join(NodeOS.tmpdir(), "mesura-stable-packaged-worker-"),
  );
  const deployHome = NodePath.join(tmp.path, "home");
  const repoDir = NodePath.join(tmp.path, "source-repo");
  const worktreeDir = NodePath.join(tmp.path, "deploy-worktree");
  const toolBinDir = NodePath.join(tmp.path, "bin");
  const lockPath = NodePath.join(tmp.path, "prepare.lock");
  const workloadLog = NodePath.join(tmp.path, "workload-invocation.txt");
  const requestFile = NodePath.join(tmp.path, "prepare-request.json");
  const resultFile = NodePath.join(tmp.path, "prepare-result.json");
  const unguardedResultFile = NodePath.join(tmp.path, "prepare-result-unguarded.json");
  const runId = "packaged-run-1";

  NodeFS.mkdirSync(repoDir, { recursive: true });
  NodeFS.mkdirSync(toolBinDir, { recursive: true });

  // Fake local workload wrapper that records its mesura-agent-service arguments and runs `--`.
  const fakeWorkload = NodePath.join(toolBinDir, "fake-workload");
  NodeFS.writeFileSync(
    fakeWorkload,
    `#!/bin/sh
set -eu
printf '%s\n' "$*" > ${JSON.stringify(workloadLog)}
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--" ]; then
    shift
    exec "$@"
  fi
  shift
done
exit 1
`,
    { mode: 0o755 },
  );

  // Synthetic standalone `t3` executable: rejects raw script paths (unlike `node`) and dispatches
  // CLI subcommands through the real `apps/server/src/bin.ts` -> `binMain.ts` entrypoint.
  const binEntry = NodePath.resolve(
    NodePath.dirname(new URL(import.meta.url).pathname),
    "../../../apps/server/src/bin.ts",
  );
  const fakeT3 = NodePath.join(toolBinDir, "t3");
  NodeFS.writeFileSync(
    fakeT3,
    `#!/bin/sh
set -eu
case "\${1:-}" in
  /*|*.ts|*.mjs|*.js)
    echo "packaged t3 executable cannot execute raw script path: $1" >&2
    exit 64
    ;;
esac
exec ${JSON.stringify(process.execPath)} ${JSON.stringify(binEntry)} "$@"
`,
    { mode: 0o755 },
  );

  // Harmless fake local pnpm and vp tools.
  NodeFS.writeFileSync(
    NodePath.join(toolBinDir, "pnpm"),
    `#!/bin/sh
echo "synthetic pnpm $*"
`,
    { mode: 0o755 },
  );
  NodeFS.writeFileSync(
    NodePath.join(toolBinDir, "vp"),
    `#!/bin/sh
mkdir -p apps/server/dist/client apps/server/dist/resource-monitor
printf '<html>packaged-candidate</html>\n' > apps/server/dist/client/index.html
printf 'helper\n' > apps/server/dist/resource-monitor/helper.txt
`,
    { mode: 0o755 },
  );

  runGit(repoDir, ["init", "-q", "-b", "main"]);
  runGit(repoDir, ["remote", "add", "origin", `${trustedSource}.git`]);
  NodeFS.mkdirSync(NodePath.join(repoDir, "apps/server/scripts"), { recursive: true });
  NodeFS.mkdirSync(NodePath.join(repoDir, "scripts"), { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(repoDir, ".gitignore"),
    "apps/server/dist/\napps/server/dist-exe/\n",
  );
  NodeFS.writeFileSync(NodePath.join(repoDir, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
  NodeFS.writeFileSync(
    NodePath.join(repoDir, "apps/server/package.json"),
    `${JSON.stringify({ name: "t3", version: "3.1.0-packaged" }, null, 2)}\n`,
  );
  NodeFS.writeFileSync(
    NodePath.join(repoDir, "apps/server/scripts/cli.ts"),
    `import * as fs from "node:fs";
fs.mkdirSync("apps/server/dist-exe", { recursive: true });
fs.writeFileSync(
  "apps/server/dist-exe/t3",
  "#!/bin/sh\\nprintf 't3-packaged 3.1.0-packaged %s\\\\n' \\"$*\\"\\n",
  { mode: 0o755 },
);
`,
  );
  NodeFS.writeFileSync(
    NodePath.join(repoDir, "scripts/build-cli-archive.ts"),
    `import * as cp from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
const args = process.argv.slice(2);
const outputDir = args[args.indexOf("--output-dir") + 1];
const version = args[args.indexOf("--version") + 1];
const stem = "t3-" + version + "-linux-x64";
const stageRoot = fs.mkdtempSync(path.join(outputDir, "stage-"));
const bundle = path.join(stageRoot, stem);
fs.mkdirSync(path.join(bundle, "client"), { recursive: true });
fs.mkdirSync(path.join(bundle, "resource-monitor"), { recursive: true });
fs.copyFileSync("apps/server/dist-exe/t3", path.join(bundle, "t3"));
fs.chmodSync(path.join(bundle, "t3"), 0o755);
fs.copyFileSync("apps/server/dist/client/index.html", path.join(bundle, "client/index.html"));
fs.copyFileSync("apps/server/dist/resource-monitor/helper.txt", path.join(bundle, "resource-monitor/helper.txt"));
const tarRes = cp.spawnSync("tar", ["-czf", path.join(outputDir, stem + ".tar.gz"), "-C", stageRoot, stem]);
if (tarRes.status !== 0) process.exit(1);
fs.rmSync(stageRoot, { recursive: true, force: true });
`,
  );
  NodeFS.writeFileSync(
    NodePath.join(repoDir, "scripts/build-desktop-artifact.ts"),
    `import * as fs from "node:fs";
import * as path from "node:path";
const args = process.argv.slice(2);
const outputDir = args[args.indexOf("--output-dir") + 1];
fs.mkdirSync(outputDir, { recursive: true });
fs.writeFileSync(
  path.join(outputDir, "Mesura-Code-3.1.0-packaged.AppImage"),
  "#!/bin/sh\\necho desktop-packaged\\n",
  { mode: 0o755 },
);
`,
  );
  runGit(repoDir, ["add", "."]);
  runGit(repoDir, ["commit", "-q", "-m", "feat: packaged worker candidate"]);
  const candidateSha = runGit(repoDir, ["rev-parse", "HEAD"]);

  const plan = planStablePreparation({
    revision: candidateSha,
    priority: "background",
    deployHome,
    sourceRepository: repoDir,
    trustedSource,
    worktree: worktreeDir,
    lockPath,
    useWorkload: false,
    useHostToolchain: false,
    toolBinDir,
  });
  NodeFS.writeFileSync(
    requestFile,
    `${JSON.stringify({ runId, plan, deployHome, retainedRevisions: [] }, null, 2)}\n`,
  );

  // Packaged SEA worker command never passes a source/virtual module path to `t3`.
  const seaCommand = buildStablePreparationWorkerCommand({
    plan,
    runId,
    requestFile,
    resultFile,
    execPath: fakeT3,
    isSea: true,
    moduleUrl: "sea://virtual/prepare-chunk.mjs",
  });
  expect(seaCommand.args).toEqual(
    expect.arrayContaining([
      fakeT3,
      STABLE_PREPARE_WORKER_COMMAND,
      "--in-workload",
      "--run-id",
      runId,
    ]),
  );
  expect(seaCommand.args.join(" ")).not.toContain("prepare-chunk.mjs");
  expect(seaCommand.args.join(" ")).not.toContain("prepare.ts");

  // Full out-of-process `prepareStableRevision` through synthetic packaged `t3` + workload + flock.
  const prepared = await prepareStableRevision({
    revision: candidateSha,
    priority: "background",
    deployHome,
    sourceRepository: repoDir,
    trustedSource,
    worktree: worktreeDir,
    lockPath,
    workloadCommand: fakeWorkload,
    useWorkload: true,
    useHostToolchain: false,
    toolBinDir,
    workerExecPath: fakeT3,
    workerIsSea: true,
    workerModuleUrl: "sea://virtual/prepare-chunk.mjs",
  });
  expect(prepared.revision).toBe(candidateSha);
  expect(prepared.vigilia.version).toBe("3.1.0-packaged");
  expect(prepared.vigilia.entrypoint).toBe("t3");
  expect(prepared.desktop.version).toBe("3.1.0-packaged");
  const loggedWorkload = NodeFS.readFileSync(workloadLog, "utf8");
  expect(loggedWorkload).toContain(`--memory ${STABLE_BUILD_MEMORY}`);
  expect(loggedWorkload).toContain(`flock -w 3600 ${lockPath}`);
  expect(loggedWorkload).toContain("nice -n 10 ionice -c 3");
  expect(loggedWorkload).toContain(`${fakeT3} ${STABLE_PREPARE_WORKER_COMMAND} --in-workload`);

  // Real CLI dispatch via synthetic standalone `t3` executable under flock + lock-held env.
  const dispatchResult = NodeChildProcess.spawnSync(
    "flock",
    [
      "-w",
      "30",
      lockPath,
      "env",
      `MESURA_STABLE_PREPARE_LOCK_HELD=${runId}`,
      fakeT3,
      STABLE_PREPARE_WORKER_COMMAND,
      "--in-workload",
      "--run-id",
      runId,
      "--request-file",
      requestFile,
      "--result-file",
      resultFile,
    ],
    { encoding: "utf8" },
  );
  expect(dispatchResult.status, dispatchResult.stderr).toBe(0);
  const outcome = JSON.parse(NodeFS.readFileSync(resultFile, "utf8")) as {
    readonly ok: boolean;
    readonly artifacts?: {
      readonly revision: string;
      readonly vigilia: { readonly version: string; readonly entrypoint: string };
      readonly desktop: { readonly version: string };
    };
  };
  expect(outcome.ok).toBe(true);
  expect(outcome.artifacts?.revision).toBe(candidateSha);
  expect(outcome.artifacts?.vigilia.version).toBe("3.1.0-packaged");
  expect(outcome.artifacts?.vigilia.entrypoint).toBe("t3");
  expect(outcome.artifacts?.desktop.version).toBe("3.1.0-packaged");

  // Workload lock-held guard and --in-workload flag guard remain enforced through CLI dispatch.
  const withoutLockEnv = NodeChildProcess.spawnSync(
    fakeT3,
    [
      STABLE_PREPARE_WORKER_COMMAND,
      "--in-workload",
      "--run-id",
      runId,
      "--request-file",
      requestFile,
      "--result-file",
      unguardedResultFile,
    ],
    { encoding: "utf8" },
  );
  expect(withoutLockEnv.status).toBe(1);
  expect(JSON.parse(NodeFS.readFileSync(unguardedResultFile, "utf8"))).toMatchObject({
    ok: false,
    error: expect.stringContaining("MESURA_STABLE_PREPARE_LOCK_HELD"),
  });

  const withoutInWorkload = NodeChildProcess.spawnSync(fakeT3, [STABLE_PREPARE_WORKER_COMMAND], {
    encoding: "utf8",
  });
  expect(withoutInWorkload.status).toBe(1);

  // Ordinary CLI startup never accidentally triggers the preparation worker.
  const versionRun = NodeChildProcess.spawnSync(fakeT3, ["--version"], { encoding: "utf8" });
  expect(versionRun.status, versionRun.stderr).toBe(0);
  expect(versionRun.stdout.trim().length).toBeGreaterThan(0);

  // Bundled non-SEA resolution and direct-entrypoint guards prevent accidental startup execution.
  const fakeDistDir = NodePath.join(tmp.path, "dist");
  const fakeDistBin = NodePath.join(fakeDistDir, "bin.mjs");
  const fakeDistChunk = NodePath.join(fakeDistDir, "prepare-chunk.mjs");
  NodeFS.mkdirSync(fakeDistDir, { recursive: true });
  NodeFS.writeFileSync(fakeDistBin, "export {};\n");
  NodeFS.writeFileSync(fakeDistChunk, "export {};\n");

  expect(
    resolveStablePreparationWorkerEntry({
      execPath: "/usr/bin/node",
      isSea: false,
      moduleUrl: new URL(`file://${fakeDistChunk}`).href,
      entryPath: undefined,
    }),
  ).toEqual({
    command: "/usr/bin/node",
    argsPrefix: [fakeDistBin, STABLE_PREPARE_WORKER_COMMAND],
  });
  expect(
    isDirectPrepareScriptEntrypoint({
      isSea: true,
      moduleUrl: new URL("./prepare.ts", import.meta.url).href,
      entryPath: new URL("./prepare.ts", import.meta.url).pathname,
    }),
  ).toBe(false);
  expect(
    isDirectPrepareScriptEntrypoint({
      isSea: false,
      moduleUrl: "sea://virtual/prepare-chunk.mjs",
      entryPath: fakeT3,
    }),
  ).toBe(false);
  expect(
    isDirectPrepareScriptEntrypoint({
      isSea: false,
      moduleUrl: new URL(`file://${fakeDistBin}`).href,
      entryPath: fakeDistBin,
    }),
  ).toBe(false);
  expect(
    isDirectPrepareScriptEntrypoint({
      isSea: false,
      moduleUrl: new URL("./prepare.ts", import.meta.url).href,
      entryPath: new URL("./prepare.ts", import.meta.url).pathname,
    }),
  ).toBe(true);
});

effectIt.layer(NodeServices.layer)("verifyLocalArchSystemLibatomic guard", (itEffect) => {
  itEffect.effect(
    "verifies local Arch Linux x64 via ldd + pacman without dpkg-query/patchelf and refuses Ubuntu, cross-arch, and unresolved libatomic",
    () =>
      Effect.gen(function* () {
        expect(isArchLinuxOsRelease('NAME="Arch Linux"\nID=arch\n')).toBe(true);
        expect(isArchLinuxOsRelease('NAME="Arch Linux"\nID="arch"\n')).toBe(true);
        expect(isArchLinuxOsRelease('NAME="Ubuntu"\nID=ubuntu\n')).toBe(false);
        expect(isArchLinuxOsRelease('NAME="EndeavourOS"\nID=endeavouros\nID_LIKE=arch\n')).toBe(
          false,
        );

        expect(
          parsePacmanOwnerOutput(
            "/usr/lib/libatomic.so.1.2.0 is owned by libatomic 16.2.1+r23+gd564253eb6c8-1\n",
          ),
        ).toEqual({
          packageName: "libatomic",
          version: "16.2.1+r23+gd564253eb6c8-1",
        });
        expect(parsePacmanOwnerOutput("error: No package owns /tmp/fake.so")).toBeUndefined();

        using tmp = NodeFS.mkdtempDisposableSync(
          NodePath.join(NodeOS.tmpdir(), "mesura-arch-libatomic-"),
        );
        const archOsRelease = NodePath.join(tmp.path, "os-release-arch");
        const ubuntuOsRelease = NodePath.join(tmp.path, "os-release-ubuntu");
        const fakeLib = NodePath.join(tmp.path, "libatomic.so.1.2.0");
        const fakeExe = NodePath.join(tmp.path, "t3");
        NodeFS.writeFileSync(archOsRelease, 'NAME="Arch Linux"\nID=arch\n');
        NodeFS.writeFileSync(ubuntuOsRelease, 'NAME="Ubuntu"\nID=ubuntu\n');
        NodeFS.writeFileSync(fakeLib, "fake-lib");
        NodeFS.writeFileSync(fakeExe, "fake-exe");

        expect(
          isLocalArchLinuxHost({ platform: "linux", arch: "x64", osReleasePath: archOsRelease }),
        ).toBe(true);
        expect(
          isLocalArchLinuxHost({ platform: "linux", arch: "x64", osReleasePath: ubuntuOsRelease }),
        ).toBe(false);
        expect(
          isLocalArchLinuxHost({ platform: "linux", arch: "arm64", osReleasePath: archOsRelease }),
        ).toBe(false);

        const makeSpawner = (
          handler: (argv: ReadonlyArray<string>) => {
            readonly exitCode: number;
            readonly stdout?: string;
          },
        ) => {
          const calls: Array<ReadonlyArray<string>> = [];
          const spawner = ChildProcessSpawner.make((command) => {
            const argv = ChildProcess.isStandardCommand(command)
              ? [command.command, ...command.args.map(String)]
              : [];
            calls.push(argv);
            const reply = handler(argv);
            return Effect.succeed(
              ChildProcessSpawner.makeHandle({
                pid: ChildProcessSpawner.ProcessId(1),
                exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(reply.exitCode)),
                exitStatus: Effect.succeed({
                  _tag: "Exited",
                  code: ChildProcessSpawner.ExitCode(reply.exitCode),
                }),
                isRunning: Effect.succeed(false),
                kill: () => Effect.void,
                unref: Effect.succeed(Effect.void),
                stdin: Sink.drain,
                stdout: reply.stdout
                  ? Stream.make(new TextEncoder().encode(reply.stdout))
                  : Stream.empty,
                stderr: Stream.empty,
                all: Stream.empty,
                getInputFd: () => Sink.drain,
                getOutputFd: () => Stream.empty,
              }),
            );
          });
          return { calls, spawner };
        };

        const okStub = makeSpawner((argv) => {
          if (argv[0] === "ldd") {
            return { exitCode: 0, stdout: `\tlibatomic.so.1 => ${fakeLib} (0x00007f)\n` };
          }
          if (argv[0] === "pacman" && argv[1] === "-Qo") {
            return {
              exitCode: 0,
              stdout: `${fakeLib} is owned by libatomic 16.2.1+r23+gd564253eb6c8-1\n`,
            };
          }
          return { exitCode: 1 };
        });
        const verified = yield* verifyLocalArchSystemLibatomic({
          platform: "linux",
          targetKey: "linux-x64",
          hostKey: "linux-x64",
          executablePath: fakeExe,
          osReleasePath: archOsRelease,
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, okStub.spawner));
        expect(verified).toMatchObject({
          source: fakeLib,
          packageName: "libatomic",
          version: "16.2.1+r23+gd564253eb6c8-1",
        });
        expect(okStub.calls.map((c) => c[0])).toEqual(["ldd", "pacman"]);
        expect(okStub.calls.some((c) => c[0] === "dpkg-query" || c[0] === "patchelf")).toBe(false);

        const ubuntuErr = yield* verifyLocalArchSystemLibatomic({
          platform: "linux",
          targetKey: "linux-x64",
          hostKey: "linux-x64",
          executablePath: fakeExe,
          osReleasePath: ubuntuOsRelease,
        }).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, okStub.spawner),
          Effect.flip,
        );
        expect(ubuntuErr).toMatchObject({
          _tag: "CliArchiveArchLibatomicGuardError",
          reason: "non-arch-host",
        });

        const crossErr = yield* verifyLocalArchSystemLibatomic({
          platform: "linux",
          targetKey: "linux-arm64",
          hostKey: "linux-x64",
          executablePath: fakeExe,
          osReleasePath: archOsRelease,
        }).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, okStub.spawner),
          Effect.flip,
        );
        expect(crossErr).toMatchObject({
          _tag: "CliArchiveArchLibatomicGuardError",
          reason: "cross-architecture-forbidden",
        });

        const missingLibStub = makeSpawner(() => ({
          exitCode: 0,
          stdout: "\tlibatomic.so.1 => not found\n",
        }));
        const unresolvedErr = yield* verifyLocalArchSystemLibatomic({
          platform: "linux",
          targetKey: "linux-x64",
          hostKey: "linux-x64",
          executablePath: fakeExe,
          osReleasePath: archOsRelease,
        }).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, missingLibStub.spawner),
          Effect.flip,
        );
        expect(unresolvedErr).toMatchObject({
          _tag: "CliArchiveArchLibatomicGuardError",
          reason: "libatomic-unresolved",
        });
      }),
  );
});

it("preserves unchanged portable defaults and carries --use-system-libatomic and explicit desktopGlibcBuildCeiling only when requested", async () => {
  using tmp = NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "mesura-arch-prepare-"));

  // Plan preserves unchanged default portable CLI args when useSystemLibatomic=false, includes
  // --use-system-libatomic when true, never sets desktopGlibcBuildCeiling implicitly, and validates
  // explicit desktopGlibcBuildCeiling values.
  const portablePlan = planStablePreparation({
    revision: revA,
    priority: "background",
    deployHome: "/fixture/vigilia",
    trustedSource,
    version: "1.2.3",
    useSystemLibatomic: false,
  });
  expect(portablePlan.useSystemLibatomic).toBe(false);
  expect(portablePlan.serverBuildArgs).not.toContain("--use-system-libatomic");
  expect(portablePlan.desktopGlibcBuildCeiling).toBeUndefined();

  const archPlan = planStablePreparation({
    revision: revA,
    priority: "background",
    deployHome: "/fixture/vigilia",
    trustedSource,
    version: "1.2.3",
    useSystemLibatomic: true,
    desktopGlibcBuildCeiling: "2.44",
  });
  expect(archPlan.useSystemLibatomic).toBe(true);
  expect(archPlan.serverBuildArgs).toContain("--use-system-libatomic");
  expect(archPlan.desktopGlibcBuildCeiling).toBe("2.44");

  expect(() =>
    planStablePreparation({
      revision: revA,
      priority: "background",
      deployHome: "/fixture/vigilia",
      trustedSource,
      desktopGlibcBuildCeiling: "invalid",
    }),
  ).toThrow(/desktopGlibcBuildCeiling/);

  // Verify the worker passes --use-system-libatomic and explicit T3CODE_GLIBC_BUILD_CEILING only
  // when configured in the plan.
  const deployHome = NodePath.join(tmp.path, "home");
  const repoDir = NodePath.join(tmp.path, "repo");
  const worktreeDir = NodePath.join(tmp.path, "worktree");
  const toolBinDir = NodePath.join(tmp.path, "bin");
  const lockPath = NodePath.join(tmp.path, "prepare.lock");
  const cliArgsLog = NodePath.join(tmp.path, "cli-args.json");
  const desktopEnvLog = NodePath.join(tmp.path, "desktop-env.json");
  NodeFS.mkdirSync(repoDir, { recursive: true });
  NodeFS.mkdirSync(toolBinDir, { recursive: true });
  runGit(repoDir, ["init", "-q", "-b", "main"]);
  runGit(repoDir, ["remote", "add", "origin", `${trustedSource}.git`]);
  NodeFS.mkdirSync(NodePath.join(repoDir, "scripts"), { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(repoDir, "apps/server/package.json").replace(/\/package\.json$/, "") &&
      (() => {
        NodeFS.mkdirSync(NodePath.join(repoDir, "apps/server"), { recursive: true });
        return NodePath.join(repoDir, "apps/server/package.json");
      })(),
    `${JSON.stringify({ name: "t3", version: "4.0.0-arch" }, null, 2)}\n`,
  );
  NodeFS.writeFileSync(
    NodePath.join(repoDir, "scripts/build-cli-archive.ts"),
    `import * as cp from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
// Declares modern Phase 6 flag support: "use-system-libatomic"
const args = process.argv.slice(2);
fs.writeFileSync(${JSON.stringify(cliArgsLog)}, JSON.stringify(args));
const outputDir = args[args.indexOf("--output-dir") + 1];
const version = args[args.indexOf("--version") + 1];
const stem = "t3-" + version + "-linux-x64";
const stageRoot = fs.mkdtempSync(path.join(outputDir, "stage-"));
const bundle = path.join(stageRoot, stem);
fs.mkdirSync(bundle, { recursive: true });
fs.writeFileSync(path.join(bundle, "t3"), "#!/bin/sh\\necho ok\\n", { mode: 0o755 });
const tarRes = cp.spawnSync("tar", ["-czf", path.join(outputDir, stem + ".tar.gz"), "-C", stageRoot, stem]);
if (tarRes.status !== 0) process.exit(1);
fs.rmSync(stageRoot, { recursive: true, force: true });
`,
  );
  NodeFS.writeFileSync(
    NodePath.join(repoDir, "scripts/build-desktop-artifact.ts"),
    `import * as fs from "node:fs";
import * as path from "node:path";
const args = process.argv.slice(2);
fs.writeFileSync(${JSON.stringify(desktopEnvLog)}, JSON.stringify({ ceiling: process.env.T3CODE_GLIBC_BUILD_CEILING ?? null }));
const outputDir = args[args.indexOf("--output-dir") + 1];
fs.mkdirSync(outputDir, { recursive: true });
fs.writeFileSync(path.join(outputDir, "Mesura-Code-4.0.0-arch.AppImage"), "#!/bin/sh\\necho ok\\n", { mode: 0o755 });
`,
  );
  runGit(repoDir, ["add", "."]);
  runGit(repoDir, ["commit", "-q", "-m", "feat: arch flags fixture"]);
  const sha = runGit(repoDir, ["rev-parse", "HEAD"]);

  await prepareStableRevision({
    revision: sha,
    priority: "interactive",
    deployHome,
    sourceRepository: repoDir,
    trustedSource,
    worktree: worktreeDir,
    lockPath,
    useWorkload: false,
    useHostToolchain: false,
    toolBinDir,
    useSystemLibatomic: true,
    desktopGlibcBuildCeiling: "2.44",
  });
  expect(JSON.parse(NodeFS.readFileSync(cliArgsLog, "utf8"))).toContain("--use-system-libatomic");
  expect(JSON.parse(NodeFS.readFileSync(desktopEnvLog, "utf8"))).toEqual({ ceiling: "2.44" });

  // Portable mode omits --use-system-libatomic and does not invent T3CODE_GLIBC_BUILD_CEILING.
  const prevCeiling = process.env.T3CODE_GLIBC_BUILD_CEILING;
  delete process.env.T3CODE_GLIBC_BUILD_CEILING;
  try {
    await prepareStableRevision({
      revision: sha,
      priority: "interactive",
      deployHome,
      sourceRepository: repoDir,
      trustedSource,
      worktree: worktreeDir,
      lockPath,
      useWorkload: false,
      useHostToolchain: false,
      toolBinDir,
      useSystemLibatomic: false,
    });
  } finally {
    if (prevCeiling !== undefined) process.env.T3CODE_GLIBC_BUILD_CEILING = prevCeiling;
  }
  expect(JSON.parse(NodeFS.readFileSync(cliArgsLog, "utf8"))).not.toContain(
    "--use-system-libatomic",
  );
  expect(JSON.parse(NodeFS.readFileSync(desktopEnvLog, "utf8"))).toEqual({ ceiling: null });

  // P1-9: Earlier pinned revisions whose build-cli-archive.ts strictly rejects unknown flags
  // (like --use-system-libatomic) MUST succeed by preserving the earlier portable invocation.
  const legacyArgsLog = NodePath.join(tmp.path, "legacy-cli-args.json");
  NodeFS.writeFileSync(
    NodePath.join(repoDir, "scripts/build-cli-archive.ts"),
    `import * as cp from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
const allowedFlags = new Set(["--platform", "--arch", "--version", "--output-dir", "--resource-monitor-dir"]);
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i += 1) {
  const token = args[i];
  if (token.startsWith("--")) {
    if (!allowedFlags.has(token)) {
      process.stderr.write("Unknown flag: " + token + "\\n");
      process.exit(2);
    }
    i += 1;
  }
}
fs.writeFileSync(${JSON.stringify(legacyArgsLog)}, JSON.stringify(args));
const outputDir = args[args.indexOf("--output-dir") + 1];
const version = args[args.indexOf("--version") + 1];
const stem = "t3-" + version + "-linux-x64";
const stageRoot = fs.mkdtempSync(path.join(outputDir, "stage-"));
const bundle = path.join(stageRoot, stem);
fs.mkdirSync(bundle, { recursive: true });
fs.writeFileSync(path.join(bundle, "t3"), "#!/bin/sh\\necho legacy-ok\\n", { mode: 0o755 });
const tarRes = cp.spawnSync("tar", ["-czf", path.join(outputDir, stem + ".tar.gz"), "-C", stageRoot, stem]);
if (tarRes.status !== 0) process.exit(1);
fs.rmSync(stageRoot, { recursive: true, force: true });
`,
  );
  runGit(repoDir, ["add", "scripts/build-cli-archive.ts"]);
  runGit(repoDir, ["commit", "-q", "-m", "feat: earlier pinned archive CLI without arch flag"]);
  const legacySha = runGit(repoDir, ["rev-parse", "HEAD"]);

  const legacyPrepared = await prepareStableRevision({
    revision: legacySha,
    priority: "interactive",
    deployHome,
    sourceRepository: repoDir,
    trustedSource,
    worktree: worktreeDir,
    lockPath,
    useWorkload: false,
    useHostToolchain: false,
    toolBinDir,
    useSystemLibatomic: true,
  });
  expect(legacyPrepared.revision).toBe(legacySha);
  const legacyArgs = JSON.parse(
    NodeFS.readFileSync(legacyArgsLog, "utf8"),
  ) as ReadonlyArray<string>;
  expect(legacyArgs).not.toContain("--use-system-libatomic");
});
