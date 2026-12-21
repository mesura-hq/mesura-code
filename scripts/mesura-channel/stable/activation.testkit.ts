// oxlint-disable effecttsgo/node-builtin-import -- The installer is tested across an owned Node process and SQLite files.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";
import { expect } from "vite-plus/test";

import {
  type Action,
  type Blocker,
  candidateRevision,
  type CutPoint,
  fixturePaths,
  type HostRole,
  interruptedExitCode,
  isolatedEnvironment,
  type LauncherOutcome,
  previousRevision,
  sidecarSuffixes,
  writePackage,
} from "./activation.fixture.ts";

export function installation(root: string, role: HostRole) {
  const paths = fixturePaths(root);
  NodeFS.mkdirSync(paths.dataDirectory, { recursive: true });
  NodeFS.mkdirSync(NodePath.join(root, "bin"));
  // If a launcher accidentally uses the service manager, this fixture never starts a service.
  NodeFS.writeFileSync(NodePath.join(root, "bin", "systemctl"), "#!/bin/sh\nexit 98\n", {
    mode: 0o700,
  });
  NodeFS.writeFileSync(paths.selectedRevision, previousRevision);
  NodeFS.writeFileSync(paths.observations, "");
  for (const path of paths.databases) {
    using db = new NodeSqlite.DatabaseSync(path);
    db.exec("PRAGMA journal_mode = WAL; CREATE TABLE events (event TEXT NOT NULL)");
    db.exec("INSERT INTO events VALUES ('before attempt')");
  }
  const invoke = (
    action: Action,
    options: {
      readonly attemptId?: string;
      readonly blocker?: Blocker;
      readonly cutPoint?: CutPoint;
      readonly cloneSupported?: boolean;
    } = {},
  ) => {
    const child = NodeChildProcess.spawnSync(
      process.execPath,
      [
        NodeURL.fileURLToPath(new URL("./activation.fixture.ts", import.meta.url)),
        JSON.stringify({ root, role, action, cloneSupported: true, ...options }),
      ],
      { env: isolatedEnvironment(root), encoding: "utf8" },
    );
    if (child.error !== undefined) throw child.error;
    if (child.status === interruptedExitCode) return { interrupted: true } as const;
    expect(child.status, child.stderr).toBe(0);
    const output = JSON.parse(child.stdout.trim()) as LauncherOutcome | { unsupported: string };
    if ("unsupported" in output) throw new Error(output.unsupported);
    return output;
  };
  return {
    paths,
    preparePackage: (blocker?: Blocker) => writePackage(root, role, blocker),
    invoke,
    selectedRevision: () => NodeFS.readFileSync(paths.selectedRevision, "utf8"),
    observations: () => NodeFS.readFileSync(paths.observations, "utf8").split("\n").filter(Boolean),
    expectDatabases: (events: ReadonlyArray<string>) => {
      for (const path of paths.databases) {
        using db = new NodeSqlite.DatabaseSync(path, { readOnly: true });
        expect(db.prepare("PRAGMA integrity_check").get()?.integrity_check, path).toBe("ok");
        expect(db.prepare("SELECT event FROM events ORDER BY rowid").all(), path).toEqual(
          events.map((event) => ({ event })),
        );
      }
    },
  };
}

export const preflightBlockers: ReadonlyArray<Blocker> = [
  "package-identity",
  "package-integrity",
  "incompatible",
  "disk-space",
  "migration",
  "draft",
  "terminal",
  "active-use",
];

export function refuseThenRetry(role: HostRole, blocker: Blocker) {
  using root = NodeFS.mkdtempDisposableSync(
    NodePath.join(NodeOS.tmpdir(), "mesura-stable-preflight-"),
  );
  const fixture = installation(root.path, role);
  fixture.preparePackage(blocker);
  expect(fixture.invoke("activate", { blocker })).toMatchObject({
    status: "refused",
    revision: previousRevision,
    reason: blocker,
  });
  expect(fixture.selectedRevision()).toBe(previousRevision);
  expect(fixture.observations()).toEqual([]);
  fixture.expectDatabases(["before attempt"]);

  if (
    blocker === "package-identity" ||
    blocker === "package-integrity" ||
    blocker === "incompatible"
  ) {
    fixture.preparePackage();
  }
  expect(fixture.invoke("activate")).toMatchObject({
    status: "committed",
    revision: candidateRevision,
  });
  expect(fixture.selectedRevision()).toBe(candidateRevision);
}

