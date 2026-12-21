// oxlint-disable effecttsgo/node-builtin-import -- Phase 6 negative and launch-behavior tests invoke standalone CLIs and launchers directly.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { expect, it } from "vite-plus/test";

import { resolveVigiliaStableActiveSpawn } from "../../../apps/server/src/stableUpdates/activation.ts";
import {
  stageVerifiedPackage,
  stableUpdatePaths,
  switchCurrentRevisionLink,
  trustedCoordinatorBindingPath,
  verifyStablePackage,
  writeSelectedRevisionFile,
} from "../../../packages/shared/src/stableUpdateInstaller.ts";
import { LAPTOP_STABLE_LAUNCHER } from "../config.ts";
import {
  candidateRevision,
  laptopId,
  laterRevision,
  makeRehearsalFixture,
  pairingSessionId,
  readSuccessfulOutput,
  temporaryRehearsalRoot,
  trustedSource,
  vigiliaId,
  writeFixtureFile,
  writeFixtureJson,
} from "./rehearsal.testkit.ts";

const INSTALL_CLI = NodeURL.fileURLToPath(new URL("./install.ts", import.meta.url));
const REHEARSE_CLI = NodeURL.fileURLToPath(new URL("./rehearse.ts", import.meta.url));

function makeEchoPackage(root: string, role: "vigilia" | "desktop", revision: string) {
  const packageDirectory = NodePath.join(root, "echo-packages", role, revision);
  const entrypoint = "runtime-echo";
  const body = `#!/bin/sh\necho "launched:${role}:${revision}:$*"\n`;
  writeFixtureFile(NodePath.join(packageDirectory, entrypoint), body, 0o700);
  writeFixtureJson(NodePath.join(packageDirectory, "manifest.json"), {
    product: "mesura-code",
    channel: "stable",
    revision,
    platform: "linux",
    arch: "x64",
    role,
    entrypoint,
    sha256: NodeCrypto.createHash("sha256").update(body).digest("hex"),
  });
  return packageDirectory;
}

function seedBinding(stateDir: string) {
  return writeFixtureJson(trustedCoordinatorBindingPath(stateDir), {
    version: 1,
    coordinatorEnvironmentId: vigiliaId,
    sessionId: pairingSessionId,
    maintenanceAuthorized: true,
  });
}

