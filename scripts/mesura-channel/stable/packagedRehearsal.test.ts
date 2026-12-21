// oxlint-disable effecttsgo/node-builtin-import -- Exercises verify-packaged and report readiness paths with isolated temporary roots and executable fixtures.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";
import * as DateTime from "effect/DateTime";
import { expect, it } from "vite-plus/test";

import {
  observeLinuxProcessIdentity,
  readActiveRuntimeRecord,
  readSelectedRevisionFile,
  stageVerifiedPackage,
  stableUpdatePaths,
  switchCurrentRevisionLink,
  verifyStablePackage,
  writeSelectedRevisionFile,
} from "../../../packages/shared/src/stableUpdateInstaller.ts";
import { sha256File } from "../../../packages/shared/src/stableUpdateSnapshot.ts";
import {
  buildIsolatedChildProcessEnv,
  CHROMIUM_SINGLETON_SOCKET_SUFFIX,
  cleanupIsolatedChildProcessHome,
  DESKTOP_RUNTIME_SOCKET_SUFFIX,
  isPathInsideDirectory,
  LINUX_UNIX_SOCKET_MAX_PATH_BYTES,
  validateIsolatedDesktopSocketPathBudget,
} from "./isolation.ts";
import { evaluatePackagedEvidence } from "./rehearse.ts";
import {
  candidateRevision,
  laptopId,
  laterRevision,
  makeRehearsalFixture,
  readSuccessfulOutput,
  temporaryRehearsalRoot,
  vigiliaId,
  writeFixtureFile,
  writeFixtureJson,
} from "./rehearsal.testkit.ts";

const INSTALLER_HELPER_PATH = NodeURL.fileURLToPath(
  new URL("../../../packages/shared/src/stableUpdateInstaller.ts", import.meta.url),
);

function makeExecutablePhase2Package(input: {
  readonly root: string;
  readonly role: "vigilia" | "desktop";
  readonly revision: string;
  readonly environmentId: string;
  readonly behavior?: "ok" | "silent-exit-0" | "missing-active-proof" | "oversized-shell";
}) {
  const behavior = input.behavior ?? "ok";
  const packageDirectory = NodePath.join(
    input.root,
    "exec-packages",
    `${input.role}-${behavior}`,
    input.revision,
  );
  const entrypoint = input.role === "vigilia" ? "t3" : "Mesura.AppImage";
  const artifactKind = input.role === "vigilia" ? "server-runtime" : "linux-appimage";
  let body: string;
  if (behavior === "silent-exit-0") {
    body = "#!/bin/sh\nexit 0\n";
  } else if (behavior === "oversized-shell") {
    body = `#!/bin/sh\n# ${"x".repeat(2048)}\nexit 0\n`;
  } else {
    const emitActive = behavior === "ok";
    body = `#!/usr/bin/env node
const fs = require("node:fs");
const http = require("node:http");
const { readLinuxProcessStartTime } = require(${JSON.stringify(INSTALLER_HELPER_PATH)});

const trialRaw = process.env.MESURA_STABLE_UPDATE_TRIAL_CONTEXT;
if (trialRaw) {
  const ctx = JSON.parse(trialRaw);
  if (typeof process.send === "function") {
    process.send({
      type: "prepared",
      updateId: ctx.attemptId,
      revision: ${JSON.stringify(input.revision)},
      role: ctx.role,
      baseDir: ctx.baseDir,
      nonce: ctx.nonce,
    });
  }
  process.on("message", (msg) => {
    if (msg && msg.type === "stop") process.exit(0);
  });
  process.on("SIGTERM", () => process.exit(0));
  setTimeout(() => process.exit(0), 5000);
} else if (process.env.MESURA_STABLE_UPDATE_ACTIVE_CONTEXT) {
  if (!${JSON.stringify(emitActive)}) {
    process.exit(0);
  }
  const ctx = JSON.parse(process.env.MESURA_STABLE_UPDATE_ACTIVE_CONTEXT);
  const server = http.createServer((req, res) => {
    if (req.url === "/.well-known/t3/environment") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ environmentId: ${JSON.stringify(input.environmentId)}, revision: ${JSON.stringify(input.revision)} }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  server.listen(0, "127.0.0.1", () => {
    const addr = server.address();
    const startTime = readLinuxProcessStartTime(process.pid);
    fs.writeFileSync(
      ctx.readyFile,
      JSON.stringify({
        type: "active-ready",
        attemptId: ctx.attemptId,
        revision: ${JSON.stringify(input.revision)},
        role: ctx.role,
        baseDir: ctx.baseDir,
        nonce: ctx.nonce,
        pid: process.pid,
        startTime,
        environmentId: ${JSON.stringify(input.environmentId)},
        origin: "http://127.0.0.1:" + addr.port,
      }),
    );
  });
  process.on("SIGTERM", () => server.close(() => process.exit(0)));
  setTimeout(() => server.close(() => process.exit(0)), 15000);
} else {
  process.exit(0);
}
`;
  }

  writeFixtureFile(NodePath.join(packageDirectory, entrypoint), body, 0o700);
  const sha256 = NodeCrypto.createHash("sha256").update(body).digest("hex");
  writeFixtureJson(NodePath.join(packageDirectory, "manifest.json"), {
    product: "mesura-code",
    channel: "stable",
    revision: input.revision,
    platform: "linux",
    arch: "x64",
    role: input.role,
    artifactKind,
    entrypoint,
    sha256,
  });
  return { packageDirectory, sha256, entrypoint };
}

it("verify-packaged rejects empty, duplicate, wrong-role, wrong-identity, and revision-mismatched plans and separates file inspection from launch verification", () => {
  using parent = temporaryRehearsalRoot();
  const fixture = makeRehearsalFixture(parent.path);

  // Empty hosts must be refused (never `ok` / `packaged-real`).
  const emptyPlan = writeFixtureJson(NodePath.join(fixture.root, "empty-plan.json"), {
    hosts: [],
  });
  const emptyRes = fixture.run("rehearse", ["verify-packaged", "--plan", emptyPlan]);
  expect(emptyRes.status).toBe(1);
  expect(JSON.parse(emptyRes.stdout)).toMatchObject({ status: "refused" });

  // Duplicate roles refused.
  const dupRolePlan = writeFixtureJson(NodePath.join(fixture.root, "dup-role.json"), {
    targetRevision: candidateRevision,
    hosts: [
      {
        role: "vigilia",
        environmentId: vigiliaId,
        baseDir: fixture.vigilia.baseDir,
        packageDirectory: fixture.vigilia.packageDirectory,
      },
      {
        role: "vigilia",
        environmentId: laptopId,
        baseDir: fixture.desktop.baseDir,
        packageDirectory: fixture.vigilia.packageDirectory,
      },
    ],
  });
  const dupRes = fixture.run("rehearse", ["verify-packaged", "--plan", dupRolePlan]);
  expect(dupRes.status).toBe(1);
  expect(JSON.parse(dupRes.stdout)).toMatchObject({ status: "refused" });

  // Wrong on-disk identity refused.
  const wrongIdPlan = writeFixtureJson(NodePath.join(fixture.root, "wrong-id.json"), {
    targetRevision: fixture.vigilia.revision,
    hosts: [
      {
        role: "vigilia",
        environmentId: "wrong-vigilia-id",
        baseDir: fixture.vigilia.baseDir,
        packageDirectory: fixture.vigilia.packageDirectory,
      },
      {
        role: "desktop",
        environmentId: laptopId,
        baseDir: fixture.desktop.baseDir,
        packageDirectory: fixture.desktop.packageDirectory,
      },
    ],
  });
  const wrongIdRes = fixture.run("rehearse", ["verify-packaged", "--plan", wrongIdPlan]);
  expect(wrongIdRes.status).toBe(1);
  expect(JSON.parse(wrongIdRes.stdout)).toMatchObject({
    status: "refused",
    reason: "host-identity-mismatch",
  });

  // Oversized shell script (>1024 bytes) inspected with --inspect-only MUST NOT claim packaged-real.
  const oversizedVigilia = makeExecutablePhase2Package({
    root: fixture.root,
    role: "vigilia",
    revision: candidateRevision,
    environmentId: vigiliaId,
    behavior: "oversized-shell",
  });
  const oversizedDesktop = makeExecutablePhase2Package({
    root: fixture.root,
    role: "desktop",
    revision: candidateRevision,
    environmentId: laptopId,
    behavior: "oversized-shell",
  });
  const inspectPlan = writeFixtureJson(NodePath.join(fixture.root, "inspect-plan.json"), {
    targetRevision: candidateRevision,
    hosts: [
      {
        role: "vigilia",
        environmentId: vigiliaId,
        baseDir: fixture.vigilia.baseDir,
        packageDirectory: oversizedVigilia.packageDirectory,
      },
      {
        role: "desktop",
        environmentId: laptopId,
        baseDir: fixture.desktop.baseDir,
        packageDirectory: oversizedDesktop.packageDirectory,
      },
    ],
  });
  const inspectOut = readSuccessfulOutput(
    fixture.run("rehearse", ["verify-packaged", "--plan", inspectPlan, "--inspect-only"]),
  );
  expect(inspectOut).toMatchObject({
    status: "ok",
    mode: "file-inspection-only",
    runKind: "file-inspection-only",
    verifiedForDeployment: false,
    targetRevision: candidateRevision,
  });
});

