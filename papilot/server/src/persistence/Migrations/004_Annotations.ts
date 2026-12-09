import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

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
