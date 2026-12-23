import type { UsageAllocation } from "@t3tools/shared/usageAllocation";
import * as Schema from "effect/Schema";
import { msg } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";

/** Mesura: a month's split as a file. A closed month keeps this document, so its shape is stored. */
const Nullable = Schema.NullOr(Schema.Number);
export const UsageAllocationDocument = Schema.Struct({
  format: Schema.Literal("mesura-usage-allocation"),
  version: Schema.Literal(1),
  month: Schema.String,
  timeZone: Schema.String,
  generatedAt: Schema.String,
  environments: Schema.Array(Schema.String),
  tokens: Schema.Number,
  /** At API list prices: a weight, never an amount paid. */
  apiEquivalentUsd: Schema.Number,
  subscriptions: Schema.Array(
    Schema.Struct({
      key: Schema.String,
      label: Schema.String,
      provider: Schema.String,
      tokens: Schema.Number,
      apiEquivalentUsd: Schema.Number,
      fee: Schema.NullOr(Schema.Struct({ amount: Schema.Number, currency: Schema.String })),
      capacity: Schema.NullOr(
        Schema.Struct({
          validFrom: Schema.String,
          idle: Schema.Number,
          unmeasured: Schema.Number,
          cycles: Schema.Array(
            Schema.Struct({
              startsAt: Schema.String,
              endsAt: Schema.String,
              usedPercent: Schema.Number,
            }),
          ),
        }),
      ),
    }),
  ),
  /** `project` null is use nobody claimed. */
  lines: Schema.Array(
    Schema.Struct({
      project: Schema.NullOr(Schema.String),
      client: Schema.NullOr(Schema.Struct({ id: Schema.String, name: Schema.String })),
      tokens: Schema.Number,
      apiEquivalentUsd: Schema.Number,
      shares: Schema.Array(
        Schema.Struct({
          subscription: Schema.String,
          useShare: Schema.Number,
          byUse: Nullable,
          byCapacity: Nullable,
        }),
      ),
    }),
  ),
  unpricedModels: Schema.Array(
    Schema.Struct({ provider: Schema.String, model: Schema.String, tokens: Schema.Number }),
  ),
});
export type UsageAllocationDocument = typeof UsageAllocationDocument.Type;

const DocumentJson = Schema.fromJsonString(UsageAllocationDocument);
export const encodeAllocationDocument = Schema.encodeSync(DocumentJson);
export const decodeAllocationDocument = Schema.decodeUnknownOption(DocumentJson);

const roundUsd = (value: number) => Math.round(value * 100) / 100;
const iso = (ms: number) => new Date(ms).toISOString();

/** The month as it stands. Whoever keeps the document dates it. */
export function toAllocationDocument(
  allocation: UsageAllocation,
  environments: readonly string[],
): UsageAllocationDocument {
  const clients = new Map(allocation.clients.map((client) => [client.id, client]));
  return {
    format: "mesura-usage-allocation",
    version: 1,
    month: allocation.month,
    timeZone: allocation.timeZone,
    generatedAt: "",
    environments,
    tokens: allocation.tokens,
    apiEquivalentUsd: roundUsd(allocation.costUsd),
    subscriptions: allocation.subscriptions.map((subscription) => ({
      key: subscription.key,
      label: subscription.label,
      provider: subscription.provider,
      tokens: subscription.tokens,
      apiEquivalentUsd: roundUsd(subscription.costUsd),
      fee: subscription.fee,
      capacity:
        subscription.capacity === null || subscription.fee === null
          ? null
          : {
              validFrom: iso(subscription.capacity.validFrom),
              idle: subscription.capacity.idle,
              unmeasured: subscription.capacity.unmeasured,
              cycles: subscription.capacity.cycles.map((cycle) => ({
                startsAt: iso(cycle.startsAt),
                endsAt: iso(cycle.endsAt),
                usedPercent: cycle.usedPercent,
              })),
            },
    })),
    lines: allocation.projects.map((line) => ({
      project: line.project,
      client: line.clientId === null ? null : (clients.get(line.clientId) ?? null),
      tokens: line.tokens,
      apiEquivalentUsd: roundUsd(line.costUsd),
      shares: allocation.subscriptions.flatMap((subscription) => {
        const share = subscription.shares.find(
          (entry) => entry.project === line.project && entry.clientId === line.clientId,
        );
        return share === undefined
          ? []
          : [
              {
                subscription: subscription.key,
                useShare: share.useShare,
                byUse: share.byUse,
                byCapacity: share.byCapacity,
              },
            ];
      }),
    })),
    unpricedModels: allocation.unpriced,
  };
}

