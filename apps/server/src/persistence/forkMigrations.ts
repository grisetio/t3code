import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

/**
 * This fork's own schema changes. They have their own ledger, so upstream keeps numbering
 * `effect_sql_migrations` and neither side can take the other's next id.
 */
export const FORK_MIGRATIONS_TABLE = "t3_fork_migrations";

const forkMigrationEntries = [
  {
    id: 1,
    name: "PeerLinkMetadata",
    load: () => import("./ForkMigrations/001_PeerLinkMetadata.ts"),
  },
  {
    id: 2,
    name: "DelegatedEphemeralCheckouts",
    load: () => import("./ForkMigrations/002_DelegatedEphemeralCheckouts.ts"),
  },
  {
    id: 3,
    name: "ToolOutputBlobsAndCausationIndex",
    // Builds indexes over every event and turn item.
    long: true,
    load: () => import("./ForkMigrations/003_ToolOutputBlobsAndCausationIndex.ts"),
  },
  {
    id: 4,
    name: "ArbiterAdmissionState",
    load: () => import("./ForkMigrations/004_ArbiterAdmissionState.ts"),
  },
] as const satisfies ReadonlyArray<{
  readonly id: number;
  readonly name: string;
  readonly long?: true;
  readonly load: () => Promise<unknown>;
}>;

export const forkMigrationManifest = forkMigrationEntries.map(
  ({ id, name }) => [id, name] as const,
);

type MigrationRow = { readonly id: number; readonly name: string };
export type ForkMigrationStep = MigrationRow & { readonly long: boolean };

const steps: ReadonlyArray<ForkMigrationStep> = forkMigrationEntries.map((entry) => ({
  id: entry.id,
  name: entry.name,
  long: "long" in entry,
}));

// Fork builds before this ledger recorded their migrations as upstream's 136 to 139, on top of
// upstream's 135. Upstream has since used those ids for its own migrations.
const LEGACY_BASE = { id: 135, name: "ScheduledTaskGateScript" };
export const isPastLegacyForkBase = (throughId: number) => throughId > LEGACY_BASE.id;
const isLegacyRow = ({ id, name }: MigrationRow) =>
  steps.some((step) => step.id + LEGACY_BASE.id === id && step.name === name);

/**
 * Splits both recorded ledgers into upstream's history, the fork rows still recorded in upstream's
 * ledger, and the fork steps left to run. Anything this build did not write is a reason to refuse.
 */
export function checkForkMigrationHistory(
  recorded: ReadonlyArray<MigrationRow>,
  forkRecorded: ReadonlyArray<MigrationRow>,
):
  | { readonly reason: string }
  | {
      readonly reason?: undefined;
      readonly upstream: ReadonlyArray<MigrationRow>;
      readonly legacy: ReadonlyArray<MigrationRow>;
      readonly pending: ReadonlyArray<ForkMigrationStep>;
    } {
  const unexpected = forkRecorded.find(
    ({ id, name }, index) => steps[index]?.id !== id || steps[index].name !== name,
  );
  if (unexpected) {
    const known = steps.some(({ id, name }) => id === unexpected.id && name === unexpected.name);
    return {
      reason: known
        ? `This database's fork migration history skips a step before ${unexpected.id}_${unexpected.name}. Start the build that wrote it, or restore a backup.`
        : `This T3 Code build does not support fork database migration ${unexpected.id}_${unexpected.name}. Its latest fork migration is ${steps.length}. Start the build that wrote the database or update to a release that includes this migration.`,
    };
  }

  const legacy = recorded.filter(isLegacyRow);
  const hasBase = recorded.some(
    ({ id, name }) => id === LEGACY_BASE.id && name === LEGACY_BASE.name,
  );
  if (legacy.length === 0) {
    // Fork steps run only once upstream's have, so a fork ledger without them is not ours.
    return forkRecorded.length > 0 && !hasBase
      ? {
          reason: `This database records fork migrations without ${LEGACY_BASE.id}_${LEGACY_BASE.name}, which they need. Start the build that wrote it, or restore a backup.`,
        }
      : { upstream: recorded, legacy, pending: steps.slice(forkRecorded.length) };
  }

  const upstream = recorded.filter((row) => !isLegacyRow(row));
  const isPrefix = legacy.every(({ id }, index) => id === LEGACY_BASE.id + index + 1);
  const mixed = upstream.some(({ id }) => id > LEGACY_BASE.id);
  if (!isPrefix || !hasBase || mixed || forkRecorded.length > 0) {
    return {
      reason: `This database's migration history mixes fork migrations (${legacy.map(({ id, name }) => `${id}_${name}`).join(", ")}) with others this build cannot separate. Start the build that wrote it, or report this migration history so an upgrade path can be added.`,
    };
  }
  return { upstream, legacy, pending: steps.slice(legacy.length) };
}

const run = Migrator.make({});

/** Records and applies one fork step in its own transaction. */
export const runForkMigration = (id: number) =>
  run({
    table: FORK_MIGRATIONS_TABLE,
    loader: Effect.succeed(
      forkMigrationEntries
        .filter((entry) => entry.id <= id)
        .map((entry) => [entry.id, entry.name, Effect.promise(entry.load)] as const),
    ),
  });

/**
 * Moves fork rows out of upstream's ledger, so its own 136 to 139 can run. `check` validates both
 * ledgers again under the write lock: another process may have moved them first.
 */
export const reconcileLegacyForkMigrations = Effect.fn("reconcileLegacyForkMigrations")(function* <
  E,
  R,
>(check: Effect.Effect<{ readonly forkLegacy: ReadonlyArray<MigrationRow> }, E, R>) {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql.withTransaction(
    Effect.gen(function* (): Effect.fn.Return<
      ReadonlyArray<MigrationRow>,
      E | Migrator.MigrationError | SqlError.SqlError,
      R | SqlClient.SqlClient
    > {
      const { forkLegacy } = yield* check;
      if (forkLegacy.length === 0) return [];
      // Creates the ledger the later steps use, without running any of them.
      yield* run({ table: FORK_MIGRATIONS_TABLE, loader: Effect.succeed([]) });
      for (const { id, name } of forkLegacy) {
        yield* sql`
          INSERT INTO ${sql(FORK_MIGRATIONS_TABLE)} (migration_id, name, created_at)
          SELECT migration_id - ${LEGACY_BASE.id}, name, created_at FROM effect_sql_migrations
          WHERE migration_id = ${id} AND name = ${name}
        `;
        yield* sql`
          DELETE FROM effect_sql_migrations WHERE migration_id = ${id} AND name = ${name}
        `;
      }
      return forkLegacy;
    }),
  );
});
