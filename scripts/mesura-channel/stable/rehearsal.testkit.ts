// oxlint-disable effecttsgo/node-builtin-import -- The fence uses disposable Linux layouts and runs the operator's CLI as an isolated child.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";
import { expect } from "vite-plus/test";

import { stableUpdatePaths } from "../../../packages/shared/src/stableUpdateInstaller.ts";
import { LAPTOP_STABLE_HOME, LAPTOP_STABLE_LAUNCHER, laptopChannelPaths } from "../config.ts";
import {
  candidateRevision,
  databaseNames,
  fixturePaths,
  type HostRole,
  isolatedEnvironment,
  previousRevision,
  writePackage,
} from "./activation.fixture.ts";

export const laterRevision = "d".repeat(40);
export const laptopPreviousRevision = "c".repeat(40);
export const vigiliaId = "phase-six-vigilia";
export const laptopId = "phase-six-laptop";
export const pairingSessionId = "phase-six-peer-session";
export const trustedSource = "https://example.invalid/mesura-code";
const roles = ["vigilia", "desktop"] as const;

export function writeFixtureFile(path: string, content: string, mode = 0o600) {
  NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
  NodeFS.writeFileSync(path, content, { mode });
  return path;
}

export function writeFixtureJson(path: string, input: unknown) {
  return writeFixtureFile(path, JSON.stringify(input));
}

function makePackage(root: string, role: HostRole, revision: string) {
  const packageRoot = NodePath.join(root, "packages", role, revision);
  writePackage(packageRoot, role);
  const { packageDirectory } = fixturePaths(packageRoot);
  const manifest = NodePath.join(packageDirectory, "manifest.json");
  const fields = JSON.parse(NodeFS.readFileSync(manifest, "utf8")) as Record<string, unknown>;
  writeFixtureJson(manifest, { ...fields, revision });
  return packageDirectory;
}

function makeHost(root: string, role: HostRole) {
  const isVigilia = role === "vigilia";
  const environmentId = isVigilia ? vigiliaId : laptopId;
  const revision = isVigilia ? previousRevision : laptopPreviousRevision;
  const userHome = NodePath.join(root, role);
  const baseDir = NodePath.join(userHome, isVigilia ? ".mesura-code" : LAPTOP_STABLE_HOME);
  const stateDir = NodePath.join(baseDir, "userdata");
  writeFixtureFile(stableUpdatePaths(baseDir).environmentIdFile, environmentId + "\n");
  const packageDirectory = makePackage(root, role, revision);
  const priorExecutable = NodePath.join(packageDirectory, "runtime-fixture");
  const currentExecutable = NodePath.join(
    userHome,
    isVigilia ? ".local/bin/t3" : "Applications/Mesura-Code.AppImage",
  );
  writeFixtureFile(currentExecutable, NodeFS.readFileSync(priorExecutable, "utf8"), 0o700);
  if (!isVigilia) {
    writeFixtureFile(
      NodePath.join(userHome, LAPTOP_STABLE_LAUNCHER),
      `#!/bin/sh\nexec "${currentExecutable}" "$@"\n`,
      0o700,
    );
  }
  const databases = databaseNames.map((name) => {
    const path = NodePath.join(stateDir, name);
    using db = new NodeSqlite.DatabaseSync(path);
    db.exec("PRAGMA journal_mode = WAL; CREATE TABLE events (event TEXT NOT NULL)");
    db.prepare("INSERT INTO events VALUES (?)").run(`original ${environmentId} ${name}`);
    return path;
  });
  return {
    role,
    environmentId,
    userHome,
    baseDir,
    stateDir,
    revision,
    packageDirectory,
    databases,
  };
}

export function readFixtureData(databases: ReadonlyArray<string>) {
  return databases.map((path) => {
    using db = new NodeSqlite.DatabaseSync(path, { readOnly: true });
    expect(db.prepare("PRAGMA integrity_check").get(), path).toEqual({ integrity_check: "ok" });
    return db
      .prepare("SELECT event FROM events ORDER BY rowid")
      .all()
      .map(({ event }) => event);
  });
}

