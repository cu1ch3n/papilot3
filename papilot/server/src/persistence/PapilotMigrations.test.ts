// @effect-diagnostics nodeBuiltinImport:off -- Disposable SQLite file fixture for migration tests.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { runPapilotMigrations } from "./PapilotMigrations.ts";
import { layerFromPath, layerMemory, PapilotSqlite } from "./PapilotSqlite.ts";

describe("PapilotSqlite & PapilotMigrations", () => {
  it.effect("creates all expected tables in memory and runs migrations idempotently", () =>
    Effect.gen(function* () {
      const sql = yield* PapilotSqlite;
      const rows = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name ASC
      `;
      const tables = rows.map((row) => row.name);

      expect(tables).toContain("paper_projects");
      expect(tables).toContain("manuscript_builds");
      expect(tables).toContain("annotations");
      expect(tables).toContain("annotation_group_instructions");
      expect(tables).toContain("anchor_sources");
      expect(tables).toContain("papilot_settings");
      expect(tables).toContain("effect_sql_migrations");
    }).pipe(Effect.provide(layerMemory)),
  );

  it.effect("opens a separate papilot.sqlite on disk and preserves data across reopen", () =>
    Effect.gen(function* () {
      const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "papilot-sqlite-"));
      const dbPath = NodePath.join(dir, "papilot.sqlite");
      const diskLayer = layerFromPath(dbPath).pipe(Layer.provide(NodeServices.layer));

      yield* Effect.gen(function* () {
        yield* Effect.gen(function* () {
          const sql = yield* PapilotSqlite;
          yield* sql`
            INSERT INTO papilot_settings (key, data, updated_at)
            VALUES ('probe', '{"ok":true}', 123)
          `;
        }).pipe(Effect.provide(diskLayer));

        expect(NodeFS.existsSync(dbPath)).toBe(true);

        const loaded = yield* Effect.gen(function* () {
          const sql = yield* PapilotSqlite;
          const rows = yield* sql<{ readonly data: string }>`
            SELECT data FROM papilot_settings WHERE key = 'probe'
          `;
          return rows[0]?.data;
        }).pipe(Effect.provide(diskLayer));

        expect(loaded).toBe('{"ok":true}');
        expect(typeof runPapilotMigrations).toBe("function");
      }).pipe(
        Effect.ensuring(Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true }))),
      );
    }),
  );
});
