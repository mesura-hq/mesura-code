// oxlint-disable effecttsgo/node-builtin-import -- Exercises real Vigilia local activation with owned Node subprocesses and SQLite files.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";
import { it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { expect, it } from "vite-plus/test";

import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  checkSqliteMigrationReadiness,
  coordinateDetachedInstallerHandoff,
  readCurrentProcessIdentity,
  readLatestActiveReadyRecord,
  readLinuxProcessStartTime,
  readServerControlRecord,
  readStableUpdateAttemptState,
  resolveVerifiedLiveServerOwner,
  STABLE_UPDATE_ACTIVE_CONTEXT_ENV,
  STABLE_UPDATE_TRIAL_CONTEXT_ENV,
  stageVerifiedPackage,
  stableUpdatePaths,
  stopVerifiedServerOwner,
  tryAcquireSqliteExclusiveLock,
  verifyStagedArtifact,
  verifyStablePackage,
  writeSelectedRevisionFile,
} from "@t3tools/shared/stableUpdateInstaller";
import { createImmutableSnapshot, replaceFileDurably } from "@t3tools/shared/stableUpdateSnapshot";
import * as StableUpdateHttp from "./http.ts";

import { MESURA_SCHEMA_STATEMENTS } from "../persistence/mesuraSchema.ts";
import * as DateTime from "effect/DateTime";
import * as SqlClient from "effect/sql/SqlClient";
import {
  makeDatabaseWithPath,
  makeRuntime,
  nodeLayer,
} from "../orchestration-v2/story/StableUpdate.testkit.ts";
import { isCutAdmissionClosed } from "./admission.ts";
import { recoverPendingVigiliaStableUpdate, runStableUpdate } from "./activation.ts";
import {
  cancelServerStableUpdateCut,
  prepareServerStableUpdateCut,
  sealAndHandoffServerStableUpdate,
} from "./handoff.ts";
import type { StableUpdateInventory, StableUpdateLifecycle } from "./inventory.ts";

const prevRev = "1".repeat(40);
const nextRev = "2".repeat(40);
const thirdRev = "3".repeat(40);
const FIXED_NOW_ISO = "2026-12-20T12:00:00.000Z";
const FIXED_NOW_MS = 1_797_768_000_000;

/**
 * Builds a synthetic executable that speaks BOTH the positive trial IPC protocol
 * (`MESURA_STABLE_UPDATE_TRIAL_CONTEXT` -> `prepared` with matching fields) AND the active
 * readiness + local HTTP control protocol (`MESURA_STABLE_UPDATE_ACTIVE_CONTEXT` -> atomic
 * `active-ready` + loopback HTTP `/_mesura/stable-update/{status,recover,retry-turn}`).
 */
function buildSyntheticRuntimeScript(options: {
  readonly logFile: string;
  readonly revision: string;
  readonly trialDbPaths?: ReadonlyArray<string>;
  readonly trialEvent?: string;
  readonly activeDbPaths?: ReadonlyArray<string>;
  readonly failTrial?: boolean;
  readonly silentExitZeroTrial?: boolean;
  readonly hangTrialUntilKilled?: boolean;
  readonly failActiveReadiness?: boolean;
  readonly stayAliveMs?: number;
  readonly environmentId?: string;
  readonly retryableThreadId?: string;
  readonly holdOwnerLock?: boolean;
}): string {
  return `
import * as fs from "node:fs";
import * as http from "node:http";
import * as crypto from "node:crypto";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";

const logFile = ${JSON.stringify(options.logFile)};
const expectedRev = ${JSON.stringify(options.revision)};
const trialRaw = process.env[${JSON.stringify(STABLE_UPDATE_TRIAL_CONTEXT_ENV)}];
const activeRaw = process.env[${JSON.stringify(STABLE_UPDATE_ACTIVE_CONTEXT_ENV)}];

function readStartTime(pid) {
  const boot = fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  const stat = fs.readFileSync("/proc/" + pid + "/stat", "utf8");
  const fields = stat.slice(stat.lastIndexOf(")") + 2).trim().split(/\\s+/);
  return boot + ":" + fields[19];
}

if (trialRaw) {
  fs.appendFileSync(logFile, "trial:" + expectedRev + "\\n");
  const ctx = JSON.parse(trialRaw);
  const trialDbs = ${JSON.stringify(options.trialDbPaths ?? [])};
  const trialEvent = ${JSON.stringify(options.trialEvent ?? null)};
  if (trialEvent) {
    for (const p of trialDbs) {
      const db = new DatabaseSync(p);
      db.prepare("INSERT INTO events VALUES (?)").run(trialEvent);
      db.close();
    }
  }
  if (${JSON.stringify(options.failTrial === true)}) {
    process.exit(1);
  }
  if (${JSON.stringify(options.silentExitZeroTrial === true)}) {
    process.exit(0);
  }
  if (${JSON.stringify(options.hangTrialUntilKilled === true)}) {
    const lockPath = path.join(ctx.baseDir, "userdata", "server-owner.sqlite");
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
    const lockDb = new DatabaseSync(lockPath);
    lockDb.exec("BEGIN EXCLUSIVE;");
    process.on("SIGTERM", () => {
      try { lockDb.exec("ROLLBACK;"); lockDb.close(); } catch {}
      process.exit(0);
    });
    setInterval(() => {}, 60_000);
  } else {
    process.on("message", (m) => {
      if (m && m.type === "stop") process.exit(0);
    });
    process.send?.({
      type: "prepared",
      updateId: ctx.attemptId,
      revision: ctx.revision,
      role: ctx.role,
      baseDir: ctx.baseDir,
      nonce: ctx.nonce,
    });
    setInterval(() => {}, 60_000);
  }
} else if (activeRaw) {
  fs.appendFileSync(logFile, "active:" + expectedRev + "\\n");
  if (${JSON.stringify(options.failActiveReadiness === true)}) {
    process.exit(0);
  }
  const ctx = JSON.parse(activeRaw);
  const envId = ${JSON.stringify(options.environmentId ?? "env-test")};
  const retryableThreadId = ${JSON.stringify(options.retryableThreadId ?? "pending-thread")};
  const token = crypto.randomBytes(16).toString("hex");
  const activeDbs = ${JSON.stringify(options.activeDbPaths ?? [])};
  let ownerLockDb = undefined;
  if (${JSON.stringify(options.holdOwnerLock === true)}) {
    const ownerLockPath = path.join(ctx.baseDir, "userdata", "server-owner.sqlite");
    fs.mkdirSync(path.dirname(ownerLockPath), { recursive: true });
    ownerLockDb = new DatabaseSync(ownerLockPath);
    ownerLockDb.exec("BEGIN EXCLUSIVE;");
  }
  const server = http.createServer((req, res) => {
    if (req.headers["x-mesura-stable-update-token"] !== token) {
      res.writeHead(403);
      res.end();
      return;
    }
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      const parsed = body ? JSON.parse(body) : {};
      if (req.url === "/_mesura/stable-update/status") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, baseDir: ctx.baseDir, revision: expectedRev, role: ctx.role, environmentId: envId }));
        return;
      }
      if (req.url === "/_mesura/stable-update/recover") {
        for (const p of activeDbs) {
          if (!fs.existsSync(p)) continue;
          const db = new DatabaseSync(p);
          try {
            const hasTable = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='mesura_stable_update_attempts'").get();
            if (hasTable) {
              db.prepare("UPDATE mesura_stable_update_attempts SET status = 'recovering' WHERE update_id = ? AND status = 'cut'").run(parsed.updateId);
            }
          } finally {
            db.close();
          }
        }
        fs.appendFileSync(logFile, "recover:" + expectedRev + ":" + parsed.updateId + "\\n");
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ recovered: true, environmentId: envId, updateId: parsed.updateId, revision: expectedRev }));
        return;
      }
      if (req.url === "/_mesura/stable-update/retry-turn") {
        if (parsed.threadId !== retryableThreadId) {
          res.writeHead(409, { "content-type": "application/json" });
          res.end(JSON.stringify({ retried: false, error: "thread not retryable" }));
          return;
        }
        fs.appendFileSync(logFile, "retry:" + expectedRev + ":" + parsed.threadId + "\\n");
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ retried: true, environmentId: envId, updateId: parsed.updateId, revision: expectedRev, threadId: parsed.threadId }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  server.listen(0, "127.0.0.1", () => {
    const addr = server.address();
    const origin = "http://127.0.0.1:" + addr.port;
    const startTime = readStartTime(process.pid);
    const stateDir = path.join(ctx.baseDir, "userdata");
    const controlPath = path.join(stateDir, "stable-update-control.json");
    fs.mkdirSync(path.dirname(controlPath), { recursive: true });
    fs.writeFileSync(controlPath, JSON.stringify({
      version: 1,
      pid: process.pid,
      startTime,
      baseDir: ctx.baseDir,
      stateDir,
      environmentId: envId,
      origin,
      token,
      revision: expectedRev,
      role: ctx.role,
      updatedAt: new Date().toISOString(),
    }));
    const tmp = ctx.readyFile + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify({
      type: "active-ready",
      attemptId: ctx.attemptId,
      revision: expectedRev,
      role: ctx.role,
      baseDir: ctx.baseDir,
      stateDir,
      nonce: ctx.nonce,
      pid: process.pid,
      startTime,
      environmentId: envId,
      origin,
      controlToken: token,
      phase1Recovered: true,
    }));
    fs.renameSync(tmp, ctx.readyFile);
  });
  const releaseLock = () => {
    if (ownerLockDb) {
      try { ownerLockDb.exec("ROLLBACK;"); ownerLockDb.close(); } catch {}
      ownerLockDb = undefined;
    }
  };
  const timer = setTimeout(() => { releaseLock(); server.close(() => process.exit(0)); }, ${JSON.stringify(options.stayAliveMs ?? 15_000)});
  process.on("SIGTERM", () => { clearTimeout(timer); releaseLock(); server.close(() => process.exit(0)); });
} else {
  process.exit(2);
}
`;
}

function writeExecutablePackage(
  packageDir: string,
  revision: string,
  scriptBody: string,
  role: "vigilia" | "desktop" = "vigilia",
) {
  NodeFS.mkdirSync(packageDir, { recursive: true });
  const entrypoint = "candidate-entry.mjs";
  const content = `#!${process.execPath}\n${scriptBody}\n`;
  NodeFS.writeFileSync(NodePath.join(packageDir, entrypoint), content, { mode: 0o700 });
  const sha256 = NodeCrypto.createHash("sha256").update(content).digest("hex");
  const packageId = `${role}:${revision}:${sha256.slice(0, 12)}`;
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
      role,
      entrypoint,
      sha256,
      packageId,
    }),
  );
  return { entrypointPath: NodePath.join(packageDir, entrypoint), sha256, packageId };
}

function stagePreviousRevision(baseDir: string, revision: string, scriptBody: string) {
  const revDir = stableUpdatePaths(baseDir).revisionDir(revision);
  const info = writeExecutablePackage(revDir, revision, scriptBody, "vigilia");
  const linkPath = stableUpdatePaths(baseDir).currentLink;
  NodeFS.mkdirSync(NodePath.dirname(linkPath), { recursive: true });
  NodeFS.rmSync(linkPath, { force: true });
  NodeFS.symlinkSync(revDir, linkPath);
  return { revDir, ...info };
}

