// oxlint-disable effecttsgo/node-builtin-import -- Exercises the Electron-free Linux desktop stable-update launcher in plain Node.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import { expect, it } from "vite-plus/test";

import {
  readLatestActiveReadyRecord,
  readLinuxProcessStartTime,
  readStableUpdateAttemptState,
  STABLE_UPDATE_ACTIVE_CONTEXT_ENV,
  STABLE_UPDATE_REVISION_ENV,
  STABLE_UPDATE_ROLE_ENV,
  STABLE_UPDATE_TRIAL_CONTEXT_ENV,
  stableUpdatePaths,
  tryAcquireSqliteExclusiveLock,
  writeSelectedRevisionFile,
} from "@t3tools/shared/stableUpdateInstaller";
import { replaceFileDurably } from "@t3tools/shared/stableUpdateSnapshot";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopState from "../app/DesktopState.ts";
import * as DesktopBackendPool from "../backend/DesktopBackendPool.ts";
import * as DesktopSshEnvironment from "../ssh/DesktopSshEnvironment.ts";
import * as DesktopUpdates from "./DesktopUpdates.ts";
import {
  buildDesktopAppImageTrialArgs,
  classifyDesktopTrialLaunch,
  resolvePackagedServerEntryPath,
  runDesktopAppImageTrial,
} from "./StableUpdateAppImageTrial.ts";
import {
  activateLocalStableUpdate,
  handoffLocalStableUpdate,
} from "./StableUpdateDesktopBridge.ts";
import {
  MESURA_DESKTOP_TRIAL_FLAG,
  recoverPendingDesktopStableUpdate,
  runStableUpdate,
  spawnDetachedDesktopStableUpdate,
} from "./StableUpdateLauncher.ts";
import { makeHarness } from "./updatesTestHarness.ts";

const rev1 = "1".repeat(40);
const rev2 = "2".repeat(40);
const rev3 = "3".repeat(40);
const FIXED_NOW_ISO = "2026-12-20T12:00:00.000Z";
const FIXED_NOW_MS = 1_797_768_000_000;

function buildSyntheticDesktopAppImage(options: {
  readonly logFile: string;
  readonly revision: string;
  readonly failActiveReadiness?: boolean;
}): string {
  return `#!${process.execPath}
const fs = require("node:fs");

const logFile = ${JSON.stringify(options.logFile)};
const rev = ${JSON.stringify(options.revision)};
const trialRaw = process.env[${JSON.stringify(STABLE_UPDATE_TRIAL_CONTEXT_ENV)}];
const activeRaw = process.env[${JSON.stringify(STABLE_UPDATE_ACTIVE_CONTEXT_ENV)}];

function readStartTime(pid) {
  const boot = fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  const stat = fs.readFileSync("/proc/" + pid + "/stat", "utf8");
  const fields = stat.slice(stat.lastIndexOf(")") + 2).trim().split(/\\s+/);
  return boot + ":" + fields[19];
}

if (trialRaw) {
  const hasFlag = process.argv.includes(${JSON.stringify(MESURA_DESKTOP_TRIAL_FLAG)});
  fs.appendFileSync(logFile, "trial:" + rev + ":flag=" + String(hasFlag) + "\\n");
  if (!hasFlag) process.exit(2);
  const ctx = JSON.parse(trialRaw);
  process.on("message", (m) => { if (m && m.type === "stop") process.exit(0); });
  process.send?.({
    type: "prepared",
    updateId: ctx.attemptId,
    revision: ctx.revision,
    role: ctx.role,
    baseDir: ctx.baseDir,
    nonce: ctx.nonce,
  });
  setInterval(() => {}, 60_000);
} else if (activeRaw) {
  fs.appendFileSync(logFile, "active:" + rev + "\\n");
  if (${JSON.stringify(options.failActiveReadiness === true)}) {
    process.exit(0);
  }
  const ctx = JSON.parse(activeRaw);
  const startTime = readStartTime(process.pid);
  const tmp = ctx.readyFile + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify({
    type: "active-ready",
    attemptId: ctx.attemptId,
    revision: rev,
    role: ctx.role,
    baseDir: ctx.baseDir,
    nonce: ctx.nonce,
    pid: process.pid,
    startTime,
    phase1Recovered: true,
  }));
  fs.renameSync(tmp, ctx.readyFile);
  const timer = setTimeout(() => process.exit(0), 15_000);
  process.on("SIGTERM", () => { clearTimeout(timer); process.exit(0); });
} else {
  process.exit(2);
}
`;
}

function writeDesktopPackage(packageDir: string, revision: string, body: string) {
  NodeFS.mkdirSync(packageDir, { recursive: true });
  const entrypoint = "Mesura-Code.AppImage";
  NodeFS.writeFileSync(NodePath.join(packageDir, entrypoint), body, { mode: 0o700 });
  const sha256 = NodeCrypto.createHash("sha256").update(body).digest("hex");
  const packageId = `desktop:${revision}:${sha256.slice(0, 12)}`;
  NodeFS.writeFileSync(
    NodePath.join(packageDir, "manifest.json"),
    JSON.stringify({
      product: "mesura-code",
      channel: "stable",
      revision,
      // oxlint-disable-next-line t3code/no-global-process-runtime -- Plain Node integration test without Effect runtime.
      platform: process.platform,
      // oxlint-disable-next-line t3code/no-global-process-runtime -- Plain Node integration test without Effect runtime.
      arch: process.arch,
      role: "desktop",
      entrypoint,
      artifactKind: "linux-appimage",
      sha256,
      packageId,
    }),
  );
  return { sha256, packageId };
}

function initDatabases(baseDir: string) {
  const userdata = NodePath.join(baseDir, "userdata");
  NodeFS.mkdirSync(userdata, { recursive: true });
  const paths = ["state.sqlite", "statev2.sqlite"].map((name) => NodePath.join(userdata, name));
  for (const dbPath of paths) {
    using db = new NodeSqlite.DatabaseSync(dbPath);
    db.exec("PRAGMA journal_mode = WAL; CREATE TABLE events (event TEXT NOT NULL);");
    db.exec("INSERT INTO events VALUES ('desktop-initial')");
  }
  return paths;
}

async function stopActiveReadyChild(baseDir: string, attemptId: string) {
  const ready = await readLatestActiveReadyRecord(baseDir, attemptId);
  if (ready === undefined) return;
  const currentStart = readLinuxProcessStartTime(ready.pid);
  if (currentStart === ready.startTime) {
    try {
      process.kill(ready.pid, "SIGTERM");
    } catch {}
  }
}

it("preserves each upgrade's previous artifact independently across sequential Linux desktop updates with real trial and active readiness", async () => {
  using root = NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "mesura-desktop-real-"));
  const baseDir = NodePath.join(root.path, "home");
  const logFile = NodePath.join(root.path, "starts.log");
  const artifactPath = NodePath.join(root.path, "Applications", "Mesura-Code.AppImage");
  const v1Body = buildSyntheticDesktopAppImage({ logFile, revision: rev1 });
  NodeFS.mkdirSync(NodePath.dirname(artifactPath), { recursive: true });
  NodeFS.writeFileSync(artifactPath, v1Body, { mode: 0o700 });
  await writeSelectedRevisionFile(baseDir, rev1);
  const databases = initDatabases(baseDir);

  const pkg2Dir = NodePath.join(root.path, "pkg2");
  const pkg2Body = buildSyntheticDesktopAppImage({ logFile, revision: rev2 });
  writeDesktopPackage(pkg2Dir, rev2, pkg2Body);

  try {
    const upgrade1 = await runStableUpdate({
      action: "activate",
      attemptId: "desktop-upgrade-1",
      baseDir,
      packageDirectory: pkg2Dir,
      databasePaths: databases,
      installArtifactPath: artifactPath,
      preflightNowMs: FIXED_NOW_MS,
      preflightEvidence: {
        unsavedDrafts: [],
        activeTerminals: [],
        inUse: false,
        recordedAt: FIXED_NOW_ISO,
      },
    });
    expect(upgrade1).toEqual({ status: "committed", revision: rev2 });
    expect(NodeFS.readFileSync(artifactPath, "utf8")).toBe(pkg2Body);
    expect(NodeFS.readFileSync(`${artifactPath}.prev`, "utf8")).toBe(v1Body);

    const pkg3Dir = NodePath.join(root.path, "pkg3");
    const pkg3Body = buildSyntheticDesktopAppImage({ logFile, revision: rev3 });
    writeDesktopPackage(pkg3Dir, rev3, pkg3Body);

    const upgrade2 = await runStableUpdate({
      action: "activate",
      attemptId: "desktop-upgrade-2",
      baseDir,
      packageDirectory: pkg3Dir,
      databasePaths: databases,
      installArtifactPath: artifactPath,
      preflightNowMs: FIXED_NOW_MS,
      preflightEvidence: {
        unsavedDrafts: [],
        activeTerminals: [],
        inUse: false,
        recordedAt: FIXED_NOW_ISO,
      },
    });
    expect(upgrade2).toEqual({ status: "committed", revision: rev3 });
    expect(NodeFS.readFileSync(artifactPath, "utf8")).toBe(pkg3Body);
    expect(NodeFS.readFileSync(`${artifactPath}.prev`, "utf8")).toBe(pkg2Body);
    expect(NodeFS.readFileSync(logFile, "utf8").trim().split("\n")).toEqual([
      `trial:${rev2}:flag=true`,
      `active:${rev2}`,
      `trial:${rev3}:flag=true`,
      `active:${rev3}`,
    ]);
  } finally {
    await stopActiveReadyChild(baseDir, "desktop-upgrade-1");
    await stopActiveReadyChild(baseDir, "desktop-upgrade-2");
  }
});