it("stable Phase 6 installed launchers execute the exact selected revision across initial install, upgrade, rollback, and spaces in paths", async () => {
  using parent = temporaryRehearsalRoot();
  const spacedParent = NodePath.join(parent.path, "isolated with spaces");
  NodeFS.mkdirSync(spacedParent, { recursive: true });
  const fixture = makeRehearsalFixture(spacedParent);
  seedBinding(fixture.desktop.stateDir);

  const vigiliaPkgA = makeEchoPackage(fixture.root, "vigilia", fixture.vigilia.revision);
  const vigiliaPkgB = makeEchoPackage(fixture.root, "vigilia", candidateRevision);
  const desktopPkgA = makeEchoPackage(fixture.root, "desktop", fixture.desktop.revision);
  const desktopPkgB = makeEchoPackage(fixture.root, "desktop", candidateRevision);

  const planFile = writeFixtureJson(NodePath.join(fixture.root, "install-plan.json"), {
    hosts: [
      {
        role: "vigilia",
        environmentId: vigiliaId,
        userHome: fixture.vigilia.userHome,
        baseDir: fixture.vigilia.baseDir,
        packageDirectory: vigiliaPkgA,
      },
      {
        role: "desktop",
        environmentId: laptopId,
        userHome: fixture.desktop.userHome,
        baseDir: fixture.desktop.baseDir,
        packageDirectory: desktopPkgA,
      },
    ],
    coordinator: {
      environmentId: vigiliaId,
      laptopEnvironmentId: laptopId,
      sourceCheckout: fixture.sourceCheckout,
      trustedSource,
    },
  });
  readSuccessfulOutput(fixture.run("install", ["--plan", planFile]));

  // Verify Vigilia launcher resolution and actual execution of the selected revision bytes.
  const vigiliaSpawnA = await resolveVigiliaStableActiveSpawn(fixture.vigilia.baseDir);
  expect(vigiliaSpawnA?.revision).toBe(fixture.vigilia.revision);
  const runVigiliaA = NodeChildProcess.spawnSync(vigiliaSpawnA!.command, ["arg-1"], {
    encoding: "utf8",
    timeout: 5_000,
  });
  expect(runVigiliaA.status, runVigiliaA.stderr).toBe(0);
  expect(runVigiliaA.stdout.trim()).toBe(`launched:vigilia:${fixture.vigilia.revision}:arg-1`);

  // Verify Desktop launcher executes Revision A directly under minimal PATH (no coreutils needed).
  const desktopLauncher = NodePath.join(fixture.desktop.userHome, LAPTOP_STABLE_LAUNCHER);
  const runDesktop = (arg: string) =>
    NodeChildProcess.spawnSync(desktopLauncher, [arg], {
      env: { PATH: NodePath.join(fixture.root, "bin") },
      encoding: "utf8",
      timeout: 5_000,
    });
  const desktopRunA = runDesktop("boot-a");
  expect(desktopRunA.status, desktopRunA.stderr).toBe(0);
  expect(desktopRunA.stdout.trim()).toBe(`launched:desktop:${fixture.desktop.revision}:boot-a`);

  // Upgrade both hosts via verified staging + current symlink switch, then verify executed bytes.
  const verifiedVigB = await verifyStablePackage({
    packageDirectory: vigiliaPkgB,
    role: "vigilia",
    platform: "linux",
    arch: "x64",
  });
  const verifiedDeskB = await verifyStablePackage({
    packageDirectory: desktopPkgB,
    role: "desktop",
    platform: "linux",
    arch: "x64",
  });
  expect(verifiedVigB.ok && verifiedDeskB.ok).toBe(true);
  if (!verifiedVigB.ok || !verifiedDeskB.ok) return;

  const stagedVigB = await stageVerifiedPackage(fixture.vigilia.baseDir, verifiedVigB.pkg);
  await switchCurrentRevisionLink(
    fixture.vigilia.baseDir,
    candidateRevision,
    stagedVigB.revisionDir,
  );
  await writeSelectedRevisionFile(fixture.vigilia.baseDir, candidateRevision);

  const stagedDeskB = await stageVerifiedPackage(fixture.desktop.baseDir, verifiedDeskB.pkg);
  await switchCurrentRevisionLink(
    fixture.desktop.baseDir,
    candidateRevision,
    stagedDeskB.revisionDir,
  );
  await writeSelectedRevisionFile(fixture.desktop.baseDir, candidateRevision);

  const desktopRunB = runDesktop("boot-b");
  expect(desktopRunB.status, desktopRunB.stderr).toBe(0);
  expect(desktopRunB.stdout.trim()).toBe(`launched:desktop:${candidateRevision}:boot-b`);

  const vigiliaSpawnB = await resolveVigiliaStableActiveSpawn(fixture.vigilia.baseDir);
  expect(vigiliaSpawnB?.revision).toBe(candidateRevision);
  const runVigiliaB = NodeChildProcess.spawnSync(vigiliaSpawnB!.command, ["arg-2"], {
    encoding: "utf8",
    timeout: 5_000,
  });
  expect(runVigiliaB.stdout.trim()).toBe(`launched:vigilia:${candidateRevision}:arg-2`);

  // Roll back desktop to Revision A and verify the unchanged launcher runs Revision A again.
  const desktopPaths = stableUpdatePaths(fixture.desktop.baseDir);
  await switchCurrentRevisionLink(
    fixture.desktop.baseDir,
    fixture.desktop.revision,
    desktopPaths.revisionDir(fixture.desktop.revision),
  );
  await writeSelectedRevisionFile(fixture.desktop.baseDir, fixture.desktop.revision);
  const desktopRollback = runDesktop("after-rollback");
  expect(desktopRollback.status, desktopRollback.stderr).toBe(0);
  expect(desktopRollback.stdout.trim()).toBe(
    `launched:desktop:${fixture.desktop.revision}:after-rollback`,
  );
});

