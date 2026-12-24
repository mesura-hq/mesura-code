/**
 * Mesura: each month's usage by thread, the history of the subscriptions' weekly readings, and the
 * decisions that split a fee. The arithmetic is in `packages/shared/src/usageAllocation.ts` and the
 * design in `docs/mesura/adr-013-usage-allocation.md`.
 */
import { unfoldableInstanceSubscription } from "@t3tools/contracts/accountLimits";
import { UsageDay, type UsageProviderKind } from "@t3tools/contracts/usage";
import {
  UsageAllocationError,
  type UsageAllocationMonth,
  type UsageAllocationReadInput,
  UsageAllocationRecord,
  usageAllocationRecordKey,
  type UsageAllocationSaveInput,
  UsageMonthLedger,
  type UsageOwner,
} from "@t3tools/contracts/usageAllocation";
import { usageMonthBounds, usageMonthShift } from "@t3tools/shared/usageAllocation";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as ClientTimeZone from "../orchestration-v2/ClientTimeZone.ts";
import * as ServerConfig from "../config.ts";
import { scratchFolderRoot } from "../project/ManagedProjectFolders.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as UsageService from "../usage/UsageService.ts";
import {
  ancestorsOf,
  type AttributionProject,
  type AttributionSession,
  type AttributionThread,
  makeAttribution,
  type SessionPlace,
} from "./attribution.ts";
import { makeLimitReadingQueries } from "./limitReadings.ts";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
/** A month stays open this long after it ends, for turns that were still running. */
const SETTLE_MS = 2 * DAY_MS;
/** A month still being computed is reused this long, so reopening the view does not scan again. */
const FRESH_MS = 60 * 1000;
const FIRST_STORE_DELAY = Duration.minutes(5);
const STORE_INTERVAL = Duration.hours(6);
/** Where a transcript names its folder: the first records, never the conversation. */
const TRANSCRIPT_HEAD_BYTES = 16 * 1024;
const DEFAULT_RETENTION_DAYS = 92;
const GROUP_SEPARATOR = "\u0001";

/** The provider instance a session outside any thread ran under. */
const DEFAULT_INSTANCES: Partial<Record<UsageProviderKind, string>> = { claude: "claudeAgent" };

const decodeQuoted = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.String));
const tokensOf = (ledger: UsageMonthLedger) =>
  ledger.rows.reduce((total, row) => total + row.tokens, 0);
/** No reading has named the account yet, so nothing says it is the one another machine uses. */
const unidentifiedSignIn = (instanceId: string) => {
  const { key, label } = unfoldableInstanceSubscription({ instanceId, label: instanceId });
  return { subscription: key, label };
};
const LedgerJson = Schema.fromJsonString(UsageMonthLedger);
const decodeLedger = Schema.decodeUnknownEffect(LedgerJson);
const encodeLedger = Schema.encodeEffect(LedgerJson);
const RecordJson = Schema.fromJsonString(UsageAllocationRecord);
const decodeRecord = Schema.decodeUnknownEffect(RecordJson);
const encodeRecord = Schema.encodeEffect(RecordJson);

export class UsageAllocationService extends Context.Service<
  UsageAllocationService,
  {
    readonly read: (
      input: UsageAllocationReadInput,
    ) => Effect.Effect<UsageAllocationMonth, UsageAllocationError>;
    readonly save: (input: UsageAllocationSaveInput) => Effect.Effect<void, UsageAllocationError>;
    /** Stores every finished month that still has its whole history and is not stored yet. */
    readonly storeFinishedMonths: Effect.Effect<void>;
  }
