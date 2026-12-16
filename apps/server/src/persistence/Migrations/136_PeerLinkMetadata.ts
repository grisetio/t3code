import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // What the peer last said of its machine (`PeerLinkMetadata`), refreshed as the link is used.
  yield* sql`ALTER TABLE peer_environment_links ADD COLUMN metadata_json TEXT`;
});
