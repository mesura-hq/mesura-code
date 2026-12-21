// oxlint-disable effecttsgo/node-builtin-import -- Shared with the Effect-free Vigilia service launcher.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import {
  cloneFileReflink,
  createImmutableSnapshot,
  measureDatabaseFamilyBytes,
  readValidSnapshotManifest,
  restoreImmutableSnapshot,
  verifySqliteIntegrity,
  type SnapshotManifest,
} from "@t3tools/shared/stableUpdateSnapshot";

import { isNoCopyOnWrite, markNoCopyOnWrite } from "../noCopyOnWrite.ts";

export {
  cloneFileReflink,
  createImmutableSnapshot,
  measureDatabaseFamilyBytes,
  readValidSnapshotManifest,
  restoreImmutableSnapshot,
  verifySqliteIntegrity,
  type SnapshotManifest,
};

/** Aligns the snapshot parent directory's No_COW attribute on Btrfs so reflinks can succeed. */
export async function prepareVigiliaSnapshotDirectory(
  snapshotDir: string,
  databasePaths: ReadonlyArray<string>,
): Promise<void> {
  const parentDir = NodePath.dirname(snapshotDir);
  await NodeFSP.mkdir(parentDir, { recursive: true, mode: 0o700 });
  for (const dbPath of databasePaths) {
    if (await isNoCopyOnWrite(dbPath).catch(() => false)) {
      await markNoCopyOnWrite(parentDir).catch(() => undefined);
      return;
    }
  }
}
