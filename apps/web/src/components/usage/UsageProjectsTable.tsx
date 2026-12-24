import type { UsageOwner } from "@t3tools/contracts/usageAllocation";
import type {
  AllocationClient,
  AllocationProject,
  AllocationThread,
  UsageAllocation,
} from "@t3tools/shared/usageAllocation";
import {
  enumerateDays,
  formatDayShort,
  formatPercent,
  formatTokens,
  formatUsd,
} from "@t3tools/shared/usageFormat";
import { usageMonthShift } from "@t3tools/shared/usageAllocation";
import { ChevronRightIcon } from "lucide-react";
import { T, useGT, useLocale } from "gt-react";
import { Fragment, useState } from "react";

import { cn } from "../../lib/utils";
import type { UsageAllocationDecision } from "../../state/usageAllocation";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { formatAmounts, sumByCurrency } from "./usageAllocationExport";
import { PROVIDER_PRESENTATION } from "./usageProviders";

type Save = (...decisions: readonly UsageAllocationDecision[]) => Promise<void>;
/** What a picker shows for "no choice of its own". */
const INHERIT = "";
const VISIBLE_THREADS = 20;

const lineKey = (line: Pick<AllocationProject, "project" | "clientId">) =>
  JSON.stringify([line.project, line.clientId]);

/** What the lines hold of each subscription together. */
const sharesOf = (allocation: UsageAllocation, lines: readonly AllocationProject[]) => {
  const keys = new Set(lines.map(lineKey));
  return allocation.subscriptions.flatMap((subscription) => {
    const shares = subscription.shares.filter((share) => keys.has(lineKey(share)));
    if (shares.length === 0) return [];
    const total = (split: "byUse" | "byCapacity") => {
      const amounts = shares.flatMap((share) => (share[split] === null ? [] : [share[split]]));
      return amounts.length === 0 ? null : amounts.reduce((sum, amount) => sum + amount, 0);
    };
    const share = {
      useShare: shares.reduce((sum, { useShare }) => sum + useShare, 0),
      byUse: total("byUse"),
      byCapacity: total("byCapacity"),
    };
    return [{ subscription, share }];
  });
};
const amountsOf = (
  shares: ReturnType<typeof sharesOf>,
  split: "byUse" | "byCapacity",
): ReadonlyMap<string, number> =>
  sumByCurrency(
    shares.map(({ subscription, share }) => ({
      amount: share[split],
      currency: subscription.fee?.currency,
    })),
  );

const headClass = "py-2 pl-4 text-right font-normal whitespace-nowrap";
const cellClass = "py-2.5 pl-4 text-right text-muted-foreground tabular-nums whitespace-nowrap";

