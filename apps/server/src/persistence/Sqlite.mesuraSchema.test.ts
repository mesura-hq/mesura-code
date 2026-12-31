// Upstream skips `migrate` when its migration ledger is current. The fork's tables have no
// migration id, so that start must still create them and repair old fork ledger rows.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerOwnership from "../serverOwnership.ts";
import { MESURA_SCHEMA_STATEMENTS } from "./mesuraSchema.ts";
import { BUILD_MIGRATION_HEAD, migrationManifest, runMigrations } from "./Migrations.ts";
import * as SqlitePersistence from "./Sqlite.ts";

const FORK_SCHEMA_OBJECTS = MESURA_SCHEMA_STATEMENTS.flatMap((statement) => {
  const name = /CREATE (?:UNIQUE )?(?:TABLE|INDEX) IF NOT EXISTS\s+(\w+)/u.exec(statement)?.[1];
  return name === undefined ? [] : [name];
}).toSorted();

const forkSchemaObjects = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly name: string }>`
    SELECT name FROM sqlite_schema WHERE name IN ${sql.in(FORK_SCHEMA_OBJECTS)} ORDER BY name
  `;
  return rows.map(({ name }) => name);
});

const recordedMigrations = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly migration_id: number; readonly name: string }>`
    SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id
  `;
  return rows.map((row) => [row.migration_id, row.name] as const);
});

const withRawDatabase = <A, E, R>(effect: Effect.Effect<A, E, R | SqlClient.SqlClient>) =>
  Effect.gen(function* () {
    const { dbPath } = yield* ServerConfig.ServerConfig;
    return yield* effect.pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));
  });

/** A database T3 Code left at this build's newest migration: a current ledger, no fork schema. */
const migrateAsUpstream = withRawDatabase(
  Effect.gen(function* () {
    yield* runMigrations({ toMigrationInclusive: BUILD_MIGRATION_HEAD });
    assert.deepEqual(yield* forkSchemaObjects, []);
    assert.deepEqual(yield* recordedMigrations, migrationManifest);
  }),
);

const assertForkDatabase = Effect.gen(function* () {
  assert.deepEqual(yield* forkSchemaObjects, FORK_SCHEMA_OBJECTS);
  assert.deepEqual(yield* recordedMigrations, migrationManifest);
  assert.isFalse(SqlitePersistence.lastSetup.migrated);
});

const layerHome = ServerConfig.layerTest(process.cwd(), { prefix: "mesura-sqlite-schema-" });

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))(
  "fork schema on a current migration ledger",
  (it) => {
    it.effect("the server creates the fork's tables", () =>
      Effect.gen(function* () {
        yield* migrateAsUpstream;
        yield* assertForkDatabase.pipe(Effect.provide(SqlitePersistence.layerConfig));
      }).pipe(Effect.provide(layerHome)),
    );

    it.effect("a CLI command creates them while a server owns the home", () =>
      Effect.gen(function* () {
        yield* migrateAsUpstream;
        const { serverRuntimeStatePath } = yield* ServerConfig.ServerConfig;
        // An empty home, so no boot service installed on this machine is read.
        const home = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
        yield* ServerOwnership.acquireServerOwnership(serverRuntimeStatePath).pipe(
          Effect.provide(ProcessRunner.layer),
          Effect.provideService(HostProcess.HomeDirectory, home),
          Effect.provideService(HostProcess.Environment, {}),
        );
        yield* assertForkDatabase.pipe(Effect.provide(SqlitePersistence.layerCliConfig));
      }).pipe(Effect.scoped, Effect.provide(layerHome)),
    );

    it.effect("the server renames the ledger rows an old fork build recorded", () =>
      Effect.gen(function* () {
        yield* migrateAsUpstream;
        yield* withRawDatabase(
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`UPDATE effect_sql_migrations SET name = 'ProjectionVoiceCalls' WHERE migration_id = 53`;
            yield* sql`UPDATE effect_sql_migrations SET name = 'ProjectionVoiceBatches' WHERE migration_id = 54`;
          }),
        );
        yield* assertForkDatabase.pipe(Effect.provide(SqlitePersistence.layerConfig));
      }).pipe(Effect.provide(layerHome)),
    );
  },
);