it("verify-packaged executes Phase 2 default launchers with trial IPC, active readiness, durable receipts, prior immutability, and catches silent exit 0 / missing proof / tampering", async () => {
  using parent = temporaryRehearsalRoot();
  const fixture = makeRehearsalFixture(parent.path);

  // Stage baseline packages first so we verify prior-package immutability across real activation.
  const priorVig = makeExecutablePhase2Package({
    root: fixture.root,
    role: "vigilia",
    revision: fixture.vigilia.revision,
    environmentId: vigiliaId,
  });
  const priorDesk = makeExecutablePhase2Package({
    root: fixture.root,
    role: "desktop",
    revision: fixture.desktop.revision,
    environmentId: laptopId,
  });
  for (const [host, pkg] of [
    [fixture.vigilia, priorVig],
    [fixture.desktop, priorDesk],
  ] as const) {
    const v = await verifyStablePackage({
      packageDirectory: pkg.packageDirectory,
      role: host.role,
      platform: "linux",
      arch: "x64",
    });
    expect(v.ok).toBe(true);
    if (!v.ok) return;
    const staged = await stageVerifiedPackage(host.baseDir, v.pkg);
    await switchCurrentRevisionLink(host.baseDir, host.revision, staged.revisionDir);
    await writeSelectedRevisionFile(host.baseDir, host.revision);
  }

  const candVig = makeExecutablePhase2Package({
    root: fixture.root,
    role: "vigilia",
    revision: candidateRevision,
    environmentId: vigiliaId,
  });
  const candDesk = makeExecutablePhase2Package({
    root: fixture.root,
    role: "desktop",
    revision: candidateRevision,
    environmentId: laptopId,
  });

  const evidenceOutPath = NodePath.join(fixture.root, "packaged-evidence.json");
  const planPath = writeFixtureJson(NodePath.join(fixture.root, "launch-plan.json"), {
    targetRevision: candidateRevision,
    hosts: [
      {
        role: "vigilia",
        environmentId: vigiliaId,
        baseDir: fixture.vigilia.baseDir,
        packageDirectory: candVig.packageDirectory,
      },
      {
        role: "desktop",
        environmentId: laptopId,
        baseDir: fixture.desktop.baseDir,
        packageDirectory: candDesk.packageDirectory,
      },
    ],
  });

  const launchReport = readSuccessfulOutput(
    fixture.run("rehearse", ["verify-packaged", "--plan", planPath, "--output", evidenceOutPath]),
  ) as {
    readonly status: string;
    readonly mode: string;
    readonly runKind: string;
    readonly verifiedForDeployment: boolean;
    readonly preparation: { readonly status: string; readonly reason?: string };
    readonly fileInspectionTiming: { readonly status: string };
    readonly hosts: ReadonlyArray<{
      readonly role: string;
      readonly environmentId: string;
      readonly launchVerification: {
        readonly ok: boolean;
        readonly trialIpcVerified: boolean;
        readonly activeReadyVerified: boolean;
        readonly durableReceiptVerified: boolean;
        readonly priorPackageImmutable: boolean;
        readonly selectedRevision: string;
        readonly inventoryRecovery: {
          readonly status: string;
          readonly mode: string;
        };
        readonly timings: {
          readonly lastAgentRecovery: { readonly status: string };
        };
      };
    }>;
  };

  // Non-ELF executable fixtures prove the real launcher path works but NEVER claim packaged-real,
  // NEVER count file inspection as preparation, and NEVER invent measured last-agent recovery.
  expect(launchReport).toMatchObject({
    status: "passed",
    mode: "synthetic-executable-rehearsal",
    runKind: "synthetic-rehearsal",
    verifiedForDeployment: false,
    targetRevision: candidateRevision,
    preparation: { status: "unknown" },
    fileInspectionTiming: { status: "measured" },
  });
  expect(launchReport.hosts).toHaveLength(2);
  for (const host of launchReport.hosts) {
    expect(host.launchVerification).toMatchObject({
      ok: true,
      usedDefaultLauncher: true,
      trialIpcVerified: true,
      activeReadyVerified: true,
      durableReceiptVerified: true,
      priorPackageImmutable: true,
      selectedRevision: candidateRevision,
      inventoryRecovery: { status: "unknown", mode: "unobserved" },
      timings: { lastAgentRecovery: { status: "unknown" } },
    });
  }
  expect(NodeFS.existsSync(evidenceOutPath)).toBe(true);
  expect(await readSelectedRevisionFile(fixture.vigilia.baseDir)).toBe(candidateRevision);
  expect(await readSelectedRevisionFile(fixture.desktop.baseDir)).toBe(candidateRevision);
  expect((await readActiveRuntimeRecord(fixture.vigilia.baseDir))?.revision).toBe(
    candidateRevision,
  );
  // Prior package bytes remain immutable on disk.
  const priorDeskEntry = NodePath.join(
    stableUpdatePaths(fixture.desktop.baseDir).revisionDir(fixture.desktop.revision),
    priorDesk.entrypoint,
  );
  expect((await sha256File(priorDeskEntry)).sha256).toBe(priorDesk.sha256);

  // Silent exit 0 on Vigilia fails trial IPC and rolls back.
  const silentVig = makeExecutablePhase2Package({
    root: fixture.root,
    role: "vigilia",
    revision: laterRevision,
    environmentId: vigiliaId,
    behavior: "silent-exit-0",
  });
  const okDeskLater = makeExecutablePhase2Package({
    root: fixture.root,
    role: "desktop",
    revision: laterRevision,
    environmentId: laptopId,
  });
  const silentPlan = writeFixtureJson(NodePath.join(fixture.root, "silent-plan.json"), {
    targetRevision: laterRevision,
    hosts: [
      {
        role: "vigilia",
        environmentId: vigiliaId,
        baseDir: fixture.vigilia.baseDir,
        packageDirectory: silentVig.packageDirectory,
      },
      {
        role: "desktop",
        environmentId: laptopId,
        baseDir: fixture.desktop.baseDir,
        packageDirectory: okDeskLater.packageDirectory,
      },
    ],
  });
  const silentRes = fixture.run("rehearse", ["verify-packaged", "--plan", silentPlan]);
  expect(silentRes.status, `${silentRes.stdout}\n${silentRes.stderr}`).toBe(1);
  expect(JSON.parse(silentRes.stdout)).toMatchObject({
    status: "failed",
    verifiedForDeployment: false,
  });
  expect(await readSelectedRevisionFile(fixture.vigilia.baseDir)).toBe(candidateRevision);

  // Missing active-ready proof on Desktop fails.
  const noProofDesk = makeExecutablePhase2Package({
    root: fixture.root,
    role: "desktop",
    revision: laterRevision,
    environmentId: laptopId,
    behavior: "missing-active-proof",
  });
  const okVigLater = makeExecutablePhase2Package({
    root: fixture.root,
    role: "vigilia",
    revision: laterRevision,
    environmentId: vigiliaId,
  });
  const noProofPlan = writeFixtureJson(NodePath.join(fixture.root, "no-proof-plan.json"), {
    targetRevision: laterRevision,
    hosts: [
      {
        role: "vigilia",
        environmentId: vigiliaId,
        baseDir: fixture.vigilia.baseDir,
        packageDirectory: okVigLater.packageDirectory,
      },
      {
        role: "desktop",
        environmentId: laptopId,
        baseDir: fixture.desktop.baseDir,
        packageDirectory: noProofDesk.packageDirectory,
      },
    ],
  });
  const noProofRes = fixture.run("rehearse", ["verify-packaged", "--plan", noProofPlan]);
  expect(noProofRes.status).toBe(1);
  expect(JSON.parse(noProofRes.stdout)).toMatchObject({
    status: "failed",
    verifiedForDeployment: false,
  });

  // Tampered payload refused before launch.
  NodeFS.appendFileSync(
    NodePath.join(okVigLater.packageDirectory, okVigLater.entrypoint),
    "\n# tamper\n",
  );
  const tamperRes = fixture.run("rehearse", ["verify-packaged", "--plan", noProofPlan]);
  expect(tamperRes.status).toBe(1);
  expect(JSON.parse(tamperRes.stdout)).toMatchObject({
    status: "refused",
    reason: "package-integrity",
  });
});

it("verify-packaged seeds an isolated Phase 1 turn, recovers it via runtime control endpoint, and cleans up both parent and backend child without signaling bystanders", async () => {
  using parent = temporaryRehearsalRoot();
  const fixture = makeRehearsalFixture(parent.path);

  // Use clean host homes with no toy events-only statev2.sqlite so verify-packaged seeds a real
  // Phase 1 cut turn into statev2.sqlite and runs real assessPhase1PreflightFromSqlite.
  for (const host of [fixture.vigilia, fixture.desktop]) {
    for (const dbPath of host.databases) {
      NodeFS.rmSync(dbPath, { force: true });
      NodeFS.rmSync(`${dbPath}-wal`, { force: true });
      NodeFS.rmSync(`${dbPath}-shm`, { force: true });
    }
  }

  const parentPidFile = NodePath.join(fixture.root, "desktop-parent.pid");
  const childPidFile = NodePath.join(fixture.root, "desktop-backend.pid");

  const makeControlPackage = (role: "vigilia" | "desktop", environmentId: string) => {
    const packageDirectory = NodePath.join(fixture.root, "ctrl-packages", role, candidateRevision);
    const entrypoint = role === "vigilia" ? "t3" : "Mesura.AppImage";
    const artifactKind = role === "vigilia" ? "server-runtime" : "linux-appimage";
    const spawnChildBackend = role === "desktop";
    const body = `#!/usr/bin/env node
const cp = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { readLinuxProcessStartTime } = require(${JSON.stringify(INSTALLER_HELPER_PATH)});

function runControlBackend(ctx) {
  const token = crypto.randomBytes(16).toString("hex");
  const stateDir = path.join(ctx.baseDir, "userdata");
  const dbPath = path.join(stateDir, "statev2.sqlite");
  const server = http.createServer((req, res) => {
    if (req.headers["x-mesura-stable-update-token"] !== token) {
      res.writeHead(403);
      res.end();
      return;
    }
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      if (req.url === "/_mesura/stable-update/status") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, baseDir: ctx.baseDir, revision: ${JSON.stringify(candidateRevision)}, role: ctx.role, environmentId: ${JSON.stringify(environmentId)} }));
        return;
      }
      if (req.url === "/_mesura/stable-update/recover") {
        const parsed = raw ? JSON.parse(raw) : {};
        const db = new DatabaseSync(dbPath);
        try {
          db.prepare("UPDATE mesura_stable_update_attempts SET status = 'recovering' WHERE environment_id = ? AND update_id = ? AND status = 'cut'").run(${JSON.stringify(environmentId)}, parsed.updateId);
          db.prepare("UPDATE mesura_stable_update_turns SET outcome = 'resumed' WHERE environment_id = ? AND update_id = ? AND outcome = 'pending'").run(${JSON.stringify(environmentId)}, parsed.updateId);
          const attempt = db.prepare("SELECT status, package_id FROM mesura_stable_update_attempts WHERE environment_id = ? AND update_id = ?").get(${JSON.stringify(environmentId)}, parsed.updateId);
          const turns = db.prepare("SELECT thread_id, original_run_id, outcome FROM mesura_stable_update_turns WHERE environment_id = ? AND update_id = ?").all(${JSON.stringify(environmentId)}, parsed.updateId);
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            recovered: true,
            present: attempt !== undefined,
            environmentId: ${JSON.stringify(environmentId)},
            updateId: parsed.updateId,
            revision: ${JSON.stringify(candidateRevision)},
            inventory: attempt === undefined ? undefined : {
              environmentId: ${JSON.stringify(environmentId)},
              updateId: parsed.updateId,
              packageId: attempt.package_id,
              status: attempt.status,
              blockers: [],
              turns: turns.map((t) => ({ threadId: t.thread_id, originalRunId: t.original_run_id, outcome: t.outcome })),
            },
          }));
        } finally {
          db.close();
        }
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  server.listen(0, "127.0.0.1", () => {
    const addr = server.address();
    const origin = "http://127.0.0.1:" + addr.port;
    const startTime = readLinuxProcessStartTime(process.pid);
    if (${JSON.stringify(spawnChildBackend)}) {
      fs.writeFileSync(${JSON.stringify(childPidFile)}, JSON.stringify({ pid: process.pid, startTime }));
    }
    fs.writeFileSync(path.join(stateDir, "stable-update-control.json"), JSON.stringify({
      version: 1,
      pid: process.pid,
      startTime,
      baseDir: ctx.baseDir,
      stateDir,
      environmentId: ${JSON.stringify(environmentId)},
      origin,
      token,
      revision: ${JSON.stringify(candidateRevision)},
      role: ctx.role,
      updatedAt: new Date().toISOString(),
    }));
    fs.writeFileSync(ctx.readyFile, JSON.stringify({
      type: "active-ready",
      attemptId: ctx.attemptId,
      revision: ${JSON.stringify(candidateRevision)},
      role: ctx.role,
      baseDir: ctx.baseDir,
      stateDir,
      nonce: ctx.nonce,
      pid: process.pid,
      startTime,
      environmentId: ${JSON.stringify(environmentId)},
      origin,
      controlToken: token,
      phase1Recovered: true,
    }));
  });
  process.on("SIGTERM", () => server.close(() => process.exit(0)));
  setTimeout(() => server.close(() => process.exit(0)), 20000);
}

const trialRaw = process.env.MESURA_STABLE_UPDATE_TRIAL_CONTEXT;
if (trialRaw) {
  const ctx = JSON.parse(trialRaw);
  process.send?.({
    type: "prepared",
    updateId: ctx.attemptId,
    revision: ${JSON.stringify(candidateRevision)},
    role: ctx.role,
    baseDir: ctx.baseDir,
    nonce: ctx.nonce,
  });
  process.on("message", (msg) => { if (msg && msg.type === "stop") process.exit(0); });
  process.on("SIGTERM", () => process.exit(0));
  setTimeout(() => process.exit(0), 5000);
} else if (process.env.MESURA_STABLE_UPDATE_ACTIVE_CONTEXT) {
  const ctx = JSON.parse(process.env.MESURA_STABLE_UPDATE_ACTIVE_CONTEXT);
  if (${JSON.stringify(spawnChildBackend)} && process.env.MESURA_BACKEND_CHILD !== "1") {
    const startTime = readLinuxProcessStartTime(process.pid);
    fs.writeFileSync(${JSON.stringify(parentPidFile)}, JSON.stringify({ pid: process.pid, startTime }));
    const child = cp.spawn(process.execPath, [__filename], {
      env: { ...process.env, MESURA_BACKEND_CHILD: "1" },
      stdio: "ignore",
    });
    // Simulate a parent that lingers briefly if not signaled directly, without killing child on its own.
    process.on("SIGTERM", () => process.exit(0));
    setTimeout(() => { try { child.kill("SIGTERM"); } catch {} process.exit(0); }, 20000);
  } else {
    runControlBackend(ctx);
  }
} else {
  process.exit(0);
}
`;
    writeFixtureFile(NodePath.join(packageDirectory, entrypoint), body, 0o700);
    const sha256 = NodeCrypto.createHash("sha256").update(body).digest("hex");
    writeFixtureJson(NodePath.join(packageDirectory, "manifest.json"), {
      product: "mesura-code",
      channel: "stable",
      revision: candidateRevision,
      platform: "linux",
      arch: "x64",
      role,
      artifactKind,
      entrypoint,
      sha256,
    });
    return packageDirectory;
  };

  const vigPkg = makeControlPackage("vigilia", vigiliaId);
  const deskPkg = makeControlPackage("desktop", laptopId);

  // Spawn an unrelated bystander process to confirm cleanup never signals bystanders.
  const bystander = NodeChildProcess.spawn(
    process.execPath,
    ["-e", "setTimeout(() => {}, 30000)"],
    {
      stdio: "ignore",
    },
  );
  try {
    const nowUtc = DateTime.nowUnsafe();
    const prepInterval = {
      status: "measured",
      startedAt: DateTime.formatIso(DateTime.subtract(nowUtc, { seconds: 2 })),
      finishedAt: DateTime.formatIso(nowUtc),
      durationMs: 2000,
      source: "package-build",
    };
    const planPath = writeFixtureJson(NodePath.join(fixture.root, "ctrl-plan.json"), {
      targetRevision: candidateRevision,
      preparation: prepInterval,
      hosts: [
        {
          role: "vigilia",
          environmentId: vigiliaId,
          baseDir: fixture.vigilia.baseDir,
          packageDirectory: vigPkg,
        },
        {
          role: "desktop",
          environmentId: laptopId,
          baseDir: fixture.desktop.baseDir,
          packageDirectory: deskPkg,
        },
      ],
    });

    const out = readSuccessfulOutput(
      fixture.run("rehearse", ["verify-packaged", "--plan", planPath]),
    ) as {
      readonly status: string;
      readonly preparation: { readonly status: string; readonly durationMs: number };
      readonly hosts: ReadonlyArray<{
        readonly role: string;
        readonly launchVerification: {
          readonly ok: boolean;
          readonly inventoryRecovery: {
            readonly status: string;
            readonly mode: string;
            readonly seededTurnCount: number;
            readonly recoveredTurnCount: number;
            readonly pendingTurnCount: number;
            readonly observedViaControlEndpoint: boolean;
          };
          readonly timings: {
            readonly transfer: { readonly status: string };
            readonly downtime: { readonly status: string };
            readonly lastAgentRecovery: { readonly status: string };
          };
        };
      }>;
    };

    expect(out.status).toBe("passed");
    expect(out.preparation).toMatchObject({ status: "measured", durationMs: 2000 });
    for (const host of out.hosts) {
      expect(host.launchVerification.ok).toBe(true);
      expect(host.launchVerification.inventoryRecovery).toMatchObject({
        status: "measured",
        mode: "runtime-control-recovered",
        seededTurnCount: 1,
        recoveredTurnCount: 1,
        pendingTurnCount: 0,
        observedViaControlEndpoint: true,
      });
      expect(host.launchVerification.timings.transfer.status).toBe("measured");
      expect(host.launchVerification.timings.downtime.status).toBe("measured");
      expect(host.launchVerification.timings.lastAgentRecovery.status).toBe("measured");
    }

    // Verify seedIsolatedPackagedRecoveryTurn persisted the real isolated project row AND used
    // the real `acpRegistry` driver for `devReplay` so live RuntimePolicyV2.resolve and
    // ProviderSessionManager.open succeed without "Project not found." or driver mismatch.
    for (const hostFixture of [fixture.vigilia, fixture.desktop]) {
      const dbPath = NodePath.join(hostFixture.baseDir, "userdata", "statev2.sqlite");
      using db = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
      const projectId = `project:packaged-seed-${hostFixture.environmentId}`;
      const projectRow = db
        .prepare("SELECT project_id, workspace_root FROM projection_projects WHERE project_id = ?")
        .get(projectId) as
        | { readonly project_id: string; readonly workspace_root: string }
        | undefined;
      expect(projectRow).toEqual({
        project_id: projectId,
        workspace_root: NodeFS.realpathSync(
          NodePath.join(hostFixture.baseDir, "rehearsal-workspace"),
        ),
      });
      const seededProviderThread = db
        .prepare(
          "SELECT driver, provider_instance_id FROM orchestration_v2_projection_provider_threads WHERE thread_id LIKE 'packaged-seed-%' LIMIT 1",
        )
        .get() as { readonly driver: string; readonly provider_instance_id: string } | undefined;
      expect(seededProviderThread).toEqual({
        driver: "acpRegistry",
        provider_instance_id: "devReplay",
      });
    }

    // Both the simulated Electron parent AND its backend child must have exited cleanly.
    const parentRec = JSON.parse(NodeFS.readFileSync(parentPidFile, "utf8")) as {
      readonly pid: number;
      readonly startTime: string;
    };
    const childRec = JSON.parse(NodeFS.readFileSync(childPidFile, "utf8")) as {
      readonly pid: number;
      readonly startTime: string;
    };
    expect(parentRec.pid).not.toBe(childRec.pid);
    const parentObs = observeLinuxProcessIdentity(parentRec.pid);
    const childObs = observeLinuxProcessIdentity(childRec.pid);
    expect(
      parentObs === "exited" ||
        (typeof parentObs === "object" && parentObs.startTime !== parentRec.startTime),
    ).toBe(true);
    expect(
      childObs === "exited" ||
        (typeof childObs === "object" && childObs.startTime !== childRec.startTime),
    ).toBe(true);

    // Bystander process must still be alive!
    expect(bystander.exitCode).toBeNull();
    expect(bystander.signalCode).toBeNull();
  } finally {
    bystander.kill("SIGKILL");
  }
});

