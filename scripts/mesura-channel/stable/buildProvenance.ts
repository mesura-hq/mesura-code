// oxlint-disable effecttsgo/node-builtin-import -- Standalone build and checkout provenance verification runs directly under Node.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { isRecord, isValidRevision } from "./isolation.ts";

export const DEFAULT_REPO_ROOT = NodeURL.fileURLToPath(new URL("../../..", import.meta.url));
const SHA256_PATTERN = /^[0-9a-f]{64}$/u;

export interface CheckoutSourceIdentity {
  readonly repoRoot: string;
  readonly headCommitSha: string;
  readonly headTreeSha: string;
  readonly workingTreeSha: string;
  readonly dirty: boolean;
  readonly expectedRevision: string;
  readonly matched: boolean;
  readonly matchedBy: "working-tree" | "clean-head-commit" | "none";
  readonly candidatePathsFiltered: boolean;
}

export interface WebAssetsDigest {
  readonly directory: string;
  readonly bundleSha256: string;
  readonly indexHtmlSha256: string;
  readonly bundleFileCount: number;
  readonly indexHtmlMtimeMs: number;
  readonly freshAgainstSources?: boolean;
  readonly newestSourceMtimeMs?: number;
  readonly staleSourceFile?: string;
}

export interface PackagedBuildIdentity {
  readonly version: 1;
  readonly revision: string;
  readonly sourceIdentity: CheckoutSourceIdentity;
  readonly webAssets?: WebAssetsDigest;
  readonly packages: {
    readonly vigilia: {
      readonly packageId: string;
      readonly entrypointSha256: string;
    };
    readonly desktop: {
      readonly packageId: string;
      readonly entrypointSha256: string;
    };
  };
}

function runGit(
  repoRoot: string,
  args: ReadonlyArray<string>,
  options?: { readonly env?: Readonly<NodeJS.ProcessEnv>; readonly input?: string },
): { readonly ok: true; readonly stdout: string } | { readonly ok: false; readonly error: string } {
  const result = NodeChildProcess.spawnSync(
    "git",
    ["--no-optional-locks", "-C", repoRoot, ...args],
    {
      env: {
        ...process.env,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_ALLOW_PROTOCOL: "file",
        ...options?.env,
      },
      ...(options?.input === undefined ? {} : { input: options.input }),
      encoding: "utf8",
      timeout: 30_000,
      killSignal: "SIGKILL",
    },
  );
  if (result.error !== undefined) {
    return { ok: false, error: result.error.message };
  }
  if (result.status !== 0) {
    return {
      ok: false,
      error: (
        result.stderr ||
        result.stdout ||
        `git ${args[0] ?? ""} exited ${String(result.status)}`
      ).trim(),
    };
  }
  return { ok: true, stdout: result.stdout };
}

/**
 * Computes the verifiable git source identity of `repoRoot` using an isolated temporary git index
 * (`git read-tree HEAD` -> `git add` -> `git write-tree`). Never mutates `.git/index` and never
 * creates commits. Supports clean commits (commit SHA or tree SHA) and uncommitted candidate trees
 * (exact tree SHA matching `git write-tree`).
 */
