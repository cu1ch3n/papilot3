import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`ALTER TABLE manuscript_builds ADD COLUMN config_hash TEXT`;
  yield* sql`ALTER TABLE manuscript_builds ADD COLUMN deps_json TEXT`;
});
