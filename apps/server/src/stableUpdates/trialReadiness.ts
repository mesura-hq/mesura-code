import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import {
  hasPendingMigrations,
  migrationManifest,
  skippedV2Migrations,
} from "../persistence/Migrations.ts";

const REQUIRED_MIGRATION_HEAD = Math.max(...migrationManifest.map(([id]) => id));

export class StableTrialMigrationsIncompleteError extends Schema.TaggedError<StableTrialMigrationsIncompleteError>()(
  "StableTrialMigrationsIncompleteError",
  {
    dbPath: Schema.String,
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Stable update trial database ${this.dbPath} is not migration-ready: ${this.detail}`;
  }
}

/**
 * Verifies against the actual SQLite file that all build migrations completed before a stable
 * trial emits `prepared`. Effect's migrator turns ledger constraint errors into a `Locked` no-op.
 */
export const verifyStableTrialMigrations = Effect.fn(
  "stableUpdates.trialReadiness.verifyStableTrialMigrations",
)(function* (input: { readonly dbPath: string }) {
  const { dbPath } = input;
  const check = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const pending = yield* hasPendingMigrations();
    const tables = yield* sql`
      SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'
    `;
    if (tables.length === 0) {
      return yield* new StableTrialMigrationsIncompleteError({
        dbPath,
        detail: `effect_sql_migrations table is missing (required head ${REQUIRED_MIGRATION_HEAD}).`,
      });
    }
    const recorded = yield* sql<{
      readonly migration_id: number;
      readonly name: string;
    }>`SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id`;
    const latestRecordedId = Math.max(0, ...recorded.map((row) => row.migration_id));
    if (pending) {
      const previewRows = recorded.filter(
        (row) =>
          row.name === "OrchestrationV2" && (row.migration_id === 53 || row.migration_id === 54),
      ).length;
      const detail =
        previewRows > 0
          ? `unreconciled OrchestrationV2 preview migration rows remain (${previewRows}).`
          : `recorded migration head is ${latestRecordedId}, below required ${REQUIRED_MIGRATION_HEAD}.`;
      return yield* new StableTrialMigrationsIncompleteError({
        dbPath,
        detail,
      });
    }
    const skipped = skippedV2Migrations(
      recorded.map((row) => ({ id: row.migration_id, name: row.name })),
    );
    if (skipped.length > 0) {
      return yield* new StableTrialMigrationsIncompleteError({
        dbPath,
        detail: `required V2 migrations were skipped: ${skipped.join(", ")}.`,
      });
    }
  });

  yield* check.pipe(
    Effect.provide(NodeSqliteClient.layer({ filename: dbPath, readonly: true })),
    Effect.catchIf(
      (error) => error._tag !== "StableTrialMigrationsIncompleteError",
      (error) =>
        Effect.fail(
          new StableTrialMigrationsIncompleteError({
            dbPath,
            detail: `failed to verify SQLite migration state: ${error.message}`,
            cause: error,
          }),
        ),
    ),
  );
});