/** Whether two documents split the month alike, whenever each was written. */
export const sameAllocation = (a: UsageAllocationDocument, b: UsageAllocationDocument) =>
  encodeAllocationDocument({ ...a, generatedAt: "", environments: [] }) ===
  encodeAllocationDocument({ ...b, generatedAt: "", environments: [] });

/** Adds amounts of each currency apart: they come from fees that may be in different ones. */
export function sumByCurrency(
  amounts: readonly { readonly amount: number | null; readonly currency: string | undefined }[],
): ReadonlyMap<string, number> {
  const totals = new Map<string, number>();
  for (const { amount, currency } of amounts) {
    if (amount === null || currency === undefined) continue;
    totals.set(currency, Math.round(((totals.get(currency) ?? 0) + amount) * 100) / 100);
  }
  return totals;
}

export function formatAmounts(amounts: ReadonlyMap<string, number>, locale: string): string {
  return amounts.size === 0
    ? "–"
    : [...amounts]
        .map(([currency, amount]) =>
          new Intl.NumberFormat(locale, { style: "currency", currency }).format(amount),
        )
        .join(" + ");
}

const cell = (text: string) => text.replaceAll("|", "\\|");
const row = (cells: readonly string[]) => `| ${cells.map(cell).join(" | ")} |`;

/** The document for a person to read, in the language on screen. */
export function allocationMarkdown(
  document: UsageAllocationDocument,
  resolve: MessageResolver,
  locale: string,
): string {
  const number = new Intl.NumberFormat(locale, { maximumFractionDigits: 1 });
  const percent = new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 1 });
  const usd = (value: number) => formatAmounts(new Map([["USD", value]]), locale);
  const millions = (tokens: number) => number.format(tokens / 1e6);
  const unassigned = resolve(msg("Unassigned"));
  const lines = [
    `# ${resolve(msg`AI subscriptions, ${{ month: document.month }}`)}`,
    "",
    resolve(
      msg(
        "Split by use shares the whole fee by each project's part of the subscription's use. Split by capacity charges only the part of each week's allowance that was used.",
      ),
    ),
    resolve(
      msg("API-equivalent dollars weigh the use of each model. They are not an amount paid."),
    ),
  ];
  for (const subscription of document.subscriptions) {
    const { fee, capacity } = subscription;
    const amount = (value: number | null) =>
      value === null || fee === null
        ? "–"
        : formatAmounts(new Map([[fee.currency, value]]), locale);
    lines.push(
      "",
      `## ${subscription.provider} · ${subscription.label}`,
      "",
      fee === null
        ? resolve(msg("No fee entered for this month."))
        : resolve(msg`Monthly fee: ${{ fee: amount(fee.amount) }}`),
      "",
      row([
        resolve(msg("Project")),
        resolve(msg("Client")),
        resolve(msg("Share of use")),
        resolve(msg("Split by use")),
        resolve(msg("Split by capacity")),
      ]),
      "|---|---|---:|---:|---:|",
    );
    document.lines.forEach(({ client, ...line }) => {
      const share = line.shares.find((entry) => entry.subscription === subscription.key);
      if (share === undefined) return;
      lines.push(
        row([
          line.project ?? unassigned,
          client?.name ?? "–",
          percent.format(share.useShare),
          amount(share.byUse),
          amount(share.byCapacity),
        ]),
      );
    });
    if (capacity !== null) {
      lines.push(row([resolve(msg("Idle capacity")), "–", "–", "–", amount(capacity.idle)]));
      if (capacity.unmeasured > 0) {
        lines.push(
          row([resolve(msg("Without a reading")), "–", "–", "–", amount(capacity.unmeasured)]),
        );
      }
    }
  }
  lines.push(
    "",
    `## ${resolve(msg("Use by project"))}`,
    "",
    row([
      resolve(msg("Project")),
      resolve(msg("Client")),
      resolve(msg("Million tokens")),
      resolve(msg("API equivalent")),
    ]),
    "|---|---|---:|---:|",
    ...document.lines.map(({ client, ...line }) =>
      row([
        line.project ?? unassigned,
        client?.name ?? "–",
        millions(line.tokens),
        usd(line.apiEquivalentUsd),
      ]),
    ),
    row([resolve(msg("Total")), "", millions(document.tokens), usd(document.apiEquivalentUsd)]),
  );
  if (document.unpricedModels.length > 0) {
    lines.push(
      "",
      `## ${resolve(msg("Models without a known price"))}`,
      "",
      resolve(msg("Their tokens are counted above, and weigh nothing in the split.")),
      "",
      ...document.unpricedModels.map(({ model, tokens }) => `- ${model}: ${millions(tokens)} M`),
    );
  }
  return `${lines.join("\n")}\n`;
}
