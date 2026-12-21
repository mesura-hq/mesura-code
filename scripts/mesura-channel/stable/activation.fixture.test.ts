// oxlint-disable effecttsgo/node-builtin-import -- Verifies the fixture's real WAL and copied main file.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import { expect, it } from "vite-plus/test";

import {
  candidateRevision,
  leaveCommittedWalWrite,
  previousRevision,
  sidecarSuffixes,
  writePackage,
} from "./activation.fixture.ts";
import { installation } from "./activation.testkit.ts";

it("stable activation fixture leaves a committed row exclusively in each SQLite WAL", () => {
  using root = NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "mesura-stable-wal-"));
  const fixture = installation(root.path, "vigilia");
  leaveCommittedWalWrite(root.path, fixture.paths.databases);

  for (const [index, path] of fixture.paths.databases.entries()) {
    for (const suffix of sidecarSuffixes) expect(NodeFS.existsSync(path + suffix)).toBe(true);
    const mainOnly = NodePath.join(root.path, `main-only-${index}.sqlite`);
    NodeFS.copyFileSync(path, mainOnly);
    using db = new NodeSqlite.DatabaseSync(mainOnly, { readOnly: true });
    expect(db.prepare("SELECT event FROM events").all()).toEqual([{ event: "before attempt" }]);
  }
  fixture.expectDatabases(["before attempt", "last before cut"]);
});

it("stable Vigilia launcher leaves both databases and the running revision intact for a desktop package", () => {
  using root = NodeFS.mkdtempDisposableSync(NodePath.join(NodeOS.tmpdir(), "mesura-stable-role-"));
  const fixture = installation(root.path, "vigilia");
  writePackage(root.path, "desktop");

  expect(fixture.invoke("activate")).toMatchObject({
    status: "refused",
    reason: "incompatible",
    revision: previousRevision,
  });
  expect(fixture.selectedRevision()).toBe(previousRevision);
  expect(fixture.observations()).toEqual([]);
  fixture.expectDatabases(["before attempt"]);
});

it("stable Phase 6 local launcher guard preserves Vigilia's confirmed writes when the laptop independently rolls back", () => {
  using root = NodeFS.mkdtempDisposableSync(
    NodePath.join(NodeOS.tmpdir(), "mesura-stable-two-hosts-"),
  );
  const vigilia = installation(NodePath.join(root.path, "vigilia"), "vigilia");
  const laptop = installation(NodePath.join(root.path, "laptop"), "desktop");
  vigilia.preparePackage();
  laptop.preparePackage();

  expect(vigilia.invoke("activate", { cutPoint: "partial-thread-recovery" })).toEqual({
    interrupted: true,
  });
  expect(laptop.invoke("activate", { cutPoint: "failed-migration" })).toMatchObject({
    status: "rolled-back",
    revision: previousRevision,
  });
  const laptopObservations = laptop.observations();
  expect(vigilia.invoke("recover")).toMatchObject({
    status: "committed",
    revision: candidateRevision,
  });
  expect(vigilia.invoke("rollback")).toMatchObject({
    status: "refused",
    reason: "already-committed",
  });

  expect(vigilia.selectedRevision()).toBe(candidateRevision);
  expect(laptop.selectedRevision()).toBe(previousRevision);
  expect(laptop.observations()).toEqual(laptopObservations);
  expect(vigilia.observations().filter((event) => event === "resumed:healthy-thread")).toHaveLength(
    1,
  );
  vigilia.expectDatabases([
    "before attempt",
    "last before cut",
    "trial migration",
    "accepted after confirmation",
  ]);
  laptop.expectDatabases(["before attempt", "last before cut"]);
});
