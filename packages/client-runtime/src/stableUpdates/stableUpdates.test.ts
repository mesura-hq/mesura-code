import {
  AuthEnvironmentMaintainScope,
  authScopeRequiredResponse,
  EnvironmentAuthorizationError,
} from "@t3tools/contracts/auth";
import { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  StableUpdateCoordinatorError,
  type StableUpdateAttempt,
  type StableUpdateHostHistory,
  type StableUpdateStatusSnapshot,
} from "@t3tools/contracts/stableUpdates";
import { describe, expect, it } from "vite-plus/test";

import {
  buildHostClientWorkReport,
  collectOpaqueDraftIdsByEnvironment,
  countStableUpdateTurns,
  createStableUpdateActivityState,
  deriveStableUpdateLiveSummary,
  formatStableUpdateDuration,
  isConfirmedStableUpdateRefusal,
  isStableUpdateClientInUse,
  msUntilStableUpdateClientIdle,
  opaqueDraftIdentifier,
  parsePersistedStableUpdateOperation,
  recordStableUpdateActivity,
  resolveHostInterruptionMs,
  resolveStableUpdateStatusPollIntervalMs,
  serializePersistedStableUpdateOperation,
  setStableUpdateActivityVisibility,
  STABLE_UPDATE_CLIENT_IDLE_MS,
  STABLE_UPDATE_EVIDENCE_POLL_MS,
  STABLE_UPDATE_FAST_POLL_MS,
  STABLE_UPDATE_IDLE_POLL_MS,
  stableUpdateStatusFingerprint,
} from "./index.ts";

const REV_MAIN = "e".repeat(40);
const REV_PREV = "8".repeat(40);
const REV_NEW = "f".repeat(40);

function baseHost(overrides: Partial<StableUpdateHostHistory> = {}): StableUpdateHostHistory {
  return {
    environmentId: "env-vigilia",
    role: "vigilia",
    previousRevision: REV_PREV,
    installedRevision: REV_PREV,
    status: "pending",
    retryAvailable: false,
    canCancel: true,
    pullRequests: { entries: [], complete: true },
    ...overrides,
  };
}

function makeAttempt(
  hosts: ReadonlyArray<StableUpdateHostHistory>,
  overrides: Partial<StableUpdateAttempt> = {},
): StableUpdateAttempt {
  return {
    updateId: "upd-1",
    revision: REV_MAIN,
    authorizedAt: "2026-11-20T18:00:00.000Z",
    authorizedBySessionId: "sess-1",
    authorizedBySurface: "web",
    hosts,
    ...overrides,
  };
}

describe("stableUpdates client-runtime work reporter", () => {
  it("transitions from active use back to safe idle without self-blocking on update controls", () => {
    let state = createStableUpdateActivityState({ visible: true, idleTimeoutMs: 5_000 });
    expect(isStableUpdateClientInUse(state, 1_000)).toBe(false);
    expect(msUntilStableUpdateClientIdle(state, 1_000)).toBeNull();

    state = recordStableUpdateActivity(state, 1_500, { fromStableUpdateControl: true });
    expect(isStableUpdateClientInUse(state, 1_500)).toBe(false);

    state = recordStableUpdateActivity(state, 2_000);
    expect(isStableUpdateClientInUse(state, 2_000)).toBe(true);
    expect(msUntilStableUpdateClientIdle(state, 3_500)).toBe(3_500);

    expect(isStableUpdateClientInUse(state, 7_000)).toBe(false);
    expect(msUntilStableUpdateClientIdle(state, 7_000)).toBeNull();

    state = recordStableUpdateActivity(state, 8_000);
    expect(isStableUpdateClientInUse(state, 8_100)).toBe(true);
    state = setStableUpdateActivityVisibility(state, false);
    expect(isStableUpdateClientInUse(state, 8_100)).toBe(false);
  });

  it("maps drafts to their own environment with opaque identifiers and never leaks content", () => {
    const secretPrompt = "Top-secret unsent token 99812";
    const draftsByEnv = collectOpaqueDraftIdsByEnvironment([
      {
        key: `env-vigilia:thread-1:${secretPrompt}`,
        environmentId: "env-vigilia",
        hasUserContent: true,
      },
      { key: "env-vigilia:thread-empty", environmentId: "env-vigilia", hasUserContent: false },
      { key: "env-laptop:thread-2", environmentId: "env-laptop", hasUserContent: true },
      { key: "orphan-draft", environmentId: null, hasUserContent: true },
    ]);

    const vigiliaReport = buildHostClientWorkReport({
      environmentId: "env-vigilia",
      draftsByEnvironment: draftsByEnv,
      inUse: true,
      network: "online",
      metered: false,
    });
    const laptopReport = buildHostClientWorkReport({
      environmentId: "env-laptop",
      draftsByEnvironment: draftsByEnv,
      inUse: false,
      network: "online",
      metered: undefined,
    });

    expect(vigiliaReport.unsavedDrafts).toHaveLength(1);
    expect(vigiliaReport.unsavedDrafts[0]).toMatch(/^draft:[0-9a-f]{16}$/u);
    expect(JSON.stringify(vigiliaReport)).not.toContain(secretPrompt);
    expect(vigiliaReport.connection).toBe("unmetered");
    expect(laptopReport.unsavedDrafts).toEqual([opaqueDraftIdentifier("env-laptop:thread-2")]);
    expect(laptopReport.connection).toBe("unknown");
    expect(STABLE_UPDATE_CLIENT_IDLE_MS).toBeGreaterThan(0);
  });
});

