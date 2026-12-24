import { createMemoryHistory } from "@tanstack/react-router";
import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  BearerConnectionRegistration,
  ConnectionDriver,
  type ConnectionCatalogEntry,
  type EnvironmentConnectionLease,
  BearerConnectionTarget,
  ConnectionTransientError,
} from "@t3tools/client-runtime/connection";
import {
  isAttemptFullyTerminal,
  STABLE_UPDATE_OPERATION_STORAGE_KEY,
} from "@t3tools/client-runtime/stable-updates";
import { AuthEnvironmentMaintainScope, AuthStandardClientScopes } from "@t3tools/contracts/auth";
import { CommandId, EnvironmentId, RunId } from "@t3tools/contracts/baseSchemas";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import type { ServerConfig } from "@t3tools/contracts/server";
import {
  makeStableUpdateAuditThreadId,
  STABLE_UPDATES_WS_METHODS as methods,
  StableUpdateCoordinatorError,
  type StableUpdateAttempt,
  type StableUpdateClientWorkReportInput,
  type StableUpdateHostHistory,
  type StableUpdateHostLiveStatus,
  type StableUpdateHostPhase,
  type StableUpdateRetryInput,
  type StableUpdateRetryLocalTurnInput,
  type StableUpdateStatusInput,
  type StableUpdateStatusSnapshot,
  type StableUpdateStopSupervisorInput,
} from "@t3tools/contracts/stableUpdates";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { expect, vi } from "vite-plus/test";
import { cdp, page, userEvent, type Locator } from "vite-plus/test/browser";

import { connectionAtomRuntime, makeWebConnectionLayer } from "../src/connection/runtime";
import { appAtomRegistry } from "../src/rpc/atomRegistry";
import {
  ENVIRONMENT_ID,
  fakeDriver,
  installFakeEnvironment,
  threadWithHistory,
} from "./fakeEnvironment";
import { render } from "./render";

const VIGILIA = EnvironmentId.make("stable-fence-vigilia");
const LAPTOP = EnvironmentId.make("stable-fence-laptop");
const REMOTE_ORIGIN = "http://127.0.0.1:9"; // Intercepted below. There is no listener.
const revision = "e".repeat(40);
const vigiliaPrevious = "8".repeat(40);
const laptopPrevious = "7".repeat(40);
const newerMain = "f".repeat(40);
const start = "2026-11-20T18:00:00.000Z";
const finish = "2026-11-20T18:00:23.000Z";
const deadline = "2026-11-20T18:05:00.000Z";
const updateId = "phase-five-stable-update";
const thread = threadWithHistory("stable-fence-approval", 1);
const resumed = threadWithHistory("stable-fence-resumed", 1);
const completed = threadWithHistory("stable-fence-finished", 1);
const supervisorThread = {
  ...threadWithHistory("stable-fence-supervisor", 1),
  id: makeStableUpdateAuditThreadId(updateId),
  title: "Stable update audit",
};
const supervisorRun = supervisorThread.runs[0]!.id;
const pendingRun = thread.runs[0]!.id;
const pullRequests = [
  {
    number: 671,
    title: "Preserve approvals across a stable update",
    url: "https://example.invalid/pull/671",
  },
  {
    number: 669,
    title: "Verify the recovery of delegated turns",
    url: "https://example.invalid/pull/669",
  },
];

interface FixtureOptions {
  readonly laptopPrimary?: boolean;
  readonly canMaintain?: boolean;
  readonly stable?: boolean;
  readonly initialStatusProbeFailures?: number;
}

function hostConnectionError(reason: string) {
  return new ConnectionTransientError({ reason: "transport", detail: reason });
}

