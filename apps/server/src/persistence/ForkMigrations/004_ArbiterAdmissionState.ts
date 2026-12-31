import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// The host arbiter's drain fence. It lives in this database so the transaction that starts a run
// can read it, and so a restart during a drain stays closed at the same generation.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS arbiter_admission_state (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      generation INTEGER NOT NULL DEFAULT 0,
      state TEXT NOT NULL CHECK (state IN ('open', 'closed')) DEFAULT 'open',
      source TEXT NOT NULL DEFAULT 'default',
      pending_reconcile INTEGER NOT NULL DEFAULT 0 CHECK (pending_reconcile IN (0, 1)),
      updated_at_unix_ms INTEGER NOT NULL DEFAULT 0
    )
  `;
  yield* sql`
    INSERT OR IGNORE INTO arbiter_admission_state (
      id,
      generation,
      state,
      source,
      pending_reconcile,
      updated_at_unix_ms
    )
    VALUES (1, 0, 'open', 'default', 0, 0)
  `;
});