function initDatabases(
  baseDir: string,
  journalMode: "WAL" | "DELETE" = "WAL",
  includePhase1Schema = false,
) {
  const userdata = NodePath.join(baseDir, "userdata");
  NodeFS.mkdirSync(userdata, { recursive: true });
  const paths = ["state.sqlite", "statev2.sqlite"].map((name) => NodePath.join(userdata, name));
  for (const dbPath of paths) {
    using db = new NodeSqlite.DatabaseSync(dbPath);
    db.exec(`PRAGMA journal_mode = ${journalMode}; CREATE TABLE events (event TEXT NOT NULL);`);
    db.exec("INSERT INTO events VALUES ('initial')");
  }
  if (includePhase1Schema) {
    using db = new NodeSqlite.DatabaseSync(paths[1]!);
    for (const stmt of MESURA_SCHEMA_STATEMENTS) {
      if (stmt.includes("mesura_stable_update_")) db.exec(stmt);
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS orchestration_v2_projection_runs (
        run_id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        status TEXT NOT NULL
      );
    `);
  }
  return paths;
}

function readEvents(dbPath: string): ReadonlyArray<string> {
  using db = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
  expect(db.prepare("PRAGMA integrity_check").get()?.integrity_check).toBe("ok");
  return (
    db.prepare("SELECT event FROM events ORDER BY rowid").all() as Array<{ event: string }>
  ).map((row) => row.event);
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

async function spawnOwnerLockHolder(
  baseDir: string,
  options?: { readonly pidOnlyMetadata?: boolean; readonly wrongStartTime?: boolean },
) {
  const lockPath = stableUpdatePaths(baseDir).serverOwnerLockFile;
  const runtimePath = stableUpdatePaths(baseDir).serverRuntimeFile;
  NodeFS.mkdirSync(NodePath.dirname(lockPath), { recursive: true });
  const child = NodeChildProcess.spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import { DatabaseSync } from "node:sqlite";
       import * as fs from "node:fs";
       const [lockPath, runtimePath, baseDir, pidOnly, wrongStart] = process.argv.slice(1);
       const db = new DatabaseSync(lockPath);
       db.exec("BEGIN EXCLUSIVE;");
       const boot = fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
       const stat = fs.readFileSync("/proc/" + process.pid + "/stat", "utf8");
       const fields = stat.slice(stat.lastIndexOf(")") + 2).trim().split(/\\s+/);
       const startTime = boot + ":" + fields[19];
       const record = pidOnly === "1"
         ? { pid: process.pid }
         : { pid: process.pid, processStartTime: wrongStart === "1" ? boot + ":999999999" : startTime, baseDir };
       fs.writeFileSync(runtimePath, JSON.stringify(record));
       process.on("SIGTERM", () => { try { db.exec("ROLLBACK;"); db.close(); } catch {} process.exit(0); });
       process.send?.({ type: "locked", pid: process.pid, startTime });
       setInterval(() => {}, 60_000);`,
      lockPath,
      runtimePath,
      baseDir,
      options?.pidOnlyMetadata ? "1" : "0",
      options?.wrongStartTime ? "1" : "0",
    ],
    { stdio: ["ignore", "ignore", "pipe", "ipc"] },
  );
  const identity = await new Promise<{ readonly pid: number; readonly startTime: string }>(
    (resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code) => reject(new Error(`owner exited early: ${String(code)}`)));
      child.on("message", (msg) => {
        if (
          typeof msg === "object" &&
          msg !== null &&
          "type" in msg &&
          msg.type === "locked" &&
          "pid" in msg &&
          "startTime" in msg
        ) {
          resolve({ pid: Number(msg.pid), startTime: String(msg.startTime) });
        }
      });
    },
  );
  return { child, identity };
}

it("real Vigilia host refuses missing preflight evidence while owned, then stops verified owner, runs IPC trial + active readiness, and commits", async () => {
  using root = NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "mesura-vigilia-real-"));
  const baseDir = NodePath.join(root.path, "home");
  const packageDir = NodePath.join(root.path, "pkg");
  const logFile = NodePath.join(root.path, "starts.log");
  const databases = initDatabases(baseDir, "WAL", true);
  NodeFS.writeFileSync(stableUpdatePaths(baseDir).environmentIdFile, "env-vigilia-1");
  await writeSelectedRevisionFile(baseDir, prevRev);
  const pkgInfo = writeExecutablePackage(
    packageDir,
    nextRev,
    buildSyntheticRuntimeScript({
      logFile,
      revision: nextRev,
      trialDbPaths: databases,
      trialEvent: "real trial migration",
      activeDbPaths: databases,
      environmentId: "env-vigilia-1",
    }),
  );

  // Unrelated historical deferred row must NOT block a new activation.
  {
    using db = new NodeSqlite.DatabaseSync(databases[1]!);
    db.exec(`
      INSERT INTO mesura_stable_update_attempts
      VALUES('env-vigilia-1','old-deferred-attempt','old-pkg','deferred','t','t','t','["approval"]','[]','[]');
    `);
  }

  const { child: owner, identity } = await spawnOwnerLockHolder(baseDir);
  try {
    const refused = await runStableUpdate({
      action: "activate",
      attemptId: "vigilia-real-1",
      baseDir,
      packageDirectory: packageDir,
      databasePaths: databases,
    });
    expect(refused).toEqual({ status: "refused", revision: prevRev, reason: "active-use" });
    expect(owner.exitCode).toBeNull();

    const committed = await runStableUpdate({
      action: "activate",
      attemptId: "vigilia-real-1",
      baseDir,
      packageDirectory: packageDir,
      databasePaths: databases,
      environmentId: "env-vigilia-1",
      previousOwner: identity,
      preflightNowMs: FIXED_NOW_MS,
      preflightEvidence: {
        attemptId: "vigilia-real-1",
        environmentId: "env-vigilia-1",
        revision: nextRev,
        packageId: pkgInfo.packageId,
        owner: identity,
        unsavedDrafts: [],
        activeTerminals: [],
        inUse: false,
        recordedAt: FIXED_NOW_ISO,
      },
    });
    expect(committed).toEqual({ status: "committed", revision: nextRev });
    expect(NodeFS.readlinkSync(stableUpdatePaths(baseDir).currentLink)).toBe(
      stableUpdatePaths(baseDir).revisionDir(nextRev),
    );
    expect(NodeFS.readFileSync(logFile, "utf8").trim().split("\n")).toEqual([
      `trial:${nextRev}`,
      `active:${nextRev}`,
      `recover:${nextRev}:vigilia-real-1`,
    ]);
    for (const dbPath of databases) {
      expect(readEvents(dbPath)).toEqual(["initial", "real trial migration"]);
    }

    // Targeted per-thread retry goes through the running active server's local control endpoint.
    const retried = await runStableUpdate({
      action: "retry-thread",
      attemptId: "vigilia-real-1",
      baseDir,
      databasePaths: databases,
      environmentId: "env-vigilia-1",
      threadId: "pending-thread",
    });
    expect(retried).toEqual({ status: "committed", revision: nextRev });
    expect(NodeFS.readFileSync(logFile, "utf8").trim().split("\n")).toContain(
      `retry:${nextRev}:pending-thread`,
    );

    // Repeated invocation on a committed attempt is idempotent without re-running trial.
    const repeated = await runStableUpdate({
      action: "activate",
      attemptId: "vigilia-real-1",
      baseDir,
      packageDirectory: packageDir,
      databasePaths: databases,
    });
    expect(repeated).toEqual({ status: "committed", revision: nextRev });
  } finally {
    await stopActiveReadyChild(baseDir, "vigilia-real-1");
    if (owner.exitCode === null && owner.signalCode === null) owner.kill("SIGKILL");
  }
});

it("rollback removes trial-created WAL/SHM sidecars when original databases had none and boots previous active revision", async () => {
  using root = NodeFS.mkdtempDisposableSync(
    NodePath.join(NodeOS.tmpdir(), "mesura-vigilia-nowal-"),
  );
  const baseDir = NodePath.join(root.path, "home");
  const packageDir = NodePath.join(root.path, "pkg");
  const logFile = NodePath.join(root.path, "starts.log");
  const databases = initDatabases(baseDir, "DELETE");
  await writeSelectedRevisionFile(baseDir, prevRev);
  stagePreviousRevision(
    baseDir,
    prevRev,
    buildSyntheticRuntimeScript({ logFile, revision: prevRev }),
  );
  for (const dbPath of databases) {
    expect(NodeFS.existsSync(`${dbPath}-wal`)).toBe(false);
    expect(NodeFS.existsSync(`${dbPath}-shm`)).toBe(false);
  }

  writeExecutablePackage(
    packageDir,
    nextRev,
    `import { DatabaseSync } from "node:sqlite";
     for (const p of ${JSON.stringify(databases)}) {
       const db = new DatabaseSync(p);
       db.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; INSERT INTO events VALUES ('trial wal write')");
     }
     process.exit(1);`,
  );

  try {
    const outcome = await runStableUpdate({
      action: "activate",
      attemptId: "vigilia-no-sidecars",
      baseDir,
      packageDirectory: packageDir,
      databasePaths: databases,
      preflightNowMs: FIXED_NOW_MS,
      preflightEvidence: {
        unsavedDrafts: [],
        activeTerminals: [],
        inUse: false,
        recordedAt: FIXED_NOW_ISO,
      },
    });
    expect(outcome).toEqual({ status: "rolled-back", revision: prevRev });
    expect(NodeFS.readFileSync(logFile, "utf8").trim().split("\n")).toContain(`active:${prevRev}`);
    for (const dbPath of databases) {
      expect(NodeFS.existsSync(`${dbPath}-wal`)).toBe(false);
      expect(NodeFS.existsSync(`${dbPath}-shm`)).toBe(false);
      expect(readEvents(dbPath)).toEqual(["initial"]);
    }

    // Replaying the rolled-back attemptId is refused so newer writes can never be overwritten by its stale snapshot.
    {
      using db = new NodeSqlite.DatabaseSync(databases[0]!);
      db.exec("INSERT INTO events VALUES ('after rollback write')");
    }
    const replay = await runStableUpdate({
      action: "activate",
      attemptId: "vigilia-no-sidecars",
      baseDir,
      packageDirectory: packageDir,
      databasePaths: databases,
      preflightNowMs: FIXED_NOW_MS,
      preflightEvidence: {
        unsavedDrafts: [],
        activeTerminals: [],
        inUse: false,
        recordedAt: FIXED_NOW_ISO,
      },
    });
    expect(replay).toEqual({ status: "refused", revision: prevRev, reason: "invalid-request" });
    expect(readEvents(databases[0]!)).toEqual(["initial", "after rollback write"]);
  } finally {
    await stopActiveReadyChild(baseDir, "vigilia-no-sidecars");
  }
});

it("recovers cleanly from a crash during rollback restoration and refuses concurrent or unsafe activations", async () => {
  using root = NodeFS.mkdtempDisposableSync(
    NodePath.join(NodeOS.tmpdir(), "mesura-vigilia-crash-"),
  );
  const baseDir = NodePath.join(root.path, "home");
  const packageDir = NodePath.join(root.path, "pkg");
  const logFile = NodePath.join(root.path, "starts.log");
  const databases = initDatabases(baseDir, "WAL");
  await writeSelectedRevisionFile(baseDir, prevRev);
  const prevStaged = stagePreviousRevision(
    baseDir,
    prevRev,
    buildSyntheticRuntimeScript({ logFile, revision: prevRev }),
  );
  writeExecutablePackage(
    packageDir,
    nextRev,
    buildSyntheticRuntimeScript({ logFile, revision: nextRev }),
  );

  const unsafeHome = await runStableUpdate({
    action: "activate",
    attemptId: "safe-id",
    baseDir: NodePath.join(NodeOS.homedir(), ".t3"),
    packageDirectory: packageDir,
  });
  expect(unsafeHome.status).toBe("refused");
  expect(unsafeHome.reason).toBe("unsafe-path");

  const unsafeAttempt = await runStableUpdate({
    action: "activate",
    attemptId: "../escape",
    baseDir,
    packageDirectory: packageDir,
  });
  expect(unsafeAttempt.status).toBe("refused");
  expect(unsafeAttempt.reason).toBe("unsafe-path");

  const attemptId = "crash-mid-restore";
  const paths = stableUpdatePaths(baseDir, attemptId);
  await createImmutableSnapshot({ snapshotDir: paths.snapshotDir!, databasePaths: databases });
  NodeFS.writeFileSync(databases[0]!, "corrupted partial restore bytes");
  await replaceFileDurably(
    paths.restoreMarkerFile!,
    JSON.stringify({ startedAt: "2026-12-20T00:00:00Z" }),
  );
  await replaceFileDurably(
    paths.attemptStateFile!,
    JSON.stringify({
      version: 1,
      attemptId,
      role: "vigilia",
      previousRevision: prevRev,
      targetRevision: nextRev,
      packageId: `vigilia:${nextRev}:000000000000`,
      packageDirectory: packageDir,
      databasePaths: databases,
      phase: "rolling-back",
      shutdownConfirmed: true,
      snapshotComplete: true,
      previousTarget: {
        revision: prevRev,
        revisionDir: prevStaged.revDir,
        entrypointPath: prevStaged.entrypointPath,
      },
      retriedThreadIds: [],
      updatedAt: "2026-12-20T00:00:00Z",
    }),
  );
  await replaceFileDurably(
    paths.activeAttemptFile,
    JSON.stringify({ attemptId, role: "vigilia", updatedAt: "2026-12-20T00:00:00Z" }),
  );

  const heldLock = tryAcquireSqliteExclusiveLock(paths.installerLockFile, 0);
  expect(heldLock).toBeDefined();
  try {
    const blocked = await runStableUpdate({
      action: "activate",
      attemptId: "other-attempt",
      baseDir,
      packageDirectory: packageDir,
    });
    expect(blocked).toEqual({
      status: "refused",
      revision: prevRev,
      reason: "concurrent-activation",
    });
  } finally {
    heldLock?.close();
  }

  try {
    const recovered = await recoverPendingVigiliaStableUpdate(baseDir);
    expect(recovered).toEqual({ status: "rolled-back", revision: prevRev });
    expect(NodeFS.existsSync(paths.restoreMarkerFile!)).toBe(false);
    expect((await readStableUpdateAttemptState(baseDir, attemptId))?.phase).toBe("rolled-back");
    expect(NodeFS.readFileSync(logFile, "utf8").trim().split("\n")).toContain(`active:${prevRev}`);
    for (const dbPath of databases) {
      expect(readEvents(dbPath)).toEqual(["initial"]);
    }
  } finally {
    await stopActiveReadyChild(baseDir, attemptId);
  }
});

