import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { FactoryPlanActivityPayload } from "@t3tools/contracts/factory";
import { msg, T, useGT } from "gt-react";
import { ChevronRightIcon, ChevronUpIcon, EllipsisIcon, Maximize2Icon } from "lucide-react";
import { memo, type ReactNode } from "react";

import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../components/ui/menu";
import { Skeleton } from "../components/ui/skeleton";
import { Textarea } from "../components/ui/textarea";
import { type ClipboardTarget, useCopyToClipboard } from "../hooks/useCopyToClipboard";
import type { FactoryPlanTimelineItem } from "@t3tools/client-runtime/factory/plan-activities";
import { summarizeFactoryPlanCard } from "@t3tools/client-runtime/factory/plan-model";
import { occurrenceKeys } from "@t3tools/client-runtime/factory/occurrence-keys";
import { FactoryPlanFolds } from "./FactoryPlanDocument";
import { FactoryApprovedRoutes, FactoryRoutePicker } from "./FactoryRoutePicker";
import {
  setFactoryPlanDeclinedOpen,
  setFactoryPlanDenyReason,
  useFactoryPlanDeclinedOpen,
  useFactoryPlanDenyReason,
} from "./factoryPlanCardSession";
import { useFactoryPlanApproval } from "./useFactoryPlanApproval";
import { useFactoryPlanRoutes } from "./useFactoryPlanRoutes";
import { useFactorySnapshot } from "./useFactorySnapshot";

const PLAN_PATH_CLIPBOARD_TARGET: ClipboardTarget = {
  target: "plan path",
  unavailableMessage: msg("Clipboard API is unavailable while copying the plan path."),
  failureMessage: msg("Failed to copy the plan path to the clipboard."),
};

/**
 * The plan's whole text, folded. Until the body loads, and if it cannot, the
 * card falls back to the phase list its payload carries.
 */
function FactoryPlanBody({
  plan,
  environmentId,
  cwd,
  threadRef,
}: {
  plan: FactoryPlanActivityPayload;
  environmentId: EnvironmentId;
  cwd: string | undefined;
  threadRef: ScopedThreadRef | null;
}) {
  const gt = useGT();
  const snapshot = useFactorySnapshot(environmentId, plan.digest);
  if (snapshot.status === "ready") {
    return (
      <FactoryPlanFolds
        markdown={snapshot.markdown}
        environmentId={environmentId}
        cwd={cwd}
        threadRef={threadRef}
      />
    );
  }
  const summary = summarizeFactoryPlanCard(plan);
  const phaseLineKeys = occurrenceKeys(summary.phaseLines);
  return (
    <div className="flex flex-col gap-3">
      {snapshot.status === "loading" ? (
        <div className="flex flex-col gap-2" aria-label={gt`Loading the plan`}>
          <Skeleton className="h-3 w-full" />
          <Skeleton className="h-3 w-11/12" />
          <Skeleton className="h-3 w-2/3" />
        </div>
      ) : (
        <p className="text-xs text-muted-foreground">
          <T>The plan's text could not be loaded.</T>
        </p>
      )}
      <div className="border-t border-border/60 pt-3">
        <p className="text-xs font-medium text-muted-foreground">{summary.phaseCountLabel}</p>
        <ol className="mt-1.5 flex list-decimal flex-col gap-0.5 pl-5 text-xs text-foreground/80">
          {summary.phaseLines.map((line, index) => (
            <li key={phaseLineKeys[index]}>{line}</li>
          ))}
        </ol>
      </div>
    </div>
  );
}

type FactoryPlanCardDecision = ReturnType<typeof useFactoryPlanApproval>;

/**
 * Deny's optional reason. Sending it declines the plan; a reason asks the agent to revise it.
 * The timeline retains the typed reason across virtualized mounts, as it does route edits.
 */
