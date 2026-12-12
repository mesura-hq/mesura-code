// @effect-diagnostics nodeBuiltinImport:off - bind a revision to the opened descriptor and its exact bytes.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";

import type { ProjectWriteFileInput } from "@t3tools/contracts";

const key = NodeCrypto.randomBytes(32);

// A read of a complete UTF-8 file issues a revision for this path and inode only.
// The RPC also requires terminal access. A revision alone grants no permission.
export function externalRevision(path: string, stat: NodeFS.Stats, bytes: Buffer) {
  return NodeCrypto.createHmac("sha256", key)
    .update(JSON.stringify([path, stat.dev, stat.ino]))
    .update(bytes)
    .digest("base64url");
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
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit)
      throw new Error("Invalid external file.");
    const previous = Buffer.alloc(stat.size);
    const { bytesRead } = await handle.read(previous, 0, stat.size, 0);
    if (
      bytesRead !== stat.size ||
      externalRevision(relativePath, stat, previous) !== input.externalRevision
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
    // Never reopen or truncate by name after validating the file.
    await handle.writeFile(next);
    await handle.truncate(next.length);
    return { relativePath, externalRevision: externalRevision(relativePath, stat, next) };
  } finally {
    await handle.close();
  }
}
