// Entry point: stable/install.ts using disposable direct-server and Electron layouts.
// oxlint-disable effecttsgo/node-builtin-import -- Verify the installed files independently of the command output.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { expect, it } from "vite-plus/test";

import { parseServiceLauncherArgs } from "../../../apps/server/src/cli/serviceLauncher.ts";
import {
  readSelectedRevisionFile,
  stableUpdatePaths,
  trustedCoordinatorBindingPath,
  verifyStablePackage,
} from "../../../packages/shared/src/stableUpdateInstaller.ts";
import { LAPTOP_STABLE_LAUNCHER } from "../config.ts";
import { vigiliaStablePreparationPaths } from "./config.ts";
import {
  laptopId,
  makeRehearsalFixture,
  pairingSessionId,
  readFixtureData,
  readSuccessfulOutput,
  temporaryRehearsalRoot,
  trustedSource,
  vigiliaId,
  writeFixtureJson,
} from "./rehearsal.testkit.ts";

function installationPlan(fixture: ReturnType<typeof makeRehearsalFixture>) {
  const hosts = [fixture.vigilia, fixture.desktop].map(
    ({ role, environmentId, userHome, baseDir, packageDirectory }) => ({
      role,
      environmentId,
      userHome,
      baseDir,
      packageDirectory,
    }),
  );
  return {
    hosts,
    coordinator: {
      environmentId: vigiliaId,
      laptopEnvironmentId: laptopId,
      sourceCheckout: fixture.sourceCheckout,
      trustedSource,
    },
  };
}

const unitName = "mesura-vigilia-stable.service";

function seedPairedCoordinator(
  stateDir: string,
  overrides: { coordinatorEnvironmentId?: string; maintenanceAuthorized?: boolean } = {},
) {
  return writeFixtureJson(trustedCoordinatorBindingPath(stateDir), {
    version: 1,
    coordinatorEnvironmentId: vigiliaId,
    sessionId: pairingSessionId,
    maintenanceAuthorized: true,
    ...overrides,
  });
}

it("stable Phase 6 installs both existing Linux layouts twice with one launcher and an unchanged channel and data footprint", async () => {
  using parent = temporaryRehearsalRoot();
  const fixture = makeRehearsalFixture(parent.path);
  const hosts = [fixture.vigilia, fixture.desktop];
  const originalData = hosts.map(({ databases }) => readFixtureData(databases));
  const trustedBinding = seedPairedCoordinator(fixture.desktop.stateDir);
  const binding = NodeFS.readFileSync(trustedBinding, "utf8");
  const planFile = writeFixtureJson(
    NodePath.join(fixture.root, "install-plan.json"),
    installationPlan(fixture),
  );
  const install = () => fixture.run("install", ["--plan", planFile]);
  readSuccessfulOutput(install());

  const unitDir = NodePath.join(fixture.vigilia.userHome, ".config/systemd/user");
  const unit = NodeFS.readFileSync(NodePath.join(unitDir, unitName), "utf8");
  const execStart = /^ExecStart=(.+)$/m.exec(unit)?.[1]?.replaceAll("%h", fixture.vigilia.userHome);
  const [runtime, ...launcherArgs] = execStart?.split(/\s+/u) ?? [];
  expect(launcherArgs[0]).toBe("__service-launcher");
  expect(parseServiceLauncherArgs(launcherArgs.slice(1))).toMatchObject({
    baseDir: fixture.vigilia.baseDir,
  });
  expect(runtime).toBeDefined();
  expect(NodeFS.realpathSync(runtime!)).toContain(
    stableUpdatePaths(fixture.vigilia.baseDir).revisionDir(fixture.vigilia.revision) + "/",
  );
  const vigiliaEnvironment = NodeFS.readFileSync(
    vigiliaStablePreparationPaths(fixture.vigilia.userHome).vigiliaEnvFile,
    "utf8",
  );
  for (const setting of [
    "MESURA_STABLE_UPDATE_ROLE=vigilia",
    `MESURA_STABLE_UPDATE_SOURCE_REPO=${fixture.sourceCheckout}`,
    `MESURA_STABLE_UPDATE_TRUSTED_SOURCE=${trustedSource}`,
    `MESURA_STABLE_UPDATE_LAPTOP_ENVIRONMENT_ID=${laptopId}`,
  ]) {
    expect(unit + "\n" + vigiliaEnvironment).toContain(setting);
  }

  const desktopLauncher = NodePath.join(fixture.desktop.userHome, LAPTOP_STABLE_LAUNCHER);
  const desktopLauncherBody = NodeFS.readFileSync(desktopLauncher, "utf8");
  expect(desktopLauncherBody).toContain(stableUpdatePaths(fixture.desktop.baseDir).currentLink);
  expect(NodeFS.statSync(desktopLauncher).mode & 0o100).toBe(0o100);
  expect(NodeFS.readFileSync(trustedBinding, "utf8")).toBe(binding);

  readSuccessfulOutput(install());
  expect(NodeFS.readdirSync(unitDir).toSorted()).toEqual([
    "mesura-channel-dev.service",
    "mesura-channel-dev.timer",
    unitName,
  ]);
  expect(NodeFS.readFileSync(NodePath.join(unitDir, unitName), "utf8")).toBe(unit);
  expect(NodeFS.readFileSync(desktopLauncher, "utf8")).toBe(desktopLauncherBody);
  expect(NodeFS.readFileSync(trustedBinding, "utf8")).toBe(binding);
  for (const [index, host] of hosts.entries()) {
    const paths = stableUpdatePaths(host.baseDir);
    expect(NodeFS.readFileSync(paths.environmentIdFile, "utf8").trim()).toBe(host.environmentId);
    expect(await readSelectedRevisionFile(host.baseDir)).toBe(host.revision);
    expect(NodeFS.realpathSync(paths.currentLink)).toBe(paths.revisionDir(host.revision));
    expect(
      await verifyStablePackage({
        packageDirectory: paths.revisionDir(host.revision),
        role: host.role,
        platform: "linux",
        arch: "x64",
      }),
    ).toMatchObject({ ok: true, pkg: { revision: host.revision } });
    expect(readFixtureData(host.databases)).toEqual(originalData[index]);
  }
});

