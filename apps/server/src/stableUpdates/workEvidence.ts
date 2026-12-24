// oxlint-disable effecttsgo/node-builtin-import -- Async non-blocking NetworkManager probe runs outside the event loop to detect metered links safely.
import * as NodeChildProcess from "node:child_process";

import type {
  StableUpdateClientWorkReportInput,
  StableUpdateConnectionKind,
} from "@t3tools/contracts/stableUpdates";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

export const DEFAULT_CLIENT_WORK_EVIDENCE_MAX_AGE_MS = 60_000;

export interface ClientWorkEvidenceSummary {
  readonly unsavedDrafts: ReadonlyArray<string>;
  readonly inUse: boolean;
  readonly connection?: StableUpdateConnectionKind;
  readonly reportedAtMs: number;
  /** Earliest report observation timestamp among active connections (never fabricated at seal time). */
  readonly observedAtMs: number;
  readonly activeConnectionCount: number;
}

interface StoredClientWorkReport {
  readonly connectionId: string;
  readonly unsavedDrafts: ReadonlyArray<string>;
  readonly inUse: boolean;
  readonly connection?: StableUpdateConnectionKind;
  readonly reportedAtMs: number;
}

interface RegisteredClientConnection {
  readonly connectionId: string;
  readonly registeredAtMs: number;
  readonly protocolVersion?: number;
  readonly report?: StoredClientWorkReport;
}

export interface StableUpdateWorkEvidenceService {
  /** Registers an active interactive client connection before its first work report arrives. */
  readonly registerConnection: (
    connectionId: string,
    meta?: { readonly protocolVersion?: number },
  ) => Effect.Effect<void>;
  /** Records a fresh work/network report for one authenticated interactive client connection. */
  readonly report: (
    connectionId: string,
    input: StableUpdateClientWorkReportInput,
  ) => Effect.Effect<void>;
  /** Removes a connection and its report when that interactive connection closes. */
  readonly clear: (connectionId: string) => Effect.Effect<void>;
  /**
   * Returns aggregated fresh client work evidence across all active connections, or `undefined`
   * when any active connection has not yet reported or its evidence is stale (fail closed).
   * When connection tracking is enabled and zero interactive connections exist, explicitly returns
   * an idle empty-connection summary instead of treating zero clients as missing evidence.
   */
  readonly readFresh: (maxAgeMs?: number) => Effect.Effect<ClientWorkEvidenceSummary | undefined>;
  /**
   * Reads the latest fresh client-reported network kind, or `undefined` when missing/stale.
   */
  readonly readFreshConnection: (
    maxAgeMs?: number,
  ) => Effect.Effect<StableUpdateConnectionKind | undefined>;
  /** Returns distinct protocol versions of currently registered interactive client connections. */
  readonly readActiveProtocolVersions: Effect.Effect<ReadonlyArray<number>>;
}

export class StableUpdateWorkEvidence extends Context.Service<
  StableUpdateWorkEvidence,
  StableUpdateWorkEvidenceService
>()("t3/stableUpdates/workEvidence/StableUpdateWorkEvidence") {}

/**
 * Parses NetworkManager `Metered` D-Bus uint32 values (`busctl get-property ... Metered`):
 *   0 = unknown, 1 = yes, 2 = no, 3 = guess-yes, 4 = guess-no.
 * Never treats unknown or unparseable output as unmetered.
 */
export function parseNetworkManagerMeteredProperty(output: string): StableUpdateConnectionKind {
  const trimmed = output.trim();
  const match = /\b([0-4])\b/u.exec(trimmed);
  if (match === null) return "unknown";
  switch (match[1]) {
    case "1":
    case "3":
      return "metered";
    case "2":
    case "4":
      return "unmetered";
    default:
      return "unknown";
  }
}

/**
 * Parses `nmcli -t -f GENERAL.METERED dev show` output.
 * Any `yes` / `yes (guessed)` -> `metered`; any `no` / `no (guessed)` (with no `yes`) -> `unmetered`;
 * absent / unknown -> `unknown`.
 */
export function parseNmcliMeteredOutput(output: string): StableUpdateConnectionKind {
  const lines = output
    .split(/\r?\n/u)
    .map((line) => line.trim().toLowerCase())
    .filter((line) => line.length > 0);
  let sawUnmetered = false;
  for (const line of lines) {
    const value = line.includes(":") ? line.slice(line.indexOf(":") + 1).trim() : line;
    if (value.startsWith("yes")) return "metered";
    if (value.startsWith("no")) sawUnmetered = true;
  }
  return sawUnmetered ? "unmetered" : "unknown";
}