export function UsageProjectsTable({
  allocation,
  onSave,
}: {
  readonly allocation: UsageAllocation;
  readonly onSave: Save;
}) {
  const gt = useGT();
  const locale = useLocale();
  const [grouping, setGrouping] = useState<"project" | "client">("project");
  const [openKey, setOpenKey] = useState<string | null>(null);
  const clientNames = new Map(allocation.clients.map((client) => [client.id, client.name]));
  const field = grouping === "client" ? "clientId" : "project";
  const named = (client: string | null) =>
    client === null ? gt`Without a client` : (clientNames.get(client) ?? client);
  // A project's key leaves its clients out, so its row stays open while they are being changed.
  const groups = [...new Set(allocation.projects.map((line) => line[field]))].map((value) => {
    const lines = allocation.projects.filter((line) => line[field] === value);
    const clients = lines.flatMap(({ clientId }) => (clientId === null ? [] : [named(clientId)]));
    return {
      key: `${grouping}:${value}`,
      label: grouping === "client" ? named(value) : (value ?? gt`Unassigned`),
      detail: grouping === "client" ? "" : clients.join(", "),
      lines,
    };
  });
  const rows = groups
    .map((group) => ({
      ...group,
      tokens: group.lines.reduce((sum, line) => sum + line.tokens, 0),
      costUsd: group.lines.reduce((sum, line) => sum + line.costUsd, 0),
      shares: sharesOf(allocation, group.lines),
    }))
    .sort((a, b) => b.costUsd - a.costUsd);
  const totals = sharesOf(allocation, allocation.projects);
  const unspent = (part: "idle" | "unmeasured") =>
    sumByCurrency(
      allocation.subscriptions.map(({ capacity, fee }) => ({
        amount: capacity?.[part] ?? null,
        currency: fee?.currency,
      })),
    );
  const remainders = [
    { label: gt`Idle capacity`, amounts: unspent("idle") },
    { label: gt`Without a reading`, amounts: unspent("unmeasured") },
  ].filter(({ amounts }) => [...amounts.values()].some((amount) => amount > 0));

  return (
    <section className="flex flex-col gap-3">
      <div className="flex items-center justify-between gap-3">
        <h3 className="text-sm font-medium text-foreground">
          {grouping === "project" ? gt`Projects` : gt`Clients`}
        </h3>
        <ToggleGroup
          aria-label={gt`Group by`}
          variant="segmented"
          value={[grouping]}
          onValueChange={([next]) => {
            if (next === "project" || next === "client") setGrouping(next);
          }}
        >
          <Toggle value="project">
            <T>Project</T>
          </Toggle>
          <Toggle value="client">
            <T>Client</T>
          </Toggle>
        </ToggleGroup>
      </div>
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b border-border text-xs text-muted-foreground">
            <th className="w-full py-2 text-left font-normal">
              {grouping === "project" ? gt`Project` : gt`Client`}
            </th>
            <th className={cn(headClass, "hidden md:table-cell")}>
              <T>Tokens</T>
            </th>
            <th className={cn(headClass, "hidden sm:table-cell")}>
              <T>At API prices</T>
            </th>
            <th className={headClass}>
              <T>Split by use</T>
            </th>
            <th className={cn(headClass, "hidden sm:table-cell")}>
              <T>Split by capacity</T>
            </th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => {
            const open = openKey === row.key;
            return (
              <Fragment key={row.key}>
                <tr className="relative border-b border-border/50 hover:bg-muted/50 has-focus-visible:bg-muted/50">
                  <td className="py-2.5 whitespace-normal">
                    <button
                      type="button"
                      aria-expanded={open}
                      onClick={() => setOpenKey(open ? null : row.key)}
                      className="flex items-center gap-1.5 text-left text-foreground outline-none after:absolute after:inset-0"
                    >
                      <ChevronRightIcon
                        aria-hidden
                        className={cn("size-3.5 shrink-0", open && "rotate-90")}
                      />
                      <span className="flex min-w-0 flex-col wrap-anywhere">
                        {row.label}
                        {row.detail === "" ? null : (
                          <span className="text-xs text-muted-foreground">{row.detail}</span>
                        )}
                      </span>
                    </button>
                  </td>
                  <td className={cn(cellClass, "hidden md:table-cell")}>
                    {formatTokens(row.tokens, locale)}
                  </td>
                  <td className={cn(cellClass, "hidden sm:table-cell")}>
                    {formatUsd(row.costUsd, locale)}
                  </td>
                  <td className={cn(cellClass, "text-foreground")}>
                    {formatAmounts(amountsOf(row.shares, "byUse"), locale)}
                  </td>
                  <td className={cn(cellClass, "hidden sm:table-cell")}>
                    {formatAmounts(amountsOf(row.shares, "byCapacity"), locale)}
                  </td>
                </tr>
                {open ? (
                  <tr className="border-b border-border/50">
                    <td colSpan={5} className="pt-1 pb-5 whitespace-normal sm:pl-5">
                      <GroupDetail
                        allocation={allocation}
                        lines={row.lines}
                        shares={row.shares}
                        costUsd={row.costUsd}
                        tokens={row.tokens}
                        projectClient={grouping === "project"}
                        onSave={onSave}
                      />
                    </td>
                  </tr>
                ) : null}
              </Fragment>
            );
          })}
          {remainders.map(({ label, amounts }) => (
            <tr key={label} className="hidden border-b border-border/50 sm:table-row">
              <td className="py-2.5 pl-5 text-muted-foreground">{label}</td>
              <td className="hidden md:table-cell" />
              <td />
              <td />
              <td className={cellClass}>{formatAmounts(amounts, locale)}</td>
            </tr>
          ))}
          <tr>
            <td className="py-2.5 pl-5 text-foreground">
              <T>Total</T>
            </td>
            <td className={cn(cellClass, "hidden text-foreground md:table-cell")}>
              {formatTokens(allocation.tokens, locale)}
            </td>
            <td className={cn(cellClass, "hidden text-foreground sm:table-cell")}>
              {formatUsd(allocation.costUsd, locale)}
            </td>
            <td className={cn(cellClass, "text-foreground")}>
              {formatAmounts(amountsOf(totals, "byUse"), locale)}
            </td>
            <td className={cn(cellClass, "hidden text-foreground sm:table-cell")}>
              {formatAmounts(
                sumByCurrency(
                  [amountsOf(totals, "byCapacity"), unspent("idle"), unspent("unmeasured")].flatMap(
                    (amounts) => [...amounts].map(([currency, amount]) => ({ currency, amount })),
                  ),
                ),
                locale,
              )}
            </td>
          </tr>
        </tbody>
      </table>
    </section>
  );
}