it("runs standalone via CLI without Electron and recovers a confirmed update even when the source packageDirectory is deleted", async () => {
  using root = NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "mesura-desktop-cli-"));
  const baseDir = NodePath.join(root.path, "home");
  const logFile = NodePath.join(root.path, "starts.log");
  const artifactPath = NodePath.join(root.path, "Applications", "Mesura-Code.AppImage");
  NodeFS.mkdirSync(NodePath.dirname(artifactPath), { recursive: true });
  NodeFS.writeFileSync(artifactPath, "previous-v1", { mode: 0o700 });
  await writeSelectedRevisionFile(baseDir, rev1);
  const databases = initDatabases(baseDir);

  const pkg2Dir = NodePath.join(root.path, "pkg2");
  const candidateBody = buildSyntheticDesktopAppImage({ logFile, revision: rev2 });
  const { sha256, packageId } = writeDesktopPackage(pkg2Dir, rev2, candidateBody);

  const attemptId = "desktop-interrupted-confirmed";
  const paths = stableUpdatePaths(baseDir, attemptId);
  const stagedRevDir = paths.revisionDir(rev2);
  NodeFS.mkdirSync(stagedRevDir, { recursive: true });
  const stagedEntry = NodePath.join(stagedRevDir, "Mesura-Code.AppImage");
  NodeFS.writeFileSync(stagedEntry, candidateBody, { mode: 0o700 });
  NodeFS.mkdirSync(paths.attemptDir!, { recursive: true });
  NodeFS.writeFileSync(NodePath.join(paths.attemptDir!, "previous-artifact"), "previous-v1", {
    mode: 0o700,
  });
  await replaceFileDurably(
    paths.attemptStateFile!,
    JSON.stringify({
      version: 1,
      attemptId,
      role: "desktop",
      previousRevision: rev1,
      targetRevision: rev2,
      packageId,
      packageDirectory: pkg2Dir,
      databasePaths: databases,
      phase: "confirmed",
      shutdownConfirmed: true,
      snapshotComplete: true,
      confirmedAt: "2026-12-20T00:00:00Z",
      stagedTarget: {
        revision: rev2,
        revisionDir: stagedRevDir,
        entrypoint: "Mesura-Code.AppImage",
        entrypointPath: stagedEntry,
        sha256,
        packageId,
        artifactKind: "linux-appimage",
      },
      launchSpec: {
        installArtifactPath: artifactPath,
      },
      retriedThreadIds: [],
      updatedAt: "2026-12-20T00:00:00Z",
    }),
  );
  await replaceFileDurably(
    paths.activeAttemptFile,
    JSON.stringify({ attemptId, role: "desktop", updatedAt: "2026-12-20T00:00:00Z" }),
  );
  // Delete the original source package directory completely before recovery.
  NodeFS.rmSync(pkg2Dir, { recursive: true, force: true });

  const requestFile = NodePath.join(root.path, "recover-request.json");
  NodeFS.writeFileSync(
    requestFile,
    JSON.stringify({
      action: "recover",
      attemptId,
      baseDir,
      databasePaths: databases,
      installArtifactPath: artifactPath,
    }),
  );
  const entry = NodeURL.fileURLToPath(new URL("./StableUpdateLauncher.ts", import.meta.url));
  try {
    const result = NodeChildProcess.spawnSync(
      process.execPath,
      [entry, "--request-file", requestFile],
      { encoding: "utf8" },
    );
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout.trim())).toEqual({ status: "committed", revision: rev2 });
    // Must install candidate bytes (never overwrite with previous-v1) and boot active candidate.
    expect(NodeFS.readFileSync(artifactPath, "utf8")).toBe(candidateBody);
    expect(NodeFS.readFileSync(logFile, "utf8").trim().split("\n")).toEqual([`active:${rev2}`]);
    expect(
      await recoverPendingDesktopStableUpdate(baseDir, { installArtifactPath: artifactPath }),
    ).toBeUndefined();
  } finally {
    await stopActiveReadyChild(baseDir, attemptId);
  }
});

it("old attempt retry-thread never downgrades a newer selected revision", async () => {
  using root = NodeFS.mkdtempDisposableSync(
    NodePath.join(NodeOS.tmpdir(), "mesura-desktop-old-retry-"),
  );
  const baseDir = NodePath.join(root.path, "home");
  const artifactPath = NodePath.join(root.path, "Applications", "Mesura-Code.AppImage");
  NodeFS.mkdirSync(NodePath.dirname(artifactPath), { recursive: true });
  NodeFS.writeFileSync(artifactPath, "v3-bytes", { mode: 0o700 });
  await writeSelectedRevisionFile(baseDir, rev3);
  const databases = initDatabases(baseDir);

  const oldAttemptId = "desktop-old-attempt-1";
  const paths = stableUpdatePaths(baseDir, oldAttemptId);
  await replaceFileDurably(
    paths.attemptStateFile!,
    JSON.stringify({
      version: 1,
      attemptId: oldAttemptId,
      role: "desktop",
      previousRevision: rev1,
      targetRevision: rev2,
      packageId: `desktop:${rev2}:000000000000`,
      packageDirectory: NodePath.join(root.path, "deleted-pkg2"),
      databasePaths: databases,
      phase: "committed",
      shutdownConfirmed: true,
      snapshotComplete: true,
      confirmedAt: "2026-12-20T00:00:00Z",
      retriedThreadIds: [],
      updatedAt: "2026-12-20T00:00:00Z",
    }),
  );

  const outcome = await runStableUpdate({
    action: "retry-thread",
    attemptId: oldAttemptId,
    baseDir,
    databasePaths: databases,
    installArtifactPath: artifactPath,
    threadId: "pending-thread",
  });
  expect(outcome.status).toBe("refused");
  expect(outcome.revision).toBe(rev3);
  expect(NodeFS.readFileSync(stableUpdatePaths(baseDir).selectedRevisionFile, "utf8").trim()).toBe(
    rev3,
  );
  expect(NodeFS.readFileSync(artifactPath, "utf8")).toBe("v3-bytes");
});

it("retains forward-recovery state if desktop active readiness fails after confirmation and refuses incomplete restore without state", async () => {
  using root = NodeFS.mkdtempDisposableSync(
    NodePath.join(NodeOS.tmpdir(), "mesura-desktop-fail-closed-"),
  );
  const baseDir = NodePath.join(root.path, "home");
  const logFile = NodePath.join(root.path, "starts.log");
  const artifactPath = NodePath.join(root.path, "Applications", "Mesura-Code.AppImage");
  NodeFS.mkdirSync(NodePath.dirname(artifactPath), { recursive: true });
  NodeFS.writeFileSync(artifactPath, "previous-v1", { mode: 0o700 });
  await writeSelectedRevisionFile(baseDir, rev1);
  const databases = initDatabases(baseDir);

  const pkg2Dir = NodePath.join(root.path, "pkg2");
  writeDesktopPackage(
    pkg2Dir,
    rev2,
    buildSyntheticDesktopAppImage({ logFile, revision: rev2, failActiveReadiness: true }),
  );

  await expect(
    runStableUpdate({
      action: "activate",
      attemptId: "desktop-active-fail",
      baseDir,
      packageDirectory: pkg2Dir,
      databasePaths: databases,
      installArtifactPath: artifactPath,
      preflightNowMs: FIXED_NOW_MS,
      preflightEvidence: {
        unsavedDrafts: [],
        activeTerminals: [],
        inUse: false,
        recordedAt: FIXED_NOW_ISO,
      },
    }),
  ).rejects.toThrow(/exited without matching readiness evidence/i);
  const state = await readStableUpdateAttemptState(baseDir, "desktop-active-fail");
  expect(state?.phase).toBe("confirmed");

  // Incomplete restore marker with missing state.json must throw rather than silently opening an ordinary backend.
  const corruptBase = NodePath.join(root.path, "corrupt-home");
  const corruptPaths = stableUpdatePaths(corruptBase, "broken-restore");
  await replaceFileDurably(corruptPaths.restoreMarkerFile!, '{"startedAt":"2026-12-20T00:00:00Z"}');
  await expect(recoverPendingDesktopStableUpdate(corruptBase)).rejects.toThrow(
    /Incomplete desktop stable-update state/i,
  );
});

