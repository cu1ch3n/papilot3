import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS paper_projects (
      project_id TEXT PRIMARY KEY,
      main TEXT NOT NULL,
      engine TEXT NOT NULL,
      source_dir TEXT NOT NULL DEFAULT '',
      halt_on_error INTEGER NOT NULL DEFAULT 0,
      latexmkrc TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS manuscript_builds (
      project_id TEXT NOT NULL,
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
      PRIMARY KEY (project_id, document)
    )
  `;
});
