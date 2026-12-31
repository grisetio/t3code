import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Existing rows keep output_blob_sha256 NULL and their output inline: compressing years of history
// here would hold startup for minutes, and every reader accepts both forms.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // In this database rather than beside it, so a row and its blob commit, back up, and VACUUM together.
  yield* sql`
    CREATE TABLE IF NOT EXISTS orchestration_v2_content_blobs (
      sha256 TEXT PRIMARY KEY,
      raw_bytes INTEGER NOT NULL,
      leaf_text_bytes INTEGER NOT NULL,
      zstd_blob BLOB NOT NULL,
      created_at TEXT NOT NULL
    )
  `;

  for (const table of ["orchestration_events", "orchestration_v2_projection_turn_items"]) {
    const existing = yield* sql`
      SELECT 1 FROM pragma_table_info(${table}) WHERE name = 'output_blob_sha256'
    `;
    if (existing.length === 0) {
      yield* sql`ALTER TABLE ${sql(table)} ADD COLUMN output_blob_sha256 TEXT`;
    }
  }

  // The blob sweep asks both tables whether anything still names a blob.
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_orchestration_events_output_blob_sha256
    ON orchestration_events(output_blob_sha256)
    WHERE output_blob_sha256 IS NOT NULL
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_orch_v2_proj_turn_items_output_blob_sha256
    ON orchestration_v2_projection_turn_items(output_blob_sha256)
    WHERE output_blob_sha256 IS NOT NULL
  `;

  // Replacing a streaming snapshot first checks that no event names it as its cause.
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_orchestration_events_causation_event_id
    ON orchestration_events(causation_event_id)
    WHERE causation_event_id IS NOT NULL
  `;
});
