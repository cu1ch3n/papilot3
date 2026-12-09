// @effect-diagnostics nodeBuiltinImport:off -- Disposable LaTeX fixtures for document service tests.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it, vi } from "@effect/vitest";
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
    "routes deletion through the actor with generation and host re-validation so a delayed ensurePaperForProject cannot recreate deleted state",
    () => {
      const workspace = createTestWorkspace("papilot-ensure-delete-race-");
      const paperDir = writeDisposablePaper(NodePath.join(workspace.stateDir, "paper"), {
        "main.tex": "\\documentclass{article}\n\\begin{document}\nMain.\n\\end{document}\n",
      });
      const project = workspace.addProject("proj-ensure-del", paperDir, "Ensure Delete Paper");

      return Effect.gen(function* () {
        let compilerPaused = yield* Deferred.make<void>();
        let releaseCompiler = yield* Deferred.make<void>();
        let pauseNextCompiler = true;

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
                  if (pauseNextCompiler) {
                    pauseNextCompiler = false;
                    const paused = compilerPaused;
                    const release = releaseCompiler;
                    yield* Deferred.succeed(paused, undefined);
                    yield* Deferred.await(release);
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

          // 1. Start ensurePaperForProject and pause it mid-flight (before SQLite insert).
          const ensureFiber = yield* manuscripts
            .ensurePaperForProject(project)
            .pipe(Effect.forkChild);
          yield* Deferred.await(compilerPaused);

          // 2. Delete the project from host inventory and run deletePaperForProject while ensure is paused.
          workspace.projects.delete(project.projectId);
          const deleteFiber = yield* manuscripts
            .deletePaperForProject(project.projectId)
            .pipe(Effect.forkChild);
          for (let i = 0; i < 10; i++) {
            yield* Effect.yieldNow;
          }

          // 3. Release the delayed ensure; both fibers settle and zero rows may be resurrected.
          yield* Deferred.succeed(releaseCompiler, undefined);
          const ensured = yield* Fiber.join(ensureFiber);
          yield* Fiber.join(deleteFiber);
          expect(ensured).toBeNull();
          expect(yield* manuscripts.getPaper(project.projectId)).toBeNull();

          // 4. A subsequent stale ensure with a captured project object for the deleted project is also a no-op.
          const lateEnsured = yield* manuscripts.ensurePaperForProject(project);
          expect(lateEnsured).toBeNull();
          expect(yield* manuscripts.getPaper(project.projectId)).toBeNull();

          // 5. Mailbox ordering guarantees a queued delete_project clears anything inserted by a concurrent ensure.
          const project2 = workspace.addProject("proj-ensure-seq", paperDir, "Ensure Seq Paper");
          compilerPaused = yield* Deferred.make<void>();
          releaseCompiler = yield* Deferred.make<void>();
          pauseNextCompiler = true;
          const seqEnsure = yield* manuscripts
            .ensurePaperForProject(project2)
            .pipe(Effect.forkChild);
          yield* Deferred.await(compilerPaused);
          const seqDelete = yield* manuscripts
            .deletePaperForProject(project2.projectId)
            .pipe(Effect.forkChild);
          for (let i = 0; i < 10; i++) {
            yield* Effect.yieldNow;
          }
          yield* Deferred.succeed(releaseCompiler, undefined);
          yield* Fiber.join(seqEnsure);
          yield* Fiber.join(seqDelete);
          expect(yield* manuscripts.getPaper(project2.projectId)).toBeNull();
        }).pipe(Effect.provide(raceLayer));
      }).pipe(Effect.ensuring(Effect.sync(() => workspace.cleanup())));
    },
  );

  it.live(
    "atomically renames build dirs to trash inside the actor so a paused old deletion cannot remove a recreated project's PDF",
    () => {
      const workspace = createTestWorkspace("papilot-delete-recreate-");
      const paperDir = writeDisposablePaper(NodePath.join(workspace.stateDir, "paper"), {
        "main.tex": "\\documentclass{article}\n\\begin{document}\nRecreated.\n\\end{document}\n",
      });
      const project = workspace.addProject("proj-recreate", paperDir, "Recreate Paper");

      let releaseDelete: (() => void) | null = null;
      let signalDeletePaused: (() => void) | null = null;
      const deletePaused = new Promise<void>((resolve) => {
        signalDeletePaused = resolve;
      });
      let pausedFirstDelete = false;
      const deletedTargets: string[] = [];
      let stagedTargetExistedAtRemoveStart = false;
      let stagedPdfExistedAtRemoveStart = false;
      let expectedFirstBuildKey = "";

      const layer = makePapilotTestLayer(workspace, {
        compileRunner: async (opts) => {
          await NodeFS.promises.mkdir(opts.outDir, { recursive: true });
          const pdfPath = NodePath.join(opts.outDir, "main.pdf");
          const logPath = NodePath.join(opts.outDir, "main.log");
          await NodeFS.promises.writeFile(pdfPath, "%PDF-1.4\n%%EOF\n");
          await NodeFS.promises.writeFile(logPath, "(./main.tex)\n");
          return {
            pdfPath,
            synctexPath: null,
            logPath,
            outDir: opts.outDir,
            jobName: "main",
            warnings: [],
            errors: [],
            transcript: "",
            dependencies: ["main.tex"],
            seconds: 0.01,
          };
        },
        removeDir: async (targetDir) => {
          deletedTargets.push(targetDir);
          if (!pausedFirstDelete) {
            pausedFirstDelete = true;
            stagedTargetExistedAtRemoveStart = NodeFS.existsSync(targetDir);
            stagedPdfExistedAtRemoveStart =
              expectedFirstBuildKey !== "" &&
              NodeFS.existsSync(NodePath.join(targetDir, expectedFirstBuildKey, "main.pdf"));
            signalDeletePaused?.();
            await new Promise<void>((resolve) => {
              releaseDelete = resolve;
            });
          }
          await NodeFS.promises.rm(targetDir, { recursive: true, force: true });
        },
        progressCoalesceMs: 0,
      });

      return Effect.gen(function* () {
        const manuscripts = yield* ManuscriptService;

        // 1. Compile original project -> produces PDF #1.
        const firstBuild = yield* manuscripts.compile({ projectId: project.projectId });
        expect(firstBuild.status).toBe("ready");
        expect(firstBuild.key).toBeTruthy();
        expectedFirstBuildKey = firstBuild.key!;

        // 2. Start deleting the project and pause inside asynchronous directory removal.
        // Spy on FS operations to verify atomic rename precedes any removal and zero sync removals occur.
        const cjsFs = NodeModule.createRequire(import.meta.url)("node:fs") as typeof NodeFS;
        const origRename = cjsFs.promises.rename.bind(cjsFs.promises);
        const origRm = cjsFs.promises.rm.bind(cjsFs.promises);
        const origRmSync = cjsFs.rmSync.bind(cjsFs);
        const fsOrder: string[] = [];
        const syncRemovals: string[] = [];
        const renameSpy = vi.spyOn(cjsFs.promises, "rename").mockImplementation((async (
          from: NodeFS.PathLike,
          to: NodeFS.PathLike,
        ) => {
          fsOrder.push(`rename:${String(to)}`);
          return origRename(from, to);
        }) as typeof cjsFs.promises.rename);
        const rmSpy = vi.spyOn(cjsFs.promises, "rm").mockImplementation((async (
          target: NodeFS.PathLike,
          opts?: NodeFS.RmOptions,
        ) => {
          fsOrder.push(`rm:${String(target)}`);
          return origRm(target, opts);
        }) as typeof cjsFs.promises.rm);
        const rmSyncSpy = vi.spyOn(cjsFs, "rmSync").mockImplementation(((
          target: NodeFS.PathLike,
          opts?: NodeFS.RmOptions,
        ) => {
          syncRemovals.push(String(target));
          return origRmSync(target, opts);
        }) as typeof cjsFs.rmSync);
        NodeModule.syncBuiltinESMExports();

        try {
          workspace.projects.delete(project.projectId);
          const deleteFiber = yield* manuscripts
            .deletePaperForProject(project.projectId)
            .pipe(Effect.forkChild);
          yield* Effect.promise(() => deletePaused);

          expect(syncRemovals).toEqual([]);
          expect(fsOrder.length).toBeGreaterThanOrEqual(1);
          expect(fsOrder[0]!.startsWith("rename:")).toBe(true);
          expect(fsOrder.some((entry) => entry.startsWith("rm:"))).toBe(false);
          expect(stagedTargetExistedAtRemoveStart).toBe(true);
          expect(stagedPdfExistedAtRemoveStart).toBe(true);

          // 3. Recreate a project with the exact same projectId and compile -> produces PDF #2.
          workspace.addProject(project.projectId, paperDir, "Recreated Paper");
          const secondBuild = yield* manuscripts.compile({ projectId: project.projectId });
          expect(secondBuild.status).toBe("ready");
          expect(secondBuild.key).toBeTruthy();

          // 4. Release the paused old deletion and wait for it to finish.
          releaseDelete?.();
          yield* Fiber.join(deleteFiber);

          // 5. The recreated project's PDF MUST still exist and resolve cleanly.
          const artifact = yield* manuscripts.resolveBuildArtifact(
            project.projectId,
            secondBuild.key!,
          );
          expect(artifact).not.toBeNull();
          expect(NodeFS.existsSync(artifact!.pdfPath)).toBe(true);
          expect(deletedTargets[0]).toContain(".trash-");
          expect(NodeFS.existsSync(deletedTargets[0]!)).toBe(false);
        } finally {
          renameSpy.mockRestore();
          rmSpy.mockRestore();
          rmSyncSpy.mockRestore();
          NodeModule.syncBuiltinESMExports();
        }
      }).pipe(Effect.provide(layer), Effect.ensuring(Effect.sync(() => workspace.cleanup())));
    },
  );

  it.live(
    "discards stale inspection results if a project is recreated at a different workspaceRoot while ensurePaperForProject is in flight",
    () => {
      const workspace = createTestWorkspace("papilot-ensure-recreate-root-");
      const rootA = writeDisposablePaper(NodePath.join(workspace.stateDir, "root-a"), {
        "main.tex": "\\documentclass{article}\n\\begin{document}\nOld Root.\n\\end{document}\n",
      });
      const rootB = writeDisposablePaper(NodePath.join(workspace.stateDir, "root-b"), {
        "two.tex": "\\documentclass{article}\n\\begin{document}\nNew Root.\n\\end{document}\n",
      });
      const oldProject = workspace.addProject("proj-recreate-root", rootA, "Old Paper");

      const hostLayer = makeTestHostLayer(workspace);
      const sqliteLayer = PapilotSqliteModule.layerMemory;
      const eventsLayer = manuscriptEventsLayer;
      const baseDeps = Layer.mergeAll(hostLayer, sqliteLayer, eventsLayer);
      const baseSettingsLayer = papilotSettingsLayer.pipe(Layer.provide(baseDeps));
      const annotationsLayer = annotationServiceLayer.pipe(Layer.provide(baseDeps));

      let firstCall = true;
      let releaseFirstGetCompiler: (() => void) | null = null;
      let signalPausedAfterInspect: (() => void) | null = null;
      const pausedAfterInspect = new Promise<void>((resolve) => {
        signalPausedAfterInspect = resolve;
      });

      const pausedSettingsLayer = Layer.effect(
        PapilotSettingsService,
        Effect.gen(function* () {
          const base = yield* PapilotSettingsService;
          return PapilotSettingsService.of({
            ...base,
            getCompiler: () =>
              Effect.gen(function* () {
                if (firstCall) {
                  firstCall = false;
                  signalPausedAfterInspect?.();
                  yield* Effect.promise(
                    () =>
                      new Promise<void>((resolve) => {
                        releaseFirstGetCompiler = resolve;
                      }),
                  );
                }
                return yield* base.getCompiler();
              }),
          });
        }),
      ).pipe(Layer.provide(baseSettingsLayer));

      const manuscriptsLayer = manuscriptServiceLayer.pipe(
        Layer.provide(Layer.mergeAll(baseDeps, annotationsLayer, pausedSettingsLayer)),
      );

      const fullLayer = Layer.mergeAll(
        baseDeps,
        pausedSettingsLayer,
        annotationsLayer,
        manuscriptsLayer,
      );

      return Effect.gen(function* () {
        const manuscripts = yield* ManuscriptService;

        // 1. Start ensurePaperForProject while the project points at rootA (main.tex).
        const ensureFiber = yield* manuscripts
          .ensurePaperForProject(oldProject)
          .pipe(Effect.forkChild);

        // 2. Wait until rootA has been inspected and execution pauses inside getCompiler().
        yield* Effect.promise(() => pausedAfterInspect);

        // 3. Delete and recreate the same projectId pointing at rootB (two.tex).
        workspace.projects.delete(oldProject.projectId);
        workspace.addProject(oldProject.projectId, rootB, "New Paper");

        // 4. Release the in-flight ensure; it MUST NOT persist or return rootA's main.tex.
        releaseFirstGetCompiler?.();
        const ensured = yield* Fiber.join(ensureFiber);
        const persisted = yield* manuscripts.getPaper(oldProject.projectId);

        expect(ensured?.main).not.toBe("main.tex");
        expect(persisted?.main).toBe("two.tex");
      }).pipe(Effect.provide(fullLayer), Effect.ensuring(Effect.sync(() => workspace.cleanup())));
    },
  );

  it.live(
    "re-inspects when a project is recreated with the same ID and the same workspaceRoot but different contents while ensurePaperForProject is in flight",
    () => {
      const workspace = createTestWorkspace("papilot-ensure-same-root-");
      const sameRoot = writeDisposablePaper(NodePath.join(workspace.stateDir, "paper"), {
        "main.tex": "\\documentclass{article}\n\\begin{document}\nOld Content.\n\\end{document}\n",
      });
      const oldProject = workspace.addProject("proj-same-root", sameRoot, "Paper");

      const hostLayer = makeTestHostLayer(workspace);
      const sqliteLayer = PapilotSqliteModule.layerMemory;
      const eventsLayer = manuscriptEventsLayer;
      const baseDeps = Layer.mergeAll(hostLayer, sqliteLayer, eventsLayer);
      const baseSettingsLayer = papilotSettingsLayer.pipe(Layer.provide(baseDeps));
      const annotationsLayer = annotationServiceLayer.pipe(Layer.provide(baseDeps));

      let pauseNextGetCompiler = true;
      let releaseGetCompiler: (() => void) | null = null;
      let signalPaused: (() => void) | null = null;
      let pausedGate = new Promise<void>((resolve) => {
        signalPaused = resolve;
      });

      const pausedSettingsLayer = Layer.effect(
        PapilotSettingsService,
        Effect.gen(function* () {
          const base = yield* PapilotSettingsService;
          return PapilotSettingsService.of({
            ...base,
            getCompiler: () =>
              Effect.gen(function* () {
                if (pauseNextGetCompiler) {
                  pauseNextGetCompiler = false;
                  signalPaused?.();
                  yield* Effect.promise(
                    () =>
                      new Promise<void>((resolve) => {
                        releaseGetCompiler = resolve;
                      }),
                  );
                }
                return yield* base.getCompiler();
              }),
          });
        }),
      ).pipe(Layer.provide(baseSettingsLayer));

      const manuscriptsLayer = manuscriptServiceLayer.pipe(
        Layer.provide(Layer.mergeAll(baseDeps, annotationsLayer, pausedSettingsLayer)),
      );
      const fullLayer = Layer.mergeAll(
        baseDeps,
        pausedSettingsLayer,
        annotationsLayer,
        manuscriptsLayer,
      );

      return Effect.gen(function* () {
        const manuscripts = yield* ManuscriptService;

        // Case 1: Recreate with same projectId, same workspaceRoot, and same title, replacing main.tex with two.tex.
        const ensureFiber = yield* manuscripts
          .ensurePaperForProject(oldProject)
          .pipe(Effect.forkChild);
        yield* Effect.promise(() => pausedGate);

        workspace.projects.delete(oldProject.projectId);
        NodeFS.rmSync(NodePath.join(sameRoot, "main.tex"), { force: true });
        NodeFS.writeFileSync(
          NodePath.join(sameRoot, "two.tex"),
          "\\documentclass{article}\n\\begin{document}\nRecreated Two.\n\\end{document}\n",
        );
        workspace.addProject(oldProject.projectId, sameRoot, "Paper");

        releaseGetCompiler?.();
        const ensured = yield* Fiber.join(ensureFiber);
        const persisted = yield* manuscripts.getPaper(oldProject.projectId);
        expect(ensured?.main).toBe("two.tex");
        expect(persisted?.main).toBe("two.tex");

        // Case 2: Pause ensure across a deletePaperForProject where the same filename (`two.tex`)
        // remains at the same root (engine changed to xelatex) and verify ensure's result BEFORE
        // any other ensure runs (kills removing the delete-generation bump).
        yield* manuscripts.deletePaperForProject(oldProject.projectId);
        pauseNextGetCompiler = true;
        pausedGate = new Promise<void>((resolve) => {
          signalPaused = resolve;
        });
        const secondEnsure = yield* manuscripts
          .ensurePaperForProject(oldProject)
          .pipe(Effect.forkChild);
        yield* Effect.promise(() => pausedGate);

        const deleteAcrossEnsure = yield* manuscripts
          .deletePaperForProject(oldProject.projectId)
          .pipe(Effect.forkChild);
        yield* Effect.yieldNow;

        NodeFS.writeFileSync(
          NodePath.join(sameRoot, "two.tex"),
          "% !TEX program = xelatex\n\\documentclass{article}\n\\begin{document}\nXeLaTeX.\n\\end{document}\n",
        );

        releaseGetCompiler?.();
        const ensuredAfterDelete = yield* Fiber.join(secondEnsure);
        expect(ensuredAfterDelete?.engine).toBe("xelatex");
        yield* Fiber.join(deleteAcrossEnsure);
      }).pipe(Effect.provide(fullLayer), Effect.ensuring(Effect.sync(() => workspace.cleanup())));
    },
  );

  it.live(
    "returns the detected paper to all three concurrent ensurePaperForProject callers on an unchanged project",
    () => {
      const workspace = createTestWorkspace("papilot-ensure-concurrent-3-");
      const paperDir = writeDisposablePaper(NodePath.join(workspace.stateDir, "paper"), {
        "main.tex": "\\documentclass{article}\n\\begin{document}\nUnchanged.\n\\end{document}\n",
      });
      const project = workspace.addProject("proj-ensure-3", paperDir, "Concurrent Paper");

      const hostLayer = makeTestHostLayer(workspace);
      const sqliteLayer = PapilotSqliteModule.layerMemory;
      const eventsLayer = manuscriptEventsLayer;
      const baseDeps = Layer.mergeAll(hostLayer, sqliteLayer, eventsLayer);
      const baseSettingsLayer = papilotSettingsLayer.pipe(Layer.provide(baseDeps));
      const annotationsLayer = annotationServiceLayer.pipe(Layer.provide(baseDeps));

      let getCompilerCalls = 0;
      const pause1 = Deferred.makeUnsafe<void>();
      const release1 = Deferred.makeUnsafe<void>();
      const pause2 = Deferred.makeUnsafe<void>();
      const release2 = Deferred.makeUnsafe<void>();

      const pausedSettingsLayer = Layer.effect(
        PapilotSettingsService,
        Effect.gen(function* () {
          const base = yield* PapilotSettingsService;
          return PapilotSettingsService.of({
            ...base,
            getCompiler: () =>
              Effect.gen(function* () {
                getCompilerCalls += 1;
                if (getCompilerCalls === 1) {
                  yield* Deferred.succeed(pause1, undefined);
                  yield* Deferred.await(release1);
                } else if (getCompilerCalls === 2) {
                  yield* Deferred.succeed(pause2, undefined);
                  yield* Deferred.await(release2);
                }
                return yield* base.getCompiler();
              }),
          });
        }),
      ).pipe(Layer.provide(baseSettingsLayer));

      const manuscriptsLayer = manuscriptServiceLayer.pipe(
        Layer.provide(Layer.mergeAll(baseDeps, annotationsLayer, pausedSettingsLayer)),
      );
      const fullLayer = Layer.mergeAll(
        baseDeps,
        pausedSettingsLayer,
        annotationsLayer,
        manuscriptsLayer,
      );

      return Effect.gen(function* () {
        const manuscripts = yield* ManuscriptService;

        // Caller 1 pauses inside getCompiler (attempt 0); caller 2 arrives concurrently.
        const caller1 = yield* manuscripts.ensurePaperForProject(project).pipe(Effect.forkChild);
        yield* Deferred.await(pause1);

        const caller2 = yield* manuscripts.ensurePaperForProject(project).pipe(Effect.forkChild);
        yield* Effect.yieldNow;
        yield* Deferred.succeed(release1, undefined);

        // If a buggy ensure bumped generation and entered a retry (pause2), spawn caller 3 during
        // attempt 1 so the retry budget exhausts and caller 1 returns null; otherwise spawn caller 3 immediately.
        const raceOutcome = yield* Effect.race(
          Fiber.join(caller1).pipe(Effect.map((paper) => ({ kind: "done" as const, paper }))),
          Deferred.await(pause2).pipe(Effect.as({ kind: "retried" as const })),
        );

        const caller3 = yield* manuscripts.ensurePaperForProject(project).pipe(Effect.forkChild);
        yield* Effect.yieldNow;
        if (raceOutcome.kind === "retried") {
          yield* Deferred.succeed(release2, undefined);
        }

        const r1 = raceOutcome.kind === "done" ? raceOutcome.paper : yield* Fiber.join(caller1);
        const [r2, r3] = yield* Effect.all([Fiber.join(caller2), Fiber.join(caller3)]);
        expect(r1?.main).toBe("main.tex");
        expect(r2?.main).toBe("main.tex");
        expect(r3?.main).toBe("main.tex");
        expect(getCompilerCalls).toBe(1);
      }).pipe(Effect.provide(fullLayer), Effect.ensuring(Effect.sync(() => workspace.cleanup())));
    },
  );

  it.effect(
    "keeps all paper_projects and manuscript_builds SQL write and delete statements module-private inside startProjectActor",
    () =>
      Effect.sync(() => {
        const sourcePath = NodePath.resolve(import.meta.dirname, "ManuscriptService.ts");
        const source = NodeFS.readFileSync(sourcePath, "utf8");
        const actorStart = source.indexOf("const startProjectActor =");
        const actorEnd = source.indexOf("const getOrStartActor =", actorStart);
        expect(actorStart).toBeGreaterThan(0);
        expect(actorEnd).toBeGreaterThan(actorStart);

        // Structural check: actor SQL writers stay unexported and local to startProjectActor.
        const actorBody = source.slice(actorStart, actorEnd);
        expect(actorBody).toContain("const actorUpsertPaper =");
        expect(actorBody).toContain("const actorInsertPaperIfMissing =");
        expect(actorBody).toContain("const actorSaveBuildRow =");
        expect(actorBody).toContain("const actorDeleteProjectRows =");
        expect(
          /export\s+(?:const|function)\s+actor(?:Upsert|Insert|Save|Delete)/u.test(source),
        ).toBe(false);

        // Static backstop: forbid INSERT, UPDATE, and DELETE (unquoted or quoted) outside startProjectActor.
        const outsideActor = source.slice(0, actorStart) + "\n" + source.slice(actorEnd);
        const tablePattern = (table: string) =>
          `(?:["'\`\\[]\\s*${table}\\s*["'\`\\]]|\\b${table}\\b)`;
        const forbiddenWrites = [
          new RegExp(`INSERT\\s+(?:OR\\s+\\w+\\s+)?INTO\\s+${tablePattern("paper_projects")}`, "i"),
          new RegExp(`UPDATE\\s+(?:OR\\s+\\w+\\s+)?${tablePattern("paper_projects")}`, "i"),
          new RegExp(`DELETE\\s+FROM\\s+${tablePattern("paper_projects")}`, "i"),
          new RegExp(
            `INSERT\\s+(?:OR\\s+\\w+\\s+)?INTO\\s+${tablePattern("manuscript_builds")}`,
            "i",
          ),
          new RegExp(`UPDATE\\s+(?:OR\\s+\\w+\\s+)?${tablePattern("manuscript_builds")}`, "i"),
          new RegExp(`DELETE\\s+FROM\\s+${tablePattern("manuscript_builds")}`, "i"),
        ];
        for (const pattern of forbiddenWrites) {
          expect(pattern.test(outsideActor)).toBe(false);
        }
      }),
  );
});
