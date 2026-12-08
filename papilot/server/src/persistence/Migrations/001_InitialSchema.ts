import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE IF NOT EXISTS paper_projects (
      project_id TEXT PRIMARY KEY,
      main TEXT NOT NULL,
      engine TEXT NOT NULL,
      compiler TEXT NOT NULL DEFAULT 'latexmk',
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
      tree_hash TEXT,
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

  yield* sql`
    CREATE TABLE IF NOT EXISTS annotations (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      document TEXT,
      build_key TEXT NOT NULL,
      data TEXT NOT NULL,
      thread_id TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      deleted_at INTEGER,
      deleted_batch TEXT
    )
  `;

  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_annotations_project_deleted
      ON annotations(project_id, deleted_at, created_at)
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS annotation_group_instructions (
      project_id TEXT NOT NULL,
      color_group TEXT NOT NULL,
      instruction TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (project_id, color_group)
    )
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS anchor_sources (
      project_id TEXT NOT NULL,
      revision TEXT NOT NULL,
      text TEXT NOT NULL,
      PRIMARY KEY (project_id, revision)
    )
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS papilot_settings (
      key TEXT PRIMARY KEY,
      data TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `;
});
