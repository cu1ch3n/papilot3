// @effect-diagnostics nodeBuiltinImport:off -- Disposable LaTeX fixtures for document service tests.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import type { ProjectId } from "@t3tools/contracts";
import * as ServerExtensions from "@t3tools/shared/serverExtensions";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";

import * as PapilotSqliteModule from "../persistence/PapilotSqlite.ts";
import { PapilotSqlite } from "../persistence/PapilotSqlite.ts";
import {
  createTestWorkspace,
  makePapilotTestLayer,
  makeTestHostLayer,
  writeDisposablePaper,
} from "../testHelpers.ts";
import { layer as annotationServiceLayer } from "./AnnotationService.ts";
import { layer as manuscriptEventsLayer } from "./ManuscriptEvents.ts";
import { ManuscriptService, layer as manuscriptServiceLayer } from "./ManuscriptService.ts";
import { PapilotSettingsService, layer as papilotSettingsLayer } from "./PapilotSettingsService.ts";

describe("ManuscriptService documents & project lifecycle hook", () => {
  it.effect(
    "auto-detects .tex root on project registration, ignores non-TeX projects, supports document switching & outline, and cleans up on project delete",
    () => {
      const workspace = createTestWorkspace("papilot-docs-service-");
      const paperDir = writeDisposablePaper(NodePath.join(workspace.stateDir, "paper"), {
        "main.tex": [
          "\\documentclass{article}",
          "\\begin{document}",
          "\\section{Introduction}",
          "\\input{sections/methods}",
          "\\end{document}",
          "",
        ].join("\n"),
        "sections/methods.tex": [
          "\\section{Methods}",
          "\\subsection{Dataset}",
          "Details.",
          "",
        ].join("\n"),
        "slides.tex": [
          "\\documentclass{beamer}",
          "\\begin{document}",
          "\\begin{frame}Talk\\end{frame}",
          "\\end{document}",
          "",
        ].join("\n"),
      });
      const nonTexDir = NodePath.join(workspace.stateDir, "plain-repo");
      NodeFS.mkdirSync(nonTexDir, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(nonTexDir, "README.md"), "# Plain repo\n");

      const paperProject = workspace.addProject("proj-tex", paperDir, "My Paper");
      const plainProject = workspace.addProject("proj-plain", nonTexDir, "Plain Repo");

      return Effect.gen(function* () {
        const hooks = yield* ServerExtensions.ProjectLifecycleHooks;
        const manuscripts = yield* ManuscriptService;

        yield* hooks.notifyProjectCreated(paperProject);
        yield* hooks.notifyProjectCreated(plainProject);

        const detected = yield* manuscripts.getPaper(paperProject.projectId);
        expect(detected).not.toBeNull();
        expect(detected?.main).toBe("main.tex");
        expect(detected?.engine).toBe("pdflatex");

        const ignored = yield* manuscripts.getPaper(plainProject.projectId);
        expect(ignored).toBeNull();

        const docs = yield* manuscripts.listDocuments(paperProject.projectId);
        expect(docs.document).toBe("main.tex");
        expect(docs.files.filter((file) => file.root).map((file) => file.path)).toEqual([
          "main.tex",
          "slides.tex",
        ]);

        const outline = yield* manuscripts.getOutline({ projectId: paperProject.projectId });
        expect(outline.document).toBe("main.tex");
        expect(outline.nodes.map((node) => node.title)).toEqual([
          "Introduction",
          "Methods",
          "Dataset",
        ]);

        const switched = yield* manuscripts.chooseDocument({
          projectId: paperProject.projectId,
          document: "slides.tex",
        });
        expect(switched.main).toBe("slides.tex");

        yield* hooks.notifyProjectDeleted(paperProject.projectId);
        expect(yield* manuscripts.getPaper(paperProject.projectId)).toBeNull();
      }).pipe(
        Effect.provide(makePapilotTestLayer(workspace)),
        Effect.ensuring(Effect.sync(() => workspace.cleanup())),
      );
    },
  );

  it.effect(
    "rejects absolute/symlink-escaping latexmkrc, blocks symlink escape in outline, and reconciles orphaned projects",
    () => {
      const workspace = createTestWorkspace("papilot-docs-sec-");
      const outsideDir = NodePath.join(workspace.stateDir, "outside");
      NodeFS.mkdirSync(outsideDir, { recursive: true });
      const outsideRc = NodePath.join(outsideDir, "evil.latexmkrc");
      const outsideTex = NodePath.join(outsideDir, "secret.tex");
      NodeFS.writeFileSync(outsideRc, "$pdf_mode = 1;\n");
      NodeFS.writeFileSync(outsideTex, "\\section{Leaked Secret}\n");

      const paperDir = writeDisposablePaper(NodePath.join(workspace.stateDir, "paper"), {
        "main.tex": [
          "\\documentclass{article}",
          "\\begin{document}",
          "\\section{Safe}",
          "\\input{evil}",
          "\\end{document}",
          "",
        ].join("\n"),
      });
      NodeFS.symlinkSync(outsideRc, NodePath.join(paperDir, "escape.rc"));
      NodeFS.symlinkSync(outsideTex, NodePath.join(paperDir, "evil.tex"));

      const project = workspace.addProject("proj-live", paperDir, "Live Paper");

      // Create an orphaned build directory on disk for a deleted project.
      const orphanId = "proj-orphan" as ProjectId;
      const orphanSeg = NodeCrypto.createHash("sha256").update(orphanId).digest("hex").slice(0, 24);
      const orphanBuildDir = NodePath.join(workspace.stateDir, "papilot", "builds", orphanSeg);
      NodeFS.mkdirSync(orphanBuildDir, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(orphanBuildDir, "stale.pdf"), "%PDF-1.4\n");

      return Effect.gen(function* () {
        const manuscripts = yield* ManuscriptService;
        const sql = yield* PapilotSqlite;

        // Item 1: Reject absolute and symlink-escaping latexmkrc paths.
        const absRc = yield* manuscripts
          .configurePaper({ projectId: project.projectId, latexmkrc: outsideRc })
          .pipe(Effect.result);
        expect(Result.isFailure(absRc)).toBe(true);
        if (Result.isFailure(absRc)) expect(absRc.failure.code).toBe("invalid_input");

        const symlinkRc = yield* manuscripts
          .configurePaper({ projectId: project.projectId, latexmkrc: "escape.rc" })
          .pipe(Effect.result);
        expect(Result.isFailure(symlinkRc)).toBe(true);
        if (Result.isFailure(symlinkRc)) expect(symlinkRc.failure.code).toBe("invalid_input");

        // Item 2: Outline refuses to read symlinked \input{evil} pointing outside workspace.
        const outline = yield* manuscripts.getOutline({ projectId: project.projectId });
        expect(outline.nodes.map((node) => node.title)).toEqual(["Safe"]);

        // Item 12: Orphaned DB rows & build directories are cleaned up by reconcileOrphanedProjects.
        yield* manuscripts.configurePaper({ projectId: project.projectId, main: "main.tex" });
        yield* sql`
          INSERT INTO paper_projects (project_id, main, engine, compiler, source_dir, halt_on_error, latexmkrc, created_at, updated_at)
          VALUES (${orphanId}, 'main.tex', 'pdflatex', 'latexmk', '', 0, NULL, 1, 1)
        `;
        yield* sql`
          INSERT INTO annotations (id, project_id, document, build_key, data, created_at, updated_at)
          VALUES ('orphan-note', ${orphanId}, 'main.tex', 'k', '{}', 1, 1)
        `;

        // Startup already cleaned the orphan dir; re-create it to prove reconcileOrphanedProjects removes both rows & dirs.
        NodeFS.mkdirSync(orphanBuildDir, { recursive: true });
        const cleaned = yield* manuscripts.reconcileOrphanedProjects();
        expect(cleaned).toBeGreaterThanOrEqual(2);
        expect(yield* manuscripts.getPaper(orphanId)).toBeNull();
        expect(yield* manuscripts.getPaper(project.projectId)).not.toBeNull();
        expect(NodeFS.existsSync(orphanBuildDir)).toBe(false);
      }).pipe(
        Effect.provide(makePapilotTestLayer(workspace)),
        Effect.ensuring(Effect.sync(() => workspace.cleanup())),
      );
    },
  );

  it.effect(
    "skips orphan deletion when project inventory fails, preserves explicit latexmkrc disablement, and surfaces directory delete errors",
    () => {
      const workspace = createTestWorkspace("papilot-docs-resilience-");
      const paperDir = writeDisposablePaper(NodePath.join(workspace.stateDir, "paper"), {
        "main.tex": "\\documentclass{article}\n\\begin{document}\nHi.\n\\end{document}\n",
        ".latexmkrc": "$pdf_mode = 1;\n",
      });
      const project = workspace.addProject("proj-keep", paperDir, "Keep Paper");
      const buildSeg = NodeCrypto.createHash("sha256")
        .update(project.projectId)
        .digest("hex")
        .slice(0, 24);
      const liveBuildDir = NodePath.join(workspace.stateDir, "papilot", "builds", buildSeg);
      NodeFS.mkdirSync(liveBuildDir, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(liveBuildDir, "keep.pdf"), "%PDF-1.4\n");

      let failRemove = false;
      let removeAttempts = 0;

      return Effect.gen(function* () {
        const manuscripts = yield* ManuscriptService;

        // Auto-detects .latexmkrc initially.
        const initial = yield* manuscripts.detectPaper(project.projectId);
        expect(initial.paper?.latexmkrc).toBe(".latexmkrc");

        // Item K: Explicitly disabling latexmkrc persists across unrelated config edits.
        const disabled = yield* manuscripts.configurePaper({
          projectId: project.projectId,
          latexmkrc: null,
        });
        expect(disabled.latexmkrc).toBeNull();
        const afterOtherEdit = yield* manuscripts.configurePaper({
          projectId: project.projectId,
          haltOnError: true,
        });
        expect(afterOtherEdit.haltOnError).toBe(true);
        expect(afterOtherEdit.latexmkrc).toBeNull();

        // Item A: Inventory failure must NOT delete any Papilot rows or build directories.
        workspace.listProjectsError.current = new Error("project inventory snapshot failed");
        const failedReconcile = yield* manuscripts.reconcileOrphanedProjects().pipe(Effect.result);
        expect(Result.isFailure(failedReconcile)).toBe(true);
        if (Result.isFailure(failedReconcile)) {
          expect(failedReconcile.failure.code).toBe("unavailable");
        }
        expect(yield* manuscripts.getPaper(project.projectId)).not.toBeNull();
        expect(NodeFS.existsSync(liveBuildDir)).toBe(true);
        workspace.listProjectsError.current = null;

        // Item I: Directory deletion errors are retried and surfaced rather than silently swallowed.
        failRemove = true;
        const deleteRes = yield* manuscripts
          .deletePaperForProject(project.projectId)
          .pipe(Effect.result);
        expect(Result.isFailure(deleteRes)).toBe(true);
        expect(removeAttempts).toBe(3);
      }).pipe(
        Effect.provide(
          makePapilotTestLayer(workspace, {
            removeDir: async (targetDir) => {
              removeAttempts++;
              if (failRemove) throw new Error("EACCES: permission denied");
              await NodeFS.promises.rm(targetDir, { recursive: true, force: true });
            },
          }),
        ),
        Effect.ensuring(Effect.sync(() => workspace.cleanup())),
      );
    },
  );

  it.live(
    "serializes concurrent configurePaper edits (disabling latexmkrc + toggling haltOnError) on file-backed SQLite without losing updates",
    () => {
      const workspace = createTestWorkspace("papilot-config-disk-");
      const paperDir = writeDisposablePaper(NodePath.join(workspace.stateDir, "paper"), {
        "main.tex": "\\documentclass{article}\n\\begin{document}\nHi.\n\\end{document}\n",
        ".latexmkrc": "$pdf_mode = 1;\n",
      });
      const project = workspace.addProject("proj-cfg-disk", paperDir, "Concurrent Config Paper");
      const dbPath = NodePath.join(workspace.stateDir, "papilot.sqlite");

      const baseDeps = Layer.mergeAll(
        makeTestHostLayer(workspace),
        ServerExtensions.layerProjectLifecycleHooks,
        PapilotSqliteModule.layerFromPath(dbPath),
        manuscriptEventsLayer,
      ).pipe(Layer.provide(NodeServices.layer));

      const diskLayer = manuscriptServiceLayer.pipe(
        Layer.provide(
          Layer.mergeAll(
            baseDeps,
            papilotSettingsLayer.pipe(Layer.provide(baseDeps)),
            annotationServiceLayer.pipe(Layer.provide(baseDeps)),
          ),
        ),
      );

      return Effect.gen(function* () {
        const manuscripts = yield* ManuscriptService;
        const detected = yield* manuscripts.detectPaper(project.projectId);
        expect(detected.paper?.latexmkrc).toBe(".latexmkrc");

        // Item 3 (K): Concurrent latexmkrc: null and haltOnError: true on real reader/writer SQLite workers must retain BOTH.
        for (let i = 0; i < 5; i++) {
          yield* manuscripts.configurePaper({
            projectId: project.projectId,
            latexmkrc: ".latexmkrc",
            haltOnError: false,
          });
          yield* Effect.all(
            [
              manuscripts.configurePaper({ projectId: project.projectId, latexmkrc: null }),
              manuscripts.configurePaper({ projectId: project.projectId, haltOnError: true }),
            ],
            { concurrency: "unbounded" },
          );
          const after = yield* manuscripts.getPaper(project.projectId);
          expect(after?.latexmkrc).toBeNull();
          expect(after?.haltOnError).toBe(true);
        }
      }).pipe(Effect.provide(diskLayer), Effect.ensuring(Effect.sync(() => workspace.cleanup())));
    },
  );

  it.effect(
    "routes first-time auto-detection through the actor so a paused ensurePaperForProject cannot overwrite a concurrent configurePaper",
    () => {
      const workspace = createTestWorkspace("papilot-ensure-race-");
      const paperDir = writeDisposablePaper(NodePath.join(workspace.stateDir, "paper"), {
        "main.tex": "\\documentclass{article}\n\\begin{document}\nMain.\n\\end{document}\n",
        "two.tex": "\\documentclass{article}\n\\begin{document}\nTwo.\n\\end{document}\n",
      });
      const project = workspace.addProject("proj-ensure-race", paperDir, "Ensure Race Paper");

      return Effect.gen(function* () {
        const compilerPaused = yield* Deferred.make<void>();
        const releaseCompiler = yield* Deferred.make<void>();
        let pausedOnce = false;

        const baseDeps = Layer.mergeAll(
          makeTestHostLayer(workspace),
          ServerExtensions.layerProjectLifecycleHooks,
          PapilotSqliteModule.layerMemory,
          manuscriptEventsLayer,
        );
        const pausingSettingsLayer = Layer.effect(
          PapilotSettingsService,
          Effect.gen(function* () {
            const real = yield* PapilotSettingsService;
            return PapilotSettingsService.of({
              ...real,
              getCompiler: () =>
                Effect.gen(function* () {
                  if (!pausedOnce) {
                    pausedOnce = true;
                    yield* Deferred.succeed(compilerPaused, undefined);
                    yield* Deferred.await(releaseCompiler);
                  }
                  return yield* real.getCompiler();
                }),
            });
          }),
        ).pipe(Layer.provide(papilotSettingsLayer.pipe(Layer.provide(baseDeps))));

        const raceLayer = manuscriptServiceLayer.pipe(
          Layer.provide(
            Layer.mergeAll(
              baseDeps,
              pausingSettingsLayer,
              annotationServiceLayer.pipe(Layer.provide(baseDeps)),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const manuscripts = yield* ManuscriptService;

          // Start first-time auto-detection; it pauses inside getCompiler after seeing no paper row.
          const ensureFiber = yield* manuscripts
            .ensurePaperForProject(project)
            .pipe(Effect.forkChild);
          yield* Deferred.await(compilerPaused);

          // Queue explicit configurePaper({ main: "two.tex" }) while auto-detect is paused.
          const configFiber = yield* manuscripts
            .configurePaper({ projectId: project.projectId, main: "two.tex" })
            .pipe(Effect.forkChild);
          // Give an unserialized configurePaper plenty of scheduler turns to commit before auto-detect resumes.
          for (let i = 0; i < 20; i++) {
            yield* Effect.yieldNow;
          }

          // Release the paused auto-detect and join both fibers.
          yield* Deferred.succeed(releaseCompiler, undefined);
          yield* Fiber.join(ensureFiber);
          const configured = yield* Fiber.join(configFiber);
          expect(configured.main).toBe("two.tex");

          // Explicit configurePaper("two.tex") must never be clobbered back to "main.tex".
          const persisted = yield* manuscripts.getPaper(project.projectId);
          expect(persisted?.main).toBe("two.tex");
        }).pipe(Effect.provide(raceLayer));
      }).pipe(Effect.ensuring(Effect.sync(() => workspace.cleanup())));
    },
  );

  it.effect(
    "keeps all paper_projects and manuscript_builds SQL write statements actor-private inside startProjectActor",
    () =>
      Effect.sync(() => {
        const sourcePath = NodePath.resolve(import.meta.dirname, "ManuscriptService.ts");
        const source = NodeFS.readFileSync(sourcePath, "utf8");
        const actorStart = source.indexOf("const startProjectActor =");
        const actorEnd = source.indexOf("const getOrStartActor =", actorStart);
        expect(actorStart).toBeGreaterThan(0);
        expect(actorEnd).toBeGreaterThan(actorStart);

        const outsideActor = source.slice(0, actorStart) + "\n" + source.slice(actorEnd);
        const forbiddenWrites = [
          /INSERT\s+INTO\s+paper_projects\b/i,
          /UPDATE\s+paper_projects\b/i,
          /INSERT\s+INTO\s+manuscript_builds\b/i,
          /UPDATE\s+manuscript_builds\b/i,
        ];
        for (const pattern of forbiddenWrites) {
          expect(pattern.test(outsideActor)).toBe(false);
        }
      }),
  );
});