>()("t3/usageAllocation/UsageAllocationService") {}

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const usage = yield* UsageService.UsageService;
  const settings = yield* ServerSettings.ServerSettingsService;
  const clientTimeZone = yield* ClientTimeZone.ClientTimeZone;
  const { readSignIns, readLimitReadings } = yield* makeLimitReadingQueries;
  const scanLock = yield* Semaphore.make(1);
  const places = new Map<string, SessionPlace>();
  let recent: { readonly ledger: UsageMonthLedger; readonly readAtMs: number } | null = null;

  const loadAttribution = Effect.fn("UsageAllocationService.loadAttribution")(function* () {
    const threads = yield* sql<AttributionThread>`
      SELECT thread_id AS "threadId", project_id AS "projectId", title,
        json_extract(payload_json, '$.lineage.parentThreadId') AS "parentThreadId",
        json_extract(payload_json, '$.lineage.relationshipToParent') AS "relationshipToParent",
        json_extract(payload_json, '$.worktreePath') AS "worktreePath"
      FROM orchestration_v2_projection_threads
    `;
    const sessions = yield* sql<AttributionSession>`
      SELECT json_extract(payload_json, '$.nativeThreadRef.nativeId') AS "nativeId",
        thread_id AS "threadId", provider_instance_id AS "providerInstanceId"
      FROM orchestration_v2_projection_provider_threads
      WHERE thread_id IS NOT NULL
        AND json_extract(payload_json, '$.nativeThreadRef.nativeId') IS NOT NULL
    `;
    const projectRows = yield* sql<{
      readonly projectId: string;
      readonly title: string;
      readonly root: string;
      readonly deletedAt: string | null;
    }>`
      SELECT project_id AS "projectId", title, workspace_root AS "root", deleted_at AS "deletedAt"
      FROM projection_projects
    `;
    const projects = yield* Effect.forEach(
      projectRows,
      ({ projectId, title, root, deletedAt }) =>
        fs.realPath(root).pipe(
          Effect.orElseSucceed(() => root),
          Effect.map((real): AttributionProject => ({
            projectId,
            title,
            roots: [...new Set([root, real])],
            worktreesDir: path.join(config.worktreesDir, path.basename(real)),
            scratch: root === scratchFolderRoot(config.baseDir, path),
            deleted: deletedAt !== null,
          })),
        ),
      { concurrency: 8 },
    );
    return makeAttribution({ threads, sessions, projects });
  });

  /** The main checkout of a linked worktree, from the `.git` file git leaves in it. */
  const mainCheckoutOf = Effect.fnUntraced(function* (cwd: string) {
    for (const folder of ancestorsOf(cwd)) {
      const pointer = yield* fs
        .readFileString(path.join(folder, ".git"))
        .pipe(Effect.orElseSucceed(() => null));
      const gitDir = /^gitdir: (.+?)\/\.git\/worktrees\//.exec(pointer ?? "")?.[1];
      if (gitDir !== undefined) return gitDir;
    }
    return null;
  });

  // Untraced: a month reads the head of a few hundred transcripts.
  const placeOf = Effect.fnUntraced(function* (transcriptPath: string) {
    const known = places.get(transcriptPath);
    if (known !== undefined) return known;
    const head = yield* fs.stream(transcriptPath, { bytesToRead: TRANSCRIPT_HEAD_BYTES }).pipe(
      Stream.decodeText,
      Stream.mkString,
      Effect.orElseSucceed(() => ""),
    );
    const quoted = /"cwd":("(?:[^"\\]|\\.)*")/.exec(head)?.[1];
    const cwd =
      quoted === undefined
        ? null
        : yield* decodeQuoted(quoted).pipe(Effect.orElseSucceed(() => null));
    const place: SessionPlace = {
      cwd,
      mainCheckout: cwd === null ? null : yield* mainCheckoutOf(cwd),
      transcriptPath,
    };
    places.set(transcriptPath, place);
    return place;
  });

  const scanMonth = Effect.fn("UsageAllocationService.scanMonth")(function* (
    month: string,
    timeZone: string,
  ) {
    const attribution = yield* loadAttribution();
    const nextMonth = DateTime.makeUnsafe(`${usageMonthShift(month, 1)}-01T00:00:00Z`);
    const lastDay = DateTime.formatIso(DateTime.subtract(nextMonth, { days: 1 })).slice(0, 10);
    const summary = yield* usage.readGrouped(
      {
        timeZone,
        sinceDay: UsageDay.make(`${month}-01`),
        untilDay: UsageDay.make(lastDay),
      },
      (record, filePath, sourceDir) =>
        [
          sourceDir,
          Math.floor(record.timestampMs / HOUR_MS),
          record.sessionId,
          // Only a session no thread knows needs its transcript to say where it ran.
          attribution.session(record.sessionId) === undefined ? filePath : "",
        ].join(GROUP_SEPARATOR),
    );
    const signInAt = yield* readSignIns;

    const sourceIndex = new Map(
      summary.sources.map(({ fingerprint }, index) => [
        `${fingerprint.provider}\0${fingerprint.resolvedHomePath}`,
        index,
      ]),
    );
    const owners: UsageOwner[] = [];
    const sessions: UsageMonthLedger["sessions"][number][] = [];
    const accounts: UsageMonthLedger["accounts"][number][] = [];
    const indexOf = <A>(list: A[], indexes: Map<string, number>, key: string, value: () => A) => {
      let index = indexes.get(key);
      if (index === undefined) {
        index = list.push(value()) - 1;
        indexes.set(key, index);
      }
      return index;
    };
    const ownerIndexes = new Map<string, number>();
    const sessionIndexes = new Map<string, number>();
    const accountIndexes = new Map<string, number>();
    const rows = new Map<
      string,
      { -readonly [K in keyof UsageMonthLedger["rows"][number]]: number }
    >();
    const unpriced = new Map<string, UsageMonthLedger["unpriced"][number]>();
    for (const [bucketIndex, bucket] of summary.buckets.entries()) {
      if (bucketIndex % 2048 === 2047) yield* Effect.yieldNow;
      const [dir = "", hour = "0", sessionId = "", transcriptPath = ""] = (
        bucket.sourcePath ?? ""
      ).split(GROUP_SEPARATOR);
      const source = sourceIndex.get(`${bucket.provider}\0${dir}`);
      if (source === undefined) continue;
      const session = attribution.session(sessionId);
      const owner = session?.owner ?? attribution.place(yield* placeOf(transcriptPath));
      const instance =
        session?.providerInstanceId ?? DEFAULT_INSTANCES[bucket.provider] ?? bucket.provider;
      const known = signInAt(instance, Number(hour) * HOUR_MS);
      const account = {
        provider: bucket.provider,
        ...(known === undefined
          ? unidentifiedSignIn(instance)
          : { subscription: known.subscription, label: known.label }),
      };
      const row = {
        source,
        session: indexOf(
          sessions,
          sessionIndexes,
          `${bucket.provider}:${sessionId}:${owner.kind}:${owner.id}`,
          () => ({
            id: sessionId,
            owner: indexOf(owners, ownerIndexes, `${owner.kind}:${owner.id}`, () => owner),
          }),
        ),
        account: indexOf(
          accounts,
          accountIndexes,
          `${account.provider}:${account.subscription}`,
          () => account,
        ),
        hour: Number(hour),
      };
      const { uncachedInputTokens, cachedInputTokens, cacheCreationTokens, outputTokens } =
        bucket.totals;
      const unpricedTokens = bucket.unpricedTokens ?? 0;
      const tokens = uncachedInputTokens + cachedInputTokens + cacheCreationTokens + outputTokens;
      const rowKey = Object.values(row).join(":");
      const held = rows.get(rowKey);
      if (held === undefined) {
        rows.set(rowKey, {
          ...row,
          tokens,
          costUsd: bucket.costUsd,
          unpricedTokens,
        });
      } else {
        held.tokens += tokens;
        held.costUsd += bucket.costUsd;
        held.unpricedTokens += unpricedTokens;
      }
      if (unpricedTokens > 0) {
        const { provider, model } = bucket;
        const key = `${source}\0${model}`;
        const before = unpriced.get(key)?.tokens ?? 0;
        unpriced.set(key, { source, provider, model, tokens: before + unpricedTokens });
      }
    }
    return {
      complete: !summary.sources.some(
        (source) => source.status === "failed" || source.refreshing === true,
      ),
      ledger: {
        month,
        timeZone,
        readAt: summary.readAt,
        sources: summary.sources.map(({ fingerprint, status }) => ({ fingerprint, status })),
        owners,
        sessions,
        accounts,
        rows: [...rows.values()],
        unpriced: [...unpriced.values()],
      } satisfies UsageMonthLedger,
    };
  });

  const readStored = Effect.fn("UsageAllocationService.readStored")(function* (month: string) {
    const [row] = yield* sql<{ readonly ledger_json: string; readonly stored_at: string }>`
      SELECT ledger_json, stored_at FROM mesura_usage_months WHERE month = ${month}
    `;
    if (row === undefined) return null;
    return { ledger: yield* decodeLedger(row.ledger_json), storedAt: row.stored_at };
  });

  /** Whether the month is over and none of its usage has been pruned yet. */
  const canStore = Effect.fn("UsageAllocationService.canStore")(function* (
    month: string,
    timeZone: string,
  ) {
    const nowMs = yield* Clock.currentTimeMillis;
    const { startsAt, endsAt } = usageMonthBounds(month, timeZone);
    const { usageHistoryRetentionDays: kept } = yield* settings.getSettings;
    // Unlimited says nothing about what an earlier limit already deleted.
    const days = kept === "unlimited" ? DEFAULT_RETENTION_DAYS : kept;
    return nowMs >= endsAt + SETTLE_MS && startsAt >= nowMs - days * DAY_MS;
  });

  /** The stored month, or a scan that also stores it once the month is over. */
  const loadMonth = Effect.fn("UsageAllocationService.loadMonth")(function* (
    month: string,
    timeZone: string,
    rescan: boolean,
  ) {
    const stored = yield* readStored(month);
    if (stored !== null && !(rescan && (yield* canStore(month, stored.ledger.timeZone)))) {
      return stored;
    }
    const nowMs = yield* Clock.currentTimeMillis;
    if (
      !rescan &&
      recent?.ledger.month === month &&
      recent.ledger.timeZone === timeZone &&
      nowMs - recent.readAtMs < FRESH_MS
    ) {
      return { ledger: recent.ledger, storedAt: null };
    }
    const { ledger, complete } = yield* scanMonth(month, stored?.ledger.timeZone ?? timeZone);
    // A provider deletes its own transcripts too, so a smaller scan has lost history.
    if (stored !== null && tokensOf(ledger) < tokensOf(stored.ledger)) return stored;
    recent = { ledger, readAtMs: yield* Clock.currentTimeMillis };
    if (!complete || ledger.rows.length === 0 || !(yield* canStore(month, ledger.timeZone))) {
      return { ledger, storedAt: null };
    }
    const storedAt = DateTime.formatIso(yield* DateTime.now);
    yield* sql`
      INSERT OR REPLACE INTO mesura_usage_months (month, ledger_json, stored_at)
      VALUES (${month}, ${yield* encodeLedger(ledger)}, ${storedAt})
    `;
    return { ledger, storedAt };
  }, scanLock.withPermit);

  const read = Effect.fn("UsageAllocationService.read")(
    function* ({ month, timeZone, rescan }: UsageAllocationReadInput) {
      const { ledger, storedAt } = yield* loadMonth(month, timeZone, rescan === true);
      const { startsAt, endsAt } = usageMonthBounds(month, ledger.timeZone);
      const rows = yield* sql<{ readonly record_json: string }>`
        SELECT record_json FROM mesura_usage_allocation_records
        WHERE record_key NOT LIKE 'close:%' OR record_key = ${`close:${month}`}
      `;
      return {
        ledger,
        storedAt,
        readings: yield* readLimitReadings(startsAt, endsAt),
        records: yield* Effect.forEach(rows, (row) => decodeRecord(row.record_json)),
      };
    },
    Effect.mapError((cause) => new UsageAllocationError({ operation: "read", cause })),
  );

  const save = Effect.fn("UsageAllocationService.save")(
    function* ({ records }: UsageAllocationSaveInput) {
      const encoded = yield* Effect.forEach(records, (record) =>
        encodeRecord(record).pipe(Effect.map((json) => ({ record, json }))),
      );
      yield* sql.withTransaction(
        Effect.forEach(
          encoded,
          ({ record, json }) => sql`
            INSERT INTO mesura_usage_allocation_records (record_key, record_json, updated_at)
            VALUES (${usageAllocationRecordKey(record)}, ${json}, ${record.updatedAt})
            ON CONFLICT (record_key) DO UPDATE
              SET record_json = excluded.record_json, updated_at = excluded.updated_at
              WHERE excluded.updated_at > mesura_usage_allocation_records.updated_at
          `,
          { discard: true },
        ),
      );
    },
    Effect.mapError((cause) => new UsageAllocationError({ operation: "save", cause })),
  );

  const storeFinishedMonths = Effect.gen(function* () {
    const timeZone = yield* clientTimeZone.get;
    // The server's own zone can put a day in another month, and a stored month keeps its zone.
    if (timeZone === null) return;
    let month = (yield* DateTime.now).pipe(DateTime.formatIso).slice(0, 7);
    // Newest first until the first month that is too old; the current one is not over yet.
    for (let checked = 0; checked < 12; checked += 1) {
      month = usageMonthShift(month, -1);
      if (!(yield* canStore(month, timeZone))) {
        if (checked === 0) continue;
        return;
      }
      yield* loadMonth(month, timeZone, false);
    }
  }).pipe(
    Effect.catchCause((cause) => Effect.logWarning("Could not store a month of usage.", { cause })),
    Effect.withSpan("UsageAllocationService.storeFinishedMonths"),
  );

  return UsageAllocationService.of({ read, save, storeFinishedMonths });
});

export const layer = Layer.effect(
  UsageAllocationService,
  Effect.gen(function* () {
    const service = yield* make;
    yield* Effect.sleep(FIRST_STORE_DELAY).pipe(
      Effect.andThen(
        Effect.forever(
          service.storeFinishedMonths.pipe(Effect.andThen(Effect.sleep(STORE_INTERVAL))),
        ),
      ),
      Effect.forkScoped,
    );
    return service;
  }),
);
