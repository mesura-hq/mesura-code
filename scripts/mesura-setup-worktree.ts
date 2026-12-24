// oxlint-disable effecttsgo/node-builtin-import -- runs before `vp i`, so only Node built-ins exist.
/**
 * Prepares this worktree: `node scripts/mesura-setup-worktree.ts`, by hand or as the project's
 * `Setup Worktree` action. Upstream's `setup-worktree.ts` expects its caller to set
 * `T3CODE_PROJECT_ROOT` and to have `vp` on PATH. Agents that run it by hand have neither, and a
 * host may have no global `vp`, so this finds both in the main checkout.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";

const [mainWorktree] = NodeChildProcess.execFileSync("git", ["worktree", "list", "--porcelain"], {
  cwd: import.meta.dirname,
  encoding: "utf8",
}).split("\n");
const projectRoot = process.env.T3CODE_PROJECT_ROOT || mainWorktree!.replace(/^worktree /u, "");

process.env.T3CODE_PROJECT_ROOT = projectRoot;
// Last, so a global Vite+ keeps precedence: it also selects the pinned Node.
process.env.PATH = [process.env.PATH, NodePath.join(projectRoot, "node_modules", ".bin")]
  .filter(Boolean)
  .join(NodePath.delimiter);

// In this process, so its signal handling and `.t3/setup-*` markers keep working.
await import("./setup-worktree.ts");
