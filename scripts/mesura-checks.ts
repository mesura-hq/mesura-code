// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date -- A plain CLI over git and the repository toolchain; no Effect runtime.
/**
 * AGENTS.md `Deterministic Checks`, one per run. `<base>` defaults to the merge base with `origin/main`;
 * untracked files count as changed. Finds `vp` and Node itself. Type-checks one package at a time under
 * a host-wide lock with a hard kill: parallel TypeScript 7 `tsc` runs exhausted host memory, and it can
 * ignore SIGTERM.
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  type LintDiagnostic,
  type WorkspacePackage,
  declaredReverts,
  findUndoneMerges,
  packagesOwningChanges,
  packagesToTypecheck,
  parseChangedLineRanges,
  readWorkspacePackages,
  selectReportableDiagnostics,
  withoutTypecheckSuggestions,
} from "./lib/mesura-checks.ts";
import { MissingToolchainError, toolchainEnvironment } from "./lib/mesura-toolchain.ts";

const EXIT_CLEAN = 0;
const EXIT_FINDINGS = 1;
const EXIT_TOOLING_FAILURE = 2;

/** Paths this repository never checks: vendored references and the file manager subtree. */
const EXCLUDED_PREFIXES = [".repos/", "vendor/"];
const LINTABLE_EXTENSIONS = /\.(?:[cm]?[jt]sx?)$/u;
const TYPECHECK_LOCK = "/tmp/mesura-typecheck.lock";
const TYPECHECK_TIMEOUT_SECONDS = 900;
/** How many merges back `reverts` looks. A branch rarely starts further behind `main`. */
const REVERT_SEARCH_DEPTH = 20;

/** `vp` prints this after every built-in `fmt` and `lint` run; it is noise here. */
const VITE_PLUS_BUILTIN_NOTE = /as a Vite\+ built-in command/u;

const repositoryRoot = NodePath.resolve(import.meta.dirname, "..");

// oxlint-disable-next-line effecttsgo/extends-native-error -- This synchronous CLI catches ToolingFailure at main; it never enters an Effect failure channel.
class ToolingFailure extends Error {}