it("standalone Vigilia activation CLI and packaged bin.ts __stable-update run with serializable request files and no callbacks", async () => {
  using root = NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "mesura-vigilia-cli-"));
  const baseDir = NodePath.join(root.path, "home");
  const packageDir = NodePath.join(root.path, "pkg");
  const logFile = NodePath.join(root.path, "starts.log");
  const databases = initDatabases(baseDir, "WAL");
  await writeSelectedRevisionFile(baseDir, prevRev);
  writeExecutablePackage(
    packageDir,
    nextRev,
    buildSyntheticRuntimeScript({ logFile, revision: nextRev, activeDbPaths: databases }),
  );

  const requestFile = NodePath.join(root.path, "request.json");
  NodeFS.writeFileSync(
    requestFile,
    JSON.stringify({
      action: "activate",
      attemptId: "cli-standalone-1",
      baseDir,
      packageDirectory: packageDir,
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

  const binEntry = NodeURL.fileURLToPath(new URL("../bin.ts", import.meta.url));
  try {
    const result = NodeChildProcess.spawnSync(
      process.execPath,
      [binEntry, "__stable-update", "--request-file", requestFile],
      { encoding: "utf8" },
    );
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout.trim())).toEqual({ status: "committed", revision: nextRev });
    expect(NodeFS.readFileSync(logFile, "utf8").trim().split("\n")).toEqual([
      `trial:${nextRev}`,
      `active:${nextRev}`,
      `recover:${nextRev}:cli-standalone-1`,
    ]);
  } finally {
    await stopActiveReadyChild(baseDir, "cli-standalone-1");
  }
});

it("refuses PID-only and mismatched-startTime server-runtime.json without signaling synthetic owners", async () => {
  using root = NodeFS.mkdtempDisposableSync(
    NodePath.join(NodeOS.tmpdir(), "mesura-vigilia-pid-only-"),
  );
  for (const variant of ["pid-only", "wrong-start"] as const) {
    const baseDir = NodePath.join(root.path, variant, "home");
    const packageDir = NodePath.join(root.path, variant, "pkg");
    const logFile = NodePath.join(root.path, variant, "starts.log");
    const databases = initDatabases(baseDir, "WAL");
    await writeSelectedRevisionFile(baseDir, prevRev);
    writeExecutablePackage(
      packageDir,
      nextRev,
      buildSyntheticRuntimeScript({ logFile, revision: nextRev }),
    );

    const { child: owner } = await spawnOwnerLockHolder(baseDir, {
      pidOnlyMetadata: variant === "pid-only",
      wrongStartTime: variant === "wrong-start",
    });
    try {
      const outcome = await runStableUpdate({
        action: "activate",
        attemptId: `vigilia-${variant}`,
        baseDir,
        packageDirectory: packageDir,
        databasePaths: databases,
        preflightNowMs: FIXED_NOW_MS,
        preflightEvidence: {
          unsavedDrafts: [],
          activeTerminals: [],
          inUse: false,
          recordedAt: FIXED_NOW_ISO,
        },
      });
      expect(outcome, variant).toEqual({
        status: "refused",
        revision: prevRev,
        reason: "active-use",
      });
      expect(owner.exitCode, variant).toBeNull();
      expect(owner.signalCode, variant).toBeNull();
    } finally {
      if (owner.exitCode === null && owner.signalCode === null) owner.kill("SIGKILL");
    }
  }
});

it("refuses Phase 1 draining attempt, wrong identity, unsealed live work, and stale preflight evidence before shutdown", async () => {
  using root = NodeFS.mkdtempDisposableSync(
    NodePath.join(NodeOS.tmpdir(), "mesura-vigilia-phase1-preflight-"),
  );
  const baseDir = NodePath.join(root.path, "home");
  const packageDir = NodePath.join(root.path, "pkg");
  const logFile = NodePath.join(root.path, "starts.log");
  const databases = initDatabases(baseDir, "WAL", true);
  NodeFS.writeFileSync(stableUpdatePaths(baseDir).environmentIdFile, "env-1");
  await writeSelectedRevisionFile(baseDir, prevRev);
  const pkgInfo = writeExecutablePackage(
    packageDir,
    nextRev,
    buildSyntheticRuntimeScript({ logFile, revision: nextRev }),
  );

  // 1. Draining attempt with blockers & pending turn refuses.
  {
    using db = new NodeSqlite.DatabaseSync(databases[1]!);
    db.exec(`
      INSERT INTO mesura_stable_update_attempts VALUES('env-1','phase1-cut','pkg','draining','t','t','t','["owner-unsealed"]','[]','[]');
      INSERT INTO mesura_stable_update_turns VALUES('env-1','phase1-cut','pending-thread','run-1',NULL,NULL,'pending',NULL,NULL,0,0,'t');
    `);
  }
  expect(
    await runStableUpdate({
      action: "activate",
      attemptId: "vigilia-phase1-draining",
      baseDir,
      packageDirectory: packageDir,
      databasePaths: databases,
    }),
  ).toEqual({ status: "refused", revision: prevRev, reason: "active-use" });

  // 2. Wrong package_id on a sealed cut refuses.
  {
    using db = new NodeSqlite.DatabaseSync(databases[1]!);
    db.exec("DELETE FROM mesura_stable_update_attempts; DELETE FROM mesura_stable_update_turns;");
    db.exec(
      "INSERT INTO mesura_stable_update_attempts VALUES('env-1','attempt-cut','wrong-pkg','cut','t','t','t','[]','[]','[]');",
    );
  }
  expect(
    await runStableUpdate({
      action: "activate",
      attemptId: "attempt-cut",
      baseDir,
      packageDirectory: packageDir,
      databasePaths: databases,
      environmentId: "env-1",
    }),
  ).toEqual({ status: "refused", revision: prevRev, reason: "active-use" });

  // 3. Live active run in orchestration_v2_projection_runs without a sealed cut refuses.
  {
    using db = new NodeSqlite.DatabaseSync(databases[1]!);
    db.exec("DELETE FROM mesura_stable_update_attempts;");
    db.exec(
      "INSERT INTO orchestration_v2_projection_runs VALUES('run-live','thread-live','running');",
    );
  }
  expect(
    await runStableUpdate({
      action: "activate",
      attemptId: "attempt-unsealed-live",
      baseDir,
      packageDirectory: packageDir,
      databasePaths: databases,
      environmentId: "env-1",
      preflightNowMs: FIXED_NOW_MS,
      preflightEvidence: {
        unsavedDrafts: [],
        activeTerminals: [],
        inUse: false,
        recordedAt: FIXED_NOW_ISO,
      },
    }),
  ).toEqual({ status: "refused", revision: prevRev, reason: "active-use" });

  // 4. Stale preflight evidence refuses even when sealed cut matches.
  {
    using db = new NodeSqlite.DatabaseSync(databases[1]!);
    db.prepare(
      "INSERT INTO mesura_stable_update_attempts VALUES('env-1','attempt-stale',?,'cut','t','t','t','[]','[]','[]')",
    ).run(pkgInfo.packageId);
  }
  expect(
    await runStableUpdate({
      action: "activate",
      attemptId: "attempt-stale",
      baseDir,
      packageDirectory: packageDir,
      databasePaths: databases,
      environmentId: "env-1",
      preflightEvidence: {
        unsavedDrafts: [],
        activeTerminals: [],
        inUse: false,
        recordedAt: "2020-01-01T00:00:00.000Z",
      },
    }),
  ).toEqual({ status: "refused", revision: prevRev, reason: "active-use" });
});

it("rejects silent exit-0 trial candidate, safely terminates timed-out trial before rollback, and retains forward recovery on active readiness failure", async () => {
  using root = NodeFS.mkdtempDisposableSync(
    NodePath.join(NodeOS.tmpdir(), "mesura-vigilia-readiness-"),
  );

  // Case A: silent exit-0 trial candidate rolls back cleanly to previous active revision.
  {
    const baseDir = NodePath.join(root.path, "silent", "home");
    const packageDir = NodePath.join(root.path, "silent", "pkg");
    const logFile = NodePath.join(root.path, "silent", "starts.log");
    const databases = initDatabases(baseDir, "WAL");
    await writeSelectedRevisionFile(baseDir, prevRev);
    stagePreviousRevision(
      baseDir,
      prevRev,
      buildSyntheticRuntimeScript({ logFile, revision: prevRev }),
    );
    writeExecutablePackage(
      packageDir,
      nextRev,
      buildSyntheticRuntimeScript({ logFile, revision: nextRev, silentExitZeroTrial: true }),
    );
    try {
      const outcome = await runStableUpdate({
        action: "activate",
        attemptId: "vigilia-silent-exit-zero",
        baseDir,
        packageDirectory: packageDir,
        databasePaths: databases,
        preflightNowMs: FIXED_NOW_MS,
        preflightEvidence: {
          unsavedDrafts: [],
          activeTerminals: [],
          inUse: false,
          recordedAt: FIXED_NOW_ISO,
        },
      });
      expect(outcome).toEqual({ status: "rolled-back", revision: prevRev });
      expect(NodeFS.readFileSync(logFile, "utf8").trim().split("\n")).toEqual([
        `trial:${nextRev}`,
        `active:${prevRev}`,
        `recover:${prevRev}:vigilia-silent-exit-zero`,
      ]);
    } finally {
      await stopActiveReadyChild(baseDir, "vigilia-silent-exit-zero");
    }
  }

  // Case B: timed-out trial holding server-owner.sqlite is terminated before rollback restores.
  {
    const baseDir = NodePath.join(root.path, "timeout", "home");
    const packageDir = NodePath.join(root.path, "timeout", "pkg");
    const logFile = NodePath.join(root.path, "timeout", "starts.log");
    const databases = initDatabases(baseDir, "WAL");
    await writeSelectedRevisionFile(baseDir, prevRev);
    stagePreviousRevision(
      baseDir,
      prevRev,
      buildSyntheticRuntimeScript({ logFile, revision: prevRev }),
    );
    writeExecutablePackage(
      packageDir,
      nextRev,
      buildSyntheticRuntimeScript({ logFile, revision: nextRev, hangTrialUntilKilled: true }),
    );
    try {
      const outcome = await runStableUpdate({
        action: "activate",
        attemptId: "vigilia-trial-timeout",
        baseDir,
        packageDirectory: packageDir,
        databasePaths: databases,
        trialTimeoutMs: 250,
        preflightNowMs: FIXED_NOW_MS,
        preflightEvidence: {
          unsavedDrafts: [],
          activeTerminals: [],
          inUse: false,
          recordedAt: FIXED_NOW_ISO,
        },
      });
      expect(outcome).toEqual({ status: "rolled-back", revision: prevRev });
      expect(NodeFS.readFileSync(logFile, "utf8").trim().split("\n")).toEqual([
        `trial:${nextRev}`,
        `active:${prevRev}`,
        `recover:${prevRev}:vigilia-trial-timeout`,
      ]);
    } finally {
      await stopActiveReadyChild(baseDir, "vigilia-trial-timeout");
    }
  }

  // Case C: active readiness failure after durable confirmation retains forward-recovery state (not committed, not rolled back).
  {
    const baseDir = NodePath.join(root.path, "active-fail", "home");
    const packageDir = NodePath.join(root.path, "active-fail", "pkg");
    const logFile = NodePath.join(root.path, "active-fail", "starts.log");
    const databases = initDatabases(baseDir, "WAL");
    await writeSelectedRevisionFile(baseDir, prevRev);
    writeExecutablePackage(
      packageDir,
      nextRev,
      buildSyntheticRuntimeScript({ logFile, revision: nextRev, failActiveReadiness: true }),
    );
    await expect(
      runStableUpdate({
        action: "activate",
        attemptId: "vigilia-active-fail",
        baseDir,
        packageDirectory: packageDir,
        databasePaths: databases,
        preflightNowMs: FIXED_NOW_MS,
        preflightEvidence: {
          unsavedDrafts: [],
          activeTerminals: [],
          inUse: false,
          recordedAt: FIXED_NOW_ISO,
        },
      }),
    ).rejects.toThrow(/exited without matching readiness evidence/i);
    const retained = await readStableUpdateAttemptState(baseDir, "vigilia-active-fail");
    expect(retained?.phase).toBe("confirmed");
    // Rollback must be permanently refused once confirmed.
    expect(
      await runStableUpdate({
        action: "rollback",
        attemptId: "vigilia-active-fail",
        baseDir,
        databasePaths: databases,
      }),
    ).toEqual({ status: "refused", revision: nextRev, reason: "already-committed" });
  }
});

