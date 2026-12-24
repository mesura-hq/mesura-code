import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { AuthSessionId, EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  ClientFailuresListInput,
  type ClientFailureReport,
} from "@t3tools/contracts/clientFailures";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { runMigrations } from "../persistence/Migrations.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";

const dayMs = 24 * 60 * 60 * 1000;
const now = Date.parse("2026-12-06T12:00:00.000Z");
const isoAt = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));
const threadId = ThreadId.make("client-failure-storage-thread");
const report = {
  kind: "asset-url",
  reasonCode: "http-404",
  message: "Image unavailable",
  surface: "chat-image",
  environmentId: EnvironmentId.make("client-failure-owner"),
  threadId,
  firstSeenAt: isoAt(now),
  lastSeenAt: isoAt(now),
  count: 1,
} satisfies ClientFailureReport;

const identity = {
  sessionId: AuthSessionId.make("client-failure-storage-device"),
  clientLabel: "Paired browser",
  clientSurface: "web",
} as const;

const openLog = Effect.fn("ClientFailureLogTest.openLog")(function* () {
  const { ClientFailureLog, layer } = yield* Effect.promise(() => import("./ClientFailureLog.ts"));
  const context = yield* Layer.build(
    layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory), Layer.provide(NodeCrypto.layer)),
  );
  return {
    log: Context.get(context, ClientFailureLog),
    sql: Context.get(context, SqlClient.SqlClient),
  };
});

it.effect(
  "client failures fence AC3: storing prunes expired rows and caps current rows at 5000",
  () =>
    Effect.gen(function* () {
      const { log, sql } = yield* openLog();
      yield* TestClock.setTime(now - 7 * dayMs - 1);
      yield* log.record([{ ...report, resource: "expired.png" }], identity);
      yield* TestClock.setTime(now - 7 * dayMs);
      yield* log.record([{ ...report, resource: "cutoff.png" }], identity);
      yield* TestClock.setTime(now);
      yield* log.record([{ ...report, resource: "before-cap.png" }], identity);
      const afterAgePrune = yield* sql<{ resource: string }>`
        SELECT resource FROM mesura_client_failures ORDER BY recorded_at
      `;
      expect(afterAgePrune.map(({ resource }) => resource)).toEqual([
        "cutoff.png",
        "before-cap.png",
      ]);

      yield* sql`
        WITH RECURSIVE sequence(n) AS (
          SELECT 1 UNION ALL SELECT n + 1 FROM sequence WHERE n < 4999
        )
        INSERT INTO mesura_client_failures
          (id, recorded_at, environment_id, kind, reason_code, surface, message,
           first_seen_at, last_seen_at, count)
        SELECT 'seed-' || n, ${isoAt(now + 1)}, ${report.environmentId},
               ${report.kind}, ${report.reasonCode}, ${report.surface}, ${report.message},
               ${report.firstSeenAt}, ${report.lastSeenAt}, 1
        FROM sequence
      `;
      yield* TestClock.setTime(now + 2);
      yield* log.record([{ ...report, resource: "newest.png" }], identity);
      expect(
        yield* sql`
        SELECT count(*) AS total, count(CASE WHEN id LIKE 'seed-%' THEN 1 END) AS seeded
        FROM mesura_client_failures
      `,
      ).toEqual([{ total: 5000, seeded: 4999 }]);
      expect(
        yield* sql`
        SELECT resource FROM mesura_client_failures WHERE resource IS NOT NULL
      `,
      ).toEqual([{ resource: "newest.png" }]);
    }),
);

