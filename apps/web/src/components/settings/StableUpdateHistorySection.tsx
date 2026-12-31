import { Link } from "@tanstack/react-router";
import {
  countStableUpdateTurns,
  formatStableUpdateDuration,
  isAttemptFullyTerminal,
  isValidStableRevision,
  resolveHostInterruptionMs,
  shortStableRevision,
} from "@t3tools/client-runtime/stable-updates";
import { AuthEnvironmentMaintainScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  StableUpdateAttempt,
  StableUpdateHostHistory,
  StableUpdateInventoryTurnContract,
  StableUpdateSupervisorReport,
} from "@t3tools/contracts/stableUpdates";
import { ExternalLinkIcon } from "lucide-react";
import { T, useGT, useMessages } from "gt-react";
import { useEffect, useState } from "react";

import { useClientSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { useStableUpdateHostLabelResolver } from "../../stableUpdates/hostLabel";
import {
  authorizeStableUpdate,
  cancelStableUpdate,
  registerStableUpdateHistoryView,
  retryStableUpdateHost,
  retryStableUpdateTurn,
  stableUpdateHostRetryKey,
  stableUpdateStopSupervisorKey,
  stableUpdateTurnRetryKey,
  stopStableUpdateSupervisor,
  useStableUpdateState,
} from "../../stableUpdates/store";
import { useEnvironments } from "../../state/environments";
import { useEnvironmentScope } from "../../state/session";
import { formatDateTimeTimestamp } from "../../timestampFormat";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { SettingsSection } from "./settingsLayout";

function useHostStatusLabel(status: StableUpdateHostHistory["status"]): string {
  const gt = useGT();
  switch (status) {
    case "committed":
      return gt`Installed`;
    case "pending":
      return gt`Pending`;
    case "deferred":
      return gt`Deferred`;
    case "rolled-back":
      return gt`Rolled back`;
    case "cancelled":
      return gt`Cancelled`;
  }
}

function usePendingReasonLabel(reason: StableUpdateHostHistory["pendingReason"]): string | null {
  const gt = useGT();
  switch (reason) {
    case undefined:
      return null;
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
  }
}

function useTurnOutcomeLabel(outcome: StableUpdateInventoryTurnContract["outcome"]): string {
  const gt = useGT();
  switch (outcome) {
    case "resumed":
      return gt`Resumed`;
    case "completed":
      return gt`Completed`;
    case "pending":
      return gt`Pending`;
    case "stopped":
      return gt`Stopped`;
    case "skipped":
      return gt`Skipped`;
  }
}

function keySupervisorFindings(
  updateId: string,
  findings: ReadonlyArray<string>,
): ReadonlyArray<{ readonly key: string; readonly text: string }> {
  const counts = new Map<string, number>();
  return findings.map((text) => {
    const occurrence = (counts.get(text) ?? 0) + 1;
    counts.set(text, occurrence);
    return { key: `${updateId}:${text}:${occurrence}`, text };
  });
}

function SupervisorStatusBanner({
  coordinatorEnvironmentId,
  supervisor,
  canStop,
  isStopping,
}: {
  readonly coordinatorEnvironmentId: EnvironmentId;
  readonly supervisor: StableUpdateSupervisorReport | undefined;
  readonly canStop: boolean;
  readonly isStopping: boolean;
}) {
  const gt = useGT();

  if (supervisor === undefined) {
    return (
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        <span>
          <T>Supervisor report unavailable</T>
        </span>
      </div>
    );
  }

  const hasPendingHostReview = supervisor.hosts.some((host) => host.review === "pending");
  let summaryText: string;
  switch (supervisor.status) {
    case "active":
      summaryText = gt`Supervisor active: review in progress`;
      break;
    case "pending":
      summaryText = gt`Supervisor pending: review deferred`;
      break;
    case "reviewed":
      summaryText = hasPendingHostReview
        ? gt`Supervisor partially reviewed: host review pending`
        : gt`Supervisor reviewed`;
      break;
    case "stopped":
      summaryText = gt`Supervisor stopped`;
      break;
  }

  return (
    <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/60 bg-muted/30 px-2.5 py-1.5 text-xs">
      <span className="font-medium text-foreground">{summaryText}</span>
      <div className="flex flex-wrap items-center gap-2">
        <Link
          to="/$environmentId/$threadId"
          params={{
            environmentId: coordinatorEnvironmentId,
            threadId: supervisor.threadId,
          }}
          className="text-muted-foreground underline underline-offset-2 hover:text-foreground"
        >
          <T>Open review</T>
        </Link>
        {supervisor.status === "active" || supervisor.status === "pending" ? (
          <Button
            size="xs"
            variant="outline"
            data-stable-update-control="true"
            disabled={!canStop || isStopping}
            onClick={() =>
              void stopStableUpdateSupervisor({
                updateId: supervisor.updateId,
              })
            }
          >
            <T>Stop supervisor</T>
          </Button>
        ) : null}
      </div>
    </div>
  );
}

function StableUpdateTurnDetailRow({
  updateId,
  hostEnvironmentId,
  hostLabel,
  coordinatorEnvironmentId,
  turn,
}: {
  readonly updateId: string;
  readonly hostEnvironmentId: EnvironmentId;
  readonly hostLabel: string;
  readonly coordinatorEnvironmentId: EnvironmentId;
  readonly turn: StableUpdateInventoryTurnContract;
}) {
  const gt = useGT();
  const state = useStableUpdateState();
  const { environments } = useEnvironments();
  const canMaintainTarget = useEnvironmentScope(hostEnvironmentId, AuthEnvironmentMaintainScope);
  const outcomeLabel = useTurnOutcomeLabel(turn.outcome);

  const targetConnected = environments.some(
    (env) => env.environmentId === hostEnvironmentId && env.connection.phase === "connected",
  );
  const retryKey = stableUpdateTurnRetryKey(
    coordinatorEnvironmentId,
    updateId,
    hostEnvironmentId,
    turn.threadId,
    turn.originalRunId,
  );
  const isRetrying = state.inFlightRetries.has(retryKey);
  const canRetryTurn = turn.outcome === "pending" && canMaintainTarget && targetConnected;

  return (
    <div
      role="group"
      aria-label={`${hostLabel} ${turn.threadId}`}
      className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/60 bg-background/60 px-2.5 py-2 text-xs"
    >
      <div className="flex min-w-0 flex-col gap-0.5">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-mono text-2xs text-foreground break-all">{turn.threadId}</span>
          <Badge size="sm" variant={turn.outcome === "pending" ? "warning" : "secondary"}>
            {outcomeLabel}
          </Badge>
        </div>
        <div className="text-2xs text-muted-foreground">
          {hostLabel}
          {" · "}
          {gt`Run ${{ runId: turn.originalRunId }}`}
          {turn.continuationRunId !== undefined
            ? ` → ${gt`Continuation ${{ runId: turn.continuationRunId }}`}`
            : ""}
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        <Link
          to="/$environmentId/$threadId"
          params={{
            environmentId: hostEnvironmentId,
            threadId: turn.threadId,
          }}
          className="text-muted-foreground underline underline-offset-2 hover:text-foreground"
        >
          <T>Open thread</T>
        </Link>
        {turn.outcome === "pending" ? (
          <Button
            size="xs"
            variant="outline"
            data-stable-update-control="true"
            disabled={!canRetryTurn || isRetrying}
            onClick={() =>
              void retryStableUpdateTurn({
                updateId,
                environmentId: hostEnvironmentId,
                threadId: turn.threadId,
                originalRunId: turn.originalRunId,
              })
            }
          >
            <T>Retry</T>
          </Button>
        ) : null}
      </div>
    </div>
  );
}

function StableUpdateHostCard({
  attempt,
  host,
  coordinatorEnvironmentId,
  coordinatorConnected,
  canMaintainCoordinator,
}: {
  readonly attempt: StableUpdateAttempt;
  readonly host: StableUpdateHostHistory;
  readonly coordinatorEnvironmentId: EnvironmentId;
  readonly coordinatorConnected: boolean;
  readonly canMaintainCoordinator: boolean;
}) {
  const gt = useGT();
  const state = useStableUpdateState();
  const resolveHostLabel = useStableUpdateHostLabelResolver();
  const hostLabel = resolveHostLabel(host.environmentId, host.role);
  const statusLabel = useHostStatusLabel(host.status);
  const pendingReasonLabel = usePendingReasonLabel(host.pendingReason);

  const prevShort = shortStableRevision(host.previousRevision);
  const installedShort = shortStableRevision(host.installedRevision);
  const interruptionMs = resolveHostInterruptionMs(host);
  const turnCounts = countStableUpdateTurns(host.receipt);

  const hostRetryKey = stableUpdateHostRetryKey(
    coordinatorEnvironmentId,
    attempt.updateId,
    host.environmentId,
  );
  const isRetryingHost = state.inFlightRetries.has(hostRetryKey);

  const canCoordinatorRetry =
    canMaintainCoordinator &&
    coordinatorConnected &&
    (host.status === "deferred" || (host.status === "pending" && host.retryAvailable));
  const canCancelHost = canMaintainCoordinator && coordinatorConnected && host.canCancel;

  return (
    <div
      role="group"
      aria-label={hostLabel}
      className="flex flex-col gap-2 rounded-md border border-border/70 bg-background/40 p-3 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-medium text-foreground">{hostLabel}</span>
          <Badge
            size="sm"
            variant={
              host.status === "rolled-back"
                ? "destructive"
                : host.status === "deferred"
                  ? "warning"
                  : "secondary"
            }
          >
            {statusLabel}
          </Badge>
          {pendingReasonLabel !== null ? (
            <span className="text-muted-foreground">{pendingReasonLabel}</span>
          ) : null}
        </div>
        <code className="text-2xs text-muted-foreground">
          {prevShort && installedShort && prevShort !== installedShort
            ? `${prevShort} → ${installedShort}`
            : installedShort || prevShort || gt`Unknown revision`}
        </code>
      </div>

      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-muted-foreground">
        <span>
          {interruptionMs !== null
            ? gt`Interruption: ${{ duration: formatStableUpdateDuration(interruptionMs) }}`
            : gt`Interruption: unknown`}
        </span>
        {turnCounts !== null ? (
          <span className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5">
            <span>{gt`${{ count: turnCounts.resumed }} resumed`}</span>
            <span>{gt`${{ count: turnCounts.completed }} completed`}</span>
            <span>{gt`${{ count: turnCounts.pending }} pending`}</span>
            {turnCounts.stopped > 0 ? (
              <span>{gt`${{ count: turnCounts.stopped }} stopped`}</span>
            ) : null}
            {turnCounts.skipped > 0 ? (
              <span>{gt`${{ count: turnCounts.skipped }} skipped`}</span>
            ) : null}
          </span>
        ) : (
          <span>
            <T>Recovery report unavailable</T>
          </span>
        )}
      </div>

      {host.pullRequests.entries.length > 0 || !host.pullRequests.complete ? (
        <div className="flex flex-col gap-1 border-t border-border/50 pt-2">
          {host.pullRequests.entries.length > 0 ? (
            <ul className="flex flex-col gap-1">
              {host.pullRequests.entries.map((pr) => (
                <li key={pr.number} className="flex items-start gap-1.5">
                  <a
                    href={pr.url}
                    target="_blank"
                    rel="noreferrer noopener"
                    className="inline-flex items-center gap-1 text-foreground underline decoration-muted-foreground/50 underline-offset-2 hover:decoration-current"
                  >
                    <span>
                      #{pr.number} {pr.title}
                    </span>
                    <ExternalLinkIcon className="size-3 shrink-0 text-muted-foreground" />
                  </a>
                </li>
              ))}
            </ul>
          ) : null}
          {!host.pullRequests.complete ? (
            <span className="text-2xs text-muted-foreground">
              <T>Pull request metadata incomplete</T>
            </span>
          ) : null}
        </div>
      ) : null}

      {canCoordinatorRetry || canCancelHost ? (
        <div className="flex flex-wrap items-center gap-2 pt-0.5">
          {canCancelHost ? (
            <Button
              size="xs"
              variant="outline"
              data-stable-update-control="true"
              disabled={state.inFlightCancel}
              onClick={() =>
                void cancelStableUpdate(attempt.updateId, host.environmentId as EnvironmentId)
              }
            >
              <T>Cancel update</T>
            </Button>
          ) : null}
          {canCoordinatorRetry ? (
            <Button
              size="xs"
              variant="outline"
              data-stable-update-control="true"
              disabled={isRetryingHost}
              onClick={() =>
                void retryStableUpdateHost({
                  updateId: attempt.updateId,
                  environmentId: host.environmentId,
                })
              }
            >
              <T>Retry update</T>
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function StableUpdateAttemptCard({
  attempt,
  isLatestAttempt,
  hasActiveAttempt,
  coordinatorEnvironmentId,
  coordinatorConnected,
  canMaintainCoordinator,
  currentMainRevision,
}: {
  readonly attempt: StableUpdateAttempt;
  readonly isLatestAttempt: boolean;
  readonly hasActiveAttempt: boolean;
  readonly coordinatorEnvironmentId: EnvironmentId;
  readonly coordinatorConnected: boolean;
  readonly canMaintainCoordinator: boolean;
  readonly currentMainRevision: string | undefined;
}) {
  const gt = useGT();
  const state = useStableUpdateState();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const resolveHostLabel = useStableUpdateHostLabelResolver();
  const [expanded, setExpanded] = useState(false);

  const stopKey = stableUpdateStopSupervisorKey(coordinatorEnvironmentId, attempt.updateId);
  const isStoppingSupervisor = state.inFlightStopSupervisors.has(stopKey);
  const hasAnyTurns = attempt.hosts.some((host) => (host.receipt?.inventory.turns.length ?? 0) > 0);
  const keyedFindings =
    attempt.supervisor !== undefined
      ? keySupervisorFindings(attempt.updateId, attempt.supervisor.findings)
      : [];
  const hasSupervisorDetails =
    (attempt.supervisor?.actions.length ?? 0) > 0 || keyedFindings.length > 0;
  const formattedAuthorizedAt =
    formatDateTimeTimestamp(attempt.authorizedAt, timestampFormat) || attempt.authorizedAt;

  const hasRolledBackHost = attempt.hosts.some((host) => host.status === "rolled-back");
  const eligibleNewAuthRevision =
    isLatestAttempt &&
    !hasActiveAttempt &&
    isAttemptFullyTerminal(attempt) &&
    hasRolledBackHost &&
    canMaintainCoordinator &&
    coordinatorConnected &&
    isValidStableRevision(currentMainRevision)
      ? currentMainRevision
      : null;

  return (
    <div className="flex flex-col gap-3 px-3 py-3 sm:px-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span className="font-medium text-foreground">
            {gt`Revision ${{ revision: shortStableRevision(attempt.revision) }}`}
          </span>
          <span className="text-muted-foreground">{formattedAuthorizedAt}</span>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {eligibleNewAuthRevision !== null ? (
            <Button
              size="xs"
              variant="outline"
              data-stable-update-control="true"
              disabled={state.inFlightAuthorize}
              onClick={() => void authorizeStableUpdate(eligibleNewAuthRevision)}
            >
              {gt`Authorize ${{ revision: shortStableRevision(eligibleNewAuthRevision) }}`}
            </Button>
          ) : null}
          <Button
            size="xs"
            variant="ghost"
            data-stable-update-control="true"
            aria-expanded={expanded}
            onClick={() => setExpanded((current) => !current)}
          >
            {expanded ? <T>Hide details</T> : <T>Show details</T>}
          </Button>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-2.5 md:grid-cols-2">
        {attempt.hosts.map((host) => (
          <StableUpdateHostCard
            key={host.environmentId}
            attempt={attempt}
            host={host}
            coordinatorEnvironmentId={coordinatorEnvironmentId}
            coordinatorConnected={coordinatorConnected}
            canMaintainCoordinator={canMaintainCoordinator}
          />
        ))}
      </div>

      <SupervisorStatusBanner
        coordinatorEnvironmentId={coordinatorEnvironmentId}
        supervisor={attempt.supervisor}
        canStop={canMaintainCoordinator && coordinatorConnected}
        isStopping={isStoppingSupervisor}
      />

      {expanded ? (
        <div className="flex flex-col gap-3 rounded-md border border-border/60 bg-muted/20 p-3">
          {hasAnyTurns ? (
            <div className="flex flex-col gap-2">
              <div className="text-xs font-medium text-foreground">
                <T>Recovered turns</T>
              </div>
              {attempt.hosts.flatMap((host) =>
                (host.receipt?.inventory.turns ?? []).map((turn) => (
                  <StableUpdateTurnDetailRow
                    key={`${host.environmentId}:${turn.threadId}:${turn.originalRunId}`}
                    updateId={attempt.updateId}
                    hostEnvironmentId={host.environmentId as EnvironmentId}
                    hostLabel={resolveHostLabel(host.environmentId, host.role)}
                    coordinatorEnvironmentId={coordinatorEnvironmentId}
                    turn={turn}
                  />
                )),
              )}
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">
              <T>No per-turn recovery entries recorded.</T>
            </p>
          )}

          {hasSupervisorDetails && attempt.supervisor !== undefined ? (
            <div className="flex flex-col gap-2 border-t border-border/50 pt-2">
              <div className="text-xs font-medium text-foreground">
                <T>Supervisor actions and findings</T>
              </div>
              {attempt.supervisor.actions.map((action) => (
                <div
                  key={action.actionId}
                  className="flex flex-wrap items-center justify-between gap-2 rounded border border-border/50 bg-background/50 px-2.5 py-1.5 text-xs"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge
                      size="sm"
                      variant={action.outcome === "uncertain" ? "warning" : "secondary"}
                    >
                      {action.outcome === "uncertain" ? <T>Uncertain</T> : <T>Applied</T>}
                    </Badge>
                    <span className="font-mono text-2xs text-foreground break-all">
                      {action.target.threadId}
                    </span>
                    <span className="text-2xs text-muted-foreground">
                      {resolveHostLabel(action.target.environmentId)}
                    </span>
                  </div>
                  <Link
                    to="/$environmentId/$threadId"
                    params={{
                      environmentId: action.target.environmentId as EnvironmentId,
                      threadId: action.target.threadId,
                    }}
                    className="text-muted-foreground underline underline-offset-2 hover:text-foreground"
                  >
                    <T>Open thread</T>
                  </Link>
                </div>
              ))}
              {keyedFindings.length > 0 ? (
                <ul className="list-disc pl-4 text-xs text-muted-foreground">
                  {keyedFindings.map((finding) => (
                    <li key={finding.key}>{finding.text}</li>
                  ))}
                </ul>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/**
 * Mounted on Settings -> About to display current per-host stable revisions, compact update
 * reports, per-host PR intervals, supervisor audit state, and expandable per-turn recovery controls.
 */
export function StableUpdateHistorySection() {
  const gt = useGT();
  const messages = useMessages();
  const state = useStableUpdateState();
  const { environments } = useEnvironments();
  const resolveHostLabel = useStableUpdateHostLabelResolver();
  const coordinatorId = state.coordinatorEnvironmentId;
  const canMaintain = useEnvironmentScope(coordinatorId, AuthEnvironmentMaintainScope);

  // Load full history on demand when Settings About mounts; refresh only on status fingerprint
  // changes or reconnects rather than on a tight polling loop.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes this Settings route to on-demand history refreshes while mounted
  useEffect(() => {
    if (coordinatorId === null) return;
    return registerStableUpdateHistoryView();
  }, [coordinatorId]);

  if (coordinatorId === null) {
    return null;
  }

  const coordinatorConnected = environments.some(
    (env) => env.environmentId === coordinatorId && env.connection.phase === "connected",
  );
  const hasActiveAttempt =
    state.status?.activeAttempt !== undefined &&
    !isAttemptFullyTerminal(state.status.activeAttempt);
  const attempts =
    state.history.length > 0
      ? state.history
      : state.status?.activeAttempt !== undefined
        ? [state.status.activeAttempt]
        : state.status?.latestAttempt !== undefined
          ? [state.status.latestAttempt]
          : [];

  return (
    <SettingsSection
      id="stable-update-history"
      title={gt`Update history`}
      description={gt`Stable versions, pull requests, and verified recovery reports by host.`}
    >
      {state.status !== null && state.status.hosts.length > 0 ? (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 px-3 py-2.5 text-xs text-muted-foreground sm:px-4">
          {state.status.hosts.map((host) => (
            <div key={host.environmentId} className="flex items-center gap-1.5">
              <span className="font-medium text-foreground">
                {resolveHostLabel(host.environmentId, host.role)}
              </span>
              <code className="text-2xs">
                {shortStableRevision(host.installedRevision) || gt`Unknown`}
              </code>
              {host.connection === "offline" ? (
                <span className={cn("text-warning")}>({gt`Offline`})</span>
              ) : null}
            </div>
          ))}
        </div>
      ) : null}

      {state.historyError !== null ? (
        <div role="alert" className="px-3 py-2.5 text-xs text-destructive sm:px-4">
          {messages(state.historyError)}
        </div>
      ) : null}

      {state.lastError !== null ? (
        <div role="alert" className="px-3 py-2.5 text-xs text-destructive sm:px-4">
          {messages(state.lastError)}
        </div>
      ) : null}

      {attempts.length === 0 ? (
        <div className="px-3 py-3 text-xs text-muted-foreground sm:px-4">
          {state.historyLoading ? (
            <T>Loading update history…</T>
          ) : (
            <T>No stable updates recorded yet.</T>
          )}
        </div>
      ) : (
        attempts.map((attempt, index) => (
          <StableUpdateAttemptCard
            key={attempt.updateId}
            attempt={attempt}
            isLatestAttempt={index === 0}
            hasActiveAttempt={hasActiveAttempt}
            coordinatorEnvironmentId={coordinatorId}
            coordinatorConnected={coordinatorConnected}
            canMaintainCoordinator={canMaintain}
            currentMainRevision={state.status?.currentMainRevision}
          />
        ))
      )}
    </SettingsSection>
  );
}