it("report reaches deployment.ready=true only with complete consistent verified packaged, browser-reload, Codex, and Claude evidence and rejects each inconsistent case independently", () => {
  using parent = temporaryRehearsalRoot();
  const fixture = makeRehearsalFixture(parent.path);
  const nowUtc = DateTime.nowUnsafe();
  const t0 = DateTime.formatIso(DateTime.subtract(nowUtc, { seconds: 6 }));
  const t1 = DateTime.formatIso(DateTime.subtract(nowUtc, { seconds: 4 }));
  const t2 = DateTime.formatIso(DateTime.subtract(nowUtc, { seconds: 2 }));
  const t3 = DateTime.formatIso(nowUtc);
  const transferMeasured = {
    status: "measured",
    startedAt: t0,
    finishedAt: t1,
    durationMs: 2000,
  };
  const downtimeMeasured = {
    status: "measured",
    startedAt: t1,
    finishedAt: t2,
    durationMs: 2000,
  };
  const recoveryMeasured = {
    status: "measured",
    startedAt: t2,
    finishedAt: t3,
    durationMs: 2000,
  };
  const finished = t3;
  const measuredInventoryRecovery = {
    status: "measured",
    mode: "runtime-control-recovered",
    seededTurnCount: 1,
    recoveredTurnCount: 1,
    pendingTurnCount: 0,
    attemptStatus: "recovering",
    observedViaControlEndpoint: true,
    turns: [
      {
        threadId: "packaged-seed-1",
        originalRunId: "orig-run-1",
        continuationRunId: "cont-run-1",
        outcome: "resumed",
      },
    ],
  };
  const validSourceIdentity = {
    repoRoot: fixture.sourceCheckout,
    headCommitSha: "e".repeat(40),
    headTreeSha: "f".repeat(40),
    workingTreeSha: candidateRevision,
    dirty: true,
    expectedRevision: candidateRevision,
    matched: true,
    matchedBy: "working-tree",
    candidatePathsFiltered: false,
  };
  const validWebAssets = {
    directory: NodePath.join(fixture.root, "web-dist"),
    bundleSha256: "1".repeat(64),
    indexHtmlSha256: "2".repeat(64),
    bundleFileCount: 4,
    indexHtmlMtimeMs: DateTime.toEpochMillis(nowUtc),
    freshAgainstSources: true,
  };
  const sampleDataSnapshot = {
    integrityOk: true,
    markers: ["pre-cut:marker"],
    threadIds: ["packaged-seed-1"],
    runIds: ["orig-run-1"],
    turns: [],
  };

  const makeHostPackaged = (
    role: "vigilia" | "desktop",
    environmentId: string,
    overrides?: {
      readonly fileInspection?: Record<string, unknown>;
      readonly launch?: Record<string, unknown>;
      readonly receipt?: Record<string, unknown>;
      readonly skipReceiptFile?: boolean;
      readonly omitLauncherRecordPaths?: boolean;
    },
  ) => {
    const attemptId = `verify-packaged-${role}-abc12345`;
    const packageId = `${role}:${candidateRevision}:${role === "vigilia" ? "aaaa1111bbbb" : "cccc2222dddd"}`;
    const entrypointSha256 = (role === "vigilia" ? "a" : "b").repeat(64);
    const baseDir = role === "vigilia" ? fixture.vigilia.baseDir : fixture.desktop.baseDir;
    const attemptDir = NodePath.join(baseDir, "runtime", "stable-update", "attempts", attemptId);
    const attemptStatePath = NodePath.join(attemptDir, "state.json");
    const activeReadyPath = NodePath.join(attemptDir, "active-ready.json");
    const durableReceiptPath = NodePath.join(attemptDir, "verified-receipt.json");
    const activePid = role === "vigilia" ? 41001 : 41002;
    const activeStartTime = `test-boot:${activePid}`;

    if (overrides?.skipReceiptFile !== true) {
      writeFixtureJson(attemptStatePath, {
        version: 1,
        attemptId,
        role,
        targetRevision: candidateRevision,
        packageId,
        phase: "committed",
        stagedTarget: { sha256: entrypointSha256 },
        confirmedAt: t1,
        readyAt: t2,
        environmentId,
      });
      writeFixtureJson(activeReadyPath, {
        type: "active-ready",
        attemptId,
        role,
        revision: candidateRevision,
        baseDir,
        pid: activePid,
        startTime: activeStartTime,
        environmentId,
      });
      const baseReceipt: Record<string, unknown> = {
        version: 1,
        attemptId,
        environmentId,
        role,
        baseDir,
        packageId,
        entrypointSha256,
        isRealPackagedBinary: true,
        requestedRevision: candidateRevision,
        installedRevision: candidateRevision,
        installation: "committed",
        activePid,
        activeStartTime,
        ...(overrides?.omitLauncherRecordPaths === true
          ? {}
          : { attemptStatePath, activeReadyPath }),
        inventoryRecovery: measuredInventoryRecovery,
        observedAt: finished,
        timings: {
          transfer: transferMeasured,
          downtime: downtimeMeasured,
          lastAgentRecovery: recoveryMeasured,
        },
        ...overrides?.receipt,
      };
      writeFixtureJson(durableReceiptPath, baseReceipt);
    }

    return {
      role,
      environmentId,
      revision: candidateRevision,
      packageId,
      classifiedAs: "real-packaged-artifact",
      fileInspection: {
        ok: true,
        revision: candidateRevision,
        packageId,
        artifactKind: role === "vigilia" ? "server-runtime" : "linux-appimage",
        isElfBinary: true,
        isRealPackagedBinary: true,
        entrypointSha256,
        onDiskEnvironmentId: environmentId,
        priorRevision: role === "vigilia" ? fixture.vigilia.revision : fixture.desktop.revision,
        priorIsRealPackagedBinary: true,
        ...overrides?.fileInspection,
      },
      launchVerification: {
        executed: true,
        ok: true,
        usedDefaultLauncher: true,
        baseDir,
        attemptId,
        installation: "committed",
        trialIpcVerified: true,
        activeReadyVerified: true,
        ...(overrides?.omitLauncherRecordPaths === true
          ? {}
          : { attemptStatePath, activeReadyPath }),
        durableReceiptPath,
        durableReceiptVerified: true,
        priorPackageVerified: true,
        priorPackageImmutable: true,
        selectedRevision: candidateRevision,
        currentLinkMatchesStaged: true,
        stagedPayloadMatchesManifest: true,
        activeRuntimeRevision: role === "vigilia" ? candidateRevision : null,
        environmentId,
        dataBefore: sampleDataSnapshot,
        dataAfter: sampleDataSnapshot,
        preCutDataPreserved: true,
        inventoryRecovery: measuredInventoryRecovery,
        timings: {
          transfer: transferMeasured,
          downtime: downtimeMeasured,
          lastAgentRecovery: recoveryMeasured,
        },
        ...overrides?.launch,
      },
    };
  };

  const makeFaultScenarioRecords = (
    kind: "migrationRollback" | "interruptedRecovery",
    role: "vigilia" | "desktop",
  ) => {
    const attemptId =
      kind === "migrationRollback"
        ? `verify-packaged-migfail-${role}-11223344`
        : `verify-packaged-recint-${role}-55667788`;
    const baseDir = NodePath.join(fixture.root, ".packaged-faults", `${kind}-${role}`);
    const attemptDir = NodePath.join(baseDir, "runtime", "stable-update", "attempts", attemptId);
    const attemptStatePath = NodePath.join(attemptDir, "state.json");
    const activeReadyPath = NodePath.join(attemptDir, "active-ready.json");
    const durableReceiptPath = NodePath.join(attemptDir, "verified-receipt.json");
    const baselineRevision =
      role === "vigilia" ? fixture.vigilia.revision : fixture.desktop.revision;
    const expectedPhase = kind === "migrationRollback" ? "rolled-back" : "committed";
    const activeRev = kind === "migrationRollback" ? baselineRevision : candidateRevision;
    const pid = kind === "migrationRollback" ? 42001 : 42002;
    const startTime = `test-boot:${pid}`;

    writeFixtureJson(attemptStatePath, {
      version: 1,
      attemptId,
      role,
      previousRevision: baselineRevision,
      targetRevision: candidateRevision,
      phase: expectedPhase,
    });
    writeFixtureJson(activeReadyPath, {
      type: "active-ready",
      attemptId,
      role,
      revision: activeRev,
      baseDir,
      pid,
      startTime,
    });
    writeFixtureJson(durableReceiptPath, {
      version: 1,
      attemptId,
      role,
      installation: expectedPhase,
      installedRevision: activeRev,
      activePid: pid,
      activeStartTime: startTime,
    });

    if (kind === "migrationRollback") {
      return {
        executed: true,
        passed: true,
        role,
        environmentId: `${role === "vigilia" ? vigiliaId : laptopId}-migfail`,
        baseDir,
        attemptId,
        baselineRevision,
        candidateRevision,
        installation: "rolled-back",
        selectedRevision: baselineRevision,
        currentLinkMatchesBaseline: true,
        activeReadyVerified: true,
        attemptStatePath,
        activeReadyPath,
        durableReceiptPath,
        priorPackageImmutable: true,
        preCutDataPreserved: true,
        dirtyTrialWriteErased: true,
        dataBefore: sampleDataSnapshot,
        dataAfter: sampleDataSnapshot,
      };
    }
    return {
      executed: true,
      passed: true,
      role,
      environmentId: `${role === "vigilia" ? vigiliaId : laptopId}-recint`,
      baseDir,
      attemptId,
      baselineRevision,
      candidateRevision,
      installation: "committed",
      selectedRevision: candidateRevision,
      currentLinkMatchesStaged: true,
      recoveryInterruptions: 1,
      phaseObservedDuringInterruption: "recovering-inventory",
      activeReadyVerified: true,
      attemptStatePath,
      activeReadyPath,
      durableReceiptPath,
      priorPackageImmutable: true,
      preCutDataPreserved: true,
      postConfirmationDataPreserved: true,
      firstReadyAt: t2,
      lastAgentRecovery: recoveryMeasured,
      activeRetry: recoveryMeasured,
      inventoryRecovery: measuredInventoryRecovery,
      dataBefore: sampleDataSnapshot,
      dataAfter: {
        ...sampleDataSnapshot,
        markers: [...sampleDataSnapshot.markers, "post-confirmation-write"],
      },
    };
  };

  const makeRealPackagedPayload = (
    overrides?: Record<string, unknown>,
    hostOverrides?: {
      readonly vigilia?: Parameters<typeof makeHostPackaged>[2];
      readonly desktop?: Parameters<typeof makeHostPackaged>[2];
    },
  ) => {
    const vigHost = makeHostPackaged("vigilia", vigiliaId, hostOverrides?.vigilia);
    const deskHost = makeHostPackaged("desktop", laptopId, hostOverrides?.desktop);
    return {
      status: "passed",
      mode: "packaged-real",
      runKind: "packaged-real",
      synthetic: false,
      verifiedForDeployment: true,
      targetRevision: candidateRevision,
      observedAt: finished,
      buildIdentity: {
        version: 1,
        revision: candidateRevision,
        sourceIdentity: validSourceIdentity,
        webAssets: validWebAssets,
        packages: {
          vigilia: {
            packageId: vigHost.packageId,
            entrypointSha256: vigHost.fileInspection.entrypointSha256,
          },
          desktop: {
            packageId: deskHost.packageId,
            entrypointSha256: deskHost.fileInspection.entrypointSha256,
          },
        },
      },
      preparation: { ...transferMeasured, source: "package-build" },
      hosts: [vigHost, deskHost],
      coordinatedRollout: {
        executed: true,
        passed: true,
        updateId: "u-packaged-coord-1",
        authorizedRevision: candidateRevision,
        nextMainRevision: laterRevision,
        authorizationCount: 1,
        offlineHostId: laptopId,
        checkpoints: [
          {
            kind: "authorized",
            revision: candidateRevision,
            updateId: "u-packaged-coord-1",
            observedAt: t0,
          },
          {
            kind: "peer-offline",
            environmentId: laptopId,
            installedRevision: fixture.desktop.revision,
            observedAt: t1,
          },
          { kind: "main-advanced", revision: laterRevision, observedAt: t1 },
          {
            kind: "peer-reconnected",
            environmentId: laptopId,
            requestedRevision: candidateRevision,
            observedAt: t2,
          },
        ],
      },
      faultScenarios: {
        migrationRollback: makeFaultScenarioRecords("migrationRollback", "desktop"),
        interruptedRecovery: makeFaultScenarioRecords("interruptedRecovery", "vigilia"),
      },
      ...overrides,
    };
  };

  const makeRealBrowserPayload = (overrides?: Record<string, unknown>) => ({
    status: "passed",
    mode: "built-web-playwright",
    setupMode: "self-contained-two-host",
    observedAt: finished,
    revision: candidateRevision,
    authorizeCount: 1,
    outboundAuthorizeRequests: 1,
    outageRejections: 1,
    renderedEditorVerified: true,
    pinnedUpdateId: "u-real-browser",
    provenance: {
      sourceIdentity: validSourceIdentity,
      webDist: validWebAssets,
    },
    checks: {
      "coordinator-temporarily-unreachable": true,
      "same-pinned-operation": true,
      "unsent-draft-preserved": true,
      "no-second-authorization": true,
    },
    ...overrides,
  });

  const makeRealProvider = (
    provider: "codex" | "claude",
    overrides?: {
      readonly entry?: Record<string, unknown>;
      readonly checks?: Record<string, unknown>;
      readonly skipDir?: boolean;
    },
  ) => {
    const projectDir = NodePath.join(fixture.root, `probe-run-${provider}`, "workspace");
    if (overrides?.skipDir !== true) {
      NodeFS.mkdirSync(projectDir, { recursive: true });
    }
    return {
      status: "passed",
      mode: "real-provider",
      synthetic: false,
      provider,
      revision: candidateRevision,
      observedAt: finished,
      isolatedProjectDir: projectDir,
      provenance: {
        sourceIdentity: validSourceIdentity,
      },
      checks: {
        reattachment: {
          ok: true,
          threadId: `${provider}-parent`,
          originalRunId: `${provider}-orig`,
          continuationRunId: `${provider}-cont`,
          accepted: true,
          activityObserved: true,
          processExitVerified: true,
        },
        stopControl: {
          ok: true,
          stopConfirmed: true,
          outcome: "stopped",
          parentInterruptEffectStatus: "succeeded",
          delegatedStopEffectStatus: "succeeded",
          childStateBeforeStop: "active",
          childStopConfirmed: true,
          childStopOutcome: "stopped",
        },
        delegation: {
          ok: true,
          parentThreadId: `${provider}-parent`,
          childThreadId: `${provider}-child`,
          originalRunId: `${provider}-child-orig`,
          continuationRunId: `${provider}-child-cont`,
          accepted: true,
          activityObserved: true,
        },
        queuedMessage: {
          ok: true,
          messageId: `${provider}-queued`,
          acceptedCount: 1,
          deliveryCount: 1,
        },
        pendingApproval: {
          ok: true,
          requestId: `${provider}-approval`,
          outcome: "pending",
          responseCount: 0,
          cutBlocked: true,
        },
        ...overrides?.checks,
      },
      ...overrides?.entry,
    };
  };

  const makeRealProviderEnvelope = (overrides?: Record<string, unknown>) => ({
    status: "ok",
    mode: "real-provider",
    synthetic: false,
    revision: candidateRevision,
    observedAt: finished,
    provenance: {
      sourceIdentity: validSourceIdentity,
    },
    codex: makeRealProvider("codex"),
    claude: makeRealProvider("claude"),
    ...overrides,
  });

  const realPackagedFile = writeFixtureJson(
    NodePath.join(fixture.root, "real-packaged.json"),
    makeRealPackagedPayload(),
  );
  const realBrowserFile = writeFixtureJson(
    NodePath.join(fixture.root, "real-browser.json"),
    makeRealBrowserPayload(),
  );
  const realProviderFile = writeFixtureJson(
    NodePath.join(fixture.root, "real-providers.json"),
    makeRealProviderEnvelope(),
  );

  // 1. All four consistent real proofs for candidateRevision -> deployment.ready === true with honest hosts & timings!
  const readyReport = readSuccessfulOutput(
    fixture.run("rehearse", [
      "report",
      "--revision",
      candidateRevision,
      "--packaged-evidence",
      realPackagedFile,
      "--browser-reload-evidence",
      realBrowserFile,
      "--provider-evidence",
      realProviderFile,
    ]),
  ) as {
    readonly hosts: ReadonlyArray<{
      readonly environmentId: string;
      readonly installation: string;
    }>;
    readonly authorizationCount: number;
    readonly timing: {
      readonly preparation: { readonly status: string };
      readonly hosts: Record<string, { readonly lastAgentRecovery: { readonly status: string } }>;
    };
    readonly deployment: { readonly ready: boolean; readonly blockers: ReadonlyArray<string> };
  };
  expect(readyReport).toMatchObject({
    status: "ok",
    runKind: "packaged-real",
    authorizedRevision: candidateRevision,
    authorizationCount: 1,
    timing: {
      preparation: { status: "measured" },
      hosts: {
        [vigiliaId]: {
          transfer: { status: "measured" },
          downtime: { status: "measured" },
          lastAgentRecovery: { status: "measured" },
        },
        [laptopId]: {
          transfer: { status: "measured" },
          downtime: { status: "measured" },
          lastAgentRecovery: { status: "measured" },
        },
      },
    },
    deployment: {
      ready: true,
      blockers: [],
    },
  });
  expect(readyReport.hosts).toHaveLength(2);
  expect(readyReport.hosts.every((h) => h.installation === "committed")).toBe(true);

  const runReport = (files: {
    readonly packaged?: string;
    readonly browser?: string;
    readonly providers?: string;
  }) =>
    readSuccessfulOutput(
      fixture.run("rehearse", [
        "report",
        "--revision",
        candidateRevision,
        ...(files.packaged === undefined ? [] : ["--packaged-evidence", files.packaged]),
        ...(files.browser === undefined ? [] : ["--browser-reload-evidence", files.browser]),
        ...(files.providers === undefined ? [] : ["--provider-evidence", files.providers]),
      ]),
    ) as {
      readonly authorizationCount: number;
      readonly browserReload: { readonly status: string };
      readonly deployment: {
        readonly ready: boolean;
        readonly blockers: ReadonlyArray<string>;
      };
    };

  // 2. Mock/synthetic packaged evidence (non-ELF / synthetic: true) stays blocked.
  const syntheticPackaged = writeFixtureJson(
    NodePath.join(fixture.root, "synth-packaged.json"),
    makeRealPackagedPayload({
      mode: "synthetic-executable-rehearsal",
      runKind: "synthetic-rehearsal",
      synthetic: true,
      verifiedForDeployment: false,
    }),
  );
  expect(
    runReport({
      packaged: syntheticPackaged,
      browser: realBrowserFile,
      providers: realProviderFile,
    }).deployment.ready,
  ).toBe(false);

  // 3. Revision mismatch in browser-reload evidence stays blocked and does not fabricate authorizationCount: 1.
  const staleBrowser = writeFixtureJson(
    NodePath.join(fixture.root, "stale-browser.json"),
    makeRealBrowserPayload({ revision: laterRevision }),
  );
  const blockedStaleBrowser = runReport({
    packaged: realPackagedFile,
    browser: staleBrowser,
    providers: realProviderFile,
  });
  expect(blockedStaleBrowser).toMatchObject({
    authorizationCount: 0,
    browserReload: { status: "failed" },
    deployment: { ready: false },
  });

  // 4. Separate negative cases: each inconsistency MUST independently block deployment.ready.
  const unverifiedEditorBrowser = writeFixtureJson(
    NodePath.join(fixture.root, "unverified-editor-browser.json"),
    makeRealBrowserPayload({ renderedEditorVerified: false }),
  );
  expect(
    runReport({
      packaged: realPackagedFile,
      browser: unverifiedEditorBrowser,
      providers: realProviderFile,
    }).deployment.ready,
  ).toBe(false);

  const missingOutboundBrowser = writeFixtureJson(
    NodePath.join(fixture.root, "missing-outbound-browser.json"),
    (() => {
      const payload = makeRealBrowserPayload() as Record<string, unknown>;
      delete payload.outboundAuthorizeRequests;
      return payload;
    })(),
  );
  expect(
    runReport({
      packaged: realPackagedFile,
      browser: missingOutboundBrowser,
      providers: realProviderFile,
    }).deployment.ready,
  ).toBe(false);

  const failedProviderEnvelope = writeFixtureJson(
    NodePath.join(fixture.root, "failed-envelope-providers.json"),
    makeRealProviderEnvelope({ status: "failed", mode: "scripted-probe", synthetic: true }),
  );
  expect(
    runReport({
      packaged: realPackagedFile,
      browser: realBrowserFile,
      providers: failedProviderEnvelope,
    }).deployment.ready,
  ).toBe(false);

  const duplicateCodexProviders = writeFixtureJson(
    NodePath.join(fixture.root, "duplicate-codex-providers.json"),
    makeRealProviderEnvelope({ claude: makeRealProvider("codex") }),
  );
  expect(
    runReport({
      packaged: realPackagedFile,
      browser: realBrowserFile,
      providers: duplicateCodexProviders,
    }).deployment.ready,
  ).toBe(false);

  const missingChildActivityProviders = writeFixtureJson(
    NodePath.join(fixture.root, "missing-child-activity-providers.json"),
    makeRealProviderEnvelope({
      codex: makeRealProvider("codex", {
        checks: {
          delegation: {
            ok: true,
            parentThreadId: "codex-parent",
            childThreadId: "codex-child",
            originalRunId: "codex-child-orig",
            continuationRunId: "codex-child-cont",
            accepted: true,
            activityObserved: false,
          },
        },
      }),
    }),
  );
  expect(
    runReport({
      packaged: realPackagedFile,
      browser: realBrowserFile,
      providers: missingChildActivityProviders,
    }).deployment.ready,
  ).toBe(false);

  const unblockedApprovalProviders = writeFixtureJson(
    NodePath.join(fixture.root, "unblocked-approval-providers.json"),
    makeRealProviderEnvelope({
      claude: makeRealProvider("claude", {
        checks: {
          pendingApproval: {
            ok: true,
            requestId: "claude-approval",
            outcome: "pending",
            responseCount: 0,
            cutBlocked: false,
          },
        },
      }),
    }),
  );
  expect(
    runReport({
      packaged: realPackagedFile,
      browser: realBrowserFile,
      providers: unblockedApprovalProviders,
    }).deployment.ready,
  ).toBe(false);

  const unexecutedPackaged = writeFixtureJson(
    NodePath.join(fixture.root, "unexecuted-packaged.json"),
    makeRealPackagedPayload(undefined, {
      desktop: {
        launch: {
          executed: false,
          installation: "rolled-back",
          currentLinkMatchesStaged: false,
          stagedPayloadMatchesManifest: false,
        },
      },
    }),
  );
  expect(
    runReport({
      packaged: unexecutedPackaged,
      browser: realBrowserFile,
      providers: realProviderFile,
    }).deployment.ready,
  ).toBe(false);

  const missingReceiptPackaged = writeFixtureJson(
    NodePath.join(fixture.root, "missing-receipt-packaged.json"),
    makeRealPackagedPayload(undefined, {
      vigilia: {
        launch: {
          durableReceiptPath: NodePath.join(fixture.root, "does-not-exist-receipt.json"),
        },
      },
    }),
  );
  expect(
    runReport({
      packaged: missingReceiptPackaged,
      browser: realBrowserFile,
      providers: realProviderFile,
    }).deployment.ready,
  ).toBe(false);

  const fileInspectionPrepPackaged = writeFixtureJson(
    NodePath.join(fixture.root, "file-inspect-prep-packaged.json"),
    makeRealPackagedPayload({
      preparation: { ...transferMeasured, source: "file-inspection" },
    }),
  );
  expect(
    runReport({
      packaged: fileInspectionPrepPackaged,
      browser: realBrowserFile,
      providers: realProviderFile,
    }).deployment.ready,
  ).toBe(false);

  // P1-5: Summary receipt WITHOUT both canonical launcher records (`attemptStatePath` & `activeReadyPath`) MUST fail.
  const summaryOnlyPackaged = writeFixtureJson(
    NodePath.join(fixture.root, "summary-only-packaged.json"),
    makeRealPackagedPayload(undefined, {
      vigilia: { omitLauncherRecordPaths: true },
    }),
  );
  const summaryOnlyReport = runReport({
    packaged: summaryOnlyPackaged,
    browser: realBrowserFile,
    providers: realProviderFile,
  });
  expect(summaryOnlyReport.deployment.ready).toBe(false);
  // Restore canonical receipt files for subsequent negative checks.
  writeFixtureJson(NodePath.join(fixture.root, "real-packaged.json"), makeRealPackagedPayload());

  // P1-4: Missing fault scenarios (migration rollback / interrupted recovery / coordinated rollout) MUST block readiness.
  const missingFaultsPackaged = writeFixtureJson(
    NodePath.join(fixture.root, "missing-faults-packaged.json"),
    makeRealPackagedPayload({ faultScenarios: undefined }),
  );
  expect(
    runReport({
      packaged: missingFaultsPackaged,
      browser: realBrowserFile,
      providers: realProviderFile,
    }).deployment.ready,
  ).toBe(false);

  // P1-6: Swapped web assets digest in browser-reload or mismatched checkout tree in providers MUST block readiness.
  const swappedWebBrowser = writeFixtureJson(
    NodePath.join(fixture.root, "swapped-web-browser.json"),
    makeRealBrowserPayload({
      provenance: {
        sourceIdentity: validSourceIdentity,
        webDist: { ...validWebAssets, bundleSha256: "9".repeat(64) },
      },
    }),
  );
  expect(
    runReport({
      packaged: realPackagedFile,
      browser: swappedWebBrowser,
      providers: realProviderFile,
    }).deployment.ready,
  ).toBe(false);

  const mismatchedTreeProviders = writeFixtureJson(
    NodePath.join(fixture.root, "mismatched-tree-providers.json"),
    makeRealProviderEnvelope({
      provenance: {
        sourceIdentity: {
          ...validSourceIdentity,
          workingTreeSha: laterRevision,
          expectedRevision: laterRevision,
        },
      },
    }),
  );
  expect(
    runReport({
      packaged: realPackagedFile,
      browser: realBrowserFile,
      providers: mismatchedTreeProviders,
    }).deployment.ready,
  ).toBe(false);

  // P2-1: Overlapping transfer/downtime intervals MUST block readiness.
  const overlappingTimingsPackaged = writeFixtureJson(
    NodePath.join(fixture.root, "overlap-timings-packaged.json"),
    makeRealPackagedPayload(undefined, {
      vigilia: {
        launch: {
          timings: {
            transfer: { status: "measured", startedAt: t0, finishedAt: t2, durationMs: 4000 },
            downtime: { status: "measured", startedAt: t1, finishedAt: t2, durationMs: 2000 },
            lastAgentRecovery: recoveryMeasured,
          },
        },
      },
    }),
  );
  expect(
    runReport({
      packaged: overlappingTimingsPackaged,
      browser: realBrowserFile,
      providers: realProviderFile,
    }).deployment.ready,
  ).toBe(false);
  // Restore canonical receipt files.
  writeFixtureJson(NodePath.join(fixture.root, "real-packaged.json"), makeRealPackagedPayload());

  // Real packaged run whose inventory recovery failed MUST report a packaged-failed blocker
  // (NEVER misleadingly classified as packaged-synthetic-only), while preserving ready:false.
  const failedInventoryRealPackaged = writeFixtureJson(
    NodePath.join(fixture.root, "failed-inventory-real-packaged.json"),
    makeRealPackagedPayload(
      {
        status: "failed",
        mode: "packaged-launch-failed",
        runKind: "packaged-launch-failed",
        synthetic: false,
        verifiedForDeployment: false,
      },
      {
        vigilia: {
          launch: {
            inventoryRecovery: {
              status: "failed",
              mode: "unobserved",
              seededTurnCount: 1,
              recoveredTurnCount: 0,
              pendingTurnCount: 1,
              attemptStatus: "recovering",
              observedViaControlEndpoint: true,
              reason: "seeded-turns-still-pending:1",
            },
            timings: {
              transfer: transferMeasured,
              downtime: downtimeMeasured,
              lastAgentRecovery: { status: "unknown", reason: "seeded-turns-still-pending:1" },
            },
          },
        },
      },
    ),
  );
  const failedInventoryReport = runReport({
    packaged: failedInventoryRealPackaged,
    browser: realBrowserFile,
    providers: realProviderFile,
  });
  expect(failedInventoryReport.deployment.ready).toBe(false);
  expect(
    failedInventoryReport.deployment.blockers.some((b) =>
      b.startsWith("packaged-failed:packaged-inventory-recovery-failed:vigilia:"),
    ),
  ).toBe(true);
  expect(
    failedInventoryReport.deployment.blockers.some((b) => b.includes("packaged-synthetic-only")),
  ).toBe(false);

  // 5. A failure on a prior rehearsal journal MUST NOT be silently overridden by external evidence.
  const journalScenario = writeFixtureJson(NodePath.join(fixture.root, "prior-scenario.json"), {
    hosts: [fixture.vigilia, fixture.desktop].map(
      ({ role, environmentId, userHome, baseDir, packageDirectory }) => ({
        role,
        environmentId,
        userHome,
        baseDir,
        packageDirectory,
      }),
    ),
    candidate: { revision: candidateRevision, packages: fixture.packageSet(candidateRevision) },
    nextMain: { revision: laterRevision, packages: fixture.packageSet(laterRevision) },
    disconnectAfterAuthorization: laptopId,
    migrationFailureOn: "desktop",
    interruptRecoveryOn: "vigilia",
    providerScript: {
      parent: { threadId: "p-parent", originalRunId: "p-orig" },
      delegation: { parentThreadId: "p-parent", threadId: "p-child", originalRunId: "c-orig" },
      queuedMessageId: "p-queued",
      confirmedWriteId: "p-write",
    },
  });
  readSuccessfulOutput(fixture.run("rehearse", ["run", "--scenario", journalScenario]));
  const afterJournalFailure = runReport({
    packaged: realPackagedFile,
    browser: realBrowserFile,
    providers: realProviderFile,
  });
  expect(afterJournalFailure.deployment.ready).toBe(false);
  expect(
    afterJournalFailure.deployment.blockers.some((b) => b.includes(`host-${laptopId}-rolled-back`)),
  ).toBe(true);
});