effectIt.live(
  "connects server-owned Phase 1 lifecycle (blocker, cancel, sealCut) to real serializable handoff",
  () =>
    Effect.gen(function* () {
      using root = NodeFS.mkdtempDisposableSync(
        NodePath.join(NodeOS.tmpdir(), "mesura-vigilia-handoff-"),
      );
      const baseDir = NodePath.join(root.path, "home");
      const packageDir = NodePath.join(root.path, "pkg");
      const logFile = NodePath.join(root.path, "starts.log");
      const databases = initDatabases(baseDir, "WAL", true);
      NodeFS.writeFileSync(stableUpdatePaths(baseDir).environmentIdFile, "env-handoff");
      yield* Effect.promise(() => writeSelectedRevisionFile(baseDir, prevRev));
      const pkgInfo = writeExecutablePackage(
        packageDir,
        thirdRev,
        buildSyntheticRuntimeScript({
          logFile,
          revision: thirdRev,
          activeDbPaths: databases,
          environmentId: "env-handoff",
        }),
      );

      // Mocked Phase 1 lifecycle backed by real mesura_stable_update_attempts SQLite rows.
      let hasBlocker = true;
      const dbPath = databases[1]!;
      const lifecycle: StableUpdateLifecycle = {
        begin: ({ environmentId, updateId, packageId }) =>
          Effect.sync(() => {
            using db = new NodeSqlite.DatabaseSync(dbPath);
            db.prepare(
              `INSERT INTO mesura_stable_update_attempts
               VALUES (?, ?, ?, 'draining', 't', 't', 't', ?, '[]', '[]')
               ON CONFLICT(environment_id, update_id) DO UPDATE SET status='draining', blockers_json=excluded.blockers_json`,
            ).run(
              environmentId,
              updateId,
              packageId,
              JSON.stringify(hasBlocker ? [{ kind: "approval", threadId: "t-1" }] : []),
            );
          }),
        read: ({ environmentId, updateId }) =>
          Effect.sync(() => {
            using db = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
            const row = db
              .prepare(
                "SELECT package_id, status, blockers_json FROM mesura_stable_update_attempts WHERE environment_id = ? AND update_id = ?",
              )
              .get(environmentId, updateId) as {
              readonly package_id: string;
              readonly status: StableUpdateInventory["status"];
              readonly blockers_json: string;
            };
            return {
              environmentId,
              updateId,
              packageId: row.package_id,
              status: row.status,
              blockers: JSON.parse(row.blockers_json),
              turns: [],
            } satisfies StableUpdateInventory;
          }),
        cancel: ({ environmentId, updateId }) =>
          Effect.sync(() => {
            using db = new NodeSqlite.DatabaseSync(dbPath);
            db.prepare(
              "UPDATE mesura_stable_update_attempts SET status = 'cancelled' WHERE environment_id = ? AND update_id = ?",
            ).run(environmentId, updateId);
          }),
        sealCut: ({ environmentId, updateId }) =>
          Effect.sync(() => {
            using db = new NodeSqlite.DatabaseSync(dbPath);
            db.prepare(
              "UPDATE mesura_stable_update_attempts SET status = 'cut', blockers_json = '[]' WHERE environment_id = ? AND update_id = ?",
            ).run(environmentId, updateId);
          }),
        recover: () => Effect.void,
        retryTurn: () => Effect.void,
      };

      // 1. Blocker surfaces without cutting, and cancellation reopens cleanly.
      const blocked = yield* prepareServerStableUpdateCut({
        lifecycle,
        environmentId: "env-handoff",
        attemptId: "handoff-attempt-1",
        role: "vigilia",
        packageDirectory: packageDir,
      });
      expect(blocked.status).toBe("blocked");
      yield* cancelServerStableUpdateCut({
        lifecycle,
        environmentId: "env-handoff",
        attemptId: "handoff-attempt-1",
      });

      // 2. Once blocker is resolved (e.g. via Stop/approval), sealCut + handoff produces a serializable request that commits.
      hasBlocker = false;
      const draining = yield* prepareServerStableUpdateCut({
        lifecycle,
        environmentId: "env-handoff",
        attemptId: "handoff-attempt-2",
        role: "vigilia",
        packageDirectory: packageDir,
      });
      expect(draining.status).toBe("draining");
      const handoff = yield* sealAndHandoffServerStableUpdate({
        lifecycle,
        environmentId: "env-handoff",
        attemptId: "handoff-attempt-2",
        role: "vigilia",
        baseDir,
        pkg: draining.status === "draining" ? draining.pkg : (undefined as never),
        databasePaths: databases,
        unsavedDrafts: [],
        activeTerminals: [],
      });
      expect(handoff.status).toBe("handed-off");
      if (handoff.status !== "handed-off") {
        throw new Error("Expected handed-off status");
      }
      expect(handoff.inventory.status).toBe("cut");
      expect(handoff.evidence.packageId).toBe(pkgInfo.packageId);

      const entry = NodeURL.fileURLToPath(new URL("./activation.ts", import.meta.url));
      try {
        const cli = NodeChildProcess.spawnSync(
          process.execPath,
          [entry, "--request-file", handoff.requestFile],
          { encoding: "utf8" },
        );
        expect(cli.status, cli.stderr).toBe(0);
        expect(JSON.parse(cli.stdout.trim())).toEqual({ status: "committed", revision: thirdRev });
        // Verify Phase 1 row was transitioned from 'cut' to 'recovering' by the running active server.
        using db = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
        const after = db
          .prepare(
            "SELECT status FROM mesura_stable_update_attempts WHERE environment_id = 'env-handoff' AND update_id = 'handoff-attempt-2'",
          )
          .get() as { readonly status?: string };
        expect(after.status).toBe("recovering");
      } finally {
        yield* Effect.promise(() => stopActiveReadyChild(baseDir, "handoff-attempt-2"));
      }
    }),
);

it("refuses unrelated process not holding server-owner.sqlite, recovers crash during shutdown, and recovers post-confirmation without packageDirectory", async () => {
  using root = NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "mesura-vigilia-edge-"));

  // 1. Unrelated synthetic child (with valid bootId:ticks startTime) NOT holding server-owner.sqlite must NEVER be signaled.
  {
    const baseDir = NodePath.join(root.path, "unrelated", "home");
    const packageDir = NodePath.join(root.path, "unrelated", "pkg");
    const logFile = NodePath.join(root.path, "unrelated", "starts.log");
    const databases = initDatabases(baseDir, "WAL");
    await writeSelectedRevisionFile(baseDir, prevRev);
    writeExecutablePackage(
      packageDir,
      nextRev,
      buildSyntheticRuntimeScript({ logFile, revision: nextRev }),
    );
    const { child: realOwner } = await spawnOwnerLockHolder(baseDir);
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
      NodeFS.writeFileSync(
        stableUpdatePaths(baseDir).serverRuntimeFile,
        JSON.stringify({ pid: bystander.pid, processStartTime: bystanderStart, baseDir }),
      );
      const outcome = await runStableUpdate({
        action: "activate",
        attemptId: "vigilia-bystander-refuse",
        baseDir,
        packageDirectory: packageDir,
        databasePaths: databases,
        previousOwner: { pid: bystander.pid!, startTime: bystanderStart! },
        preflightNowMs: FIXED_NOW_MS,
        preflightEvidence: {
          unsavedDrafts: [],
          activeTerminals: [],
          inUse: false,
          recordedAt: FIXED_NOW_ISO,
        },
      });
      expect(outcome).toEqual({ status: "refused", revision: prevRev, reason: "active-use" });
      expect(bystander.exitCode).toBeNull();
      expect(bystander.signalCode).toBeNull();
    } finally {
      if (bystander.exitCode === null && bystander.signalCode === null) bystander.kill("SIGKILL");
      if (realOwner.exitCode === null && realOwner.signalCode === null) realOwner.kill("SIGKILL");
    }
  }

  // 2. Crash during preparing-shutdown (before shutdown-confirmed) recovers previous revision cleanly.
  {
    const baseDir = NodePath.join(root.path, "shutdown-crash", "home");
    const logFile = NodePath.join(root.path, "shutdown-crash", "starts.log");
    const databases = initDatabases(baseDir, "WAL");
    await writeSelectedRevisionFile(baseDir, prevRev);
    const prevStaged = stagePreviousRevision(
      baseDir,
      prevRev,
      buildSyntheticRuntimeScript({ logFile, revision: prevRev }),
    );
    const attemptId = "crash-preparing-shutdown";
    const paths = stableUpdatePaths(baseDir, attemptId);
    await replaceFileDurably(
      paths.attemptStateFile!,
      JSON.stringify({
        version: 1,
        attemptId,
        role: "vigilia",
        previousRevision: prevRev,
        targetRevision: nextRev,
        packageId: `vigilia:${nextRev}:000000000000`,
        packageDirectory: NodePath.join(root.path, "missing-pkg"),
        databasePaths: databases,
        phase: "preparing-shutdown",
        shutdownConfirmed: false,
        snapshotComplete: false,
        previousTarget: {
          revision: prevRev,
          revisionDir: prevStaged.revDir,
          entrypointPath: prevStaged.entrypointPath,
        },
        retriedThreadIds: [],
        updatedAt: "2026-12-20T00:00:00Z",
      }),
    );
    await replaceFileDurably(
      paths.activeAttemptFile,
      JSON.stringify({ attemptId, role: "vigilia", updatedAt: "2026-12-20T00:00:00Z" }),
    );
    try {
      const recovered = await recoverPendingVigiliaStableUpdate(baseDir);
      expect(recovered).toEqual({ status: "rolled-back", revision: prevRev });
      expect(NodeFS.readFileSync(logFile, "utf8").trim().split("\n")).toContain(
        `active:${prevRev}`,
      );
    } finally {
      await stopActiveReadyChild(baseDir, attemptId);
    }
  }

  // 3. Post-confirmation Vigilia recovery succeeds without original packageDirectory.
  {
    const baseDir = NodePath.join(root.path, "post-confirm-nopkg", "home");
    const packageDir = NodePath.join(root.path, "post-confirm-nopkg", "pkg");
    const logFile = NodePath.join(root.path, "post-confirm-nopkg", "starts.log");
    const databases = initDatabases(baseDir, "WAL");
    await writeSelectedRevisionFile(baseDir, prevRev);
    const pkgInfo = writeExecutablePackage(
      packageDir,
      nextRev,
      buildSyntheticRuntimeScript({ logFile, revision: nextRev }),
    );
    const attemptId = "vigilia-confirmed-no-pkg";
    const paths = stableUpdatePaths(baseDir, attemptId);
    const stagedRevDir = paths.revisionDir(nextRev);
    NodeFS.cpSync(packageDir, stagedRevDir, { recursive: true });
    const stagedEntry = NodePath.join(stagedRevDir, "candidate-entry.mjs");
    await replaceFileDurably(
      paths.attemptStateFile!,
      JSON.stringify({
        version: 1,
        attemptId,
        role: "vigilia",
        previousRevision: prevRev,
        targetRevision: nextRev,
        packageId: pkgInfo.packageId,
        packageDirectory: packageDir,
        databasePaths: databases,
        phase: "confirmed",
        shutdownConfirmed: true,
        snapshotComplete: true,
        confirmedAt: "2026-12-20T00:00:00Z",
        stagedTarget: {
          revision: nextRev,
          revisionDir: stagedRevDir,
          entrypoint: "candidate-entry.mjs",
          entrypointPath: stagedEntry,
          sha256: pkgInfo.sha256,
          packageId: pkgInfo.packageId,
        },
        retriedThreadIds: [],
        updatedAt: "2026-12-20T00:00:00Z",
      }),
    );
    await replaceFileDurably(
      paths.activeAttemptFile,
      JSON.stringify({ attemptId, role: "vigilia", updatedAt: "2026-12-20T00:00:00Z" }),
    );
    NodeFS.rmSync(packageDir, { recursive: true, force: true });
    try {
      const recovered = await recoverPendingVigiliaStableUpdate(baseDir);
      expect(recovered).toEqual({ status: "committed", revision: nextRev });
      expect(NodeFS.readFileSync(logFile, "utf8").trim().split("\n")).toContain(
        `active:${nextRev}`,
      );
    } finally {
      await stopActiveReadyChild(baseDir, attemptId);
    }
  }
});