function makeStableUpdatesFixture(options: FixtureOptions) {
  const vigilia = options.laptopPrimary ? VIGILIA : ENVIRONMENT_ID;
  const laptop = options.laptopPrimary ? ENVIRONMENT_ID : LAPTOP;
  const scopes = AuthStandardClientScopes.filter(
    (scope) => options.canMaintain !== false || scope !== AuthEnvironmentMaintainScope,
  );
  const auth = {
    policy: "loopback-browser",
    bootstrapMethods: ["one-time-token"],
    sessionMethods: ["browser-session-cookie", "bearer-access-token"],
    sessionCookieName: "t3_session",
    serverUpdateScope: AuthEnvironmentMaintainScope,
  };
  const authorized: {
    host: EnvironmentId;
    input: { revision: string; idempotencyKey?: string };
  }[] = [];
  const cancelled: { host: EnvironmentId; input: { updateId: string; environmentId?: string } }[] =
    [];
  const retried: { host: EnvironmentId; input: StableUpdateRetryInput }[] = [];
  const retriedLocalTurns: { host: EnvironmentId; input: StableUpdateRetryLocalTurnInput }[] = [];
  const stoppedSupervisors: { host: EnvironmentId; input: StableUpdateStopSupervisorInput }[] = [];
  const statusRequests: { host: EnvironmentId; input: StableUpdateStatusInput | undefined }[] = [];
  const reports: {
    host: EnvironmentId;
    generation: number;
    input: StableUpdateClientWorkReportInput;
  }[] = [];
  const connections = new Map<
    EnvironmentId,
    {
      generation: number;
      closed: Deferred.Deferred<never, ConnectionTransientError>;
    }
  >();
  const gates = new Map<EnvironmentId, Deferred.Deferred<void>>();
  const hostLabels = new Map([
    [vigilia, "Vigilia"],
    [laptop, "Laptop"],
  ]);
  const stable = options.stable ?? true;
  let phase: StableUpdateHostPhase | undefined;
  let candidate = revision;
  let attempt: StableUpdateAttempt | undefined;
  let prepared: ReadonlyArray<string> = [revision];
  let waitForAuthorize: Deferred.Deferred<void> | undefined;
  let waitForRetry: Deferred.Deferred<void> | undefined;
  let waitForHistory:
    | {
        readonly gate: Deferred.Deferred<void>;
        readonly entered: Deferred.Deferred<void>;
      }
    | undefined;
  let authorizeRefusal: StableUpdateCoordinatorError | undefined;
  let authorizeTransportFailures = 0;
  let remainingStatusProbeFailures = options.initialStatusProbeFailures ?? 0;
  let historyRevisionSeq = 0;
  let statusCalls = 0;
  let historyCalls = 0;

  function hostHistory(
    environmentId: EnvironmentId,
    status: StableUpdateHostHistory["status"] = "pending",
  ): StableUpdateHostHistory {
    const isVigilia = environmentId === vigilia;
    const previousRevision = isVigilia ? vigiliaPrevious : laptopPrevious;
    return {
      environmentId,
      role: isVigilia ? "vigilia" : "desktop",
      previousRevision,
      installedRevision: status === "committed" ? revision : previousRevision,
      status,
      retryAvailable: status === "deferred",
      canCancel: status === "pending" || status === "deferred",
      pullRequests: {
        entries: isVigilia ? pullRequests.slice(0, 1) : pullRequests,
        complete: true,
      },
    };
  }

  function makeAttempt(
    hosts: ReadonlyArray<StableUpdateHostHistory>,
    overrideRevision = revision,
    overrideIdempotencyKey?: string,
    overrideUpdateId = updateId,
  ): StableUpdateAttempt {
    return {
      updateId: overrideUpdateId,
      revision: overrideRevision,
      ...(overrideIdempotencyKey !== undefined ? { idempotencyKey: overrideIdempotencyKey } : {}),
      authorizedAt: start,
      authorizedBySessionId: "stable-fence-interactive",
      authorizedBySurface: "web",
      hosts,
    };
  }

  // Mirrors production buildStatusSnapshot: activeAttempt is strictly non-terminal,
  // while terminal attempts are projected in latestAttempt.
  function snapshot(): StableUpdateStatusSnapshot {
    const isActive = attempt !== undefined && !isAttemptFullyTerminal(attempt);
    const hosts: ReadonlyArray<StableUpdateHostLiveStatus> = [vigilia, laptop].map((host) => {
      const history = attempt?.hosts.find(({ environmentId }) => environmentId === host);
      const nonTerminal =
        isActive &&
        history !== undefined &&
        history.status !== "committed" &&
        history.status !== "rolled-back" &&
        history.status !== "cancelled";
      return {
        environmentId: host,
        role: host === vigilia ? "vigilia" : "desktop",
        installedRevision: history?.installedRevision ?? hostHistory(host).previousRevision,
        connection:
          gates.has(host) || history?.pendingReason === "offline" ? "offline" : "unmetered",
        preloadedRevisions: history?.pendingReason === "offline" ? [] : prepared,
        ...(history?.pendingReason ? { pendingReason: history.pendingReason } : {}),
        ...(nonTerminal && host === vigilia && phase ? { phase } : {}),
        ...(nonTerminal && host === vigilia && phase === "waiting"
          ? {
              blocker: {
                kind: "approval" as const,
                threadId: thread.id,
                expiresAt: deadline,
              },
              waitExpiresAt: deadline,
            }
          : {}),
      };
    });
    return {
      currentMainRevision: candidate,
      quietPeriodMs: 15 * 60_000,
      preparedRevisions: prepared,
      historyRevision: `fixture-history:${historyRevisionSeq}`,
      ...(attempt !== undefined
        ? isActive
          ? { activeAttempt: attempt }
          : { latestAttempt: attempt }
        : {}),
      hosts,
    };
  }

  function requireCoordinator(
    host: EnvironmentId,
  ): Effect.Effect<void, StableUpdateCoordinatorError> {
    return host === vigilia && stable
      ? Effect.void
      : Effect.fail(
          new StableUpdateCoordinatorError({
            reason: "coordinator-unavailable",
            message: "Stable update coordinator is not active on this host.",
          }),
        );
  }

  function requireMaintain(host: EnvironmentId) {
    return requireCoordinator(host).pipe(
      Effect.andThen(
        options.canMaintain !== false
          ? Effect.void
          : Effect.fail(
              new StableUpdateCoordinatorError({
                reason: "permission",
                message: "Update access is required.",
              }),
            ),
      ),
    );
  }

  function connect(entry: ConnectionCatalogEntry) {
    const host = entry.target.environmentId;
    const gate = gates.get(host);
    return (gate === undefined ? Effect.void : Deferred.await(gate)).pipe(
      Effect.andThen(fakeDriver.connect(entry)),
      Effect.map(({ session, prepared: preparedConn, ...lease }): EnvironmentConnectionLease => {
        const generation = (connections.get(host)?.generation ?? 0) + 1;
        const closed = Deferred.makeUnsafe<never, ConnectionTransientError>();
        connections.set(host, { generation, closed });
        const target = entry.target;
        const httpBaseUrl =
          target._tag === "PrimaryConnectionTarget" ? target.httpBaseUrl : REMOTE_ORIGIN;
        const describeHost = (value: ServerConfig) => ({
          ...value,
          auth: { ...value.auth, serverUpdateScope: AuthEnvironmentMaintainScope },
          environment: {
            ...value.environment,
            environmentId: host,
            label: hostLabels.get(host) ?? value.environment.label,
          },
        });
        const handlers = {
          [methods.status]: (input?: StableUpdateStatusInput) =>
            requireCoordinator(host).pipe(
              Effect.flatMap(() => {
                statusRequests.push({ host, input });
                if (remainingStatusProbeFailures > 0) {
                  remainingStatusProbeFailures -= 1;
                  return Effect.fail(hostConnectionError("Transient coordinator status failure"));
                }
                return Effect.sync(() => {
                  statusCalls += 1;
                  return snapshot();
                });
              }),
            ),
          [methods.history]: () =>
            Effect.suspend(() => {
              const captured = host === vigilia && attempt ? [structuredClone(attempt)] : [];
              const hold = waitForHistory;
              if (hold !== undefined) {
                return Deferred.succeed(hold.entered, undefined).pipe(
                  Effect.andThen(Deferred.await(hold.gate)),
                  Effect.map(() => {
                    if (host === vigilia) historyCalls += 1;
                    return captured;
                  }),
                );
              }
              if (host === vigilia) historyCalls += 1;
              return Effect.succeed(captured);
            }),
          [methods.authorize]: (input: { revision: string; idempotencyKey?: string }) =>
            requireMaintain(host).pipe(
              Effect.flatMap(
                (): Effect.Effect<
                  StableUpdateAttempt,
                  StableUpdateCoordinatorError | ConnectionTransientError
                > => {
                  if (authorizeRefusal !== undefined) {
                    return Effect.fail(authorizeRefusal);
                  }
                  authorized.push({ host, input });
                  if (authorizeTransportFailures > 0) {
                    authorizeTransportFailures -= 1;
                    return Effect.fail(hostConnectionError("Lost authorize reply"));
                  }
                  return (waitForAuthorize ? Deferred.await(waitForAuthorize) : Effect.void).pipe(
                    Effect.map(() => {
                      if (attempt === undefined || isAttemptFullyTerminal(attempt)) {
                        attempt = makeAttempt(
                          [hostHistory(vigilia), hostHistory(laptop)],
                          input.revision,
                          input.idempotencyKey,
                        );
                      }
                      return attempt;
                    }),
                  );
                },
              ),
            ),
          [methods.cancel]: (input: { updateId: string; environmentId?: string }) =>
            requireMaintain(host).pipe(
              Effect.map(() => {
                cancelled.push({ host, input });
                phase = undefined;
                const currentHosts = attempt?.hosts ?? [hostHistory(vigilia), hostHistory(laptop)];
                const updatedHosts = currentHosts.map((entryHost) => {
                  if (
                    input.environmentId !== undefined &&
                    entryHost.environmentId !== input.environmentId
                  ) {
                    return entryHost;
                  }
                  if (!entryHost.canCancel) {
                    return entryHost;
                  }
                  const isOfflineHost =
                    gates.has(EnvironmentId.make(entryHost.environmentId)) ||
                    entryHost.pendingReason === "offline";
                  if (isOfflineHost) {
                    return {
                      ...entryHost,
                      status: "pending" as const,
                      pendingReason: "cancelling" as const,
                      canCancel: false,
                      retryAvailable: false,
                    };
                  }
                  return {
                    ...entryHost,
                    status: "cancelled" as const,
                    pendingReason: "cancelled" as const,
                    canCancel: false,
                    retryAvailable: false,
                  };
                });
                attempt = {
                  ...(attempt ?? makeAttempt(updatedHosts)),
                  hosts: updatedHosts,
                };
                return attempt;
              }),
            ),
          [methods.stopSupervisor]: (input: StableUpdateStopSupervisorInput) =>
            requireMaintain(host).pipe(
              Effect.flatMap(() => {
                stoppedSupervisors.push({ host, input });
                const currentSupervisor = attempt?.supervisor;
                if (
                  currentSupervisor === undefined ||
                  currentSupervisor.updateId !== input.updateId
                ) {
                  return Effect.fail(
                    new StableUpdateCoordinatorError({
                      reason: "update-not-found",
                      message: `No active supervisor audit for ${input.updateId}.`,
                    }),
                  );
                }
                const interruptEffect =
                  currentSupervisor.activeRunId !== null &&
                  currentSupervisor.activeRunId !== undefined
                    ? session.client[ORCHESTRATION_V2_WS_METHODS.dispatchCommand]({
                        type: "run.interrupt",
                        commandId: CommandId.make(`stop-supervisor-${input.updateId}`),
                        threadId: currentSupervisor.threadId,
                        runId: currentSupervisor.activeRunId,
                      }).pipe(Effect.asVoid, Effect.orDie)
                    : Effect.void;
                return interruptEffect.pipe(
                  Effect.map(() => {
                    const nextSupervisor = {
                      ...currentSupervisor,
                      status: "stopped" as const,
                      activeRunId: null,
                    };
                    attempt = {
                      ...attempt!,
                      supervisor: nextSupervisor,
                    };
                    historyRevisionSeq += 1;
                    return nextSupervisor;
                  }),
                );
              }),
            ),
          [methods.retry]: (input: StableUpdateRetryInput) =>
            requireMaintain(host).pipe(
              Effect.flatMap(() => {
                retried.push({ host, input });
                return (waitForRetry ? Deferred.await(waitForRetry) : Effect.void).pipe(
                  Effect.map(() => attempt!),
                );
              }),
            ),
          [methods.retryLocalTurn]: (input: StableUpdateRetryLocalTurnInput) =>
            Effect.sync(() => {
              retriedLocalTurns.push({ host, input });
            }),
          [methods.reportClientWork]: (input: StableUpdateClientWorkReportInput) =>
            Effect.sync(() => {
              reports.push({ host, generation, input });
            }),
        };
        return {
          ...lease,
          prepared: {
            ...preparedConn,
            environmentId: host,
            label: hostLabels.get(host) ?? preparedConn.label,
            httpBaseUrl,
            socketUrl: httpBaseUrl.replace(/^http/, "ws"),
          },
          session: {
            ...session,
            initialConfig: session.initialConfig.pipe(Effect.map(describeHost)),
            subscribeServerConfig: (...args) =>
              session.subscribeServerConfig(...args).pipe(
                // Use the synthetic host identity on both the initial config and the stream.
                // The original subscriptions still use the existing fake environment.
                Stream.map((event) =>
                  event.type === "snapshot"
                    ? { ...event, config: describeHost(event.config) }
                    : event,
                ),
              ),
            client: new Proxy(session.client, {
              get: (client, key) =>
                key in handlers ? handlers[key as keyof typeof handlers] : Reflect.get(client, key),
            }),
            closed: Deferred.await(closed),
          },
        };
      }),
    );
  }

  return {
    vigilia,
    laptop,
    scopes,
    auth,
    authorized,
    cancelled,
    retried,
    retriedLocalTurns,
    stoppedSupervisors,
    statusRequests,
    reports,
    connections,
    stable,
    snapshot,
    connect,
    getStatusCalls: () => statusCalls,
    getHistoryCalls: () => historyCalls,
    setAuthorizeRefusal(error: StableUpdateCoordinatorError | undefined) {
      authorizeRefusal = error;
    },
    setAuthorizeTransportFailures(count: number) {
      authorizeTransportFailures = count;
    },
    setCandidateRevision(next: string) {
      candidate = next;
      prepared = [next];
    },
    bumpHistoryRevision() {
      historyRevisionSeq += 1;
    },
    drainingWithApproval() {
      prepared = [revision];
      phase = "waiting";
      attempt = makeAttempt([
        {
          ...hostHistory(vigilia),
          pendingReason: "handoff-in-flight",
          canCancel: true,
        },
        {
          ...hostHistory(laptop),
          pendingReason: "offline",
          canCancel: true,
        },
      ]);
    },
    deferWithDraft() {
      candidate = newerMain;
      phase = undefined;
      attempt = makeAttempt([
        {
          ...hostHistory(vigilia, "deferred"),
          pendingReason: "draft",
          startedAt: start,
          deferredAt: deadline,
        },
        { ...hostHistory(laptop), pendingReason: "offline" },
      ]);
    },
    olderTerminalAttemptForRevision(overrideRevision = revision, oldKey = "older-key") {
      phase = undefined;
      attempt = makeAttempt(
        [
          {
            ...hostHistory(vigilia, "rolled-back"),
            retryAvailable: false,
            canCancel: false,
            startedAt: start,
            finishedAt: finish,
          },
          {
            ...hostHistory(laptop, "committed"),
            startedAt: start,
            finishedAt: finish,
          },
        ],
        overrideRevision,
        oldKey,
        "older-terminal-update",
      );
    },
    prepare() {
      prepared = [];
      phase = "preparing";
      attempt = makeAttempt([hostHistory(vigilia), hostHistory(laptop)]);
    },
    waitForApproval() {
      prepared = [revision];
      phase = "waiting";
      attempt = makeAttempt([hostHistory(vigilia), hostHistory(laptop)]);
    },
    beginCut() {
      phase = "cut";
      attempt = makeAttempt([
        { ...hostHistory(vigilia), canCancel: false, startedAt: start },
        { ...hostHistory(laptop), canCancel: false },
      ]);
    },
    rollBack() {
      phase = undefined;
      attempt = makeAttempt([
        {
          ...hostHistory(vigilia, "rolled-back"),
          retryAvailable: false,
          canCancel: false,
          startedAt: start,
          finishedAt: finish,
        },
        {
          ...hostHistory(laptop, "committed"),
          startedAt: start,
          finishedAt: finish,
        },
      ]);
    },
    committedWithPendingOffline() {
      candidate = newerMain;
      prepared = [revision];
      phase = undefined;
      attempt = makeAttempt([
        {
          ...hostHistory(vigilia, "committed"),
          startedAt: start,
          finishedAt: finish,
        },
        {
          ...hostHistory(laptop, "pending"),
          pendingReason: "offline",
          canCancel: true,
        },
      ]);
    },
    rolledBackWithPendingOffline() {
      candidate = newerMain;
      prepared = [revision];
      phase = undefined;
      attempt = makeAttempt([
        {
          ...hostHistory(vigilia, "rolled-back"),
          retryAvailable: false,
          canCancel: false,
          startedAt: start,
          finishedAt: finish,
        },
        {
          ...hostHistory(laptop, "pending"),
          pendingReason: "offline",
          canCancel: true,
        },
      ]);
    },
    verificationFailed() {
      candidate = newerMain;
      prepared = [revision];
      phase = undefined;
      attempt = makeAttempt([
        {
          ...hostHistory(vigilia, "pending"),
          pendingReason: "verification-failed",
          canCancel: true,
        },
        {
          ...hostHistory(laptop, "pending"),
          pendingReason: "offline",
          canCancel: true,
        },
      ]);
    },
    timeOutWithLaptopOffline() {
      candidate = newerMain;
      phase = undefined;
      attempt = makeAttempt([
        {
          ...hostHistory(vigilia, "deferred"),
          pendingReason: "blocker-timeout",
          startedAt: start,
          deferredAt: deadline,
        },
        { ...hostHistory(laptop), pendingReason: "offline" },
      ]);
    },
    partialRecovery(
      laptopOffline = false,
      supervisorStatus: "active" | "pending" | "reviewed" = laptopOffline ? "pending" : "active",
    ) {
      const host = hostHistory(vigilia, "committed");
      phase = undefined;
      attempt = {
        ...makeAttempt([
          {
            ...host,
            startedAt: start,
            finishedAt: finish,
            interruptionMs: 23_000,
            receipt: {
              requestedRevision: revision,
              installedRevision: revision,
              installation: "committed",
              startedAt: start,
              finishedAt: finish,
              inventory: {
                environmentId: vigilia,
                updateId,
                packageId: "stable-fixture-bundle",
                status: "recovering",
                blockers: [{ kind: "approval", threadId: thread.id }],
                turns: [
                  {
                    threadId: resumed.id,
                    originalRunId: resumed.runs[0]!.id,
                    continuationRunId: RunId.make("stable-fence-continuation"),
                    outcome: "resumed",
                  },
                  {
                    threadId: completed.id,
                    originalRunId: completed.runs[0]!.id,
                    outcome: "completed",
                  },
                  { threadId: thread.id, originalRunId: pendingRun, outcome: "pending" },
                ],
              },
            },
          },
          laptopOffline
            ? { ...hostHistory(laptop), pendingReason: "offline" }
            : { ...hostHistory(laptop, "committed"), startedAt: start, finishedAt: finish },
        ]),
        supervisor: {
          updateId,
          threadId: supervisorThread.id,
          activeRunId: supervisorStatus === "active" ? supervisorRun : null,
          status: supervisorStatus,
          hosts: [
            {
              environmentId: vigilia,
              revision,
              installation: "committed",
              review: supervisorStatus === "reviewed" ? "reviewed" : "pending",
            },
            {
              environmentId: laptop,
              review: supervisorStatus === "reviewed" ? "reviewed" : "pending",
            },
          ],
          actions: [
            {
              actionId: "stable-fence-recovery-action",
              requestId: "stable-fence-request",
              outcome: "uncertain",
              target: {
                updateId,
                environmentId: vigilia,
                threadId: thread.id,
                originalRunId: pendingRun,
              },
              createdAt: start,
              updatedAt: finish,
            },
          ],
          findings: ["Review deferred while the supervisor is unavailable."],
        },
      };
    },
    disconnect(host: EnvironmentId) {
      gates.set(host, Deferred.makeUnsafe<void>());
      if (host === vigilia && phase === "cut") phase = "reconnecting";
      const connection = connections.get(host);
      if (connection)
        Effect.runSync(
          Deferred.fail(connection.closed, hostConnectionError("Fixture host disconnected")),
        );
    },
    reconnect(host: EnvironmentId) {
      const gate = gates.get(host);
      if (gate) Effect.runSync(Deferred.succeed(gate, undefined));
      gates.delete(host);
      if (attempt !== undefined) {
        let changed = false;
        const nextHosts = attempt.hosts.map((entryHost) => {
          if (entryHost.environmentId !== host) return entryHost;
          if (entryHost.status === "pending" && entryHost.pendingReason === "cancelling") {
            changed = true;
            return {
              ...entryHost,
              status: "cancelled" as const,
              pendingReason: "cancelled" as const,
              canCancel: false,
              retryAvailable: false,
            };
          }
          return entryHost;
        });
        if (changed) {
          attempt = { ...attempt, hosts: nextHosts };
          historyRevisionSeq += 1;
        }
      }
    },
    holdAuthorize() {
      const reply = (waitForAuthorize = Deferred.makeUnsafe<void>());
      return { [Symbol.dispose]: () => Effect.runSync(Deferred.succeed(reply, undefined)) };
    },
    holdRetry() {
      const reply = (waitForRetry = Deferred.makeUnsafe<void>());
      return { [Symbol.dispose]: () => Effect.runSync(Deferred.succeed(reply, undefined)) };
    },
    holdHistory() {
      const gate = Deferred.makeUnsafe<void>();
      const entered = Deferred.makeUnsafe<void>();
      const entry = { gate, entered };
      waitForHistory = entry;
      return {
        waitUntilEntered: () => Effect.runPromise(Deferred.await(entered)),
        release: () => {
          if (waitForHistory === entry) {
            waitForHistory = undefined;
          }
          Effect.runSync(Deferred.succeed(gate, undefined));
        },
        [Symbol.dispose]: () => {
          if (waitForHistory === entry) {
            waitForHistory = undefined;
          }
          Effect.runSync(Deferred.succeed(gate, undefined));
        },
      };
    },
  };
}

