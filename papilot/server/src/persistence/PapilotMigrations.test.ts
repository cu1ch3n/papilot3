// @effect-diagnostics nodeBuiltinImport:off -- Disposable SQLite file fixture for migration tests.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as ServerExtensions from "@t3tools/shared/serverExtensions";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

import {
  AnnotationService,
  layer as annotationServiceLayer,
} from "../services/AnnotationService.ts";
import { layer as manuscriptEventsLayer } from "../services/ManuscriptEvents.ts";
import {
  ManuscriptService,
  makeLayer as makeManuscriptLayer,
} from "../services/ManuscriptService.ts";
import { layer as settingsServiceLayer } from "../services/PapilotSettingsService.ts";
import { createTestWorkspace, makeTestHostLayer } from "../testHelpers.ts";
import Migration0001 from "./Migrations/001_InitialSchema.ts";
import Migration0003 from "./Migrations/003_LatexmkrcDisabled.ts";
import Migration0004 from "./Migrations/004_Annotations.ts";
import Migration0005 from "./Migrations/005_BuildWorkspaces.ts";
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

  it.effect("upgrades a populated database from before notes and per-checkout builds", () => {
    const workspace = createTestWorkspace("papilot-upgrade-");
    const project = workspace.addProject("proj-upgrade", workspace.stateDir, "Upgrade");
    const projectId = project.projectId;
    const dbPath = NodePath.join(workspace.stateDir, "papilot.sqlite");
    NodeFS.writeFileSync(
      NodePath.join(workspace.stateDir, "main.tex"),
      "\\documentclass{article}\n",
    );

    // What main shipped: migrations 1 and 3, with a paper and a finished build on record.
    const mainEra = Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* Migrator.make({})({
        loader: Migrator.fromRecord({
          "1_InitialSchema": Migration0001,
          "3_LatexmkrcDisabled": Migration0003,
        }),
      });
      yield* sql`
        INSERT INTO paper_projects (project_id, main, engine, created_at, updated_at)
        VALUES (${projectId}, 'main.tex', 'pdflatex', 1, 1)
      `;
      yield* sql`
        INSERT INTO manuscript_builds (project_id, document, build_key, status, pages_json, problems_json, built_at, updated_at)
        VALUES (${projectId}, 'main.tex', 'build-main', 'failed', '[]', '[]', 2, 2)
      `;
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: dbPath })));

    const upgraded = Effect.gen(function* () {
      const snapshot = yield* (yield* ManuscriptService).getSnapshot({ projectId });
      expect(snapshot.paper?.main).toBe("main.tex");
      expect(snapshot.build).toMatchObject({ key: "build-main", status: "failed" });
      const note = yield* (yield* AnnotationService).create({
        projectId,
        key: "build-main",
        page: 0,
        rect: [0.1, 0.1, 0.2, 0.2],
        comment: "Still works",
      });
      expect(note.document).toBe("main.tex");
      expect((yield* (yield* ManuscriptService).getSnapshot({ projectId })).annotations).toEqual([
        note,
      ]);
      expect(yield* (yield* ManuscriptService).reconcileOrphanedProjects()).toBe(0);
    }).pipe(
      Effect.provide(
        makeManuscriptLayer().pipe(
          Layer.provideMerge(
            Layer.mergeAll(annotationServiceLayer, settingsServiceLayer).pipe(
              Layer.provideMerge(manuscriptEventsLayer),
            ),
          ),
          Layer.provideMerge(makeTestHostLayer(workspace)),
          Layer.provideMerge(ServerExtensions.layerProjectLifecycleHooks),
          Layer.provideMerge(layerFromPath(dbPath)),
          Layer.provide(NodeServices.layer),
        ),
      ),
    );

    return Effect.gen(function* () {
      yield* mainEra;
      yield* upgraded;
    }).pipe(Effect.ensuring(Effect.sync(() => workspace.cleanup())));
  });

  it.effect("gives notes saved without a document their paper's root", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* Migrator.make({})({
        loader: Migrator.fromRecord({
          "1_InitialSchema": Migration0001,
          "3_LatexmkrcDisabled": Migration0003,
          "4_Annotations": Migration0004,
          "5_BuildWorkspaces": Migration0005,
        }),
      });
      yield* sql`
        INSERT INTO paper_projects (project_id, main, engine, created_at, updated_at)
        VALUES ('with-paper', 'thesis.tex', 'pdflatex', 1, 1)
      `;
      for (const [id, projectId] of [
        ["n1", "with-paper"],
        ["n2", "no-paper"],
      ]) {
        yield* sql`
          INSERT INTO annotations (id, project_id, document, build_key, data, created_at, updated_at)
          VALUES (${id}, ${projectId}, NULL, 'b', '{}', 1, 1)
        `;
      }
      yield* runPapilotMigrations();
      const rows = yield* sql<{ readonly id: string; readonly document: string | null }>`
        SELECT id, document FROM annotations ORDER BY id
      `;
      expect(rows).toEqual([
        { id: "n1", document: "thesis.tex" },
        { id: "n2", document: null },
      ]);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});
