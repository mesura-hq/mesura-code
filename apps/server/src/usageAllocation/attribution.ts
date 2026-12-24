/**
 * Mesura: which thread, or at least which project, a provider session worked for. Pure over rows
 * the service reads, so the rules can be tested without a server.
 */
import type { UsageOwner } from "@t3tools/contracts/usageAllocation";

export interface AttributionThread {
  readonly threadId: string;
  readonly projectId: string;
  readonly title: string;
  readonly parentThreadId: string | null;
  readonly relationshipToParent: string | null;
  readonly worktreePath: string | null;
}

export interface AttributionProject {
  readonly projectId: string;
  readonly title: string;
  /** The workspace root and, when it is a link, the folder behind it. */
  readonly roots: readonly string[];
  /** Where this server creates the project's worktrees, one folder each. */
  readonly worktreesDir: string;
  /** Holds the threads started without a project, so its use is nobody's until someone says so. */
  readonly scratch: boolean;
  readonly deleted: boolean;
}

export interface AttributionSession {
  readonly nativeId: string;
  readonly threadId: string;
  readonly providerInstanceId: string | null;
}

export interface SessionPlace {
  /** The folder the session ran in, or null when its transcript is gone. */
  readonly cwd: string | null;
  /** The main checkout when `cwd` is a linked git worktree. */
  readonly mainCheckout: string | null;
  readonly transcriptPath: string;
}

/** `path` and each folder above it, the deepest first. */
export function ancestorsOf(path: string): readonly string[] {
  const found: string[] = [];
  for (let end = path.length; end > 0; end = path.lastIndexOf("/", end - 1)) {
    found.push(path.slice(0, end));
  }
  return found;
}

/** The folder name Claude Code files a project's transcripts under. */
const claudeSlug = (path: string) => path.replace(/[^a-zA-Z0-9]/g, "-");

export function makeAttribution(input: {
  readonly threads: readonly AttributionThread[];
  readonly projects: readonly AttributionProject[];
  readonly sessions: readonly AttributionSession[];
}) {
  const threads = new Map(input.threads.map((thread) => [thread.threadId, thread]));
  const projects = new Map(input.projects.map((project) => [project.projectId, project]));
  const sessions = new Map(input.sessions.map((session) => [session.nativeId, session]));

  /** Subagents and delegated tasks count in the thread that started them; a fork is its own. */
  const topLevel = (start: AttributionThread): AttributionThread => {
    let thread = start;
    const seen = new Set([start.threadId]);
    while (thread.relationshipToParent === "subagent" && thread.parentThreadId !== null) {
      const parent = threads.get(thread.parentThreadId);
      if (parent === undefined || seen.has(parent.threadId)) break;
      seen.add(parent.threadId);
      thread = parent;
    }
    return thread;
  };
  const titleOf = (project: AttributionProject | undefined) =>
    project === undefined || project.scratch ? null : project.title;
  const threadOwner = (thread: AttributionThread): UsageOwner => {
    const root = topLevel(thread);
    return {
      kind: "thread",
      id: root.threadId,
      title: root.title,
      project: titleOf(projects.get(root.projectId)),
    };
  };
  const projectOwner = (project: AttributionProject): UsageOwner => ({
    kind: "project",
    id: project.title,
    title: project.title,
    project: project.title,
  });

  /** What a folder alone says: the only thread that worked there, or the project of several. */
  const byFolder = new Map<string, UsageOwner>();
  const worktreeSlugs = new Map<string, UsageOwner>();
  for (const project of input.projects.toSorted((a, b) => Number(b.deleted) - Number(a.deleted))) {
    if (project.scratch) continue;
    const owner = projectOwner(project);
    for (const root of [project.worktreesDir, ...project.roots]) byFolder.set(root, owner);
    worktreeSlugs.set(`${claudeSlug(project.worktreesDir)}-`, owner);
  }
  const threadsByWorktree = new Map<string, Map<string, AttributionThread>>();
  for (const thread of input.threads) {
    if (thread.worktreePath === null || byFolder.has(thread.worktreePath)) continue;
    const root = topLevel(thread);
    const roots = threadsByWorktree.get(thread.worktreePath) ?? new Map();
    roots.set(root.threadId, root);
    threadsByWorktree.set(thread.worktreePath, roots);
  }
  for (const [folder, roots] of threadsByWorktree) {
    const [first, ...others] = roots.values();
    const project = projects.get(first!.projectId);
    if (others.length === 0) byFolder.set(folder, threadOwner(first!));
    else if (
      project !== undefined &&
      !project.scratch &&
      others.every((t) => t.projectId === first!.projectId)
    ) {
      byFolder.set(folder, projectOwner(project));
    }
  }
  const bySlug = new Map([...byFolder].map(([folder, owner]) => [claudeSlug(folder), owner]));

  /** A slug loses its separators, so of two projects whose names start alike the longer one fits. */
  const byWorktreeSlug = (slug: string) => {
    const prefixes = [...worktreeSlugs.keys()].filter((prefix) => slug.startsWith(prefix));
    return worktreeSlugs.get(prefixes.sort((a, b) => b.length - a.length)[0] ?? "");
  };

  return {
    session: (nativeId: string) => {
      const session = sessions.get(nativeId);
      const thread = session === undefined ? undefined : threads.get(session.threadId);
      return session === undefined || thread === undefined
        ? undefined
        : { owner: threadOwner(thread), providerInstanceId: session.providerInstanceId };
    },
    place: ({ cwd, mainCheckout, transcriptPath }: SessionPlace): UsageOwner => {
      for (const start of [cwd, mainCheckout]) {
        for (const folder of start === null ? [] : ancestorsOf(start)) {
          const owner = byFolder.get(folder);
          if (owner !== undefined) return owner;
        }
      }
      const slug = /\/projects\/([^/]+)\//.exec(transcriptPath)?.[1];
      const owner = slug === undefined ? undefined : (bySlug.get(slug) ?? byWorktreeSlug(slug));
      if (owner !== undefined) return owner;
      const folder = cwd ?? slug ?? "";
      return { kind: "folder", id: folder || "unknown", title: folder, project: null };
    },
  };
}
export type Attribution = ReturnType<typeof makeAttribution>;