describe("stableUpdates client-runtime model", () => {
  it("keeps missing receipt, interruption, and supervisor outcomes unknown instead of fabricating zero or success", () => {
    const missingHost = baseHost({ status: "committed", installedRevision: REV_MAIN });
    expect(countStableUpdateTurns(missingHost.receipt)).toBeNull();
    expect(resolveHostInterruptionMs(missingHost)).toBeNull();

    const measuredHost = baseHost({
      status: "committed",
      installedRevision: REV_MAIN,
      startedAt: "2026-11-20T18:00:00.000Z",
      finishedAt: "2026-11-20T18:00:23.000Z",
      receipt: {
        requestedRevision: REV_MAIN,
        installedRevision: REV_MAIN,
        installation: "committed",
        startedAt: "2026-11-20T18:00:00.000Z",
        finishedAt: "2026-11-20T18:00:23.000Z",
        inventory: {
          environmentId: "env-vigilia",
          updateId: "upd-1",
          packageId: "pkg-1",
          status: "recovering",
          blockers: [],
          turns: [
            {
              threadId: ThreadId.make("t-1"),
              originalRunId: RunId.make("r-1"),
              outcome: "resumed",
            },
            {
              threadId: ThreadId.make("t-2"),
              originalRunId: RunId.make("r-2"),
              outcome: "completed",
            },
            {
              threadId: ThreadId.make("t-3"),
              originalRunId: RunId.make("r-3"),
              outcome: "pending",
            },
          ],
        },
      },
    });
    expect(resolveHostInterruptionMs(measuredHost)).toBe(23_000);
    expect(formatStableUpdateDuration(23_000)).toBe("23s");
    expect(countStableUpdateTurns(measuredHost.receipt)).toEqual({
      resumed: 1,
      completed: 1,
      pending: 1,
      stopped: 0,
      skipped: 0,
    });

    const status: StableUpdateStatusSnapshot = {
      currentMainRevision: REV_MAIN,
      quietPeriodMs: 900_000,
      preparedRevisions: [REV_MAIN],
      latestAttempt: makeAttempt([missingHost]),
      hosts: [
        {
          environmentId: "env-vigilia",
          role: "vigilia",
          installedRevision: REV_MAIN,
          connection: "unmetered",
          preloadedRevisions: [REV_MAIN],
        },
      ],
    };
    const summary = deriveStableUpdateLiveSummary({
      status,
      coordinatorEnvironmentId: "env-vigilia",
      coordinatorConnected: true,
      canMaintain: true,
    });
    expect(summary.kind).toBe("committed");
    expect(summary.isLatestTerminalResult).toBe(true);
    expect(summary.supervisorStatus).toBe("unavailable");
  });

  it("uses pinned coordinator retry for deferred drains and explicit new authorization only after terminal rollback", () => {
    const deferredStatus: StableUpdateStatusSnapshot = {
      currentMainRevision: REV_NEW,
      quietPeriodMs: 900_000,
      preparedRevisions: [REV_MAIN],
      activeAttempt: makeAttempt(
        [
          baseHost({
            status: "deferred",
            pendingReason: "blocker-timeout",
            retryAvailable: true,
            canCancel: true,
          }),
        ],
        { updateId: "upd-deferred" },
      ),
      hosts: [
        {
          environmentId: "env-vigilia",
          role: "vigilia",
          installedRevision: REV_PREV,
          connection: "unmetered",
          preloadedRevisions: [REV_MAIN],
          pendingReason: "blocker-timeout",
        },
      ],
    };
    const deferredSummary = deriveStableUpdateLiveSummary({
      status: deferredStatus,
      coordinatorEnvironmentId: "env-vigilia",
      coordinatorConnected: true,
      canMaintain: true,
    });
    expect(deferredSummary.kind).toBe("deferred");
    expect(deferredSummary.canAuthorizeNew).toBe(false);
    expect(deferredSummary.retryAction).toEqual({
      kind: "coordinator-retry",
      updateId: "upd-deferred",
      environmentId: "env-vigilia",
    });

    const rolledBackTerminalStatus: StableUpdateStatusSnapshot = {
      currentMainRevision: REV_NEW,
      quietPeriodMs: 900_000,
      preparedRevisions: [REV_MAIN],
      latestAttempt: makeAttempt(
        [
          baseHost({
            status: "rolled-back",
            retryAvailable: false,
            canCancel: false,
          }),
          baseHost({
            environmentId: "env-laptop",
            role: "desktop",
            status: "committed",
            installedRevision: REV_MAIN,
            retryAvailable: false,
            canCancel: false,
          }),
        ],
        { updateId: "upd-rollback" },
      ),
      hosts: [
        {
          environmentId: "env-vigilia",
          role: "vigilia",
          installedRevision: REV_PREV,
          connection: "unmetered",
          preloadedRevisions: [REV_MAIN],
        },
        {
          environmentId: "env-laptop",
          role: "desktop",
          installedRevision: REV_MAIN,
          connection: "unmetered",
          preloadedRevisions: [REV_MAIN],
        },
      ],
    };
    const rolledBackSummary = deriveStableUpdateLiveSummary({
      status: rolledBackTerminalStatus,
      coordinatorEnvironmentId: "env-vigilia",
      coordinatorConnected: true,
      canMaintain: true,
    });
    expect(rolledBackSummary.kind).toBe("rolled-back");
    expect(rolledBackSummary.isLatestTerminalResult).toBe(true);
    expect(rolledBackSummary.pinnedRevision).toBe(REV_MAIN);
    expect(rolledBackSummary.canCancel).toBe(false);
    // Never implicitly retarget Retry to later main.
    expect(rolledBackSummary.retryAction).toEqual({ kind: "none" });
    expect(rolledBackSummary.suggestNewAuthorization).toBe(true);
    expect(rolledBackSummary.canAuthorizeNew).toBe(true);
    expect(rolledBackSummary.authorizeRevision).toBe(REV_NEW);
    expect(stableUpdateStatusFingerprint(deferredStatus)).not.toBe(
      stableUpdateStatusFingerprint(rolledBackTerminalStatus),
    );
  });

  it("handles mixed host states, verification failures, and pending cancellation without contradicting host outcomes", () => {
    const committedPendingStatus: StableUpdateStatusSnapshot = {
      currentMainRevision: REV_NEW,
      quietPeriodMs: 900_000,
      preparedRevisions: [REV_MAIN],
      activeAttempt: makeAttempt([
        baseHost({
          status: "committed",
          installedRevision: REV_MAIN,
          canCancel: false,
        }),
        baseHost({
          environmentId: "env-laptop",
          role: "desktop",
          status: "pending",
          pendingReason: "offline",
          canCancel: true,
        }),
      ]),
      hosts: [
        {
          environmentId: "env-vigilia",
          role: "vigilia",
          installedRevision: REV_MAIN,
          connection: "unmetered",
          preloadedRevisions: [REV_MAIN],
        },
        {
          environmentId: "env-laptop",
          role: "desktop",
          installedRevision: REV_PREV,
          connection: "offline",
          preloadedRevisions: [],
          pendingReason: "offline",
          phase: "waiting",
        },
      ],
    };
    const committedPending = deriveStableUpdateLiveSummary({
      status: committedPendingStatus,
      coordinatorEnvironmentId: "env-vigilia",
      coordinatorConnected: true,
      canMaintain: true,
    });
    expect(committedPending.kind).toBe("waiting");
    expect(committedPending.waitingReason).toBe("offline");
    expect(committedPending.canCancel).toBe(true);
    expect(committedPending.cancellableHostIds).toEqual(["env-laptop"]);
    expect(committedPending.canAuthorizeNew).toBe(false);

    const rolledBackPendingStatus: StableUpdateStatusSnapshot = {
      ...committedPendingStatus,
      activeAttempt: makeAttempt([
        baseHost({
          status: "rolled-back",
          canCancel: false,
        }),
        baseHost({
          environmentId: "env-laptop",
          role: "desktop",
          status: "pending",
          pendingReason: "offline",
          canCancel: true,
        }),
      ]),
    };
    const rolledBackPending = deriveStableUpdateLiveSummary({
      status: rolledBackPendingStatus,
      coordinatorEnvironmentId: "env-vigilia",
      coordinatorConnected: true,
      canMaintain: true,
    });
    expect(rolledBackPending.kind).toBe("rolled-back");
    expect(rolledBackPending.waitingReason).toBe("offline");
    expect(rolledBackPending.canCancel).toBe(true);
    expect(rolledBackPending.retryAction).toEqual({ kind: "none" });
    expect(rolledBackPending.suggestNewAuthorization).toBe(false);
    expect(rolledBackPending.canAuthorizeNew).toBe(false);

    const verificationFailedStatus: StableUpdateStatusSnapshot = {
      currentMainRevision: REV_NEW,
      quietPeriodMs: 900_000,
      preparedRevisions: [],
      activeAttempt: makeAttempt([
        baseHost({
          status: "pending",
          pendingReason: "verification-failed",
          canCancel: true,
        }),
        baseHost({
          environmentId: "env-laptop",
          role: "desktop",
          status: "pending",
          pendingReason: "offline",
          canCancel: true,
        }),
      ]),
      hosts: [
        {
          environmentId: "env-vigilia",
          role: "vigilia",
          installedRevision: REV_PREV,
          connection: "unmetered",
          preloadedRevisions: [],
          pendingReason: "verification-failed",
          phase: "waiting",
        },
        {
          environmentId: "env-laptop",
          role: "desktop",
          installedRevision: REV_PREV,
          connection: "offline",
          preloadedRevisions: [],
          pendingReason: "offline",
          phase: "waiting",
        },
      ],
    };
    const verificationFailed = deriveStableUpdateLiveSummary({
      status: verificationFailedStatus,
      coordinatorEnvironmentId: "env-vigilia",
      coordinatorConnected: true,
      canMaintain: true,
    });
    expect(verificationFailed.kind).toBe("waiting");
    expect(verificationFailed.waitingReason).toBe("verification-failed");
    expect(verificationFailed.canCancel).toBe(true);
  });

  it("classifies confirmed refusals separately from uncertain transport failures and bounds status polling", () => {
    expect(
      isConfirmedStableUpdateRefusal(
        new StableUpdateCoordinatorError({
          reason: "revision-not-current-main",
          message: "Stale revision",
        }),
      ),
    ).toBe(true);
    expect(
      isConfirmedStableUpdateRefusal(
        new EnvironmentAuthorizationError({
          message: "Missing scope",
          ...authScopeRequiredResponse(AuthEnvironmentMaintainScope),
        }),
      ),
    ).toBe(true);
    expect(isConfirmedStableUpdateRefusal(new Error("socket closed"))).toBe(false);

    // Offline peer waiting, verification failure, deferred drain, or uncertain error must not tight-poll.
    const offlineWaitingStatus: StableUpdateStatusSnapshot = {
      currentMainRevision: REV_NEW,
      quietPeriodMs: 900_000,
      preparedRevisions: [REV_MAIN],
      activeAttempt: makeAttempt([
        baseHost({ status: "committed", installedRevision: REV_MAIN, canCancel: false }),
        baseHost({
          environmentId: "env-laptop",
          role: "desktop",
          status: "pending",
          pendingReason: "offline",
          canCancel: true,
        }),
      ]),
      hosts: [
        {
          environmentId: "env-vigilia",
          role: "vigilia",
          installedRevision: REV_MAIN,
          connection: "unmetered",
          preloadedRevisions: [REV_MAIN],
        },
        {
          environmentId: "env-laptop",
          role: "desktop",
          installedRevision: REV_PREV,
          connection: "offline",
          preloadedRevisions: [],
          pendingReason: "offline",
          phase: "waiting",
        },
      ],
    };
    expect(
      resolveStableUpdateStatusPollIntervalMs({
        status: offlineWaitingStatus,
        coordinatorEnvironmentId: "env-vigilia",
        coordinatorConnected: true,
      }),
    ).toBe(STABLE_UPDATE_IDLE_POLL_MS);

    // Uncertain operation with no updateId must not fast-poll.
    expect(
      resolveStableUpdateStatusPollIntervalMs({
        status: {
          currentMainRevision: REV_MAIN,
          quietPeriodMs: 900_000,
          preparedRevisions: [REV_MAIN],
          hosts: [],
        },
        coordinatorEnvironmentId: "env-vigilia",
        coordinatorConnected: true,
        persistedOperation: {
          coordinatorEnvironmentId: "env-vigilia",
          revision: REV_MAIN,
          idempotencyKey: "k-1",
          uncertain: true,
          createdAtMs: 1_700_000_000_000,
        },
      }),
    ).toBe(STABLE_UPDATE_IDLE_POLL_MS);

    // Active cutover uses fast polling; disconnected stops polling.
    const cutStatus: StableUpdateStatusSnapshot = {
      ...offlineWaitingStatus,
      hosts: [
        {
          environmentId: "env-vigilia",
          role: "vigilia",
          installedRevision: REV_PREV,
          connection: "unmetered",
          preloadedRevisions: [REV_MAIN],
          phase: "cut",
        },
      ],
      activeAttempt: makeAttempt([
        baseHost({ status: "pending", pendingReason: "handoff-in-flight", canCancel: false }),
      ]),
    };
    expect(
      resolveStableUpdateStatusPollIntervalMs({
        status: cutStatus,
        coordinatorEnvironmentId: "env-vigilia",
        coordinatorConnected: true,
      }),
    ).toBe(STABLE_UPDATE_FAST_POLL_MS);
    expect(
      resolveStableUpdateStatusPollIntervalMs({
        status: cutStatus,
        coordinatorEnvironmentId: "env-vigilia",
        coordinatorConnected: false,
      }),
    ).toBeNull();

    // Terminal attempt with active supervisor refreshes on evidence cadence when Settings is open,
    // and fingerprint changes when supervisor completes or PRs backfill.
    const terminalPendingSupervisor: StableUpdateStatusSnapshot = {
      currentMainRevision: REV_MAIN,
      quietPeriodMs: 900_000,
      preparedRevisions: [REV_MAIN],
      latestAttempt: makeAttempt(
        [
          baseHost({
            status: "committed",
            installedRevision: REV_MAIN,
            pullRequests: { entries: [], complete: false },
          }),
        ],
        {
          supervisor: {
            updateId: "upd-1",
            threadId: ThreadId.make("thread:stable-update-audit:upd-1"),
            status: "active",
            hosts: [{ environmentId: "env-vigilia", review: "pending" }],
            actions: [],
            findings: [],
          },
        },
      ),
      hosts: [],
    };
    expect(
      resolveStableUpdateStatusPollIntervalMs({
        status: terminalPendingSupervisor,
        coordinatorEnvironmentId: "env-vigilia",
        coordinatorConnected: true,
        historyViewMounted: true,
      }),
    ).toBe(STABLE_UPDATE_EVIDENCE_POLL_MS);

    const terminalReviewed: StableUpdateStatusSnapshot = {
      ...terminalPendingSupervisor,
      latestAttempt: {
        ...terminalPendingSupervisor.latestAttempt!,
        hosts: [
          baseHost({
            status: "committed",
            installedRevision: REV_MAIN,
            pullRequests: {
              entries: [{ number: 42, title: "Backfilled PR", url: "https://example.invalid/42" }],
              complete: true,
            },
          }),
        ],
        supervisor: {
          ...terminalPendingSupervisor.latestAttempt!.supervisor!,
          status: "reviewed",
          hosts: [{ environmentId: "env-vigilia", review: "reviewed" }],
        },
      },
    };
    expect(stableUpdateStatusFingerprint(terminalPendingSupervisor)).not.toBe(
      stableUpdateStatusFingerprint(terminalReviewed),
    );
  });

  it("serializes and validates persisted operations across reloads", () => {
    const encoded = serializePersistedStableUpdateOperation({
      coordinatorEnvironmentId: "env-vigilia",
      revision: REV_MAIN,
      idempotencyKey: "su-key-1",
      updateId: "upd-1",
      uncertain: true,
      createdAtMs: 1_700_000_000_000,
    });
    expect(parsePersistedStableUpdateOperation(encoded)).toEqual({
      coordinatorEnvironmentId: "env-vigilia",
      revision: REV_MAIN,
      idempotencyKey: "su-key-1",
      updateId: "upd-1",
      uncertain: true,
      createdAtMs: 1_700_000_000_000,
    });
    expect(parsePersistedStableUpdateOperation('{"revision":"not-a-sha"}')).toBeNull();
    expect(parsePersistedStableUpdateOperation("invalid json")).toBeNull();
  });

  it("keeps draining hosts out of cut state and preserves independent sibling cancellation (P1-3)", () => {
    const status: StableUpdateStatusSnapshot = {
      currentMainRevision: REV_MAIN,
      quietPeriodMs: 900_000,
      preparedRevisions: [REV_MAIN],
      activeAttempt: makeAttempt([
        baseHost({
          status: "pending",
          pendingReason: "handoff-in-flight",
          canCancel: true,
        }),
        baseHost({
          environmentId: "env-laptop",
          role: "desktop",
          status: "pending",
          pendingReason: "offline",
          canCancel: true,
        }),
      ]),
      hosts: [
        {
          environmentId: "env-vigilia",
          role: "vigilia",
          installedRevision: REV_PREV,
          connection: "unmetered",
          preloadedRevisions: [REV_MAIN],
          phase: "waiting",
          blocker: {
            kind: "approval",
            threadId: ThreadId.make("t-approval"),
            expiresAt: "2026-12-20T10:05:00.000Z",
          },
          waitExpiresAt: "2026-12-20T10:05:00.000Z",
        },
        {
          environmentId: "env-laptop",
          role: "desktop",
          installedRevision: REV_PREV,
          connection: "offline",
          preloadedRevisions: [],
          pendingReason: "offline",
          phase: "waiting",
        },
      ],
    };
    const drainingSummary = deriveStableUpdateLiveSummary({
      status,
      coordinatorEnvironmentId: "env-vigilia",
      coordinatorConnected: true,
      canMaintain: true,
    });
    expect(drainingSummary.kind).toBe("waiting");
    expect(drainingSummary.waitingBlocker?.kind).toBe("approval");
    expect(drainingSummary.canCancel).toBe(true);
    expect(drainingSummary.cancellableHostIds).toEqual(["env-vigilia", "env-laptop"]);

    // Even once Vigilia is explicitly cut, Laptop stays independently cancellable.
    const cutPlusOfflineStatus: StableUpdateStatusSnapshot = {
      ...status,
      activeAttempt: makeAttempt([
        baseHost({ status: "pending", pendingReason: "handoff-in-flight", canCancel: false }),
        baseHost({
          environmentId: "env-laptop",
          role: "desktop",
          status: "pending",
          pendingReason: "offline",
          canCancel: true,
        }),
      ]),
      hosts: [
        {
          ...status.hosts[0]!,
          phase: "cut",
          blocker: undefined,
          waitExpiresAt: undefined,
        },
        status.hosts[1]!,
      ],
    };
    const cutSummary = deriveStableUpdateLiveSummary({
      status: cutPlusOfflineStatus,
      coordinatorEnvironmentId: "env-vigilia",
      coordinatorConnected: true,
      canMaintain: true,
    });
    expect(cutSummary.kind).toBe("cut");
    expect(cutSummary.canCancel).toBe(true);
    expect(cutSummary.cancellableHostIds).toEqual(["env-laptop"]);
  });

  it("holds pinned revision across uncertain authorization and fresh disconnected startup (P1-4, P1-5)", () => {
    const persisted = {
      coordinatorEnvironmentId: "env-vigilia",
      revision: REV_MAIN,
      idempotencyKey: "su-uncertain-1",
      uncertain: true,
      createdAtMs: 1_700_000_000_000,
    };

    // Fresh startup before coordinator discovery completes still surfaces recovery state.
    const coldRestart = deriveStableUpdateLiveSummary({
      status: null,
      coordinatorEnvironmentId: null,
      coordinatorConnected: false,
      canMaintain: false,
      persistedOperation: persisted,
    });
    expect(coldRestart.kind).toBe("reconnecting");
    expect(coldRestart.pinnedRevision).toBe(REV_MAIN);
    expect(coldRestart.canAuthorizeNew).toBe(false);
    expect(coldRestart.canCancel).toBe(false);
    expect(coldRestart.retryAction).toEqual({ kind: "none" });

    // Once status arrives with newer main and an older unrelated terminal attempt,
    // unresolved authorization stays pinned and blocks authorizing REV_NEW.
    const olderSameRevisionStatus: StableUpdateStatusSnapshot = {
      currentMainRevision: REV_NEW,
      quietPeriodMs: 900_000,
      preparedRevisions: [REV_NEW],
      latestAttempt: makeAttempt([baseHost({ status: "rolled-back", canCancel: false })], {
        updateId: "upd-old",
        revision: REV_MAIN,
        idempotencyKey: "su-older-key",
      }),
      hosts: [
        {
          environmentId: "env-vigilia",
          role: "vigilia",
          installedRevision: REV_PREV,
          connection: "unmetered",
          preloadedRevisions: [REV_NEW],
        },
      ],
    };
    const uncertainSummary = deriveStableUpdateLiveSummary({
      status: olderSameRevisionStatus,
      coordinatorEnvironmentId: "env-vigilia",
      coordinatorConnected: true,
      canMaintain: true,
      persistedOperation: persisted,
    });
    expect(uncertainSummary.unresolvedAuthorization).toEqual({
      coordinatorEnvironmentId: "env-vigilia",
      revision: REV_MAIN,
      idempotencyKey: "su-uncertain-1",
    });
    expect(uncertainSummary.pinnedRevision).toBe(REV_MAIN);
    expect(uncertainSummary.canAuthorizeNew).toBe(false);
  });

  it("rejects dispatch-time or missing-readyAt interruption estimates (P1-9)", () => {
    const emptyInventory = {
      environmentId: "env-vigilia",
      updateId: "upd-1",
      packageId: "pkg-1",
      status: "recovering" as const,
      blockers: [],
      turns: [],
    };
    // Missing receipt.startedAt must stay null even when host.startedAt and tainted host.interruptionMs exist.
    const missingStart = baseHost({
      status: "committed",
      installedRevision: REV_MAIN,
      startedAt: "2026-11-20T18:00:00.000Z",
      finishedAt: "2026-11-20T18:05:23.000Z",
      interruptionMs: 323_000,
      receipt: {
        requestedRevision: REV_MAIN,
        installedRevision: REV_MAIN,
        installation: "committed",
        finishedAt: "2026-11-20T18:05:23.000Z",
        inventory: emptyInventory,
      },
    });
    expect(resolveHostInterruptionMs(missingStart)).toBeNull();

    // Explicit readyAt: null means the host receipt lacked verified readyAt (finishedAt was only updatedAt).
    const unverifiedReady = baseHost({
      status: "committed",
      installedRevision: REV_MAIN,
      interruptionMs: 42_000,
      receipt: {
        requestedRevision: REV_MAIN,
        installedRevision: REV_MAIN,
        installation: "committed",
        startedAt: "2026-11-20T18:00:00.000Z",
        readyAt: null,
        finishedAt: "2026-11-20T18:00:42.000Z",
        inventory: emptyInventory,
      },
    });
    expect(resolveHostInterruptionMs(unverifiedReady)).toBeNull();

    // Verified startedAt + readyAt returns exact cutover duration.
    const verifiedReady = baseHost({
      status: "committed",
      installedRevision: REV_MAIN,
      receipt: {
        requestedRevision: REV_MAIN,
        installedRevision: REV_MAIN,
        installation: "committed",
        startedAt: "2026-11-20T18:00:00.000Z",
        readyAt: "2026-11-20T18:00:18.000Z",
        finishedAt: "2026-11-20T18:05:00.000Z",
        inventory: emptyInventory,
      },
    });
    expect(resolveHostInterruptionMs(verifiedReady)).toBe(18_000);
  });

  it("changes status fingerprint on same-count supervisor action/finding edits and historyRevision changes (P1-10)", () => {
    const baseStatus: StableUpdateStatusSnapshot = {
      currentMainRevision: REV_MAIN,
      quietPeriodMs: 900_000,
      preparedRevisions: [REV_MAIN],
      historyRevision: "rev:1",
      latestAttempt: makeAttempt([baseHost({ status: "committed", installedRevision: REV_MAIN })], {
        supervisor: {
          updateId: "upd-1",
          threadId: ThreadId.make("thread:stable-update-audit:upd-1"),
          status: "reviewed",
          hosts: [{ environmentId: "env-vigilia", review: "reviewed" }],
          actions: [
            {
              actionId: "act-1",
              requestId: "req-1",
              outcome: "uncertain",
              target: {
                updateId: "upd-1",
                environmentId: "env-vigilia",
                threadId: ThreadId.make("t-1"),
                originalRunId: RunId.make("r-1"),
              },
              createdAt: "2026-11-20T18:00:00.000Z",
              updatedAt: "2026-11-20T18:01:00.000Z",
            },
          ],
          findings: ["Initial finding"],
        },
      }),
      hosts: [],
    };
    const changedOutcome: StableUpdateStatusSnapshot = {
      ...baseStatus,
      latestAttempt: {
        ...baseStatus.latestAttempt!,
        supervisor: {
          ...baseStatus.latestAttempt!.supervisor!,
          actions: [
            {
              ...baseStatus.latestAttempt!.supervisor!.actions[0]!,
              outcome: "applied",
            },
          ],
        },
      },
    };
    const changedHistoryRevision: StableUpdateStatusSnapshot = {
      ...baseStatus,
      historyRevision: "rev:2",
    };
    expect(stableUpdateStatusFingerprint(baseStatus)).not.toBe(
      stableUpdateStatusFingerprint(changedOutcome),
    );
    expect(stableUpdateStatusFingerprint(baseStatus)).not.toBe(
      stableUpdateStatusFingerprint(changedHistoryRevision),
    );
  });

  it("surfaces deferred host blockers distinctly from timeout fallback (P2-1)", () => {
    const deferredWithDraft: StableUpdateStatusSnapshot = {
      currentMainRevision: REV_MAIN,
      quietPeriodMs: 900_000,
      preparedRevisions: [REV_MAIN],
      activeAttempt: makeAttempt([
        baseHost({
          status: "deferred",
          pendingReason: "draft",
          retryAvailable: true,
          canCancel: true,
        }),
      ]),
      hosts: [
        {
          environmentId: "env-vigilia",
          role: "vigilia",
          installedRevision: REV_PREV,
          connection: "unmetered",
          preloadedRevisions: [REV_MAIN],
          pendingReason: "draft",
        },
      ],
    };
    const summary = deriveStableUpdateLiveSummary({
      status: deferredWithDraft,
      coordinatorEnvironmentId: "env-vigilia",
      coordinatorConnected: true,
      canMaintain: true,
    });
    expect(summary.kind).toBe("deferred");
    expect(summary.deferredHosts).toEqual([
      { environmentId: "env-vigilia", role: "vigilia", pendingReason: "draft" },
    ]);
  });
});