it("enforces AppImage trial launch safety and parent-independent detached worker handoff", async () => {
  const validCtx = JSON.stringify({
    attemptId: "trial-1",
    revision: rev2,
    fromRevision: rev1,
    role: "desktop",
  });

  // Ordinary launch has no trial context or flag.
  expect(classifyDesktopTrialLaunch({ argv: ["Mesura"], env: {}, ipcConnected: false })).toBe(
    "normal",
  );
  // Ordinary GUI launch with STABLE_UPDATE_TRIAL_CONTEXT env MUST be rejected.
  expect(
    classifyDesktopTrialLaunch({
      argv: ["Mesura"],
      env: { [STABLE_UPDATE_TRIAL_CONTEXT_ENV]: validCtx },
      ipcConnected: true,
    }),
  ).toBe("reject-gui-trial");
  // Trial flag without IPC or without valid context MUST be rejected.
  expect(
    classifyDesktopTrialLaunch({
      argv: ["Mesura", MESURA_DESKTOP_TRIAL_FLAG],
      env: { [STABLE_UPDATE_TRIAL_CONTEXT_ENV]: validCtx },
      ipcConnected: false,
    }),
  ).toBe("reject-gui-trial");
  // Only trial flag + valid context + active IPC enters headless trial mode.
  expect(
    classifyDesktopTrialLaunch({
      argv: ["Mesura", MESURA_DESKTOP_TRIAL_FLAG],
      env: { [STABLE_UPDATE_TRIAL_CONTEXT_ENV]: validCtx },
      ipcConnected: true,
    }),
  ).toBe("run-headless-trial");

  // Detached handoff worker completes activation after spawning with ELECTRON_RUN_AS_NODE=1.
  using root = NodeFS.mkdtempDisposableSync(
    NodePath.join(NodeOS.tmpdir(), "mesura-desktop-detached-"),
  );
  const baseDir = NodePath.join(root.path, "home");
  const logFile = NodePath.join(root.path, "starts.log");
  const artifactPath = NodePath.join(root.path, "Applications", "Mesura-Code.AppImage");
  NodeFS.mkdirSync(NodePath.dirname(artifactPath), { recursive: true });
  NodeFS.writeFileSync(artifactPath, "previous-v1", { mode: 0o700 });
  await writeSelectedRevisionFile(baseDir, rev1);
  const databases = initDatabases(baseDir);

  const pkg2Dir = NodePath.join(root.path, "pkg2");
  const pkg2Body = buildSyntheticDesktopAppImage({ logFile, revision: rev2 });
  writeDesktopPackage(pkg2Dir, rev2, pkg2Body);

  const requestFile = NodePath.join(root.path, "detached-request.json");
  NodeFS.writeFileSync(
    requestFile,
    JSON.stringify({
      action: "activate",
      attemptId: "desktop-detached-1",
      baseDir,
      packageDirectory: pkg2Dir,
      databasePaths: databases,
      installArtifactPath: artifactPath,
      preflightNowMs: FIXED_NOW_MS,
      preflightEvidence: {
        unsavedDrafts: [],
        activeTerminals: [],
        inUse: false,
        recordedAt: FIXED_NOW_ISO,
      },
    }),
  );

  const entry = NodeURL.fileURLToPath(new URL("./StableUpdateLauncher.ts", import.meta.url));
  const spawned = spawnDetachedDesktopStableUpdate({
    entryPath: entry,
    requestFile,
    execPath: process.execPath,
  });
  expect(spawned.pid).toBeGreaterThan(0);

  // Wait via fs.watch on the attempt directory for the detached worker to write phase: committed.
  const attemptDir = stableUpdatePaths(baseDir, "desktop-detached-1").attemptDir!;
  NodeFS.mkdirSync(attemptDir, { recursive: true });
  try {
    await new Promise<void>((resolve, reject) => {
      const check = () => {
        const stateFile = stableUpdatePaths(baseDir, "desktop-detached-1").attemptStateFile!;
        if (!NodeFS.existsSync(stateFile)) return false;
        try {
          const parsed = JSON.parse(NodeFS.readFileSync(stateFile, "utf8")) as { phase?: string };
          if (parsed.phase === "committed") {
            watcher.close();
            resolve();
            return true;
          }
        } catch {}
        return false;
      };
      const watcher = NodeFS.watch(attemptDir, () => {
        check();
      });
      watcher.on("error", (error) => {
        watcher.close();
        reject(error);
      });
      check();
    });

    expect(NodeFS.readFileSync(artifactPath, "utf8")).toBe(pkg2Body);
    expect(NodeFS.readFileSync(logFile, "utf8").trim().split("\n")).toEqual([
      `trial:${rev2}:flag=true`,
      `active:${rev2}`,
    ]);
  } finally {
    await stopActiveReadyChild(baseDir, "desktop-detached-1");
  }
});

it("Boundary 1: resolves packaged server entry matching DesktopEnvironment.backendEntryPath and passes real CLI parse + IPC readiness in runDesktopAppImageTrial", async () => {
  using root = NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "mesura-trial-cli-"));

  // 1. Packaged AppImage layout matches DesktopEnvironment.backendEntryPath (<appPath>/apps/server/dist/bin.mjs)
  // even when dirname does not sit under apps/desktop/dist-electron.
  const fakeAppPath = NodePath.join(root.path, "mount", "resources", "app.asar");
  const fakeResourcesPath = NodePath.join(root.path, "mount", "resources");
  const fakeEntry = NodePath.join(fakeAppPath, "apps", "server", "dist", "bin.mjs");
  NodeFS.mkdirSync(NodePath.dirname(fakeEntry), { recursive: true });
  NodeFS.writeFileSync(fakeEntry, "export {};\n");
  expect(
    resolvePackagedServerEntryPath({
      isPackaged: true,
      appPath: fakeAppPath,
      resourcesPath: fakeResourcesPath,
      dirname: NodePath.join(root.path, "unrelated-dirname"),
    }),
  ).toBe(fakeEntry);

  // 2. Real CLI parse + IPC prepared handshake against apps/server/src/bin.ts.
  const home = NodePath.join(root.path, "isolated-home");
  const baseDir = NodePath.join(home, ".mesura-code");
  NodeFS.mkdirSync(NodePath.join(baseDir, "userdata"), { recursive: true });
  const realServerBin = NodePath.resolve(
    NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
    "../../../server/src/bin.ts",
  );
  const nonce = NodeCrypto.randomUUID();
  const resolvedBaseDir = NodeFS.realpathSync(baseDir);
  const trialContext = {
    attemptId: "real-cli-trial-1",
    revision: rev2,
    fromRevision: rev1,
    role: "desktop" as const,
    baseDir: resolvedBaseDir,
    nonce,
  };

  const received: Array<Record<string, unknown>> = [];
  let sendToTrial: ((message: NodeChildProcess.Serializable) => void) | undefined;

  const exitCode = await runDesktopAppImageTrial({
    execPath: process.execPath,
    serverEntryPath: realServerBin,
    env: {
      PATH: process.env.PATH,
      HOME: home,
      XDG_CONFIG_HOME: NodePath.join(home, "config"),
      XDG_DATA_HOME: NodePath.join(home, "data"),
      XDG_STATE_HOME: NodePath.join(home, "state"),
      XDG_CACHE_HOME: NodePath.join(home, "cache"),
      T3CODE_HOME: resolvedBaseDir,
      T3CODE_PORT: "0",
      [STABLE_UPDATE_TRIAL_CONTEXT_ENV]: JSON.stringify(trialContext),
      [STABLE_UPDATE_REVISION_ENV]: rev2,
      [STABLE_UPDATE_ROLE_ENV]: "desktop",
    },
    sendParent: (message) => {
      if (typeof message === "object" && message !== null) {
        received.push(message as Record<string, unknown>);
        if ((message as Record<string, unknown>).type === "prepared") {
          sendToTrial?.({ type: "stop" });
        }
      }
    },
    onParentMessage: (listener) => {
      sendToTrial = listener;
      return () => {
        sendToTrial = undefined;
      };
    },
  });

  expect(exitCode).toBe(0);
  expect(received).toContainEqual({
    type: "prepared",
    updateId: "real-cli-trial-1",
    revision: rev2,
    role: "desktop",
    baseDir: resolvedBaseDir,
    nonce,
  });
  // Isolated trial must never publish server-control.json.
  expect(NodeFS.existsSync(stableUpdatePaths(baseDir).serverControlFile)).toBe(false);
});