function execFileAsync(
  command: string,
  args: ReadonlyArray<string>,
  timeoutMs: number,
): Promise<string | undefined> {
  return new Promise((resolve) => {
    NodeChildProcess.execFile(
      command,
      [...args],
      { encoding: "utf8", timeout: timeoutMs },
      (error, stdout) => {
        if (error !== null) {
          resolve(undefined);
          return;
        }
        resolve(stdout);
      },
    );
  });
}

/**
 * Detects the local Linux host's metered network status asynchronously without blocking the event
 * loop. Always fails closed to `"unknown"` when no probe can prove the network is unmetered.
 */
export const detectHostNetworkConnection = Effect.fn(
  "StableUpdates.workEvidence.detectHostNetworkConnection",
)(function* (options?: {
  readonly runProbe?: (command: string, args: ReadonlyArray<string>) => Promise<string | undefined>;
  readonly timeoutMs?: number;
}): Effect.fn.Return<StableUpdateConnectionKind> {
  const timeoutMs = options?.timeoutMs ?? 2_000;
  const probe =
    options?.runProbe ??
    ((command: string, args: ReadonlyArray<string>) => execFileAsync(command, args, timeoutMs));

  const busctlOut = yield* Effect.promise(() =>
    probe("busctl", [
      "get-property",
      "org.freedesktop.NetworkManager",
      "/org/freedesktop/NetworkManager",
      "org.freedesktop.NetworkManager",
      "Metered",
    ]),
  );
  if (busctlOut !== undefined) {
    const parsed = parseNetworkManagerMeteredProperty(busctlOut);
    if (parsed !== "unknown") return parsed;
  }

  const nmcliOut = yield* Effect.promise(() =>
    probe("nmcli", ["-t", "-f", "GENERAL.METERED", "dev", "show"]),
  );
  if (nmcliOut !== undefined) {
    return parseNmcliMeteredOutput(nmcliOut);
  }

  return "unknown";
});