it("P1-1 & P1-2: verify-packaged refuses symlinked userdata, unsafe copied settings, copied secrets, and live provider sessions before mutating either host, and isolates child OS env", () => {
  using parent = temporaryRehearsalRoot();
  const fixture = makeRehearsalFixture(parent.path);

  const candVig = makeExecutablePhase2Package({
    root: fixture.root,
    role: "vigilia",
    revision: candidateRevision,
    environmentId: vigiliaId,
  });
  const candDesk = makeExecutablePhase2Package({
    root: fixture.root,
    role: "desktop",
    revision: candidateRevision,
    environmentId: laptopId,
  });

  const makePlan = (vigBase = fixture.vigilia.baseDir, deskBase = fixture.desktop.baseDir) =>
    writeFixtureJson(
      NodePath.join(fixture.root, `unsafe-plan-${NodeCrypto.randomUUID().slice(0, 6)}.json`),
      {
        targetRevision: candidateRevision,
        hosts: [
          {
            role: "vigilia",
            environmentId: vigiliaId,
            baseDir: vigBase,
            packageDirectory: candVig.packageDirectory,
          },
          {
            role: "desktop",
            environmentId: laptopId,
            baseDir: deskBase,
            packageDirectory: candDesk.packageDirectory,
          },
        ],
      },
    );

  // 1. Symlinked userdata escaping --root -> refused before writing either host.
  const outside = NodePath.join(parent.path, "outside-userdata");
  NodeFS.mkdirSync(outside, { recursive: true });
  const symBase = NodePath.join(fixture.root, "sym-vig");
  NodeFS.mkdirSync(symBase, { recursive: true });
  NodeFS.symlinkSync(outside, NodePath.join(symBase, "userdata"));
  const symRes = fixture.run("rehearse", ["verify-packaged", "--plan", makePlan(symBase)]);
  expect(symRes.status).toBe(1);
  expect(JSON.parse(symRes.stdout)).toMatchObject({
    status: "refused",
    reason: "destination-outside-root",
  });

  // 2. Copied settings.json enabling a live provider -> refused with unsafe-provider-settings.
  const settingsPath = NodePath.join(fixture.vigilia.baseDir, "userdata", "settings.json");
  writeFixtureJson(settingsPath, {
    defaultModelSelection: { instanceId: "codex", model: "gpt-6" },
    providerInstances: { codex: { driver: "codex", enabled: true } },
  });
  const badSettingsRes = fixture.run("rehearse", ["verify-packaged", "--plan", makePlan()]);
  expect(badSettingsRes.status).toBe(1);
  expect(JSON.parse(badSettingsRes.stdout)).toMatchObject({
    status: "refused",
    reason: "unsafe-provider-settings",
  });
  expect(NodeFS.existsSync(stableUpdatePaths(fixture.desktop.baseDir).currentLink)).toBe(false);
  NodeFS.rmSync(settingsPath);

  // 3. Copied userdata/secrets -> refused with unsafe-copied-secrets.
  const secretsPath = NodePath.join(fixture.desktop.baseDir, "userdata", "secrets");
  writeFixtureFile(secretsPath, "fake-secret\n");
  const secretsRes = fixture.run("rehearse", ["verify-packaged", "--plan", makePlan()]);
  expect(secretsRes.status).toBe(1);
  expect(JSON.parse(secretsRes.stdout)).toMatchObject({
    status: "refused",
    reason: "unsafe-copied-secrets",
  });
  NodeFS.rmSync(secretsPath);

  // 4. Copied SQLite with non-Replay provider session -> refused with unsafe-copied-provider-sessions.
  const v2Path = NodePath.join(fixture.vigilia.baseDir, "userdata", "statev2.sqlite");
  {
    using db = new NodeSqlite.DatabaseSync(v2Path);
    db.exec(
      "CREATE TABLE IF NOT EXISTS orchestration_v2_projection_provider_threads (driver TEXT, provider_instance_id TEXT); INSERT INTO orchestration_v2_projection_provider_threads VALUES ('codex', 'codex');",
    );
  }
  const liveSessionRes = fixture.run("rehearse", ["verify-packaged", "--plan", makePlan()]);
  expect(liveSessionRes.status).toBe(1);
  expect(JSON.parse(liveSessionRes.stdout)).toMatchObject({
    status: "refused",
    reason: "unsafe-copied-provider-sessions",
  });
});

