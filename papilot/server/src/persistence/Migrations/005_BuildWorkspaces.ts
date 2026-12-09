import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// A thread worktree compiles its own checkout, so builds are keyed by workspace as well as
// document. The empty workspace is the project root. SQLite cannot change a primary key in
// place, so the table is rebuilt.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE manuscript_builds_next (
      project_id TEXT NOT NULL,
      workspace TEXT NOT NULL DEFAULT '',
      document TEXT NOT NULL,
      build_key TEXT NOT NULL,
      status TEXT NOT NULL,
      pdf_path TEXT,
      synctex_path TEXT,
      log_path TEXT,
      pages_json TEXT,
      problems_json TEXT,
      error TEXT,
      failure_id TEXT,
      built_at INTEGER,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (project_id, workspace, document)
    )
  `;
  yield* sql`
    INSERT INTO manuscript_builds_next (
      project_id, workspace, document, build_key, status, pdf_path, synctex_path, log_path,
      pages_json, problems_json, error, failure_id, built_at, updated_at
    )
    SELECT project_id, '', document, build_key, status, pdf_path, synctex_path, log_path,
      pages_json, problems_json, error, failure_id, built_at, updated_at
    FROM manuscript_builds
  `;
  yield* sql`DROP TABLE manuscript_builds`;
  yield* sql`ALTER TABLE manuscript_builds_next RENAME TO manuscript_builds`;
  yield* sql`CREATE INDEX idx_manuscript_builds_key ON manuscript_builds(project_id, build_key)`;
});