function FactoryPlanDenyForm({ decision }: { decision: FactoryPlanCardDecision }) {
  const gt = useGT();
  const reason = useFactoryPlanDenyReason(decision.planKey) ?? "";
  const disabled = !decision.canApprove || decision.sending;
  const cancel = () => setFactoryPlanDenyReason(decision.planKey, null);
  const submit = () => {
    if (!disabled) void decision.deny(reason);
  };
  return (
    <div className="flex flex-col gap-2">
      <Textarea
        aria-label={gt`Reason for declining the plan (optional)`}
        placeholder={gt`What should change? With a reason, the agent revises the plan.`}
        rows={2}
        size="sm"
        autoFocus
        value={reason}
        onChange={(event) => setFactoryPlanDenyReason(decision.planKey, event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            cancel();
          } else if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            submit();
          }
        }}
      />
      <div className="flex justify-end gap-1.5">
        <Button size="xs" variant="ghost-muted" onClick={cancel}>
          <T>Cancel</T>
        </Button>
        <Button size="xs" variant="destructive-outline" disabled={disabled} onClick={submit}>
          {gt({ context: "verb, button that declines the presented plan" })`Deny plan`}
        </Button>
      </div>
    </div>
  );
}

/**
 * The card's foot: the route per role with Approve and Deny, or the routes an approval
 * of these bytes carried. A declined plan offers Approve alone, to take the denial back.
 * The timeline retains route edits across virtualized mounts.
 */
function FactoryPlanApprovalSection({ decision }: { decision: FactoryPlanCardDecision }) {
  const gt = useGT();
  const { state, providers, approve, canApprove, sending, planKey } = decision;
  const { slots, routes, setEdited } = useFactoryPlanRoutes(planKey, providers);
  const denyReason = useFactoryPlanDenyReason(planKey);

  if (state.kind === "approved") {
    return (
      <div className="mt-3 flex flex-col gap-2 border-t border-border/60 pt-3">
        <div className="flex items-center gap-2">
          <Badge variant="secondary">
            {gt({ context: "status of a plan the user approved" })`Approved`}
          </Badge>
          <p className="text-xs text-muted-foreground">
            <T>Routes for this build</T>
          </p>
        </div>
        <FactoryApprovedRoutes
          routes={state.routes}
          routesBlock={state.routesBlock}
          providers={providers}
        />
      </div>
    );
  }
  return (
    <div className="mt-3 flex flex-col gap-2 border-t border-border/60 pt-3">
      {state.kind === "denied" ? (
        <div className="flex flex-wrap items-baseline gap-2">
          <Badge variant="outline">
            {gt({ context: "status of a plan the user denied" })`Declined`}
          </Badge>
          {state.reason === null ? null : (
            <p className="min-w-0 text-xs whitespace-pre-wrap text-muted-foreground">
              {state.reason}
            </p>
          )}
        </div>
      ) : null}
      <div className="flex items-center gap-2">
        <p className="text-xs font-medium text-muted-foreground">
          {gt({ context: "heading over the agent route per role" })`Routes`}
        </p>
        {state.kind === "changed" ? (
          <Badge variant="outline">
            <T>Changed since approval</T>
          </Badge>
        ) : null}
      </div>
      <FactoryRoutePicker slots={slots} providers={providers} onChange={setEdited} />
      {denyReason !== null && state.kind !== "denied" ? (
        <FactoryPlanDenyForm decision={decision} />
      ) : (
        <div className="flex justify-end gap-1.5">
          {state.kind === "denied" ? null : (
            <Button
              size="xs"
              variant="outline"
              disabled={!canApprove || sending}
              onClick={() => setFactoryPlanDenyReason(planKey, "")}
            >
              {gt({ context: "verb, button that declines the presented plan" })`Deny`}
            </Button>
          )}
          <Button
            size="xs"
            disabled={!canApprove || routes === null || sending}
            onClick={() => {
              if (routes !== null) void approve(routes);
            }}
          >
            {gt({ context: "verb, button that approves the presented plan" })`Approve`}
          </Button>
        </div>
      )}
    </div>
  );
}

/** A declined plan, folded to one line that opens the whole card again. */
function FactoryPlanDeclinedLine({
  title,
  planKey,
  denialId,
}: {
  title: string;
  planKey: string;
  denialId: string | null;
}) {
  return (
    <button
      type="button"
      aria-expanded={false}
      className="flex w-full min-w-0 items-center gap-2 rounded-2xl border border-border/60 bg-card/40 px-3 py-2 text-left text-xs text-muted-foreground hover:bg-card/70 focus-visible:outline-2 focus-visible:outline-ring"
      onClick={() => setFactoryPlanDeclinedOpen(planKey, denialId)}
    >
      <ChevronRightIcon aria-hidden="true" className="size-3.5 shrink-0" />
      <span className="shrink-0 font-medium text-foreground/80">
        <T>Plan declined</T>
      </span>
      <span className="min-w-0 truncate">{title}</span>
    </button>
  );
}