it("stable Phase 6 refuses tampered packages, live homes, protected channels, and unverifiable provider evidence", () => {
  using parent = temporaryRehearsalRoot();
  const fixture = makeRehearsalFixture(parent.path);
  seedBinding(fixture.desktop.stateDir);

  // 1. Refuse live user home as --root.
  const liveHomeRefusal = NodeChildProcess.spawnSync(
    process.execPath,
    [
      INSTALL_CLI,
      "--root",
      NodeOS.userInfo().homedir,
      "--plan",
      NodePath.join(fixture.root, "p.json"),
    ],
    { encoding: "utf8", timeout: 5_000 },
  );
  expect(liveHomeRefusal.status).toBe(1);
  expect(JSON.parse(liveHomeRefusal.stdout)).toMatchObject({
    status: "refused",
    reason: "live-root-refused",
  });

  // 2. Refuse protected channel path inside isolation root.
  const protectedChannelPlan = writeFixtureJson(NodePath.join(fixture.root, "dev-target.json"), {
    hosts: [
      {
        role: "vigilia",
        environmentId: vigiliaId,
        userHome: fixture.vigilia.userHome,
        baseDir: NodePath.join(fixture.vigilia.userHome, ".mesura-code-channel-dev"),
        packageDirectory: fixture.vigilia.packageDirectory,
      },
      {
        role: "desktop",
        environmentId: laptopId,
        userHome: fixture.desktop.userHome,
        baseDir: fixture.desktop.baseDir,
        packageDirectory: fixture.desktop.packageDirectory,
      },
    ],
    coordinator: {
      environmentId: vigiliaId,
      laptopEnvironmentId: laptopId,
      sourceCheckout: fixture.sourceCheckout,
      trustedSource,
    },
  });
  const devRefusal = fixture.run("install", ["--plan", protectedChannelPlan]);
  expect(devRefusal.status).toBe(1);
  expect(JSON.parse(devRefusal.stdout)).toMatchObject({
    status: "refused",
    reason: "protected-channel-path",
  });

  // 3. Refuse tampered package bytes during install.
  const tamperedPkg = makeEchoPackage(fixture.root, "desktop", candidateRevision);
  NodeFS.appendFileSync(NodePath.join(tamperedPkg, "runtime-echo"), "# tampered\n");
  const tamperedPlan = writeFixtureJson(NodePath.join(fixture.root, "tampered.json"), {
    hosts: [
      {
        role: "vigilia",
        environmentId: vigiliaId,
        userHome: fixture.vigilia.userHome,
        baseDir: fixture.vigilia.baseDir,
        packageDirectory: fixture.vigilia.packageDirectory,
      },
      {
        role: "desktop",
        environmentId: laptopId,
        userHome: fixture.desktop.userHome,
        baseDir: fixture.desktop.baseDir,
        packageDirectory: tamperedPkg,
      },
    ],
    coordinator: {
      environmentId: vigiliaId,
      laptopEnvironmentId: laptopId,
      sourceCheckout: fixture.sourceCheckout,
      trustedSource,
    },
  });
  const tamperRefusal = fixture.run("install", ["--plan", tamperedPlan]);
  expect(tamperRefusal.status).toBe(1);
  expect(JSON.parse(tamperRefusal.stdout)).toMatchObject({
    status: "refused",
    reason: "package-integrity",
  });
});