type StableUpdatesFixture = ReturnType<typeof makeStableUpdatesFixture>;
const wire: { fixture?: StableUpdatesFixture } = {};

export const stableUpdatesDriver: ConnectionDriver["Service"] = {
  checkHost: fakeDriver.checkHost,
  preflight: () => Effect.succeed("ready" as const),
  connect: (entry: ConnectionCatalogEntry) => Effect.suspend(() => wire.fixture!.connect(entry)),
};

/** Injects the synthetic driver into the real connectionAtomRuntime without vi.mock. */
export function injectStableUpdatesDriver() {
  appAtomRegistry.ensureNode(connectionAtomRuntime.layer).setInitialValue(
    makeWebConnectionLayer({
      driverLayer: Layer.succeed(ConnectionDriver, stableUpdatesDriver),
    }),
  );
}

const asJson = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

async function registerRemote(fixture: StableUpdatesFixture) {
  const [ConnectionStorage, { Persistence }] = await Promise.all([
    import("../src/connection/storage"),
    import("@t3tools/client-runtime/platform"),
  ]);
  const environmentId = fixture.vigilia === ENVIRONMENT_ID ? fixture.laptop : fixture.vigilia;
  const label = environmentId === fixture.vigilia ? "Vigilia" : "Laptop";
  const connectionId = "stable-fence-remote";
  const target = new BearerConnectionTarget({ environmentId, label, connectionId });
  return Effect.runPromise(
    Effect.scoped(
      Persistence.ConnectionRegistrationStore.pipe(
        Effect.flatMap((store) =>
          store.register(
            new BearerConnectionRegistration({
              target,
              profile: new BearerConnectionProfile({
                environmentId,
                label,
                connectionId,
                httpBaseUrl: REMOTE_ORIGIN,
                wsBaseUrl: REMOTE_ORIGIN.replace(/^http/, "ws"),
              }),
              credential: new BearerConnectionCredential({ token: "stable-fence-synthetic-token" }),
            }),
            [target],
          ),
        ),
        Effect.provide(ConnectionStorage.layer),
      ),
    ),
  );
}

