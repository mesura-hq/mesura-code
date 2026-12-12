import { msg } from "gt-react";
import { m } from "../i18n/messages";
import {
  type EnvironmentThreadShell,
  type PendingSubagentRequest,
  presentThreadShell,
} from "@t3tools/client-runtime/state/models";
import { isShownUnderParent } from "@t3tools/client-runtime/state/threads";
import type { AnyRouter } from "@tanstack/react-router";
import { parseThreadKey, threadKey } from "@t3tools/client-runtime/state/entities";
import type { EnvironmentId, OrchestrationV2ThreadShell, ThreadId } from "@t3tools/contracts";
import { monitorHoldsWakeCompletion } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import type { ClientSettings } from "@t3tools/contracts/settings";
import * as Option from "effect/Option";
import type { AtomRegistry } from "effect/reactivity";
import {
  CircleAlertIcon,
  CircleCheckIcon,
  MessageCircleQuestionIcon,
  ShieldQuestionIcon,
} from "lucide-react";

import { getClientSettings, subscribeClientSettings } from "../hooks/useSettings";
import { isWindowsPlatform } from "../lib/utils";
import { environmentSummaries } from "../state/presentation";
import { environmentShell } from "../state/shell";
import { environmentThreadShells } from "../state/threads";
import {
  hasDesktopNotifications,
  hasNotificationSound,
  playNotificationSound,
  setNotificationBadge,
  threadNotificationTag,
  unlockNotificationAudio,
} from "../threadNotifications";
import {
  type NotificationTarget,
  notificationTargetPath,
  openNotificationTarget,
} from "../pushNotifications/notificationTarget";
import {
  knownPushRegistration,
  refreshPushRegistration,
  watchPushRegistration,
} from "../pushNotifications/pushRegistration";
import { resolveBackgroundThreadRequest } from "./backgroundThreadAnnouncement";
import {
  resolveThreadListStatus,
  type ThreadListStatus,
} from "@t3tools/client-runtime/state/thread-status";
import {
  resolveSidebarThreadAttention,
  sidebarThreadAttentionFacts,
} from "./sidebarThreadAttention";
import {
  factoryQuestionIsOpen,
  threadRuntimeIsExecuting,
} from "@t3tools/client-runtime/state/thread-inbox";
import {
  createThreadNotificationGate,
  isSnoozedForNotification,
  type ThreadNotificationKind,
  type ThreadNotificationObservation,
} from "./ThreadNotificationCoordinator.logic";
import { isThreadPoppedOut, isThreadPopoutFocused, revealThreadPopout } from "../threadPopoutStore";
import { toastManager } from "./ui/toast";
import {
  createFactoryRunFinishes,
  factoryRunFinishedTitle,
  factoryRunJustFinished,
  type FactoryRunFinish,
} from "./factoryRunNotification";
import { AGENT_SEARCH_FINISHED_TITLE } from "./searches/agentSearchNotification";
import { isSearchThread } from "./searches/agentSearchPopup.logic";

type LoudKind = "input" | "request" | "approval" | "failed" | "limited";
import { selectProjectGroupingSettings } from "@t3tools/client-runtime/state/project-grouping";
import {
  buildSidebarProjectSnapshots,
  resolveSidebarProjectScope,
} from "../sidebarProjectGrouping";
import { useProjectScopeStore } from "../projectScopeStore";
import { environmentProjects } from "../state/projects";
import { primaryEnvironmentIdAtom } from "../state/primaryEnvironment";

interface NotificationState extends ThreadNotificationObservation {
  readonly raw: OrchestrationV2ThreadShell;
  readonly subagentRequest: PendingSubagentRequest | null;
  readonly thread: EnvironmentThreadShell;
  readonly status: ThreadListStatus;
  /** Mesura: the sidebar label that asks for the developer, which outranks the status. */
  readonly loudKind: LoudKind | null;
}

type ToastId = ReturnType<typeof toastManager.add>;

interface WatchedEnvironment {
  unsubscribe: () => void;
  previous: Map<ThreadId, NotificationState>;
  reconnecting: boolean;
  readonly gate: ReturnType<typeof createThreadNotificationGate<ThreadId>>;
  /** Mesura: Factory run finishes waiting for the notification that announces them. */
  readonly factoryRunFinishes: ReturnType<typeof createFactoryRunFinishes<ThreadId>>;
}

