import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";
import {
  isResolvedSubthread,
  partitionSubthreads,
  resolveSubthreadRowStatus,
  type SubthreadStatusShell,
} from "./subthreadPresentation";

const t1 = DateTime.makeUnsafe("2026-12-01T10:00:00.000Z");
const t2 = DateTime.makeUnsafe("2026-12-01T10:05:00.000Z");
const t3 = DateTime.makeUnsafe("2026-12-01T10:10:00.000Z");

const baseStatus: SubthreadStatusShell = {
  pendingRuntimeRequest: null,
  agentSignal: null,
  hasActionableProposedPlan: false,
  activityRunStatus: null,
  status: "idle",
  latestVisibleMessage: null,
  lastVisitedAt: t2,
  latestRunCompletedAt: t1,
  latestRunStartedAt: t1,
};

describe("partitionSubthreads", () => {
  it("splits unresolved sub-threads from settled and archived ones while preserving order", () => {
    const activeA = { id: "a", settledAt: null, archivedAt: null };
    const settled = { id: "b", settledAt: t1, archivedAt: null };
    const archived = { id: "c", settledAt: null, archivedAt: t2 };
    const activeB = { id: "d", settledAt: null, archivedAt: null };

    expect(partitionSubthreads([activeA, settled, archived, activeB])).toEqual({
      unresolved: [activeA, activeB],
      resolved: [settled, archived],
    });
  });

  it("moves a sub-thread back to unresolved once settledAt is cleared", () => {
    const settled = { id: "a", settledAt: t1, archivedAt: null };
    expect(isResolvedSubthread(settled)).toBe(true);

    const unsettled = { ...settled, settledAt: null };
    expect(isResolvedSubthread(unsettled)).toBe(false);
    expect(partitionSubthreads([unsettled])).toEqual({
      unresolved: [unsettled],
      resolved: [],
    });
  });
});

describe("resolveSubthreadRowStatus", () => {
  it("prioritizes needs_input over working and unread while keeping unread true", () => {
    const result = resolveSubthreadRowStatus({
      ...baseStatus,
      status: "running",
      agentSignal: {
        kind: "needs_input",
        note: "Pick one",
        runId: null,
        setAt: "2026-12-01T10:10:00.000Z",
      },
      latestRunCompletedAt: t3,
    });
    expect(result).toEqual({ status: "needs_input", unread: true });
  });

  it("prioritizes working over unread and idle", () => {
    expect(
      resolveSubthreadRowStatus({
        ...baseStatus,
        status: "running",
        latestRunStartedAt: t3,
      }),
    ).toEqual({ status: "working", unread: true });

    expect(
      resolveSubthreadRowStatus({
        ...baseStatus,
        activityRunStatus: "waiting",
      }),
    ).toEqual({ status: "working", unread: false });
  });

  it("marks unread when activity is newer than lastVisitedAt and clears when local visit is newer", () => {
    const unreadShell: SubthreadStatusShell = {
      ...baseStatus,
      latestRunCompletedAt: t3,
    };
    expect(resolveSubthreadRowStatus(unreadShell)).toEqual({ status: "unread", unread: true });
    expect(resolveSubthreadRowStatus(unreadShell, "2026-12-01T10:15:00.000Z")).toEqual({
      status: "idle",
      unread: false,
    });
  });

  it("returns idle when read and inactive", () => {
    expect(resolveSubthreadRowStatus(baseStatus)).toEqual({ status: "idle", unread: false });
  });
});