it.each([
  "destination-outside-root",
  "vigilia-identity-missing",
  "source-checkout-missing",
  "source-origin-mismatch",
  "laptop-pin-mismatch",
  "coordinator-mismatch",
  "maintenance-scope-missing",
] as const)("stable Phase 6 installation leaves both launchers untouched on %s", (reason) => {
  using parent = temporaryRehearsalRoot();
  const fixture = makeRehearsalFixture(parent.path);
  const plan = installationPlan(fixture);
  const binding = seedPairedCoordinator(fixture.desktop.stateDir, {
    coordinatorEnvironmentId:
      reason === "coordinator-mismatch" ? "different-coordinator" : vigiliaId,
    maintenanceAuthorized: reason !== "maintenance-scope-missing",
  });
  const beforeBinding = NodeFS.readFileSync(binding, "utf8");
  const desktopLauncher = NodePath.join(fixture.desktop.userHome, LAPTOP_STABLE_LAUNCHER);
  const before = NodeFS.readFileSync(desktopLauncher, "utf8");
  const protectedDestination = NodePath.join(parent.path, "outside-allowlist");
  NodeFS.mkdirSync(protectedDestination);
  const existingFile = NodePath.join(protectedDestination, "keep");
  NodeFS.writeFileSync(existingFile, "protected data");

  switch (reason) {
    case "destination-outside-root": {
      const alias = NodePath.join(fixture.root, "destination-alias");
      NodeFS.symlinkSync(protectedDestination, alias);
      plan.hosts.find(({ role }) => role === "desktop")!.baseDir = alias;
      break;
    }
    case "vigilia-identity-missing":
      NodeFS.unlinkSync(stableUpdatePaths(fixture.vigilia.baseDir).environmentIdFile);
      break;
    case "source-checkout-missing":
      plan.coordinator.sourceCheckout = NodePath.join(fixture.root, "missing-checkout");
      break;
    case "source-origin-mismatch":
      plan.coordinator.trustedSource = "https://example.invalid/different-fork";
      break;
    case "laptop-pin-mismatch":
      plan.coordinator.laptopEnvironmentId = "different-paired-environment";
      break;
  }

  const planPath = writeFixtureJson(NodePath.join(fixture.root, "install-plan.json"), plan);
  const result = fixture.run("install", ["--plan", planPath]);
  expect(result.status, result.stderr).toBe(1);
  expect(result.stdout.trim(), result.stderr).not.toBe("");
  expect(JSON.parse(result.stdout)).toMatchObject({ status: "refused", reason });
  expect(NodeFS.readFileSync(desktopLauncher, "utf8")).toBe(before);
  expect(NodeFS.readFileSync(binding, "utf8")).toBe(beforeBinding);
  expect(
    NodeFS.existsSync(NodePath.join(fixture.vigilia.userHome, ".config/systemd/user", unitName)),
  ).toBe(false);
  expect(NodeFS.existsSync(stableUpdatePaths(fixture.vigilia.baseDir).currentLink)).toBe(false);
  expect(NodeFS.existsSync(stableUpdatePaths(fixture.desktop.baseDir).currentLink)).toBe(false);
  expect(NodeFS.readdirSync(protectedDestination)).toEqual(["keep"]);
  expect(NodeFS.readFileSync(existingFile, "utf8")).toBe("protected data");
});
