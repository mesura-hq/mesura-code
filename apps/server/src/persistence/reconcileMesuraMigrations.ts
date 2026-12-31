import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import PullRequestFilesViewed from "./Migrations/053_PullRequestFilesViewed.ts";
import ProjectionThreadsAutoSettleDisabledAt from "./Migrations/054_ProjectionThreadsAutoSettleDisabledAt.ts";

/**
 * Mesura: fork builds recorded migrations under ids upstream later took, and the migrator skips
 * ids at or below the latest recorded one. Run upstream's idempotent migration for that id and
 * rename the row. Fork schema stays: icon discovery's column, the voice prototype's tables.
 */
const FORK_LEDGER_ROWS = [
  {
    id: 53,
    forkName: "ProjectionProjectIconDiscovery",
    name: "PullRequestFilesViewed",
    migration: PullRequestFilesViewed,
  },
  {
    id: 53,
    forkName: "ProjectionVoiceCalls",
    name: "PullRequestFilesViewed",
    migration: PullRequestFilesViewed,
  },
  {
    id: 54,
    forkName: "ProjectionVoiceBatches",
    name: "ProjectionThreadsAutoSettleDisabledAt",
    migration: ProjectionThreadsAutoSettleDisabledAt,
  },
] as const;

type MigrationRow = { readonly id: number; readonly name: string };

const forkLedgerRow = (row: MigrationRow) =>
  FORK_LEDGER_ROWS.find((fork) => fork.id === row.id && fork.forkName === row.name);

/**
 * The history as `reconcileMesuraMigrations` leaves it, for checks that run before the repair.
 * A history without a fork row comes back as the same array.
 */
export function reconciledMesuraHistory(
  history: ReadonlyArray<MigrationRow>,
): ReadonlyArray<MigrationRow> {
  if (!history.some(forkLedgerRow)) return history;
  return history.map((row) => ({ id: row.id, name: forkLedgerRow(row)?.name ?? row.name }));
}

const readForkLedgerRows = Effect.fn("readForkLedgerRows")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const tables = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'
  `;
  if (tables.length === 0) return [];
  const history = yield* sql<MigrationRow>`
    SELECT migration_id AS id, name FROM effect_sql_migrations ORDER BY migration_id
  `;
  return history.flatMap((row) => forkLedgerRow(row) ?? []);
});

/** Read-only, so `runMigrations` takes the write lock only when a fork row needs its repair. */
export const hasMesuraLedgerRows = Effect.fn("hasMesuraLedgerRows")(function* () {
  return (yield* readForkLedgerRows()).length > 0;
});

export const reconcileMesuraMigrations = Effect.fn("reconcileMesuraMigrations")(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const repaired: Array<readonly [number, string]> = [];
      for (const row of yield* readForkLedgerRows()) {
        yield* row.migration;
        yield* sql`
          UPDATE effect_sql_migrations SET name = ${row.name}
          WHERE migration_id = ${row.id} AND name = ${row.forkName}
        `;
        repaired.push([row.id, row.name] as const);
      }
      return repaired;
    }),
  );
});
