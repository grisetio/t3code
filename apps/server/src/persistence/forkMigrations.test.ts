import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import type { DatabaseMigrationProgress as Progress } from "@t3tools/contracts/server";
import {
  DATABASE_MIGRATIONS_FINISHED_MESSAGE,
  DATABASE_MIGRATIONS_STARTED_MESSAGE,
  databaseMigrationProgress,
} from "@t3tools/shared/databaseMigrationLog";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";

import * as DatabaseMigrationProgress from "./DatabaseMigrationProgress.ts";
import PeerLinkMetadata from "./ForkMigrations/001_PeerLinkMetadata.ts";
import DelegatedEphemeralCheckouts from "./ForkMigrations/002_DelegatedEphemeralCheckouts.ts";
import ToolOutputBlobs from "./ForkMigrations/003_ToolOutputBlobsAndCausationIndex.ts";
import ArbiterAdmissionState from "./ForkMigrations/004_ArbiterAdmissionState.ts";
import { forkMigrationManifest, reconcileLegacyForkMigrations } from "./forkMigrations.ts";
import {
  BUILD_MIGRATION_HEAD,
  checkMigrationHistory,
  checkMigrations,
  migrationManifest,
  runMigrations,
} from "./Migrations.ts";

const memory = Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }));
const MOVED_AT = "2026-12-20 10:00:00";
const upstreamAfterLegacy = migrationManifest.filter(([id]) => id > 135);

const ledger = Effect.fn(function* (table: string) {
  const sql = yield* SqlClient.SqlClient;
  const exists = yield* sql`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ${table}`;
  if (exists.length === 0) return undefined;
  const rows = yield* sql<{ readonly id: number; readonly name: string }>`
    SELECT migration_id AS id, name FROM ${sql(table)} ORDER BY migration_id`;
  return rows.map(({ id, name }) => [id, name] as const);
});
const ledgers = Effect.all({
  upstream: ledger("effect_sql_migrations"),
  fork: ledger("t3_fork_migrations"),
});

// Each legacy fork migration with a row only it can hold.
const legacySteps = [
  [
    PeerLinkMetadata,
    (sql: SqlClient.SqlClient) => sql`INSERT INTO peer_environment_links
      (environment_id, secret_name, label, urls_json, access, linked_at, expires_at, metadata_json)
      VALUES ('box', 'secret', 'Box', '[]', 'auto', '2026-08-01', '2027-08-01', '{"kept":true}')`,
    (sql: SqlClient.SqlClient) => sql`SELECT metadata_json FROM peer_environment_links`,
  ],
  [
    DelegatedEphemeralCheckouts,
    (sql: SqlClient.SqlClient) => sql`INSERT INTO delegated_ephemeral_checkouts
      (id, caller_session_id, launch_key, project_id, repo_root, worktree_path, mode, status,
        created_at, updated_at)
      VALUES ('checkout', 'session', 'launch', 'project', '/repo', '/worktree', 'head', 'running',
        '2026-08-01', '2026-08-01')`,
    (sql: SqlClient.SqlClient) => sql`SELECT * FROM delegated_ephemeral_checkouts`,
  ],
  [
    ToolOutputBlobs,
    (sql: SqlClient.SqlClient) =>
      Effect.andThen(
        sql`INSERT INTO orchestration_v2_content_blobs VALUES ('sha', 5, 5, X'0102', '2026-08-01')`,
        sql`INSERT INTO orchestration_v2_projection_turn_items
          (turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json,
            output_blob_sha256)
          VALUES ('item', 'thread', 'run', 1, 'command_execution', 'completed', '2026-08-01', '{}',
            'sha')`,
      ),
    (sql: SqlClient.SqlClient) => sql`
      SELECT blob.*, item.turn_item_id FROM orchestration_v2_content_blobs blob
      JOIN orchestration_v2_projection_turn_items item ON item.output_blob_sha256 = blob.sha256`,
  ],
  [
    ArbiterAdmissionState,
    (sql: SqlClient.SqlClient) => sql`UPDATE arbiter_admission_state
      SET generation = 7, state = 'closed', source = 'arbiter'`,
    (sql: SqlClient.SqlClient) => sql`SELECT * FROM arbiter_admission_state`,
  ],
] as const;

const readSeeded = (sql: SqlClient.SqlClient, count: number) =>
  Effect.forEach(legacySteps.slice(0, count), ([, , read]) => read(sql));

/** A database the fork's builds left at upstream 135 plus `count` migrations of their own. */
const makeLegacyDatabase = Effect.fn(function* (count: number) {
  const sql = yield* SqlClient.SqlClient;
  yield* runMigrations({ toMigrationInclusive: 135 });
  for (const [index, [migrate, seed]] of legacySteps.slice(0, count).entries()) {
    yield* migrate;
    yield* seed(sql);
    const [id, name] = forkMigrationManifest[index]!;
    yield* sql`INSERT INTO effect_sql_migrations (migration_id, name, created_at)
      VALUES (${135 + id}, ${name}, ${MOVED_AT})`;
  }
  const seeded = yield* readSeeded(sql, count);
  assert.isTrue(seeded.every((rows) => rows.length === 1));
  return seeded;
});

