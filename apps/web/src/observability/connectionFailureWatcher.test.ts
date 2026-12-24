// Entry point: startConnectionFailureWatcher, subscribed to live atoms in a real AtomRegistry.
import type { RpcSession } from "@t3tools/client-runtime/rpc";
import type { EnvironmentCatalogState } from "@t3tools/client-runtime/state/connections";
import {
  AVAILABLE_CONNECTION_STATE,
  ConnectionTransientError,
  PrimaryConnectionTarget,
  type SupervisorConnectionState,
} from "@t3tools/client-runtime/connection";
import type { AuthSessionState } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ClientFailureReport } from "@t3tools/contracts/clientFailures";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it, vi } from "vite-plus/test";

const owner = EnvironmentId.make("watcher-fence-owner");
const other = EnvironmentId.make("watcher-fence-other");
const startMs = 1_800_000_000_000;

function setup() {
  const registry = AtomRegistry.make();
  const catalogValueAtom = Atom.make<EnvironmentCatalogState>({
    isReady: true,
    entries: new Map(
      [owner, other].map((environmentId) => [
        environmentId,
        {
          enabled: true,
          profile: Option.none(),
          target: new PrimaryConnectionTarget({
            environmentId,
            label: environmentId,
            httpBaseUrl: `https://${environmentId}.example`,
            wsBaseUrl: `wss://${environmentId}.example/ws`,
          }),
        },
      ]),
    ),
  });
  const connectionStateAtom = Atom.family((_environmentId: EnvironmentId) =>
    Atom.make<AsyncResult.AsyncResult<SupervisorConnectionState, unknown>>(
      AsyncResult.success(AVAILABLE_CONNECTION_STATE),
    ),
  );
  const sessionStateAtom = Atom.family((_environmentId: EnvironmentId) =>
    Atom.make<AsyncResult.AsyncResult<AuthSessionState, unknown>>(AsyncResult.initial(true)),
  );
  const transportSessionAtom = Atom.family((_environmentId: EnvironmentId) =>
    Atom.make<AsyncResult.AsyncResult<Option.Option<RpcSession>, unknown>>(
      AsyncResult.success(Option.none()),
    ),
  );
  return {
    registry,
    catalogValueAtom,
    connectionStateAtom,
    sessionStateAtom,
    transportSessionAtom,
    [Symbol.dispose]: () => registry.dispose(),
  };
}

it("client failure watcher reports a tagged session failure and a connected session unresolved after thirty seconds", async () => {
  const { startConnectionFailureWatcher } = await import("./connectionFailureWatcher");
  using atoms = setup();
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], now: startMs });
  using _clock = { [Symbol.dispose]: () => void vi.useRealTimers() };
  const report = vi.fn();
  const stop = startConnectionFailureWatcher({ ...atoms, report });
  using _watcher = { [Symbol.dispose]: stop };

  atoms.registry.set(
    atoms.connectionStateAtom(other),
    AsyncResult.success({
      ...AVAILABLE_CONNECTION_STATE,
      phase: "connected",
    }),
  );
  // The transport value is an opaque presence token for the session watcher.
  atoms.registry.set(
    atoms.transportSessionAtom(other),
    AsyncResult.success(Option.some({} as RpcSession)),
  );
  const failure = Object.assign(new Error("The session lookup failed."), {
    _tag: "SessionLookupFailed",
  });
  atoms.registry.set(atoms.sessionStateAtom(owner), AsyncResult.failure(Cause.fail(failure)));
  expect(report).toHaveBeenCalledWith(
    expect.objectContaining({
      environmentId: owner,
      kind: "session",
      reasonCode: failure._tag,
      message: failure.message,
    }),
  );

  await vi.advanceTimersByTimeAsync(29_999);
  expect(report).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(2);
  expect(report).toHaveBeenCalledTimes(2);
  expect(report).toHaveBeenLastCalledWith(
    expect.objectContaining({
      environmentId: other,
      kind: "session",
      reasonCode: "session-unresolved",
    }),
  );
});

