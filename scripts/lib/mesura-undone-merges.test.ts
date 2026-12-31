// oxlint-disable effecttsgo/node-builtin-import -- Builds real Git histories on disk; the check reads nothing else.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { openGitRepository } from "./mesura-git.ts";
import { findUndoneMerges } from "./mesura-undone-merges.ts";

let directory: string;
let root: string;

const gitAt = (cwd: string, ...args: ReadonlyArray<string>): string =>
  openGitRepository(cwd)
    .git(["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args])
    .trim();
const git = (...args: ReadonlyArray<string>): string => gitAt(root, ...args);

const write = (path: string, content: string): void => {
  const file = NodePath.join(root, path);
  NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
  NodeFS.writeFileSync(file, content);
};

const commitAll = (message: string): string => {
  git("add", "--all");
  git("commit", "--quiet", "--message", message);
  return git("rev-parse", "HEAD");
};

/** Merges one branch into `main`, one commit per change, and returns those commits. */
const mergeBranch = (name: string, ...changes: ReadonlyArray<() => void>): string[] => {
  git("switch", "--quiet", "--create", name);
  const commits = changes.map((change, index) => {
    change();
    return commitAll(`${name} ${index}`);
  });
  git("switch", "--quiet", "main");
  git("merge", "--quiet", "--no-ff", "--message", `Merge ${name}`, name);
  return commits;
};

const undoneSubjects = (base = "main"): string[] =>
  findUndoneMerges(root, base).undone.map(({ subject }) => subject);

beforeEach(() => {
  directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "mesura-undone-merges-"));
  root = NodePath.join(directory, "repository");
  NodeFS.mkdirSync(root);
  git("init", "--quiet", "--initial-branch=main");
  write("old-name.ts", "export const kept = 1;\n");
  write("retired.ts", "export const retired = 1;\n");
  write("vendor/lib.c", "int version = 1;\n");
  commitAll("start");
});

afterEach(() => {
  NodeFS.rmSync(directory, { recursive: true, force: true });
});

describe("findUndoneMerges", () => {
  it("reports the merges a branch undoes by committing its old tree on a newer main", () => {
    git("switch", "--quiet", "--create", "speech");
    write("speech.ts", "export const speech = 1;\n");
    commitAll("speech");
    git("switch", "--quiet", "main");
    mergeBranch("usage", () => {
      write("usage/a.ts", "a\n");
      write("usage/b c.ts", "b\n");
    });
    git("switch", "--quiet", "speech");
    git("reset", "--quiet", "--soft", "main");

    expect(undoneSubjects()).toEqual(["Merge usage"]);
    git("commit", "--quiet", "--message", "speech, combined");
    expect(findUndoneMerges(root, "main").undone).toEqual([
      expect.objectContaining({
        undonePaths: ["usage/a.ts", "usage/b c.ts"],
        touchedCount: 2,
      }),
    ]);
  });

  it("sees a file that a merge deleted come back before Git tracks it", () => {
    mergeBranch("retire", () => NodeFS.rmSync(NodePath.join(root, "retired.ts")));
    write("retired.ts", "export const retired = 1;\n");

    expect(undoneSubjects()).toEqual(["Merge retire"]);
    expect(git("status", "--porcelain")).toBe("?? retired.ts");
  });

  it("counts vendored files, which the other checks skip", () => {
    mergeBranch("sync", () => write("vendor/lib.c", "int version = 2;\n"));
    write("vendor/lib.c", "int version = 1;\n");

    expect(undoneSubjects()).toEqual(["Merge sync"]);
  });

  it("accepts further work on a merge's files, and the removal of a file it renamed", () => {
    mergeBranch("rename", () => git("mv", "old-name.ts", "new-name.ts"));
    mergeBranch("usage", () => write("usage.ts", "a\n"));
    write("usage.ts", "b\n");
    git("rm", "--quiet", "new-name.ts");

    expect(undoneSubjects()).toEqual([]);
  });

  it("accepts a declared revert of a merge", () => {
    mergeBranch("usage", () => write("usage.ts", "a\n"));
    git("switch", "--quiet", "--create", "revert");
    git("revert", "--no-edit", "--mainline", "1", "main");

    expect(undoneSubjects()).toEqual([]);
  });

  it("limits a declared revert of one commit to the files of that commit", () => {
    const [first] = mergeBranch(
      "usage",
      () => write("one.ts", "1\n"),
      () => {
        write("two.ts", "2\n");
        write("three.ts", "3\n");
      },
    );
    git("switch", "--quiet", "--create", "revert");
    git("revert", "--no-edit", first!);
    expect(undoneSubjects()).toEqual([]);

    git("rm", "--quiet", "two.ts", "three.ts");
    commitAll("tidy");
    expect(undoneSubjects()).toEqual(["Merge usage"]);
  });

  it("does not let a declared revert excuse a later merge of the same file", () => {
    const lines = (first: string, last: string) => `${first}\n${"kept\n".repeat(20)}${last}\n`;
    write("shared.ts", lines("a", "z"));
    commitAll("shared");
    const [first] = mergeBranch("first", () => write("shared.ts", lines("b", "z")));
    mergeBranch("second", () => write("shared.ts", lines("b", "y")));
    git("switch", "--quiet", "--create", "revert");
    git("revert", "--no-edit", first!);
    write("shared.ts", lines("b", "z"));
    commitAll("tidy");

    expect(undoneSubjects()).toEqual(["Merge second"]);
  });

  it("does not blame a change for a merge that main itself undid", () => {
    mergeBranch("usage", () => write("usage.ts", "a\n"));
    git("rm", "--quiet", "usage.ts");
    commitAll("undo on main");
    write("speech.ts", "export const speech = 1;\n");

    expect(undoneSubjects()).toEqual([]);
  });

  it("fails instead of passing when the history stops before the merges it must search", () => {
    mergeBranch("usage", () => write("usage.ts", "a\n"));
    for (const step of ["1", "2", "3"]) {
      write("direct.ts", step);
      commitAll(`direct ${step}`);
    }
    mergeBranch("speech", () => write("speech.ts", "a\n"));
    const shallow = NodePath.join(directory, "shallow");
    git("clone", "--quiet", "--depth", "3", `file://${root}`, shallow);

    expect(findUndoneMerges(root, "main").searchedCount).toBe(2);
    expect(findUndoneMerges(root, "main~5").searchedCount).toBe(0);
    expect(() => findUndoneMerges(shallow, "main")).toThrow(/only 1 of the last 20 merges/u);
  });
});