export const snapshotModes = ["clone", "safe-copy", "interrupted-copy"] as const;

export function snapshotAfterShutdown(role: HostRole, mode: (typeof snapshotModes)[number]) {
  using root = NodeFS.mkdtempDisposableSync(
    NodePath.join(NodeOS.tmpdir(), "mesura-stable-snapshot-"),
  );
  const fixture = installation(root.path, role);
  fixture.preparePackage();

  if (mode === "interrupted-copy") {
    expect(fixture.invoke("activate", { cutPoint: "partial-snapshot" })).toEqual({
      interrupted: true,
    });
    expect(fixture.selectedRevision()).toBe(previousRevision);
    expect(fixture.observations()).not.toContain("trial-migrated");
  }
  const cloneSupported = mode !== "safe-copy";
  expect(fixture.invoke("activate", { cloneSupported, cutPoint: "trial-exit" })).toEqual({
    interrupted: true,
  });
  const observations = fixture.observations();
  expect(observations[0]).toBe("shutdown-requested");
  expect(observations[1]).toBe("shutdown-confirmed");
  const trial = observations.indexOf("trial-migrated");
  expect(trial).toBeGreaterThan(2);
  for (const database of fixture.paths.databases) {
    const suffixes = cloneSupported ? sidecarSuffixes : [""];
    for (const suffix of suffixes) {
      expect(observations.slice(2, trial)).toContain("clone:" + database + suffix);
    }
  }
  // The recovery process must use the original snapshot even though the live DB now has trial writes.
  expect(fixture.invoke("recover")).toMatchObject({
    status: "rolled-back",
    revision: previousRevision,
  });
  expect(fixture.observations().filter((line) => line === "shutdown-confirmed")).toHaveLength(1);
  fixture.expectDatabases(["before attempt", "last before cut"]);
}

export const preConfirmationFailures = ["failed-migration", "trial-exit"] as const;

export function restoreBeforeConfirmation(
  role: HostRole,
  cutPoint: (typeof preConfirmationFailures)[number],
) {
  using root = NodeFS.mkdtempDisposableSync(
    NodePath.join(NodeOS.tmpdir(), "mesura-stable-before-confirmation-"),
  );
  const fixture = installation(root.path, role);
  fixture.preparePackage();

  let result = fixture.invoke("activate", { cutPoint });
  if (cutPoint === "trial-exit") {
    expect(result).toEqual({ interrupted: true });
    result = fixture.invoke("recover");
  }
  expect(result).toMatchObject({ status: "rolled-back", revision: previousRevision });
  expect(fixture.selectedRevision()).toBe(previousRevision);
  expect(fixture.observations().filter((line) => /^(active|inventory):/.test(line))).toEqual([
    "active:" + previousRevision,
    "inventory:" + previousRevision,
  ]);
  fixture.expectDatabases(["before attempt", "last before cut"]);
}

export const postConfirmationFailures = [
  "durable-confirmation",
  "partial-thread-recovery",
] as const;

export function continueAfterConfirmation(
  role: HostRole,
  cutPoint: (typeof postConfirmationFailures)[number],
) {
  using root = NodeFS.mkdtempDisposableSync(
    NodePath.join(NodeOS.tmpdir(), "mesura-stable-after-confirmation-"),
  );
  const fixture = installation(root.path, role);
  fixture.preparePackage();
  expect(fixture.invoke("activate", { cutPoint })).toEqual({ interrupted: true });
  expect(fixture.invoke("recover")).toMatchObject({
    status: "committed",
    revision: candidateRevision,
  });
  const observations = fixture.observations();
  expect(observations.filter((line) => line === "trial-migrated")).toHaveLength(1);
  expect(observations).toContain("inventory:" + candidateRevision);
  expect(fixture.selectedRevision()).toBe(candidateRevision);
  expect(fixture.invoke("rollback")).toMatchObject({
    status: "refused",
    revision: candidateRevision,
    reason: "already-committed",
  });
  if (cutPoint === "partial-thread-recovery") {
    fixture.invoke("retry-thread");
    expect(fixture.observations().filter((line) => /^(retry|resumed):/.test(line))).toEqual([
      "resumed:healthy-thread",
      "retry:pending-thread",
    ]);
  }
  fixture.expectDatabases([
    "before attempt",
    "last before cut",
    "trial migration",
    ...(cutPoint === "partial-thread-recovery" ? ["accepted after confirmation"] : []),
  ]);
}