export function computeCheckoutSourceIdentity(input: {
  readonly expectedRevision: string;
  readonly repoRoot?: string;
  readonly candidatePaths?: ReadonlyArray<string>;
  readonly candidatePathsFile?: string;
}):
  | { readonly ok: true; readonly identity: CheckoutSourceIdentity }
  | { readonly ok: false; readonly reason: string; readonly message: string } {
  const repoRoot = NodePath.resolve(input.repoRoot ?? DEFAULT_REPO_ROOT);
  if (!isValidRevision(input.expectedRevision)) {
    return {
      ok: false,
      reason: "invalid-revision",
      message: `Expected revision must be a 40-char hex SHA, got ${String(input.expectedRevision)}.`,
    };
  }

  let explicitPaths: Array<string> | undefined;
  if (input.candidatePaths !== undefined) {
    explicitPaths = input.candidatePaths.map((p) => p.trim()).filter((p) => p.length > 0);
  } else if (input.candidatePathsFile !== undefined) {
    try {
      const raw = NodeFS.readFileSync(input.candidatePathsFile, "utf8");
      explicitPaths = raw
        .split(/\r?\n/u)
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
    } catch (cause) {
      return {
        ok: false,
        reason: "candidate-paths-unreadable",
        message: `Failed to read candidate paths file ${input.candidatePathsFile}: ${cause instanceof Error ? cause.message : String(cause)}`,
      };
    }
  }

  const headCommit = runGit(repoRoot, ["rev-parse", "--verify", "HEAD"]);
  if (!headCommit.ok) {
    return {
      ok: false,
      reason: "source-checkout-unverifiable",
      message: `Could not read git HEAD in ${repoRoot}: ${headCommit.error}`,
    };
  }
  const headTree = runGit(repoRoot, ["rev-parse", "--verify", "HEAD^{tree}"]);
  if (!headTree.ok) {
    return {
      ok: false,
      reason: "source-checkout-unverifiable",
      message: `Could not read git HEAD^{tree} in ${repoRoot}: ${headTree.error}`,
    };
  }
  const headCommitSha = headCommit.stdout.trim();
  const headTreeSha = headTree.stdout.trim();

  const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mesura-git-index-"));
  const tempIndex = NodePath.join(tempDir, "index");
  try {
    const indexEnv = { GIT_INDEX_FILE: tempIndex };
    const readTree = runGit(repoRoot, ["read-tree", "HEAD"], { env: indexEnv });
    if (!readTree.ok) {
      return {
        ok: false,
        reason: "source-checkout-unverifiable",
        message: `git read-tree HEAD failed in ${repoRoot}: ${readTree.error}`,
      };
    }

    if (explicitPaths !== undefined) {
      if (explicitPaths.length > 0) {
        const addFiltered = runGit(
          repoRoot,
          ["add", "-A", "--pathspec-from-file=-", "--pathspec-file-nul"],
          { env: indexEnv, input: `${explicitPaths.join("\0")}\0` },
        );
        if (!addFiltered.ok) {
          return {
            ok: false,
            reason: "source-checkout-unverifiable",
            message: `git add candidate paths failed in ${repoRoot}: ${addFiltered.error}`,
          };
        }
      }
    } else {
      // Fast path: query only changed/untracked paths via `git status --porcelain=v1 -z` so
      // temp-index hashing takes ~50ms even on large monorepos instead of re-statting every file.
      const statusRes = runGit(repoRoot, [
        "status",
        "--porcelain=v1",
        "-z",
        "--untracked-files=all",
      ]);
      if (!statusRes.ok) {
        return {
          ok: false,
          reason: "source-checkout-unverifiable",
          message: `git status failed in ${repoRoot}: ${statusRes.error}`,
        };
      }
      const changedPaths: Array<string> = [];
      const entries = statusRes.stdout.split("\0");
      for (let i = 0; i < entries.length; i += 1) {
        const entry = entries[i]!;
        if (entry.length < 4) continue;
        const xy = entry.slice(0, 2);
        const pathA = entry.slice(3);
        if (pathA.length > 0) changedPaths.push(pathA);
        // Renames/copies carry a second NUL-terminated path token.
        if (xy.includes("R") || xy.includes("C")) {
          const pathB = entries[i + 1];
          if (pathB !== undefined && pathB.length > 0) {
            changedPaths.push(pathB);
          }
          i += 1;
        }
      }
      if (changedPaths.length > 0) {
        const addChanged = runGit(
          repoRoot,
          ["add", "-A", "--pathspec-from-file=-", "--pathspec-file-nul"],
          { env: indexEnv, input: `${changedPaths.join("\0")}\0` },
        );
        if (!addChanged.ok) {
          return {
            ok: false,
            reason: "source-checkout-unverifiable",
            message: `git add changed paths failed in ${repoRoot}: ${addChanged.error}`,
          };
        }
      }
    }

    const writeTree = runGit(repoRoot, ["write-tree"], { env: indexEnv });
    if (!writeTree.ok) {
      return {
        ok: false,
        reason: "source-checkout-unverifiable",
        message: `git write-tree failed in ${repoRoot}: ${writeTree.error}`,
      };
    }
    const workingTreeSha = writeTree.stdout.trim();
    const dirty = workingTreeSha !== headTreeSha;

    let matchedBy: CheckoutSourceIdentity["matchedBy"] = "none";
    if (input.expectedRevision === workingTreeSha) {
      matchedBy = "working-tree";
    } else if (!dirty && input.expectedRevision === headCommitSha) {
      matchedBy = "clean-head-commit";
    }

    return {
      ok: true,
      identity: {
        repoRoot,
        headCommitSha,
        headTreeSha,
        workingTreeSha,
        dirty,
        expectedRevision: input.expectedRevision,
        matched: matchedBy !== "none",
        matchedBy,
        candidatePathsFiltered: explicitPaths !== undefined,
      },
    };
  } finally {
    NodeFS.rmSync(tempDir, { recursive: true, force: true });
  }
}

