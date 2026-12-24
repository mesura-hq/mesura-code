// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/extends-native-error -- Synchronous Git calls for plain CLIs; no Effect runtime or failure channel.
import * as NodeChildProcess from "node:child_process";

/** The check could not run. A CLI reports it apart from findings: silence is not a pass. */
export class ToolingFailure extends Error {}

export interface GitRepository {
  readonly git: (args: ReadonlyArray<string>, environment?: NodeJS.ProcessEnv) => string;
  readonly gitPaths: (args: ReadonlyArray<string>) => string[];
}

export function openGitRepository(root: string): GitRepository {
  const git: GitRepository["git"] = (args, environment = process.env) => {
    const result = NodeChildProcess.spawnSync("git", args, {
      cwd: root,
      encoding: "utf8",
      env: environment,
      maxBuffer: 256 * 1024 * 1024,
    });
    if (result.status !== 0) {
      throw new ToolingFailure(`git ${args.join(" ")} failed: ${result.stderr.trim()}`);
    }
    return result.stdout;
  };
  /**
   * NUL-separated, so a path with spaces, quotes or non-ASCII survives unquoted.
   * `-z` goes right after the subcommand: after `--` Git reads it as a pathspec,
   * matches nothing, and the whole gate passes on an empty change set.
   */
  const gitPaths: GitRepository["gitPaths"] = ([subcommand, ...args]) =>
    git([subcommand!, "-z", ...args])
      .split("\0")
      .filter((file) => file.length > 0);
  return { git, gitPaths };
}
