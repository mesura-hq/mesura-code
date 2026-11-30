import type {
  EnvironmentId,
  FactoryPlanActivityPayload,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { msg } from "gt-react";
import { EllipsisIcon, Maximize2Icon } from "lucide-react";
import { memo } from "react";

import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../components/ui/menu";
import { Skeleton } from "../components/ui/skeleton";
import { type ClipboardTarget, useCopyToClipboard } from "../hooks/useCopyToClipboard";
import type { FactoryPlanTimelineItem } from "@t3tools/client-runtime/factory/plan-activities";
import { summarizeFactoryPlanCard } from "@t3tools/client-runtime/factory/plan-model";
import { occurrenceKeys } from "@t3tools/client-runtime/factory/occurrence-keys";
import { FactoryPlanFolds } from "./FactoryPlanDocument";
import { FactoryApprovedRoutes, FactoryRoutePicker } from "./FactoryRoutePicker";
import { factoryPlanRoutesKey, useFactoryPlanApproval } from "./useFactoryPlanApproval";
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
        <div className="flex flex-col gap-2" aria-label="Loading the plan">
          <Skeleton className="h-3 w-full" />
          <Skeleton className="h-3 w-11/12" />
          <Skeleton className="h-3 w-2/3" />
        </div>
      ) : (
        <p className="text-xs text-muted-foreground">The plan's text could not be loaded.</p>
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

/**
 * The card's foot: the route per role and Approve, or the routes an approval
 * of these bytes carried. The timeline retains route edits across virtualized mounts.
 */
function FactoryPlanApprovalSection({
  threadRef,
  plan,
}: {
  threadRef: ScopedThreadRef;
  plan: FactoryPlanActivityPayload;
}) {
  const { state, providers, approve, canApprove, sending } = useFactoryPlanApproval(
    threadRef,
    plan,
  );
  const { slots, routes, setEdited } = useFactoryPlanRoutes(
    factoryPlanRoutesKey(threadRef, plan.digest),
    providers,
  );

  if (state.kind === "approved") {
    return (
      <div className="mt-3 flex flex-col gap-2 border-t border-border/60 pt-3">
        <div className="flex items-center gap-2">
          <Badge variant="secondary">Approved</Badge>
          <p className="text-xs text-muted-foreground">Routes for this build</p>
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
      <div className="flex items-center gap-2">
        <p className="text-xs font-medium text-muted-foreground">Routes</p>
        {state.kind === "changed" ? <Badge variant="outline">Changed since approval</Badge> : null}
      </div>
      <FactoryRoutePicker slots={slots} providers={providers} onChange={setEdited} />
      <div className="flex justify-end">
        <Button
          size="xs"
          disabled={!canApprove || routes === null || sending}
          onClick={() => {
            if (routes !== null) void approve(routes);
          }}
        >
          Approve
        </Button>
      </div>
    </div>
  );
}

/**
 * A plan the Software Factory presented to this thread, whole: its sections
 * folded in the card, so it reads without opening. Open widens it into the
 * Factory pane.
 */
export const FactoryPlanCard = memo(function FactoryPlanCard({
  factoryPlan,
  environmentId,
  cwd,
  threadRef,
  onOpen,
}: {
  factoryPlan: FactoryPlanTimelineItem;
  environmentId: EnvironmentId;
  cwd: string | undefined;
  /** The thread the plan was presented to; without one the card has no Approve. */
  threadRef: ScopedThreadRef | null;
  onOpen: ((planId: string) => void) | null;
}) {
  const { plan } = factoryPlan;
  const summary = summarizeFactoryPlanCard(plan);
  const { copyToClipboard, isCopied } = useCopyToClipboard({ target: PLAN_PATH_CLIPBOARD_TARGET });

  return (
    <div className="rounded-3xl border border-border/80 bg-card/70 p-4 sm:p-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2">
          <Badge variant="secondary">Factory plan</Badge>
          <h3 className="truncate text-sm font-medium text-foreground">{summary.title}</h3>
        </div>
        <div className="flex items-center gap-1.5">
          {onOpen ? (
            <Button size="xs" variant="outline" onClick={() => onOpen(factoryPlan.id)}>
              <Maximize2Icon aria-hidden="true" />
              Open
            </Button>
          ) : null}
          <Menu>
            <MenuTrigger
              render={<Button aria-label="Factory plan actions" size="icon-xs" variant="outline" />}
            >
              <EllipsisIcon aria-hidden="true" className="size-4" />
            </MenuTrigger>
            <MenuPopup align="end">
              <MenuItem onClick={() => copyToClipboard(plan.planPath, undefined)}>
                {isCopied ? "Copied!" : "Copy plan path"}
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
      {threadRef === null ? null : <FactoryPlanApprovalSection threadRef={threadRef} plan={plan} />}
    </div>
  );
});