it("Boundary 1: strips ELECTRON_RUN_AS_NODE from AppImage trial, active target, and rollback launches spawned by the ELECTRON_RUN_AS_NODE=1 worker", async () => {
  using root = NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "mesura-env-strip-"));
  const workerEntry = NodeURL.fileURLToPath(new URL("./StableUpdateLauncher.ts", import.meta.url));

  const buildEnvRecordingAppImage = (options: {
    readonly envLogFile: string;
    readonly revision: string;
    readonly failTrial?: boolean;
  }) => `#!${process.execPath}
const fs = require("node:fs");
const envLog = ${JSON.stringify(options.envLogFile)};
const rev = ${JSON.stringify(options.revision)};
const trialRaw = process.env[${JSON.stringify(STABLE_UPDATE_TRIAL_CONTEXT_ENV)}];
const activeRaw = process.env[${JSON.stringify(STABLE_UPDATE_ACTIVE_CONTEXT_ENV)}];
function readStartTime(pid) {
  const boot = fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  const stat = fs.readFileSync("/proc/" + pid + "/stat", "utf8");
  const fields = stat.slice(stat.lastIndexOf(")") + 2).trim().split(/\\s+/);
  return boot + ":" + fields[19];
}
if (trialRaw) {
  fs.appendFileSync(envLog, JSON.stringify({ phase: "trial", rev, electronRunAsNode: process.env.ELECTRON_RUN_AS_NODE ?? null }) + "\\n");
  if (${JSON.stringify(options.failTrial === true)}) process.exit(1);
  const ctx = JSON.parse(trialRaw);
  process.on("message", (m) => { if (m && m.type === "stop") process.exit(0); });
  process.send?.({ type: "prepared", updateId: ctx.attemptId, revision: ctx.revision, role: ctx.role, baseDir: ctx.baseDir, nonce: ctx.nonce });
  setInterval(() => {}, 60_000);
} else if (activeRaw) {
  fs.appendFileSync(envLog, JSON.stringify({ phase: "active", rev, electronRunAsNode: process.env.ELECTRON_RUN_AS_NODE ?? null }) + "\\n");
  const ctx = JSON.parse(activeRaw);
  const tmp = ctx.readyFile + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify({
    type: "active-ready",
    attemptId: ctx.attemptId,
    revision: rev,
    role: ctx.role,
    baseDir: ctx.baseDir,
    nonce: ctx.nonce,
    pid: process.pid,
    startTime: readStartTime(process.pid),
    phase1Recovered: true,
  }));
  fs.renameSync(tmp, ctx.readyFile);
  const timer = setTimeout(() => process.exit(0), 15_000);
  process.on("SIGTERM", () => { clearTimeout(timer); process.exit(0); });
} else {
  process.exit(2);
}
`;

  const waitForPhase = async (baseDir: string, attemptId: string, expectedPhase: string) => {
    const attemptDir = stableUpdatePaths(baseDir, attemptId).attemptDir!;
    const stateFile = stableUpdatePaths(baseDir, attemptId).attemptStateFile!;
    NodeFS.mkdirSync(attemptDir, { recursive: true });
    await new Promise<void>((resolve, reject) => {
      const check = () => {
        if (!NodeFS.existsSync(stateFile)) return false;
        try {
          const parsed = JSON.parse(NodeFS.readFileSync(stateFile, "utf8")) as { phase?: string };
          if (parsed.phase === expectedPhase) {
            watcher.close();
            resolve();
            return true;
          }
        } catch {}
        return false;
      };
      const watcher = NodeFS.watch(attemptDir, () => check());
      watcher.on("error", (error) => {
        watcher.close();
        reject(error);
      });
      check();
    });
  };

  // Case A: commit (trial + active target) via detached ELECTRON_RUN_AS_NODE=1 worker.
  const commitBase = NodePath.join(root.path, "commit", "home");
  const commitEnvLog = NodePath.join(root.path, "commit", "env.jsonl");
  const commitArtifact = NodePath.join(root.path, "commit", "Mesura-Code.AppImage");
  NodeFS.mkdirSync(NodePath.dirname(commitArtifact), { recursive: true });
  NodeFS.writeFileSync(commitArtifact, "v1-prev", { mode: 0o700 });
  await writeSelectedRevisionFile(commitBase, rev1);
  const commitDbs = initDatabases(commitBase);
  const commitPkg = NodePath.join(root.path, "commit", "pkg");
  writeDesktopPackage(
    commitPkg,
    rev2,
    buildEnvRecordingAppImage({ envLogFile: commitEnvLog, revision: rev2 }),
  );
  const commitReq = NodePath.join(root.path, "commit", "req.json");
  NodeFS.writeFileSync(
    commitReq,
    JSON.stringify({
      action: "activate",
      attemptId: "env-strip-commit",
      baseDir: commitBase,
      packageDirectory: commitPkg,
      databasePaths: commitDbs,
      installArtifactPath: commitArtifact,
      preflightNowMs: FIXED_NOW_MS,
      preflightEvidence: {
        unsavedDrafts: [],
        activeTerminals: [],
        inUse: false,
        recordedAt: FIXED_NOW_ISO,
      },
    }),
  );

  // Case B: rollback (failed trial + active rollback to previous AppImage) via detached worker.
  const rbBase = NodePath.join(root.path, "rollback", "home");
  const rbEnvLog = NodePath.join(root.path, "rollback", "env.jsonl");
  const rbArtifact = NodePath.join(root.path, "rollback", "Mesura-Code.AppImage");
  NodeFS.mkdirSync(NodePath.dirname(rbArtifact), { recursive: true });
  NodeFS.writeFileSync(
    rbArtifact,
    buildEnvRecordingAppImage({ envLogFile: rbEnvLog, revision: rev1 }),
    { mode: 0o700 },
  );
  await writeSelectedRevisionFile(rbBase, rev1);
  const rbDbs = initDatabases(rbBase);
  const rbPkg = NodePath.join(root.path, "rollback", "pkg");
  writeDesktopPackage(
    rbPkg,
    rev2,
    buildEnvRecordingAppImage({ envLogFile: rbEnvLog, revision: rev2, failTrial: true }),
  );
  const rbReq = NodePath.join(root.path, "rollback", "req.json");
  NodeFS.writeFileSync(
    rbReq,
    JSON.stringify({
      action: "activate",
      attemptId: "env-strip-rollback",
      baseDir: rbBase,
      packageDirectory: rbPkg,
      databasePaths: rbDbs,
      installArtifactPath: rbArtifact,
      preflightNowMs: FIXED_NOW_MS,
      preflightEvidence: {
        unsavedDrafts: [],
        activeTerminals: [],
        inUse: false,
        recordedAt: FIXED_NOW_ISO,
      },
    }),
  );

  try {
    spawnDetachedDesktopStableUpdate({
      entryPath: workerEntry,
      requestFile: commitReq,
      execPath: process.execPath,
    });
    await waitForPhase(commitBase, "env-strip-commit", "committed");
    const commitRecords = NodeFS.readFileSync(commitEnvLog, "utf8")
      .trim()
      .split("\n")
      .map(
        (line) => JSON.parse(line) as { phase: string; rev: string; electronRunAsNode: unknown },
      );
    expect(commitRecords).toEqual([
      { phase: "trial", rev: rev2, electronRunAsNode: null },
      { phase: "active", rev: rev2, electronRunAsNode: null },
    ]);

    spawnDetachedDesktopStableUpdate({
      entryPath: workerEntry,
      requestFile: rbReq,
      execPath: process.execPath,
    });
    await waitForPhase(rbBase, "env-strip-rollback", "rolled-back");
    const rbRecords = NodeFS.readFileSync(rbEnvLog, "utf8")
      .trim()
      .split("\n")
      .map(
        (line) => JSON.parse(line) as { phase: string; rev: string; electronRunAsNode: unknown },
      );
    expect(rbRecords).toEqual([
      { phase: "trial", rev: rev2, electronRunAsNode: null },
      { phase: "active", rev: rev1, electronRunAsNode: null },
    ]);
  } finally {
    await stopActiveReadyChild(commitBase, "env-strip-commit");
    await stopActiveReadyChild(rbBase, "env-strip-rollback");
  }
});