it("stable Phase 6 rehearsal fails closed on unverifiable provider evidence, wrong stop/recover identities, and unsafe probe flags", () => {
  using parent = temporaryRehearsalRoot();
  const fixture = makeRehearsalFixture(parent.path);

  // 4. Verify forged / unverifiable / stale provider evidence and mismatched stop/recover identities fail closed.
  const scenarioPath = writeFixtureJson(NodePath.join(fixture.root, "scenario.json"), {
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
      parent: { threadId: "neg-parent", originalRunId: "neg-parent-orig" },
      delegation: {
        parentThreadId: "neg-parent",
        threadId: "neg-child",
        originalRunId: "neg-child-orig",
      },
      queuedMessageId: "neg-queued",
      confirmedWriteId: "neg-write",
    },
  });
  const runReport = readSuccessfulOutput(
    fixture.run("rehearse", ["run", "--scenario", scenarioPath]),
  ) as {
    readonly updateId: string;
    readonly checkpoints: ReadonlyArray<{ readonly observedAt: string }>;
  };
  const observedTimestamp = runReport.checkpoints[0]!.observedAt;

  // Caller-supplied `ready: true` and bare `{ status: "passed" }` must NEVER declare readiness.
  const forgedEvidence = writeFixtureJson(NodePath.join(fixture.root, "forged-evidence.json"), {
    ready: true,
    codex: { status: "passed" },
    claude: { status: "passed" },
  });
  const forgedReport = readSuccessfulOutput(
    fixture.run("rehearse", ["report", "--provider-evidence", forgedEvidence]),
  );
  expect(forgedReport).toMatchObject({
    deployment: {
      ready: false,
      providers: {
        codex: { status: "synthetic-only", reason: "provider-evidence-not-real-provider" },
        claude: { status: "synthetic-only", reason: "provider-evidence-not-real-provider" },
      },
    },
  });

  // Real-provider claim without verifiable checks fails closed as inconclusive.
  const incompleteEvidence = writeFixtureJson(
    NodePath.join(fixture.root, "incomplete-evidence.json"),
    {
      codex: {
        status: "passed",
        mode: "real-provider",
        synthetic: false,
        revision: candidateRevision,
        observedAt: observedTimestamp,
        isolatedProjectDir: NodePath.join(fixture.root, "probe-codex"),
      },
    },
  );
  expect(
    readSuccessfulOutput(
      fixture.run("rehearse", ["report", "--provider-evidence", incompleteEvidence]),
    ),
  ).toMatchObject({
    deployment: {
      ready: false,
      providers: {
        codex: { status: "inconclusive", reason: "unverifiable-provider-evidence" },
      },
    },
  });

  // Stale revision in real-provider payload fails closed.
  const staleEvidence = writeFixtureJson(NodePath.join(fixture.root, "stale-evidence.json"), {
    codex: {
      status: "passed",
      mode: "real-provider",
      synthetic: false,
      revision: laterRevision,
      observedAt: observedTimestamp,
      isolatedProjectDir: NodePath.join(fixture.root, "probe-codex"),
    },
  });
  expect(
    readSuccessfulOutput(fixture.run("rehearse", ["report", "--provider-evidence", staleEvidence])),
  ).toMatchObject({
    deployment: {
      ready: false,
      providers: {
        codex: { status: "inconclusive", reason: "stale-provider-evidence-revision-mismatch" },
      },
    },
  });

  // Stop/recover reject wrong updateId and wrong host identity.
  const badStop = fixture.run("rehearse", ["stop", "--update-id", "wrong-update-id"]);
  expect(badStop.status).toBe(1);
  expect(JSON.parse(badStop.stdout)).toMatchObject({
    status: "refused",
    reason: "update-id-mismatch",
  });

  const badRecover = fixture.run("rehearse", [
    "recover",
    "--update-id",
    runReport.updateId,
    "--host",
    "unknown-host-id",
  ]);
  expect(badRecover.status).toBe(1);
  expect(JSON.parse(badRecover.stdout)).toMatchObject({
    status: "refused",
    reason: "unknown-host",
  });

  // verify-packaged separates file inspection from launch verification and never claims packaged-real for fixture stubs.
  const packagedPlan = writeFixtureJson(NodePath.join(fixture.root, "packaged-plan.json"), {
    targetRevision: candidateRevision,
    hosts: [
      {
        role: "vigilia",
        environmentId: vigiliaId,
        baseDir: fixture.vigilia.baseDir,
        packageDirectory: fixture.packageSet(candidateRevision).vigilia,
      },
      {
        role: "desktop",
        environmentId: laptopId,
        baseDir: fixture.desktop.baseDir,
        packageDirectory: fixture.packageSet(candidateRevision).desktop,
      },
    ],
  });
  expect(
    readSuccessfulOutput(
      fixture.run("rehearse", ["verify-packaged", "--plan", packagedPlan, "--inspect-only"]),
    ),
  ).toMatchObject({
    status: "ok",
    mode: "file-inspection-only",
    runKind: "file-inspection-only",
    verifiedForDeployment: false,
  });

  // probe-providers refuses under test/CI or without explicit opt-in.
  const probeRefusal = NodeChildProcess.spawnSync(
    process.execPath,
    [
      REHEARSE_CLI,
      "probe-providers",
      "--root",
      fixture.root,
      "--provider",
      "both",
      "--revision",
      candidateRevision,
    ],
    { encoding: "utf8", timeout: 5_000 },
  );
  expect(probeRefusal.status).toBe(1);
  expect(JSON.parse(probeRefusal.stdout)).toMatchObject({ status: "refused" });

  // The CLI checks index.html before the origin. A clean checkout has no web build.
  const webDist = NodePath.join(fixture.root, "dist");
  writeFixtureFile(NodePath.join(webDist, "index.html"), "<!doctype html>\n");
  const nonLoopback = fixture.run("rehearse", [
    "browser-reload",
    "--web-dist",
    webDist,
    "--backend-origin",
    "https://example.invalid",
    "--revision",
    candidateRevision,
  ]);
  expect(nonLoopback.status).toBe(1);
  expect(JSON.parse(nonLoopback.stdout)).toMatchObject({
    status: "refused",
    reason: "non-loopback-origin-refused",
  });
});