effectIt.live(
  "Boundary 3: real Phase 1 handoff rejects missing evidence, blockers, write/spawn failures, and revalidation refusals without leaving a sealed cut orphan or closing command admission",
  () =>
    Effect.gen(function* () {
      using root = NodeFS.mkdtempDisposableSync(
        NodePath.join(NodeOS.tmpdir(), "mesura-real-phase1-handoff-"),
      );
      const baseDir = NodePath.join(root.path, "home");
      const packageDir = NodePath.join(root.path, "pkg");
      const logFile = NodePath.join(root.path, "starts.log");
      NodeFS.mkdirSync(NodePath.join(baseDir, "userdata"), { recursive: true });
      NodeFS.writeFileSync(stableUpdatePaths(baseDir).environmentIdFile, "env-phase1-real");
      yield* Effect.promise(() => writeSelectedRevisionFile(baseDir, prevRev));

      const { dbPath, layer: dbLayer } = yield* makeDatabaseWithPath;
      const runtime = yield* makeRuntime(dbLayer, "gen-1");
      const lifecycle = runtime.recovery.stableUpdates;
      const sql = yield* SqlClient.SqlClient.pipe(Effect.provide(dbLayer));

      writeExecutablePackage(
        packageDir,
        thirdRev,
        buildSyntheticRuntimeScript({
          logFile,
          revision: thirdRev,
          activeDbPaths: [dbPath],
          environmentId: "env-phase1-real",
        }),
      );

      const checkAdmissionOpen = () =>
        DateTime.now.pipe(
          Effect.flatMap((now) => isCutAdmissionClosed(sql, now)),
          Effect.map((closed) => !closed),
        );

      // 1. Missing work evidence (unsavedDrafts/activeTerminals omitted) MUST refuse without sealing cut or leaving admission closed.
      const prep1 = yield* prepareServerStableUpdateCut({
        lifecycle,
        environmentId: "env-phase1-real",
        attemptId: "p1-missing-evidence",
        role: "vigilia",
        packageDirectory: packageDir,
      });
      expect(prep1.status).toBe("draining");
      const missingRes = yield* Effect.result(
        sealAndHandoffServerStableUpdate({
          lifecycle,
          environmentId: "env-phase1-real",
          attemptId: "p1-missing-evidence",
          role: "vigilia",
          baseDir,
          pkg: prep1.status === "draining" ? prep1.pkg : (undefined as never),
          databasePaths: [dbPath],
        }),
      );
      const afterMissing = yield* lifecycle.read({
        environmentId: "env-phase1-real",
        updateId: "p1-missing-evidence",
      });
      expect(afterMissing.status).not.toBe("cut");
      expect(yield* checkAdmissionOpen()).toBe(true);
      if (missingRes._tag === "Success") {
        expect((missingRes.success as { status?: string }).status).toBe("refused");
      }

      // 2. Actual blocker (unsavedDrafts) MUST refuse without sealing cut or leaving admission closed.
      const prep2 = yield* prepareServerStableUpdateCut({
        lifecycle,
        environmentId: "env-phase1-real",
        attemptId: "p1-draft-blocker",
        role: "vigilia",
        packageDirectory: packageDir,
      });
      expect(prep2.status).toBe("draining");
      const draftRes = yield* Effect.result(
        sealAndHandoffServerStableUpdate({
          lifecycle,
          environmentId: "env-phase1-real",
          attemptId: "p1-draft-blocker",
          role: "vigilia",
          baseDir,
          pkg: prep2.status === "draining" ? prep2.pkg : (undefined as never),
          databasePaths: [dbPath],
          unsavedDrafts: ["draft-thread-1"],
          activeTerminals: [],
        }),
      );
      const afterDraft = yield* lifecycle.read({
        environmentId: "env-phase1-real",
        updateId: "p1-draft-blocker",
      });
      expect(afterDraft.status).not.toBe("cut");
      expect(yield* checkAdmissionOpen()).toBe(true);
      if (draftRes._tag === "Success") {
        expect((draftRes.success as { status?: string }).status).toBe("refused");
      }

      // 3. Spawn failure (missing detachedInstaller executable) MUST NOT leave a sealed cut orphan or closed admission.
      const prep3 = yield* prepareServerStableUpdateCut({
        lifecycle,
        environmentId: "env-phase1-real",
        attemptId: "p1-spawn-fail",
        role: "vigilia",
        packageDirectory: packageDir,
      });
      expect(prep3.status).toBe("draining");
      const spawnFail = yield* Effect.result(
        sealAndHandoffServerStableUpdate({
          lifecycle,
          environmentId: "env-phase1-real",
          attemptId: "p1-spawn-fail",
          role: "vigilia",
          baseDir,
          pkg: prep3.status === "draining" ? prep3.pkg : (undefined as never),
          databasePaths: [dbPath],
          unsavedDrafts: [],
          activeTerminals: [],
          detachedInstaller: {
            command: NodePath.join(root.path, "does-not-exist-binary"),
            entryPath: NodeURL.fileURLToPath(new URL("./activation.ts", import.meta.url)),
          },
        }),
      );
      expect(spawnFail._tag).toBe("Failure");
      const afterSpawnFail = yield* lifecycle.read({
        environmentId: "env-phase1-real",
        updateId: "p1-spawn-fail",
      });
      expect(afterSpawnFail.status).not.toBe("cut");
      expect(yield* checkAdmissionOpen()).toBe(true);

      // 4. Write failure (unwritable stable-updates root) MUST NOT leave a sealed cut orphan or closed admission.
      const stableRoot = stableUpdatePaths(baseDir).root;
      NodeFS.mkdirSync(stableRoot, { recursive: true, mode: 0o700 });
      NodeFS.chmodSync(stableRoot, 0o500);
      try {
        const prep4 = yield* prepareServerStableUpdateCut({
          lifecycle,
          environmentId: "env-phase1-real",
          attemptId: "p1-write-fail",
          role: "vigilia",
          packageDirectory: packageDir,
        });
        expect(prep4.status).toBe("draining");
        const writeFail = yield* Effect.result(
          sealAndHandoffServerStableUpdate({
            lifecycle,
            environmentId: "env-phase1-real",
            attemptId: "p1-write-fail",
            role: "vigilia",
            baseDir,
            pkg: prep4.status === "draining" ? prep4.pkg : (undefined as never),
            databasePaths: [dbPath],
            unsavedDrafts: [],
            activeTerminals: [],
          }),
        );
        expect(writeFail._tag).toBe("Failure");
        const afterWriteFail = yield* lifecycle.read({
          environmentId: "env-phase1-real",
          updateId: "p1-write-fail",
        });
        expect(afterWriteFail.status).not.toBe("cut");
        expect(yield* checkAdmissionOpen()).toBe(true);
      } finally {
        NodeFS.chmodSync(stableRoot, 0o700);
      }

      // 5. Refusal after revalidation inside the detached installer MUST NOT leave a sealed cut orphan or closed admission.
      const prep5 = yield* prepareServerStableUpdateCut({
        lifecycle,
        environmentId: "env-phase1-real",
        attemptId: "p1-reval-refuse",
        role: "vigilia",
        packageDirectory: packageDir,
      });
      expect(prep5.status).toBe("draining");
      const refusingInstaller = NodePath.join(root.path, "refusing-vigilia-installer.mjs");
      NodeFS.writeFileSync(
        refusingInstaller,
        `process.send?.({ type: "handoff-refused", attemptId: "p1-reval-refuse", reason: "package-integrity" });
         process.exit(0);`,
        { mode: 0o700 },
      );
      const revalRefused = yield* sealAndHandoffServerStableUpdate({
        lifecycle,
        environmentId: "env-phase1-real",
        attemptId: "p1-reval-refuse",
        role: "vigilia",
        baseDir,
        pkg: prep5.status === "draining" ? prep5.pkg : (undefined as never),
        databasePaths: [dbPath],
        unsavedDrafts: [],
        activeTerminals: [],
        detachedInstaller: {
          command: process.execPath,
          entryPath: refusingInstaller,
        },
      });
      expect(revalRefused.status).toBe("refused");
      if (revalRefused.status === "refused") {
        expect(revalRefused.reason).toBe("package-integrity");
      }
      const afterRevalRefuse = yield* lifecycle.read({
        environmentId: "env-phase1-real",
        updateId: "p1-reval-refuse",
      });
      expect(afterRevalRefuse.status).not.toBe("cut");
      expect(yield* checkAdmissionOpen()).toBe(true);

      // 6. Subsequent coordinated retry via real detached Vigilia installer seals cut ONCE after lock + revalidation and commits!
      const prepRetry = yield* prepareServerStableUpdateCut({
        lifecycle,
        environmentId: "env-phase1-real",
        attemptId: "p1-retry-ok",
        role: "vigilia",
        packageDirectory: packageDir,
      });
      expect(prepRetry.status).toBe("draining");
      const vigiliaEntry = NodeURL.fileURLToPath(new URL("./activation.ts", import.meta.url));
      try {
        const committedHandoff = yield* sealAndHandoffServerStableUpdate({
          lifecycle,
          environmentId: "env-phase1-real",
          attemptId: "p1-retry-ok",
          role: "vigilia",
          baseDir,
          pkg: prepRetry.status === "draining" ? prepRetry.pkg : (undefined as never),
          databasePaths: [dbPath],
          unsavedDrafts: [],
          activeTerminals: [],
          detachedInstaller: {
            command: process.execPath,
            entryPath: vigiliaEntry,
          },
        });
        expect(committedHandoff.status).toBe("handed-off");
        if (committedHandoff.status === "handed-off") {
          expect(committedHandoff.inventory.status).toBe("cut");
        }
        const attemptDir = stableUpdatePaths(baseDir, "p1-retry-ok").attemptDir!;
        const stateFile = stableUpdatePaths(baseDir, "p1-retry-ok").attemptStateFile!;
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
        const afterCommit = yield* lifecycle.read({
          environmentId: "env-phase1-real",
          updateId: "p1-retry-ok",
        });
        expect(afterCommit.status).toBe("recovering");
        expect(yield* checkAdmissionOpen()).toBe(true);
      } finally {
        yield* Effect.promise(() => stopActiveReadyChild(baseDir, "p1-retry-ok"));
      }
    }).pipe(Effect.provide(nodeLayer)),
);

