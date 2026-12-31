import { useAtomValue } from "@effect/atom-react";
import { parseScopedThreadKey } from "@t3tools/client-runtime/environment";
import type { NetworkStatus } from "@t3tools/client-runtime/connection";
import {
  buildHostClientWorkReport,
  collectOpaqueDraftIdsByEnvironment,
  createStableUpdateActivityState,
  isStableUpdateClientInUse,
  msUntilStableUpdateClientIdle,
  recordStableUpdateActivity,
  resolveStableUpdateStatusPollIntervalMs,
  sameClientWorkReport,
  setStableUpdateActivityVisibility,
  STABLE_UPDATE_WORK_HEARTBEAT_MS,
  type DraftPresenceEntry,
  type StableUpdateActivityState,
} from "@t3tools/client-runtime/stable-updates";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { StableUpdateClientWorkReportInput } from "@t3tools/contracts/stableUpdates";
import * as Option from "effect/Option";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { composerDraftHasUserContent, useComposerDraftStore } from "../composerDraftStore";
import { environmentCatalog } from "../connection/catalog";
import { onPageInput } from "../pushNotifications/pageInput";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { useEnvironments } from "../state/environments";
import { usePreparedConnection } from "../state/session";
import { stableUpdatesReportClientWorkCommand } from "./rpc";
import {
  readStableUpdateState,
  refreshStableUpdateHistory,
  refreshStableUpdateStatus,
  rehydratePersistedStableUpdateOperation,
  useStableUpdateState,
} from "./store";

interface NetworkInformationLike {
  readonly saveData?: boolean;
  readonly type?: string;
  readonly addEventListener?: (type: "change", listener: () => void) => void;
  readonly removeEventListener?: (type: "change", listener: () => void) => void;
}

function readNavigatorConnection(): NetworkInformationLike | undefined {
  if (typeof navigator === "undefined") return undefined;
  return (navigator as Navigator & { readonly connection?: NetworkInformationLike }).connection;
}

function readBrowserMeteredFlag(): boolean | undefined {
  const connection = readNavigatorConnection();
  if (connection === undefined) return undefined;
  if (connection.saveData === true || connection.type === "cellular") return true;
  if (connection.type === "ethernet" || connection.type === "wifi") return false;
  return undefined;
}

function isFromStableUpdateControl(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  return target.closest('[data-stable-update-control="true"]') !== null;
}

function snapshotDraftPresenceByEnvironment(): ReadonlyMap<string, ReadonlyArray<string>> {
  const store = useComposerDraftStore.getState();
  const entries: Array<DraftPresenceEntry> = [];
  for (const [key, draft] of Object.entries(store.draftsByThreadKey)) {
    const hasUserContent = composerDraftHasUserContent(draft);
    if (!hasUserContent) continue;
    const draftSession = store.draftThreadsByThreadKey[key];
    const environmentId =
      draftSession?.environmentId ?? parseScopedThreadKey(key)?.environmentId ?? null;
    entries.push({ key, environmentId, hasUserContent });
  }
  return collectOpaqueDraftIdsByEnvironment(entries);
}

const DISCOVERY_RETRY_INITIAL_MS = 2_000;
const DISCOVERY_RETRY_MAX_MS = 15_000;

interface WorkReporterSnapshot {
  readonly draftsByEnvironment: ReadonlyMap<string, ReadonlyArray<string>>;
  readonly inUse: boolean;
  readonly metered: boolean | undefined;
  readonly resumeSeq: number;
}

/**
 * Tracks interactive activity (via the early page-input observer installed before the Vim key
 * engine), opaque per-environment draft counts, browser network metering, and tab-resume events
 * once at AppRoot level so every connected host receives accurate work evidence without leaking
 * listeners or self-blocking on stable update controls.
 */