it("P1-3: bootstrap refuses conflicting managed revision after upgrade and preserves both hosts untouched", async () => {
  using parent = temporaryRehearsalRoot();
  const fixture = makeRehearsalFixture(parent.path);
  seedBinding(fixture.desktop.stateDir);

  const vigPkgA = makeEchoPackage(fixture.root, "vigilia", fixture.vigilia.revision);
  const vigPkgB = makeEchoPackage(fixture.root, "vigilia", candidateRevision);
  const deskPkgA = makeEchoPackage(fixture.root, "desktop", fixture.desktop.revision);

  const planFile = writeFixtureJson(NodePath.join(fixture.root, "install-plan-a.json"), {
    hosts: [
      {
        role: "vigilia",
        environmentId: vigiliaId,
        userHome: fixture.vigilia.userHome,
        baseDir: fixture.vigilia.baseDir,
        packageDirectory: vigPkgA,
      },
      {
        role: "desktop",
        environmentId: laptopId,
        userHome: fixture.desktop.userHome,
        baseDir: fixture.desktop.baseDir,
        packageDirectory: deskPkgA,
      },
    ],
    coordinator: {
      environmentId: vigiliaId,
      laptopEnvironmentId: laptopId,
      sourceCheckout: fixture.sourceCheckout,
      trustedSource,
    },
  });
  readSuccessfulOutput(fixture.run("install", ["--plan", planFile]));

  // Simulate Vigilia advancing to candidateRevision after initial bootstrap.
  const verifiedVigB = await verifyStablePackage({
    packageDirectory: vigPkgB,
    role: "vigilia",
    platform: "linux",
    arch: "x64",
  });
  expect(verifiedVigB.ok).toBe(true);
  if (!verifiedVigB.ok) return;
  const stagedVigB = await stageVerifiedPackage(fixture.vigilia.baseDir, verifiedVigB.pkg);
  await switchCurrentRevisionLink(
    fixture.vigilia.baseDir,
    candidateRevision,
    stagedVigB.revisionDir,
  );
  await writeSelectedRevisionFile(fixture.vigilia.baseDir, candidateRevision);
  const vigPaths = stableUpdatePaths(fixture.vigilia.baseDir);
  const activeRuntimeBefore = JSON.parse(
    NodeFS.readFileSync(vigPaths.activeRuntimeFile, "utf8"),
  ) as Record<string, unknown>;
  NodeFS.writeFileSync(
    vigPaths.activeRuntimeFile,
    `${JSON.stringify({ ...activeRuntimeBefore, revision: candidateRevision, revisionDir: stagedVigB.revisionDir, entrypointPath: stagedVigB.entrypointPath, command: stagedVigB.entrypointPath, sha256: verifiedVigB.pkg.sha256 }, null, 2)}\n`,
  );

  // Re-running the original Rev A install plan MUST refuse before mutating EITHER host.
  const desktopLauncher = NodePath.join(fixture.desktop.userHome, LAPTOP_STABLE_LAUNCHER);
  const desktopLauncherBefore = NodeFS.readFileSync(desktopLauncher, "utf8");
  const repeatAfterUpgrade = fixture.run("install", ["--plan", planFile]);
  expect(repeatAfterUpgrade.status).toBe(1);
  expect(JSON.parse(repeatAfterUpgrade.stdout)).toMatchObject({
    status: "refused",
    reason: "conflicting-managed-revision",
  });
  expect(NodeFS.readFileSync(vigPaths.selectedRevisionFile, "utf8").trim()).toBe(candidateRevision);
  expect(NodeFS.realpathSync(vigPaths.currentLink)).toBe(stagedVigB.revisionDir);
  expect(NodeFS.readFileSync(desktopLauncher, "utf8")).toBe(desktopLauncherBefore);
});

