import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // Worktrees this environment made for a linked environment's delegated child. A row is
  // reserved before any disk change, so a retry with the same launch key replays
  // `launch_result_json` and a restart finds every worktree it must finish or clean up.
  yield* sql`
    CREATE TABLE IF NOT EXISTS delegated_ephemeral_checkouts (
      id TEXT PRIMARY KEY,
      caller_session_id TEXT NOT NULL,
      launch_key TEXT NOT NULL,
      project_id TEXT NOT NULL,
      repo_root TEXT NOT NULL,
      worktree_path TEXT NOT NULL,
      git_dir_name TEXT,
      mode TEXT NOT NULL,
      thread_id TEXT,
      run_id TEXT,
      launch_result_json TEXT,
      status TEXT NOT NULL,
      sealed_at TEXT,
      settled_at TEXT,
      cleaned_at TEXT,
      last_error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE UNIQUE INDEX IF NOT EXISTS delegated_ephemeral_checkouts_launch
    ON delegated_ephemeral_checkouts (caller_session_id, launch_key)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS delegated_ephemeral_checkouts_thread
    ON delegated_ephemeral_checkouts (thread_id)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS delegated_ephemeral_checkouts_status
    ON delegated_ephemeral_checkouts (status)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS delegated_ephemeral_checkouts_worktree
    ON delegated_ephemeral_checkouts (worktree_path)
  `;
});