function collectNewestSourceFile(
  repoRoot: string,
): { readonly mtimeMs: number; readonly relativePath: string } | undefined {
  const roots = [
    "apps/web/src",
    "apps/web/index.html",
    "apps/web/package.json",
    "packages/client-runtime/src",
    "packages/contracts/src",
    "packages/shared/src",
  ];
  let newest: { readonly mtimeMs: number; readonly relativePath: string } | undefined;

  const visit = (fullPath: string) => {
    let stat: NodeFS.Stats;
    try {
      stat = NodeFS.statSync(fullPath);
    } catch {
      return;
    }
    if (stat.isDirectory()) {
      const name = NodePath.basename(fullPath);
      if (name === "node_modules" || name === "dist" || name === ".git") return;
      for (const entry of NodeFS.readdirSync(fullPath)) {
        visit(NodePath.join(fullPath, entry));
      }
      return;
    }
    if (!stat.isFile()) return;
    const base = NodePath.basename(fullPath);
    if (base.includes(".test.") || base.includes(".spec.")) return;
    if (newest === undefined || stat.mtimeMs > newest.mtimeMs) {
      newest = {
        mtimeMs: stat.mtimeMs,
        relativePath: NodePath.relative(repoRoot, fullPath).split(NodePath.sep).join("/"),
      };
    }
  };

  for (const rel of roots) {
    visit(NodePath.join(repoRoot, rel));
  }
  return newest;
}

/**
 * Computes a deterministic content digest over `index.html` and all compiled non-`.map` files under
 * `assets/` in a built web directory (`apps/web/dist` or `<vigilia-package>/client`).
 * Excluding `.map` files and root dev-icon overrides makes `apps/web/dist` and `<vigilia>/client`
 * yield the exact same `bundleSha256` and `indexHtmlSha256` when built from the same web compile.
 */