it.effect(
  "client failures fence AC4: listing intersects filters, sorts by recency and bounds rows",
  () =>
    Effect.gen(function* () {
      const { log } = yield* openLog();
      yield* TestClock.setTime(now - 1);
      yield* log.record([{ ...report, resource: "too-early.png" }], identity);
      for (let batch = 0; batch < 5; batch++) {
        yield* TestClock.setTime(now + batch);
        yield* log.record(
          Array.from({ length: batch === 0 ? 1 : 50 }, () => ({
            ...report,
            resource: `batch-${batch}.png`,
          })),
          identity,
        );
      }
      const filters = { threadId, kind: report.kind, since: isoAt(now) };
      const withCutoff = yield* log.list({ ...filters, limit: 200 });
      expect(withCutoff).toHaveLength(200);
      expect(withCutoff.map(({ resource }) => resource)).toEqual(
        [4, 3, 2, 1].flatMap((batch) => Array.from({ length: 50 }, () => `batch-${batch}.png`)),
      );

      yield* TestClock.setTime(now + 5);
      yield* log.record(
        [
          { ...report, kind: "media-load", resource: "wrong-kind.png" },
          {
            ...report,
            threadId: ThreadId.make("other-failure-thread"),
            resource: "wrong-thread.png",
          },
        ],
        identity,
      );
      const query = { ...filters, since: isoAt(now + 3) };
      const limited = yield* log.list({ ...query, limit: 200 });
      expect(limited.map(({ resource }) => resource)).toEqual(
        [4, 3].flatMap((batch) => Array.from({ length: 50 }, () => `batch-${batch}.png`)),
      );
      expect((yield* log.list(query)).map(({ resource }) => resource)).toEqual(
        Array.from({ length: 50 }, () => "batch-4.png"),
      );
    }),
);

