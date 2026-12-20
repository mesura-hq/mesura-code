// oxlint-disable effecttsgo/node-builtin-import -- Shared with Effect-free standalone update launchers.
// oxlint-disable effecttsgo/global-date -- Standalone update launchers record timestamps without an Effect clock.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

export const STABLE_DB_FILE_SUFFIXES = ["", "-wal", "-shm"] as const;
export type StableDbFileSuffix = (typeof STABLE_DB_FILE_SUFFIXES)[number];

const SNAPSHOT_MANIFEST_FILE = "snapshot-manifest.json";

export interface SnapshotFileEntry {
  readonly suffix: StableDbFileSuffix;
  readonly present: boolean;
  readonly snapshotFile?: string;
  readonly size?: number;
  readonly sha256?: string;
}

export interface SnapshotDatabaseEntry {
  readonly index: number;
  readonly livePath: string;
  readonly resolvedPath: string;
  readonly files: ReadonlyArray<SnapshotFileEntry>;
}

export interface SnapshotManifest {
  readonly version: 1;
  readonly createdAt: string;
  readonly databases: ReadonlyArray<SnapshotDatabaseEntry>;
}

export async function pathExists(target: string): Promise<boolean> {
  try {
    await NodeFSP.access(target);
    return true;
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw cause;
  }
}

export async function syncFile(filePath: string): Promise<void> {
  let handle: NodeFSP.FileHandle;
  try {
    // Windows refuses fsync on read-only handles; fall back to read-only if a mode denies writes.
    handle = await NodeFSP.open(filePath, "r+");
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException).code;
    if (code !== "EACCES" && code !== "EPERM" && code !== "EROFS") throw cause;
    handle = await NodeFSP.open(filePath, "r");
  }
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export async function syncDirectory(directory: string): Promise<void> {
  const handle = await NodeFSP.open(directory, "r");
  try {
    await handle.sync();
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException).code;
    if (code !== "EPERM" && code !== "EINVAL") throw cause;
  } finally {
    await handle.close();
  }
}

export async function replaceFileDurably(
  filePath: string,
  contents: string | Uint8Array,
): Promise<void> {
  const directory = NodePath.dirname(filePath);
  await NodeFSP.mkdir(directory, { recursive: true, mode: 0o700 });
  const tempPath = NodePath.join(
    directory,
    `.${NodePath.basename(filePath)}.${process.pid}.${NodeCrypto.randomUUID()}.tmp`,
  );
  let handle: NodeFSP.FileHandle | undefined;
  try {
    handle = await NodeFSP.open(tempPath, "wx", 0o600);
    await handle.writeFile(contents);
    await handle.sync();
    await handle.close();
    handle = undefined;
    await NodeFSP.rename(tempPath, filePath);
    await syncDirectory(directory);
  } finally {
    await handle?.close().catch(() => undefined);
    await NodeFSP.rm(tempPath, { force: true }).catch(() => undefined);
  }
}

const REFLINK_UNSUPPORTED_CODES = new Set([
  "EXDEV",
  "EOPNOTSUPP",
  "ENOTSUP",
  "ENOSYS",
  "EINVAL",
  "EPERM",
  "EACCES",
  "EROFS",
  "EBADF",
]);

/** Attempts a kernel-level reflink copy without depending on external commands on PATH. */
export async function cloneFileReflink(source: string, destination: string): Promise<boolean> {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone update launcher has no Effect runtime.
  if (process.platform !== "linux") return false;
  try {
    await NodeFSP.copyFile(source, destination, NodeFS.constants.COPYFILE_FICLONE_FORCE);
    return true;
  } catch (cause) {
    await NodeFSP.rm(destination, { force: true }).catch(() => undefined);
    const code = (cause as NodeJS.ErrnoException).code;
    if (code !== undefined && REFLINK_UNSUPPORTED_CODES.has(code)) return false;
    throw cause;
  }
}

