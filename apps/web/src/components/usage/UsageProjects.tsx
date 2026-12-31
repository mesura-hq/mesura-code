import { useAtomValue } from "@effect/atom-react";
import {
  formatDateTimeShort,
  formatPercent,
  formatTokens,
  formatUsd,
} from "@t3tools/shared/usageFormat";
import { usageMonthShift } from "@t3tools/shared/usageAllocation";
import * as Option from "effect/Option";
import { ChevronLeftIcon, ChevronRightIcon, DownloadIcon, UsersIcon } from "lucide-react";
import { T, useGT, useLocale, useMessages, Var } from "gt-react";
import { useEffect, useEffectEvent, useState } from "react";

import { downloadTextFile } from "../../lib/downloadTextFile";
import { usePrimaryEnvironmentId } from "../../state/environments";
import {
  refreshUsageAllocation,
  saveUsageAllocation,
  syncUsageAllocation,
  type AllocationSource,
  type UsageAllocationDecision,
  usageAllocationSavePermissionAtom,
  useUsageAllocation,
} from "../../state/usageAllocation";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { RefreshIcon } from "../ui/refresh-icon";
import { Skeleton } from "../ui/skeleton";
import { toastManager } from "../ui/toast";
import {
  allocationMarkdown,
  decodeAllocationDocument,
  encodeAllocationDocument,
  sameAllocation,
  toAllocationDocument,
} from "./usageAllocationExport";
import { UsageClientsDialog } from "./UsageClientsDialog";
import { UsageProjectsTable } from "./UsageProjectsTable";
import { UsageSubscriptionFees } from "./UsageSubscriptionFees";

const currentMonth = () => {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
};

