import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const existing = yield* sql`
    SELECT 1 FROM pragma_table_info('peer_environment_links') WHERE name = 'metadata_json'
  `;
  // What the peer last said of its machine (`PeerLinkMetadata`), refreshed as the link is used.
  if (existing.length === 0) {
    yield* sql`ALTER TABLE peer_environment_links ADD COLUMN metadata_json TEXT`;
  }
});