it("Boundary 2 & 4 (Vigilia): fails closed on unrelated recovery under held installer lock and rejects spoofed active-ready PID", async () => {
  using root = NodeFS.mkdtempDisposableSync(
    NodePath.join(NodeOS.tmpdir(), "mesura-vigilia-active-id-"),
  );
  const baseDir = NodePath.join(root.path, "home");
  const databases = initDatabases(baseDir, "WAL");
  await writeSelectedRevisionFile(baseDir, prevRev);

  // 1. Unrelated recoverPendingVigiliaStableUpdate while installer holds lock MUST throw (fail closed).
  const paths = stableUpdatePaths(baseDir, "vigilia-locked-1");
  await replaceFileDurably(
    paths.attemptStateFile!,
    JSON.stringify({
      version: 1,
      attemptId: "vigilia-locked-1",
      role: "vigilia",
      previousRevision: prevRev,
      targetRevision: nextRev,
      packageId: `vigilia:${nextRev}:000000000000`,
      packageDirectory: NodePath.join(root.path, "missing"),
      databasePaths: databases,
      phase: "confirmed",
      shutdownConfirmed: true,
      snapshotComplete: true,
      confirmedAt: FIXED_NOW_ISO,
      retriedThreadIds: [],
      updatedAt: FIXED_NOW_ISO,
    }),
  );
  await replaceFileDurably(
    paths.activeAttemptFile,
    JSON.stringify({ attemptId: "vigilia-locked-1", role: "vigilia", updatedAt: FIXED_NOW_ISO }),
  );
  const heldLock = tryAcquireSqliteExclusiveLock(paths.installerLockFile, 0);
  expect(heldLock).toBeDefined();
  try {
    await expect(recoverPendingVigiliaStableUpdate(baseDir)).rejects.toThrow(
      /refusing to start ordinary server/i,
    );
  } finally {
    heldLock?.close();
    NodeFS.rmSync(paths.root, { recursive: true, force: true });
  }

  // 2. Spoofed active-ready PID from an unrelated bystander is rejected.
  await writeSelectedRevisionFile(baseDir, prevRev);
  const bystander = NodeChildProcess.spawn(
    process.execPath,
    ["-e", "setInterval(() => {}, 60000);"],
    {
      stdio: "ignore",
    },
  );
  try {
    const bystanderStart = readLinuxProcessStartTime(bystander.pid!);
    const pkgDir = NodePath.join(root.path, "spoof-pkg");
    writeExecutablePackage(
      pkgDir,
      nextRev,
      `
      import * as fs from "node:fs";
      const trialRaw = process.env[${JSON.stringify(STABLE_UPDATE_TRIAL_CONTEXT_ENV)}];
      const activeRaw = process.env[${JSON.stringify(STABLE_UPDATE_ACTIVE_CONTEXT_ENV)}];
      if (trialRaw) {
        const ctx = JSON.parse(trialRaw);
        process.on("message", (m) => { if (m && m.type === "stop") process.exit(0); });
        process.send?.({ type: "prepared", updateId: ctx.attemptId, revision: ctx.revision, role: ctx.role, baseDir: ctx.baseDir, nonce: ctx.nonce });
        setInterval(() => {}, 60000);
      } else if (activeRaw) {
        const ctx = JSON.parse(activeRaw);
        const tmp = ctx.readyFile + ".tmp";
        fs.writeFileSync(tmp, JSON.stringify({
          type: "active-ready",
          attemptId: ctx.attemptId,
          revision: ${JSON.stringify(nextRev)},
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
      `,
    );
    await expect(
      runStableUpdate({
        action: "activate",
        attemptId: "vigilia-spoof-pid",
        baseDir,
        packageDirectory: pkgDir,
        databasePaths: databases,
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
    if (bystander.exitCode === null && bystander.signalCode === null) bystander.kill("SIGKILL");
  }
});

it("P0-1: rollback recovery preserves new writes accepted by the previous runtime (dead and live) without restoring twice", async () => {
  using root = NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "mesura-rework-p0-1-"));
  const baseDir = NodePath.join(root.path, "home");
  const databases = initDatabases(baseDir, "WAL");
  await writeSelectedRevisionFile(baseDir, prevRev);

  const pkgDir = NodePath.join(root.path, "pkg");
  writeExecutablePackage(pkgDir, nextRev, `process.exit(1);`);

  // Case A: Rollback restores DB, previous runtime starts and commits a NEW row, then installer & runtime die during recoverInventory.
  const attemptDead = "p0-1-rollback-dead-runtime";
  await expect(
    runStableUpdate({
      action: "activate",
      attemptId: attemptDead,
      baseDir,
      packageDirectory: pkgDir,
      databasePaths: databases,
      preflightNowMs: FIXED_NOW_MS,
      preflightEvidence: {
        unsavedDrafts: [],
        activeTerminals: [],
        inUse: false,
        recordedAt: FIXED_NOW_ISO,
      },
      host: {
        startTrial: async () => {
          for (const dbPath of databases) {
            using db = new NodeSqlite.DatabaseSync(dbPath);
            db.prepare("INSERT INTO events VALUES (?)").run("trial-write-to-revert");
          }
          throw new Error("trial failed");
        },
        startActive: async (revision) => {
          await writeSelectedRevisionFile(baseDir, revision);
          // Previous runtime accepts a committed user write right after boot.
          for (const dbPath of databases) {
            using db = new NodeSqlite.DatabaseSync(dbPath);
            db.prepare("INSERT INTO events VALUES (?)").run("new-write-after-rollback-boot");
          }
        },
        recoverInventory: async () => {
          throw new Error("installer crashed during rollback inventory recovery");
        },
      },
    }),
  ).rejects.toThrow(/crashed during rollback inventory recovery/);

  // Recovery after the crash must NOT restore the original snapshot again or erase "new-write-after-rollback-boot".
  let startActiveCalls = 0;
  const recoveredDead = await runStableUpdate({
    action: "recover",
    attemptId: attemptDead,
    baseDir,
    packageDirectory: pkgDir,
    databasePaths: databases,
    host: {
      startActive: async (revision) => {
        startActiveCalls += 1;
        await writeSelectedRevisionFile(baseDir, revision);
      },
      recoverInventory: async () => undefined,
    },
  });
  expect(recoveredDead).toEqual({ status: "rolled-back", revision: prevRev });
  expect(startActiveCalls).toBe(1);
  for (const dbPath of databases) {
    expect(readEvents(dbPath)).toEqual(["initial", "new-write-after-rollback-boot"]);
  }

  // Case B: Same crash, except the previous runtime is STILL LIVE holding server-owner.sqlite and answering control status.
  const liveBase = NodePath.join(root.path, "home-live");
  const liveDbs = initDatabases(liveBase, "WAL");
  await writeSelectedRevisionFile(liveBase, prevRev);
  const liveLog = NodePath.join(root.path, "live-rollback.log");
  const prevStaged = stagePreviousRevision(
    liveBase,
    prevRev,
    buildSyntheticRuntimeScript({
      logFile: liveLog,
      revision: prevRev,
      activeDbPaths: liveDbs,
      holdOwnerLock: true,
    }),
  );
  const attemptLive = "p0-1-rollback-live-runtime";
  try {
    await expect(
      runStableUpdate({
        action: "activate",
        attemptId: attemptLive,
        baseDir: liveBase,
        packageDirectory: pkgDir,
        databasePaths: liveDbs,
        previousActiveCommand: prevStaged.entrypointPath,
        preflightNowMs: FIXED_NOW_MS,
        preflightEvidence: {
          unsavedDrafts: [],
          activeTerminals: [],
          inUse: false,
          recordedAt: FIXED_NOW_ISO,
        },
        host: {
          startTrial: async () => {
            throw new Error("trial failed before confirmation");
          },
          recoverInventory: async () => {
            // Simulate user write accepted by the live previous runtime before installer died.
            for (const dbPath of liveDbs) {
              using db = new NodeSqlite.DatabaseSync(dbPath);
              db.prepare("INSERT INTO events VALUES (?)").run("live-rollback-user-write");
            }
            throw new Error("installer crashed while previous runtime stayed alive");
          },
        },
      }),
    ).rejects.toThrow(/previous runtime stayed alive/);

    let liveStartActiveCalls = 0;
    const recoveredLive = await runStableUpdate({
      action: "recover",
      attemptId: attemptLive,
      baseDir: liveBase,
      packageDirectory: pkgDir,
      databasePaths: liveDbs,
      previousActiveCommand: prevStaged.entrypointPath,
      host: {
        startActive: async () => {
          liveStartActiveCalls += 1;
        },
      },
    });
    expect(recoveredLive).toEqual({ status: "rolled-back", revision: prevRev });
    expect(liveStartActiveCalls).toBe(0);
    for (const dbPath of liveDbs) {
      expect(readEvents(dbPath)).toContain("live-rollback-user-write");
    }
  } finally {
    await stopActiveReadyChild(liveBase, attemptLive);
  }
});

it("P0-2: direct CLI serve refuses to open SQLite past .restore-pending or synthetic trial context without a live installer ticket", async () => {
  using root = NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "mesura-rework-p0-2-"));
  const baseDir = NodePath.join(root.path, "home");
  const userdataDir = NodePath.join(baseDir, "userdata");
  NodeFS.mkdirSync(userdataDir, { recursive: true });
  // Only statev2.sqlite exists (absent legacy state.sqlite), corrupted mid-restore.
  const stateV2Path = NodePath.join(userdataDir, "statev2.sqlite");
  NodeFS.writeFileSync(stateV2Path, "partial-restore-bytes");
  const attemptId = "p0-2-partial-restore";
  const paths = stableUpdatePaths(baseDir, attemptId);
  await replaceFileDurably(paths.restoreMarkerFile!, JSON.stringify({ startedAt: FIXED_NOW_ISO }));
  await replaceFileDurably(
    paths.attemptStateFile!,
    JSON.stringify({
      version: 1,
      attemptId,
      role: "vigilia",
      previousRevision: prevRev,
      targetRevision: nextRev,
      packageId: `vigilia:${nextRev}:000000000000`,
      packageDirectory: NodePath.join(root.path, "missing"),
      databasePaths: [NodePath.join(userdataDir, "state.sqlite"), stateV2Path],
      phase: "rolling-back",
      shutdownConfirmed: true,
      snapshotComplete: true,
      retriedThreadIds: [],
      updatedAt: FIXED_NOW_ISO,
    }),
  );
  await replaceFileDurably(
    paths.activeAttemptFile,
    JSON.stringify({ attemptId, role: "vigilia", updatedAt: FIXED_NOW_ISO }),
  );

  const serverBin = NodeURL.fileURLToPath(new URL("../bin.ts", import.meta.url));
  const runDirectServe = async (extraEnv: Record<string, string> = {}) =>
    await new Promise<{ readonly code: number | null; readonly stderr: string }>((resolve) => {
      const child = NodeChildProcess.spawn(
        process.execPath,
        [serverBin, "serve", "--no-browser", "--host", "127.0.0.1", "--base-dir", baseDir],
        {
          env: {
            ...process.env,
            T3CODE_HOME: baseDir,
            ...extraEnv,
          },
          stdio: ["ignore", "ignore", "pipe", "ipc"],
        },
      );
      let stderr = "";
      child.stderr?.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      child.once("exit", (code) => resolve({ code, stderr }));
    });

  // 1. Ordinary direct serve MUST abort before touching SQLite (must not create state.sqlite or overwrite statev2.sqlite).
  const direct = await runDirectServe();
  expect(direct.code).not.toBe(0);
  expect(direct.stderr).toMatch(/stable-update|restore|pending/i);
  expect(NodeFS.existsSync(NodePath.join(userdataDir, "state.sqlite"))).toBe(false);
  expect(NodeFS.readFileSync(stateV2Path, "utf8")).toBe("partial-restore-bytes");

  // 2. A synthetic trial context with IPC MUST NOT bypass a pending attempt without a live installer ticket.
  NodeFS.rmSync(paths.restoreMarkerFile!, { force: true });
  await replaceFileDurably(
    paths.attemptStateFile!,
    JSON.stringify({
      version: 1,
      attemptId,
      role: "vigilia",
      previousRevision: prevRev,
      targetRevision: nextRev,
      packageId: `vigilia:${nextRev}:000000000000`,
      packageDirectory: NodePath.join(root.path, "missing"),
      databasePaths: [NodePath.join(userdataDir, "state.sqlite"), stateV2Path],
      phase: "trial",
      shutdownConfirmed: true,
      snapshotComplete: true,
      retriedThreadIds: [],
      updatedAt: FIXED_NOW_ISO,
    }),
  );
  const syntheticTrial = await runDirectServe({
    [STABLE_UPDATE_TRIAL_CONTEXT_ENV]: JSON.stringify({
      attemptId,
      revision: nextRev,
      fromRevision: prevRev,
      role: "vigilia",
      baseDir: NodeFS.realpathSync(baseDir),
      nonce: "forged-nonce",
    }),
  });
  expect(syntheticTrial.code).not.toBe(0);
  expect(syntheticTrial.stderr).toMatch(/stable-update|ticket|journal|pending/i);
  expect(NodeFS.readFileSync(stateV2Path, "utf8")).toBe("partial-restore-bytes");
});

