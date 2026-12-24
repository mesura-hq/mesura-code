import { Link } from "@tanstack/react-router";
import {
  formatStableUpdateDuration,
  resolveRemainingWaitMs,
  shortStableRevision,
} from "@t3tools/client-runtime/stable-updates";
import type { StableUpdateHostPendingReason } from "@t3tools/contracts/stableUpdates";
import { CircleArrowUpIcon, LoaderCircleIcon } from "lucide-react";
import { T, useGT, useMessages } from "gt-react";
import { type KeyboardEvent as ReactKeyboardEvent, useEffect, useState } from "react";

import { cn } from "../../lib/utils";
import { useStableUpdateHostLabelResolver } from "../../stableUpdates/hostLabel";
import {
  authorizeStableUpdate,
  cancelStableUpdate,
  clearStableUpdateError,
  dismissStableUpdateOutcome,
  refreshStableUpdateStatus,
  retryStableUpdateHost,
  stableUpdateHostRetryKey,
  useStableUpdateLiveSummary,
} from "../../stableUpdates/store";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SidebarMenuButton, SidebarMenuItem } from "../ui/sidebar";

function usePendingReasonText() {
  const gt = useGT();
  return (reason: StableUpdateHostPendingReason | undefined): string => {
    switch (reason) {
      case "offline":
        return gt`Offline`;
      case "metered":
        return gt`Metered connection`;
      case "unknown-network":
        return gt`Unverified network`;
      case "draft":
        return gt`Unsaved draft`;
      case "terminal":
        return gt`Active terminal`;
      case "active-use":
        return gt`Active client use`;
      case "blocker-timeout":
        return gt`Timed out waiting 5 minutes`;
      case "handoff-in-flight":
        return gt`Cutover in progress`;
      case "uncertain-handoff":
        return gt`Cutover outcome uncertain`;
      case "awaiting-receipt":
        return gt`Awaiting recovery receipt`;
      case "incompatible":
        return gt`Protocol incompatible`;
      case "verification-failed":
        return gt`Verification failed`;
      case "cancelling":
        return gt`Cancelling`;
      case "cancelled":
        return gt`Cancelled`;
      case undefined:
        return gt`Pending`;
    }
  };
}

function useLiveNowMs(enabled: boolean): number {
  const [nowMs, setNowMs] = useState(() => Date.now());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- ticks countdown display while a pre-cut blocker deadline is visible
  useEffect(() => {
    if (!enabled) return;
    const timer = setInterval(() => {
      setNowMs(Date.now());
    }, 1_000);
    return () => {
      clearInterval(timer);
    };
  }, [enabled]);
  return nowMs;
}

/**
 * Horizontal keyboard navigation for the sidebar footer utility row (`Settings`, `Usage`, `Hosts`,
 * `Update`, etc.), allowing keyboard users to reach `Update` under the production focus policy
 * where bare `Tab` is disabled (`keys/nativeFocus.ts`).
 */
export function handleSidebarUtilityRowKeyDown(event: ReactKeyboardEvent<HTMLElement>): void {
  if (
    event.defaultPrevented ||
    event.altKey ||
    event.ctrlKey ||
    event.metaKey ||
    event.shiftKey ||
    event.nativeEvent.isComposing
  ) {
    return;
  }
  if (
    event.key !== "ArrowRight" &&
    event.key !== "ArrowLeft" &&
    event.key !== "Home" &&
    event.key !== "End"
  ) {
    return;
  }
  const items = Array.from(
    event.currentTarget.querySelectorAll<HTMLElement>("button:not(:disabled), a[href]"),
  ).filter((element) => element.closest('[hidden], [inert], [aria-hidden="true"]') === null);
  const index = items.findIndex((item) => item === document.activeElement);
  if (index < 0) return;
  let next: HTMLElement | undefined;
  if (event.key === "ArrowRight") next = items[index + 1];
  else if (event.key === "ArrowLeft") next = items[index - 1];
  else if (event.key === "Home") next = items[0];
  else if (event.key === "End") next = items.at(-1);
  if (next === undefined || next === document.activeElement) return;
  event.preventDefault();
  event.stopPropagation();
  next.focus({ preventScroll: true });
}

/**
 * Single accessible stable update trigger mounted immediately to the right of Hosts at the bottom
 * of the sidebar. Renders only when an authoritative Vigilia coordinator is connected.
 */