export function computeWebAssetsDigest(
  directory: string,
  options?: { readonly checkFreshnessAgainstRepoRoot?: string },
):
  | { readonly ok: true; readonly digest: WebAssetsDigest }
  | { readonly ok: false; readonly reason: string; readonly message: string } {
  const resolvedDir = NodePath.resolve(directory);
  const indexPath = NodePath.join(resolvedDir, "index.html");
  let indexStat: NodeFS.Stats;
  try {
    indexStat = NodeFS.statSync(indexPath);
    if (!indexStat.isFile()) {
      return {
        ok: false,
        reason: "missing-web-dist",
        message: `Built web index.html is not a regular file at ${indexPath}.`,
      };
    }
  } catch {
    return {
      ok: false,
      reason: "missing-web-dist",
      message: `Built web index.html not found at ${indexPath}.`,
    };
  }

  const indexBytes = NodeFS.readFileSync(indexPath);
  const indexHtmlSha256 = NodeCrypto.createHash("sha256").update(indexBytes).digest("hex");

  const bundleFiles: Array<string> = ["index.html"];
  const assetsDir = NodePath.join(resolvedDir, "assets");
  if (NodeFS.existsSync(assetsDir) && NodeFS.statSync(assetsDir).isDirectory()) {
    const walkAssets = (current: string) => {
      for (const entry of NodeFS.readdirSync(current, { withFileTypes: true })) {
        const full = NodePath.join(current, entry.name);
        if (entry.isDirectory()) {
          walkAssets(full);
        } else if (entry.isFile()) {
          if (entry.name.endsWith(".map")) continue;
          const rel = NodePath.relative(resolvedDir, full).split(NodePath.sep).join("/");
          bundleFiles.push(rel);
        }
      }
    };
    walkAssets(assetsDir);
  }
  bundleFiles.sort();

  const bundleHash = NodeCrypto.createHash("sha256");
  for (const rel of bundleFiles) {
    const fileSha = NodeCrypto.createHash("sha256")
      .update(NodeFS.readFileSync(NodePath.join(resolvedDir, rel)))
      .digest("hex");
    bundleHash.update(`${rel}\0${fileSha}\n`);
  }
  const bundleSha256 = bundleHash.digest("hex");

  let freshAgainstSources: boolean | undefined;
  let newestSourceMtimeMs: number | undefined;
  let staleSourceFile: string | undefined;
  if (options?.checkFreshnessAgainstRepoRoot !== undefined) {
    const newest = collectNewestSourceFile(NodePath.resolve(options.checkFreshnessAgainstRepoRoot));
    if (newest !== undefined) {
      newestSourceMtimeMs = Math.round(newest.mtimeMs);
      freshAgainstSources = newest.mtimeMs <= indexStat.mtimeMs;
      if (!freshAgainstSources) {
        staleSourceFile = newest.relativePath;
      }
    } else {
      freshAgainstSources = true;
    }
  }

  return {
    ok: true,
    digest: {
      directory: resolvedDir,
      bundleSha256,
      indexHtmlSha256,
      bundleFileCount: bundleFiles.length,
      indexHtmlMtimeMs: Math.round(indexStat.mtimeMs),
      ...(freshAgainstSources === undefined ? {} : { freshAgainstSources }),
      ...(newestSourceMtimeMs === undefined ? {} : { newestSourceMtimeMs }),
      ...(staleSourceFile === undefined ? {} : { staleSourceFile }),
    },
  };
}

export function isValidCheckoutSourceIdentity(
  raw: unknown,
  expectedRevision?: string,
): raw is CheckoutSourceIdentity {
  if (!isRecord(raw)) return false;
  if (
    typeof raw.repoRoot !== "string" ||
    raw.repoRoot.trim() === "" ||
    !isValidRevision(raw.headCommitSha) ||
    !isValidRevision(raw.headTreeSha) ||
    !isValidRevision(raw.workingTreeSha) ||
    typeof raw.dirty !== "boolean" ||
    !isValidRevision(raw.expectedRevision) ||
    typeof raw.matched !== "boolean" ||
    (raw.matchedBy !== "working-tree" &&
      raw.matchedBy !== "clean-head-commit" &&
      raw.matchedBy !== "none")
  ) {
    return false;
  }
  if (!raw.matched || raw.matchedBy === "none") return false;
  if (raw.dirty && raw.matchedBy !== "working-tree") return false;
  if (raw.matchedBy === "working-tree" && raw.expectedRevision !== raw.workingTreeSha) return false;
  if (
    raw.matchedBy === "clean-head-commit" &&
    (raw.dirty || raw.expectedRevision !== raw.headCommitSha)
  ) {
    return false;
  }
  if (expectedRevision !== undefined && raw.expectedRevision !== expectedRevision) return false;
  return true;
}

export function isValidWebAssetsDigest(raw: unknown): raw is WebAssetsDigest {
  return (
    isRecord(raw) &&
    typeof raw.directory === "string" &&
    raw.directory.trim() !== "" &&
    typeof raw.bundleSha256 === "string" &&
    SHA256_PATTERN.test(raw.bundleSha256) &&
    typeof raw.indexHtmlSha256 === "string" &&
    SHA256_PATTERN.test(raw.indexHtmlSha256) &&
    typeof raw.bundleFileCount === "number" &&
    Number.isInteger(raw.bundleFileCount) &&
    raw.bundleFileCount >= 1
  );
}
