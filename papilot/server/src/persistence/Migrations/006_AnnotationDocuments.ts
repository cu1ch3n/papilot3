import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Notes saved without a document belong to their paper's root, so every query can match exactly.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    UPDATE annotations
    SET document = (
      SELECT main FROM paper_projects WHERE paper_projects.project_id = annotations.project_id
    )
    WHERE document IS NULL
  `;
});