function useWorkReporterSnapshot(): WorkReporterSnapshot {
  const [draftsByEnvironment, setDraftsByEnvironment] = useState<
    ReadonlyMap<string, ReadonlyArray<string>>
  >(() => snapshotDraftPresenceByEnvironment());
  const [metered, setMetered] = useState<boolean | undefined>(() => readBrowserMeteredFlag());
  const [resumeSeq, setResumeSeq] = useState(0);
  const activityRef = useRef<StableUpdateActivityState>(
    createStableUpdateActivityState({
      visible: typeof document === "undefined" ? true : document.visibilityState !== "hidden",
    }),
  );
  const [inUse, setInUse] = useState(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to external draft store, early page-input observer, visibility/pageshow return, and navigator.connection changes for work reporting
  useEffect(() => {
    let idleTimer: ReturnType<typeof setTimeout> | null = null;

    const clearIdleTimer = () => {
      if (idleTimer !== null) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
    };

    const syncInUse = () => {
      clearIdleTimer();
      const nowMs = Date.now();
      const active = isStableUpdateClientInUse(activityRef.current, nowMs);
      setInUse(active);
      if (active) {
        const remaining = msUntilStableUpdateClientIdle(activityRef.current, nowMs);
        if (remaining !== null) {
          idleTimer = setTimeout(syncInUse, remaining);
        }
      }
    };

    const onUserInteraction = (event: Event) => {
      const fromControl = isFromStableUpdateControl(event.target);
      if (fromControl) return;
      activityRef.current = recordStableUpdateActivity(activityRef.current, Date.now(), {
        fromStableUpdateControl: false,
      });
      syncInUse();
    };

    const onVisibilityChange = () => {
      const visible = document.visibilityState !== "hidden";
      activityRef.current = setStableUpdateActivityVisibility(activityRef.current, visible);
      syncInUse();
      if (visible) {
        setResumeSeq((current) => current + 1);
      }
    };

    const onPageShow = () => {
      const visible =
        typeof document === "undefined" ? true : document.visibilityState !== "hidden";
      activityRef.current = setStableUpdateActivityVisibility(activityRef.current, visible);
      syncInUse();
      if (visible) {
        setResumeSeq((current) => current + 1);
      }
    };

    const unsubscribeDrafts = useComposerDraftStore.subscribe(() => {
      setDraftsByEnvironment(snapshotDraftPresenceByEnvironment());
    });

    const onConnectionChange = () => {
      setMetered(readBrowserMeteredFlag());
    };
    const navConn = readNavigatorConnection();
    navConn?.addEventListener?.("change", onConnectionChange);

    // Subscribe to the early page-input observer (installed before keyEngine.ts) so handled Vim
    // keys that call stopImmediatePropagation() still register as active use.
    const unsubscribePageInput = onPageInput(onUserInteraction);
    window.addEventListener("input", onUserInteraction, true);
    window.addEventListener("pageshow", onPageShow);
    document.addEventListener("visibilitychange", onVisibilityChange);

    return () => {
      clearIdleTimer();
      unsubscribeDrafts();
      navConn?.removeEventListener?.("change", onConnectionChange);
      unsubscribePageInput();
      window.removeEventListener("input", onUserInteraction, true);
      window.removeEventListener("pageshow", onPageShow);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, []);

  return { draftsByEnvironment, inUse, metered, resumeSeq };
}

/**
 * Per-connection stable-update probe and work-evidence reporter.
 * Probes each connection at most once and refreshes work evidence immediately on reconnect.
 */
function StableUpdateConnectionBinding({
  environmentId,
  networkStatus,
  workSnapshot,
}: {
  readonly environmentId: EnvironmentId;
  readonly networkStatus: NetworkStatus;
  readonly workSnapshot: WorkReporterSnapshot;
}) {
  const preparedOption = usePreparedConnection(environmentId);
  const preparedConnection = Option.getOrNull(preparedOption);
  const workSupportedRef = useRef(true);
  const lastSentReportRef = useRef<StableUpdateClientWorkReportInput | null>(null);
  const lastSentConnectionRef = useRef<unknown>(null);

  const sendReportPayload = useEffectEvent(
    (targetEnvId: EnvironmentId, report: StableUpdateClientWorkReportInput, force: boolean) => {
      if (!workSupportedRef.current) return;
      if (!force && sameClientWorkReport(lastSentReportRef.current, report)) {
        return;
      }
      lastSentReportRef.current = report;
      void runAtomCommand(
        appAtomRegistry,
        stableUpdatesReportClientWorkCommand,
        {
          environmentId: targetEnvId,
          input: report,
        },
        { reportFailure: false, reportDefect: false },
      ).then((result) => {
        if (result._tag === "Failure") {
          const detail = String(result.cause);
          if (/unknown rpc|not found|not implemented/i.test(detail)) {
            workSupportedRef.current = false;
          }
        }
      });
    },
  );

  const sendCurrentWorkReport = useEffectEvent((force: boolean) => {
    if (preparedConnection === null) return;
    const report = buildHostClientWorkReport({
      environmentId,
      draftsByEnvironment: workSnapshot.draftsByEnvironment,
      inUse: workSnapshot.inUse,
      network: networkStatus,
      metered: workSnapshot.metered,
    });
    sendReportPayload(environmentId, report, force);
  });

  // Reset per-connection caches on reconnect, probe Vigilia once (with bounded backoff ONLY on
  // transient errors, never retrying unsupported hosts), and notify Vigilia when a sibling host
  // reconnects so stale peer status and mounted Settings history refresh immediately.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- probes coordinator role and sends initial work evidence once per live connection
  useEffect(() => {
    if (preparedConnection === null) return;
    const isNewConnection = lastSentConnectionRef.current !== preparedConnection;
    lastSentConnectionRef.current = preparedConnection;
    if (isNewConnection) {
      workSupportedRef.current = true;
      lastSentReportRef.current = null;
    }

    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let retryDelayMs = DISCOVERY_RETRY_INITIAL_MS;

    const clearRetryTimer = () => {
      if (retryTimer !== null) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
    };

    const runProbe = () => {
      void refreshStableUpdateStatus(environmentId, { isProbe: true }).then((outcome) => {
        if (cancelled) return;
        const current = readStableUpdateState();
        if (outcome === "coordinator") {
          clearRetryTimer();
          if (current.historyViewMountedCount > 0) {
            void refreshStableUpdateHistory();
          }
          return;
        }
        if (outcome === "error" && current.coordinatorEnvironmentId === null) {
          clearRetryTimer();
          const delay = retryDelayMs;
          retryDelayMs = Math.min(DISCOVERY_RETRY_MAX_MS, retryDelayMs * 2);
          retryTimer = setTimeout(() => {
            retryTimer = null;
            if (!cancelled && readStableUpdateState().coordinatorEnvironmentId === null) {
              runProbe();
            }
          }, delay);
          return;
        }
        // Unsupported host: never retry discovery against it; if Vigilia is known, trigger an
        // immediate peer status refresh on Vigilia to invalidate any stale offline observation.
        if (
          current.coordinatorEnvironmentId !== null &&
          current.coordinatorEnvironmentId !== environmentId
        ) {
          void refreshStableUpdateStatus(current.coordinatorEnvironmentId, { refreshPeer: true });
          if (current.historyViewMountedCount > 0) {
            void refreshStableUpdateHistory();
          }
        }
      });
    };

    sendCurrentWorkReport(true);
    runProbe();

    const heartbeat = setInterval(() => {
      sendCurrentWorkReport(true);
    }, STABLE_UPDATE_WORK_HEARTBEAT_MS);
    return () => {
      cancelled = true;
      clearRetryTimer();
      clearInterval(heartbeat);
    };
  }, [environmentId, preparedConnection]);

  // Force a fresh work report immediately when returning to a previously suspended/hidden tab
  // even when `inUse`, drafts, and network status remain unchanged.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- renews fresh work evidence immediately on document return
  useEffect(() => {
    if (preparedConnection === null || workSnapshot.resumeSeq === 0) return;
    sendCurrentWorkReport(true);
  }, [preparedConnection, workSnapshot.resumeSeq]);

  // Push work report immediately whenever drafts, active-use state, or network status change.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- synchronizes changed client work evidence to the connected host
  useEffect(() => {
    if (preparedConnection === null) return;
    const report = buildHostClientWorkReport({
      environmentId,
      draftsByEnvironment: workSnapshot.draftsByEnvironment,
      inUse: workSnapshot.inUse,
      network: networkStatus,
      metered: workSnapshot.metered,
    });
    sendReportPayload(environmentId, report, false);
  }, [
    environmentId,
    preparedConnection,
    networkStatus,
    workSnapshot.draftsByEnvironment,
    workSnapshot.inUse,
    workSnapshot.metered,
  ]);

  return null;
}

/**
 * Lightweight coordinator status refresher. Polls ONLY the authoritative coordinator host at a
 * cadence derived from actual live transition activity (never tight-polling offline/deferred/idle).
 */
function StableUpdateCoordinatorPoller({
  coordinatorEnvironmentId,
  coordinatorConnected,
  pollIntervalMs,
  resumeSeq,
}: {
  readonly coordinatorEnvironmentId: EnvironmentId;
  readonly coordinatorConnected: boolean;
  readonly pollIntervalMs: number | null;
  readonly resumeSeq: number;
}) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- schedules lightweight status refresh against the authoritative coordinator while connected and visible
  useEffect(() => {
    if (pollIntervalMs === null) return;
    const timer = setInterval(() => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      void refreshStableUpdateStatus(coordinatorEnvironmentId);
    }, pollIntervalMs);
    return () => {
      clearInterval(timer);
    };
  }, [coordinatorEnvironmentId, pollIntervalMs]);

  // Refresh coordinator status immediately when returning to a suspended/hidden tab.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- triggers an immediate status refresh on document return while connected
  useEffect(() => {
    if (!coordinatorConnected || resumeSeq === 0) return;
    void refreshStableUpdateStatus(coordinatorEnvironmentId);
  }, [coordinatorConnected, coordinatorEnvironmentId, resumeSeq]);

  return null;
}

/**
 * AppRoot-mounted runtime that discovers Vigilia across all connected environments, maintains the
 * per-connection work evidence reporter, and refreshes active stable update progress.
 */
export function StableUpdateRuntime() {
  const { environments } = useEnvironments();
  const networkStatus = useAtomValue(environmentCatalog.networkStatusValueAtom);
  const state = useStableUpdateState();
  const workSnapshot = useWorkReporterSnapshot();

  // Rehydrate any saved operation from sessionStorage when mounting a fresh store while Vigilia
  // is offline/restarting so the sidebar immediately surfaces recovery state.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- hydrates persisted operation from sessionStorage once on runtime mount
  useEffect(() => {
    rehydratePersistedStableUpdateOperation();
  }, []);

  const connectedEnvironments = environments.filter(
    ({ connection }) => connection.phase === "connected",
  );
  const coordinatorConnected =
    state.coordinatorEnvironmentId !== null &&
    connectedEnvironments.some(
      ({ environmentId }) => environmentId === state.coordinatorEnvironmentId,
    );
  const pollIntervalMs = resolveStableUpdateStatusPollIntervalMs({
    status: state.status,
    coordinatorEnvironmentId: state.coordinatorEnvironmentId,
    coordinatorConnected,
    persistedOperation: state.persistedOperation,
    inFlightMutation: state.inFlightAuthorize || state.inFlightCancel,
    historyViewMounted: state.historyViewMountedCount > 0,
  });

  return (
    <>
      {connectedEnvironments.map(({ environmentId }) => (
        <StableUpdateConnectionBinding
          key={environmentId}
          environmentId={environmentId}
          networkStatus={networkStatus}
          workSnapshot={workSnapshot}
        />
      ))}
      {state.coordinatorEnvironmentId !== null ? (
        <StableUpdateCoordinatorPoller
          coordinatorEnvironmentId={state.coordinatorEnvironmentId}
          coordinatorConnected={coordinatorConnected}
          pollIntervalMs={pollIntervalMs}
          resumeSeq={workSnapshot.resumeSeq}
        />
      ) : null}
    </>
  );
}
