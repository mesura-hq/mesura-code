// oxlint-disable effecttsgo/node-builtin-import -- Bind the revision to the open descriptor and its exact bytes.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import type { ProjectWriteFileInput } from "@t3tools/contracts/project";

const key = NodeCrypto.randomBytes(32);
const copyCommand = "/usr/bin/cp";
const copyModeFlags = ["--attributes-only", "--preserve=mode"];

export async function supportsExternalEdits(platform: string) {
  if (platform !== "linux") return false;
  try {
    await NodeFSP.access("/proc/self/fd");
    // An executable named cp can still reject the flags needed for every save.
    return await new Promise<boolean>((resolve) => {
      NodeChildProcess.execFile(
        copyCommand,
        [...copyModeFlags, "--version"],
        { env: { LC_ALL: "C" }, timeout: 2000 },
        (error, output) => resolve(!error && output.startsWith("cp (GNU coreutils) ")),
      );
    });
  } catch {
    return false;
  }
}

// chmod alone activates ACL entries inherited from the directory and drops
// named grants on the original. GNU cp copies the access ACL with the mode.
// Pass the open descriptors so neither path can change under the subprocess.
function copyAccessMode(source: NodeFSP.FileHandle, staging: NodeFSP.FileHandle) {
  return new Promise<void>((resolve, reject) => {
    const child = NodeChildProcess.spawn(
      copyCommand,
      [...copyModeFlags, "--", "/proc/self/fd/3", "/proc/self/fd/4"],
      { stdio: ["ignore", "ignore", "ignore", source.fd, staging.fd] },
    );
    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error("Cannot preserve external file permissions."));
    });
  });
}

// A read of a complete UTF-8 file issues a revision for this path and inode only.
// The RPC also requires terminal access. A revision alone grants no permission.
export function externalRevision(path: string, stat: NodeFS.Stats, bytes: Buffer) {
  return NodeCrypto.createHmac("sha256", key)
    .update(JSON.stringify([path, stat.dev, stat.ino]))
    .update(bytes)
    .digest("base64url");
}

function sameVersion(previous: NodeFS.Stats, current: NodeFS.Stats) {
  return (
    current.isFile() &&
    current.nlink === 1 &&
    current.dev === previous.dev &&
    current.ino === previous.ino &&
    current.size === previous.size &&
    current.mtimeMs === previous.mtimeMs &&
    current.ctimeMs === previous.ctimeMs
  );
}

export async function saveExternalFile(input: ProjectWriteFileInput, limit: number) {
  const { relativePath, contents } = input;
  const flags = NodeFS.constants;
  const handle = await NodeFSP.open(
    relativePath,
    flags.O_RDWR | (flags.O_NOFOLLOW ?? 0) | (flags.O_NONBLOCK ?? 0),
  );
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o7000) !== 0 || stat.size > limit)
      throw new Error("Invalid external file.");
    const previous = Buffer.alloc(stat.size + 1);
    const { bytesRead } = await handle.read(previous, 0, previous.length, 0);
    if (
      bytesRead !== stat.size ||
      !sameVersion(stat, await handle.stat()) ||
      externalRevision(relativePath, stat, previous.subarray(0, bytesRead)) !==
        input.externalRevision
    ) {
      throw new Error("The external file changed since it was opened.");
    }
    const bom = "\uFEFF";
    const next = Buffer.from(
      previous.subarray(0, 3).toString() === bom && !contents.startsWith(bom)
        ? bom + contents
        : contents,
    );
    if (next.length > limit || next.includes(0)) throw new Error("Invalid external text.");
    return await replaceExternalFile(relativePath, handle, stat, next);
  } finally {
    await handle.close();
  }
}

// The shared settings writer resolves symlinks and can create its destination.
// An external save must instead recheck the named file just before the rename.
async function replaceExternalFile(
  name: string,
  source: NodeFSP.FileHandle,
  original: NodeFS.Stats,
  next: Buffer,
) {
  const stagingPath = NodePath.join(
    NodePath.dirname(name),
    ".mesura-" + NodeCrypto.randomUUID() + ".tmp",
  );
  const staging = await NodeFSP.open(stagingPath, "wx", 0o600);
  try {
    let staged: NodeFS.Stats;
    try {
      await staging.writeFile(next);
      staged = await staging.stat();
      if (staged.uid !== original.uid || staged.gid !== original.gid) {
        await staging.chown(original.uid, original.gid);
      }
      await copyAccessMode(source, staging);
      await staging.sync();
    } finally {
      await staging.close();
    }
    if (
      (await NodeFSP.realpath(name)) !== name ||
      !sameVersion(original, await NodeFSP.lstat(name))
    ) {
      throw new Error("The external file changed during save.");
    }
    await NodeFSP.rename(stagingPath, name);
    return { relativePath: name, externalRevision: externalRevision(name, staged, next) };
  } catch (error) {
    await NodeFSP.unlink(stagingPath).catch(() => undefined);
    throw error;
  }
}