function GroupDetail({
  allocation,
  lines,
  shares,
  costUsd,
  tokens,
  projectClient,
  onSave,
}: {
  readonly allocation: UsageAllocation;
  readonly lines: readonly AllocationProject[];
  readonly shares: ReturnType<typeof sharesOf>;
  readonly costUsd: number;
  readonly tokens: number;
  readonly projectClient: boolean;
  readonly onSave: Save;
}) {
  const gt = useGT();
  const locale = useLocale();
  const [showAll, setShowAll] = useState(false);
  const project = projectClient ? (lines[0]?.project ?? null) : null;
  const threads = lines.flatMap((line) => line.threads).sort((a, b) => b.costUsd - a.costUsd);
  const projectNames = [
    ...new Set(
      allocation.projects.flatMap((line) => (line.project === null ? [] : [line.project])),
    ),
  ].sort((a, b) => a.localeCompare(b));
  const visible = showAll ? threads : threads.slice(0, VISIBLE_THREADS);
  const assign = (
    target: { readonly kind: UsageOwner["kind"]; readonly id: string },
    client: string | null,
    projectName: string | null,
  ) => void onSave({ kind: "assignment", target, client, project: projectName });

  return (
    <div className="flex flex-col gap-5">
      <p className="text-xs text-muted-foreground tabular-nums sm:hidden">
        {gt`${{ cost: formatUsd(costUsd, locale) }} at API prices · ${{ tokens: formatTokens(tokens, locale) }} tokens`}
      </p>
      {project === null ? null : (
        <label className="flex flex-wrap items-center gap-2 text-sm text-foreground">
          <T>Client of this project</T>
          <ClientSelect
            clients={allocation.clients}
            value={allocation.projectClients.get(project) ?? null}
            inheritLabel={gt`No client`}
            onChange={(client) => assign({ kind: "project", id: project }, client, null)}
          />
        </label>
      )}
      <ul className="flex flex-col gap-1 text-xs">
        {shares.map(({ subscription, share }) => (
          <li
            key={subscription.key}
            className="flex flex-wrap items-baseline gap-x-2 text-muted-foreground tabular-nums"
          >
            <span className="text-foreground">
              {PROVIDER_PRESENTATION[subscription.provider].label}
            </span>
            <span>
              {gt`${{ share: formatPercent(share.useShare, undefined, locale) }} of its use`}
            </span>
            {subscription.fee === null ? null : (
              <span>
                {gt`by use ${{ use: money(share.byUse, subscription.fee.currency, locale) }} · by capacity ${{ capacity: money(share.byCapacity, subscription.fee.currency, locale) }}`}
              </span>
            )}
          </li>
        ))}
      </ul>
      <DailyBars allocation={allocation} lines={lines} />
      <ul className="flex flex-col divide-y divide-border/50">
        {visible.map((thread) => (
          <ThreadLine
            key={`${thread.environmentId}:${thread.owner.kind}:${thread.owner.id}`}
            thread={thread}
            clients={allocation.clients}
            projectNames={projectNames}
            showEnvironment={new Set(threads.map((entry) => entry.environmentId)).size > 1}
            onAssign={(client, name) =>
              assign({ kind: thread.owner.kind, id: thread.owner.id }, client, name)
            }
          />
        ))}
      </ul>
      {visible.length < threads.length ? (
        <button
          type="button"
          className="self-start text-xs text-muted-foreground underline-offset-2 hover:underline"
          onClick={() => setShowAll(true)}
        >
          {gt`Show all ${{ count: threads.length }}`}
        </button>
      ) : null}
    </div>
  );
}

const money = (amount: number | null, currency: string, locale: string) =>
  formatAmounts(sumByCurrency([{ amount, currency }]), locale);

