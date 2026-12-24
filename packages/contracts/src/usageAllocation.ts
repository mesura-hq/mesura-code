/**
 * Mesura: what each thread used, for splitting a subscription's monthly fee between projects and
 * clients. The design is in `docs/mesura/adr-013-usage-allocation.md`.
 */
import * as Schema from "effect/Schema";

import { NonNegativeInt, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ProviderInstanceId } from "./providerInstance.ts";
import { UsageProviderKind, UsageSourceFingerprint, UsageSourceStatus } from "./usage.ts";

export const UsageMonth = Schema.String.check(Schema.isPattern(/^\d{4}-(0[1-9]|1[0-2])$/));
export type UsageMonth = typeof UsageMonth.Type;

const Name = TrimmedNonEmptyString.check(Schema.isMaxLength(200));
const Key = TrimmedNonEmptyString.check(Schema.isMaxLength(4096));

/** The two destinations that are not clients. A client created by hand never gets these ids. */
export const USAGE_CLIENT_MESURA = "mesura";
export const USAGE_CLIENT_PERSONAL = "personal";

/** Who used the tokens: a top-level thread, a project outside any thread, or an unknown folder. */
export const UsageOwner = Schema.Struct({
  kind: Schema.Literals(["thread", "project", "folder"]),
  id: Schema.String,
  title: Schema.String,
  /** The project's title, or null when nothing says which project it was. */
  project: Schema.NullOr(Schema.String),
});
export type UsageOwner = typeof UsageOwner.Type;

/** One provider sign-in. `subscription` is an account-limits key, equal across environments. */
export const UsageAllocationAccount = Schema.Struct({
  provider: UsageProviderKind,
  subscription: Schema.String,
  label: Schema.String,
});
export type UsageAllocationAccount = typeof UsageAllocationAccount.Type;

/** `id` is the provider's, so a transcript copied to another machine is seen to be the same one. */
export const UsageAllocationSession = Schema.Struct({
  id: Schema.String,
  owner: NonNegativeInt,
});
export type UsageAllocationSession = typeof UsageAllocationSession.Type;

/** Epoch hours, so weekly windows can be cut from the rows after they are stored. */
export const UsageAllocationRow = Schema.Struct({
  source: NonNegativeInt,
  session: NonNegativeInt,
  account: NonNegativeInt,
  hour: NonNegativeInt,
  tokens: Schema.Number,
  costUsd: Schema.Number,
  unpricedTokens: Schema.Number,
});
export type UsageAllocationRow = typeof UsageAllocationRow.Type;

export const UsageUnpricedModel = Schema.Struct({
  source: NonNegativeInt,
  provider: UsageProviderKind,
  model: Schema.String,
  tokens: Schema.Number,
});
export type UsageUnpricedModel = typeof UsageUnpricedModel.Type;

/** A month as one server saw it. Stored once the month is over, so later pruning cannot lose it. */
export const UsageMonthLedger = Schema.Struct({
  month: UsageMonth,
  timeZone: Schema.String,
  readAt: Schema.String,
  sources: Schema.Array(
    Schema.Struct({ fingerprint: UsageSourceFingerprint, status: UsageSourceStatus }),
  ),
  owners: Schema.Array(UsageOwner),
  sessions: Schema.Array(UsageAllocationSession),
  accounts: Schema.Array(UsageAllocationAccount),
  rows: Schema.Array(UsageAllocationRow),
  unpriced: Schema.Array(UsageUnpricedModel),
});
export type UsageMonthLedger = typeof UsageMonthLedger.Type;

/** One reading of a subscription window. Stored only when it differs from the one before. */
export const UsageLimitReading = Schema.Struct({
  subscription: Schema.String,
  label: Schema.String,
  providerInstanceId: Schema.NullOr(ProviderInstanceId),
  window: Schema.String,
  windowMinutes: Schema.NullOr(Schema.Number),
  usedPercent: Schema.Number,
  resetsAt: Schema.String,
  observedAt: Schema.String,
});
export type UsageLimitReading = typeof UsageLimitReading.Type;

const Stamp = { updatedAt: Schema.String };

/**
 * What the user decided. Every connected environment holds a copy and the newest `updatedAt` of a
 * key wins, so a removal is a record too: `name`, `amount` or `document` is null.
 */
export const UsageAllocationRecord = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("client"),
    id: Key,
    name: Schema.NullOr(Name),
    ...Stamp,
  }),
  /** `client` or `project` null inherits: a thread from its project, a project from its title. */
  Schema.Struct({
    kind: Schema.Literal("assignment"),
    target: Schema.Struct({ kind: UsageOwner.fields.kind, id: Key }),
    client: Schema.NullOr(Key),
    project: Schema.NullOr(Name),
    ...Stamp,
  }),
  Schema.Struct({
    kind: Schema.Literal("price"),
    month: UsageMonth,
    subscription: Key,
    amount: Schema.NullOr(Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1e9 }))),
    currency: Schema.String.check(Schema.isPattern(/^[A-Z]{3}$/)),
    ...Stamp,
  }),
  /** `document` is the exported JSON of a closed month. */
  Schema.Struct({
    kind: Schema.Literal("close"),
    month: UsageMonth,
    document: Schema.NullOr(Schema.String.check(Schema.isMaxLength(4_000_000))),
    ...Stamp,
  }),
]);
export type UsageAllocationRecord = typeof UsageAllocationRecord.Type;

export const UsageAllocationReadInput = Schema.Struct({
  month: UsageMonth,
  /** Where the month starts and ends. A stored month keeps the zone it was stored in. */
  timeZone: Schema.String,
  /**
   * Scan again instead of answering a stored month, for an agent whose history was allowed after
   * the month was stored. A month whose history was already pruned keeps its stored answer.
   */
  rescan: Schema.optionalKey(Schema.Boolean),
});
export type UsageAllocationReadInput = typeof UsageAllocationReadInput.Type;

export const UsageAllocationMonth = Schema.Struct({
  ledger: UsageMonthLedger,
  /** Null while the month is computed on each read. */
  storedAt: Schema.NullOr(Schema.String),
  /** Weekly readings whose window overlaps the month. */
  readings: Schema.Array(UsageLimitReading),
  records: Schema.Array(UsageAllocationRecord),
});
export type UsageAllocationMonth = typeof UsageAllocationMonth.Type;

export const UsageAllocationSaveInput = Schema.Struct({
  records: Schema.Array(UsageAllocationRecord).check(Schema.isMaxLength(1000)),
});
export type UsageAllocationSaveInput = typeof UsageAllocationSaveInput.Type;

export class UsageAllocationError extends Schema.TaggedError<UsageAllocationError>()(
  "UsageAllocationError",
  { operation: Schema.Literals(["read", "save"]), cause: Schema.Defect() },
) {
  override get message(): string {
    return `Usage allocation could not ${this.operation}.`;
  }
}

/** The key whose newest record wins. */
export function usageAllocationRecordKey(record: UsageAllocationRecord): string {
  switch (record.kind) {
    case "client":
      return `client:${record.id}`;
    case "assignment":
      return `assignment:${record.target.kind}:${record.target.id}`;
    case "price":
      return `price:${record.month}:${record.subscription}`;
    case "close":
      return `close:${record.month}`;
  }
}