export async function setupStableUpdates(options: FixtureOptions = {}) {
  await using stack = new AsyncDisposableStack();
  const { __setClientSettingsForTests } = await import("../src/hooks/useSettings");
  const { useComposerDraftStore } = await import("../src/composerDraftStore");
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  stack.defer(() => page.viewport(viewport.width, viewport.height));
  appAtomRegistry.reset();
  window.sessionStorage.removeItem(STABLE_UPDATE_OPERATION_STORAGE_KEY);
  useComposerDraftStore.setState(useComposerDraftStore.getInitialState(), true);
  stack.defer(() => {
    appAtomRegistry.reset();
    window.sessionStorage.removeItem(STABLE_UPDATE_OPERATION_STORAGE_KEY);
    useComposerDraftStore.setState(useComposerDraftStore.getInitialState(), true);
    __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    delete wire.fixture;
  });
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, onboardingCompletedAt: start });
  const fixture = makeStableUpdatesFixture(options);
  wire.fixture = fixture;
  injectStableUpdatesDriver();
  stack.use(
    installFakeEnvironment([thread, resumed, completed, supervisorThread], {
      acceptCommands: true,
    }),
  );
  const fakeFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input), window.location.href);
    if (url.pathname === "/api/auth/session") {
      return asJson({
        authenticated: true,
        auth: fixture.auth,
        scopes: fixture.scopes,
        permissions: fixture.scopes,
        sessionMethod:
          url.origin === REMOTE_ORIGIN ? "bearer-access-token" : "browser-session-cookie",
        sessionId: "stable-fence-interactive",
        expiresAt: "2099-01-01T00:00:00.000Z",
      });
    }
    if (url.origin !== window.location.origin) return asJson({}, 404);
    return fakeFetch(input, init);
  };
  stack.defer(() => {
    globalThis.fetch = fakeFetch;
  });
  await registerRemote(fixture);
  const lifetime = stack.move();
  return Object.assign(fixture, { [Symbol.asyncDispose]: () => lifetime.disposeAsync() });
}