it("P1-4 & P2-1: verify-packaged executes coordinated rollout (peer outage, later main, reconnect), migration rollback, and interrupted recovery with distinct verified baselines and non-overlapping timings", () => {
  using parent = temporaryRehearsalRoot();
  const fixture = makeRehearsalFixture(parent.path);

  // Start with clean DBs so Phase 1 turns and markers are seeded naturally.
  for (const host of [fixture.vigilia, fixture.desktop]) {
    for (const dbPath of host.databases) {
      NodeFS.rmSync(dbPath, { force: true });
      NodeFS.rmSync(`${dbPath}-wal`, { force: true });
      NodeFS.rmSync(`${dbPath}-shm`, { force: true });
    }
  }

  const envLeakLog = NodePath.join(fixture.root, "child-env-audit.json");
  const makeFullPackagedFixture = (
    role: "vigilia" | "desktop",
    revision: string,
    environmentIdPrefix: string,
  ) => {
    const packageDirectory = NodePath.join(fixture.root, "full-packages", role, revision);
    const entrypoint = role === "vigilia" ? "t3" : "Mesura.AppImage";
    const artifactKind = role === "vigilia" ? "server-runtime" : "linux-appimage";
    const body = `#!/usr/bin/env node
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { readLinuxProcessStartTime } = require(${JSON.stringify(INSTALLER_HELPER_PATH)});

const trialRaw = process.env.MESURA_STABLE_UPDATE_TRIAL_CONTEXT;
if (trialRaw) {
  const ctx = JSON.parse(trialRaw);
  const dbPath = path.join(ctx.baseDir, "userdata", "statev2.sqlite");
  if (fs.existsSync(dbPath)) {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const fault = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'mesura_rehearsal_migration_fault'").get();
      if (fault) {
        process.stderr.write("rehearsal-injected-migration-failure\\n");
        process.exit(1);
      }
    } finally {
      db.close();
    }
  }
  process.send?.({
    type: "prepared",
    updateId: ctx.attemptId,
    revision: ${JSON.stringify(revision)},
    role: ctx.role,
    baseDir: ctx.baseDir,
    nonce: ctx.nonce,
  });
  process.on("message", (msg) => { if (msg && msg.type === "stop") process.exit(0); });
  process.on("SIGTERM", () => process.exit(0));
  setTimeout(() => process.exit(0), 5000);
} else if (process.env.MESURA_STABLE_UPDATE_ACTIVE_CONTEXT) {
  const ctx = JSON.parse(process.env.MESURA_STABLE_UPDATE_ACTIVE_CONTEXT);
  fs.writeFileSync(
    ${JSON.stringify(envLeakLog)},
    JSON.stringify({
      home: process.env.HOME ?? null,
      hasOpenAiKey: process.env.OPENAI_API_KEY !== undefined,
      hasAnthropicKey: process.env.ANTHROPIC_API_KEY !== undefined,
      hasDevAuthToken: process.env.T3CODE_DEV_AUTH_TOKEN !== undefined,
    }),
  );
  const stateDir = path.join(ctx.baseDir, "userdata");
  const dbPath = path.join(stateDir, "statev2.sqlite");
  const envId = fs.readFileSync(path.join(stateDir, "environment-id"), "utf8").trim();
  const token = crypto.randomBytes(12).toString("hex");
  const startTime = readLinuxProcessStartTime(process.pid);
  const server = http.createServer((req, res) => {
    if (req.url === "/.well-known/t3/environment") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ environmentId: envId, revision: ${JSON.stringify(revision)} }));
      return;
    }
    if (req.headers["x-mesura-stable-update-token"] !== token) {
      res.writeHead(403);
      res.end();
      return;
    }
    if (req.url === "/_mesura/stable-update/status") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        ok: true,
        revision: ${JSON.stringify(revision)},
        baseDir: ctx.baseDir,
        stateDir,
        pid: process.pid,
        startTime,
        environmentId: envId,
      }));
      return;
    }
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      if (req.url === "/_mesura/stable-update/recover") {
        const parsed = raw ? JSON.parse(raw) : {};
        const db = new DatabaseSync(dbPath);
        try {
          db.prepare("UPDATE mesura_stable_update_attempts SET status = 'recovering' WHERE environment_id = ? AND update_id = ? AND status = 'cut'").run(envId, parsed.updateId);
          db.prepare("UPDATE mesura_stable_update_turns SET outcome = 'resumed', continuation_run_id = 'cont-' || original_run_id WHERE environment_id = ? AND update_id = ? AND outcome = 'pending'").run(envId, parsed.updateId);
          const attempt = db.prepare("SELECT status, package_id FROM mesura_stable_update_attempts WHERE environment_id = ? AND update_id = ?").get(envId, parsed.updateId);
          const turns = db.prepare("SELECT thread_id, original_run_id, continuation_run_id, outcome FROM mesura_stable_update_turns WHERE environment_id = ? AND update_id = ?").all(envId, parsed.updateId);
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            recovered: true,
            present: attempt !== undefined,
            environmentId: envId,
            updateId: parsed.updateId,
            revision: ${JSON.stringify(revision)},
            inventory: attempt === undefined ? undefined : {
              environmentId: envId,
              updateId: parsed.updateId,
              packageId: attempt.package_id,
              status: attempt.status,
              blockers: [],
              turns: turns.map((t) => ({ threadId: t.thread_id, originalRunId: t.original_run_id, continuationRunId: t.continuation_run_id, outcome: t.outcome })),
            },
          }));
        } finally {
          db.close();
        }
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  server.listen(0, "127.0.0.1", () => {
    const addr = server.address();
    const origin = "http://127.0.0.1:" + addr.port;
    const startTime = readLinuxProcessStartTime(process.pid);
    fs.writeFileSync(ctx.readyFile, JSON.stringify({
      type: "active-ready",
      attemptId: ctx.attemptId,
      revision: ${JSON.stringify(revision)},
      role: ctx.role,
      baseDir: ctx.baseDir,
      stateDir,
      nonce: ctx.nonce,
      pid: process.pid,
      startTime,
      environmentId: envId,
      origin,
      controlToken: token,
    }));
  });
  process.on("SIGTERM", () => server.close(() => process.exit(0)));
  setTimeout(() => server.close(() => process.exit(0)), 20000);
} else {
  process.exit(0);
}
`;
    writeFixtureFile(NodePath.join(packageDirectory, entrypoint), body, 0o700);
    const sha256 = NodeCrypto.createHash("sha256").update(body).digest("hex");
    writeFixtureJson(NodePath.join(packageDirectory, "manifest.json"), {
      product: "mesura-code",
      channel: "stable",
      revision,
      platform: "linux",
      arch: "x64",
      role,
      artifactKind,
      entrypoint,
      sha256,
    });
    return { packageDirectory, sha256, entrypoint, environmentIdPrefix };
  };

  const baseVig = makeFullPackagedFixture("vigilia", fixture.vigilia.revision, vigiliaId);
  const baseDesk = makeFullPackagedFixture("desktop", fixture.desktop.revision, laptopId);
  const candVig = makeFullPackagedFixture("vigilia", candidateRevision, vigiliaId);
  const candDesk = makeFullPackagedFixture("desktop", candidateRevision, laptopId);

  const nowUtc = DateTime.nowUnsafe();
  const planPath = writeFixtureJson(NodePath.join(fixture.root, "full-packaged-plan.json"), {
    targetRevision: candidateRevision,
    seedIsolatedTurn: true,
    preparation: {
      status: "measured",
      startedAt: DateTime.formatIso(DateTime.subtract(nowUtc, { seconds: 2 })),
      finishedAt: DateTime.formatIso(nowUtc),
      durationMs: 2000,
      source: "local-linux-build",
    },
    nextMain: { revision: laterRevision },
    migrationFailureOn: "desktop",
    interruptRecoveryOn: "vigilia",
    hosts: [
      {
        role: "vigilia",
        environmentId: vigiliaId,
        baseDir: fixture.vigilia.baseDir,
        baselinePackageDirectory: baseVig.packageDirectory,
        packageDirectory: candVig.packageDirectory,
      },
      {
        role: "desktop",
        environmentId: laptopId,
        baseDir: fixture.desktop.baseDir,
        baselinePackageDirectory: baseDesk.packageDirectory,
        packageDirectory: candDesk.packageDirectory,
      },
    ],
  });

  // Invoke with injected fake credentials in parent env to verify P1-2 env isolation!
  const res = NodeChildProcess.spawnSync(
    process.execPath,
    [
      NodeURL.fileURLToPath(new URL("./rehearse.ts", import.meta.url)),
      "verify-packaged",
      "--root",
      fixture.root,
      "--plan",
      planPath,
      "--revision",
      candidateRevision,
    ],
    {
      cwd: fixture.root,
      env: {
        ...process.env,
        OPENAI_API_KEY: "sk-must-never-leak",
        ANTHROPIC_API_KEY: "sk-ant-must-never-leak",
        T3CODE_DEV_AUTH_TOKEN: "dev-token-must-never-leak",
      },
      encoding: "utf8",
      timeout: 60_000,
      killSignal: "SIGKILL",
    },
  );
  expect(res.status, res.stderr || res.stdout).toBe(0);
  const out = JSON.parse(res.stdout) as {
    readonly status: string;
    readonly mode: string;
    readonly verifiedForDeployment: boolean;
    readonly hosts: ReadonlyArray<{
      readonly role: string;
      readonly launchVerification: {
        readonly ok: boolean;
        readonly priorPackageVerified: boolean;
        readonly priorPackageImmutable: boolean;
        readonly preCutDataPreserved: boolean;
        readonly attemptStatePath?: string;
        readonly activeReadyPath?: string;
        readonly timings: {
          readonly transfer: { readonly startedAt: string; readonly finishedAt: string };
          readonly downtime: { readonly startedAt: string; readonly finishedAt: string };
          readonly lastAgentRecovery: { readonly startedAt: string; readonly finishedAt: string };
        };
      };
    }>;
    readonly coordinatedRollout: {
      readonly passed: boolean;
      readonly authorizationCount: number;
      readonly nextMainRevision: string;
      readonly checkpoints: ReadonlyArray<{
        readonly kind: string;
        readonly requestedRevision?: string;
      }>;
    };
    readonly faultScenarios: {
      readonly migrationRollback: {
        readonly passed: boolean;
        readonly installation: string;
        readonly selectedRevision: string;
        readonly dirtyTrialWriteErased: boolean;
        readonly preCutDataPreserved: boolean;
        readonly priorPackageImmutable: boolean;
      };
      readonly interruptedRecovery: {
        readonly passed: boolean;
        readonly installation: string;
        readonly selectedRevision: string;
        readonly recoveryInterruptions: number;
        readonly phaseObservedDuringInterruption: string;
        readonly postConfirmationDataPreserved: boolean;
        readonly preCutDataPreserved: boolean;
        readonly firstReadyAt: string;
        readonly lastAgentRecovery: { readonly startedAt: string };
        readonly activeRetry: { readonly status: string };
      };
    };
  };

  expect(out.status).toBe("passed");
  // Executable scripts (non-ELF) remain clearly synthetic and never declare deployment readiness.
  expect(out.mode).toBe("synthetic-executable-rehearsal");
  expect(out.verifiedForDeployment).toBe(false);

  // Coordinated rollout passed all 4 checkpoints in order with pinned candidate across later main.
  expect(out.coordinatedRollout.passed).toBe(true);
  expect(out.coordinatedRollout.authorizationCount).toBe(1);
  expect(out.coordinatedRollout.nextMainRevision).toBe(laterRevision);
  expect(out.coordinatedRollout.checkpoints.map((c) => c.kind)).toEqual([
    "authorized",
    "peer-offline",
    "main-advanced",
    "peer-reconnected",
  ]);
  expect(out.coordinatedRollout.checkpoints[3]?.requestedRevision).toBe(candidateRevision);

  // Both hosts verified prior-package immutability, pre-cut data preservation, canonical launcher
  // records, and strictly non-overlapping timing intervals (P2-1).
  for (const host of out.hosts) {
    expect(host.launchVerification.ok).toBe(true);
    expect(host.launchVerification.priorPackageVerified).toBe(true);
    expect(host.launchVerification.priorPackageImmutable).toBe(true);
    expect(host.launchVerification.preCutDataPreserved).toBe(true);
    expect(host.launchVerification.attemptStatePath).toBeDefined();
    expect(host.launchVerification.activeReadyPath).toBeDefined();
    expect(Date.parse(host.launchVerification.timings.downtime.startedAt)).toBeGreaterThanOrEqual(
      Date.parse(host.launchVerification.timings.transfer.finishedAt),
    );
    expect(
      Date.parse(host.launchVerification.timings.lastAgentRecovery.startedAt),
    ).toBeGreaterThanOrEqual(Date.parse(host.launchVerification.timings.downtime.finishedAt));
  }

  // Pre-confirmation migration fault rolled back to baseline, erased dirty trial write, preserved pre-cut data.
  expect(out.faultScenarios.migrationRollback).toMatchObject({
    passed: true,
    installation: "rolled-back",
    selectedRevision: fixture.desktop.revision,
    dirtyTrialWriteErased: true,
    preCutDataPreserved: true,
    priorPackageImmutable: true,
  });

  // Post-confirmation interrupted recovery resumed candidate via `action: "recover"`, preserved
  // post-confirmation SQLite write, and preserved `firstReadyAt` as `lastAgentRecovery.startedAt`.
  expect(out.faultScenarios.interruptedRecovery).toMatchObject({
    passed: true,
    installation: "committed",
    selectedRevision: candidateRevision,
    recoveryInterruptions: 1,
    phaseObservedDuringInterruption: "recovering-inventory",
    postConfirmationDataPreserved: true,
    preCutDataPreserved: true,
    activeRetry: { status: "measured" },
  });
  expect(out.faultScenarios.interruptedRecovery.lastAgentRecovery.startedAt).toBe(
    out.faultScenarios.interruptedRecovery.firstReadyAt,
  );

  // P1-2: Child OS env had isolated HOME inside --root and ZERO leaked provider API keys or dev auth token!
  const envAudit = JSON.parse(NodeFS.readFileSync(envLeakLog, "utf8")) as {
    readonly home: string;
    readonly hasOpenAiKey: boolean;
    readonly hasAnthropicKey: boolean;
    readonly hasDevAuthToken: boolean;
  };
  expect(envAudit.home.startsWith(fixture.root)).toBe(true);
  expect(envAudit.hasOpenAiKey).toBe(false);
  expect(envAudit.hasAnthropicKey).toBe(false);
  expect(envAudit.hasDevAuthToken).toBe(false);
});