export async function sha256File(
  filePath: string,
): Promise<{ readonly sha256: string; readonly size: number }> {
  return new Promise((resolve, reject) => {
    const hash = NodeCrypto.createHash("sha256");
    let size = 0;
    const stream = NodeFS.createReadStream(filePath);
    stream.on("data", (chunk: Buffer | string) => {
      const buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      size += buffer.byteLength;
      hash.update(buffer);
    });
    stream.once("error", reject);
    stream.once("end", () => resolve({ sha256: hash.digest("hex"), size }));
  });
}

// Resolve symlink targets even when a crashed restore left the final target missing.
export async function resolveRestoreTarget(filePath: string): Promise<string> {
  let current = filePath;
  for (let hops = 0; hops < 40; hops += 1) {
    try {
      return await NodeFSP.realpath(current);
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause;
    }
    const link = await NodeFSP.readlink(current).catch((cause: unknown) => {
      const code = (cause as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "EINVAL") return undefined;
      throw cause;
    });
    if (link === undefined) return current;
    current = NodePath.isAbsolute(link)
      ? link
      : `${await NodeFSP.realpath(NodePath.dirname(current))}${NodePath.sep}${link}`;
  }
  throw new Error(`Too many symbolic links resolving ${filePath}.`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseSnapshotManifest(raw: unknown): SnapshotManifest | undefined {
  if (!isRecord(raw) || raw.version !== 1 || typeof raw.createdAt !== "string") return undefined;
  if (!Array.isArray(raw.databases)) return undefined;
  const databases: Array<SnapshotDatabaseEntry> = [];
  for (const item of raw.databases) {
    if (
      !isRecord(item) ||
      typeof item.index !== "number" ||
      !Number.isInteger(item.index) ||
      typeof item.livePath !== "string" ||
      typeof item.resolvedPath !== "string" ||
      !Array.isArray(item.files)
    ) {
      return undefined;
    }
    const files: Array<SnapshotFileEntry> = [];
    for (const file of item.files) {
      if (
        !isRecord(file) ||
        (file.suffix !== "" && file.suffix !== "-wal" && file.suffix !== "-shm") ||
        typeof file.present !== "boolean"
      ) {
        return undefined;
      }
      if (file.present) {
        if (
          typeof file.snapshotFile !== "string" ||
          file.snapshotFile.length === 0 ||
          file.snapshotFile.includes("/") ||
          file.snapshotFile.includes("\\") ||
          typeof file.size !== "number" ||
          !Number.isInteger(file.size) ||
          file.size < 0 ||
          typeof file.sha256 !== "string" ||
          !/^[0-9a-f]{64}$/.test(file.sha256)
        ) {
          return undefined;
        }
        files.push({
          suffix: file.suffix,
          present: true,
          snapshotFile: file.snapshotFile,
          size: file.size,
          sha256: file.sha256,
        });
      } else {
        files.push({ suffix: file.suffix, present: false });
      }
    }
    databases.push({
      index: item.index,
      livePath: item.livePath,
      resolvedPath: item.resolvedPath,
      files,
    });
  }
  return { version: 1, createdAt: raw.createdAt, databases };
}

export async function readValidSnapshotManifest(
  snapshotDir: string,
): Promise<SnapshotManifest | undefined> {
  const manifestPath = NodePath.join(snapshotDir, SNAPSHOT_MANIFEST_FILE);
  let contents: string;
  try {
    contents = await NodeFSP.readFile(manifestPath, "utf8");
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw cause;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(contents);
  } catch {
    return undefined;
  }
  const manifest = parseSnapshotManifest(parsed);
  if (manifest === undefined) return undefined;
  for (const db of manifest.databases) {
    for (const file of db.files) {
      if (!file.present || file.snapshotFile === undefined) continue;
      const fullPath = NodePath.join(snapshotDir, file.snapshotFile);
      if (!(await pathExists(fullPath))) return undefined;
      const digest = await sha256File(fullPath).catch(() => undefined);
      if (digest === undefined || digest.size !== file.size || digest.sha256 !== file.sha256) {
        return undefined;
      }
    }
  }
  return manifest;
}

export async function measureDatabaseFamilyBytes(
  databasePaths: ReadonlyArray<string>,
): Promise<number> {
  let total = 0;
  for (const dbPath of databasePaths) {
    if (!(await pathExists(dbPath))) continue;
    const resolved = await NodeFSP.realpath(dbPath);
    for (const suffix of STABLE_DB_FILE_SUFFIXES) {
      const candidate = `${resolved}${suffix}`;
      const stats = await NodeFSP.stat(candidate).catch((cause: unknown) => {
        if ((cause as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw cause;
      });
      if (stats !== undefined) total += stats.size;
    }
  }
  return total;
}

export async function createImmutableSnapshot(input: {
  readonly snapshotDir: string;
  readonly databasePaths: ReadonlyArray<string>;
  readonly cloneFile?: (source: string, destination: string) => Promise<boolean>;
}): Promise<SnapshotManifest> {
  const existing = await readValidSnapshotManifest(input.snapshotDir);
  if (existing !== undefined) return existing;
  if (await pathExists(input.snapshotDir)) {
    throw new Error(
      `Snapshot directory ${input.snapshotDir} already exists without a valid manifest; refusing to overwrite original backup.`,
    );
  }

  const cloneFile = input.cloneFile ?? cloneFileReflink;
  const parentDir = NodePath.dirname(input.snapshotDir);
  await NodeFSP.mkdir(parentDir, { recursive: true, mode: 0o700 });
  const stagingDir = `${input.snapshotDir}.staging`;
  await NodeFSP.rm(stagingDir, { recursive: true, force: true });
  await NodeFSP.mkdir(stagingDir, { recursive: true, mode: 0o700 });

  try {
    const databases: Array<SnapshotDatabaseEntry> = [];
    for (const [index, livePath] of input.databasePaths.entries()) {
      if (!(await pathExists(livePath))) {
        const resolvedPath = await resolveRestoreTarget(livePath);
        databases.push({
          index,
          livePath,
          resolvedPath,
          files: STABLE_DB_FILE_SUFFIXES.map((suffix) => ({ suffix, present: false })),
        });
        continue;
      }
      const resolvedPath = await NodeFSP.realpath(livePath);
      let cloneAvailable = true;
      const files: Array<SnapshotFileEntry> = [];
      for (const suffix of STABLE_DB_FILE_SUFFIXES) {
        const source = `${resolvedPath}${suffix}`;
        if (suffix !== "" && !(await pathExists(source))) {
          files.push({ suffix, present: false });
          continue;
        }
        const snapshotFile = suffix === "" ? `db-${index}` : `db-${index}${suffix}`;
        const destination = NodePath.join(stagingDir, snapshotFile);
        if (cloneAvailable) {
          const cloned = await cloneFile(source, destination);
          if (!cloned) {
            cloneAvailable = false;
            await NodeFSP.rm(destination, { force: true }).catch(() => undefined);
            await NodeFSP.copyFile(source, destination);
          }
        } else {
          await NodeFSP.copyFile(source, destination);
        }
        await syncFile(destination);
        const digest = await sha256File(destination);
        files.push({
          suffix,
          present: true,
          snapshotFile,
          size: digest.size,
          sha256: digest.sha256,
        });
      }
      databases.push({ index, livePath, resolvedPath, files });
    }

    const manifest: SnapshotManifest = {
      version: 1,
      createdAt: new Date().toISOString(),
      databases,
    };
    await replaceFileDurably(
      NodePath.join(stagingDir, SNAPSHOT_MANIFEST_FILE),
      `${JSON.stringify(manifest, null, 2)}\n`,
    );
    await syncDirectory(stagingDir);
    await NodeFSP.rename(stagingDir, input.snapshotDir);
    await syncDirectory(parentDir);
    return manifest;
  } catch (cause) {
    await NodeFSP.rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
    throw cause;
  }
}

export function verifySqliteIntegrity(databasePaths: ReadonlyArray<string>): void {
  for (const dbPath of databasePaths) {
    const db = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
    try {
      const row = db.prepare("PRAGMA integrity_check").get() as
        | { readonly integrity_check?: unknown }
        | undefined;
      if (row?.integrity_check !== "ok") {
        throw new Error(
          `SQLite integrity check failed for ${dbPath}: ${String(row?.integrity_check ?? "unknown")}`,
        );
      }
    } finally {
      db.close();
    }
  }
}

async function copyFileAtomicallyToTarget(source: string, target: string): Promise<void> {
  const directory = NodePath.dirname(target);
  await NodeFSP.mkdir(directory, { recursive: true, mode: 0o700 });
  const tempPath = NodePath.join(
    directory,
    `.${NodePath.basename(target)}.${process.pid}.${NodeCrypto.randomUUID()}.restore`,
  );
  try {
    const cloned = await cloneFileReflink(source, tempPath);
    if (!cloned) {
      await NodeFSP.rm(tempPath, { force: true }).catch(() => undefined);
      await NodeFSP.copyFile(source, tempPath);
    }
    await syncFile(tempPath);
    await NodeFSP.rename(tempPath, target);
    await syncFile(target);
  } finally {
    await NodeFSP.rm(tempPath, { force: true }).catch(() => undefined);
  }
}

export async function restoreImmutableSnapshot(input: {
  readonly snapshotDir: string;
  readonly restoreMarkerPath: string;
}): Promise<SnapshotManifest> {
  const manifest = await readValidSnapshotManifest(input.snapshotDir);
  if (manifest === undefined) {
    throw new Error(
      `Cannot restore from ${input.snapshotDir}: snapshot is missing, incomplete, or corrupt.`,
    );
  }

  // Write the marker durably before touching any live file so a crash mid-restore forces a full retry.
  await replaceFileDurably(
    input.restoreMarkerPath,
    JSON.stringify({ startedAt: new Date().toISOString(), snapshotDir: input.snapshotDir }) + "\n",
  );

  const directories = new Set<string>();
  const presentMainPaths: Array<string> = [];
  for (const db of manifest.databases) {
    const mainTarget = await resolveRestoreTarget(db.livePath);
    directories.add(NodePath.dirname(db.livePath));
    directories.add(NodePath.dirname(mainTarget));
    const mainPresent = db.files.some((file) => file.suffix === "" && file.present);
    if (mainPresent) presentMainPaths.push(db.livePath);
    for (const file of db.files) {
      const livePath = file.suffix === "" ? db.livePath : `${mainTarget}${file.suffix}`;
      if (livePath !== `${db.livePath}${file.suffix}`) {
        await NodeFSP.rm(`${db.livePath}${file.suffix}`, { force: true });
      }
      if (file.present && file.snapshotFile !== undefined) {
        const source = NodePath.join(input.snapshotDir, file.snapshotFile);
        const target = await resolveRestoreTarget(livePath);
        directories.add(NodePath.dirname(target));
        await copyFileAtomicallyToTarget(source, target);
      } else {
        // Remove any database file or sidecar created solely by the failed trial.
        await NodeFSP.rm(livePath, { force: true });
        if (file.suffix === "" && mainTarget !== db.livePath) {
          await NodeFSP.rm(mainTarget, { force: true });
        }
      }
    }
  }
  for (const directory of directories) {
    await syncDirectory(directory);
  }

  verifySqliteIntegrity(presentMainPaths);

  await NodeFSP.rm(input.restoreMarkerPath, { force: true });
  await syncDirectory(NodePath.dirname(input.restoreMarkerPath));
  return manifest;
}