export function makeRehearsalFixture(parent: string) {
  const root = NodePath.join(parent, "isolated");
  const sourceCheckout = NodePath.join(root, "checkout");
  const { home } = fixturePaths(root);
  const env = { ...isolatedEnvironment(root), TMPDIR: NodePath.join(root, "tmp") };
  NodeFS.mkdirSync(home, { recursive: true });
  NodeFS.mkdirSync(env.TMPDIR);
  const forbiddenCalls = NodePath.join(root, "forbidden-calls");
  for (const command of [
    "systemctl",
    "sudo",
    "ssh",
    "tailscale",
    "mesura-agent-service",
    "codex",
    "claude",
  ]) {
    writeFixtureFile(
      NodePath.join(env.PATH, command),
      `#!/bin/sh\nprintf '%s\\n' '${command}' >> "${forbiddenCalls}"\nexit 98\n`,
      0o700,
    );
  }
  NodeFS.symlinkSync(process.execPath, NodePath.join(env.PATH, "node"));
  // An unborn checkout with a synthetic origin is sufficient for testing local setup.
  // Git is barred from using a network protocol even if setup tries to fetch.
  NodeFS.symlinkSync("/usr/bin/git", NodePath.join(env.PATH, "git"));
  const gitEnv = { ...env, GIT_CONFIG_NOSYSTEM: "1", GIT_ALLOW_PROTOCOL: "file" };
  const git = NodeChildProcess.spawnSync(
    "git",
    ["init", "--quiet", "--initial-branch=main", sourceCheckout],
    { env: gitEnv, encoding: "utf8", timeout: 2_000, killSignal: "SIGKILL" },
  );
  expect(git.error).toBeUndefined();
  expect(git.status, git.stderr).toBe(0);
  NodeFS.appendFileSync(
    NodePath.join(sourceCheckout, ".git", "config"),
    `[remote "origin"]\n\turl = ${trustedSource}.git\n`,
  );
  const vigilia = makeHost(root, "vigilia");
  const desktop = makeHost(root, "desktop");
  const sentinelContents = new Map(
    [vigilia, desktop].flatMap(({ userHome }) =>
      [
        ...(["dev", "lab"] as const).flatMap((channel) => {
          const paths = laptopChannelPaths(userHome, channel);
          return [paths.launcher, paths.appImage, paths.savedEnvironments];
        }),
        NodePath.join(userHome, ".config/systemd/user/mesura-channel-dev.service"),
        NodePath.join(userHome, ".config/systemd/user/mesura-channel-dev.timer"),
        NodePath.join(userHome, ".t3/userdata/state.sqlite"),
      ].map(
        (path) => [writeFixtureFile(path, `untouched: ${path}\n`), `untouched: ${path}\n`] as const,
      ),
    ),
  );

  function run(entry: "install" | "rehearse", args: ReadonlyArray<string>) {
    const result = NodeChildProcess.spawnSync(
      process.execPath,
      [NodeURL.fileURLToPath(new URL(`./${entry}.ts`, import.meta.url)), ...args, "--root", root],
      { cwd: root, env: gitEnv, encoding: "utf8", timeout: 8_000, killSignal: "SIGKILL" },
    );
    expect(result.error, `${entry} child failed to run`).toBeUndefined();
    expect(result.signal, result.stderr).toBeNull();
    expect(NodeFS.existsSync(forbiddenCalls), "system, remote and provider commands").toBe(false);
    for (const [path, body] of sentinelContents)
      expect(NodeFS.readFileSync(path, "utf8")).toBe(body);
    return result;
  }

  const packageSet = (revision: string) =>
    Object.fromEntries(roles.map((role) => [role, makePackage(root, role, revision)]));
  return { root, sourceCheckout, vigilia, desktop, run, packageSet };
}

export function temporaryRehearsalRoot() {
  return NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "mesura-phase-six-"));
}

export function readSuccessfulOutput(
  result: ReturnType<ReturnType<typeof makeRehearsalFixture>["run"]>,
) {
  expect(result.status, result.stderr).toBe(0);
  return JSON.parse(result.stdout) as unknown;
}

export { candidateRevision, previousRevision };