it("keeps isolated Linux desktop SingletonSocket paths within the 107-byte sun_path limit for realistic roots across both desktop scenarios", () => {
  // Exact 28-byte realistic root shape from Harden 1 (`/tmp/mesura-p6-actual.XXXXXX`).
  const realisticRoot = NodeFS.mkdtempSync("/tmp/mesura-p6-actual.");
  const realRoot = NodeFS.realpathSync(realisticRoot);
  try {
    const chromiumSuffix = NodePath.join("scoped_dirmfshwl", "SingletonSocket");
    const createdHomes: Array<string> = [];
    for (const label of ["activate-desktop", "migfail-desktop", "recint-1-desktop"]) {
      const baseDir = NodePath.join(realRoot, "desktop", "home");
      const isolated = buildIsolatedChildProcessEnv({ realRoot, baseDir, label });
      createdHomes.push(isolated.osHome);

      expect(isPathInsideDirectory(realRoot, isolated.osHome)).toBe(true);
      expect(isolated.osHome).not.toBe(realRoot);
      expect(isolated.env.TMPDIR).toBeDefined();

      const singletonSocketPath = NodePath.join(isolated.env.TMPDIR!, chromiumSuffix);
      expect(
        Buffer.byteLength(singletonSocketPath, "utf8"),
        `SingletonSocket path too long for ${label}: ${singletonSocketPath}`,
      ).toBeLessThanOrEqual(107);
    }

    // Distinct per-launch homes with safe isolated cleanup.
    expect(new Set(createdHomes).size).toBe(createdHomes.length);
    for (const home of createdHomes) {
      NodeFS.rmSync(home, { recursive: true, force: true });
      expect(NodeFS.existsSync(home)).toBe(false);
    }
    expect(NodeFS.existsSync(realRoot)).toBe(true);
  } finally {
    NodeFS.rmSync(realRoot, { recursive: true, force: true });
  }
});