it("P1-1: coordinated handoff refuses to commit after worker exit and never reports handed-off without handoff-owned", async () => {
  using root = NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "mesura-rework-p1-1-"));
  const attemptId = "p1-1-handoff-exit";

  // 1. Worker disconnects IPC immediately after handoff-ready -> onCommitCut MUST NOT run.
  const workerScript1 = NodePath.join(root.path, "die-after-ready.mjs");
  NodeFS.writeFileSync(
    workerScript1,
    `process.send({ type: "handoff-ready", attemptId: ${JSON.stringify(attemptId)} }); process.disconnect(); process.exit(1);`,
  );
  let commitCalledAfterExit = false;
  await expect(
    coordinateDetachedInstallerHandoff({
      execPath: process.execPath,
      args: [workerScript1],
      env: process.env,
      attemptId,
      onCommitCut: async () => {
        commitCalledAfterExit = true;
        return true;
      },
    }),
  ).rejects.toThrow();
  expect(commitCalledAfterExit).toBe(false);

  // 2. Worker confirms alive and accepts handoff-commit then dies WITHOUT sending handoff-owned -> MUST reject (never return handed-off).
  const workerScript2 = NodePath.join(root.path, "die-before-owned.mjs");
  NodeFS.writeFileSync(
    workerScript2,
    `
process.on("message", (msg) => {
  if (msg && msg.type === "handoff-confirm-alive") {
    process.send({ type: "handoff-alive", attemptId: ${JSON.stringify(attemptId)} });
    return;
  }
  if (msg && msg.type === "handoff-commit") {
    process.exit(1);
  }
});
process.send({ type: "handoff-ready", attemptId: ${JSON.stringify(attemptId)} });
`,
  );
  await expect(
    coordinateDetachedInstallerHandoff({
      execPath: process.execPath,
      args: [workerScript2],
      env: process.env,
      attemptId,
      onCommitCut: async () => true,
    }),
  ).rejects.toThrow(/ownership|handoff-owned|exited/i);

  // 3. Durable handoff-pending intent recovers cleanly on BOTH sides of the cut:
  //    (a) unsealed Vigilia cut cleans up without rollback; (b) sealed Vigilia cut rolls back and boots previous revision.
  const unsealedBase = NodePath.join(root.path, "handoff-unsealed");
  const unsealedDbs = initDatabases(unsealedBase, "WAL", true);
  await writeSelectedRevisionFile(unsealedBase, prevRev);
  const unsealedPaths = stableUpdatePaths(unsealedBase, "handoff-unsealed-1");
  await replaceFileDurably(
    unsealedPaths.attemptStateFile!,
    JSON.stringify({
      version: 1,
      attemptId: "handoff-unsealed-1",
      role: "vigilia",
      previousRevision: prevRev,
      targetRevision: nextRev,
      packageId: `vigilia:${nextRev}:000000000000`,
      packageDirectory: NodePath.join(root.path, "missing"),
      databasePaths: unsealedDbs,
      phase: "handoff-pending",
      shutdownConfirmed: false,
      snapshotComplete: false,
      environmentId: "env-handoff",
      phase1UpdateId: "handoff-unsealed-1",
      retriedThreadIds: [],
      updatedAt: FIXED_NOW_ISO,
    }),
  );
  await replaceFileDurably(
    unsealedPaths.activeAttemptFile,
    JSON.stringify({
      attemptId: "handoff-unsealed-1",
      role: "vigilia",
      updatedAt: FIXED_NOW_ISO,
    }),
  );
  let unsealedStartActiveCalls = 0;
  const unsealedRecovered = await recoverPendingVigiliaStableUpdate(unsealedBase, {
    startActive: async () => {
      unsealedStartActiveCalls += 1;
    },
  });
  expect(unsealedRecovered).toEqual({ status: "rolled-back", revision: prevRev });
  expect(unsealedStartActiveCalls).toBe(0);
  expect(NodeFS.existsSync(unsealedPaths.activeAttemptFile)).toBe(false);

  const sealedBase = NodePath.join(root.path, "handoff-sealed");
  const sealedDbs = initDatabases(sealedBase, "WAL", true);
  await writeSelectedRevisionFile(sealedBase, prevRev);
  {
    using db = new NodeSqlite.DatabaseSync(sealedDbs[1]!);
    db.prepare(
      `INSERT INTO mesura_stable_update_attempts (environment_id, update_id, package_id, status, blockers_json, processes_json, started_at, deadline_at, updated_at)
       VALUES (?, ?, ?, 'cut', '[]', '[]', ?, ?, ?)`,
    ).run(
      "env-handoff",
      "handoff-sealed-1",
      `vigilia:${nextRev}:000000000000`,
      FIXED_NOW_ISO,
      FIXED_NOW_ISO,
      FIXED_NOW_ISO,
    );
  }
  const sealedPaths = stableUpdatePaths(sealedBase, "handoff-sealed-1");
  await replaceFileDurably(
    sealedPaths.attemptStateFile!,
    JSON.stringify({
      version: 1,
      attemptId: "handoff-sealed-1",
      role: "vigilia",
      previousRevision: prevRev,
      targetRevision: nextRev,
      packageId: `vigilia:${nextRev}:000000000000`,
      packageDirectory: NodePath.join(root.path, "missing"),
      databasePaths: sealedDbs,
      phase: "handoff-pending",
      shutdownConfirmed: false,
      snapshotComplete: false,
      environmentId: "env-handoff",
      phase1UpdateId: "handoff-sealed-1",
      retriedThreadIds: [],
      updatedAt: FIXED_NOW_ISO,
    }),
  );
  await replaceFileDurably(
    sealedPaths.activeAttemptFile,
    JSON.stringify({
      attemptId: "handoff-sealed-1",
      role: "vigilia",
      updatedAt: FIXED_NOW_ISO,
    }),
  );
  let sealedStartActiveCalls = 0;
  let sealedRecoverInventoryCalls = 0;
  const sealedRecovered = await recoverPendingVigiliaStableUpdate(sealedBase, {
    startActive: async (revision) => {
      sealedStartActiveCalls += 1;
      await writeSelectedRevisionFile(sealedBase, revision);
    },
    recoverInventory: async () => {
      sealedRecoverInventoryCalls += 1;
    },
  });
  expect(sealedRecovered).toEqual({ status: "rolled-back", revision: prevRev });
  expect(sealedStartActiveCalls).toBe(1);
  expect(sealedRecoverInventoryCalls).toBe(1);
});

effectIt.live(
  "P1-2: Vigilia in-process handoff preflight verifies its own running server owner lock while stop still forbids self-signaling",
  () =>
    Effect.gen(function* () {
      const platform = yield* HostProcess.Platform;
      const arch = yield* HostProcess.Architecture;
      using root = NodeFS.mkdtempDisposableSync(
        NodePath.join(NodeOS.tmpdir(), "mesura-rework-p1-2-"),
      );
      const baseDir = NodePath.join(root.path, "home");
      const databases = initDatabases(baseDir, "WAL");
      yield* Effect.promise(() => writeSelectedRevisionFile(baseDir, prevRev));
      const paths = stableUpdatePaths(baseDir, "p1-2-self-owner");
      const selfIdentity = readCurrentProcessIdentity()!;
      const selfLock = tryAcquireSqliteExclusiveLock(paths.serverOwnerLockFile, 0);
      expect(selfLock).toBeDefined();
      try {
        // Default resolveVerifiedLiveServerOwner still forbids self (for stop safety).
        const defaultCheck = yield* Effect.promise(() =>
          resolveVerifiedLiveServerOwner({
            baseDir,
            expectedOwner: selfIdentity,
          }),
        );
        expect(defaultCheck.ok).toBe(false);

        // stopVerifiedServerOwner MUST continue forbidding self-signaling.
        yield* Effect.promise(() =>
          expect(
            stopVerifiedServerOwner({ baseDir, expectedOwner: selfIdentity }),
          ).rejects.toThrow(),
        );

        // In-process Vigilia handoff preflight MUST succeed while this process holds server-owner.sqlite.
        const pkgDir = NodePath.join(root.path, "pkg");
        writeExecutablePackage(pkgDir, nextRev, `process.exit(0);`);
        const verified = yield* Effect.promise(() =>
          verifyStablePackage({
            packageDirectory: pkgDir,
            role: "vigilia",
            platform,
            arch,
          }),
        );
        expect(verified.ok).toBe(true);
        if (!verified.ok) return;

        let status: StableUpdateInventory["status"] = "draining";
        const lifecycle: StableUpdateLifecycle = {
          begin: () => Effect.void,
          read: () =>
            Effect.succeed({
              environmentId: "env-self",
              updateId: "p1-2-self-owner",
              packageId: verified.pkg.packageId,
              status,
              blockers: [],
              turns: [],
              processes: [],
            }),
          cancel: () =>
            Effect.sync(() => {
              status = "cancelled";
            }),
          sealCut: () =>
            Effect.sync(() => {
              status = "cut";
            }),
          recover: () => Effect.void,
          retryTurn: () => Effect.void,
        };

        const result = yield* sealAndHandoffServerStableUpdate({
          lifecycle,
          environmentId: "env-self",
          attemptId: "p1-2-self-owner",
          role: "vigilia",
          baseDir,
          pkg: verified.pkg,
          databasePaths: databases,
          unsavedDrafts: [],
          activeTerminals: [],
          inUse: false,
        });
        expect(result.status).toBe("handed-off");
      } finally {
        selfLock?.close();
      }
    }),
);

it("P1-4: confirmed recovery relaunches a dead runtime in recovering-inventory and adopts a live verified runtime in confirmed", async () => {
  using root = NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "mesura-rework-p1-4-"));

  // 1. Dead runtime in recovering-inventory with stale active-ready.json -> must discard stale readiness and relaunch.
  const deadBase = NodePath.join(root.path, "home-dead");
  const deadDbs = initDatabases(deadBase, "WAL");
  const deadLog = NodePath.join(root.path, "dead.log");
  const deadAttempt = "p1-4-dead-in-recovering";
  const nextStaged = stagePreviousRevision(
    deadBase,
    nextRev,
    buildSyntheticRuntimeScript({
      logFile: deadLog,
      revision: nextRev,
      activeDbPaths: deadDbs,
    }),
  );
  await writeSelectedRevisionFile(deadBase, nextRev);
  // Commit a post-confirmation user write that MUST survive recovery.
  for (const dbPath of deadDbs) {
    using db = new NodeSqlite.DatabaseSync(dbPath);
    db.prepare("INSERT INTO events VALUES (?)").run("post-confirm-write-preserved");
  }
  const deadPaths = stableUpdatePaths(deadBase, deadAttempt);
  await replaceFileDurably(
    deadPaths.attemptStateFile!,
    JSON.stringify({
      version: 1,
      attemptId: deadAttempt,
      role: "vigilia",
      previousRevision: prevRev,
      targetRevision: nextRev,
      packageId: `vigilia:${nextRev}:000000000000`,
      packageDirectory: NodePath.join(root.path, "removed-source"),
      databasePaths: deadDbs,
      phase: "recovering-inventory",
      shutdownConfirmed: true,
      snapshotComplete: true,
      confirmedAt: FIXED_NOW_ISO,
      stagedTarget: {
        revision: nextRev,
        revisionDir: nextStaged.revDir,
        entrypoint: NodePath.basename(nextStaged.entrypointPath),
        entrypointPath: nextStaged.entrypointPath,
        sha256: nextStaged.sha256,
        packageId: `vigilia:${nextRev}:000000000000`,
      },
      retriedThreadIds: [],
      updatedAt: FIXED_NOW_ISO,
    }),
  );
  await replaceFileDurably(
    deadPaths.activeAttemptFile,
    JSON.stringify({ attemptId: deadAttempt, role: "vigilia", updatedAt: FIXED_NOW_ISO }),
  );
  // Stale active-ready pointing to a definitely-dead PID/startTime.
  await replaceFileDurably(
    deadPaths.activeReadyFile!,
    JSON.stringify({
      type: "active-ready",
      attemptId: deadAttempt,
      revision: nextRev,
      role: "vigilia",
      baseDir: NodeFS.realpathSync(deadBase),
      nonce: "stale-nonce",
      pid: 999_999_999,
      startTime: "dead-boot:1",
      origin: "http://127.0.0.1:1",
      controlToken: "stale-token",
    }),
  );

  try {
    const recovered = await recoverPendingVigiliaStableUpdate(deadBase);
    expect(recovered).toEqual({ status: "committed", revision: nextRev });
    for (const dbPath of deadDbs) {
      expect(readEvents(dbPath)).toContain("post-confirm-write-preserved");
    }
    expect(NodeFS.readFileSync(deadLog, "utf8")).toContain(`active:${nextRev}`);
  } finally {
    await stopActiveReadyChild(deadBase, deadAttempt);
  }

  // 2. Live target runtime while journal is still in "confirmed" -> must adopt without calling startActive again.
  const liveBase = NodePath.join(root.path, "home-live");
  const liveDbs = initDatabases(liveBase, "WAL");
  const liveLog = NodePath.join(root.path, "live.log");
  const liveAttempt = "p1-4-live-in-confirmed";
  const livePkgDir = NodePath.join(root.path, "live-pkg");
  writeExecutablePackage(
    livePkgDir,
    nextRev,
    buildSyntheticRuntimeScript({
      logFile: liveLog,
      revision: nextRev,
      activeDbPaths: liveDbs,
      holdOwnerLock: true,
    }),
  );
  await writeSelectedRevisionFile(liveBase, prevRev);
  try {
    // First run boots the live target runtime, then simulates installer crash right before recoverInventory.
    await expect(
      runStableUpdate({
        action: "activate",
        attemptId: liveAttempt,
        baseDir: liveBase,
        packageDirectory: livePkgDir,
        databasePaths: liveDbs,
        preflightNowMs: FIXED_NOW_MS,
        preflightEvidence: {
          unsavedDrafts: [],
          activeTerminals: [],
          inUse: false,
          recordedAt: FIXED_NOW_ISO,
        },
        onRecoverInventory: async () => {
          // Force journal back to "confirmed" to simulate crash right after target booted and before phase advanced.
          const current = (await readStableUpdateAttemptState(liveBase, liveAttempt))!;
          await replaceFileDurably(
            stableUpdatePaths(liveBase, liveAttempt).attemptStateFile!,
            JSON.stringify({ ...current, phase: "confirmed" }),
          );
          throw new Error("simulated crash in confirmed with live target");
        },
      }),
    ).rejects.toThrow(/simulated crash in confirmed/);

    let relaunchCalls = 0;
    const adopted = await runStableUpdate({
      action: "recover",
      attemptId: liveAttempt,
      baseDir: liveBase,
      packageDirectory: livePkgDir,
      databasePaths: liveDbs,
      host: {
        startActive: async () => {
          relaunchCalls += 1;
        },
      },
    });
    expect(adopted).toEqual({ status: "committed", revision: nextRev });
    expect(relaunchCalls).toBe(0);
  } finally {
    await stopActiveReadyChild(liveBase, liveAttempt);
  }
});