export function StableUpdateSidebarButton() {
  const gt = useGT();
  const { state, summary, coordinatorConnected, canMaintain } = useStableUpdateLiveSummary();

  if (state.coordinatorEnvironmentId === null) {
    return null;
  }

  const label = gt({ context: "verb, starts a stable update" })`Update`;
  const shortRev = shortStableRevision(
    summary.authorizeRevision ?? summary.pinnedRevision ?? undefined,
  );
  const isBusy =
    state.inFlightAuthorize ||
    summary.kind === "preparing" ||
    summary.kind === "cut" ||
    summary.kind === "reconnecting";
  const isDisabled = !summary.canAuthorizeNew || state.inFlightAuthorize;

  const tooltip = !canMaintain
    ? gt`Update permission required`
    : !coordinatorConnected
      ? gt`Coordinator offline`
      : summary.authorizeRevision === null
        ? gt`Update in progress`
        : shortRev.length > 0
          ? gt`Update stable (${{ revision: shortRev }})`
          : label;

  const handleClick = () => {
    if (isDisabled || summary.authorizeRevision === null) return;
    void authorizeStableUpdate(summary.authorizeRevision);
  };

  const hasStatusDot =
    summary.kind === "waiting" ||
    summary.kind === "deferred" ||
    summary.kind === "rolled-back" ||
    summary.pendingTurnCount > 0;

  return (
    <SidebarMenuItem className="shrink-0">
      <SharedTooltipTrigger
        render={
          <SidebarMenuButton
            aria-label={label}
            aria-disabled={isDisabled || undefined}
            data-stable-update-control="true"
            data-stable-update-trigger="true"
            disabled={isDisabled}
            onClick={handleClick}
            size="icon"
            className="relative"
          >
            {isBusy ? (
              <LoaderCircleIcon className="animate-spin motion-reduce:animate-none" />
            ) : (
              <CircleArrowUpIcon />
            )}
            {hasStatusDot ? (
              <span
                aria-hidden="true"
                className={cn(
                  "absolute top-1 right-1 size-1.5 rounded-full",
                  summary.kind === "rolled-back" ? "bg-destructive" : "bg-warning",
                )}
              />
            ) : null}
          </SidebarMenuButton>
        }
        label={tooltip}
      />
    </SidebarMenuItem>
  );
}

/**
 * Compact, non-intrusive status card mounted in the sidebar footer when a stable update attempt
 * is active, waiting, restarting, reconnecting, deferred, rolled back, cancelled, or finished.
 */