it("refuses excessively long Linux isolation roots before any host mutation and keeps isolated home cleanup safe", async () => {
  const longRoot = NodeFS.mkdtempSync(
    "/tmp/mesura-phase6-excessively-long-isolation-root-exceeding-socket-limit.",
  );
  const realLongRoot = NodeFS.realpathSync(longRoot);
  try {
    const budget = validateIsolatedDesktopSocketPathBudget(realLongRoot);
    expect(budget.ok).toBe(false);
    if (!budget.ok) {
      expect(budget.refusal.reason).toBe("isolation-root-too-long-for-socket");
      expect(budget.refusal.message).toContain(String(LINUX_UNIX_SOCKET_MAX_PATH_BYTES));
      expect(budget.refusal.message).toContain("--root");
    }

    expect(() =>
      buildIsolatedChildProcessEnv({
        realRoot: realLongRoot,
        baseDir: NodePath.join(realLongRoot, "desktop", "home"),
        label: "activate-desktop",
        enforceLinuxSocketPathBudget: true,
      }),
    ).toThrow(/isolation-root-too-long-for-socket/u);
    expect(NodeFS.existsSync(NodePath.join(realLongRoot, ".h"))).toBe(false);

    // Build a valid verify-packaged plan under the overly long root and confirm refusal
    // happens before any host mutation (zero runtime/settings/fault files written).
    const vigBase = NodePath.join(realLongRoot, "vigilia", "home");
    const deskBase = NodePath.join(realLongRoot, "desktop", "home");
    writeFixtureFile(NodePath.join(vigBase, "userdata", "environment-id"), `${vigiliaId}\n`);
    writeFixtureFile(NodePath.join(deskBase, "userdata", "environment-id"), `${laptopId}\n`);
    const vigPkg = makeExecutablePhase2Package({
      root: realLongRoot,
      role: "vigilia",
      revision: candidateRevision,
      environmentId: vigiliaId,
    });
    const deskPkg = makeExecutablePhase2Package({
      root: realLongRoot,
      role: "desktop",
      revision: candidateRevision,
      environmentId: laptopId,
    });
    const planPath = NodePath.join(realLongRoot, "long-root-plan.json");
    writeFixtureJson(planPath, {
      targetRevision: candidateRevision,
      hosts: [
        {
          role: "vigilia",
          baseDir: vigBase,
          environmentId: vigiliaId,
          packageDirectory: vigPkg.packageDirectory,
        },
        {
          role: "desktop",
          baseDir: deskBase,
          environmentId: laptopId,
          packageDirectory: deskPkg.packageDirectory,
        },
      ],
    });
    const res = NodeChildProcess.spawnSync(
      process.execPath,
      [
        "mesura-channel/stable/rehearse.ts",
        "verify-packaged",
        "--plan",
        planPath,
        "--root",
        realLongRoot,
        "--revision",
        candidateRevision,
      ],
      {
        cwd: NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "../.."),
        encoding: "utf8",
        timeout: 30_000,
        killSignal: "SIGKILL",
      },
    );
    expect(res.status).toBe(1);
    const out = JSON.parse(res.stdout) as {
      readonly status: string;
      readonly reason: string;
      readonly message: string;
    };
    expect(out.status).toBe("refused");
    expect(out.reason).toBe("isolation-root-too-long-for-socket");
    expect(out.message).toContain(String(LINUX_UNIX_SOCKET_MAX_PATH_BYTES));
    expect(out.message).toContain("--root");
    expect(NodeFS.existsSync(NodePath.join(vigBase, "runtime"))).toBe(false);
    expect(NodeFS.existsSync(NodePath.join(deskBase, "runtime"))).toBe(false);
    expect(NodeFS.existsSync(NodePath.join(vigBase, "userdata", "settings.json"))).toBe(false);
    expect(NodeFS.existsSync(NodePath.join(deskBase, "userdata", "settings.json"))).toBe(false);
    expect(NodeFS.existsSync(NodePath.join(realLongRoot, ".h"))).toBe(false);
    expect(NodeFS.existsSync(NodePath.join(realLongRoot, ".packaged-faults"))).toBe(false);
  } finally {
    NodeFS.rmSync(realLongRoot, { recursive: true, force: true });
  }

  // Cleanup guard: only removes a single launch dir strictly beneath `<realRoot>/.h/`.
  const safeRoot = NodeFS.mkdtempSync("/tmp/mesura-p6-clean.");
  const realSafeRoot = NodeFS.realpathSync(safeRoot);
  try {
    const first = buildIsolatedChildProcessEnv({
      realRoot: realSafeRoot,
      baseDir: NodePath.join(realSafeRoot, "desktop", "home"),
      label: "activate-desktop",
    });
    const second = buildIsolatedChildProcessEnv({
      realRoot: realSafeRoot,
      baseDir: NodePath.join(realSafeRoot, "desktop", "home"),
      label: "migfail-desktop",
    });
    const sentinel = NodePath.join(realSafeRoot, "sentinel.txt");
    NodeFS.writeFileSync(sentinel, "keep");

    await cleanupIsolatedChildProcessHome(realSafeRoot, realSafeRoot);
    await cleanupIsolatedChildProcessHome(realSafeRoot, NodePath.join(realSafeRoot, ".h"));
    await cleanupIsolatedChildProcessHome(realSafeRoot, sentinel);
    expect(NodeFS.existsSync(sentinel)).toBe(true);
    expect(NodeFS.existsSync(first.osHome)).toBe(true);
    expect(NodeFS.existsSync(second.osHome)).toBe(true);

    await cleanupIsolatedChildProcessHome(realSafeRoot, first.osHome);
    expect(NodeFS.existsSync(first.osHome)).toBe(false);
    expect(NodeFS.existsSync(second.osHome)).toBe(true);
    expect(NodeFS.existsSync(sentinel)).toBe(true);
  } finally {
    NodeFS.rmSync(realSafeRoot, { recursive: true, force: true });
  }
});