/** Mesura: what each project used in a month, and its part of every subscription's fee. */
export function UsageProjects() {
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const [month, setMonth] = useState(currentMonth);
  const [editingClients, setEditingClients] = useState(false);
  const { allocation, sources, environments } = useUsageAllocation(month);
  const primaryId = usePrimaryEnvironmentId();
  const editableId = environments[0]?.environmentId ?? primaryId;
  const isCurrent = month >= currentMonth();
  const monthLabel = new Intl.DateTimeFormat(locale, {
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(`${month}-15T00:00:00Z`));

  const save = async (...decisions: readonly UsageAllocationDecision[]) => {
    const failed = await saveUsageAllocation(environments, decisions);
    if (failed.length === 0) return;
    const everywhere = failed.length === environments.length;
    toastManager.add({
      type: everywhere ? "error" : "warning",
      title: everywhere
        ? gt`Could not save the change`
        : gt`Not saved on ${{ environments: failed.join(", ") }}. It catches up with your next change.`,
    });
  };

  const settled = sources.every(({ state }) => state === "ready" || state === "partial");
  const answers = settled
    ? environments.map(({ environmentId, data }) => [environmentId, data.records])
    : null;
  const answersKey = JSON.stringify(answers);
  const catchUp = useEffectEvent(() => void syncUsageAllocation(environments));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- writes to the servers: an environment that was offline gets the decisions it missed
  useEffect(() => {
    if (answersKey !== "null") catchUp();
  }, [answersKey]);

  const live =
    allocation === null
      ? null
      : toAllocationDocument(
          allocation,
          environments.map(({ label }) => label),
        );
  const closed = Option.getOrNull(decodeAllocationDocument(allocation?.close?.document));
  const exported = closed ?? live;
  const download = (kind: "json" | "md") => {
    if (exported === null) return;
    const document = closed ?? { ...exported, generatedAt: new Date().toISOString() };
    const [contents, type] =
      kind === "json"
        ? [encodeAllocationDocument(document), "application/json"]
        : [allocationMarkdown(document, m, locale), "text/markdown"];
    downloadTextFile(`mesura-ai-${month}.${kind}`, contents, type);
  };

  return (
    <div className="flex flex-col gap-8">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-1">
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={gt`Previous month`}
            onClick={() => setMonth(usageMonthShift(month, -1))}
          >
            <ChevronLeftIcon />
          </Button>
          <h2 className="min-w-36 text-center text-sm font-medium text-foreground first-letter:uppercase">
            {monthLabel}
          </h2>
          <Button
            size="icon-sm"
            variant="ghost"
            aria-label={gt`Next month`}
            disabled={isCurrent}
            onClick={() => setMonth(usageMonthShift(month, 1))}
          >
            <ChevronRightIcon />
          </Button>
        </div>
        {allocation === null || editableId === null ? null : (
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label={gt`Refresh projects`}
              onClick={() => void refreshUsageAllocation(month, environments)}
            >
              <RefreshIcon
                size="sm"
                refreshing={sources.some((source) => source.state === "loading")}
              />
            </Button>
            <Button size="sm" variant="outline" onClick={() => setEditingClients(true)}>
              <UsersIcon />
              <T>Clients</T>
            </Button>
            <Menu>
              <MenuTrigger render={<Button size="sm" variant="outline" />}>
                <DownloadIcon />
                <T context="verb, saves a file">Export</T>
              </MenuTrigger>
              <MenuPopup align="end">
                <MenuItem onClick={() => download("md")}>
                  <T>Readable summary (.md)</T>
                </MenuItem>
                <MenuItem onClick={() => download("json")}>
                  <T>Data (.json)</T>
                </MenuItem>
              </MenuPopup>
            </Menu>
            <CloseMonthButton
              environmentId={editableId}
              closed={closed !== null}
              disabled={isCurrent || !settled}
              onChange={(close) =>
                void save({
                  kind: "close",
                  month,
                  document:
                    close && live !== null
                      ? encodeAllocationDocument({
                          ...live,
                          generatedAt: new Date().toISOString(),
                        })
                      : null,
                })
              }
            />
          </div>
        )}
      </div>

      <MissingSources sources={sources} />
      {closed === null || allocation?.close == null ? null : (
        <p className="text-sm text-muted-foreground">
          {live !== null && !sameAllocation(closed, live)
            ? gt`Closed ${{ date: formatDateTimeShort(allocation.close.closedAt, allocation.timeZone, false, locale) }}. Something changed since: exports still give the closed copy. Reopen and close the month to replace it.`
            : gt`Closed ${{ date: formatDateTimeShort(allocation.close.closedAt, allocation.timeZone, false, locale) }}. Exports give the closed copy.`}
        </p>
      )}

      {allocation === null ? (
        sources.some((source) => source.state === "loading") ? (
          <div className="flex flex-col gap-3" aria-busy>
            <Skeleton className="h-16 w-full" />
            <Skeleton className="h-64 w-full" />
          </div>
        ) : null
      ) : allocation.tokens === 0 ? (
        <p className="py-12 text-center text-sm text-muted-foreground">
          <T>No activity in this month.</T>
        </p>
      ) : (
        <>
          <UsageSubscriptionFees key={month} allocation={allocation} onSave={save} />
          <UsageProjectsTable allocation={allocation} onSave={save} />
          <div className="flex flex-col gap-1 text-xs text-muted-foreground">
            <p>
              <T>
                Total: <Var>{formatTokens(allocation.tokens, locale)}</Var> tokens,{" "}
                <Var>{formatUsd(allocation.costUsd, locale)}</Var> at API prices. API prices only
                weigh the use of each model; they are not what you paid.
              </T>
            </p>
            {allocation.unpriced.length === 0 ? null : (
              <p>
                {gt`Without a known price, so they weigh nothing: ${{ models: allocation.unpriced.map(({ model, tokens }) => `${model} (${formatTokens(tokens, locale)}, ${formatPercent(tokens / allocation.tokens, undefined, locale)})`).join(", ") }}`}
              </p>
            )}
          </div>
        </>
      )}
      {editingClients && allocation !== null ? (
        <UsageClientsDialog
          clients={allocation.clients}
          onSave={save}
          onClose={() => setEditingClients(false)}
        />
      ) : null}
    </div>
  );
}

function CloseMonthButton({
  environmentId,
  closed,
  disabled,
  onChange,
}: {
  readonly environmentId: AllocationSource["environmentId"];
  readonly closed: boolean;
  readonly disabled: boolean;
  readonly onChange: (close: boolean) => void;
}) {
  const canSave = useAtomValue(usageAllocationSavePermissionAtom(environmentId));
  return (
    <Button
      size="sm"
      variant={closed ? "outline" : "default"}
      disabled={!canSave || (!closed && disabled)}
      onClick={() => onChange(!closed)}
    >
      {closed ? <T>Reopen month</T> : <T>Close month</T>}
    </Button>
  );
}

/** A machine that does not answer makes every share wrong, so it is said before the figures. */
function MissingSources({ sources }: { readonly sources: readonly AllocationSource[] }) {
  const gt = useGT();
  const reason = (source: AllocationSource) =>
    source.state === "offline"
      ? gt`${{ environment: source.label }} is offline, so its usage is missing here.`
      : source.state === "denied"
        ? gt`This device may not read the usage of ${{ environment: source.label }}.`
        : source.state === "partial"
          ? gt`${{ environment: source.label }} could not read part of its history, so its usage may be low.`
          : gt`${{ environment: source.label }} could not report its projects. It may need an update.`;
  const missing = sources.filter(({ state }) => state !== "ready" && state !== "loading");
  return missing.length === 0 ? null : (
    <ul className="flex flex-col gap-1 text-sm text-warning-foreground">
      {missing.map((source) => (
        <li key={source.environmentId}>{reason(source)}</li>
      ))}
    </ul>
  );
}
