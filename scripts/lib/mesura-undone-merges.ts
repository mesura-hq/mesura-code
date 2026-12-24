// oxlint-disable effecttsgo/node-builtin-import -- Reads a repository through Git for a plain CLI; no Effect runtime.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { type GitRepository, openGitRepository, ToolingFailure } from "./mesura-git.ts";

/** How many merges back to look. A branch rarely starts further behind `main`. */
const SEARCH_DEPTH = 20;

/**
 * More than this share of a merge's paths restored means the merge is undone. Ordinary work stays
 * below it: the highest share in 57 merges of this repository was 0.27, and the commit that undid a
 * whole unrelated pull request restored 0.62. Exactly half is allowed, because a rename is two
 * paths and deleting the renamed file restores one of them.
 */
const UNDONE_SHARE = 0.5;

export interface UndoneMerge {
  readonly commit: string;
  readonly subject: string;
  readonly undonePaths: ReadonlyArray<string>;
  readonly touchedCount: number;
}

export interface UndoneMergeSearch {
  readonly undone: ReadonlyArray<UndoneMerge>;
  readonly searchedCount: number;
}

/**
 * The working tree as a Git tree, untracked files included: a file that a merge deleted can come
 * back as one. Built in a copy of the index, so the real index stays as it is.
 */
function candidateTree(root: string, { git }: GitRepository): string {
  if (git(["--no-optional-locks", "status", "--porcelain"]).length === 0) return "HEAD";
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mesura-candidate-"));
  try {
    const index = NodePath.join(directory, "index");
    const realIndex = git(["rev-parse", "--git-path", "index"]).trim();
    NodeFS.copyFileSync(NodePath.resolve(root, realIndex), index);
    const environment = { ...process.env, GIT_INDEX_FILE: index };
    git(["add", "--all"], environment);
    return git(["write-tree"], environment).trim();
  } finally {
    NodeFS.rmSync(directory, { recursive: true, force: true });
  }
}

/** The commits a message declares reverted, in the words `git revert` writes. */
function declaredReverts(commitMessages: string): string[] {
  return [...commitMessages.matchAll(/\bThis reverts commit ([0-9a-f]{7,40})\b/gu)].map(
    ([, commit]) => commit!,
  );
}

/**
 * The recent merges of `base` that the candidate puts back to the version from before them. A
 * revert that a commit message declares is deliberate, for the paths of the commit it names only.
 */
export function findUndoneMerges(root: string, base: string): UndoneMergeSearch {
  const repository = openGitRepository(root);
  const { git, gitPaths } = repository;
  const changedPaths = (from: string, to: string) =>
    gitPaths(["diff", "--name-only", "--no-renames", from, to, "--"]);

  git(["rev-parse", "--verify", `${base}^{commit}`]);
  const merges = git([
    "log",
    "--first-parent",
    "--merges",
    `--max-count=${SEARCH_DEPTH}`,
    "--format=%H%x09%s",
    base,
  ])
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => line.split("\t") as [string, string]);
  const historyIsCut = git(["rev-parse", "--is-shallow-repository"]).trim() === "true";
  if (historyIsCut && merges.length < SEARCH_DEPTH) {
    throw new ToolingFailure(
      `only ${merges.length} of the last ${SEARCH_DEPTH} merges are reachable from ${base}: fetch more history`,
    );
  }

  const candidate = candidateTree(root, repository);
  // Only the candidate's own changes: a merge that the base itself undid is not its doing.
  const candidatePaths = new Set(changedPaths(base, candidate));
  const reverts = declaredReverts(git(["log", "--format=%B", `${base}..HEAD`]));
  /** Per merge: a later merge of the same file is not part of the revert that names this one. */
  const deliberatelyRevertedPaths = (merge: string): ReadonlySet<string> => {
    if (reverts.length === 0) return new Set();
    const mergedCommits = git(["rev-list", `${merge}^1..${merge}`]).split("\n");
    return new Set(
      mergedCommits
        .filter((commit) => reverts.some((reverted) => commit.startsWith(reverted)))
        .flatMap((commit) => changedPaths(`${commit}^1`, commit)),
    );
  };

  const undone = merges.flatMap(([commit, subject]) => {
    const before = `${commit}^1`;
    const touchedPaths = changedPaths(before, commit);
    const pathsUnlikeBefore = new Set(changedPaths(before, candidate));
    const deliberatePaths = deliberatelyRevertedPaths(commit);
    const undonePaths = touchedPaths.filter(
      (path) =>
        candidatePaths.has(path) && !pathsUnlikeBefore.has(path) && !deliberatePaths.has(path),
    );
    return undonePaths.length > touchedPaths.length * UNDONE_SHARE
      ? [{ commit, subject, undonePaths, touchedCount: touchedPaths.length }]
      : [];
  });
  return { undone, searchedCount: merges.length };
}
