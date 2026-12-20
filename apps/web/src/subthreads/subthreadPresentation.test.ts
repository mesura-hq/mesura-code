import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";
import {
  isResolvedSubthread,
  partitionSubthreads,
  resolveSubthreadRowStatus,
  shouldShowSidebarSubthreadList,
  type SubthreadStatusShell,
  subthreadActivityTimestamp,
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
  it("splits settled sub-threads using the main sidebar settlement rule while preserving order", () => {
    const activeA = { id: "a", settledOverride: null, settledAt: null } as const;
    const settledWithTimestamp = { id: "b", settledOverride: "settled", settledAt: t1 } as const;
    const settledWithoutTimestamp = {
      id: "c",
      settledOverride: "settled",
      settledAt: null,
    } as const;
    const activeB = { id: "d", settledOverride: "active", settledAt: null } as const;

    expect(
      partitionSubthreads([activeA, settledWithTimestamp, settledWithoutTimestamp, activeB]),
    ).toEqual({
      unresolved: [activeA, activeB],
      resolved: [settledWithTimestamp, settledWithoutTimestamp],
    });
  });

  it("treats settledOverride: 'settled' with settledAt: null as resolved and unsettled as unresolved", () => {
    const settled = { id: "a", settledOverride: "settled" as const, settledAt: null };
    expect(isResolvedSubthread(settled)).toBe(true);

    const unsettled = { ...settled, settledOverride: "active" as const };
    expect(isResolvedSubthread(unsettled)).toBe(false);
    expect(partitionSubthreads([unsettled])).toEqual({
      unresolved: [unsettled],
      resolved: [],
    });
  });
});

describe("shouldShowSidebarSubthreadList", () => {
  it("keeps the resolved toggle visible in the sidebar when the last open child resolves while active", () => {
    expect(
      shouldShowSidebarSubthreadList({
        unresolvedCount: 0,
        resolvedCount: 1,
        expanded: false,
        active: true,
      }),
    ).toBe(true);

    expect(
      shouldShowSidebarSubthreadList({
        unresolvedCount: 0,
        resolvedCount: 1,
        expanded: true,
        active: false,
      }),
    ).toBe(false);

    expect(
      shouldShowSidebarSubthreadList({
        unresolvedCount: 2,
        resolvedCount: 1,
        expanded: true,
        active: false,
      }),
    ).toBe(true);

    expect(
      shouldShowSidebarSubthreadList({
        unresolvedCount: 2,
        resolvedCount: 1,
        expanded: false,
        active: true,
      }),
    ).toBe(false);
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

describe("subthreadActivityTimestamp", () => {
  it("dates a finished run without a recorded end by the shell's update, not its request", () => {
    expect(
      subthreadActivityTimestamp({
        status: "completed",
        latestUserMessageAt: null,
        latestRunRequestedAt: DateTime.makeUnsafe("2026-12-19T00:01:00.000Z"),
        latestRunStartedAt: DateTime.makeUnsafe("2026-12-19T00:01:00.000Z"),
        updatedAt: DateTime.makeUnsafe("2026-12-19T00:03:00.000Z"),
      }),
    ).toBe("2026-12-19T00:03:00.000Z");
  });
});
