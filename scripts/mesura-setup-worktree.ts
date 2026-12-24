// oxlint-disable effecttsgo/node-builtin-import -- runs before `vp i`, so only Node built-ins exist.
/**
 * Prepares this worktree: `node scripts/mesura-setup-worktree.ts`, by hand or as the project's
 * `Setup Worktree` action. Upstream's `setup-worktree.ts` expects its caller to set
 * `T3CODE_PROJECT_ROOT` and to have `vp` and the pinned Node on PATH. An agent's shell or a
 * server's PATH may have none of them, so this finds all three.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";

import { MissingToolchainError, pinnedNodeBinDirectory } from "./lib/mesura-toolchain.ts";

const [mainWorktree] = NodeChildProcess.execFileSync("git", ["worktree", "list", "--porcelain"], {
  cwd: import.meta.dirname,
  encoding: "utf8",
}).split("\n");
const projectRoot = process.env.T3CODE_PROJECT_ROOT || mainWorktree!.replace(/^worktree /u, "");

/** Nothing when this host lacks that Node: an install under a close one warns and still works. */
function pinnedNodePath(): string[] {
  try {
    return [pinnedNodeBinDirectory(NodePath.dirname(import.meta.dirname))];
  } catch (error) {
    if (!(error instanceof MissingToolchainError)) throw error;
    process.stderr.write(`WARNING: ${error.message}\n`);
    return [];
  }
}

process.env.T3CODE_PROJECT_ROOT = projectRoot;
// The main checkout's `vp` goes last, so a global Vite+ keeps precedence.
process.env.PATH = [
  ...pinnedNodePath(),
  process.env.PATH,
  NodePath.join(projectRoot, "node_modules", ".bin"),
]
  .filter(Boolean)
  .join(NodePath.delimiter);

// In this process, so its signal handling and `.t3/setup-*` markers keep working.
await import("./setup-worktree.ts");