it("P1-1: derived symlink escape in userdata and tampered journal paths on stop/recover are refused before any write", () => {
  using parent = temporaryRehearsalRoot();
  const fixture = makeRehearsalFixture(parent.path);
  seedBinding(fixture.desktop.stateDir);

  const outsideDir = NodePath.join(parent.path, "outside-escape");
  NodeFS.mkdirSync(outsideDir, { recursive: true });
  const outsideSentinel = NodePath.join(outsideDir, "sentinel.txt");
  NodeFS.writeFileSync(outsideSentinel, "protected\n");

  // 1. Replace vigilia userdata with a symlink escaping --root -> install.ts refuses cleanly.
  const escapedVigBase = NodePath.join(fixture.root, "escaped-vigilia");
  NodeFS.mkdirSync(escapedVigBase, { recursive: true });
  NodeFS.symlinkSync(outsideDir, NodePath.join(escapedVigBase, "userdata"));
  const escapePlan = writeFixtureJson(NodePath.join(fixture.root, "escape-install.json"), {
    hosts: [
      {
        role: "vigilia",
        environmentId: vigiliaId,
        userHome: fixture.vigilia.userHome,
        baseDir: escapedVigBase,
        packageDirectory: fixture.vigilia.packageDirectory,
      },
      {
        role: "desktop",
        environmentId: laptopId,
        userHome: fixture.desktop.userHome,
        baseDir: fixture.desktop.baseDir,
        packageDirectory: fixture.desktop.packageDirectory,
      },
    ],
    coordinator: {
      environmentId: vigiliaId,
      laptopEnvironmentId: laptopId,
      sourceCheckout: fixture.sourceCheckout,
      trustedSource,
    },
  });
  const installEscape = fixture.run("install", ["--plan", escapePlan]);
  expect(installEscape.status).toBe(1);
  expect(JSON.parse(installEscape.stdout)).toMatchObject({
    status: "refused",
    reason: "destination-outside-root",
  });
  expect(NodeFS.readdirSync(outsideDir)).toEqual(["sentinel.txt"]);

  // 2. Run a valid paused rehearsal, then tamper journal paths to escape --root -> stop & recover refuse.
  const scenarioPath = writeFixtureJson(NodePath.join(fixture.root, "paused-scenario.json"), {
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
      parent: { threadId: "p1-parent", originalRunId: "p1-parent-orig" },
      delegation: {
        parentThreadId: "p1-parent",
        threadId: "p1-child",
        originalRunId: "p1-child-orig",
      },
      queuedMessageId: "p1-queued",
      confirmedWriteId: "p1-write",
    },
  });
  const initial = readSuccessfulOutput(
    fixture.run("rehearse", ["run", "--scenario", scenarioPath, "--pause-before-cut", laptopId]),
  ) as { readonly updateId: string };

  const journalPath = NodePath.join(fixture.root, "rehearsal-state", "rehearsal.json");
  const originalJournal = NodeFS.readFileSync(journalPath, "utf8");
  const tampered = JSON.parse(originalJournal) as Record<string, unknown>;
  tampered.coordinatorStateDir = outsideDir;
  NodeFS.writeFileSync(journalPath, `${JSON.stringify(tampered, null, 2)}\n`);

  const escapedStop = fixture.run("rehearse", ["stop", "--update-id", initial.updateId]);
  expect(escapedStop.status).toBe(1);
  expect(JSON.parse(escapedStop.stdout)).toMatchObject({
    status: "refused",
    reason: "destination-outside-root",
  });

  const escapedRecover = fixture.run("rehearse", [
    "recover",
    "--update-id",
    initial.updateId,
    "--host",
    vigiliaId,
  ]);
  expect(escapedRecover.status).toBe(1);
  expect(JSON.parse(escapedRecover.stdout)).toMatchObject({
    status: "refused",
    reason: "destination-outside-root",
  });
  expect(NodeFS.readdirSync(outsideDir)).toEqual(["sentinel.txt"]);
});