function git(args: ReadonlyArray<string>): string {
  const result = NodeChildProcess.spawnSync("git", args, {
    cwd: repositoryRoot,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
  if (result.status !== 0) {
    throw new ToolingFailure(`git ${args.join(" ")} failed: ${result.stderr.trim()}`);
  }
  return result.stdout;
}

interface RunResult {
  /** `null` when a signal ended the process. */
  readonly status: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly output: string;
}

function run(
  command: string,
  args: ReadonlyArray<string>,
  environment: NodeJS.ProcessEnv,
): RunResult {
  const result = NodeChildProcess.spawnSync(command, args, {
    cwd: repositoryRoot,
    env: environment,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
  if (result.error !== undefined) {
    throw new ToolingFailure(`${command} could not start: ${result.error.message}`);
  }
  const output = `${result.stdout}${result.stderr}`
    .split("\n")
    .filter((line) => !VITE_PLUS_BUILTIN_NOTE.test(line))
    .join("\n");
  return { status: result.status, signal: result.signal, output };
}

/** A tool's own exit: 0 clean, 1 its findings; anything else means it did not finish. */
function classifyToolExit(command: string, result: RunResult): number {
  if (result.status === 0) return EXIT_CLEAN;
  if (result.status === 1) return EXIT_FINDINGS;
  process.stderr.write(
    `tooling failure: ${command} ended with ${result.signal ?? `exit ${result.status}`}\n`,
  );
  return EXIT_TOOLING_FAILURE;
}

/** The worse of two exit codes: a tooling failure outranks findings, findings outrank clean. */
function worseExit(left: number, right: number): number {
  const rank = (code: number) =>
    code === EXIT_TOOLING_FAILURE ? 2 : code === EXIT_FINDINGS ? 1 : 0;
  return rank(left) >= rank(right) ? left : right;
}

function hasCommand(command: string): boolean {
  return NodeChildProcess.spawnSync("sh", ["-c", `command -v ${command}`]).status === 0;
}

function defaultBase(): string {
  const result = NodeChildProcess.spawnSync("git", ["merge-base", "HEAD", "origin/main"], {
    cwd: repositoryRoot,
    encoding: "utf8",
  });
  return result.status === 0 ? result.stdout.trim() : "HEAD";
}

function isChecked(repositoryPath: string): boolean {
  return !EXCLUDED_PREFIXES.some((prefix) => repositoryPath.startsWith(prefix));
}

interface ChangeSet {
  readonly base: string;
  /** Changed or new files that still exist, repository-relative: fmt and lint read these. */
  readonly files: string[];
  /** Every changed path, deleted ones and both sides of a rename included: typecheck reads these. */
  readonly changedPaths: string[];
  /** Untracked files: every line of them is new. */
  readonly newFiles: Set<string>;
}

/**
 * NUL-separated, so a path with spaces, quotes or non-ASCII survives unquoted.
 * `-z` goes right after the subcommand: after `--` Git reads it as a pathspec,
 * matches nothing, and the whole gate passes on an empty change set.
 */
function gitPaths([subcommand, ...args]: ReadonlyArray<string>): string[] {
  return git([subcommand!, "-z", ...args])
    .split("\0")
    .filter((file) => file.length > 0);
}

function readChangeSet(base: string): ChangeSet {
  git(["rev-parse", "--verify", "--quiet", `${base}^{commit}`]);
  // --no-renames reports a rename as a deletion plus an addition, so the old
  // path's package is selected too.
  const changed = gitPaths(["diff", "--name-only", "--no-renames", base, "--"]);
  const untracked = gitPaths(["ls-files", "--others", "--exclude-standard"]);
  const changedPaths = [...new Set([...changed, ...untracked])].filter(isChecked).sort();
  const files = changedPaths.filter((file) =>
    NodeFS.existsSync(NodePath.join(repositoryRoot, file)),
  );
  return { base, files, changedPaths, newFiles: new Set(untracked) };
}

const IMPORTABLE_SOURCE = /\.(?:[cm]?[jt]sx?)$/u;

/**
 * Files anywhere in the repository whose text names a changed source file by its
 * repository path without the extension, which is how a relative import across a
 * package boundary reads (`../../scripts/lib/public-config.ts`). A comment that
 * names the path also matches; the cost is one extra package typechecked.
 */
function filesNamingChangedSources(changedPaths: ReadonlyArray<string>): string[] {
  const needles = changedPaths
    .filter((file) => IMPORTABLE_SOURCE.test(file))
    .map((file) => file.replace(IMPORTABLE_SOURCE, ""));
  if (needles.length === 0) return [];
  const result = NodeChildProcess.spawnSync(
    "git",
    [
      "grep",
      "-l",
      "-z",
      "-F",
      ...needles.flatMap((needle) => ["-e", needle]),
      "--",
      "*.ts",
      "*.tsx",
      "*.mts",
      "*.cts",
      "*.js",
      "*.mjs",
    ],
    { cwd: repositoryRoot, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  // git grep exits 1 when nothing matches.
  if (result.status !== 0 && result.status !== 1) {
    throw new ToolingFailure(`git grep failed: ${result.stderr.trim()}`);
  }
  return result.stdout.split("\0").filter((file) => file.length > 0 && isChecked(file));
}

function checkFormat(changeSet: ChangeSet | "all", environment: NodeJS.ProcessEnv): number {
  const files = changeSet === "all" ? [] : changeSet.files;
  if (changeSet !== "all" && files.length === 0) {
    process.stdout.write("fmt: no changed files\n");
    return EXIT_CLEAN;
  }
  const result = run(
    "vp",
    ["fmt", "--check", "--no-error-on-unmatched-pattern", ...files],
    environment,
  );
  process.stdout.write(result.output);
  return classifyToolExit("vp fmt", result);
}

function lintBatch(files: string[], environment: NodeJS.ProcessEnv): LintDiagnostic[] {
  const result = run("effect-tsgo", ["vp", "lint", "--format", "json", ...files], environment);
  const jsonText = result.output.slice(
    result.output.indexOf("{"),
    result.output.lastIndexOf("}") + 1,
  );
  let parsed: {
    diagnostics: Array<{
      filename: string;
      severity: "error" | "warning";
      code?: string;
      message: string;
      labels?: Array<{ span?: { line?: number } }>;
    }>;
  };
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    throw new ToolingFailure(`vp lint did not return JSON:\n${result.output.slice(0, 2000)}`);
  }
  return parsed.diagnostics.map((diagnostic) => ({
    filename: diagnostic.filename,
    line: diagnostic.labels?.[0]?.span?.line ?? 0,
    severity: diagnostic.severity,
    code: diagnostic.code ?? "syntax",
    message: diagnostic.message,
  }));
}

function checkLint(changeSet: ChangeSet | "all", environment: NodeJS.ProcessEnv): number {
  if (changeSet === "all") {
    // Errors only, as CI's `vp check` fails: the repository carries upstream warnings.
    const result = run(
      "effect-tsgo",
      ["vp", "lint", "--report-unused-disable-directives"],
      environment,
    );
    process.stdout.write(result.output);
    return classifyToolExit("vp lint", result);
  }
  const files = changeSet.files.filter((file) => LINTABLE_EXTENSIONS.test(file));
  if (files.length === 0) {
    process.stdout.write("lint: no changed source files\n");
    return EXIT_CLEAN;
  }
  // A sync can touch thousands of files. The type-aware linter retains the ASTs
  // for each invocation, so release them between batches on shared hosts.
  const diagnostics: LintDiagnostic[] = [];
  const batchSize = 400;
  for (let offset = 0; offset < files.length; offset += batchSize) {
    const batch = files.slice(offset, offset + batchSize);
    diagnostics.push(...lintBatch(batch, environment));
  }
  const changedLines = parseChangedLineRanges(
    git([
      "-c",
      "core.quotePath=false",
      "diff",
      "--unified=0",
      "--no-color",
      "--no-ext-diff",
      "--src-prefix=a/",
      "--dst-prefix=b/",
      changeSet.base,
      "--",
      ...files,
    ]),
  );
  const reportable = selectReportableDiagnostics(diagnostics, changedLines, changeSet.newFiles);
  for (const diagnostic of reportable) {
    process.stdout.write(
      `${diagnostic.filename}:${diagnostic.line} ${diagnostic.severity} ${diagnostic.code}: ${diagnostic.message}\n`,
    );
  }
  const hidden = diagnostics.length - reportable.length;
  process.stdout.write(
    `lint: ${reportable.length} finding(s) on changed lines${hidden > 0 ? `, ${hidden} older warning(s) in the same files not shown` : ""}\n`,
  );
  return reportable.length === 0 ? EXIT_CLEAN : EXIT_FINDINGS;
}

function checkTypes(
  changeSet: ChangeSet | "all",
  includeDependents: boolean,
  environment: NodeJS.ProcessEnv,
): number {
  let packages: WorkspacePackage[];
  try {
    packages = readWorkspacePackages(repositoryRoot).filter((candidate) =>
      isChecked(`${candidate.directory}/`),
    );
  } catch (error) {
    throw new ToolingFailure(`cannot read the workspace: ${(error as Error).message}`);
  }
  const selected =
    changeSet === "all"
      ? packages.filter((candidate) => candidate.typecheckScript !== undefined)
      : includeDependents
        ? packagesToTypecheck(
            packages,
            changeSet.changedPaths,
            filesNamingChangedSources(changeSet.changedPaths),
          )
        : packagesOwningChanges(packages, changeSet.changedPaths);
  if (changeSet !== "all" && !includeDependents) {
    process.stdout.write(
      "typecheck: packages that own a changed file; CI's Lint job type-checks the whole workspace\n",
    );
  }
  if (selected.length === 0) {
    process.stdout.write("typecheck: no workspace package owns a changed file\n");
    return EXIT_CLEAN;
  }
  // Every package must hold the host-wide lock and have a hard timeout.
  for (const command of ["flock", "timeout"]) {
    if (!hasCommand(command)) {
      throw new ToolingFailure(`typecheck requires ${command} to bound shared-host resources`);
    }
  }
  const lock = ["flock", TYPECHECK_LOCK];
  const timeout = ["timeout", "-k", "30", String(TYPECHECK_TIMEOUT_SECONDS)];
  let worst = EXIT_CLEAN;
  for (const workspacePackage of selected) {
    const usesPlainTsc = /^(?:tsc|effect-tsgo (?:tsc|tsrs)) --noEmit$/u.test(
      workspacePackage.typecheckScript ?? "",
    );
    const command = usesPlainTsc
      ? [
          "env",
          "GOMEMLIMIT=1536MiB",
          "effect-tsgo",
          "tsc",
          "--checkers",
          "1",
          "-p",
          `${workspacePackage.directory}/tsconfig.json`,
          "--noEmit",
        ]
      : ["vp", "run", "--filter", workspacePackage.name, "typecheck"];
    const [executable, ...args] = [...lock, ...timeout, ...command];
    const startedAt = Date.now();
    const result = run(executable!, args, environment);
    const seconds = Math.round((Date.now() - startedAt) / 1000);
    const output = withoutTypecheckSuggestions(result.output).trim();
    // 124 and 137 are `timeout`'s own exits: the check did not finish, so its
    // silence is not a pass and its kill is not a type error.
    const timedOut = result.status === 124 || result.status === 137 || result.signal !== null;
    const outcome =
      result.status === 0 ? EXIT_CLEAN : timedOut ? EXIT_TOOLING_FAILURE : EXIT_FINDINGS;
    const verdict =
      outcome === EXIT_CLEAN ? "ok" : timedOut ? "timed out (tooling failure)" : "errors";
    process.stdout.write(`typecheck ${workspacePackage.directory}: ${verdict} (${seconds}s)\n`);
    if (outcome === EXIT_FINDINGS && output.length > 0) process.stdout.write(`${output}\n`);
    worst = worseExit(worst, outcome);
  }
  return worst;
}

/**
 * Fails when the change puts most of a recent merge's files back to their earlier version, unless
 * one of its commits declares that revert. Nothing else notices: the resulting tree is one that
 * `main` really had, so it compiles, lints and passes its own tests.
 */
function checkReverts(changeSet: ChangeSet): number {
  const merges = git([
    "log",
    "--first-parent",
    "--merges",
    `--max-count=${REVERT_SEARCH_DEPTH}`,
    "--format=%H%x09%s",
    changeSet.base,
  ])
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => {
      const [commit, subject] = line.split("\t") as [string, string];
      const before = `${commit}^1`;
      return {
        commit,
        subject,
        touchedPaths: gitPaths(["diff", "--name-only", "--no-renames", before, commit, "--"]),
        pathsUnlikeBefore: new Set(gitPaths(["diff", "--name-only", "--no-renames", before, "--"])),
      };
    });
  if (merges.length === 0) {
    throw new ToolingFailure(`no merge is reachable from ${changeSet.base}: fetch more history`);
  }
  const declared = declaredReverts(git(["log", "--format=%B", `${changeSet.base}..HEAD`]));
  const isDeclared = (merge: string) =>
    declared.some((reverted) =>
      git(["rev-list", `${merge}^1..${merge}`])
        .split("\n")
        .some((commit) => commit.startsWith(reverted)),
    );
  const undone = findUndoneMerges(merges, new Set(changeSet.changedPaths)).filter(
    ({ commit }) => !isDeclared(commit),
  );
  for (const { commit, subject, undonePaths, touchedCount } of undone) {
    process.stdout.write(
      [
        `reverts: this change undoes ${commit.slice(0, 11)} "${subject}"`,
        `  ${undonePaths.length} of its ${touchedCount} files are back to their version from before it:`,
        ...undonePaths.slice(0, 5).map((path) => `    ${path}`),
        "  By accident, as after `git fetch` and `git reset --soft origin/main`: reset to the branch's",
        "  old base from `git reflog` instead, commit, then rebase.",
        "  On purpose: use `git revert`, whose message this check accepts.",
        "",
      ].join("\n"),
    );
  }
  process.stdout.write(`reverts: ${undone.length} of the last ${merges.length} merges undone\n`);
  return undone.length === 0 ? EXIT_CLEAN : EXIT_FINDINGS;
}

function checkUnusedCode(environment: NodeJS.ProcessEnv): number {
  // knip's file and dependency checks are repository-wide by nature; CI runs this first.
  const result = run("vp", ["run", "knip:check"], environment);
  process.stdout.write(result.output);
  return classifyToolExit("knip", result);
}

function main(argv: ReadonlyArray<string>): number {
  const includeDependents = argv.includes("--dependents");
  const [check, target] = argv.filter((argument) => argument !== "--dependents");
  const usage =
    "usage: node scripts/mesura-checks.ts <fmt|lint|typecheck|reverts|knip> [<base> | --all] [--dependents]\n";
  if (check === undefined || check === "--help" || check === "-h") {
    process.stdout.write(usage);
    return check === undefined ? EXIT_TOOLING_FAILURE : EXIT_CLEAN;
  }
  // Only git: CI runs it before the toolchain is installed.
  if (check === "reverts" && target !== "--all") {
    return checkReverts(readChangeSet(target ?? defaultBase()));
  }
  const environment = toolchainEnvironment(repositoryRoot);
  if (check === "knip") return checkUnusedCode(environment);
  const changeSet = target === "--all" ? "all" : readChangeSet(target ?? defaultBase());
  switch (check) {
    case "fmt":
      return checkFormat(changeSet, environment);
    case "lint":
      return checkLint(changeSet, environment);
    case "typecheck":
      return checkTypes(changeSet, includeDependents, environment);
    default:
      process.stderr.write(usage);
      return EXIT_TOOLING_FAILURE;
  }
}

try {
  process.exitCode = main(process.argv.slice(2));
} catch (error) {
  if (!(error instanceof ToolingFailure || error instanceof MissingToolchainError)) throw error;
  process.stderr.write(`tooling failure: ${error.message}\n`);
  process.exitCode = EXIT_TOOLING_FAILURE;
}
