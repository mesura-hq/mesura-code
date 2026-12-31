/**
 * Mesura: the web client's failure reporter. Capture points call `reportClientFailure`; the
 * reporter sends each failure to the environment that owns the failing resource, and every new
 * failure also becomes a client span so it shows in the trace beside the requests around it.
 */
import { environmentQueryOwner } from "@t3tools/client-runtime/clientFailures/queryOwners";
import {
  type ClientFailureReason,
  clientFailureReasonFromCause,
} from "@t3tools/client-runtime/clientFailures/reasons";
import {
  type ClientFailureReporter,
  type ClientFailureReportInput,
  makeClientFailureReporter,
} from "@t3tools/client-runtime/clientFailures/reporter";
import {
  createEnvironmentRpcCommand,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { AssetResource } from "@t3tools/contracts/assets";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import type * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useAtomValue } from "@effect/atom-react";
import { useEffect, useRef } from "react";

import { environmentCatalog } from "../connection/catalog";
import { connectionAtomRuntime } from "../connection/runtime";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { primaryEnvironmentIdAtom } from "../state/primaryEnvironment";
import { environmentSession } from "../state/session";
import * as ClientTracer from "./clientTracer";
import { startConnectionFailureWatcher } from "./connectionFailureWatcher";

function traceClientFailure(input: ClientFailureReportInput): void {
  try {
    Effect.runFork(
      Effect.void.pipe(
        Effect.withSpan("web.clientFailure", {
          attributes: {
            "client_failure.kind": input.kind,
            "client_failure.reason_code": input.reasonCode,
            "client_failure.message": input.message,
            "client_failure.surface": input.surface,
            "client_failure.environment_id": input.environmentId,
            ...(input.threadId === undefined ? {} : { "client_failure.thread_id": input.threadId }),
            ...(input.resource === undefined ? {} : { "client_failure.resource": input.resource }),
          },
        }),
        Effect.provide(ClientTracer.layer),
      ),
    );
  } catch {
    // The trace is a convenience; the report itself is what must not be lost.
  }
}

// Built on first use: the capture points sit in modules the connection runtime imports.
let reporter: ClientFailureReporter | null = null;

function clientFailureReporter(): ClientFailureReporter {
  if (reporter !== null) return reporter;
  const reportCommand = createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "mesura:client-failures:report",
    tag: WS_METHODS.clientFailuresReport,
  });
  reporter = makeClientFailureReporter({
    send: async (destination, reports, signal) => {
      const result = await runAtomCommand(
        appAtomRegistry,
        reportCommand,
        { environmentId: destination, input: { reports } },
        // A failed send is retried by the reporter and never reported, here or in the log. The
        // signal interrupts the request when the reporter's deadline passes.
        { reportFailure: false, reportDefect: false, signal },
      );
      if (result._tag === "Failure") throw squashAtomCommandFailure(result);
    },
    primaryEnvironmentId: () => appAtomRegistry.get(primaryEnvironmentIdAtom),
    now: () => Date.now(),
    schedule: (delayMs, run) => {
      const timer = setTimeout(run, delayMs);
      return () => clearTimeout(timer);
    },
    onNewFailure: traceClientFailure,
  });
  return reporter;
}

/** Starts the next test with no queued reports, repeat windows or send history. */
export function __resetClientFailureReporterForTests(): void {
  reporter = null;
}

export function reportClientFailure(input: ClientFailureReportInput): void {
  try {
    clientFailureReporter().report(input);
  } catch {
    // Reporting must never break the code that saw the failure.
  }
}

let stopConnectionWatcher: (() => void) | null = null;

/** True while a connected environment's session lookup is past the unresolved deadline. */
export const sessionUnresolvedAtom = Atom.family((_environmentId: EnvironmentId) =>
  Atom.make(false).pipe(Atom.keepAlive),
);

const NO_SESSION_UNRESOLVED_ATOM = Atom.make(false);

export function useSessionUnresolved(environmentId: EnvironmentId | null): boolean {
  return useAtomValue(
    environmentId === null ? NO_SESSION_UNRESOLVED_ATOM : sessionUnresolvedAtom(environmentId),
  );
}

/** Idempotent: starts the connection and session watcher once per page. */
export function startClientFailureReporting(): void {
  if (stopConnectionWatcher !== null) return;
  stopConnectionWatcher = startConnectionFailureWatcher({
    registry: appAtomRegistry,
    catalogValueAtom: environmentCatalog.catalogValueAtom,
    connectionStateAtom: environmentCatalog.stateAtom,
    sessionStateAtom: environmentSession.sessionStateAtom,
    transportSessionAtom: environmentSession.transportSessionAtom,
    report: reportClientFailure,
    onConnected: (environmentId) => clientFailureReporter().retryDestination(environmentId),
    onSessionUnresolvedChange: (environmentId, unresolved) =>
      appAtomRegistry.set(sessionUnresolvedAtom(environmentId), unresolved),
  });
}

const assetResourceLabel = (resource: AssetResource) =>
  "path" in resource && typeof resource.path === "string"
    ? resource.path
    : JSON.stringify(resource);

export interface AssetUrlFailure {
  readonly resource: AssetResource;
  readonly cause: ClientFailureReason;
}

const NO_ASSET_URL_FAILURES: ReadonlyArray<AssetUrlFailure> = [];

/** The failure an asset URL state carries, as a list for `useReportAssetUrlFailures`. */
export function assetUrlStateFailures(
  resource: AssetResource | null,
  state: { readonly _tag: string; readonly cause?: ClientFailureReason },
): ReadonlyArray<AssetUrlFailure> {
  return resource === null || state._tag !== "Failure" || state.cause === undefined
    ? NO_ASSET_URL_FAILURES
    : [{ resource, cause: state.cause }];
}