it("P1-5: homes with only statev2.sqlite snapshot, roll back (removing trial-created state.sqlite), and activate cleanly", async () => {
  using root = NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "mesura-rework-p1-5-"));
  const baseDir = NodePath.join(root.path, "home");
  const userdata = NodePath.join(baseDir, "userdata");
  NodeFS.mkdirSync(userdata, { recursive: true });
  const stateV1Path = NodePath.join(userdata, "state.sqlite");
  const stateV2Path = NodePath.join(userdata, "statev2.sqlite");
  {
    using db = new NodeSqlite.DatabaseSync(stateV2Path);
    db.exec("PRAGMA journal_mode = WAL; CREATE TABLE events (event TEXT NOT NULL);");
    db.prepare("INSERT INTO events VALUES (?)").run("v2-only-initial");
  }
  expect(NodeFS.existsSync(stateV1Path)).toBe(false);
  await writeSelectedRevisionFile(baseDir, prevRev);

  const pkgDir = NodePath.join(root.path, "pkg");
  writeExecutablePackage(pkgDir, nextRev, `process.exit(0);`);

  // Failed trial creates a legacy state.sqlite and mutates statev2.sqlite -> rollback must remove state.sqlite and restore statev2.sqlite.
  const rolledBack = await runStableUpdate({
    action: "activate",
    attemptId: "p1-5-v2-only-rollback",
    baseDir,
    packageDirectory: pkgDir,
    preflightNowMs: FIXED_NOW_MS,
    preflightEvidence: {
      unsavedDrafts: [],
      activeTerminals: [],
      inUse: false,
      recordedAt: FIXED_NOW_ISO,
    },
    host: {
      startTrial: async () => {
        using createdV1 = new NodeSqlite.DatabaseSync(stateV1Path);
        createdV1.exec("CREATE TABLE junk (id INT);");
        using db2 = new NodeSqlite.DatabaseSync(stateV2Path);
        db2.prepare("INSERT INTO events VALUES (?)").run("failed-trial-write");
        throw new Error("trial failed");
      },
      startActive: async (revision) => {
        await writeSelectedRevisionFile(baseDir, revision);
      },
      recoverInventory: async () => undefined,
    },
  });
  expect(rolledBack).toEqual({ status: "rolled-back", revision: prevRev });
  expect(NodeFS.existsSync(stateV1Path)).toBe(false);
  expect(readEvents(stateV2Path)).toEqual(["v2-only-initial"]);
});

it("P1-6: staging, cache reuse, and staged verification detect tampered non-entrypoint package files", async () => {
  using root = NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "mesura-rework-p1-6-"));
  const baseDir = NodePath.join(root.path, "home");
  const pkgDir = NodePath.join(root.path, "pkg");
  NodeFS.mkdirSync(NodePath.join(pkgDir, "assets"), { recursive: true });
  const entryBody = "#!/bin/sh\nexit 0\n";
  const assetBody = "original-runtime-asset-bytes";
  NodeFS.writeFileSync(NodePath.join(pkgDir, "runtime.mjs"), entryBody, { mode: 0o700 });
  NodeFS.writeFileSync(NodePath.join(pkgDir, "assets", "bundle.js"), assetBody);
  NodeFS.writeFileSync(
    NodePath.join(pkgDir, "manifest.json"),
    JSON.stringify({
      product: "mesura-code",
      channel: "stable",
      revision: nextRev,
      // oxlint-disable-next-line t3code/no-global-process-runtime -- Plain Node integration test without Effect runtime.
      platform: process.platform,
      // oxlint-disable-next-line t3code/no-global-process-runtime -- Plain Node integration test without Effect runtime.
      arch: process.arch,
      role: "vigilia",
      entrypoint: "runtime.mjs",
      sha256: NodeCrypto.createHash("sha256").update(entryBody).digest("hex"),
      files: [
        {
          path: "assets/bundle.js",
          sha256: NodeCrypto.createHash("sha256").update(assetBody).digest("hex"),
        },
      ],
    }),
  );

  const verified = await verifyStablePackage({
    packageDirectory: pkgDir,
    role: "vigilia",
    // oxlint-disable-next-line t3code/no-global-process-runtime -- Plain Node integration test without Effect runtime.
    platform: process.platform,
    // oxlint-disable-next-line t3code/no-global-process-runtime -- Plain Node integration test without Effect runtime.
    arch: process.arch,
  });
  expect(verified.ok).toBe(true);
  if (!verified.ok) return;

  const staged = await stageVerifiedPackage(baseDir, verified.pkg);
  await expect(verifyStagedArtifact(staged)).resolves.toBeDefined();

  // Tamper with the staged non-entrypoint asset -> verifyStagedArtifact MUST reject it.
  const stagedAsset = NodePath.join(staged.revisionDir, "assets", "bundle.js");
  NodeFS.writeFileSync(stagedAsset, "tampered-staged-bytes");
  await expect(verifyStagedArtifact(staged)).rejects.toThrow(/checksum|mismatch|integrity/i);

  // Tamper with the source asset after source verification -> stageVerifiedPackage MUST reject it (neither cache reuse nor fresh copy may accept tampered bytes).
  NodeFS.writeFileSync(NodePath.join(pkgDir, "assets", "bundle.js"), "tampered-source-bytes");
  await expect(stageVerifiedPackage(baseDir, verified.pkg)).rejects.toThrow(
    /checksum|mismatch|integrity/i,
  );
});

it("P1-7: preflight enforces declared minCompatibleVersion and schema version requirements before sealing", async () => {
  using root = NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "mesura-rework-p1-7-"));
  const baseDir = NodePath.join(root.path, "home");
  const databases = initDatabases(baseDir, "WAL");
  await writeSelectedRevisionFile(baseDir, prevRev);

  const writeCompatPkg = (dirName: string, extra: Record<string, unknown>) => {
    const dir = NodePath.join(root.path, dirName);
    NodeFS.mkdirSync(dir, { recursive: true });
    const body = "#!/bin/sh\nexit 0\n";
    NodeFS.writeFileSync(NodePath.join(dir, "runtime.mjs"), body, { mode: 0o700 });
    NodeFS.writeFileSync(
      NodePath.join(dir, "manifest.json"),
      JSON.stringify({
        product: "mesura-code",
        channel: "stable",
        revision: nextRev,
        // oxlint-disable-next-line t3code/no-global-process-runtime -- Plain Node integration test without Effect runtime.
        platform: process.platform,
        // oxlint-disable-next-line t3code/no-global-process-runtime -- Plain Node integration test without Effect runtime.
        arch: process.arch,
        role: "vigilia",
        entrypoint: "runtime.mjs",
        sha256: NodeCrypto.createHash("sha256").update(body).digest("hex"),
        ...extra,
      }),
    );
    return dir;
  };

  // 1. minCompatibleVersion above installed version -> refused as incompatible.
  const highFloorPkg = writeCompatPkg("high-floor", {
    version: "999.1.0",
    minCompatibleVersion: "999.0.0",
  });
  const versionRefused = await runStableUpdate({
    action: "activate",
    attemptId: "p1-7-high-floor",
    baseDir,
    packageDirectory: highFloorPkg,
    databasePaths: databases,
    preflightNowMs: FIXED_NOW_MS,
    preflightEvidence: {
      unsavedDrafts: [],
      activeTerminals: [],
      inUse: false,
      recordedAt: FIXED_NOW_ISO,
    },
  });
  expect(versionRefused).toEqual({
    status: "refused",
    revision: prevRev,
    reason: "incompatible",
  });

  // 2. minSchemaVersion above current database migration version -> refused as migration.
  const highSchemaPkg = writeCompatPkg("high-schema", {
    minSchemaVersion: 999_999,
  });
  const schemaRefused = await runStableUpdate({
    action: "activate",
    attemptId: "p1-7-high-schema",
    baseDir,
    packageDirectory: highSchemaPkg,
    databasePaths: databases,
    preflightNowMs: FIXED_NOW_MS,
    preflightEvidence: {
      unsavedDrafts: [],
      activeTerminals: [],
      inUse: false,
      recordedAt: FIXED_NOW_ISO,
    },
  });
  expect(schemaRefused).toEqual({
    status: "refused",
    revision: prevRev,
    reason: "migration",
  });
});

it("P2-2: control endpoints drop unused routes, enforce local transport, and scope control records by stateDir", async () => {
  using root = NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "mesura-rework-p2-2-"));
  // 1. Removed unused routes must not be exported on the main HTTP router.
  expect("layerRoutes" in StableUpdateHttp).toBe(false);

  // 2. Control record path must live inside stateDir (userdata), separate from a dev stateDir under the same baseDir.
  const baseDir = NodePath.join(root.path, "home");
  const userdataDir = NodePath.join(baseDir, "userdata");
  const devDir = NodePath.join(baseDir, "dev");
  NodeFS.mkdirSync(userdataDir, { recursive: true });
  NodeFS.mkdirSync(devDir, { recursive: true });
  const paths = stableUpdatePaths(baseDir);
  expect(paths.serverControlFile.startsWith(`${userdataDir}${NodePath.sep}`)).toBe(true);

  const identity = readCurrentProcessIdentity()!;
  await replaceFileDurably(
    paths.serverControlFile,
    JSON.stringify({
      version: 1,
      pid: identity.pid,
      startTime: identity.startTime,
      baseDir,
      stateDir: userdataDir,
      environmentId: "env-prod",
      origin: "http://127.0.0.1:45678",
      token: "prod-token",
      updatedAt: FIXED_NOW_ISO,
    }),
  );
  // Writing a dev control record under <baseDir>/dev must not clobber the userdata control record.
  await replaceFileDurably(
    NodePath.join(devDir, NodePath.basename(paths.serverControlFile)),
    JSON.stringify({
      version: 1,
      pid: identity.pid,
      startTime: identity.startTime,
      baseDir,
      stateDir: devDir,
      environmentId: "env-dev",
      origin: "http://127.0.0.1:45679",
      token: "dev-token",
      updatedAt: FIXED_NOW_ISO,
    }),
  );
  const prodRecord = readServerControlRecord(baseDir);
  expect(prodRecord?.token).toBe("prod-token");
  expect(prodRecord?.environmentId).toBe("env-prod");
});

effectIt.live(
  "P2-3: SQLite preflight check runs off-thread and detached handoff avoids duplicate parent-process PRAGMA quick_check",
  () =>
    Effect.gen(function* () {
      const platform = yield* HostProcess.Platform;
      const arch = yield* HostProcess.Architecture;
      using root = NodeFS.mkdtempDisposableSync(
        NodePath.join(NodeOS.tmpdir(), "mesura-rework-p2-3-"),
      );
      const baseDir = NodePath.join(root.path, "home");
      const databases = initDatabases(baseDir, "WAL");
      yield* Effect.promise(() => writeSelectedRevisionFile(baseDir, prevRev));

      const ok = yield* Effect.promise(() => checkSqliteMigrationReadiness(databases));
      expect(ok).toBe(true);

      const corruptBase = NodePath.join(root.path, "corrupt-home");
      const corruptDbs = initDatabases(corruptBase, "WAL");
      NodeFS.writeFileSync(corruptDbs[1]!, "corrupt-sqlite-bytes-for-worker-check");
      yield* Effect.promise(() => writeSelectedRevisionFile(corruptBase, prevRev));
      const pkgDir = NodePath.join(root.path, "pkg");
      writeExecutablePackage(pkgDir, nextRev, `process.exit(0);`);
      const verified = yield* Effect.promise(() =>
        verifyStablePackage({
          packageDirectory: pkgDir,
          role: "vigilia",
          platform,
          arch,
        }),
      );
      expect(verified.ok).toBe(true);
      if (!verified.ok) return;

      const workerSpawnedFlag = NodePath.join(root.path, "worker-ran.flag");
      const fakeWorker = NodePath.join(root.path, "worker-refuse.mjs");
      NodeFS.writeFileSync(
        fakeWorker,
        `
import * as fs from "node:fs";
fs.writeFileSync(${JSON.stringify(workerSpawnedFlag)}, "ran");
process.send({ type: "handoff-refused", attemptId: "p2-3-worker-only-check", reason: "migration" }, () => process.exit(0));
`,
      );

      let status: StableUpdateInventory["status"] = "draining";
      const lifecycle: StableUpdateLifecycle = {
        begin: () => Effect.void,
        read: () =>
          Effect.succeed({
            environmentId: "env-p2-3",
            updateId: "p2-3-worker-only-check",
            packageId: verified.pkg.packageId,
            status,
            blockers: [],
            turns: [],
            processes: [],
          }),
        cancel: () =>
          Effect.sync(() => {
            status = "cancelled";
          }),
        sealCut: () =>
          Effect.sync(() => {
            status = "cut";
          }),
        recover: () => Effect.void,
        retryTurn: () => Effect.void,
      };

      const result = yield* sealAndHandoffServerStableUpdate({
        lifecycle,
        environmentId: "env-p2-3",
        attemptId: "p2-3-worker-only-check",
        role: "vigilia",
        baseDir: corruptBase,
        pkg: verified.pkg,
        databasePaths: corruptDbs,
        unsavedDrafts: [],
        activeTerminals: [],
        inUse: false,
        detachedInstaller: {
          command: process.execPath,
          entryPath: fakeWorker,
        },
      });
      expect(result.status).toBe("refused");
      expect(result.status === "refused" ? result.reason : undefined).toBe("migration");
      expect(NodeFS.existsSync(workerSpawnedFlag)).toBe(true);
    }),
);
