/**
 * Mesura: the history of account-limits readings. Providers publish only the current percentage of
 * a window, so a week's final figure exists only if it was written down before the reset.
 */
import {
  type AccountLimitsSnapshot,
  accountLimitsWindowKey,
} from "@t3tools/contracts/accountLimits";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { UsageLimitReading } from "@t3tools/contracts/usageAllocation";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

interface ReadingRow {
  readonly subscription: string;
  readonly label: string;
  readonly provider_instance_id: string | null;
  readonly window_key: string;
  readonly window_minutes: number | null;
  readonly used_percent: number;
  readonly resets_at: string;
  readonly observed_at: string;
}

const toReading = (row: ReadingRow): UsageLimitReading => ({
  subscription: row.subscription,
  label: row.label,
  providerInstanceId:
    row.provider_instance_id === null ? null : ProviderInstanceId.make(row.provider_instance_id),
  window: row.window_key,
  windowMinutes: row.window_minutes,
  usedPercent: row.used_percent,
  resetsAt: row.resets_at,
  observedAt: row.observed_at,
});

/** Providers move a reset time by seconds between readings, which is not a new window. */
const RESET_JITTER_MS = 60 * 60 * 1000;

/** Writes the windows that changed since their last stored reading. A failure is only logged. */
export const makeRecordLimitReadings = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const last = new Map<string, { readonly usedPercent: number; readonly resetsAtMs: number }>();
  return (snapshots: Iterable<AccountLimitsSnapshot>): Effect.Effect<void> =>
    Effect.gen(function* () {
      for (const { subscription, reader, observation } of snapshots) {
        for (const window of observation?.windows ?? []) {
          const resetsAtMs = Date.parse(window.resetsAt ?? "");
          if (window.resetsAt === null || !Number.isFinite(resetsAtMs)) continue;
          const windowKey = accountLimitsWindowKey(window);
          const key = `${subscription.key}\0${windowKey}`;
          const held = last.get(key);
          if (
            held !== undefined &&
            held.usedPercent === window.usedPercent &&
            Math.abs(held.resetsAtMs - resetsAtMs) < RESET_JITTER_MS
          ) {
            continue;
          }
          yield* sql`
            INSERT OR IGNORE INTO mesura_usage_limit_readings
              (subscription, label, provider_instance_id, window_key, window_minutes,
               used_percent, resets_at, observed_at)
            VALUES (${subscription.key}, ${subscription.label},
              ${reader?.providerInstanceId ?? null}, ${windowKey}, ${window.windowMinutes},
              ${window.usedPercent}, ${window.resetsAt},
              ${window.observedAt ?? observation!.observedAt})
          `;
          last.set(key, { usedPercent: window.usedPercent, resetsAtMs });
        }
      }
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not store an account-limits reading.", { cause }),
      ),
    );
});

export const makeLimitReadingQueries = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  /** Every reading of a window of a day or longer that was open between the two instants. */
  const readLimitReadings = Effect.fn("usageAllocation.readLimitReadings")(function* (
    fromMs: number,
    toMs: number,
  ) {
    const rows = yield* sql<ReadingRow>`
      SELECT * FROM mesura_usage_limit_readings
      WHERE window_minutes >= 1440
        AND unixepoch(resets_at) * 1000 > ${fromMs}
        AND (unixepoch(resets_at) - window_minutes * 60) * 1000 < ${toMs}
      ORDER BY observed_at
    `;
    return rows.map(toReading);
  });
  /**
   * Which sign-in a provider instance used at an instant. An instance can change accounts, so each
   * reading names it from then on, and the first one names it for the time before.
   */
  const readSignIns = sql<ReadingRow>`
    SELECT * FROM (
      SELECT *, LAG(subscription) OVER (
        PARTITION BY provider_instance_id ORDER BY observed_at
      ) AS previous
      FROM mesura_usage_limit_readings WHERE provider_instance_id IS NOT NULL
    ) WHERE previous IS NOT subscription ORDER BY observed_at
  `.pipe(
    Effect.map((rows) => {
      const changes = new Map<string, ReadingRow[]>();
      for (const row of rows) {
        const instance = row.provider_instance_id!;
        changes.set(instance, [...(changes.get(instance) ?? []), row]);
      }
      return (instance: string, atMs: number) => {
        const known = changes.get(instance);
        return known?.findLast((row) => Date.parse(row.observed_at) <= atMs) ?? known?.[0];
      };
    }),
  );
  return { readLimitReadings, readSignIns } as const;
});