export const makeStableUpdateWorkEvidence = Effect.fn("StableUpdates.workEvidence.make")(
  function* (options?: {
    readonly defaultMaxAgeMs?: number;
    /** When true, an observed empty connection set explicitly reports zero drafts / not in use. */
    readonly observeEmptyConnections?: boolean;
  }): Effect.fn.Return<StableUpdateWorkEvidenceService> {
    const defaultMaxAgeMs = options?.defaultMaxAgeMs ?? DEFAULT_CLIENT_WORK_EVIDENCE_MAX_AGE_MS;
    const connectionsRef = yield* Ref.make<ReadonlyMap<string, RegisteredClientConnection>>(
      new Map(),
    );
    const trackingObservedRef = yield* Ref.make<boolean>(options?.observeEmptyConnections === true);

    const registerConnection = Effect.fn("StableUpdates.workEvidence.registerConnection")(
      function* (connectionId: string, meta?: { readonly protocolVersion?: number }) {
        const normalized = connectionId.trim();
        if (normalized === "") return;
        const nowMs = yield* Clock.currentTimeMillis;
        yield* Ref.set(trackingObservedRef, true);
        yield* Ref.update(connectionsRef, (current) => {
          const next = new Map(current);
          const existing = current.get(normalized);
          next.set(normalized, {
            connectionId: normalized,
            registeredAtMs: existing?.registeredAtMs ?? nowMs,
            ...(meta?.protocolVersion !== undefined
              ? { protocolVersion: meta.protocolVersion }
              : existing?.protocolVersion !== undefined
                ? { protocolVersion: existing.protocolVersion }
                : {}),
            ...(existing?.report === undefined ? {} : { report: existing.report }),
          });
          return next;
        });
      },
    );

    const report = Effect.fn("StableUpdates.workEvidence.report")(function* (
      connectionId: string,
      input: StableUpdateClientWorkReportInput,
    ) {
      const normalized = connectionId.trim();
      if (normalized === "") return;
      const nowMs = yield* Clock.currentTimeMillis;
      const entry: StoredClientWorkReport = {
        connectionId: normalized,
        unsavedDrafts: [...input.unsavedDrafts],
        inUse: input.inUse,
        ...(input.connection === undefined ? {} : { connection: input.connection }),
        reportedAtMs: nowMs,
      };
      yield* Ref.update(connectionsRef, (current) => {
        const next = new Map(current);
        const existing = current.get(normalized);
        next.set(normalized, {
          connectionId: normalized,
          registeredAtMs: existing?.registeredAtMs ?? nowMs,
          ...(existing?.protocolVersion === undefined
            ? {}
            : { protocolVersion: existing.protocolVersion }),
          report: entry,
        });
        return next;
      });
    });

    const clear = Effect.fn("StableUpdates.workEvidence.clear")(function* (connectionId: string) {
      const normalized = connectionId.trim();
      if (normalized === "") return;
      yield* Ref.update(connectionsRef, (current) => {
        if (!current.has(normalized)) return current;
        const next = new Map(current);
        next.delete(normalized);
        return next;
      });
    });

    const readFresh = Effect.fn("StableUpdates.workEvidence.readFresh")(function* (
      maxAgeMs = defaultMaxAgeMs,
    ): Effect.fn.Return<ClientWorkEvidenceSummary | undefined> {
      const connections = yield* Ref.get(connectionsRef);
      const nowMs = yield* Clock.currentTimeMillis;
      if (connections.size === 0) {
        const trackingObserved = yield* Ref.get(trackingObservedRef);
        if (!trackingObserved) {
          return undefined;
        }
        return {
          unsavedDrafts: [],
          inUse: false,
          reportedAtMs: nowMs,
          observedAtMs: nowMs,
          activeConnectionCount: 0,
        };
      }
      const drafts = new Set<string>();
      let inUse = false;
      let freshestAtMs = 0;
      let oldestAtMs = Number.POSITIVE_INFINITY;
      let connection: StableUpdateConnectionKind | undefined;
      for (const conn of connections.values()) {
        const entry = conn.report;
        if (entry === undefined) {
          // Active connection has not reported yet: fail closed.
          return undefined;
        }
        if (nowMs - entry.reportedAtMs > maxAgeMs || entry.reportedAtMs > nowMs + 60_000) {
          // Stale or invalid clock report from any active connection fails closed.
          return undefined;
        }
        for (const draft of entry.unsavedDrafts) {
          drafts.add(draft);
        }
        if (entry.inUse) inUse = true;
        if (entry.reportedAtMs < oldestAtMs) {
          oldestAtMs = entry.reportedAtMs;
        }
        if (entry.reportedAtMs >= freshestAtMs) {
          freshestAtMs = entry.reportedAtMs;
          if (entry.connection !== undefined) {
            connection = entry.connection;
          }
        }
      }
      return {
        unsavedDrafts: [...drafts],
        inUse,
        ...(connection === undefined ? {} : { connection }),
        reportedAtMs: freshestAtMs,
        observedAtMs: Number.isFinite(oldestAtMs) ? oldestAtMs : freshestAtMs,
        activeConnectionCount: connections.size,
      };
    });

    const readFreshConnection = Effect.fn("StableUpdates.workEvidence.readFreshConnection")(
      function* (
        maxAgeMs = defaultMaxAgeMs,
      ): Effect.fn.Return<StableUpdateConnectionKind | undefined> {
        const connections = yield* Ref.get(connectionsRef);
        if (connections.size === 0) return undefined;
        const nowMs = yield* Clock.currentTimeMillis;
        let latestAtMs = -1;
        let latestConnection: StableUpdateConnectionKind | undefined;
        for (const conn of connections.values()) {
          const entry = conn.report;
          if (entry === undefined || entry.connection === undefined) continue;
          if (nowMs - entry.reportedAtMs > maxAgeMs || entry.reportedAtMs > nowMs + 60_000) {
            continue;
          }
          if (entry.reportedAtMs >= latestAtMs) {
            latestAtMs = entry.reportedAtMs;
            latestConnection = entry.connection;
          }
        }
        return latestConnection;
      },
    );

    const readActiveProtocolVersions = Ref.get(connectionsRef).pipe(
      Effect.map((connections) => {
        const versions = new Set<number>();
        for (const conn of connections.values()) {
          if (conn.protocolVersion !== undefined) {
            versions.add(conn.protocolVersion);
          }
        }
        return [...versions].sort((left, right) => left - right);
      }),
    );

    return {
      registerConnection,
      report,
      clear,
      readFresh,
      readFreshConnection,
      readActiveProtocolVersions,
    };
  },
);

export const layer = Layer.effect(
  StableUpdateWorkEvidence,
  makeStableUpdateWorkEvidence({ observeEmptyConnections: true }),
);