/** Runs `effect` as a server start does, with its log as the desktop would read it. */
const observed = Effect.fn(function* <A, E, R>(effect: Effect.Effect<A, E, R>) {
  const current = yield* Ref.make<Progress | null>(null);
  const seen: Array<{ readonly line: string; readonly step: Progress | null }> = [];
  const logger = Logger.make((options) => {
    seen.push({ line: String(options.message), step: Ref.getUnsafe(current) });
  });
  const exit = yield* effect.pipe(
    Effect.provideService(DatabaseMigrationProgress.DatabaseMigrationProgress, { current }),
    Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
    Effect.exit,
  );
  assert.isNull(yield* Ref.get(current));
  return { exit, seen, lines: seen.map(({ line }) => line) };
});

describe("fork migration ledger", () => {
  it.effect.each([0, 1, 2, 3, 4])(
    "upgrades a database with %i fork migrations in upstream's ledger",
    (count) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const seeded = yield* makeLegacyDatabase(count);

        const { exit, seen, lines } = yield* observed(runMigrations());

        // Fork steps stay out of the result, whose ids callers read as upstream's.
        assert.deepStrictEqual(exit, Exit.succeed(upstreamAfterLegacy));
        assert.deepStrictEqual(yield* ledgers, {
          upstream: migrationManifest,
          fork: forkMigrationManifest,
        });
        assert.deepStrictEqual(yield* readSeeded(sql, count), seeded);
        const moved = yield* sql<{ readonly id: number }>`
          SELECT migration_id AS id FROM t3_fork_migrations WHERE created_at = ${MOVED_AT}`;
        assert.equal(moved.length, count);

        const forkLines = seen.filter(({ line }) => line.startsWith("Fork schema: "));
        assert.equal(forkLines.length, 4 - count);
        const total = upstreamAfterLegacy.length + 4 - count;
        for (const [index, { line, step }] of forkLines.entries()) {
          const id = count + index + 1;
          assert.deepStrictEqual(step, {
            current: upstreamAfterLegacy.length + index + 1,
            total,
            ...(id === 3 ? { long: true } : {}),
          });
          // The desktop reads the same step from the log.
          assert.deepStrictEqual(databaseMigrationProgress(line), step);
        }
        assert.equal(lines[0], DATABASE_MIGRATIONS_STARTED_MESSAGE);
        assert.equal(lines.at(-1), DATABASE_MIGRATIONS_FINISHED_MESSAGE);

        // query_only rejects BEGIN IMMEDIATE, so this also proves a rerun opens no transaction.
        yield* sql`PRAGMA query_only = ON`;
        assert.isFalse((yield* checkMigrations()).needsMigration);
        assert.deepStrictEqual(yield* runMigrations(), []);
      }).pipe(memory),
  );

  it.effect("applies its steps to schema that already has them", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      for (const [index, [migrate, seed, read]] of legacySteps.entries()) {
        yield* seed(sql);
        const before = yield* read(sql);
        yield* migrate;
        assert.deepStrictEqual(yield* read(sql), before, forkMigrationManifest[index]![1]);
      }
    }).pipe(memory),
  );

  it.effect("moves fork rows only for a partial target that needs their ids", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* makeLegacyDatabase(2);
      const before = yield* ledgers;

      // A read-only connection fails on any write or transaction.
      yield* sql`PRAGMA query_only = ON`;
      assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 135 }), []);
      assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 54 }), []);
      yield* sql`PRAGMA query_only = OFF`;
      assert.deepStrictEqual(yield* ledgers, before);

      yield* runMigrations({ toMigrationInclusive: 137 });
      assert.deepStrictEqual(yield* ledgers, {
        upstream: migrationManifest.filter(([id]) => id <= 137),
        fork: forkMigrationManifest.slice(0, 2),
      });
    }).pipe(memory),
  );

  it.effect("does not take moved fork rows for a V2 preview", () =>
    Effect.gen(function* () {
      yield* makeLegacyDatabase(4);
      const { latest, preview, needsMigration } = yield* checkMigrations();
      assert.deepStrictEqual(
        { latest, preview, needsMigration },
        {
          latest: 135,
          preview: false,
          needsMigration: true,
        },
      );
    }).pipe(memory),
  );

  it.effect("resumes after a stop between moving the rows and upgrading", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const seeded = yield* makeLegacyDatabase(3);
      assert.equal((yield* reconcileLegacyForkMigrations(checkMigrations())).length, 3);
      assert.deepStrictEqual(yield* ledgers, {
        upstream: migrationManifest.filter(([id]) => id <= 135),
        fork: forkMigrationManifest.slice(0, 3),
      });
      // Another process that checked before the move finds nothing left to move.
      assert.deepStrictEqual(yield* reconcileLegacyForkMigrations(checkMigrations()), []);

      assert.deepStrictEqual(yield* runMigrations(), upstreamAfterLegacy);
      assert.deepStrictEqual((yield* ledgers).fork, forkMigrationManifest);
      assert.deepStrictEqual(yield* readSeeded(sql, 3), seeded);
    }).pipe(memory),
  );

  it.effect("keeps finished fork steps and reports success only once all have run", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`CREATE VIEW arbiter_admission_state AS SELECT 1 AS id`;

      const failed = yield* observed(runMigrations());
      assert.isTrue(Exit.isFailure(failed.exit));
      assert.notInclude(failed.lines, DATABASE_MIGRATIONS_FINISHED_MESSAGE);
      assert.deepStrictEqual(yield* ledgers, {
        upstream: migrationManifest,
        fork: forkMigrationManifest.slice(0, 3),
      });

      yield* sql`DROP VIEW arbiter_admission_state`;
      const resumed = yield* observed(runMigrations());
      assert.deepStrictEqual(resumed.exit, Exit.succeed([]));
      assert.deepStrictEqual(resumed.lines, [
        DATABASE_MIGRATIONS_STARTED_MESSAGE,
        "Fork schema: Upgrading database (1 of 1)",
        DATABASE_MIGRATIONS_FINISHED_MESSAGE,
      ]);
      assert.deepStrictEqual((yield* ledgers).fork, forkMigrationManifest);
    }).pipe(memory),
  );

  const upstreamTo = (head: number) => migrationManifest.filter(([id]) => id <= head);
  const legacyRows = (...ids: ReadonlyArray<number>) =>
    ids.map((id) => [135 + id, forkMigrationManifest[id - 1]![1]] as const);
  const [first, second, third, fourth] = forkMigrationManifest as unknown as [
    readonly [number, string],
    readonly [number, string],
    readonly [number, string],
    readonly [number, string],
  ];
  const toRows = (rows: ReadonlyArray<readonly [number, string]>) =>
    rows.map(([id, name]) => ({ id, name }));

  it.effect.each([
    [
      "a newer fork step",
      upstreamTo(191),
      [first, second, third, fourth, [5, "Future"]],
      "5_Future",
    ],
    ["a gap in the fork ledger", upstreamTo(191), [first, third, fourth], "3_ToolOutputBlobs"],
    ["another name for a fork step", upstreamTo(191), [first, [2, "Other"]], "2_Other"],
    ["fork steps before upstream's 135", upstreamTo(134), [first], "135_ScheduledTaskGateScript"],
    ["legacy rows without 135", [...upstreamTo(134), ...legacyRows(1, 2)], [], "136_PeerLink"],
    ["legacy rows with a gap", [...upstreamTo(135), ...legacyRows(1, 3)], [], "138_ToolOutput"],
    ["legacy rows without the first", [...upstreamTo(135), ...legacyRows(2)], [], "137_Delegated"],
    [
      "legacy rows among upstream's",
      [...upstreamTo(136), ...legacyRows(2, 3)],
      [],
      "137_Delegated",
    ],
    [
      "legacy rows below a later upstream one",
      [...upstreamTo(135), ...legacyRows(1), migrationManifest.find(([id]) => id === 140)!],
      [],
      "136_PeerLink",
    ],
    [
      "legacy rows beside the fork ledger",
      [...upstreamTo(135), ...legacyRows(1)],
      [first],
      "136_PeerLink",
    ],
  ] as const)("refuses %s without touching the database", ([, upstream, fork, reported]) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const history = checkMigrationHistory(toRows(upstream), BUILD_MIGRATION_HEAD, toRows(fork));
      assert.include(history.reason, reported);

      for (const [table, rows] of [
        ["effect_sql_migrations", upstream],
        ["t3_fork_migrations", fork],
      ] as const) {
        yield* sql`CREATE TABLE ${sql(table)} (
          migration_id INTEGER PRIMARY KEY, name TEXT, created_at TEXT DEFAULT current_timestamp)`;
        for (const [id, name] of rows) {
          yield* sql`INSERT INTO ${sql(table)} (migration_id, name) VALUES (${id}, ${name})`;
        }
      }
      const before = yield* ledgers;
      const failure = yield* Effect.flip(runMigrations());
      assert.equal(failure._tag === "MigrationError" ? failure.kind : failure._tag, "BadState");
      assert.deepStrictEqual(yield* ledgers, before);
      const tables = yield* sql`SELECT name FROM sqlite_master WHERE type = 'table'`;
      assert.equal(tables.length, 2);
    }).pipe(memory),
  );

  it.effect("registers every fork migration file", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const files = yield* fs.readDirectory(path.join(import.meta.dirname, "ForkMigrations"));
      assert.deepStrictEqual(
        files.toSorted(),
        forkMigrationManifest.map(([id, name]) => `${String(id).padStart(3, "0")}_${name}.ts`),
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