export function StableUpdateStatusCard() {
  const gt = useGT();
  const messages = useMessages();
  const resolveHostLabel = useStableUpdateHostLabelResolver();
  const resolvePendingReason = usePendingReasonText();
  const { state, summary, coordinatorConnected, canMaintain } = useStableUpdateLiveSummary();
  const hasWaitDeadline = summary.waitingExpiresAt !== null;
  const nowMs = useLiveNowMs(hasWaitDeadline);

  if (state.coordinatorEnvironmentId === null && state.persistedOperation === null) {
    return null;
  }

  const showCard = summary.kind !== "idle" || state.lastError !== null;
  if (!showCard) {
    return null;
  }

  const shortRev = shortStableRevision(summary.pinnedRevision ?? undefined);
  const remainingWaitMs = resolveRemainingWaitMs(summary.waitingExpiresAt ?? undefined, nowMs);
  const remainingText =
    remainingWaitMs !== null ? formatStableUpdateDuration(remainingWaitMs) : null;
  const unresolvedAuth = summary.unresolvedAuthorization;

  let heading: string;
  let detail: string | null = null;
  switch (summary.kind) {
    case "preparing":
      heading = gt`Preparing stable update`;
      detail = shortRev ? gt`Target ${{ revision: shortRev }}` : null;
      break;
    case "waiting": {
      if (unresolvedAuth !== null) {
        heading = gt`Authorization outcome uncertain`;
        detail = shortRev
          ? gt`Delivery for ${{ revision: shortRev }} was not confirmed.`
          : gt`Delivery of the update authorization was not confirmed.`;
      } else if (summary.waitingBlocker?.kind === "approval") {
        heading = gt`Waiting for approval`;
      } else if (summary.waitingBlocker?.kind === "secret") {
        heading = gt`Waiting for secret request`;
      } else if (summary.waitingBlocker?.kind === "uncertain-operation") {
        heading = gt`Waiting for external operation`;
      } else if (summary.waitingBlocker?.kind === "unrecoverable-session") {
        heading = gt`Waiting: session cannot resume safely`;
      } else if (summary.waitingReason === "verification-failed") {
        heading = gt`Update verification failed`;
        detail = shortRev
          ? gt`Required checks or verification failed for ${{ revision: shortRev }}.`
          : gt`Required checks or package verification failed.`;
      } else if (summary.waitingReason === "incompatible") {
        heading = gt`Update paused: versions incompatible`;
        detail = gt`Hosts cannot safely reconnect on this version pair.`;
      } else if (summary.waitingReason === "uncertain-handoff") {
        heading = gt`Cutover outcome uncertain`;
        detail = gt`Reconciling host state before retrying.`;
      } else if (summary.waitingReason === "cancelling") {
        heading = gt`Cancelling update`;
        detail = gt`Waiting for host confirmation.`;
      } else if (summary.waitingReason === "draft") {
        heading = gt`Waiting: unsaved draft open`;
      } else if (summary.waitingReason === "terminal") {
        heading = gt`Waiting: active terminal open`;
      } else if (summary.waitingReason === "active-use") {
        heading = gt`Waiting while client is active`;
      } else if (summary.waitingReason === "metered") {
        heading = gt`Waiting: metered connection`;
        detail = gt`Waiting for an unmetered network.`;
      } else if (summary.waitingReason === "unknown-network") {
        heading = gt`Waiting: unverified network`;
        detail = gt`Waiting for an unmetered network.`;
      } else if (summary.waitingReason === "offline") {
        heading = gt`Waiting for offline host`;
        detail = shortRev ? gt`Target ${{ revision: shortRev }}` : null;
      } else {
        heading = gt`Waiting before cutover`;
      }
      if (remainingText !== null) {
        detail = gt`Up to ${{ remaining: remainingText }} remaining before deferral.`;
      }
      break;
    }
    case "cut":
      heading = gt`Restarting for cutover`;
      detail = shortRev ? gt`Activating ${{ revision: shortRev }}` : null;
      break;
    case "reconnecting":
      heading = gt`Reconnecting after cutover`;
      detail = shortRev
        ? gt`Waiting for host connection to return (${{ revision: shortRev }}).`
        : gt`Waiting for host connection to return.`;
      break;
    case "deferred": {
      const hasTimeoutDeferral =
        summary.waitingReason === "blocker-timeout" ||
        summary.deferredHosts.some((host) => host.deferredAt !== undefined);
      heading = hasTimeoutDeferral ? gt`Timed out waiting 5 minutes` : gt`Update deferred`;
      detail = gt`Prepared package kept; current version stays active.`;
      break;
    }
    case "rolled-back":
      heading = gt`Rolled back to previous version`;
      detail = shortRev ? gt`Attempt for ${{ revision: shortRev }} did not commit.` : null;
      break;
    case "cancelled":
      heading =
        summary.committedHostIds.length > 0 ? gt`Remaining update cancelled` : gt`Update cancelled`;
      detail =
        summary.committedHostIds.length > 0
          ? gt`Already installed host kept its update.`
          : gt`Current version stays active.`;
      break;
    case "committed":
      heading = gt`Stable update installed`;
      detail =
        summary.pendingTurnCount > 0
          ? gt`${{ count: summary.pendingTurnCount }} pending recovery`
          : shortRev
            ? gt`Active revision ${{ revision: shortRev }}`
            : null;
      break;
    case "idle":
      heading = gt`Stable update`;
      break;
  }

  const hostRole = (envId: string) =>
    state.status?.hosts.find((host) => host.environmentId === envId)?.role;

  const committedNames =
    summary.kind !== "committed" && summary.committedHostIds.length > 0
      ? summary.committedHostIds.map((envId) => resolveHostLabel(envId, hostRole(envId)))
      : [];

  const deferredHostLines = summary.deferredHosts
    .filter((host) => host.pendingReason !== undefined && host.pendingReason !== "blocker-timeout")
    .map((host) => ({
      key: host.environmentId,
      label: resolveHostLabel(host.environmentId, host.role),
      reason: resolvePendingReason(host.pendingReason),
    }));

  const pendingHostLines = summary.pendingHosts
    .filter((host) => host.pendingReason !== undefined)
    .map((host) => ({
      key: host.environmentId,
      label: resolveHostLabel(host.environmentId, host.role),
      reason: resolvePendingReason(host.pendingReason),
    }));

  const coveredOfflineEnvIds = new Set(
    summary.pendingHosts
      .filter((host) => host.pendingReason === "offline")
      .map((host) => host.environmentId),
  );
  const extraOfflineHosts = summary.offlineHostIds
    .filter((envId) => !coveredOfflineEnvIds.has(envId))
    .map((envId) => ({
      key: envId,
      name: resolveHostLabel(envId, hostRole(envId)),
    }));

  const retryAction = summary.retryAction;
  const retryKey =
    retryAction.kind === "coordinator-retry" && state.coordinatorEnvironmentId !== null
      ? stableUpdateHostRetryKey(
          state.coordinatorEnvironmentId,
          retryAction.updateId,
          retryAction.environmentId,
        )
      : null;
  const isRetrying = retryKey !== null && state.inFlightRetries.has(retryKey);

  const canCheckUnresolved =
    unresolvedAuth !== null && state.coordinatorEnvironmentId !== null && coordinatorConnected;
  const canRetryUnresolved = canCheckUnresolved && canMaintain;
  const unresolvedShortRev =
    unresolvedAuth !== null ? shortStableRevision(unresolvedAuth.revision) : null;

  const canDismiss =
    summary.isLatestTerminalResult || (summary.kind === "idle" && state.lastError !== null);
  const newAuthShortRev =
    summary.suggestNewAuthorization && summary.authorizeRevision !== null
      ? shortStableRevision(summary.authorizeRevision)
      : null;

  const hasActions =
    summary.canCancel ||
    retryAction.kind !== "none" ||
    newAuthShortRev !== null ||
    canCheckUnresolved ||
    canDismiss;

  return (
    <div
      role="status"
      aria-live="polite"
      data-stable-update-control="true"
      className={cn(
        "flex flex-col gap-1.5 rounded-lg border border-border/70 bg-sidebar-control-surface px-2.5 py-2 text-xs text-sidebar-foreground",
        (summary.kind === "rolled-back" || summary.waitingReason === "verification-failed") &&
          "border-destructive/50",
        (summary.kind === "deferred" ||
          (summary.kind === "waiting" && summary.waitingReason !== "verification-failed")) &&
          "border-warning/50",
      )}
    >
      <div className="flex items-start justify-between gap-2">
        <span className="font-medium leading-snug">{heading}</span>
        {state.coordinatorEnvironmentId !== null ? (
          <Link
            to="/settings/about"
            data-stable-update-control="true"
            className="shrink-0 text-muted-foreground underline underline-offset-2 hover:text-foreground"
          >
            <T>Details</T>
          </Link>
        ) : null}
      </div>
      {detail !== null ? <p className="text-muted-foreground leading-snug">{detail}</p> : null}
      {committedNames.map((hostName) => (
        <p key={`committed-${hostName}`} className="text-muted-foreground leading-snug">
          {gt`Installed: ${{ host: hostName }}`}
        </p>
      ))}
      {deferredHostLines.map((entry) => (
        <p key={`deferred-${entry.key}`} className="text-muted-foreground leading-snug">
          {gt`${{ reason: entry.reason }}: ${{ host: entry.label }}`}
        </p>
      ))}
      {pendingHostLines.map((entry) => (
        <p key={`pending-${entry.key}`} className="text-muted-foreground leading-snug">
          {gt`${{ reason: entry.reason }}: ${{ host: entry.label }}`}
        </p>
      ))}
      {extraOfflineHosts.map((entry) => (
        <p key={`offline-${entry.key}`} className="text-muted-foreground leading-snug">
          {gt`Offline: ${{ host: entry.name }}`}
        </p>
      ))}
      {state.lastError !== null ? (
        <p role="alert" className="text-destructive leading-snug break-words">
          {messages(state.lastError)}
        </p>
      ) : null}
      {hasActions ? (
        <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
          {summary.canCancel && summary.cancelUpdateId !== null ? (
            <Button
              size="xs"
              variant="outline"
              data-stable-update-control="true"
              disabled={state.inFlightCancel}
              onClick={() => void cancelStableUpdate(summary.cancelUpdateId!)}
            >
              <T>Cancel update</T>
            </Button>
          ) : null}
          {retryAction.kind === "coordinator-retry" ? (
            <Button
              size="xs"
              variant="outline"
              data-stable-update-control="true"
              disabled={isRetrying}
              onClick={() =>
                void retryStableUpdateHost({
                  updateId: retryAction.updateId,
                  environmentId: retryAction.environmentId,
                })
              }
            >
              <T>Retry update</T>
            </Button>
          ) : null}
          {canCheckUnresolved && state.coordinatorEnvironmentId !== null ? (
            <Button
              size="xs"
              variant="outline"
              data-stable-update-control="true"
              onClick={() => void refreshStableUpdateStatus(state.coordinatorEnvironmentId!)}
            >
              <T>Check status</T>
            </Button>
          ) : null}
          {canRetryUnresolved && unresolvedAuth !== null && unresolvedShortRev !== null ? (
            <Button
              size="xs"
              variant="outline"
              data-stable-update-control="true"
              disabled={state.inFlightAuthorize}
              onClick={() => void authorizeStableUpdate(unresolvedAuth.revision)}
            >
              {gt`Retry ${{ revision: unresolvedShortRev }}`}
            </Button>
          ) : null}
          {newAuthShortRev !== null && summary.authorizeRevision !== null ? (
            <Button
              size="xs"
              variant="outline"
              data-stable-update-control="true"
              disabled={state.inFlightAuthorize}
              onClick={() => void authorizeStableUpdate(summary.authorizeRevision!)}
            >
              {gt`Authorize ${{ revision: newAuthShortRev }}`}
            </Button>
          ) : null}
          {canDismiss ? (
            <Button
              size="xs"
              variant="ghost"
              data-stable-update-control="true"
              onClick={() => {
                if (summary.isLatestTerminalResult) {
                  dismissStableUpdateOutcome(summary.updateId);
                } else {
                  clearStableUpdateError();
                }
              }}
            >
              <T>Dismiss</T>
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