effectIt.live(
  "Boundary 2 & 4: active AppImage starts child backend through DesktopUpdates.configure while installer holds lock, rejects unrelated/spoofed/cross-attempt proofs and incomplete restores",
  () =>
    Effect.gen(function* () {
      using root = NodeFS.mkdtempDisposableSync(
        NodePath.join(NodeOS.tmpdir(), "mesura-active-bypass-"),
      );
      const baseDir = NodePath.join(root.path, "home");
      const appPath = NodePath.join(root.path, "app");
      NodeFS.mkdirSync(appPath, { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(appPath, "package.json"),
        JSON.stringify({ mesuraChannel: "stable" }),
      );
      const artifactPath = NodePath.join(root.path, "Applications", "Mesura-Code.AppImage");
      NodeFS.mkdirSync(NodePath.dirname(artifactPath), { recursive: true });
      const databases = initDatabases(baseDir);
      yield* Effect.promise(() => writeSelectedRevisionFile(baseDir, rev1));

      // 1. Unrelated launch while an installer holds installer.lock.sqlite MUST fail closed (reject, never open ordinary backend).
      const lockedAttemptId = "locked-active-attempt";
      const lockedPaths = stableUpdatePaths(baseDir, lockedAttemptId);
      yield* Effect.promise(() =>
        replaceFileDurably(
          lockedPaths.attemptStateFile!,
          JSON.stringify({
            version: 1,
            attemptId: lockedAttemptId,
            role: "desktop",
            previousRevision: rev1,
            targetRevision: rev2,
            packageId: `desktop:${rev2}:000000000000`,
            packageDirectory: NodePath.join(root.path, "pkg"),
            databasePaths: databases,
            phase: "confirmed",
            shutdownConfirmed: true,
            snapshotComplete: true,
            confirmedAt: FIXED_NOW_ISO,
            retriedThreadIds: [],
            updatedAt: FIXED_NOW_ISO,
          }),
        ),
      );
      yield* Effect.promise(() =>
        replaceFileDurably(
          lockedPaths.activeAttemptFile,
          JSON.stringify({ attemptId: lockedAttemptId, role: "desktop", updatedAt: FIXED_NOW_ISO }),
        ),
      );
      const heldLock = tryAcquireSqliteExclusiveLock(lockedPaths.installerLockFile, 0);
      expect(heldLock).toBeDefined();
      try {
        const harness = makeHarness({
          platform: "linux",
          appPath,
          env: { T3CODE_HOME: baseDir, APPIMAGE: artifactPath },
        });
        const exit = yield* Effect.exit(
          Effect.scoped(
            Effect.gen(function* () {
              const updates = yield* DesktopUpdates.DesktopUpdates;
              yield* updates.configure;
            }),
          ).pipe(Effect.provide(harness.layer)),
        );
        expect(exit._tag).toBe("Failure");

        // 1b. With a matching live-installer ticket and active launch context for the same attempt,
        // DesktopUpdates.configure permits startup while the installer still holds installer.lock.sqlite.
        yield* Effect.promise(() => writeSelectedRevisionFile(baseDir, rev2));
        const validNonce = "valid-ticket-nonce-1";
        const validReadyFile = NodePath.join(
          lockedPaths.attemptDir!,
          `active-ready-${validNonce}.json`,
        );
        const resolvedBaseDir = NodeFS.realpathSync(baseDir);
        const currentStartTime = readLinuxProcessStartTime(process.pid);
        expect(currentStartTime).toBeDefined();
        yield* Effect.promise(() =>
          replaceFileDurably(
            lockedPaths.activeLaunchFile!,
            JSON.stringify({
              version: 1,
              attemptId: lockedAttemptId,
              revision: rev2,
              role: "desktop",
              baseDir: resolvedBaseDir,
              mode: "target",
              nonce: validNonce,
              readyFile: validReadyFile,
              installer: { pid: process.pid, startTime: currentStartTime },
              createdAt: FIXED_NOW_ISO,
            }),
          ),
        );
        const authorizedHarness = makeHarness({
          platform: "linux",
          appPath,
          env: {
            T3CODE_HOME: baseDir,
            APPIMAGE: artifactPath,
            [STABLE_UPDATE_ACTIVE_CONTEXT_ENV]: JSON.stringify({
              attemptId: lockedAttemptId,
              revision: rev2,
              role: "desktop",
              baseDir: resolvedBaseDir,
              nonce: validNonce,
              readyFile: validReadyFile,
            }),
          },
        });
        const authorizedExit = yield* Effect.exit(
          Effect.scoped(
            Effect.gen(function* () {
              const updates = yield* DesktopUpdates.DesktopUpdates;
              yield* updates.configure;
            }),
          ).pipe(Effect.provide(authorizedHarness.layer)),
        );
        expect(authorizedExit._tag).toBe("Success");
      } finally {
        heldLock?.close();
        NodeFS.rmSync(lockedPaths.root, { recursive: true, force: true });
      }

      yield* Effect.promise(async () => {
        // 2. Real parent-child AppImage launches (both confirmed target and rolling-back) verify
        // active-launch bypass while installer holds installer.lock.sqlite, propagate active context to
        // a separate child backend PID, and verify live descendant PID + HTTP status.
        const buildParentChildAppImage = (options: {
          readonly logFile: string;
          readonly revision: string;
          readonly failTrial?: boolean;
          readonly crossAttemptEnvFile?: string;
        }) => {
          const sharedModule = NodeURL.fileURLToPath(
            new URL("../../../../packages/shared/src/stableUpdateInstaller.ts", import.meta.url),
          );
          return `#!${process.execPath}
const childProcess = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const logFile = ${JSON.stringify(options.logFile)};
const rev = ${JSON.stringify(options.revision)};
const trialRaw = process.env[${JSON.stringify(STABLE_UPDATE_TRIAL_CONTEXT_ENV)}];
const activeRaw = process.env[${JSON.stringify(STABLE_UPDATE_ACTIVE_CONTEXT_ENV)}];
const sharedModule = ${JSON.stringify(sharedModule)};
const crossAttemptEnvFile = ${JSON.stringify(options.crossAttemptEnvFile ?? null)};

if (trialRaw) {
  fs.appendFileSync(logFile, "trial:" + rev + "\\n");
  if (${JSON.stringify(options.failTrial === true)}) process.exit(1);
  const ctx = JSON.parse(trialRaw);
  process.on("message", (m) => { if (m && m.type === "stop") process.exit(0); });
  process.send?.({ type: "prepared", updateId: ctx.attemptId, revision: ctx.revision, role: ctx.role, baseDir: ctx.baseDir, nonce: ctx.nonce });
  setInterval(() => {}, 60_000);
} else if (activeRaw) {
  const ctx = JSON.parse(activeRaw);
  if (crossAttemptEnvFile) {
    fs.writeFileSync(crossAttemptEnvFile, activeRaw);
  }
  import(sharedModule).then(async (mod) => {
    // Must bypass recovery ONLY via verified live-installer ticket while installer holds installer.lock.sqlite.
    const bypassed = await mod.verifyActiveStableUpdateLaunchBypass({
      baseDir: ctx.baseDir,
      role: "desktop",
      env: process.env,
    });
    if (!bypassed) {
      process.stderr.write("Expected verified active-launch bypass while installer holds lock\\n");
      process.exit(3);
    }
    fs.appendFileSync(logFile, "parent-bypass:" + rev + ":" + process.pid + "\\n");
    // Spawn a separate child backend process inheriting MESURA_STABLE_UPDATE_ACTIVE_CONTEXT.
    const backendCode = \`
      const crypto = require("node:crypto");
      const fs = require("node:fs");
      const http = require("node:http");
      const ctx = JSON.parse(process.env[${JSON.stringify(STABLE_UPDATE_ACTIVE_CONTEXT_ENV)}]);
      const rev = ${JSON.stringify(options.revision)};
      const logFile = ${JSON.stringify(options.logFile)};
      const boot = fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
      const stat = fs.readFileSync("/proc/" + process.pid + "/stat", "utf8");
      const startTime = boot + ":" + stat.slice(stat.lastIndexOf(")") + 2).trim().split(/\\\\s+/)[19];
      const token = crypto.randomBytes(16).toString("hex");
      const server = http.createServer((req, res) => {
        if (req.headers["x-mesura-stable-update-token"] !== token) { res.writeHead(403); res.end(); return; }
        if (req.url === "/_mesura/stable-update/status") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: true, pid: process.pid, startTime, baseDir: ctx.baseDir, revision: rev, role: ctx.role }));
          return;
        }
        if (req.url === "/_mesura/stable-update/recover") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ recovered: true, revision: rev }));
          return;
        }
        res.writeHead(404); res.end();
      });
      server.listen(0, "127.0.0.1", () => {
        const origin = "http://127.0.0.1:" + server.address().port;
        fs.appendFileSync(logFile, "child-backend:" + rev + ":" + process.pid + String.fromCharCode(10));
        const tmp = ctx.readyFile + ".tmp";
        fs.writeFileSync(tmp, JSON.stringify({
          type: "active-ready",
          attemptId: ctx.attemptId,
          revision: rev,
          role: ctx.role,
          baseDir: ctx.baseDir,
          nonce: ctx.nonce,
          pid: process.pid,
          startTime,
          origin,
          controlToken: token,
          phase1Recovered: true,
        }));
        fs.renameSync(tmp, ctx.readyFile);
      });
      const timer = setTimeout(() => { server.close(() => process.exit(0)); }, 15000);
      process.on("SIGTERM", () => { clearTimeout(timer); server.close(() => process.exit(0)); });
    \`;
    const backend = childProcess.spawn(process.execPath, ["-e", backendCode], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
      stdio: ["ignore", "ignore", "inherit"],
    });
    const timer = setTimeout(() => { backend.kill("SIGTERM"); process.exit(0); }, 15_000);
    backend.on("exit", (code) => { clearTimeout(timer); process.exit(code ?? 0); });
    process.on("SIGTERM", () => { clearTimeout(timer); backend.kill("SIGTERM"); process.exit(0); });
  }).catch((err) => {
    process.stderr.write(String(err && err.stack ? err.stack : err) + "\\n");
    process.exit(4);
  });
} else {
  process.exit(2);
}
`;
        };

        // 2a. Confirmed target launch with parent -> child backend readiness.
        const pcBase = NodePath.join(root.path, "pc-home");
        const pcLog = NodePath.join(root.path, "pc.log");
        const pcArtifact = NodePath.join(root.path, "pc-app", "Mesura-Code.AppImage");
        const capturedAttempt1ContextFile = NodePath.join(root.path, "attempt1-active-ctx.json");
        NodeFS.mkdirSync(NodePath.dirname(pcArtifact), { recursive: true });
        NodeFS.writeFileSync(
          pcArtifact,
          buildParentChildAppImage({ logFile: pcLog, revision: rev1 }),
          {
            mode: 0o700,
          },
        );
        await writeSelectedRevisionFile(pcBase, rev1);
        const pcDbs = initDatabases(pcBase);
        const pcPkg2 = NodePath.join(root.path, "pc-pkg2");
        writeDesktopPackage(
          pcPkg2,
          rev2,
          buildParentChildAppImage({
            logFile: pcLog,
            revision: rev2,
            crossAttemptEnvFile: capturedAttempt1ContextFile,
          }),
        );
        try {
          const committed = await runStableUpdate({
            action: "activate",
            attemptId: "pc-confirmed-1",
            baseDir: pcBase,
            packageDirectory: pcPkg2,
            databasePaths: pcDbs,
            installArtifactPath: pcArtifact,
            preflightNowMs: FIXED_NOW_MS,
            preflightEvidence: {
              unsavedDrafts: [],
              activeTerminals: [],
              inUse: false,
              recordedAt: FIXED_NOW_ISO,
            },
          });
          expect(committed).toEqual({ status: "committed", revision: rev2 });
          const pcLines = NodeFS.readFileSync(pcLog, "utf8").trim().split("\n");
          const parentLine = pcLines.find((l) => l.startsWith(`parent-bypass:${rev2}:`));
          const childLine = pcLines.find((l) => l.startsWith(`child-backend:${rev2}:`));
          expect(parentLine).toBeDefined();
          expect(childLine).toBeDefined();
          const parentPid = Number(parentLine!.split(":")[2]);
          const childPid = Number(childLine!.split(":")[2]);
          expect(childPid).not.toBe(parentPid);
          const readyRec = await readLatestActiveReadyRecord(pcBase, "pc-confirmed-1");
          expect(readyRec?.pid).toBe(childPid);

          // Original installer proof from attempt 1 MUST NOT authorize a different attempt (attempt 2).
          const attempt1CtxRaw = NodeFS.readFileSync(capturedAttempt1ContextFile, "utf8");
          const attempt2Paths = stableUpdatePaths(pcBase, "pc-attempt-2");
          await replaceFileDurably(
            attempt2Paths.attemptStateFile!,
            JSON.stringify({
              version: 1,
              attemptId: "pc-attempt-2",
              role: "desktop",
              previousRevision: rev2,
              targetRevision: rev3,
              packageId: `desktop:${rev3}:000000000000`,
              packageDirectory: NodePath.join(root.path, "missing"),
              databasePaths: pcDbs,
              phase: "confirmed",
              shutdownConfirmed: true,
              snapshotComplete: true,
              confirmedAt: FIXED_NOW_ISO,
              retriedThreadIds: [],
              updatedAt: FIXED_NOW_ISO,
            }),
          );
          await replaceFileDurably(
            attempt2Paths.activeAttemptFile,
            JSON.stringify({
              attemptId: "pc-attempt-2",
              role: "desktop",
              updatedAt: FIXED_NOW_ISO,
            }),
          );
          const lock2 = tryAcquireSqliteExclusiveLock(attempt2Paths.installerLockFile, 0);
          expect(lock2).toBeDefined();
          try {
            await expect(
              recoverPendingDesktopStableUpdate(pcBase, {
                installArtifactPath: pcArtifact,
                env: { [STABLE_UPDATE_ACTIVE_CONTEXT_ENV]: attempt1CtxRaw },
              }),
            ).rejects.toThrow(/refusing to open ordinary backend/i);
          } finally {
            lock2?.close();
          }
        } finally {
          await stopActiveReadyChild(pcBase, "pc-confirmed-1");
        }

        // 2b. Rollback launch with parent -> child backend readiness while installer holds lock.
        const rbPcBase = NodePath.join(root.path, "rb-pc-home");
        const rbPcLog = NodePath.join(root.path, "rb-pc.log");
        const rbPcArtifact = NodePath.join(root.path, "rb-pc-app", "Mesura-Code.AppImage");
        NodeFS.mkdirSync(NodePath.dirname(rbPcArtifact), { recursive: true });
        NodeFS.writeFileSync(
          rbPcArtifact,
          buildParentChildAppImage({ logFile: rbPcLog, revision: rev1 }),
          { mode: 0o700 },
        );
        await writeSelectedRevisionFile(rbPcBase, rev1);
        const rbPcDbs = initDatabases(rbPcBase);
        const rbPcPkg2 = NodePath.join(root.path, "rb-pc-pkg2");
        writeDesktopPackage(
          rbPcPkg2,
          rev2,
          buildParentChildAppImage({ logFile: rbPcLog, revision: rev2, failTrial: true }),
        );
        try {
          const rolledBack = await runStableUpdate({
            action: "activate",
            attemptId: "pc-rollback-1",
            baseDir: rbPcBase,
            packageDirectory: rbPcPkg2,
            databasePaths: rbPcDbs,
            installArtifactPath: rbPcArtifact,
            preflightNowMs: FIXED_NOW_MS,
            preflightEvidence: {
              unsavedDrafts: [],
              activeTerminals: [],
              inUse: false,
              recordedAt: FIXED_NOW_ISO,
            },
          });
          expect(rolledBack).toEqual({ status: "rolled-back", revision: rev1 });
          const rbLines = NodeFS.readFileSync(rbPcLog, "utf8").trim().split("\n");
          expect(rbLines.some((l) => l.startsWith(`parent-bypass:${rev1}:`))).toBe(true);
          expect(rbLines.some((l) => l.startsWith(`child-backend:${rev1}:`))).toBe(true);
        } finally {
          await stopActiveReadyChild(rbPcBase, "pc-rollback-1");
        }

        // 2c. Incomplete restore (.restore-pending) MUST fail closed even when active context is present.
        const restoreBase = NodePath.join(root.path, "restore-closed-home");
        const restorePaths = stableUpdatePaths(restoreBase, "restore-closed-1");
        await writeSelectedRevisionFile(restoreBase, rev1);
        await replaceFileDurably(
          restorePaths.restoreMarkerFile!,
          JSON.stringify({ startedAt: FIXED_NOW_ISO }),
        );
        await replaceFileDurably(
          restorePaths.attemptStateFile!,
          JSON.stringify({
            version: 1,
            attemptId: "restore-closed-1",
            role: "desktop",
            previousRevision: rev1,
            targetRevision: rev2,
            packageId: `desktop:${rev2}:000000000000`,
            packageDirectory: NodePath.join(root.path, "missing"),
            databasePaths: initDatabases(restoreBase),
            phase: "rolling-back",
            shutdownConfirmed: true,
            snapshotComplete: true,
            retriedThreadIds: [],
            updatedAt: FIXED_NOW_ISO,
          }),
        );
        await replaceFileDurably(
          restorePaths.activeAttemptFile,
          JSON.stringify({
            attemptId: "restore-closed-1",
            role: "desktop",
            updatedAt: FIXED_NOW_ISO,
          }),
        );
        const restoreLock = tryAcquireSqliteExclusiveLock(restorePaths.installerLockFile, 0);
        expect(restoreLock).toBeDefined();
        try {
          await expect(
            recoverPendingDesktopStableUpdate(restoreBase, {
              env: {
                [STABLE_UPDATE_ACTIVE_CONTEXT_ENV]: JSON.stringify({
                  attemptId: "restore-closed-1",
                  revision: rev1,
                  role: "desktop",
                  baseDir: NodeFS.realpathSync(restoreBase),
                  nonce: "fake-nonce",
                  readyFile: NodePath.join(restorePaths.attemptDir!, "active-ready-fake.json"),
                }),
              },
            }),
          ).rejects.toThrow(/refusing to open ordinary backend/i);
        } finally {
          restoreLock?.close();
        }

        // 3. Spoofed active-ready PID from an unrelated bystander process MUST be rejected by startAndVerifyActiveProcess.
        const spoofBase = NodePath.join(root.path, "spoof-home");
        const spoofDbs = initDatabases(spoofBase);
        await writeSelectedRevisionFile(spoofBase, rev1);
        const bystander = NodeChildProcess.spawn(
          process.execPath,
          ["-e", "setInterval(() => {}, 60000);"],
          {
            stdio: "ignore",
          },
        );
        try {
          const bystanderStart = readLinuxProcessStartTime(bystander.pid!);
          expect(bystanderStart).toBeDefined();
          const spoofPkg = NodePath.join(root.path, "spoof-pkg");
          const spoofScript = `#!${process.execPath}
const fs = require("node:fs");
const trialRaw = process.env[${JSON.stringify(STABLE_UPDATE_TRIAL_CONTEXT_ENV)}];
const activeRaw = process.env[${JSON.stringify(STABLE_UPDATE_ACTIVE_CONTEXT_ENV)}];
if (trialRaw) {
  const ctx = JSON.parse(trialRaw);
  process.on("message", (m) => { if (m && m.type === "stop") process.exit(0); });
  process.send?.({ type: "prepared", updateId: ctx.attemptId, revision: ctx.revision, role: ctx.role, baseDir: ctx.baseDir, nonce: ctx.nonce });
  setInterval(() => {}, 60_000);
} else if (activeRaw) {
  const ctx = JSON.parse(activeRaw);
  const tmp = ctx.readyFile + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify({
    type: "active-ready",
    attemptId: ctx.attemptId,
    revision: ${JSON.stringify(rev2)},
    role: ctx.role,
    baseDir: ctx.baseDir,
    nonce: ctx.nonce,
    pid: ${JSON.stringify(bystander.pid)},
    startTime: ${JSON.stringify(bystanderStart)},
    phase1Recovered: true,
  }));
  fs.renameSync(tmp, ctx.readyFile);
  const t = setTimeout(() => process.exit(0), 5000);
  process.on("SIGTERM", () => { clearTimeout(t); process.exit(0); });
}
`;
          writeDesktopPackage(spoofPkg, rev2, spoofScript);
          await expect(
            runStableUpdate({
              action: "activate",
              attemptId: "spoofed-pid-attempt",
              baseDir: spoofBase,
              packageDirectory: spoofPkg,
              databasePaths: spoofDbs,
              activeReadyTimeoutMs: 600,
              preflightNowMs: FIXED_NOW_MS,
              preflightEvidence: {
                unsavedDrafts: [],
                activeTerminals: [],
                inUse: false,
                recordedAt: FIXED_NOW_ISO,
              },
            }),
          ).rejects.toThrow();
        } finally {
          if (bystander.exitCode === null && bystander.signalCode === null)
            bystander.kill("SIGKILL");
        }
      });
    }),
);

type BridgeTestServices =
  | DesktopEnvironment.DesktopEnvironment
  | DesktopState.DesktopState
  | DesktopBackendPool.DesktopBackendPool
  | DesktopSshEnvironment.DesktopSshEnvironment;

effectIt.live(
  "Boundary 3: StableUpdateDesktopBridge handoffLocalStableUpdate and activateLocalStableUpdate reject blockers and missing evidence without setting quitting or stopping backends/tunnels",
  () =>
    Effect.gen(function* () {
      using root = NodeFS.mkdtempDisposableSync(
        NodePath.join(NodeOS.tmpdir(), "mesura-bridge-guard-"),
      );
      const baseDir = NodePath.join(root.path, "home");
      const appPath = NodePath.join(root.path, "app");
      NodeFS.mkdirSync(appPath, { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(appPath, "package.json"),
        JSON.stringify({ mesuraChannel: "stable" }),
      );
      const databases = initDatabases(baseDir);
      yield* Effect.promise(() => writeSelectedRevisionFile(baseDir, rev1));
      const pkgDir = NodePath.join(root.path, "pkg");
      writeDesktopPackage(
        pkgDir,
        rev2,
        buildSyntheticDesktopAppImage({
          logFile: NodePath.join(root.path, "starts.log"),
          revision: rev2,
        }),
      );

      const runBridgeCase = <A, E>(
        label: string,
        call: () => Effect.Effect<A, E, BridgeTestServices>,
      ) =>
        Effect.gen(function* () {
          let backendStopCount = 0;
          const harness = makeHarness({
            platform: "linux",
            appPath,
            env: { T3CODE_HOME: baseDir },
            stopBackend: Effect.sync(() => {
              backendStopCount += 1;
            }),
          });
          const result = yield* Effect.gen(function* () {
            const state = yield* DesktopState.DesktopState;
            const outcome = yield* Effect.result(call());
            const quitting = yield* Ref.get(state.quitting);
            return { outcome, quitting };
          }).pipe(Effect.provide(Layer.mergeAll(harness.layer, NodeServices.layer)));
          expect(result.quitting, `${label}: quitting must stay false`).toBe(false);
          expect(backendStopCount, `${label}: backend must not stop`).toBe(0);
          expect(
            harness.installSteps.includes("closeSshTunnels"),
            `${label}: SSH tunnels must stay open`,
          ).toBe(false);
          return result.outcome;
        });

      // 1. handoffLocalStableUpdate with unsaved drafts must refuse before stopping backends or setting quitting.
      yield* runBridgeCase("handoff-draft", () =>
        handoffLocalStableUpdate({
          attemptId: "bridge-draft",
          packageDirectory: pkgDir,
          databasePaths: databases,
          preflightNowMs: FIXED_NOW_MS,
          preflightEvidence: {
            unsavedDrafts: ["draft-1"],
            activeTerminals: [],
            inUse: false,
            recordedAt: FIXED_NOW_ISO,
          },
        }),
      );

      // 2. handoffLocalStableUpdate with missing preflightEvidence must refuse before stopping backends.
      yield* runBridgeCase("handoff-missing-evidence", () =>
        handoffLocalStableUpdate({
          attemptId: "bridge-missing-evidence",
          packageDirectory: pkgDir,
          databasePaths: databases,
        }),
      );

      // 3. handoffLocalStableUpdate with unverified package must refuse before stopping backends.
      yield* runBridgeCase("handoff-unverified-pkg", () =>
        handoffLocalStableUpdate({
          attemptId: "bridge-bad-pkg",
          packageDirectory: NodePath.join(root.path, "nonexistent-pkg"),
          databasePaths: databases,
          preflightNowMs: FIXED_NOW_MS,
          preflightEvidence: {
            unsavedDrafts: [],
            activeTerminals: [],
            inUse: false,
            recordedAt: FIXED_NOW_ISO,
          },
        }),
      );

      // 4. activateLocalStableUpdate with missing preflightEvidence must refuse without setting quitting or stopping backends.
      const missingActivate = yield* runBridgeCase("activate-missing-evidence", () =>
        activateLocalStableUpdate({
          action: "activate",
          attemptId: "bridge-activate-missing-evidence",
          packageDirectory: pkgDir,
          databasePaths: databases,
        }),
      );
      expect(missingActivate._tag).toBe("Success");
      if (missingActivate._tag === "Success") {
        expect(missingActivate.success.status).toBe("refused");
      }

      // 5. handoffLocalStableUpdate with spawn failure (nonexistent execPath) must leave quitting=false and backends/tunnels intact.
      const spawnFailOutcome = yield* runBridgeCase("handoff-spawn-fail", () =>
        handoffLocalStableUpdate({
          attemptId: "bridge-spawn-fail",
          packageDirectory: pkgDir,
          databasePaths: databases,
          execPath: NodePath.join(root.path, "nonexistent-electron"),
          workerEntryPath: NodeURL.fileURLToPath(
            new URL("./StableUpdateLauncher.ts", import.meta.url),
          ),
          preflightNowMs: FIXED_NOW_MS,
          preflightEvidence: {
            unsavedDrafts: [],
            activeTerminals: [],
            inUse: false,
            recordedAt: FIXED_NOW_ISO,
          },
        }),
      );
      expect(spawnFailOutcome._tag).toBe("Failure");

      // 6. handoffLocalStableUpdate with refusal after revalidation inside the worker must leave quitting=false and backends/tunnels intact.
      const refusingWorker = NodePath.join(root.path, "refusing-worker.mjs");
      NodeFS.writeFileSync(
        refusingWorker,
        `process.send?.({ type: "handoff-refused", attemptId: "bridge-reval-refuse", reason: "disk-space" });
         process.exit(0);`,
        { mode: 0o700 },
      );
      const revalRefuse = yield* runBridgeCase("handoff-reval-refuse", () =>
        handoffLocalStableUpdate({
          attemptId: "bridge-reval-refuse",
          packageDirectory: pkgDir,
          databasePaths: databases,
          execPath: process.execPath,
          workerEntryPath: refusingWorker,
          preflightNowMs: FIXED_NOW_MS,
          preflightEvidence: {
            unsavedDrafts: [],
            activeTerminals: [],
            inUse: false,
            recordedAt: FIXED_NOW_ISO,
          },
        }),
      );
      expect(revalRefuse._tag).toBe("Success");
      if (revalRefuse._tag === "Success") {
        expect(revalRefuse.success).toEqual({
          status: "refused",
          revision: rev1,
          reason: "disk-space",
        });
      }

      // 7. Valid coordinated handoff commits cleanly AFTER worker holds lock & revalidates, setting quitting=true and stopping backends/tunnels.
      const okBase = NodePath.join(root.path, "bridge-ok-home");
      const okLog = NodePath.join(root.path, "bridge-ok.log");
      const okArtifact = NodePath.join(root.path, "bridge-ok-app", "Mesura-Code.AppImage");
      NodeFS.mkdirSync(NodePath.dirname(okArtifact), { recursive: true });
      NodeFS.writeFileSync(okArtifact, "v1-prev", { mode: 0o700 });
      yield* Effect.promise(() => writeSelectedRevisionFile(okBase, rev1));
      const okDbs = initDatabases(okBase);
      const okPkg = NodePath.join(root.path, "bridge-ok-pkg");
      writeDesktopPackage(
        okPkg,
        rev2,
        buildSyntheticDesktopAppImage({ logFile: okLog, revision: rev2 }),
      );
      let okStopCount = 0;
      const okHarness = makeHarness({
        platform: "linux",
        appPath,
        env: { T3CODE_HOME: okBase },
        stopBackend: Effect.sync(() => {
          okStopCount += 1;
        }),
      });
      const quittingChild = NodeChildProcess.spawn(
        process.execPath,
        ["-e", "process.on('SIGTERM', () => process.exit(0)); setInterval(() => {}, 60000);"],
        { stdio: "ignore" },
      );
      const quittingChildStart = readLinuxProcessStartTime(quittingChild.pid!);
      try {
        const handed = yield* Effect.gen(function* () {
          const state = yield* DesktopState.DesktopState;
          const result = yield* handoffLocalStableUpdate({
            attemptId: "bridge-ok-1",
            packageDirectory: okPkg,
            databasePaths: okDbs,
            installArtifactPath: okArtifact,
            execPath: process.execPath,
            workerEntryPath: NodeURL.fileURLToPath(
              new URL("./StableUpdateLauncher.ts", import.meta.url),
            ),
            previousAppOwner: { pid: quittingChild.pid!, startTime: quittingChildStart! },
            preflightNowMs: FIXED_NOW_MS,
            preflightEvidence: {
              unsavedDrafts: [],
              activeTerminals: [],
              inUse: false,
              recordedAt: FIXED_NOW_ISO,
            },
            onCommitBeforeShutdown: async () => {
              quittingChild.kill("SIGTERM");
            },
          });
          const quitting = yield* Ref.get(state.quitting);
          return { result, quitting };
        }).pipe(Effect.provide(Layer.mergeAll(okHarness.layer, NodeServices.layer)));
        expect(handed.result.status).toBe("handed-off");
        expect(handed.quitting).toBe(true);
        expect(okStopCount).toBe(1);
        expect(okHarness.installSteps).toContain("closeSshTunnels");

        const attemptDir = stableUpdatePaths(okBase, "bridge-ok-1").attemptDir!;
        const stateFile = stableUpdatePaths(okBase, "bridge-ok-1").attemptStateFile!;
        yield* Effect.promise(
          () =>
            new Promise<void>((resolve, reject) => {
              const check = () => {
                if (!NodeFS.existsSync(stateFile)) return false;
                try {
                  const parsed = JSON.parse(NodeFS.readFileSync(stateFile, "utf8")) as {
                    phase?: string;
                  };
                  if (parsed.phase === "committed") {
                    watcher.close();
                    resolve();
                    return true;
                  }
                } catch {}
                return false;
              };
              const watcher = NodeFS.watch(attemptDir, () => check());
              watcher.on("error", (err) => {
                watcher.close();
                reject(err);
              });
              check();
            }),
        );
        expect(NodeFS.readFileSync(okLog, "utf8").trim().split("\n")).toEqual([
          `trial:${rev2}:flag=true`,
          `active:${rev2}`,
        ]);
      } finally {
        if (quittingChild.exitCode === null && quittingChild.signalCode === null) {
          quittingChild.kill("SIGKILL");
        }
        yield* Effect.promise(() => stopActiveReadyChild(okBase, "bridge-ok-1"));
      }
    }),
);

it("P1-7 & P2-1: desktop preflight enforces declared minCompatibleVersion and trial args omit pre-allocated port", async () => {
  using root = NodeFS.mkdtempDisposableSync(
    NodePath.join(NodeOS.tmpdir(), "mesura-desktop-rework-p1-7-p2-1-"),
  );
  const baseDir = NodePath.join(root.path, "home");
  const dbs = initDatabases(baseDir);
  await writeSelectedRevisionFile(baseDir, rev1);

  // P1-7: Package declaring a compatibility floor above the installed version MUST be refused as incompatible.
  const pkgDir = NodePath.join(root.path, "pkg-incompatible-floor");
  NodeFS.mkdirSync(pkgDir, { recursive: true });
  const appImagePath = NodePath.join(pkgDir, "Mesura-Code.AppImage");
  const body = "#!/bin/sh\nexit 0\n";
  NodeFS.writeFileSync(appImagePath, body, { mode: 0o700 });
  NodeFS.writeFileSync(
    NodePath.join(pkgDir, "manifest.json"),
    JSON.stringify({
      product: "mesura-code",
      channel: "stable",
      revision: rev2,
      // oxlint-disable-next-line t3code/no-global-process-runtime -- Plain Node launcher test without Effect runtime.
      platform: process.platform,
      // oxlint-disable-next-line t3code/no-global-process-runtime -- Plain Node launcher test without Effect runtime.
      arch: process.arch,
      role: "desktop",
      artifactKind: "linux-appimage",
      entrypoint: "Mesura-Code.AppImage",
      version: "999.1.0",
      minCompatibleVersion: "999.0.0",
      sha256: NodeCrypto.createHash("sha256").update(body).digest("hex"),
    }),
  );

  const outcome = await runStableUpdate({
    action: "activate",
    attemptId: "desktop-compat-floor-1",
    baseDir,
    packageDirectory: pkgDir,
    databasePaths: dbs,
    preflightNowMs: FIXED_NOW_MS,
    preflightEvidence: {
      unsavedDrafts: [],
      activeTerminals: [],
      inUse: false,
      recordedAt: FIXED_NOW_ISO,
    },
  });
  expect(outcome).toEqual({
    status: "refused",
    revision: rev1,
    reason: "incompatible",
  });

  // P2-1: Default desktop trial args must NOT pass a pre-probed ephemeral --port (let the trial bind port 0 directly).
  const defaultArgs = buildDesktopAppImageTrialArgs({
    serverEntryPath: "/fake/bin.mjs",
    baseDir,
  } as Parameters<typeof buildDesktopAppImageTrialArgs>[0]);
  expect(defaultArgs).not.toContain("--port");
  expect(defaultArgs).toContain("--host");
  expect(defaultArgs).toContain("127.0.0.1");
});