it("client failure watcher and reporter aggregate repeated connection attempts per reason and environment for ten minutes", async () => {
  const { startConnectionFailureWatcher } = await import("./connectionFailureWatcher");
  const { makeClientFailureReporter } =
    await import("@t3tools/client-runtime/clientFailures/reporter");
  using atoms = setup();
  let now = startMs;
  const send = vi.fn(
    async (_destination: EnvironmentId, _reports: ReadonlyArray<ClientFailureReport>) => {},
  );
  const reporter = makeClientFailureReporter({
    send,
    primaryEnvironmentId: () => null,
    now: () => now,
    schedule: () => () => {},
  });
  const stop = startConnectionFailureWatcher({ ...atoms, report: reporter.report });
  using _watcher = { [Symbol.dispose]: stop };
  const failAttempt = (
    environmentId: EnvironmentId,
    reason: "network" | "timeout",
    attempt: number,
  ) =>
    atoms.registry.set(
      atoms.connectionStateAtom(environmentId),
      AsyncResult.success({
        ...AVAILABLE_CONNECTION_STATE,
        phase: "backoff",
        attempt,
        lastFailure: new ConnectionTransientError({ reason, detail: `Attempt ${attempt} failed.` }),
      }),
    );

  failAttempt(owner, "network", 1);
  now += 25_000;
  failAttempt(owner, "network", 2);
  failAttempt(owner, "timeout", 3);
  failAttempt(other, "network", 1);
  await reporter.flush();

  const reports = send.mock.calls.flatMap(([, batch]) => batch);
  const ownerReports = reports.filter((report) => report.environmentId === owner);
  expect(reports).toHaveLength(3);
  expect(ownerReports).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ kind: "connection", count: 2 }),
      expect.objectContaining({ kind: "connection", count: 1 }),
    ]),
  );
  expect(new Set(ownerReports.map((report) => report.reasonCode)).size).toBe(2);
  expect(reports).toContainEqual(
    expect.objectContaining({ environmentId: other, kind: "connection", count: 1 }),
  );

  now += 25_000;
  failAttempt(owner, "network", 4);
  await reporter.flush();
  expect(send.mock.calls.flatMap(([, batch]) => batch)).toEqual(reports);
});

it("client failure watcher times a replacement transport's own session lookup even while the atom keeps the old answer", async () => {
  const { startConnectionFailureWatcher } = await import("./connectionFailureWatcher");
  using atoms = setup();
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], now: startMs });
  using _clock = { [Symbol.dispose]: () => void vi.useRealTimers() };
  const report = vi.fn();
  const onConnected = vi.fn();
  const stop = startConnectionFailureWatcher({ ...atoms, report, onConnected });
  using _watcher = { [Symbol.dispose]: stop };
  const sessionAtom = atoms.sessionStateAtom(owner);
  const transportAtom = atoms.transportSessionAtom(owner);

  atoms.registry.set(transportAtom, AsyncResult.success(Option.some({} as RpcSession)));
  const answered = AsyncResult.success({} as AuthSessionState);
  atoms.registry.set(sessionAtom, answered);
  await vi.advanceTimersByTimeAsync(31_000);
  expect(report).not.toHaveBeenCalled();

  // The reconnect: the atom keeps the old answer, waiting, and the new lookup never ends.
  atoms.registry.set(sessionAtom, AsyncResult.waiting(answered));
  atoms.registry.set(transportAtom, AsyncResult.success(Option.some({} as RpcSession)));
  await vi.advanceTimersByTimeAsync(29_999);
  expect(report).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(2);
  expect(report).toHaveBeenCalledWith(
    expect.objectContaining({ environmentId: owner, reasonCode: "session-unresolved" }),
  );

  atoms.registry.set(
    atoms.connectionStateAtom(owner),
    AsyncResult.success({ ...AVAILABLE_CONNECTION_STATE, phase: "connected" }),
  );
  atoms.registry.set(
    atoms.connectionStateAtom(owner),
    AsyncResult.success({ ...AVAILABLE_CONNECTION_STATE, phase: "connected", attempt: 2 }),
  );
  expect(onConnected.mock.calls).toEqual([[owner]]);
});

it("client failure watcher marks a connected session unresolved at its deadline and clears it once the lookup answers", async () => {
  const { startConnectionFailureWatcher } = await import("./connectionFailureWatcher");
  using atoms = setup();
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], now: startMs });
  using _clock = { [Symbol.dispose]: () => void vi.useRealTimers() };
  const onSessionUnresolvedChange = vi.fn();
  const stop = startConnectionFailureWatcher({
    ...atoms,
    report: vi.fn(),
    onSessionUnresolvedChange,
  });
  using _watcher = { [Symbol.dispose]: stop };

  atoms.registry.set(
    atoms.transportSessionAtom(owner),
    AsyncResult.success(Option.some({} as RpcSession)),
  );
  await vi.advanceTimersByTimeAsync(29_999);
  expect(onSessionUnresolvedChange).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(2);
  expect(onSessionUnresolvedChange).toHaveBeenCalledExactlyOnceWith(owner, true);

  atoms.registry.set(
    atoms.sessionStateAtom(owner),
    AsyncResult.success({ authenticated: true } as AuthSessionState),
  );
  expect(onSessionUnresolvedChange).toHaveBeenLastCalledWith(owner, false);
  expect(onSessionUnresolvedChange).toHaveBeenCalledTimes(2);
});