export const threadPath = `/${ENVIRONMENT_ID}/${thread.id}`;
export const aboutPath = "/settings/about";
export const stableFence = {
  revision,
  vigiliaPrevious,
  laptopPrevious,
  updateId,
  pendingRun,
  supervisorRun,
  thread,
  resumed,
  completed,
  supervisorThread,
  pullRequests,
  newerMain,
};

export async function mountStableUpdatesApp(path = threadPath) {
  injectStableUpdatesDriver();
  const { AppRoot } = await import("../src/AppRoot");
  const { getRouter } = await import("../src/router");
  const router = getRouter(createMemoryHistory({ initialEntries: [path] }));
  await router.load();
  const screen = await render(<AppRoot router={router} />, {
    // AppRoot supplies the production router and i18n provider.
    router: false,
    locale: false,
  });
  return { app: screen, router };
}

export function updateButton() {
  return page.getByRole("button", { name: /^(update|actualizar)( stable| estable)?$/i });
}

export async function tap(locator: Locator) {
  const element = locator.element();
  element.scrollIntoView({ block: "nearest" });
  const bounds = element.getBoundingClientRect();
  const frame = window.frameElement?.getBoundingClientRect();
  const point = {
    x: (frame?.left ?? 0) + bounds.left + bounds.width / 2,
    y: (frame?.top ?? 0) + bounds.top + bounds.height / 2,
  };
  await cdp().send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
  await cdp().send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
}

export async function authorizeFromKeyboard(fixture: StableUpdatesFixture) {
  const hosts = page.getByRole("button", { name: "Hosts", exact: true });
  await expect.element(hosts).toBeVisible();
  await vi.waitFor(() =>
    expect(updateButton().elements(), "one stable update control next to Hosts").toHaveLength(1),
  );
  (hosts.element() as HTMLElement).focus();
  // Under production focus policy (`installNativeFocus`), bare Tab must not move focus.
  await userEvent.keyboard("{Tab}");
  await expect.element(hosts).toHaveFocus();
  using _reply = fixture.holdAuthorize();
  await userEvent.keyboard("{ArrowRight}");
  await expect.element(updateButton()).toHaveFocus();
  await userEvent.keyboard("{Enter}{Enter}");
  await vi.waitFor(() =>
    expect(fixture.authorized).toEqual([
      { host: fixture.vigilia, input: expect.objectContaining({ revision }) },
    ]),
  );
}