it("P2-1 & P2-2: recover preserves original first readiness timestamp, clears pendingOrchestration, and is idempotent on repeat", async () => {
  using parent = temporaryRehearsalRoot();
  const fixture = makeRehearsalFixture(parent.path);
  const scenarioPath = writeFixtureJson(NodePath.join(fixture.root, "p2-scenario.json"), {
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
      parent: { threadId: "p2-parent", originalRunId: "p2-parent-orig" },
      delegation: {
        parentThreadId: "p2-parent",
        threadId: "p2-child",
        originalRunId: "p2-child-orig",
      },
      queuedMessageId: "p2-queued",
      confirmedWriteId: "p2-write",
    },
  });
  const initial = readSuccessfulOutput(
    fixture.run("rehearse", ["run", "--scenario", scenarioPath, "--pause-before-cut", laptopId]),
  ) as {
    readonly updateId: string;
    readonly timing: {
      readonly hosts: Record<string, { readonly downtime: { readonly finishedAt: string } }>;
    };
  };
  const firstReadyAt = initial.timing.hosts[vigiliaId]!.downtime.finishedAt;

  // Run stop in a separate subprocess before recover so recover starts strictly after firstReadyAt.
  readSuccessfulOutput(fixture.run("rehearse", ["stop", "--update-id", initial.updateId]));
  const firstRecover = readSuccessfulOutput(
    fixture.run("rehearse", ["recover", "--update-id", initial.updateId, "--host", vigiliaId]),
  ) as {
    readonly checkpoints: ReadonlyArray<{ readonly kind: string }>;
    readonly timing: {
      readonly hosts: Record<
        string,
        {
          readonly lastAgentRecovery: {
            readonly status: string;
            readonly startedAt: string;
            readonly finishedAt: string;
            readonly durationMs: number;
          };
          readonly activeRetry: {
            readonly status: string;
            readonly startedAt: string;
            readonly finishedAt: string;
            readonly durationMs: number;
          };
        }
      >;
    };
  };

  // P2-1: lastAgentRecovery starts at the ORIGINAL first readiness timestamp, while activeRetry
  // starts when the recover command ran.
  const hostTiming = firstRecover.timing.hosts[vigiliaId]!;
  expect(hostTiming.lastAgentRecovery.startedAt).toBe(firstReadyAt);
  expect(hostTiming.activeRetry.status).toBe("measured");
  expect(Date.parse(hostTiming.activeRetry.startedAt)).toBeGreaterThan(Date.parse(firstReadyAt));
  expect(hostTiming.lastAgentRecovery.durationMs).toBeGreaterThan(
    hostTiming.activeRetry.durationMs,
  );

  // P2-2: pendingOrchestration is explicitly cleared on disk, and a second recover is idempotent
  // and leaves journal bytes, checkpoints, and timings completely unchanged.
  const journalPath = NodePath.join(fixture.root, "rehearsal-state", "rehearsal.json");
  const journalAfterFirst = NodeFS.readFileSync(journalPath, "utf8");
  const parsedJournal = JSON.parse(journalAfterFirst) as {
    readonly pendingOrchestration?: Record<string, unknown>;
  };
  expect(Object.keys(parsedJournal.pendingOrchestration ?? {})).toEqual([]);

  const secondRecover = readSuccessfulOutput(
    fixture.run("rehearse", ["recover", "--update-id", initial.updateId, "--host", vigiliaId]),
  ) as {
    readonly checkpoints: ReadonlyArray<{ readonly kind: string }>;
    readonly timing: unknown;
  };
  expect(secondRecover.checkpoints).toEqual(firstRecover.checkpoints);
  expect(secondRecover.timing).toEqual(firstRecover.timing);
  expect(NodeFS.readFileSync(journalPath, "utf8")).toBe(journalAfterFirst);
});

