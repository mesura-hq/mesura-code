// oxlint-disable effecttsgo/node-builtin-import -- Exercises real isolated Vigilia serviceLauncher processes, synthetic packages, and launcher-owned cutover/recovery.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { expect, it } from "vite-plus/test";
import {
  stableUpdatePaths,
  readSelectedRevisionFile,
  readStableUpdateAttemptState,
} from "@t3tools/shared/stableUpdateInstaller";

import { parseServiceLauncherArgs } from "../cli/serviceLauncher.ts";
import { Launcher, main as runServiceLauncherMain } from "../serviceLauncher.ts";
import { SERVICE_LAUNCHER_PROTOCOL } from "../cloud/serviceProtocol.ts";
import { STABLE_LAUNCHER_CONTROL_ENV } from "./vigiliaLauncherCutover.ts";

const revV1 = "1".repeat(40);
const revV2 = "2".repeat(40);

function createSyntheticServerRuntime(input: {
  readonly baseDir: string;
  readonly revision: string;
  readonly startsLog: string;
  readonly mode?: "normal" | "initiate-cutover";
  readonly cutoverRequest?: {
    readonly attemptId: string;
    readonly requestFile: string;
    readonly installerCommand: string;
    readonly installerArgs: ReadonlyArray<string>;
  };
}) {
  const paths = stableUpdatePaths(input.baseDir);
  const revDir = paths.revisionDir(input.revision);
  NodeFS.mkdirSync(revDir, { recursive: true });
  const entryPath = NodePath.join(revDir, "runtime.mjs");
  const source = `#!/usr/bin/env node
import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import { readCurrentProcessIdentity } from ${JSON.stringify(NodePath.resolve(import.meta.dirname, "../../../../packages/shared/src/stableUpdateInstaller.ts"))};

const revision = ${JSON.stringify(input.revision)};
const startsLog = ${JSON.stringify(input.startsLog)};
const controlEnv = process.env[${JSON.stringify(STABLE_LAUNCHER_CONTROL_ENV)}] ?? "";
fs.appendFileSync(startsLog, JSON.stringify({ revision, pid: process.pid, controlEnv }) + "\\n");

// Start a loopback control server speaking /_mesura/stable-update/status and /recover,
// and publish active-ready if launched under STABLE_UPDATE_ACTIVE_CONTEXT.
const activeCtxRaw = process.env.MESURA_STABLE_UPDATE_ACTIVE_CONTEXT;
const selfId = readCurrentProcessIdentity();
const baseDir = ${JSON.stringify(input.baseDir)};
const stateDir = path.join(baseDir, "userdata");
const statusServer = http.createServer((req, res) => {
  if (req.url === "/_mesura/stable-update/recover") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ recovered: true, present: false, revision }));
    return;
  }
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({
    ok: true,
    revision,
    baseDir,
    stateDir,
    pid: selfId.pid,
    startTime: selfId.startTime,
    role: "vigilia",
  }));
});
statusServer.listen(0, "127.0.0.1", () => {
  const addr = statusServer.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  if (activeCtxRaw) {
    const ctx = JSON.parse(activeCtxRaw);
    fs.writeFileSync(
      ctx.readyFile,
      JSON.stringify({
        type: "active-ready",
        attemptId: ctx.attemptId,
        revision,
        role: ctx.role,
        baseDir: ctx.baseDir,
        stateDir: path.join(ctx.baseDir, "userdata"),
        nonce: ctx.nonce,
        pid: selfId.pid,
        startTime: selfId.startTime,
        environmentId: "env-vigilia-test",
        origin: "http://127.0.0.1:" + port,
        controlToken: "test-token",
        phase1Recovered: true,
      }),
    );
  }
  process.send?.({ type: "test-started", revision, controlEnv });
});

${
  input.mode === "initiate-cutover" && input.cutoverRequest !== undefined
    ? `
process.on("message", (msg) => {
  if (msg && msg.type === "mesura-stable-cutover-seal" && msg.attemptId === ${JSON.stringify(input.cutoverRequest.attemptId)}) {
    process.send?.({
      type: "mesura-stable-cutover-sealed",
      attemptId: msg.attemptId,
      ok: true,
      startedAt: new Date().toISOString(),
    });
  }
  if (msg && msg.type === "mesura-stable-cutover-result") {
    fs.appendFileSync(startsLog, JSON.stringify({ cutoverResult: msg }) + "\\n");
  }
});
setTimeout(() => {
  process.send?.({
    type: "mesura-stable-cutover-request",
    attemptId: ${JSON.stringify(input.cutoverRequest.attemptId)},
    requestFile: ${JSON.stringify(input.cutoverRequest.requestFile)},
    installerCommand: ${JSON.stringify(input.cutoverRequest.installerCommand)},
    installerArgs: ${JSON.stringify(input.cutoverRequest.installerArgs)},
  });
}, 60);
`
    : ""
}

process.on("SIGTERM", () => {
  statusServer.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 100).unref();
});
setInterval(() => {}, 1_000);
`;
  NodeFS.writeFileSync(entryPath, source, { mode: 0o755 });
  const sha256 = NodeCrypto.createHash("sha256").update(source).digest("hex");
  NodeFS.writeFileSync(
    NodePath.join(revDir, "manifest.json"),
    JSON.stringify({
      product: "mesura-code",
      channel: "stable",
      revision: input.revision,
      role: "vigilia",
      // oxlint-disable-next-line t3code/no-global-process-runtime -- Synthetic test package manifest matches running host OS/arch.
      platform: NodeOS.platform(),
      // oxlint-disable-next-line t3code/no-global-process-runtime -- Synthetic test package manifest matches running host OS/arch.
      arch: NodeOS.arch(),
      entrypoint: "runtime.mjs",
      sha256,
    }),
  );
  return { revDir, entryPath, sha256 };
}

