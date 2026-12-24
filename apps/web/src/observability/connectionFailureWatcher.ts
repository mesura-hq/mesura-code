/**
 * Mesura: reports connection and session failures for every environment in the catalog. It only
 * observes the existing atoms, so the supervisor itself stays as upstream wrote it.
 */
import type {
  ConnectionAttemptError,
  SupervisorConnectionState,
} from "@t3tools/client-runtime/connection";
import { clientFailureReasonFromCause } from "@t3tools/client-runtime/clientFailures/reasons";
import type { ClientFailureReportInput } from "@t3tools/client-runtime/clientFailures/reporter";
import type { EnvironmentCatalogState } from "@t3tools/client-runtime/state/connections";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import type * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { msg } from "gt-react";

import { m } from "../i18n/messages";

/** How long a connected environment may leave its session state unanswered. */
export const SESSION_UNRESOLVED_AFTER_MS = 30_000;

export interface ConnectionFailureWatcherInput {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  readonly connectionStateAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<SupervisorConnectionState, unknown>>;
  readonly sessionStateAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<unknown, unknown>>;
  readonly transportSessionAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AsyncResult.AsyncResult<Option.Option<unknown>, unknown>>;
  readonly report: (input: ClientFailureReportInput) => void;
  /** Called when an environment's connection becomes connected, so held reports can go. */
  readonly onConnected?: (environmentId: EnvironmentId) => void;
  /** Called when a connected session lookup passes, or leaves, the unresolved deadline. */
  readonly onSessionUnresolvedChange?: (environmentId: EnvironmentId, unresolved: boolean) => void;
}

/**
 * The error tag alone would merge a network failure with a timeout; the error's own reason keeps
 * them apart in the log.
 */
const connectionReasonCode = (failure: ConnectionAttemptError) =>
  `${failure._tag}:${failure.reason}`;

function connectionDetail(state: SupervisorConnectionState, failure: ConnectionAttemptError) {
  return {
    phase: state.phase,
    attempt: state.attempt,
    ...(failure.hop === undefined ? {} : { hop: failure.hop }),
    ...(failure.via === undefined ? {} : { via: failure.via }),
    ...(failure.failureCause === undefined ? {} : { failureCause: failure.failureCause }),
    ...(failure.httpStatus === undefined ? {} : { httpStatus: failure.httpStatus }),
    ...(failure.traceId === undefined ? {} : { traceId: failure.traceId }),
  };
}

function watchEnvironment(
  input: ConnectionFailureWatcherInput,
  environmentId: EnvironmentId,
): () => void {
  const { registry, report } = input;
  const sessionAtom = input.sessionStateAtom(environmentId);
  let reportedConnectionFailure: ConnectionAttemptError | null = null;
  let wasConnected = false;
  let reportedSessionCause: Cause.Cause<unknown> | null = null;
  // The transport whose session lookup is being timed, and the one whose lookup settled.
  let transport: unknown = null;
  let settledTransport: unknown = null;
  let unresolvedTimer: ReturnType<typeof setTimeout> | null = null;
  let unresolved = false;

  const setUnresolved = (next: boolean) => {
    if (next === unresolved) return;
    unresolved = next;
    input.onSessionUnresolvedChange?.(environmentId, next);
  };

  const clearUnresolvedTimer = () => {
    if (unresolvedTimer !== null) clearTimeout(unresolvedTimer);
    unresolvedTimer = null;
    setUnresolved(false);
  };

  const syncUnresolvedTimer = () => {
    if (transport === null || settledTransport === transport) {
      clearUnresolvedTimer();
      return;
    }
    if (unresolvedTimer !== null) return;
    unresolvedTimer = setTimeout(() => {
      unresolvedTimer = null;
      setUnresolved(true);
      report({
        kind: "session",
        reasonCode: "session-unresolved",
        message: m(
          msg`The session state stayed unresolved for ${{ seconds: SESSION_UNRESOLVED_AFTER_MS / 1000 }} seconds while connected.`,
        ),
        surface: "environment-session",
        environmentId,
      });
    }, SESSION_UNRESOLVED_AFTER_MS);
  };

  /**
   * A result counts as this transport's answer only once it stops waiting: across a reconnect
   * the atom keeps the previous transport's value, marked waiting, until the new lookup ends.
   */
  const noteSessionResult = (result: AsyncResult.AsyncResult<unknown, unknown>) => {
    if (result._tag !== "Initial" && !result.waiting) settledTransport = transport;
  };

  const stopConnection = registry.subscribe(
    input.connectionStateAtom(environmentId),
    (result) => {
      if (result._tag !== "Success") return;
      const connected = result.value.phase === "connected";
      if (connected && !wasConnected) input.onConnected?.(environmentId);
      wasConnected = connected;
      const failure = result.value.lastFailure;
      if (failure === null || failure === reportedConnectionFailure) return;
      reportedConnectionFailure = failure;
      report({
        kind: "connection",
        reasonCode: connectionReasonCode(failure),
        message: failure.message,
        surface: "environment-connection",
        environmentId,
        detail: connectionDetail(result.value, failure),
      });
    },
    { immediate: true },
  );

  const stopSession = registry.subscribe(
    sessionAtom,
    (result) => {
      noteSessionResult(result);
      syncUnresolvedTimer();
      if (result._tag !== "Failure" || result.waiting || Cause.hasInterruptsOnly(result.cause)) {
        return;
      }
      if (result.cause === reportedSessionCause) return;
      reportedSessionCause = result.cause;
      const reason = clientFailureReasonFromCause(result.cause);
      report({
        kind: "session",
        reasonCode: reason.code,
        message: reason.message,
        surface: "environment-session",
        environmentId,
      });
    },
    { immediate: true },
  );

  const stopTransport = registry.subscribe(
    input.transportSessionAtom(environmentId),
    (result) => {
      const next = result._tag === "Success" ? Option.getOrNull(result.value) : null;
      if (next === transport) return;
      transport = next;
      clearUnresolvedTimer();
      // Reading the session now also covers a lookup that settled before this callback ran.
      if (next !== null) noteSessionResult(registry.get(sessionAtom));
      syncUnresolvedTimer();
    },
    { immediate: true },
  );

  return () => {
    stopConnection();
    stopSession();
    stopTransport();
    clearUnresolvedTimer();
  };
}

/** Starts watching; the returned function stops every subscription and timer. */
export function startConnectionFailureWatcher(input: ConnectionFailureWatcherInput): () => void {
  const watched = new Map<EnvironmentId, () => void>();
  const stopCatalog = input.registry.subscribe(
    input.catalogValueAtom,
    (catalog) => {
      for (const environmentId of catalog.entries.keys()) {
        if (!watched.has(environmentId)) {
          watched.set(environmentId, watchEnvironment(input, environmentId));
        }
      }
      for (const [environmentId, stop] of watched) {
        if (!catalog.entries.has(environmentId)) {
          stop();
          watched.delete(environmentId);
        }
      }
    },
    { immediate: true },
  );
  return () => {
    stopCatalog();
    for (const stop of watched.values()) stop();
    watched.clear();
  };
}