it("P1-8: operator guide JSON examples in docs/operations/mesura-stable-updates.md parse and succeed against real CLIs", () => {
  using parent = temporaryRehearsalRoot();
  const fixture = makeRehearsalFixture(parent.path);
  seedBinding(fixture.desktop.stateDir);
  const docPath = NodeURL.fileURLToPath(
    new URL("../../../docs/operations/mesura-stable-updates.md", import.meta.url),
  );
  const doc = NodeFS.readFileSync(docPath, "utf8");

  const extractJsonBlockAfter = (heading: string): string => {
    const idx = doc.indexOf(heading);
    expect(idx, `Missing heading ${heading} in operator guide`).toBeGreaterThanOrEqual(0);
    const slice = doc.slice(idx);
    const match = /```json\n([\s\S]*?)\n```/u.exec(slice);
    expect(match?.[1], `Missing json block after ${heading}`).toBeDefined();
    return match![1]!;
  };

  // Stage matching packages under the exact directory layout shown in the guide.
  const pkgSetB = fixture.packageSet(candidateRevision);
  const pkgSetC = fixture.packageSet(laterRevision);

  const substituteCommon = (raw: string): string =>
    raw
      .replaceAll(
        "/path/to/isolated-root/packages/vigilia/<40-char-sha>",
        fixture.vigilia.packageDirectory,
      )
      .replaceAll(
        "/path/to/isolated-root/packages/desktop/<40-char-sha>",
        fixture.desktop.packageDirectory,
      )
      .replaceAll(
        "/path/to/isolated-root/packages/vigilia/<40-char-sha-a>",
        fixture.vigilia.packageDirectory,
      )
      .replaceAll(
        "/path/to/isolated-root/packages/desktop/<40-char-sha-a>",
        fixture.desktop.packageDirectory,
      )
      .replaceAll("/path/to/isolated-root/packages/vigilia/<40-char-sha-b>", pkgSetB.vigilia!)
      .replaceAll("/path/to/isolated-root/packages/desktop/<40-char-sha-b>", pkgSetB.desktop!)
      .replaceAll("/path/to/isolated-root/packages/vigilia/<40-char-sha-c>", pkgSetC.vigilia!)
      .replaceAll("/path/to/isolated-root/packages/desktop/<40-char-sha-c>", pkgSetC.desktop!)
      .replaceAll("/path/to/isolated-root", fixture.root)
      .replaceAll("<40-char-sha-b>", candidateRevision)
      .replaceAll("<40-char-sha-c>", laterRevision)
      .replaceAll("env-vigilia-id", vigiliaId)
      .replaceAll("env-laptop-id", laptopId);

  // 1. Guide's install-plan.json succeeds with `install.ts`.
  const installExampleJson = substituteCommon(
    extractJsonBlockAfter("### Tested `install-plan.json` schema"),
  );
  const installExampleFile = writeFixtureFile(
    NodePath.join(fixture.root, "doc-install-plan.json"),
    installExampleJson,
  );
  const installOut = readSuccessfulOutput(fixture.run("install", ["--plan", installExampleFile]));
  expect(installOut).toMatchObject({ status: "installed" });

  // 2. Guide's scenario.json succeeds with `rehearse.ts run`.
  const scenarioExampleJson = substituteCommon(
    extractJsonBlockAfter("### Tested `scenario.json` schema"),
  );
  const scenarioExampleFile = writeFixtureFile(
    NodePath.join(fixture.root, "doc-scenario.json"),
    scenarioExampleJson,
  );
  const runOut = readSuccessfulOutput(
    fixture.run("rehearse", ["run", "--scenario", scenarioExampleFile]),
  );
  expect(runOut).toMatchObject({ status: "ok", authorizedRevision: candidateRevision });

  // 3. Guide's packaged-plan.json succeeds with `rehearse.ts verify-packaged --inspect-only`.
  const packagedExampleJson = substituteCommon(
    extractJsonBlockAfter("Then write a two-host `packaged-plan.json`"),
  );
  const packagedExampleFile = writeFixtureFile(
    NodePath.join(fixture.root, "doc-packaged-plan.json"),
    packagedExampleJson,
  );
  const packagedOut = readSuccessfulOutput(
    fixture.run("rehearse", ["verify-packaged", "--plan", packagedExampleFile, "--inspect-only"]),
  );
  expect(packagedOut).toMatchObject({ status: "ok", mode: "file-inspection-only" });
});