/**
 * Turns thread status transitions in every connected environment into sounds, in-app toasts,
 * and desktop notifications, and keeps the dock badge in step with the unread ones.
 */
export function startThreadNotifications(
  registry: AtomRegistry.AtomRegistry,
  router: AnyRouter,
): () => void {
  const pending = new Map<
    string,
    {
      environmentId: EnvironmentId;
      threadId: ThreadId;
      notification: Notification;
      persistent?: boolean;
      visitedAtMs: number;
    }
  >();
  const watched = new Map<EnvironmentId, WatchedEnvironment>();
  let notificationSequence = 0;
  let scopedProjectKeys: ReadonlySet<string> | null = null;
  const inProjectScope = (environmentId: EnvironmentId, thread: EnvironmentThreadShell) =>
    scopedProjectKeys === null || scopedProjectKeys.has(`${environmentId}:${thread.projectId}`);

  const visitedAtMs = (thread: EnvironmentThreadShell) =>
    thread.lastVisitedAt ? Date.parse(thread.lastVisitedAt) : Number.NEGATIVE_INFINITY;
  const trackNotification = (
    environmentId: EnvironmentId,
    thread: EnvironmentThreadShell,
    notification: Notification,
    persistent = false,
  ) => {
    const tag = threadNotificationTag(environmentId, thread.id);
    const previous = pending.get(tag);
    // Mesura: Chrome gives worker notifications with one tag one ID, so closing the old
    // handle would close the replacement that is already on screen.
    if (!(persistent && previous?.persistent)) previous?.notification.close();

    pending.set(tag, {
      environmentId,
      threadId: thread.id,
      notification,
      persistent,
      visitedAtMs: visitedAtMs(thread),
    });
    setNotificationBadge(pending.size);
  };
  // Visits are only recorded while a window is focused, so a later visit means another client read it.
  const closeVisitedPending = (environmentId: EnvironmentId, thread: EnvironmentThreadShell) => {
    const tag = threadNotificationTag(environmentId, thread.id);
    const entry = pending.get(tag);
    if (entry === undefined || !(visitedAtMs(thread) > entry.visitedAtMs)) return;
    entry.notification.close();
    pending.delete(tag);
    setNotificationBadge(pending.size);
  };
  const navigateToThread = (environmentId: EnvironmentId, threadId: ThreadId) =>
    void router.navigate({
      to: "/$environmentId/$threadId",
      params: { environmentId, threadId },
    });
  // Toast ids by thread key, so hiding or opening a thread, or removing its environment, closes them.
  const openToasts = new Map<string, Array<ToastId>>();
  const forgetToast = (key: string, toastId: ToastId) => {
    const remaining = (openToasts.get(key) ?? []).filter((id) => id !== toastId);
    if (remaining.length === 0) openToasts.delete(key);
    else openToasts.set(key, remaining);
  };
  const closeToasts = (shouldClose: (key: string) => boolean) => {
    for (const [key, toastIds] of openToasts) {
      if (!shouldClose(key)) continue;
      for (const toastId of toastIds) toastManager.close(toastId);
      openToasts.delete(key);
    }
  };
  const activeThread = () =>
    (router.state.matches.at(-1)?.params ?? {}) as {
      environmentId?: EnvironmentId;
      threadId?: ThreadId;
    };
  const closeOpenedThreadToasts = () => {
    const { environmentId, threadId } = activeThread();
    if (environmentId === undefined || threadId === undefined) return;
    const opened = threadKey({ environmentId, threadId });
    closeToasts((key) => key === opened);
  };
  // A notification shown before the tag filter turned on must not stay on screen. While hiding,
  // one whose thread left the live list (archived) cannot be judged, so it closes too.
  const closeHiddenPending = () => {
    const hidden = registry.get(environmentThreadShells.hiddenThreadKeysAtom);
    const live = registry.get(environmentThreadShells.anyEnvironmentHidingAtom)
      ? new Set(registry.get(environmentThreadShells.threadRefsAtom).map(threadKey))
      : null;
    const shouldClose = (key: string) => {
      const ref = parseThreadKey(key);
      const state = watched.get(ref.environmentId)?.previous.get(ref.threadId);
      return (
        hidden.has(key) ||
        (live !== null && !live.has(key)) ||
        (scopedProjectKeys !== null && (!state || !inProjectScope(ref.environmentId, state.thread)))
      );
    };
    closeToasts(shouldClose);
    const count = pending.size;
    for (const [tag, entry] of pending) {
      if (!shouldClose(threadKey(entry))) continue;
      entry.notification.close();
      pending.delete(tag);
    }
    if (count !== pending.size) setNotificationBadge(pending.size);
  };
  const clearPending = () => {
    for (const { notification } of pending.values()) notification.close();
    pending.clear();
    setNotificationBadge(0);
  };

  const present = (
    environmentId: EnvironmentId,
    state: NotificationState,
    kind: ThreadNotificationKind,
    factoryRunFinish?: FactoryRunFinish,
  ) => {
    const { thread, loudKind } = state;
    if (
      !inProjectScope(environmentId, thread) ||
      registry
        .get(environmentThreadShells.hiddenThreadKeysAtom)
        .has(threadKey({ environmentId, threadId: thread.id }))
    )
      return;
    const { notificationMode: mode, inAppNotificationsEnabled } = getClientSettings();
    const active = activeThread();
    const agentSearch = isSearchThread(thread);
    let title =
      kind === "completion"
        ? agentSearch
          ? AGENT_SEARCH_FINISHED_TITLE
          : m(msg("Thread completed"))
        : loudKind === "approval"
          ? m(msg("Approval needed"))
          : loudKind === "limited"
            ? m(msg("Usage limit reached"))
            : loudKind === "failed"
              ? m(msg("Thread failed"))
              : loudKind === "request"
                ? m(msg("Guest request"))
                : m(msg("Input needed"));
    // Mesura: the notification that announces a Factory run's finish names it.
    if (kind === "completion" && factoryRunFinish !== undefined) {
      title = factoryRunFinishedTitle(factoryRunFinish);
    }
    if (hasNotificationSound(mode)) {
      void playNotificationSound(kind, () =>
        hasNotificationSound(getClientSettings().notificationMode),
      );
    }
    const threadRef = { environmentId, threadId: thread.id };
    // A thread watched in its own focused window needs no toast or OS notification.
    if (isThreadPopoutFocused(threadRef)) return;
    if (
      inAppNotificationsEnabled &&
      document.visibilityState === "visible" &&
      document.hasFocus() &&
      !(agentSearch && kind === "completion") &&
      // The main window has only a placeholder for a popped-out thread.
      (active.environmentId !== environmentId ||
        active.threadId !== thread.id ||
        isThreadPoppedOut(threadRef))
    ) {
      const toastKey = threadKey({ environmentId, threadId: thread.id });
      const toastId: ToastId = toastManager.add({
        onRemove: (): void => forgetToast(toastKey, toastId),
        type: kind === "completion" ? "success" : loudKind === "failed" ? "error" : "warning",
        title,
        description: thread.title,
        data: {
          hideCopyButton: true,
          leadingIcon:
            kind === "completion" ? (
              <CircleCheckIcon aria-hidden className="size-4 text-success-foreground" />
            ) : loudKind === "approval" ? (
              <ShieldQuestionIcon aria-hidden className="size-4 text-warning-foreground" />
            ) : loudKind === "limited" ? (
              <CircleAlertIcon aria-hidden className="size-4 text-warning-foreground" />
            ) : loudKind === "failed" ? (
              <CircleAlertIcon aria-hidden className="size-4 text-destructive-foreground" />
            ) : (
              <MessageCircleQuestionIcon aria-hidden className="size-4 text-info-foreground" />
            ),
        },
        actionProps: {
          children: m(msg("Open thread")),
          onClick: () => {
            toastManager.close(toastId);
            if (revealThreadPopout(threadRef)) return;
            navigateToThread(environmentId, thread.id);
          },
        },
      });
      openToasts.set(toastKey, [...(openToasts.get(toastKey) ?? []), toastId]);
      return;
    }
    if (
      !hasDesktopNotifications(mode) ||
      (document.visibilityState === "visible" && document.hasFocus()) ||
      typeof Notification === "undefined" ||
      Notification.permission !== "granted"
    )
      return;
    const target: NotificationTarget = { environmentId, threadId: thread.id, agentSearch };
    // Mesura: Android Chrome throws on the Notification constructor, so a page with the push
    // worker shows the notification through it. The worker posts a click back as
    // `mesura-push-open`, which AppRoot opens.
    const registration = knownPushRegistration();
    if (registration) {
      const tag = threadNotificationTag(environmentId, thread.id);
      void registration
        .showNotification(title, {
          body: thread.title,
          tag,
          silent: true,
          data: { url: notificationTargetPath(target) },
        })
        // The shown notification joins the badge count and closes with the others.
        .then(() => registration.getNotifications({ tag }))
        .then((shown) => {
          const notification = shown.at(-1);
          if (notification) trackNotification(environmentId, thread, notification, true);
        })
        // A worker unregistered since the last lookup; the next notification uses what is left.
        .catch(() => void refreshPushRegistration());
      return;
    }
    const windows = isWindowsPlatform(navigator.platform);
    const tag = threadNotificationTag(environmentId, thread.id);
    try {
      const notification = new Notification(title, {
        body: thread.title,
        // Windows closes a toast that reuses a tag as soon as it shows, so its click never fires;
        // trackNotification closes the thread's previous one instead.
        tag: windows ? `${tag}-${(notificationSequence += 1)}` : tag,
        silent: true,
        // Windows drops clicks after a toast moves into Notification Center.
        requireInteraction: kind === "completion" && windows,
      });
      trackNotification(environmentId, thread, notification);
      notification.addEventListener("click", () => {
        notification.close();
        if (revealThreadPopout(threadRef)) return;
        window.focus();
        void window.desktopBridge?.revealWindow().catch(() => undefined);
        openNotificationTarget(target, navigateToThread);
      });
    } catch {
      // Some browsers expose Notification but reject desktop presentation.
    }
  };

  const observeThreads = (
    environmentId: EnvironmentId,
    entry: WatchedEnvironment,
    threads: ReadonlyArray<OrchestrationV2ThreadShell>,
  ) => {
    const previous = entry.previous;
    const next = new Map<ThreadId, NotificationState>();
    // A parent here also hears of what its tasks on linked environments ask.
    const subagentRequests = registry.get(
      environmentThreadShells.pendingSubagentRequestsAtom(environmentId),
    );
    const delegatedUnderParent = registry.get(environmentThreadShells.delegatedUnderParentAtom);
    const changed: Array<[NotificationState | undefined, NotificationState]> = [];
    for (const rawThread of threads) {
      if (
        isShownUnderParent(
          { environmentId, threadId: rawThread.id },
          rawThread.lineage,
          delegatedUnderParent,
        )
      ) {
        continue;
      }
      const prior = previous.get(rawThread.id);
      const subagentRequest = subagentRequests.get(rawThread.id) ?? null;
      if (
        !entry.reconnecting &&
        prior?.raw === rawThread &&
        prior.subagentRequest === subagentRequest
      ) {
        next.set(rawThread.id, prior);
        continue;
      }
      const thread = presentThreadShell(environmentId, rawThread, subagentRequest);
      let status = resolveThreadListStatus(thread);
      if (status === "ready" && thread.latestRun?.status === "failed") status = "failed";
      // Mesura: the sidebar's label decides, so an agent's needs-input signal or a stopped
      // Factory run asks for the developer the way a structured question does.
      // The coordinator keeps its own timing: an agent's signal notifies once the agent stops
      // executing, a Factory question as soon as the run asks.
      const facts = sidebarThreadAttentionFacts(thread);
      const attentionKind =
        resolveSidebarThreadAttention({
          status,
          isUnread: false,
          isWoke: false,
          ...facts,
          agentQuestionOpen:
            (thread.agentSignal?.kind === "needs_input" && !facts.agentExecuting) ||
            factoryQuestionIsOpen(thread),
          agentExecuting: false,
        })?.kind ?? null;
      const loudKind: LoudKind | null =
        status === "request"
          ? "request"
          : attentionKind === "input" ||
              attentionKind === "approval" ||
              attentionKind === "failed" ||
              attentionKind === "limited"
            ? attentionKind
            : null;
      const signalSetAt =
        thread.agentSignal?.kind === "needs_input" ? `:${thread.agentSignal.setAt}` : "";
      const needsAttention = loudKind !== null;
      const requestId = needsAttention ? resolveBackgroundThreadRequest(thread).requestId : null;
      // Queued messages become the latest run while a request stays pending, so a request
      // with an id is keyed by that id alone and announces once.
      const attention = !needsAttention
        ? null
        : requestId !== null
          ? `${loudKind}:${requestId}`
          : `${thread.latestRun?.runId ?? ""}:${loudKind}${signalSetAt}`;
      const completed = status === "ready" && thread.latestRun?.status === "completed";
      const settled = completed && !monitorHoldsWakeCompletion(rawThread);
      const parsedCompletedAt = Date.parse(thread.latestRun?.completedAt ?? "");
      const completedAt = Number.isFinite(parsedCompletedAt) ? parsedCompletedAt : null;
      const state = {
        raw: rawThread,
        subagentRequest,
        thread,
        status,
        loudKind,
        attention,
        requestId,
        settled,
        completedAt: settled ? completedAt : null,
        backgroundWake: rawThread.latestRunBackgroundWake === true,
      };
      next.set(thread.id, state);
      changed.push([prior, state]);
      closeVisitedPending(environmentId, thread);
    }
    entry.reconnecting = false;
    entry.previous = next;
    entry.gate.retain(new Set(next.keys()));
    entry.factoryRunFinishes.retain(new Set(next.keys()));
    const now = Date.now();
    for (const [prior, state] of changed) {
      const threadId = state.thread.id;
      entry.factoryRunFinishes.record(
        threadId,
        factoryRunJustFinished(prior?.thread.factoryRun, state.thread.factoryRun),
      );
      const options = {
        archived: state.thread.archivedAt !== null,
        // Mesura: a completion while the thread still asks for input would replace that
        // notification (both carry the thread's tag), so it is recorded, not announced.
        quiet:
          state.raw.latestRunStopRequested === true ||
          state.loudKind === "input" ||
          !inProjectScope(environmentId, state.thread),
        snoozed: isSnoozedForNotification(state.thread, state.completedAt, now),
      };
      entry.gate.observe(threadId, prior, state, options);
      // Mesura: a run finish no completion announced, on a thread with no turn left to end. A
      // background wake's completion is still in the gate's grace and announces it then.
      const unannounced = entry.factoryRunFinishes.takeUnannounced(
        threadId,
        threadRuntimeIsExecuting(state.thread.runtime) || entry.gate.hasPendingCompletion(threadId),
      );
      const silenced = options.archived || options.quiet || options.snoozed;
      if (unannounced !== undefined && !silenced && state.loudKind === null) {
        present(environmentId, state, "completion", unannounced);
      }
    }
  };

  const watchEnvironment = (environmentId: EnvironmentId): WatchedEnvironment => {
    const entry: WatchedEnvironment = {
      previous: new Map(),
      reconnecting: false,
      unsubscribe: () => {},
      gate: createThreadNotificationGate<ThreadId>((threadId, kind) => {
        const state = entry.previous.get(threadId);
        // Mesura: the turn's completion carries the run finish it ended with.
        const factoryRunFinish =
          kind === "completion" ? entry.factoryRunFinishes.take(threadId) : undefined;
        if (state) present(environmentId, state, kind, factoryRunFinish);
      }),
      factoryRunFinishes: createFactoryRunFinishes<ThreadId>(),
    };
    let threads: ReadonlyArray<OrchestrationV2ThreadShell> | null = null;
    const unsubscribeShell = registry.subscribe(
      environmentShell.stateValueAtom(environmentId),
      (shell) => {
        threads =
          shell.status === "live" && Option.isSome(shell.snapshot)
            ? shell.snapshot.value.threads
            : null;
        if (threads !== null) {
          observeThreads(environmentId, entry, threads);
          return;
        }
        entry.reconnecting = true;
        entry.gate.pause();
      },
      { immediate: true },
    );
    const reobserve = () => {
      if (threads !== null) observeThreads(environmentId, entry, threads);
    };
    const unsubscribeRequests = registry.subscribe(
      environmentThreadShells.pendingSubagentRequestsAtom(environmentId),
      reobserve,
    );
    const unsubscribeDelegated = registry.subscribe(
      environmentThreadShells.delegatedUnderParentAtom,
      reobserve,
    );
    entry.unsubscribe = () => {
      unsubscribeShell();
      unsubscribeRequests();
      unsubscribeDelegated();
      entry.gate.clear();
    };
    return entry;
  };

  const syncEnvironments = () => {
    const { notificationMode, inAppNotificationsEnabled } = getClientSettings();
    const enabled = notificationMode !== "off" || inAppNotificationsEnabled;
    if (!enabled) closeToasts(() => true);
    const environmentIds = enabled ? registry.get(environmentSummaries.environmentIdsAtom) : [];
    const activeIds = new Set(environmentIds);
    for (const [environmentId, entry] of watched) {
      if (activeIds.has(environmentId)) continue;
      entry.unsubscribe();
      watched.delete(environmentId);
    }
    for (const environmentId of environmentIds) {
      if (!watched.has(environmentId)) watched.set(environmentId, watchEnvironment(environmentId));
    }
  };

  const pruneRemovedEnvironments = () => {
    const activeIds = new Set(registry.get(environmentSummaries.environmentIdsAtom));
    closeToasts((key) => !activeIds.has(parseThreadKey(key).environmentId));
    const count = pending.size;
    for (const [tag, entry] of pending) {
      if (activeIds.has(entry.environmentId)) continue;
      entry.notification.close();
      pending.delete(tag);
    }
    if (count !== pending.size) setNotificationBadge(pending.size);
  };

  // Listeners that only exist for some notification modes, rebuilt when the mode changes.
  let appliedMode: ClientSettings["notificationMode"] | null = null;
  let stopModeListeners = () => {};
  const applyMode = () => {
    const nextMode = getClientSettings().notificationMode;
    if (nextMode === appliedMode) return;
    appliedMode = nextMode;
    stopModeListeners();
    clearPending();
    const stops: Array<() => void> = [];
    if (hasDesktopNotifications(nextMode)) {
      const unsubscribeBadgeClear = window.desktopBridge?.onNotificationBadgeClear(clearPending);
      window.addEventListener("focus", clearPending);
      stops.push(() => {
        unsubscribeBadgeClear?.();
        window.removeEventListener("focus", clearPending);
        clearPending();
      });
    }
    if (hasNotificationSound(nextMode)) {
      // Electron's default autoplay policy needs no gesture, unlike browsers.
      if (window.desktopBridge) unlockNotificationAudio();
      document.addEventListener("pointerdown", unlockNotificationAudio);
      document.addEventListener("keydown", unlockNotificationAudio);
      stops.push(() => {
        document.removeEventListener("pointerdown", unlockNotificationAudio);
        document.removeEventListener("keydown", unlockNotificationAudio);
      });
    }
    stopModeListeners = () => {
      for (const stop of stops) stop();
    };
  };

  const syncProjectScope = () => {
    const settings = selectProjectGroupingSettings(getClientSettings());
    const groups = buildSidebarProjectSnapshots({
      projects: registry.get(environmentProjects.projectsAtom),
      settings,
      groupScratchProjects: true,
      primaryEnvironmentId: registry.get(primaryEnvironmentIdAtom),
      resolveEnvironmentLabel: () => null,
    });
    const scope = resolveSidebarProjectScope({
      groups,
      keys: useProjectScopeStore.getState().projectScopeKeys,
      settings,
    });
    scopedProjectKeys = scope.scopedProjectKeys;
    closeHiddenPending();
  };
  const unsubscribeProjectScope = useProjectScopeStore.subscribe((state, previous) => {
    if (state.projectScopeKeys !== previous.projectScopeKeys) syncProjectScope();
  });
  const unsubscribeProjects = [
    registry.subscribe(environmentProjects.projectsAtom, syncProjectScope),
    registry.subscribe(primaryEnvironmentIdAtom, syncProjectScope),
  ];
  const onSettings = () => {
    syncProjectScope();
    applyMode();
    syncEnvironments();
  };
  const unsubscribeSettings = subscribeClientSettings(onSettings);
  // Mesura: page notifications show through the push worker when this page has one.
  const stopPushRegistration = watchPushRegistration();
  const unsubscribeEnvironmentIds = registry.subscribe(
    environmentSummaries.environmentIdsAtom,
    () => {
      pruneRemovedEnvironments();
      syncEnvironments();
    },
  );
  const unsubscribeHidden = [
    registry.subscribe(environmentThreadShells.hiddenThreadKeysAtom, closeHiddenPending),
    registry.subscribe(environmentThreadShells.anyEnvironmentHidingAtom, closeHiddenPending),
    registry.subscribe(environmentThreadShells.threadRefsAtom, closeHiddenPending),
  ];
  const unsubscribeRoute = router.subscribe("onResolved", closeOpenedThreadToasts);
  onSettings();

  return () => {
    unsubscribeSettings();
    stopPushRegistration();
    unsubscribeProjectScope();
    for (const unsubscribe of unsubscribeProjects) unsubscribe();
    unsubscribeEnvironmentIds();
    for (const unsubscribe of unsubscribeHidden) unsubscribe();
    unsubscribeRoute();
    for (const entry of watched.values()) entry.unsubscribe();
    watched.clear();
    stopModeListeners();
    closeToasts(() => true);
  };
}