export function assetUrlFailureReport(
  environmentId: EnvironmentId,
  { resource, cause }: AssetUrlFailure,
): ClientFailureReportInput {
  return {
    kind:
      cause.code === "file-access" || cause.code === "missing-file-access"
        ? "file-access"
        : "asset-url",
    reasonCode: cause.code,
    message: cause.message,
    surface: `asset:${resource._tag}`,
    environmentId,
    ...("threadId" in resource ? { threadId: resource.threadId } : {}),
    resource: assetResourceLabel(resource),
    ...(cause.detail === undefined ? {} : { detail: { ...cause.detail } }),
  };
}

/** React sees gate failures and invalid URLs. The mint reports its own failures. */
export function useReportAssetUrlFailures(
  environmentId: EnvironmentId | null,
  failures: ReadonlyArray<AssetUrlFailure>,
): void {
  // Callers rebuild the list on every render; its JSON is the stable identity.
  const failuresKey =
    environmentId === null || failures.length === 0 ? null : JSON.stringify(failures);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- sends the failure to the environment's log, outside React
  useEffect(() => {
    if (environmentId === null || failuresKey === null) return;
    for (const failure of JSON.parse(failuresKey) as ReadonlyArray<AssetUrlFailure>) {
      reportClientFailure(assetUrlFailureReport(environmentId, failure));
    }
  }, [environmentId, failuresKey]);
}

/**
 * Reports a failing environment query to the environment the query reads from, with its atom
 * label as the surface. Each settled failure is reported once; the copy a refresh keeps while it
 * waits is not a new one, and an atom no environment query factory built has no owner to tell.
 */
export function useReportQueryFailure(
  atom: Atom.Atom<AsyncResult.AsyncResult<unknown, unknown>>,
  result: AsyncResult.AsyncResult<unknown, unknown>,
): void {
  const settledCause =
    result._tag === "Failure" && !result.waiting && !Cause.hasInterruptsOnly(result.cause)
      ? result.cause
      : null;
  const label = atom.label?.[0] ?? null;
  const owner = environmentQueryOwner(atom);
  const reportedCause = useRef<Cause.Cause<unknown> | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- sends the failure to the environment's log, outside React
  useEffect(() => {
    if (settledCause === null || label === null || owner === null) return;
    if (reportedCause.current === settledCause) return;
    reportedCause.current = settledCause;
    const reason = clientFailureReasonFromCause(settledCause);
    reportClientFailure({
      kind: "query",
      reasonCode: reason.code,
      message: reason.message,
      surface: label,
      environmentId: owner,
    });
  }, [settledCause, label, owner]);
}

/** The reason code of a media element that failed with no HTTP status to name it. */
export const MEDIA_LOAD_FAILED = "media-load-failed";

/** A failed media load before its status probe answers, or when it cannot. */
export function mediaLoadFailedCause(observedAt: string): ClientFailureReason {
  return {
    code: MEDIA_LOAD_FAILED,
    // oxlint-disable-next-line t3code/no-untranslated-copy -- log text; the chat shows its own translated reason
    message: "The file failed to load.",
    detail: { observedAt },
  };
}

export type MediaLoadSurface = "chat-image" | "chat-video" | "chat-audio";

/** One deadline for the whole probe: a stalled status request must not hold the report back. */
export const MEDIA_LOAD_PROBE_TIMEOUT_MS = 5_000;

/** HEAD first; a server that refuses HEAD still answers a one-byte ranged GET. */
export async function probeHttpStatus(url: string): Promise<number | null> {
  if (!/^https?:/i.test(new URL(url, window.location.href).protocol)) return null;
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(), MEDIA_LOAD_PROBE_TIMEOUT_MS);
  const request = (init: RequestInit) =>
    fetch(url, { ...init, cache: "no-store", signal: deadline.signal });
  try {
    try {
      const head = await request({ method: "HEAD" });
      if (head.status !== 405 && head.status !== 501) return head.status;
    } catch {
      // A refused HEAD can still be answered by GET.
    }
    if (deadline.signal.aborted) return null;
    try {
      const get = await request({ headers: { Range: "bytes=0-0" } });
      void get.body?.cancel();
      return get.status;
    } catch {
      return null;
    }
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Reports a media element that failed after its URL was issued, with that URL's HTTP status and
 * the time the element failed. One probe per call: callers call it once per failed source. The
 * URL itself is not reported, because it carries a signed token.
 */
export async function reportMediaLoadFailure(input: {
  readonly environmentId: EnvironmentId;
  readonly resource: AssetResource;
  readonly surface: MediaLoadSurface;
  readonly url: string;
  readonly observedAt: string;
}): Promise<ClientFailureReason> {
  const httpStatus = await probeHttpStatus(input.url).catch(() => null);
  const cause: ClientFailureReason =
    httpStatus === null
      ? mediaLoadFailedCause(input.observedAt)
      : {
          code: `http-${httpStatus}`,
          // oxlint-disable-next-line t3code/no-untranslated-copy -- log text; the chat shows its own translated reason
          message: `The file failed to load (HTTP ${httpStatus}).`,
          detail: { httpStatus, observedAt: input.observedAt },
        };
  reportClientFailure({
    kind: "media-load",
    reasonCode: cause.code,
    message: cause.message,
    surface: input.surface,
    environmentId: input.environmentId,
    ...("threadId" in input.resource ? { threadId: input.resource.threadId } : {}),
    resource: assetResourceLabel(input.resource),
    ...(cause.detail === undefined ? {} : { detail: { ...cause.detail } }),
  });
  return cause;
}