it.effect(
  "client failures fence AC7: boot creates its missing fork table without a migration id",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      yield* sql`DROP TABLE IF EXISTS mesura_client_failures`;
      const ledger = sql`SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id`;
      const before = yield* ledger;

      yield* runMigrations();
      yield* runMigrations();
      const columns = yield* sql<{ name: string }>`
      SELECT name FROM pragma_table_info('mesura_client_failures')
    `;
      expect(columns.map(({ name }) => name)).toEqual(
        expect.arrayContaining([
          "id",
          "recorded_at",
          "session_id",
          "client_label",
          "client_surface",
          "environment_id",
          "thread_id",
          "kind",
          "reason_code",
          "surface",
          "message",
          "resource",
          "detail_json",
          "first_seen_at",
          "last_seen_at",
          "count",
        ]),
      );
      expect(yield* ledger).toEqual(before);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect("client failures guard: repeat boot preserves stored push subscriptions", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations();
    const endpoint = "https://push.example.test/client-failures-guard";
    yield* sql`
      INSERT INTO mesura_push_subscriptions
        (endpoint, p256dh, auth, label, preferences_json, created_at)
      VALUES
        (${endpoint}, 'public-key', 'auth-key', 'Paired phone', '{}', ${report.firstSeenAt})
    `;
    yield* runMigrations();
    expect(
      yield* sql`
      SELECT endpoint, label FROM mesura_push_subscriptions
    `,
    ).toEqual([{ endpoint, label: "Paired phone" }]);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

const storedRows = (sql: SqlClient.SqlClient) =>
  sql<{ resource: string | null; client_label: string | null; client_surface: string | null }>`
    SELECT resource, client_label, client_surface FROM mesura_client_failures ORDER BY resource
  `;

it.effect("client failures review P1-1: reports store on a database without client_surface", () =>
  Effect.gen(function* () {
    const { log, sql } = yield* openLog();
    // Databases whose migration 41 is site-local never gained the column.
    yield* sql`ALTER TABLE auth_sessions DROP COLUMN client_surface`;
    yield* sql`
      INSERT INTO auth_sessions (session_id, subject, scopes, method, client_label, issued_at, expires_at)
      VALUES (${identity.sessionId}, 'legacy-device', '[]', 'bearer-access-token', 'Legacy browser',
        ${isoAt(now)}, '2099-01-01T00:00:00.000Z')
    `;
    yield* TestClock.setTime(now);
    yield* log.recordForConnection([{ ...report, resource: "absent.png" }], {
      sessionId: identity.sessionId,
      clientSurface: null,
    });
    yield* log.recordForConnection([{ ...report, resource: "presented.png" }], {
      sessionId: identity.sessionId,
      clientSurface: "web",
    });
    expect(yield* storedRows(sql)).toEqual([
      { resource: "absent.png", client_label: "Legacy browser", client_surface: null },
      { resource: "presented.png", client_label: "Legacy browser", client_surface: "web" },
    ]);
  }),
);

it.effect("client failures review P1-3: the presented surface wins over the session row", () =>
  Effect.gen(function* () {
    const { log, sql } = yield* openLog();
    yield* sql`
      INSERT INTO auth_sessions
        (session_id, subject, scopes, method, client_label, client_surface, issued_at, expires_at)
      VALUES (${identity.sessionId}, 'paired-device', '[]', 'bearer-access-token', 'Paired phone',
        NULL, ${isoAt(now)}, '2099-01-01T00:00:00.000Z')
    `;
    yield* TestClock.setTime(now);
    yield* log.recordForConnection([{ ...report, resource: "phone.png" }], {
      sessionId: identity.sessionId,
      clientSurface: "web",
    });
    expect(yield* storedRows(sql)).toEqual([
      { resource: "phone.png", client_label: "Paired phone", client_surface: "web" },
    ]);
  }),
);

it.effect("client failures review P1-4: expired rows are unreadable while the log is idle", () =>
  Effect.gen(function* () {
    const { log } = yield* openLog();
    yield* TestClock.setTime(now);
    yield* log.record([{ ...report, resource: "aging.png" }], identity);
    expect((yield* log.list({})).map(({ resource }) => resource)).toEqual(["aging.png"]);

    yield* TestClock.setTime(now + 7 * dayMs + 1);
    expect(yield* log.list({})).toEqual([]);
    expect(yield* log.list({ since: isoAt(now - dayMs) })).toEqual([]);
  }),
);

it.effect("client failures review P2-1: invalid timestamps are rejected with a typed error", () =>
  Effect.gen(function* () {
    const { log, sql } = yield* openLog();
    yield* TestClock.setTime(now);
    for (const times of [
      { firstSeenAt: "yesterday" },
      { lastSeenAt: "2026-13-45T99:00:00.000Z" },
      { firstSeenAt: "2026-12-06" },
    ]) {
      const failure = yield* log
        .record([report, { ...report, ...times }], identity)
        .pipe(Effect.flip);
      expect(failure._tag).toBe("ClientFailureReportInvalidError");
    }
    expect(yield* sql`SELECT count(*) AS total FROM mesura_client_failures`).toEqual([
      { total: 0 },
    ]);

    const decodeList = Schema.decodeUnknownExit(ClientFailuresListInput);
    expect(Exit.isFailure(decodeList({ since: "not a time" }))).toBe(true);
    expect(Exit.isSuccess(decodeList({ since: "2026-12-06T12:00:00+02:00" }))).toBe(true);
  }),
);

it.effect("client failures review P2-2: unserializable detail fails with a typed error", () =>
  Effect.gen(function* () {
    const { log, sql } = yield* openLog();
    let deep: Record<string, unknown> = {};
    for (let depth = 0; depth < 200_000; depth++) deep = { deeper: deep };
    yield* TestClock.setTime(now);
    const failure = yield* log
      .record([report, { ...report, detail: deep }], identity)
      .pipe(Effect.flip);
    expect(failure._tag).toBe("ClientFailureReportInvalidError");
    expect(yield* sql`SELECT count(*) AS total FROM mesura_client_failures`).toEqual([
      { total: 0 },
    ]);

    yield* log.record([{ ...report, detail: { status: 404 } }], identity);
    expect(yield* sql`SELECT detail_json FROM mesura_client_failures`).toEqual([
      { detail_json: '{"status":404}' },
    ]);
  }),
);