it("rolls back real SQLite swallowed migration failures via production trial readiness in both desktop and vigilia roles and passes socket budget and report validators", () => {
  const repoRoot = NodePath.resolve(
    NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
    "../../..",
  );
  const sqliteModuleUrl = NodeURL.pathToFileURL(
    NodePath.join(repoRoot, "apps/server/src/persistence/Sqlite.ts"),
  ).href;
  const launcherClientModuleUrl = NodeURL.pathToFileURL(
    NodePath.join(repoRoot, "apps/server/src/cloud/serviceLauncherClient.ts"),
  ).href;
  const processRunnerModuleUrl = NodeURL.pathToFileURL(
    NodePath.join(repoRoot, "apps/server/src/processRunner.ts"),
  ).href;
  const serverNodeModules = NodePath.join(repoRoot, "apps/server/node_modules");
  const effectModuleUrl = NodeURL.pathToFileURL(
    NodePath.join(serverNodeModules, "effect/dist/Effect.js"),
  ).href;
  const layerModuleUrl = NodeURL.pathToFileURL(
    NodePath.join(serverNodeModules, "effect/dist/Layer.js"),
  ).href;
  const nodeServicesModuleUrl = NodeURL.pathToFileURL(
    NodePath.join(serverNodeModules, "@effect/platform-node/dist/NodeServices.js"),
  ).href;

  for (const faultRole of ["desktop", "vigilia"] as const) {
    const realisticRoot = NodeFS.mkdtempSync("/tmp/mesura-p6-actual.");
    const realRoot = NodeFS.realpathSync(realisticRoot);
    try {
      const vigBase = NodePath.join(realRoot, "vigilia", "home");
      const deskBase = NodePath.join(realRoot, "desktop", "home");
      const vigBaselineRev = "1".repeat(40);
      const deskBaselineRev = "2".repeat(40);
      const targetRev = "3".repeat(40);
      const nextMainRev = "4".repeat(40);
      const observedDesktopEnvsPath = NodePath.join(realRoot, "observed-desktop-envs.ndjson");

      writeFixtureFile(NodePath.join(vigBase, "userdata", "environment-id"), `${vigiliaId}\n`);
      writeFixtureFile(NodePath.join(deskBase, "userdata", "environment-id"), `${laptopId}\n`);

      const makeProductionTrialFixture = (role: "vigilia" | "desktop", revision: string) => {
        const packageDirectory = NodePath.join(realRoot, "pkgs", role, revision);
        const entrypoint = role === "vigilia" ? "t3" : "Mesura.AppImage";
        const artifactKind = role === "vigilia" ? "server-runtime" : "linux-appimage";
        // Trial mode runs the REAL SqlitePersistence.layerFromPath + REAL ServiceLauncherClient.make + prepareTrial.
        // It does NOT check `mesura_rehearsal_migration_fault`, proving production SQLite migration verification catches the swallowed trigger abort.
        const body = `#!/usr/bin/env node
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { readLinuxProcessStartTime } = require(${JSON.stringify(INSTALLER_HELPER_PATH)});

const role = ${JSON.stringify(role)};
const revision = ${JSON.stringify(revision)};
if (role === "desktop") {
  fs.appendFileSync(
    ${JSON.stringify(observedDesktopEnvsPath)},
    JSON.stringify({
      mode: process.env.MESURA_STABLE_UPDATE_TRIAL_CONTEXT ? "trial" : "active",
      tmpdir: process.env.TMPDIR ?? null,
      xdgRuntimeDir: process.env.XDG_RUNTIME_DIR ?? null,
      home: process.env.HOME ?? null,
    }) + "\\n",
  );
}

const trialRaw = process.env.MESURA_STABLE_UPDATE_TRIAL_CONTEXT;
if (trialRaw) {
  (async () => {
    const ctx = JSON.parse(trialRaw);
    const dbPath = path.join(ctx.baseDir, "userdata", "statev2.sqlite");
    const Effect = await import(${JSON.stringify(effectModuleUrl)});
    const Layer = await import(${JSON.stringify(layerModuleUrl)});
    const NodeServices = await import(${JSON.stringify(nodeServicesModuleUrl)});
    const SqlitePersistence = await import(${JSON.stringify(sqliteModuleUrl)});
    const ServiceLauncherClient = await import(${JSON.stringify(launcherClientModuleUrl)});
    const ProcessRunner = await import(${JSON.stringify(processRunnerModuleUrl)});

    let stopRequested = false;
    process.on("message", (msg) => {
      if (msg && typeof msg === "object" && msg.type === "stop") {
        stopRequested = true;
      }
    });

    const baseLayer = ProcessRunner.layer.pipe(Layer.provideMerge(NodeServices.layer));
    const program = Effect.scoped(
      Effect.gen(function* () {
        const client = yield* ServiceLauncherClient.make({ currentVersion: "0.1.15" });
        yield* client.prepareTrial({ baseDir: ctx.baseDir, dbPath });
      }).pipe(
        Effect.provide(
          SqlitePersistence.layerFromPath(dbPath).pipe(Layer.provideMerge(baseLayer)),
        ),
      ),
    );
    try {
      await Effect.runPromise(program);
      process.exit(0);
    } catch (cause) {
      if (stopRequested) {
        process.exit(0);
      }
      process.stderr.write(String(cause) + "\\n");
      process.exit(1);
    }
  })();
} else if (process.env.MESURA_STABLE_UPDATE_ACTIVE_CONTEXT) {
  const ctx = JSON.parse(process.env.MESURA_STABLE_UPDATE_ACTIVE_CONTEXT);
  const stateDir = path.join(ctx.baseDir, "userdata");
  const dbPath = path.join(stateDir, "statev2.sqlite");
  const envId = fs.readFileSync(path.join(stateDir, "environment-id"), "utf8").trim();
  const token = crypto.randomBytes(12).toString("hex");
  const startTime = readLinuxProcessStartTime(process.pid);
  const server = http.createServer((req, res) => {
    if (req.url === "/.well-known/t3/environment") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ environmentId: envId, revision }));
      return;
    }
    if (req.headers["x-mesura-stable-update-token"] !== token) {
      res.writeHead(403);
      res.end();
      return;
    }
    if (req.url === "/_mesura/stable-update/status") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, revision, baseDir: ctx.baseDir, stateDir, pid: process.pid, startTime, environmentId: envId }));
      return;
    }
    let raw = "";
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => {
      if (req.url === "/_mesura/stable-update/recover") {
        const parsed = raw ? JSON.parse(raw) : {};
        const db = new DatabaseSync(dbPath);
        try {
          db.prepare("UPDATE mesura_stable_update_attempts SET status = 'recovering' WHERE environment_id = ? AND update_id = ? AND status = 'cut'").run(envId, parsed.updateId);
          db.prepare("UPDATE mesura_stable_update_turns SET outcome = 'resumed', continuation_run_id = 'cont-' || original_run_id WHERE environment_id = ? AND update_id = ? AND outcome = 'pending'").run(envId, parsed.updateId);
          const attempt = db.prepare("SELECT status, package_id FROM mesura_stable_update_attempts WHERE environment_id = ? AND update_id = ?").get(envId, parsed.updateId);
          const turns = db.prepare("SELECT thread_id, original_run_id, continuation_run_id, outcome FROM mesura_stable_update_turns WHERE environment_id = ? AND update_id = ?").all(envId, parsed.updateId);
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            recovered: true,
            present: attempt !== undefined,
            environmentId: envId,
            updateId: parsed.updateId,
            revision,
            inventory: attempt === undefined ? undefined : {
              environmentId: envId,
              updateId: parsed.updateId,
              packageId: attempt.package_id,
              status: attempt.status,
              blockers: [],
              turns: turns.map((t) => ({ threadId: t.thread_id, originalRunId: t.original_run_id, continuationRunId: t.continuation_run_id, outcome: t.outcome })),
            },
          }));
        } finally {
          db.close();
        }
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  server.listen(0, "127.0.0.1", () => {
    const addr = server.address();
    const origin = "http://127.0.0.1:" + addr.port;
    fs.writeFileSync(
      ctx.readyFile,
      JSON.stringify({
        type: "active-ready",
        attemptId: ctx.attemptId,
        revision,
        role: ctx.role,
        baseDir: ctx.baseDir,
        stateDir,
        nonce: ctx.nonce,
        pid: process.pid,
        startTime,
        environmentId: envId,
        origin,
        controlToken: token,
      }),
    );
  });
  process.on("SIGTERM", () => server.close(() => process.exit(0)));
  setTimeout(() => server.close(() => process.exit(0)), 45000);
} else {
  process.exit(0);
}
`;
        const entryPath = NodePath.join(packageDirectory, entrypoint);
        writeFixtureFile(entryPath, body, 0o700);
        const sha256 = NodeCrypto.createHash("sha256").update(body).digest("hex");
        writeFixtureJson(NodePath.join(packageDirectory, "manifest.json"), {
          product: "mesura-code",
          channel: "stable",
          revision,
          platform: "linux",
          arch: "x64",
          role,
          artifactKind,
          entrypoint,
          sha256,
        });
        return { packageDirectory };
      };

      const vigBaseline = makeProductionTrialFixture("vigilia", vigBaselineRev);
      const deskBaseline = makeProductionTrialFixture("desktop", deskBaselineRev);
      const vigCandidate = makeProductionTrialFixture("vigilia", targetRev);
      const deskCandidate = makeProductionTrialFixture("desktop", targetRev);

      const planFinishedAt = DateTime.nowUnsafe();
      const planStartedAt = DateTime.subtract(planFinishedAt, { seconds: 1 });
      const planPath = NodePath.join(realRoot, "plan.json");
      writeFixtureJson(planPath, {
        targetRevision: targetRev,
        seedIsolatedTurn: true,
        preparation: {
          status: "measured",
          source: "test-real-sqlite-trial",
          startedAt: DateTime.formatIso(planStartedAt),
          finishedAt: DateTime.formatIso(planFinishedAt),
          durationMs: 1000,
        },
        nextMain: { revision: nextMainRev },
        migrationFailureOn: faultRole,
        interruptRecoveryOn: faultRole === "desktop" ? "vigilia" : "desktop",
        hosts: [
          {
            role: "vigilia",
            baseDir: vigBase,
            environmentId: vigiliaId,
            baselinePackageDirectory: vigBaseline.packageDirectory,
            packageDirectory: vigCandidate.packageDirectory,
          },
          {
            role: "desktop",
            baseDir: deskBase,
            environmentId: laptopId,
            baselinePackageDirectory: deskBaseline.packageDirectory,
            packageDirectory: deskCandidate.packageDirectory,
          },
        ],
      });

      const res = NodeChildProcess.spawnSync(
        process.execPath,
        [
          "mesura-channel/stable/rehearse.ts",
          "verify-packaged",
          "--plan",
          planPath,
          "--root",
          realRoot,
          "--revision",
          targetRev,
        ],
        {
          cwd: NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "../.."),
          encoding: "utf8",
          timeout: 90_000,
          killSignal: "SIGKILL",
        },
      );
      expect(res.status, `role=${faultRole}\nstderr=${res.stderr}\nstdout=${res.stdout}`).toBe(0);
      const out = JSON.parse(res.stdout) as {
        readonly status: string;
        readonly buildIdentity?: Record<string, unknown>;
        readonly hosts: ReadonlyArray<Record<string, unknown>>;
        readonly faultScenarios: {
          readonly migrationRollback: {
            readonly passed: boolean;
            readonly role: string;
            readonly baseDir: string;
            readonly attemptId: string;
            readonly baselineRevision: string;
            readonly candidateRevision: string;
            readonly installation: string;
            readonly selectedRevision: string;
            readonly currentLinkMatchesBaseline: boolean;
            readonly activeReadyVerified: boolean;
            readonly dirtyTrialWriteErased: boolean;
            readonly preCutDataPreserved: boolean;
            readonly priorPackageImmutable: boolean;
            readonly attemptStatePath: string;
            readonly activeReadyPath: string;
            readonly durableReceiptPath: string;
          };
        };
      };

      const mig = out.faultScenarios.migrationRollback;
      const expectedBaseline = faultRole === "desktop" ? deskBaselineRev : vigBaselineRev;
      expect(out.status).toBe("passed");
      expect(mig).toMatchObject({
        passed: true,
        role: faultRole,
        installation: "rolled-back",
        baselineRevision: expectedBaseline,
        candidateRevision: targetRev,
        selectedRevision: expectedBaseline,
        currentLinkMatchesBaseline: true,
        activeReadyVerified: true,
        dirtyTrialWriteErased: true,
        preCutDataPreserved: true,
        priorPackageImmutable: true,
      });

      // Confirm real SQLite database on disk restored pre-cut state with no leftover fault trigger/table.
      const faultDbPath = NodePath.join(mig.baseDir, "userdata", "statev2.sqlite");
      const db = new NodeSqlite.DatabaseSync(faultDbPath, { readOnly: true });
      try {
        const faultObjects = db
          .prepare(
            "SELECT name FROM sqlite_master WHERE name IN ('mesura_rehearsal_migration_fault', 'mesura_rehearsal_fail_migration')",
          )
          .all();
        expect(faultObjects).toEqual([]);
        const headRow = db
          .prepare("SELECT MAX(migration_id) AS head FROM effect_sql_migrations")
          .get() as { readonly head: number };
        expect(headRow.head).toBeGreaterThanOrEqual(135);
      } finally {
        db.close();
      }

      // Verify canonical durable records on disk agree with the reported rolled-back attempt.
      const stateJson = JSON.parse(NodeFS.readFileSync(mig.attemptStatePath, "utf8")) as Record<
        string,
        unknown
      >;
      const readyJson = JSON.parse(NodeFS.readFileSync(mig.activeReadyPath, "utf8")) as Record<
        string,
        unknown
      >;
      const receiptJson = JSON.parse(NodeFS.readFileSync(mig.durableReceiptPath, "utf8")) as Record<
        string,
        unknown
      >;
      expect(stateJson).toMatchObject({
        attemptId: mig.attemptId,
        role: faultRole,
        phase: "rolled-back",
        previousRevision: expectedBaseline,
        targetRevision: targetRev,
      });
      expect(readyJson).toMatchObject({
        type: "active-ready",
        attemptId: mig.attemptId,
        role: faultRole,
        revision: expectedBaseline,
      });
      expect(receiptJson).toMatchObject({
        version: 1,
        attemptId: mig.attemptId,
        role: faultRole,
        installation: "rolled-back",
        installedRevision: expectedBaseline,
        activePid: readyJson.pid,
        activeStartTime: readyJson.startTime,
      });

      // Exercise `evaluatePackagedEvidence` and on-disk fault record validation against the real
      // rolled-back attempt records while keeping synthetic primary receipts marked for the check.
      const hostsList = out.hosts;
      for (const h of hostsList) {
        const lv = h.launchVerification as { readonly durableReceiptPath?: string };
        if (lv.durableReceiptPath !== undefined && NodeFS.existsSync(lv.durableReceiptPath)) {
          const parsedReceipt = JSON.parse(
            NodeFS.readFileSync(lv.durableReceiptPath, "utf8"),
          ) as Record<string, unknown>;
          NodeFS.writeFileSync(
            lv.durableReceiptPath,
            `${JSON.stringify({ ...parsedReceipt, isRealPackagedBinary: true }, null, 2)}\n`,
          );
        }
      }
      const evaluated = evaluatePackagedEvidence(
        {
          ...out,
          synthetic: false,
          mode: "packaged-real",
          runKind: "packaged-real",
          verifiedForDeployment: true,
          buildIdentity: {
            ...out.buildIdentity,
            version: 1,
            revision: targetRev,
            sourceIdentity: {
              repoRoot,
              headCommitSha: targetRev,
              headTreeSha: targetRev,
              workingTreeSha: targetRev,
              dirty: false,
              expectedRevision: targetRev,
              matched: true,
              matchedBy: "clean-head-commit",
            },
            webAssets: {
              directory: NodePath.join(realRoot, "web"),
              bundleSha256: "a".repeat(64),
              indexHtmlSha256: "b".repeat(64),
              bundleFileCount: 1,
              indexHtmlMtimeMs: 1,
            },
          },
          hosts: hostsList.map((h) => ({
            ...h,
            classifiedAs: "real-packaged-artifact",
            fileInspection: {
              ...(h.fileInspection as Record<string, unknown>),
              isElfBinary: true,
              isRealPackagedBinary: true,
              priorIsRealPackagedBinary: true,
            },
          })),
        },
        targetRev,
        { realRoot },
      );
      expect(evaluated.status, `evaluated=${JSON.stringify(evaluated)}`).toBe("passed");

      // Confirm every desktop child launch under the realistic 28-byte root kept BOTH Chromium's
      // SingletonSocket path and Desktop's runtime socket path within 107 bytes, and cleaned up.
      const desktopEnvLines = NodeFS.readFileSync(observedDesktopEnvsPath, "utf8")
        .trim()
        .split("\n")
        .map(
          (line) =>
            JSON.parse(line) as {
              readonly mode: string;
              readonly tmpdir: string;
              readonly xdgRuntimeDir: string;
              readonly home: string;
            },
        );
      expect(desktopEnvLines.length).toBeGreaterThanOrEqual(4);
      for (const entry of desktopEnvLines) {
        expect(isPathInsideDirectory(realRoot, entry.home)).toBe(true);
        const chromiumPath = `${entry.tmpdir}${CHROMIUM_SINGLETON_SOCKET_SUFFIX.replace("XXXXXX", "mfshwl")}`;
        const runtimePath = `${entry.xdgRuntimeDir}${DESKTOP_RUNTIME_SOCKET_SUFFIX}`;
        expect(
          Buffer.byteLength(chromiumPath, "utf8"),
          `Chromium path too long: ${chromiumPath}`,
        ).toBeLessThanOrEqual(LINUX_UNIX_SOCKET_MAX_PATH_BYTES);
        expect(
          Buffer.byteLength(runtimePath, "utf8"),
          `Runtime socket path too long: ${runtimePath}`,
        ).toBeLessThanOrEqual(LINUX_UNIX_SOCKET_MAX_PATH_BYTES);
        expect(NodeFS.existsSync(entry.home)).toBe(false);
      }
    } finally {
      NodeFS.rmSync(realRoot, { recursive: true, force: true });
    }
  }
});
