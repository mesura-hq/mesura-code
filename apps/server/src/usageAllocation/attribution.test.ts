import { assert, describe, it } from "@effect/vitest";

import { type AttributionProject, type AttributionThread, makeAttribution } from "./attribution.ts";

const WORKTREES = "/home/dev/.mesura-code/worktrees";

const project = (title: string, extra: Partial<AttributionProject> = {}): AttributionProject => ({
  projectId: title,
  title,
  roots: [`/repos/${title}`],
  worktreesDir: `${WORKTREES}/${title}`,
  scratch: false,
  deleted: false,
  ...extra,
});
const thread = (threadId: string, extra: Partial<AttributionThread> = {}): AttributionThread => ({
  threadId,
  projectId: "alpha",
  title: `Thread ${threadId}`,
  parentThreadId: null,
  relationshipToParent: null,
  worktreePath: null,
  ...extra,
});
const session = (nativeId: string, threadId: string) => ({
  nativeId,
  threadId,
  providerInstanceId: "codex",
});
const at = (cwd: string | null, transcriptPath = "", mainCheckout: string | null = null) => ({
  cwd,
  mainCheckout,
  transcriptPath,
});

describe("usage attribution", () => {
  it("counts nested subagents in the thread that started them, and a fork in itself", () => {
    const attribution = makeAttribution({
      projects: [project("alpha"), project("other")],
      threads: [
        thread("root"),
        thread("child", { parentThreadId: "root", relationshipToParent: "subagent" }),
        thread("grandchild", {
          parentThreadId: "child",
          relationshipToParent: "subagent",
          projectId: "other",
        }),
        thread("fork", { parentThreadId: "root", relationshipToParent: "fork" }),
      ],
      sessions: [session("s1", "root"), session("s2", "grandchild"), session("s3", "fork")],
    });
    assert.strictEqual(attribution.session("s1")?.owner.id, "root");
    assert.deepStrictEqual(attribution.session("s2")?.owner, {
      kind: "thread",
      id: "root",
      title: "Thread root",
      project: "alpha",
    });
    assert.strictEqual(attribution.session("s3")?.owner.id, "fork");
    assert.isUndefined(attribution.session("unknown"));
  });

  it("gives a worktree to its only thread, and a shared one to the project", () => {
    const attribution = makeAttribution({
      projects: [project("alpha")],
      threads: [
        thread("only", { worktreePath: `${WORKTREES}/alpha/a` }),
        thread("one", { worktreePath: `${WORKTREES}/alpha/b` }),
        thread("two", { worktreePath: `${WORKTREES}/alpha/b` }),
      ],
      sessions: [],
    });
    assert.strictEqual(attribution.place(at(`${WORKTREES}/alpha/a/apps/web`)).id, "only");
    assert.strictEqual(attribution.place(at(`${WORKTREES}/alpha/b`)).kind, "project");
    // No thread is left for this worktree, but its folder still names the project.
    assert.strictEqual(attribution.place(at(`${WORKTREES}/alpha/gone`)).project, "alpha");
  });

  it("follows a git worktree to its main checkout", () => {
    const attribution = makeAttribution({
      projects: [project("alpha")],
      threads: [],
      sessions: [],
    });
    assert.strictEqual(
      attribution.place(at("/repos/alpha-wt/fase-1", "", "/repos/alpha")).project,
      "alpha",
    );
    assert.deepStrictEqual(attribution.place(at("/repos/alpha-wt/fase-1")), {
      kind: "folder",
      id: "/repos/alpha-wt/fase-1",
      title: "/repos/alpha-wt/fase-1",
      project: null,
    });
  });

  it("reads the project from a deleted Claude transcript's folder name", () => {
    const attribution = makeAttribution({
      projects: [project("alpha"), project("alpha-bot")],
      threads: [],
      sessions: [],
    });
    const place = (slug: string) =>
      attribution.place(at(null, `/home/dev/.claude/projects/${slug}/s.jsonl`)).project;
    assert.strictEqual(place("-repos-alpha"), "alpha");
    assert.strictEqual(place("-home-dev--mesura-code-worktrees-alpha-bot-t3-1"), "alpha-bot");
    // Only a worktrees folder may be matched by its start: this can be another repository.
    assert.isNull(place("-repos-alpha-other"));
  });

  it("leaves the scratch project's threads without a project", () => {
    const attribution = makeAttribution({
      projects: [project("No project", { projectId: "scratch", scratch: true })],
      threads: [thread("t", { projectId: "scratch" })],
      sessions: [session("s", "t")],
    });
    assert.deepStrictEqual(attribution.session("s")?.owner, {
      kind: "thread",
      id: "t",
      title: "Thread t",
      project: null,
    });
  });
});