interface FactoryPlanCardProps {
  factoryPlan: FactoryPlanTimelineItem;
  environmentId: EnvironmentId;
  cwd: string | undefined;
  /** The thread the plan was presented to; without one the card has no Approve. */
  threadRef: ScopedThreadRef | null;
  onOpen: ((planId: string) => void) | null;
}

/** The whole card: title, actions, the folded plan, and the foot a thread adds. */
function FactoryPlanCardFrame({
  factoryPlan,
  environmentId,
  cwd,
  threadRef,
  onOpen,
  headerAction,
  foot,
}: FactoryPlanCardProps & { headerAction: ReactNode; foot: ReactNode }) {
  const gt = useGT();
  const { plan } = factoryPlan;
  const summary = summarizeFactoryPlanCard(plan);
  const { copyToClipboard, isCopied } = useCopyToClipboard({ target: PLAN_PATH_CLIPBOARD_TARGET });

  return (
    <div className="rounded-3xl border border-border/80 bg-card/70 p-4 sm:p-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2">
          <Badge variant="secondary">
            <T>Factory plan</T>
          </Badge>
          <h3 className="truncate text-sm font-medium text-foreground">{summary.title}</h3>
        </div>
        <div className="flex items-center gap-1.5">
          {headerAction}
          {onOpen ? (
            <Button size="xs" variant="outline" onClick={() => onOpen(factoryPlan.id)}>
              <Maximize2Icon aria-hidden="true" />
              {gt({ context: "verb, opens the plan in the Factory pane" })`Open`}
            </Button>
          ) : null}
          <Menu>
            <MenuTrigger
              render={
                <Button aria-label={gt`Factory plan actions`} size="icon-xs" variant="outline" />
              }
            >
              <EllipsisIcon aria-hidden="true" className="size-4" />
            </MenuTrigger>
            <MenuPopup align="end">
              <MenuItem onClick={() => copyToClipboard(plan.planPath, undefined)}>
                {isCopied ? gt`Copied!` : gt`Copy plan path`}
              </MenuItem>
            </MenuPopup>
          </Menu>
        </div>
      </div>
      <p className="mt-1.5 text-xs text-muted-foreground">{summary.phaseCountLabel}</p>
      <div className="mt-4">
        <FactoryPlanBody
          plan={plan}
          environmentId={environmentId}
          cwd={cwd}
          threadRef={threadRef}
        />
      </div>
      {foot}
    </div>
  );
}

/** A card in a thread: Approve and Deny at its foot, folded to one line while declined. */
function FactoryPlanThreadCard(props: FactoryPlanCardProps & { threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const decision = useFactoryPlanApproval(props.threadRef, props.factoryPlan.plan);
  const declinedOpen = useFactoryPlanDeclinedOpen(decision.planKey, decision.latestDecisionId);
  if (decision.state.kind === "denied" && !declinedOpen) {
    return (
      <FactoryPlanDeclinedLine
        title={summarizeFactoryPlanCard(props.factoryPlan.plan).title}
        planKey={decision.planKey}
        denialId={decision.latestDecisionId}
      />
    );
  }
  return (
    <FactoryPlanCardFrame
      {...props}
      headerAction={
        decision.state.kind === "denied" ? (
          <Button
            aria-label={gt`Fold the declined plan`}
            aria-expanded={true}
            size="icon-xs"
            variant="outline"
            onClick={() => setFactoryPlanDeclinedOpen(decision.planKey, null)}
          >
            <ChevronUpIcon aria-hidden="true" className="size-4" />
          </Button>
        ) : null
      }
      foot={<FactoryPlanApprovalSection decision={decision} />}
    />
  );
}

/**
 * A plan the Software Factory presented to this thread, whole: its sections
 * folded in the card, so it reads without opening. Open widens it into the
 * Factory pane.
 */
export const FactoryPlanCard = memo(function FactoryPlanCard(props: FactoryPlanCardProps) {
  const { threadRef } = props;
  return threadRef === null ? (
    <FactoryPlanCardFrame {...props} headerAction={null} foot={null} />
  ) : (
    <FactoryPlanThreadCard {...props} threadRef={threadRef} />
  );
});