it("P1-2 & P1-3: serviceLauncher boots from systemd --base-dir without T3CODE_HOME and supervises cutover and installer death as the single launch authority", async () => {
  using tmp = NodeFS.mkdtempDisposableSync(
    NodePath.join(NodeOS.tmpdir(), "mesura-launcher-cutover-"),
  );
  const baseDir = NodePath.join(tmp.path, ".mesura-code");
  NodeFS.mkdirSync(NodePath.join(baseDir, "userdata"), { recursive: true });
  const paths = stableUpdatePaths(baseDir);
  NodeFS.mkdirSync(paths.root, { recursive: true });

  // Verify the shipped systemd unit ExecStart parses cleanly into baseDir even with T3CODE_HOME unset.
  const unitText = NodeFS.readFileSync(
    NodePath.resolve(
      import.meta.dirname,
      "../../../../scripts/mesura-channel/systemd/mesura-vigilia-stable.service",
    ),
    "utf8",
  );
  const execStart = unitText
    .split(/\r?\n/u)
    .find((line) => line.startsWith("ExecStart="))!
    .slice("ExecStart=".length)
    .replaceAll("%h", tmp.path)
    .trim()
    .split(/\s+/u);
  expect(execStart[1]).toBe("__service-launcher");
  const parsedArgs = parseServiceLauncherArgs(execStart.slice(2));
  expect(parsedArgs?.baseDir).toBe(baseDir);

  // 1. Happy-path launcher-owned cutover: v1 requests cutover -> launcher stays alive ->
  //    stops v1 cleanly -> installer switches symlink + requests launcher-start-active ->
  //    launcher spawns v2 as the single active child -> installer exits 0.
  const startsLog = NodePath.join(tmp.path, "starts.jsonl");
  const attemptId = "cutover-happy-1";
  const attemptPaths = stableUpdatePaths(baseDir, attemptId);
  NodeFS.mkdirSync(attemptPaths.attemptDir!, { recursive: true });
  const requestFile = NodePath.join(attemptPaths.attemptDir!, "handoff-request.json");
  NodeFS.writeFileSync(requestFile, JSON.stringify({ attemptId }));

  const v2 = createSyntheticServerRuntime({
    baseDir,
    revision: revV2,
    startsLog,
  });

  const fakeInstaller = NodePath.join(tmp.path, "fake-installer.mjs");
  NodeFS.writeFileSync(
    fakeInstaller,
    `import * as fs from "node:fs";
import * as path from "node:path";
const attemptId = ${JSON.stringify(attemptId)};
const baseDir = ${JSON.stringify(baseDir)};
const v2Rev = ${JSON.stringify(revV2)};
const v2Dir = ${JSON.stringify(v2.revDir)};
const v2Entry = ${JSON.stringify(v2.entryPath)};
const launcherOwned = process.argv.includes("--launcher-owned");
if (!launcherOwned) process.exit(90);

process.on("message", (msg) => {
  if (!msg || msg.attemptId !== attemptId) return;
  if (msg.type === "handoff-confirm-alive") {
    process.send({ type: "handoff-alive", attemptId });
    return;
  }
  if (msg.type === "handoff-commit" && msg.ok === true) {
    process.send({ type: "handoff-owned", attemptId });
    // Switch selected revision and current symlink, then delegate active launch to serviceLauncher.
    const stableRoot = path.join(baseDir, "runtime", "stable-update");
    fs.writeFileSync(path.join(stableRoot, "selected-revision"), v2Rev + "\\n");
    fs.rmSync(path.join(stableRoot, "current"), { force: true });
    fs.symlinkSync(v2Dir, path.join(stableRoot, "current"));
    process.send({
      type: "launcher-start-active",
      attemptId,
      revision: v2Rev,
      mode: "target",
      command: v2Entry,
      args: [],
    });
    return;
  }
  if (msg.type === "launcher-start-active-result") {
    fs.writeFileSync(${JSON.stringify(NodePath.join(tmp.path, "installer-done.json"))}, JSON.stringify(msg));
    process.exit(msg.ok ? 0 : 91);
  }
});
setTimeout(() => {
  process.send({ type: "handoff-ready", attemptId });
}, 20);
`,
  );

  const v1 = createSyntheticServerRuntime({
    baseDir,
    revision: revV1,
    startsLog,
    mode: "initiate-cutover",
    cutoverRequest: {
      attemptId,
      requestFile,
      installerCommand: process.execPath,
      installerArgs: [fakeInstaller, "--request-file", requestFile],
    },
  });
  NodeFS.symlinkSync(v1.revDir, paths.currentLink);
  NodeFS.writeFileSync(paths.selectedRevisionFile, `${revV1}\n`);

  const launcher1 = new Launcher(
    baseDir,
    { protocol: SERVICE_LAUNCHER_PROTOCOL, activeVersion: "0.0.0" },
    { environment: { PATH: process.env.PATH } },
  );
  const run1 = launcher1.run();
  await expect
    .poll(() => NodeFS.existsSync(NodePath.join(tmp.path, "installer-done.json")), {
      timeout: 8_000,
    })
    .toBe(true);
  expect(
    JSON.parse(NodeFS.readFileSync(NodePath.join(tmp.path, "installer-done.json"), "utf8")),
  ).toMatchObject({ ok: true });
  await launcher1.stop("SIGTERM");
  await run1;

  const events1 = NodeFS.readFileSync(startsLog, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  expect(events1[0]).toMatchObject({ revision: revV1, controlEnv: "1" });
  expect(events1.some((e) => e.revision === revV2 && e.controlEnv === "1")).toBe(true);
  expect(await readSelectedRevisionFile(baseDir)).toBe(revV2);

  // 2. Installer death mid-cutover (before confirmation): launcher stays alive, runs recovery,
  //    rolls back to v1, and starts v1 as the single active child!
  const crashAttemptId = "cutover-crash-2";
  const crashPaths = stableUpdatePaths(baseDir, crashAttemptId);
  NodeFS.mkdirSync(crashPaths.attemptDir!, { recursive: true });
  const crashRequestFile = NodePath.join(crashPaths.attemptDir!, "handoff-request.json");
  NodeFS.writeFileSync(crashRequestFile, JSON.stringify({ attemptId: crashAttemptId }));

  const crashStartsLog = NodePath.join(tmp.path, "crash-starts.jsonl");
  const crashingInstaller = NodePath.join(tmp.path, "crash-installer.mjs");
  NodeFS.writeFileSync(
    crashingInstaller,
    `import * as fs from "node:fs";
import * as path from "node:path";
const attemptId = ${JSON.stringify(crashAttemptId)};
const attemptStateFile = ${JSON.stringify(crashPaths.attemptStateFile!)};
const activeAttemptFile = ${JSON.stringify(paths.activeAttemptFile)};
const prevRev = ${JSON.stringify(revV1)};
const targetRev = ${JSON.stringify(revV2)};
const prevDir = ${JSON.stringify(v1.revDir)};
const prevEntry = ${JSON.stringify(v1.entryPath)};
const targetDir = ${JSON.stringify(v2.revDir)};
const targetEntry = ${JSON.stringify(v2.entryPath)};
process.on("message", (msg) => {
  if (!msg || msg.attemptId !== attemptId) return;
  if (msg.type === "handoff-confirm-alive") {
    process.send({ type: "handoff-alive", attemptId });
    return;
  }
  if (msg.type === "handoff-commit" && msg.ok === true) {
    fs.mkdirSync(path.dirname(attemptStateFile), { recursive: true });
    fs.writeFileSync(
      attemptStateFile,
      JSON.stringify({
        version: 1,
        attemptId,
        role: "vigilia",
        previousRevision: prevRev,
        targetRevision: targetRev,
        packageId: "vigilia:" + targetRev + ":aaaaaaaaaaaa",
        packageDirectory: targetDir,
        databasePaths: [],
        phase: "preparing-shutdown",
        shutdownConfirmed: false,
        snapshotComplete: false,
        startedAt: new Date().toISOString(),
        previousTarget: {
          revision: prevRev,
          revisionDir: prevDir,
          entrypointPath: prevEntry,
        },
        stagedTarget: {
          revision: targetRev,
          revisionDir: targetDir,
          entrypoint: "runtime.mjs",
          entrypointPath: targetEntry,
          sha256: ${JSON.stringify(v2.sha256)},
          packageId: "vigilia:" + targetRev + ":aaaaaaaaaaaa",
        },
        launchSpec: {
          previousActiveCommand: prevEntry,
          previousActiveArgs: [],
        },
        retriedThreadIds: [],
        updatedAt: new Date().toISOString(),
      }, null, 2),
    );
    fs.writeFileSync(
      activeAttemptFile,
      JSON.stringify({
        attemptId,
        role: "vigilia",
        updatedAt: new Date().toISOString(),
      }, null, 2),
    );
    process.send({ type: "handoff-owned", attemptId });
    process.exit(73);
  }
});
setTimeout(() => {
  process.send({ type: "handoff-ready", attemptId });
}, 20);
`,
  );

  // Point current back to v1 that triggers the crashing installer, and create a fresh v1 binary
  // that logs to crashStartsLog on restart after recovery.
  const v1CrashTrigger = createSyntheticServerRuntime({
    baseDir,
    revision: revV1,
    startsLog: crashStartsLog,
    mode: "initiate-cutover",
    cutoverRequest: {
      attemptId: crashAttemptId,
      requestFile: crashRequestFile,
      installerCommand: process.execPath,
      installerArgs: [crashingInstaller, "--request-file", crashRequestFile],
    },
  });
  // Actually swap v1 to plain non-triggering after first boot? Even simpler: make the trigger only fire once via a marker file!
  const triggerOnceMarker = NodePath.join(tmp.path, "triggered-once");
  const patchedV1Source = NodeFS.readFileSync(v1CrashTrigger.entryPath, "utf8").replace(
    "setTimeout(() => {",
    `setTimeout(() => {\n  if (fs.existsSync(${JSON.stringify(triggerOnceMarker)})) return;\n  fs.writeFileSync(${JSON.stringify(triggerOnceMarker)}, "1");`,
  );
  NodeFS.writeFileSync(v1CrashTrigger.entryPath, patchedV1Source, { mode: 0o755 });
  const patchedSha = NodeCrypto.createHash("sha256").update(patchedV1Source).digest("hex");
  NodeFS.writeFileSync(
    NodePath.join(v1CrashTrigger.revDir, "manifest.json"),
    JSON.stringify({
      product: "mesura-code",
      channel: "stable",
      revision: revV1,
      role: "vigilia",
      // oxlint-disable-next-line t3code/no-global-process-runtime -- Synthetic test package manifest matches running host OS/arch.
      platform: NodeOS.platform(),
      // oxlint-disable-next-line t3code/no-global-process-runtime -- Synthetic test package manifest matches running host OS/arch.
      arch: NodeOS.arch(),
      entrypoint: "runtime.mjs",
      sha256: patchedSha,
    }),
  );
  NodeFS.rmSync(paths.currentLink, { force: true });
  NodeFS.symlinkSync(v1CrashTrigger.revDir, paths.currentLink);
  NodeFS.writeFileSync(paths.selectedRevisionFile, `${revV1}\n`);

  const launcher2 = new Launcher(
    baseDir,
    { protocol: SERVICE_LAUNCHER_PROTOCOL, activeVersion: "0.0.0" },
    { environment: { PATH: process.env.PATH } },
  );
  const run2 = launcher2.run();
  let run2Error: unknown;
  void run2.catch((err) => {
    run2Error = err;
  });
  await expect
    .poll(
      () => {
        if (run2Error !== undefined) throw run2Error;
        return (
          NodeFS.existsSync(crashPaths.attemptStateFile!) &&
          NodeFS.readFileSync(crashPaths.attemptStateFile!, "utf8").includes(
            '"phase": "rolled-back"',
          )
        );
      },
      { timeout: 8_000 },
    )
    .toBe(true);
  await launcher2.stop("SIGTERM");
  await run2;

  const finalCrashState = await readStableUpdateAttemptState(baseDir, crashAttemptId);
  expect(finalCrashState?.phase).toBe("rolled-back");
  expect(await readSelectedRevisionFile(baseDir)).toBe(revV1);
  const crashEvents = NodeFS.readFileSync(crashStartsLog, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  expect(crashEvents.filter((e) => e.revision === revV1).length).toBeGreaterThanOrEqual(2);

  // 3. serviceLauncher.main({ baseDir }) starts without T3CODE_HOME and without service-state.json.
  const prevT3Home = process.env.T3CODE_HOME;
  delete process.env.T3CODE_HOME;
  const bootLog = NodePath.join(tmp.path, "boot-main.jsonl");
  const bootDir = NodePath.join(tmp.path, "boot-home");
  NodeFS.mkdirSync(NodePath.join(bootDir, "userdata"), { recursive: true });
  const bootPaths = stableUpdatePaths(bootDir);
  NodeFS.mkdirSync(bootPaths.root, { recursive: true });
  const v1Boot = createSyntheticServerRuntime({
    baseDir: bootDir,
    revision: revV1,
    startsLog: bootLog,
  });
  NodeFS.symlinkSync(v1Boot.revDir, bootPaths.currentLink);
  NodeFS.writeFileSync(bootPaths.selectedRevisionFile, `${revV1}\n`);

  try {
    const mainPromise = runServiceLauncherMain({ baseDir: bootDir });
    await expect.poll(() => NodeFS.existsSync(bootLog), { timeout: 8_000 }).toBe(true);
    process.emit("SIGTERM", "SIGTERM");
    await mainPromise;
    expect(NodeFS.readFileSync(bootLog, "utf8")).toContain(`"revision":"${revV1}"`);
  } finally {
    if (prevT3Home !== undefined) {
      process.env.T3CODE_HOME = prevT3Home;
    }
  }
});