function ThreadLine({
  thread,
  clients,
  projectNames,
  showEnvironment,
  onAssign,
}: {
  readonly thread: AllocationThread;
  readonly clients: readonly AllocationClient[];
  readonly projectNames: readonly string[];
  readonly showEnvironment: boolean;
  readonly onAssign: (client: string | null, project: string | null) => void;
}) {
  const gt = useGT();
  const locale = useLocale();
  const { owner } = thread;
  const title =
    owner.kind === "thread"
      ? owner.title
      : owner.kind === "project"
        ? gt`Outside any thread`
        : owner.title || gt`Sessions without a folder`;
  return (
    <li className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 py-2">
      <div className="flex min-w-0 flex-1 basis-56 flex-col">
        <span className="text-sm wrap-anywhere text-foreground">{title}</span>
        <span className="text-xs text-muted-foreground tabular-nums">
          {formatUsd(thread.costUsd, locale)} · {formatTokens(thread.tokens, locale)}
          {showEnvironment ? ` · ${thread.environment}` : ""}
        </span>
      </div>
      {owner.kind === "project" ? null : (
        <div className="flex flex-wrap items-center gap-1">
          <Select
            value={thread.ownProject ?? INHERIT}
            onValueChange={(next) => onAssign(thread.ownClientId, next || null)}
          >
            <SelectTrigger size="xs" variant="ghost" aria-label={gt`Project of ${{ title }}`}>
              <SelectValue>{thread.project ?? gt`Unassigned`}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="end">
              <SelectItem value={INHERIT}>{owner.project ?? gt`Unassigned`}</SelectItem>
              {projectNames
                .filter((name) => name !== owner.project)
                .map((name) => (
                  <SelectItem key={name} value={name}>
                    {name}
                  </SelectItem>
                ))}
            </SelectPopup>
          </Select>
          <ClientSelect
            clients={clients}
            value={thread.ownClientId}
            shown={thread.clientId}
            inheritLabel={gt`Its project's client`}
            label={gt`Client of ${{ title }}`}
            onChange={(client) => onAssign(client, thread.ownProject)}
          />
        </div>
      )}
    </li>
  );
}

function ClientSelect({
  clients,
  value,
  shown = value,
  inheritLabel,
  label,
  onChange,
}: {
  readonly clients: readonly AllocationClient[];
  readonly value: string | null;
  /** The client in effect, when it comes from somewhere else. */
  readonly shown?: string | null;
  readonly inheritLabel: string;
  readonly label?: string;
  readonly onChange: (client: string | null) => void;
}) {
  const gt = useGT();
  return (
    <Select value={value ?? INHERIT} onValueChange={(next) => onChange(next || null)}>
      <SelectTrigger size="xs" variant="ghost" aria-label={label}>
        <SelectValue>
          {clients.find((client) => client.id === shown)?.name ?? gt`No client`}
        </SelectValue>
      </SelectTrigger>
      <SelectPopup align="end">
        <SelectItem value={INHERIT}>{inheritLabel}</SelectItem>
        {clients.map((client) => (
          <SelectItem key={client.id} value={client.id}>
            {client.name}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}

function DailyBars({
  allocation,
  lines,
}: {
  readonly allocation: UsageAllocation;
  readonly lines: readonly AllocationProject[];
}) {
  const gt = useGT();
  const locale = useLocale();
  const next = usageMonthShift(allocation.month, 1);
  const days = enumerateDays(`${allocation.month}-01`, `${next}-01`).slice(0, -1);
  const costs = days.map((day) =>
    lines.reduce((sum, line) => sum + (line.daily.get(day)?.costUsd ?? 0), 0),
  );
  const peak = Math.max(...costs);
  if (peak <= 0) return null;
  const peakDay = days[costs.indexOf(peak)]!;
  return (
    <figure className="flex flex-col gap-1">
      <div aria-hidden className="flex h-12 items-end gap-px">
        {days.map((day, index) => (
          <SharedTooltipTrigger
            key={day}
            render={<div className="flex h-full min-w-0 flex-1 items-end" />}
            label={`${formatDayShort(day, locale)} · ${formatUsd(costs[index]!, locale)}`}
          >
            <div
              className="w-full rounded-t-xs bg-foreground/40"
              style={{ height: `${(costs[index]! / peak) * 100}%` }}
            />
          </SharedTooltipTrigger>
        ))}
      </div>
      <figcaption className="text-xs text-muted-foreground tabular-nums">
        {gt`By day. Highest: ${{ cost: formatUsd(peak, locale) }} on ${{ day: formatDayShort(peakDay, locale) }}, at API prices.`}
      </figcaption>
    </figure>
  );
}
