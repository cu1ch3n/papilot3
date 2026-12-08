// @effect-diagnostics nodeBuiltinImport:off -- Disposable LaTeX fixtures for build service tests.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import { describe, expect, it, vi } from "@effect/vitest";
import {
  countProblems,
  type BuildProblem,
  type ManuscriptBuild,
  type PageDimensions,
} from "@papilot/contracts";
import {
  BuildCancelledError,
  BuildError,
  collectBuildDependencies,
  compileLatex,
  getTexDistributionRoots,
  readBoundedFile,
  type CompileOptions,
  type CompileResult,
} from "@papilot/latex/compiler";
import { whichExecutable } from "@papilot/latex/installation";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ServerExtensions from "@t3tools/shared/serverExtensions";
import { AnnotationService, layer as annotationServiceLayer } from "./AnnotationService.ts";
import * as ManuscriptEvents from "./ManuscriptEvents.ts";
import {
  buildPdfRouteUrl,
  buildSynctexRouteUrl,
  ManuscriptService,
  makeLayer as makeManuscriptLayer,
} from "./ManuscriptService.ts";
import { PapilotSettingsService, layer as papilotSettingsLayer } from "./PapilotSettingsService.ts";
import * as PapilotSqlite from "../persistence/PapilotSqlite.ts";
import {
  createTestWorkspace,
  makePapilotTestLayer,
  makeTestHostLayer,
  writeDisposablePaper,
} from "../testHelpers.ts";

const hasLatexmk = Boolean(whichExecutable("latexmk") && whichExecutable("pdflatex"));
const hasBibtex = Boolean(hasLatexmk && whichExecutable("bibtex"));

function minimalFdb(inputs: ReadonlyArray<string>): string {
  return [
    "# Fdb version 4",
    `["pdflatex"] 1 "./main.tex" "out/main.pdf" "main" 1 0`,
    ...inputs.map((entry) => `  "${entry}" 1700000000.25 10 abc ""`),
    "  (generated)",
    '  "out/main.pdf"',
    "  (rewritten before read)",
    "",
  ].join("\n");
}

describe("ManuscriptService build pipeline", () => {
  it.live.skipIf(!hasLatexmk)(
    "compiles a disposable LaTeX paper, validates dependency & config cache, reports nested-root problems without doubled prefix, and streams build updates",
    () => {
      const workspace = createTestWorkspace("papilot-build-service-");
      const paperDir = writeDisposablePaper(NodePath.join(workspace.stateDir, "paper"), {
        "paper/macros.tex": "\\newcommand{\\greeting}{Hello world}\n",
        "paper/main.tex": [
          "\\documentclass{article}",
          "\\input{macros}",
          "\\begin{document}",
          "\\section{Introduction}",
          "\\greeting. See Section~\\ref{sec:missing} for details.",
          "\\end{document}",
          "",
        ].join("\n"),
      });
      const project = workspace.addProject("proj-build", paperDir, "Build Paper");

      return Effect.gen(function* () {
        const manuscripts = yield* ManuscriptService;

        const streamFiber = yield* manuscripts.subscribe({ projectId: project.projectId }).pipe(
          Stream.takeUntil(
            (event) => event.type === "build_updated" && event.build.status === "ready",
          ),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* Effect.yieldNow;

        const built = yield* manuscripts.compile({ projectId: project.projectId });
        expect(built.status).toBe("ready");
        expect(built.current).toBe(true);
        expect(built.key).toBeDefined();
        expect(built.pages?.length).toBe(1);
        expect(built.pdfUrl).toContain(`/api/papilot/projects/${project.projectId}/builds/`);
        expect(built.synctexUrl).toContain("/synctex");
        expect(built.problems?.warnings ?? 0).toBeGreaterThanOrEqual(1);

        const events = yield* Fiber.join(streamFiber);
        const types = [...events].map((event) => event.type);
        expect(types[0]).toBe("snapshot");
        expect(types).toContain("build_updated");

        // Item 16: Nested root paper/main.tex problem paths must NOT double-prefix ("paper/paper/main.tex").
        const problems = yield* manuscripts.getProblems({ projectId: project.projectId });
        expect(problems.status).toBe("ready");
        expect(problems.log).toBe(true);
        const missingRef = problems.problems.find(
          (p) => p.kind === "reference" && p.key === "sec:missing",
        );
        expect(missingRef).toBeDefined();
        expect(missingRef?.file).toBe("paper/main.tex");

        // Item 9: Unchanged inputs hit cache (same key), while editing a non-outline dependency invalidates cache.
        const cached = yield* manuscripts.compile({ projectId: project.projectId });
        expect(cached.key).toBe(built.key);

        NodeFS.writeFileSync(
          NodePath.join(paperDir, "paper/macros.tex"),
          "\\newcommand{\\greeting}{Updated macro text}\n",
        );
        const rebuiltAfterDepEdit = yield* manuscripts.compile({ projectId: project.projectId });
        expect(rebuiltAfterDepEdit.status).toBe("ready");
        expect(rebuiltAfterDepEdit.key).not.toBe(built.key);

        // Changing effective compiler configuration (haltOnError) also invalidates cache.
        yield* manuscripts.configurePaper({
          projectId: project.projectId,
          haltOnError: true,
        });
        const rebuiltAfterConfig = yield* manuscripts.compile({ projectId: project.projectId });
        expect(rebuiltAfterConfig.status).toBe("ready");
        expect(rebuiltAfterConfig.key).not.toBe(rebuiltAfterDepEdit.key);

        const logResult = yield* manuscripts.getLog({ projectId: project.projectId });
        expect(logResult.log).toContain("sec:missing");

        const artifact = yield* manuscripts.resolveBuildArtifact(project.projectId, "latest");
        expect(artifact).not.toBeNull();
        expect(NodeFS.existsSync(artifact!.pdfPath)).toBe(true);

        // A broken LaTeX edit with haltOnError produces a failed build status & problem entry.
        NodeFS.writeFileSync(
          NodePath.join(paperDir, "paper/main.tex"),
          "\\documentclass{article}\n\\begin{document}\n\\undefinedcommandhere\n\\end{document}\n",
        );
        const failed = yield* manuscripts.compile({
          projectId: project.projectId,
          force: true,
        });
        expect(failed.status).toBe("failed");
        expect(failed.failureId).toBeDefined();
        expect(failed.problems?.errors ?? 0).toBeGreaterThanOrEqual(1);
      }).pipe(
        Effect.provide(makePapilotTestLayer(workspace)),
        Effect.ensuring(Effect.sync(() => workspace.cleanup())),
      );
    },
  );

  it.live(
    "awaits child exit before releasing semaphore on fiber interruption, drops superseded waiters, streams live progress & cancellation terminal state, preserves snapshot/subscribe continuity, and prunes old build dirs",
    () => {
      const workspace = createTestWorkspace("papilot-build-concurrency-");
      const paperDir = writeDisposablePaper(NodePath.join(workspace.stateDir, "paper"));
      const project = workspace.addProject("proj-conc", paperDir, "Concurrency Paper");

      const timeline: string[] = [];
      let callCount = 0;
      let releaseFirstAbort: (() => void) | null = null;
      let firstStarted: (() => void) | null = null;
      const firstStartedPromise = new Promise<void>((resolve) => {
        firstStarted = resolve;
      });
      let firstAbortObserved: (() => void) | null = null;
      const firstAbortObservedPromise = new Promise<void>((resolve) => {
        firstAbortObserved = resolve;
      });

      let mode: "interrupt" | "supersede" | "progress-cancel" | "retention" = "interrupt";
      let supersedeStartResolve: (() => void) | null = null;
      const supersedeStartedPromise = new Promise<void>((resolve) => {
        supersedeStartResolve = resolve;
      });
      let supersedeAbortResolve: (() => void) | null = null;
      const supersedeAbortedPromise = new Promise<void>((resolve) => {
        supersedeAbortResolve = resolve;
      });
      let releaseSupersedeFirst: (() => void) | null = null;

      let progressStartResolve: (() => void) | null = null;
      const progressStartedPromise = new Promise<void>((resolve) => {
        progressStartResolve = resolve;
      });

      const stubPdf = (outDir: string): CompileResult => {
        NodeFS.mkdirSync(outDir, { recursive: true });
        const pdfPath = NodePath.join(outDir, "main.pdf");
        const logPath = NodePath.join(outDir, "main.log");
        NodeFS.writeFileSync(pdfPath, "%PDF-1.4\n%%EOF\n");
        NodeFS.writeFileSync(logPath, "(./main.tex)\n");
        return {
          pdfPath,
          synctexPath: null,
          logPath,
          outDir,
          jobName: "main",
          warnings: [],
          errors: [],
          transcript: "",
          dependencies: ["main.tex"],
          seconds: 0.01,
        };
      };

      const compileRunner = async (opts: CompileOptions): Promise<CompileResult> => {
        const id = ++callCount;
        timeline.push(`start:${mode}:${id}`);

        if (mode === "interrupt" && id === 1) {
          firstStarted?.();
          await new Promise<void>((resolve) => {
            opts.signal?.addEventListener(
              "abort",
              () => {
                timeline.push("abort:1");
                firstAbortObserved?.();
                releaseFirstAbort = () => {
                  timeline.push("exit:1");
                  resolve();
                };
              },
              { once: true },
            );
          });
          throw new BuildCancelledError();
        }

        if (mode === "supersede" && id === 3) {
          supersedeStartResolve?.();
          await new Promise<void>((resolve) => {
            opts.signal?.addEventListener(
              "abort",
              () => {
                releaseSupersedeFirst = resolve;
                supersedeAbortResolve?.();
              },
              { once: true },
            );
          });
          throw new BuildCancelledError();
        }

        if (mode === "progress-cancel") {
          opts.onProgress?.({
            step: "tex",
            pass: 1,
            pages: 1,
            total: 4,
            startedAt: 1_700_000_000_000,
          });
          opts.onProgress?.({
            step: "bibliography",
            pass: 1,
            pages: 2,
            total: 4,
            startedAt: 1_700_000_000_000,
          });
          progressStartResolve?.();
          await new Promise<void>((resolve) => {
            if (opts.signal?.aborted) {
              resolve();
              return;
            }
            opts.signal?.addEventListener("abort", () => resolve(), { once: true });
          });
          throw new BuildCancelledError();
        }

        return stubPdf(opts.outDir);
      };

      const testLayer = makePapilotTestLayer(workspace, {
        compileRunner,
        maxRetainedBuildDirs: 2,
        progressCoalesceMs: 0,
      });

      return Effect.gen(function* () {
        const manuscripts = yield* ManuscriptService;
        const annotations = yield* AnnotationService;

        // Item 6: Interrupting compile RPC aborts child and awaits exit BEFORE releasing semaphore permit.
        const interruptedFiber = yield* manuscripts
          .compile({ projectId: project.projectId, force: true })
          .pipe(Effect.forkChild);
        yield* Effect.promise(() => firstStartedPromise);

        const interruptTask = yield* Fiber.interrupt(interruptedFiber).pipe(Effect.forkChild);
        yield* Effect.promise(() => firstAbortObservedPromise);

        // Start second compile while first compile's child is still shutting down.
        const secondFiber = yield* manuscripts
          .compile({ projectId: project.projectId, force: true })
          .pipe(Effect.forkChild);
        yield* Effect.yieldNow;
        // Second compile MUST NOT have started yet because first child hasn't exited.
        expect(timeline).toEqual(["start:interrupt:1", "abort:1"]);

        releaseFirstAbort!();
        yield* Fiber.join(interruptTask);
        const secondResult = yield* Fiber.join(secondFiber);
        expect(secondResult.status).toBe("ready");
        expect(timeline).toEqual(["start:interrupt:1", "abort:1", "exit:1", "start:interrupt:2"]);

        // Item 8: Supersede race — two replacements arriving while A stops drop middle B without running it.
        mode = "supersede";
        const buildA = yield* manuscripts
          .compile({ projectId: project.projectId, force: true })
          .pipe(Effect.forkChild);
        yield* Effect.promise(() => supersedeStartedPromise);

        const buildB = yield* manuscripts
          .compile({ projectId: project.projectId, force: true })
          .pipe(Effect.forkChild);
        yield* Effect.promise(() => supersedeAbortedPromise);

        const buildC = yield* manuscripts
          .compile({ projectId: project.projectId, force: true })
          .pipe(Effect.forkChild);
        // Yield a couple turns so buildC registers its sequence before A releases the lock.
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;

        releaseSupersedeFirst!();
        const resA = yield* Fiber.join(buildA).pipe(Effect.result);
        const resB = yield* Fiber.join(buildB).pipe(Effect.result);
        const resC = yield* Fiber.join(buildC);
        expect(Result.isFailure(resA)).toBe(true);
        expect(Result.isFailure(resB)).toBe(true);
        expect(resC.status).toBe("ready");
        // Runner was called for A (3) and C (4), NEVER for obsolete middle B!
        expect(callCount).toBe(4);

        // Item 15: Live progress arrives WHILE compiling, and cancelCompile emits terminal build_updated.
        mode = "progress-cancel";
        const subOpened = yield* Deferred.make<void>();
        const progressArrived = yield* Deferred.make<void>();
        let sawProgress = false;
        const liveSub = yield* manuscripts.subscribe({ projectId: project.projectId }).pipe(
          Stream.tap((event) =>
            Effect.gen(function* () {
              if (event.type === "snapshot") {
                yield* Deferred.succeed(subOpened, undefined);
              }
              if (event.type === "build_progress") {
                sawProgress = true;
                yield* Deferred.succeed(progressArrived, undefined);
              }
            }),
          ),
          Stream.takeUntil(
            (event) =>
              sawProgress && event.type === "build_updated" && event.build.status !== "building",
          ),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* Deferred.await(subOpened);

        const runningBuild = yield* manuscripts
          .compile({ projectId: project.projectId, force: true })
          .pipe(Effect.forkChild);
        yield* Effect.promise(() => progressStartedPromise);
        // Progress MUST arrive at the subscriber BEFORE cancelCompile is invoked!
        yield* Deferred.await(progressArrived);

        const cancelled = yield* manuscripts.cancelCompile(project.projectId);
        expect(cancelled).toEqual({ cancelled: true });
        yield* Fiber.join(runningBuild).pipe(Effect.result);

        const collectedLive = yield* Fiber.join(liveSub);
        const lastEvent = [...collectedLive].at(-1);
        expect(lastEvent?.type).toBe("build_updated");
        if (lastEvent?.type === "build_updated") {
          expect(lastEvent.build.status).not.toBe("building");
        }

        // Item 11: Subscribe buffers deltas before snapshot so concurrent annotations are never lost.
        const snapSeen = yield* Deferred.make<void>();
        const subWithRace = yield* manuscripts.subscribe({ projectId: project.projectId }).pipe(
          Stream.tap((event) =>
            event.type === "snapshot" ? Deferred.succeed(snapSeen, undefined) : Effect.void,
          ),
          Stream.takeUntil(
            (event) =>
              event.type === "annotation_upserted" && event.annotation.comment === "Sentinel",
          ),
          Stream.runCollect,
          Effect.forkChild,
        );
        const racedNote = yield* annotations.create({
          projectId: project.projectId,
          key: resC.key!,
          kind: "text",
          page: 0,
          rect: [0.1, 0.1, 0.2, 0.2],
          comment: "Concurrent note",
        });
        yield* Deferred.await(snapSeen);
        const sentinelNote = yield* annotations.create({
          projectId: project.projectId,
          key: resC.key!,
          kind: "text",
          page: 0,
          rect: [0.2, 0.2, 0.3, 0.3],
          comment: "Sentinel",
        });
        const subItems = [...(yield* Fiber.join(subWithRace))];
        const firstSnap = subItems[0];
        expect(firstSnap?.type).toBe("snapshot");
        const seenIds = new Set<string>();
        if (firstSnap?.type === "snapshot") {
          for (const ann of firstSnap.snapshot.annotations) seenIds.add(ann.id);
        }
        for (const item of subItems.slice(1)) {
          if (item.type === "annotation_upserted") seenIds.add(item.annotation.id);
        }
        expect(seenIds.has(racedNote.id)).toBe(true);
        expect(seenIds.has(sentinelNote.id)).toBe(true);

        // Item 18: Artifact retention prunes superseded build directories after replacement commits.
        mode = "retention";
        const buildRoot = NodePath.join(
          workspace.stateDir,
          "papilot",
          "builds",
          NodeCrypto.createHash("sha256").update(project.projectId).digest("hex").slice(0, 24),
        );
        let latestKey = "";
        for (let i = 0; i < 4; i++) {
          const b = yield* manuscripts.compile({ projectId: project.projectId, force: true });
          expect(b.status).toBe("ready");
          latestKey = b.key!;
        }
        const remainingDirs = NodeFS.readdirSync(buildRoot, { withFileTypes: true })
          .filter((entry) => entry.isDirectory())
          .map((entry) => entry.name);
        expect(remainingDirs.length).toBeLessThanOrEqual(2);
        expect(remainingDirs).toContain(latestKey);
      }).pipe(Effect.provide(testLayer), Effect.ensuring(Effect.sync(() => workspace.cleanup())));
    },
  );

  it.live(
    "detects mid-build source edits (never caching stale PDFs), emits terminal build_updated when a cached replacement supersedes a building run, prunes cancelled build dirs, and reports cancelled: false when idle",
    () => {
      const workspace = createTestWorkspace("papilot-build-regressions-");
      const paperDir = writeDisposablePaper(NodePath.join(workspace.stateDir, "paper"));
      const project = workspace.addProject("proj-reg", paperDir, "Regression Paper");

      let runnerCalls = 0;
      let scenario: "mid-build-edit" | "cached-supersede" | "cancel-prune" = "mid-build-edit";
      let cachedSupersedeStarted: (() => void) | null = null;
      const cachedSupersedeStartedPromise = new Promise<void>((resolve) => {
        cachedSupersedeStarted = resolve;
      });
      let releaseCachedSupersede: (() => void) | null = null;

      let cancelPruneDir = "";
      let cancelPruneStarted: (() => void) | null = null;
      const cancelPruneStartedPromise = new Promise<void>((resolve) => {
        cancelPruneStarted = resolve;
      });

      const writeStubArtifacts = (outDir: string): CompileResult => {
        NodeFS.mkdirSync(outDir, { recursive: true });
        const pdfPath = NodePath.join(outDir, "main.pdf");
        const logPath = NodePath.join(outDir, "main.log");
        NodeFS.writeFileSync(pdfPath, "%PDF-1.4\n%%EOF\n");
        NodeFS.writeFileSync(logPath, "(./main.tex)\n");
        return {
          pdfPath,
          synctexPath: null,
          logPath,
          outDir,
          jobName: "main",
          warnings: [],
          errors: [],
          transcript: "",
          dependencies: ["main.tex"],
          seconds: 0.01,
        };
      };

      const compileRunner = async (opts: CompileOptions): Promise<CompileResult> => {
        runnerCalls += 1;
        if (scenario === "mid-build-edit") {
          const result = writeStubArtifacts(opts.outDir);
          if (runnerCalls === 1) {
            // Simulate a source edit landing while TeX is running.
            NodeFS.writeFileSync(
              NodePath.join(paperDir, "main.tex"),
              "\\documentclass{article}\n\\begin{document}\n\\section{Edited mid-build}\nUpdated.\n\\end{document}\n",
            );
          }
          return result;
        }

        if (scenario === "cached-supersede") {
          cachedSupersedeStarted?.();
          await new Promise<void>((resolve) => {
            releaseCachedSupersede = resolve;
          });
          throw new BuildCancelledError();
        }

        if (scenario === "cancel-prune") {
          cancelPruneDir = opts.outDir;
          NodeFS.mkdirSync(opts.outDir, { recursive: true });
          NodeFS.writeFileSync(NodePath.join(opts.outDir, "partial.aux"), "partial\n");
          cancelPruneStarted?.();
          await new Promise<void>((resolve) => {
            if (opts.signal?.aborted) {
              resolve();
              return;
            }
            opts.signal?.addEventListener("abort", () => resolve(), { once: true });
          });
          throw new BuildCancelledError();
        }

        return writeStubArtifacts(opts.outDir);
      };

      const testLayer = makePapilotTestLayer(workspace, {
        compileRunner,
        progressCoalesceMs: 0,
      });

      return Effect.gen(function* () {
        const manuscripts = yield* ManuscriptService;

        // Item L (idle before any build): cancelCompile reports { cancelled: false }.
        const cancelBeforeBuild = yield* manuscripts.cancelCompile(project.projectId);
        expect(cancelBeforeBuild).toEqual({ cancelled: false });

        // Item C: mid-build edit marks build non-current and forces the next compile to rerun.
        const staleBuild = yield* manuscripts.compile({ projectId: project.projectId });
        expect(staleBuild.status).toBe("ready");
        expect(staleBuild.current).toBe(false);
        expect(runnerCalls).toBe(1);

        const freshBuild = yield* manuscripts.compile({ projectId: project.projectId });
        expect(freshBuild.status).toBe("ready");
        expect(freshBuild.current).toBe(true);
        expect(freshBuild.key).not.toBe(staleBuild.key);
        expect(runnerCalls).toBe(2);

        // Item L (idle after completed build): cancelCompile reports { cancelled: false }.
        const cancelAfterBuild = yield* manuscripts.cancelCompile(project.projectId);
        expect(cancelAfterBuild).toEqual({ cancelled: false });

        // Item F: Build A publishes "building", is superseded by cached Build B; subscriber receives terminal ready event.
        scenario = "cached-supersede";
        const subFReady = yield* Deferred.make<void>();
        let sawBuildingF = false;
        const subF = yield* manuscripts.subscribe({ projectId: project.projectId }).pipe(
          Stream.tap((event) =>
            Effect.gen(function* () {
              if (event.type === "snapshot") {
                yield* Deferred.succeed(subFReady, undefined);
              }
              if (event.type === "build_updated" && event.build.status === "building") {
                sawBuildingF = true;
              }
            }),
          ),
          Stream.takeUntil(
            (event) =>
              sawBuildingF && event.type === "build_updated" && event.build.status === "ready",
          ),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* Deferred.await(subFReady);

        const buildAFiber = yield* manuscripts
          .compile({ projectId: project.projectId, force: true })
          .pipe(Effect.forkChild);
        yield* Effect.promise(() => cachedSupersedeStartedPromise);

        const buildBFiber = yield* manuscripts
          .compile({ projectId: project.projectId, force: false })
          .pipe(Effect.forkChild);
        yield* Effect.yieldNow;
        releaseCachedSupersede!();

        const resA = yield* Fiber.join(buildAFiber).pipe(Effect.result);
        const resB = yield* Fiber.join(buildBFiber);
        expect(Result.isFailure(resA)).toBe(true);
        expect(resB.status).toBe("ready");
        expect(resB.key).toBe(freshBuild.key);
        const eventsF = [...(yield* Fiber.join(subF))];
        const terminalF = eventsF.at(-1);
        expect(terminalF?.type).toBe("build_updated");
        if (terminalF?.type === "build_updated") {
          expect(terminalF.build.status).toBe("ready");
          expect(terminalF.build.key).toBe(freshBuild.key);
        }

        // Item H: cancelling a build removes its partial outDir from disk.
        scenario = "cancel-prune";
        const cancelPruneFiber = yield* manuscripts
          .compile({ projectId: project.projectId, force: true })
          .pipe(Effect.forkChild);
        yield* Effect.promise(() => cancelPruneStartedPromise);
        expect(NodeFS.existsSync(cancelPruneDir)).toBe(true);

        const cancelRes = yield* manuscripts.cancelCompile(project.projectId);
        expect(cancelRes).toEqual({ cancelled: true });
        yield* Fiber.join(cancelPruneFiber).pipe(Effect.result);
        expect(NodeFS.existsSync(cancelPruneDir)).toBe(false);
      }).pipe(Effect.provide(testLayer), Effect.ensuring(Effect.sync(() => workspace.cleanup())));
    },
  );

  it.live(
    "closes the pre-spawn supersede/cancel race between sequence check and controller registration",
    () => {
      const workspace = createTestWorkspace("papilot-build-prespawn-");
      const paperDir = writeDisposablePaper(NodePath.join(workspace.stateDir, "paper"));
      const project = workspace.addProject("proj-prespawn", paperDir, "Pre-Spawn Race Paper");

      let runnerCalls = 0;
      let cancelHook: (() => Effect.Effect<unknown>) | null = null;
      let hookTriggered = false;

      const interceptedEventsLayer = Layer.effect(
        ManuscriptEvents.ManuscriptEvents,
        Effect.gen(function* () {
          const base = yield* ManuscriptEvents.ManuscriptEvents;
          return ManuscriptEvents.ManuscriptEvents.of({
            ...base,
            publish: (projectId, payload) =>
              Effect.gen(function* () {
                const published = yield* base.publish(projectId, payload);
                if (
                  !hookTriggered &&
                  payload.type === "build_updated" &&
                  payload.build.status === "building" &&
                  cancelHook
                ) {
                  hookTriggered = true;
                  yield* cancelHook();
                }
                return published;
              }),
          });
        }),
      ).pipe(Layer.provide(ManuscriptEvents.layer));

      const baseDeps = Layer.mergeAll(
        makeTestHostLayer(workspace),
        ServerExtensions.layerProjectLifecycleHooks,
        PapilotSqlite.layerMemory,
        interceptedEventsLayer,
      );

      const serviceLayer = makeManuscriptLayer({
        compileRunner: async (opts) => {
          runnerCalls += 1;
          NodeFS.mkdirSync(opts.outDir, { recursive: true });
          const pdfPath = NodePath.join(opts.outDir, "main.pdf");
          const logPath = NodePath.join(opts.outDir, "main.log");
          NodeFS.writeFileSync(pdfPath, "%PDF-1.4\n%%EOF\n");
          NodeFS.writeFileSync(logPath, "(./main.tex)\n");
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
        progressCoalesceMs: 0,
      }).pipe(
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
        cancelHook = () =>
          Effect.gen(function* () {
            yield* Effect.forkChild(
              manuscripts.cancelCompile(project.projectId).pipe(Effect.ignore),
            );
            yield* Effect.yieldNow;
          });

        const subReady = yield* Deferred.make<void>();
        const subFiber = yield* manuscripts.subscribe({ projectId: project.projectId }).pipe(
          Stream.tap((event) =>
            event.type === "snapshot" ? Deferred.succeed(subReady, undefined) : Effect.void,
          ),
          Stream.takeUntil(
            (event) => event.type === "build_updated" && event.build.status !== "building",
          ),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* Deferred.await(subReady);

        // Cancel fires synchronously inside events.publish("building") — strictly after the
        // pre-publish sequence check and strictly before controller registration / runner spawn.
        const preSpawnRes = yield* manuscripts
          .compile({ projectId: project.projectId, force: true })
          .pipe(Effect.result);
        expect(hookTriggered).toBe(true);
        expect(Result.isFailure(preSpawnRes)).toBe(true);
        expect(runnerCalls).toBe(0);

        const events = [...(yield* Fiber.join(subFiber))];
        const terminal = events.at(-1);
        expect(terminal?.type).toBe("build_updated");
        if (terminal?.type === "build_updated") {
          expect(terminal.build.status).not.toBe("building");
        }
      }).pipe(
        Effect.provide(serviceLayer),
        Effect.ensuring(Effect.sync(() => workspace.cleanup())),
      );
    },
  );

  it.live(
    "publishes terminal idle when a superseding build is interrupted while the prior runner is still shutting down",
    () => {
      const workspace = createTestWorkspace("papilot-build-supersede-int-");
      const paperDir = writeDisposablePaper(NodePath.join(workspace.stateDir, "paper"), {
        "a.tex": "\\documentclass{article}\n\\begin{document}\nDoc A\n\\end{document}\n",
      });
      const project = workspace.addProject("proj-sup-int", paperDir, "Supersede Interrupt Paper");

      let startedA: (() => void) | null = null;
      const startedAPromise = new Promise<void>((resolve) => {
        startedA = resolve;
      });
      let abortedA: (() => void) | null = null;
      const abortedAPromise = new Promise<void>((resolve) => {
        abortedA = resolve;
      });
      let releaseA: (() => void) | null = null;

      const testLayer = makePapilotTestLayer(workspace, {
        compileRunner: async (opts) => {
          startedA?.();
          await new Promise<void>((resolve) => {
            opts.signal?.addEventListener(
              "abort",
              () => {
                releaseA = resolve;
                abortedA?.();
              },
              { once: true },
            );
          });
          throw new BuildCancelledError();
        },
        progressCoalesceMs: 0,
      });

      return Effect.gen(function* () {
        const manuscripts = yield* ManuscriptService;
        yield* manuscripts.configurePaper({ projectId: project.projectId, main: "a.tex" });

        const subFReady = yield* Deferred.make<void>();
        let sawBuilding = false;
        const subF = yield* manuscripts.subscribe({ projectId: project.projectId }).pipe(
          Stream.tap((event) =>
            Effect.gen(function* () {
              if (event.type === "snapshot") {
                yield* Deferred.succeed(subFReady, undefined);
              }
              if (event.type === "build_updated" && event.build.status === "building") {
                sawBuilding = true;
              }
            }),
          ),
          Stream.takeUntil(
            (event) =>
              sawBuilding && event.type === "build_updated" && event.build.status !== "building",
          ),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* Deferred.await(subFReady);

        const buildAFiber = yield* manuscripts
          .compile({ projectId: project.projectId, force: true })
          .pipe(Effect.forkChild);
        yield* Effect.promise(() => startedAPromise);

        const buildBFiber = yield* manuscripts
          .compile({ projectId: project.projectId, force: true })
          .pipe(Effect.forkChild);
        yield* Effect.promise(() => abortedAPromise);

        // Interrupt B BEFORE A finishes shutting down; A (the last fiber to exit) must publish terminal idle.
        yield* Fiber.interrupt(buildBFiber);
        releaseA!();
        const resA = yield* Fiber.join(buildAFiber).pipe(Effect.result);
        expect(Result.isFailure(resA)).toBe(true);

        const collected = yield* Fiber.join(subF).pipe(Effect.timeoutOption("1 second"));
        expect(Option.isSome(collected)).toBe(true);
        const terminalF = Option.isSome(collected) ? [...collected.value].at(-1) : undefined;
        expect(terminalF?.type).toBe("build_updated");
        const snapAfterInterrupt = yield* manuscripts.getSnapshot({ projectId: project.projectId });
        expect(snapAfterInterrupt.build).toEqual({ status: "idle", current: false });
        if (terminalF?.type === "build_updated") {
          // Terminal event must match getSnapshot().build identically (no stray document field).
          expect(terminalF.build).toEqual(snapAfterInterrupt.build);
        }
      }).pipe(Effect.provide(testLayer), Effect.ensuring(Effect.sync(() => workspace.cleanup())));
    },
  );

  it.live(
    "refuses to cache a stale PDF when a recorder-only dependency is deleted mid-build or before a cached compile",
    () => {
      const workspace = createTestWorkspace("papilot-build-dep-del-");
      const paperDir = writeDisposablePaper(NodePath.join(workspace.stateDir, "paper"), {
        "a.tex": "\\documentclass{article}\n\\begin{document}\nDoc A\n\\end{document}\n",
        "fig.png": "PNG-BYTES",
      });
      const project = workspace.addProject("proj-dep-del", paperDir, "Dep Delete Paper");

      let runnerCalls = 0;
      let includeFigInFls = true;
      const testLayer = makePapilotTestLayer(workspace, {
        compileRunner: async (opts) => {
          runnerCalls += 1;
          NodeFS.mkdirSync(opts.outDir, { recursive: true });
          const jobName = NodePath.posix.basename(opts.mainFile, ".tex");
          const pdfPath = NodePath.join(opts.outDir, `${jobName}.pdf`);
          const logPath = NodePath.join(opts.outDir, `${jobName}.log`);
          const flsPath = NodePath.join(opts.outDir, `${jobName}.fls`);
          const fdbPath = NodePath.join(opts.outDir, `${jobName}.fdb_latexmk`);
          NodeFS.writeFileSync(pdfPath, `%PDF-1.4\n% ${opts.mainFile}\n%%EOF\n`);
          NodeFS.writeFileSync(logPath, `(./${opts.mainFile})\n`);
          NodeFS.writeFileSync(
            flsPath,
            includeFigInFls
              ? `PWD ${opts.cwd}\nINPUT ./${opts.mainFile}\nINPUT ./fig.png\n`
              : `PWD ${opts.cwd}\nINPUT ./${opts.mainFile}\n`,
          );
          NodeFS.writeFileSync(
            fdbPath,
            minimalFdb(
              includeFigInFls ? [`./${opts.mainFile}`, "./fig.png"] : [`./${opts.mainFile}`],
            ),
          );
          if (runnerCalls === 2) {
            // Forced build where TeX consumed fig.png and fig.png was deleted before TeX exited.
            NodeFS.rmSync(NodePath.join(paperDir, "fig.png"), { force: true });
          }
          const collected = await collectBuildDependencies({
            flsPath,
            fdbPath,
            cwd: opts.cwd,
            workspaceRoot: opts.workspaceRoot ?? opts.cwd,
            outDir: opts.outDir,
          });
          return {
            pdfPath,
            synctexPath: null,
            logPath,
            outDir: opts.outDir,
            jobName,
            warnings: [],
            errors: [],
            transcript: "",
            dependencies: collected.dependencies,
            recordedInputs: collected.recordedInputs,
            unresolvableDependencies: collected.unresolvable,
            dependencyCwd: collected.cwd,
            dependenciesCacheable: collected.cacheable,
            seconds: 0.01,
          };
        },
        progressCoalesceMs: 0,
      });

      return Effect.gen(function* () {
        const manuscripts = yield* ManuscriptService;
        yield* manuscripts.configurePaper({ projectId: project.projectId, main: "a.tex" });

        const firstGood = yield* manuscripts.compile({ projectId: project.projectId });
        expect(firstGood.status).toBe("ready");
        expect(firstGood.current).toBe(true);
        expect(runnerCalls).toBe(1);

        const staleAfterDelete = yield* manuscripts.compile({
          projectId: project.projectId,
          force: true,
        });
        expect(staleAfterDelete.status).toBe("ready");
        expect(staleAfterDelete.current).toBe(false);
        expect(runnerCalls).toBe(2);

        NodeFS.writeFileSync(NodePath.join(paperDir, "fig.png"), "PNG-BYTES-V2");
        const rebuiltAfterDelete = yield* manuscripts.compile({ projectId: project.projectId });
        expect(rebuiltAfterDelete.status).toBe("ready");
        expect(rebuiltAfterDelete.current).toBe(true);
        expect(rebuiltAfterDelete.key).not.toBe(staleAfterDelete.key);
        expect(runnerCalls).toBe(3);

        // Deleting a previously recorded dependency before a non-forced compile is also a cache miss.
        NodeFS.rmSync(NodePath.join(paperDir, "fig.png"), { force: true });
        includeFigInFls = false;
        const rebuiltAfterPreDelete = yield* manuscripts.compile({ projectId: project.projectId });
        expect(rebuiltAfterPreDelete.status).toBe("ready");
        expect(rebuiltAfterPreDelete.current).toBe(true);
        expect(rebuiltAfterPreDelete.key).not.toBe(rebuiltAfterDelete.key);
        expect(runnerCalls).toBe(4);
      }).pipe(Effect.provide(testLayer), Effect.ensuring(Effect.sync(() => workspace.cleanup())));
    },
  );

  it.live(
    "scopes latest build resolution strictly to the active document instead of falling back to another document",
    () => {
      const workspace = createTestWorkspace("papilot-build-active-doc-");
      const paperDir = writeDisposablePaper(NodePath.join(workspace.stateDir, "paper"), {
        "a.tex": "\\documentclass{article}\n\\begin{document}\nDoc A\n\\end{document}\n",
        "b.tex": "\\documentclass{article}\n\\begin{document}\nDoc B\n\\end{document}\n",
      });
      const project = workspace.addProject("proj-active-doc", paperDir, "Active Doc Paper");

      const testLayer = makePapilotTestLayer(workspace, {
        compileRunner: async (opts) => {
          NodeFS.mkdirSync(opts.outDir, { recursive: true });
          const jobName = NodePath.posix.basename(opts.mainFile, ".tex");
          const pdfPath = NodePath.join(opts.outDir, `${jobName}.pdf`);
          const logPath = NodePath.join(opts.outDir, `${jobName}.log`);
          NodeFS.writeFileSync(pdfPath, `%PDF-1.4\n% ${opts.mainFile}\n%%EOF\n`);
          NodeFS.writeFileSync(logPath, `(./${opts.mainFile})\n`);
          return {
            pdfPath,
            synctexPath: null,
            logPath,
            outDir: opts.outDir,
            jobName,
            warnings: [],
            errors: [],
            transcript: "",
            dependencies: [opts.mainFile],
            seconds: 0.01,
          };
        },
        progressCoalesceMs: 0,
      });

      return Effect.gen(function* () {
        const manuscripts = yield* ManuscriptService;
        yield* manuscripts.configurePaper({ projectId: project.projectId, main: "a.tex" });

        const builtA = yield* manuscripts.compile({ projectId: project.projectId });
        expect(builtA.status).toBe("ready");
        const latestA = yield* manuscripts.resolveBuildArtifact(project.projectId, "latest");
        expect(latestA?.document).toBe("a.tex");
        expect(latestA?.buildKey).toBe(builtA.key);

        yield* manuscripts.chooseDocument({ projectId: project.projectId, document: "b.tex" });

        const latestB = yield* manuscripts.resolveBuildArtifact(project.projectId, "latest");
        expect(latestB).toBeNull();
        const snapB = yield* manuscripts.getSnapshot({ projectId: project.projectId });
        expect(snapB.build.status).toBe("idle");
        const problemsB = yield* manuscripts.getProblems({ projectId: project.projectId });
        expect(problemsB.status).toBe("idle");
        const explicitA = yield* manuscripts.resolveBuildArtifact(project.projectId, builtA.key!);
        expect(explicitA?.document).toBe("a.tex");
      }).pipe(Effect.provide(testLayer), Effect.ensuring(Effect.sync(() => workspace.cleanup())));
    },
  );

  it.live(
    "refuses to cache stale builds when an in-workspace symlink target or a '..'-prefixed filename is removed mid-build or before cache lookup",
    () => {
      const workspace = createTestWorkspace("papilot-build-symlink-dotdot-");
      const paperDir = writeDisposablePaper(NodePath.join(workspace.stateDir, "paper"), {
        "main.tex": "\\documentclass{article}\n\\begin{document}\nHi.\n\\end{document}\n",
        "real-target.png": "IMG-V1",
        "..fig.png": "DOTDOT-V1",
      });
      NodeFS.symlinkSync(
        NodePath.join(paperDir, "real-target.png"),
        NodePath.join(paperDir, "linked-fig.png"),
      );
      const project = workspace.addProject("proj-sym-dd", paperDir, "Symlink & DotDot Paper");

      let runnerCalls = 0;
      let deleteAction: "none" | "symlink-target" | "dotdot-file" = "none";
      const testLayer = makePapilotTestLayer(workspace, {
        compileRunner: async (opts) => {
          runnerCalls += 1;
          NodeFS.mkdirSync(opts.outDir, { recursive: true });
          const pdfPath = NodePath.join(opts.outDir, "main.pdf");
          const logPath = NodePath.join(opts.outDir, "main.log");
          const flsPath = NodePath.join(opts.outDir, "main.fls");
          const fdbPath = NodePath.join(opts.outDir, "main.fdb_latexmk");
          NodeFS.writeFileSync(pdfPath, "%PDF-1.4\n%%EOF\n");
          NodeFS.writeFileSync(logPath, "(./main.tex)\n");
          NodeFS.writeFileSync(
            flsPath,
            `PWD ${opts.cwd}\nINPUT ./main.tex\nINPUT ./linked-fig.png\nINPUT ./..fig.png\n`,
          );
          NodeFS.writeFileSync(
            fdbPath,
            minimalFdb(["./main.tex", "./linked-fig.png", "./..fig.png"]),
          );
          if (deleteAction === "symlink-target") {
            NodeFS.rmSync(NodePath.join(paperDir, "real-target.png"), { force: true });
          } else if (deleteAction === "dotdot-file") {
            NodeFS.rmSync(NodePath.join(paperDir, "..fig.png"), { force: true });
          }
          const collected = await collectBuildDependencies({
            flsPath,
            fdbPath,
            cwd: opts.cwd,
            workspaceRoot: opts.workspaceRoot ?? opts.cwd,
            outDir: opts.outDir,
          });
          return {
            pdfPath,
            synctexPath: null,
            logPath,
            outDir: opts.outDir,
            jobName: "main",
            warnings: [],
            errors: [],
            transcript: "",
            dependencies: collected.dependencies,
            recordedInputs: collected.recordedInputs,
            unresolvableDependencies: collected.unresolvable,
            dependencyCwd: collected.cwd,
            dependenciesCacheable: collected.cacheable,
            seconds: 0.01,
          };
        },
        progressCoalesceMs: 0,
      });

      return Effect.gen(function* () {
        const manuscripts = yield* ManuscriptService;

        // Baseline cached build with both linked-fig.png -> real-target.png and ..fig.png present.
        const baseline = yield* manuscripts.compile({ projectId: project.projectId });
        expect(baseline.status).toBe("ready");
        expect(baseline.current).toBe(true);
        expect(runnerCalls).toBe(1);

        // Case 1a: In-workspace symlink target removed mid-build (leaving linked-fig.png dangling).
        deleteAction = "symlink-target";
        const staleSymlink = yield* manuscripts.compile({
          projectId: project.projectId,
          force: true,
        });
        expect(staleSymlink.status).toBe("ready");
        expect(staleSymlink.current).toBe(false);
        expect(runnerCalls).toBe(2);

        // Restoring the target and compiling (non-forced) MUST miss cache and rerun.
        deleteAction = "none";
        NodeFS.writeFileSync(NodePath.join(paperDir, "real-target.png"), "IMG-V2");
        const rebuiltSymlink = yield* manuscripts.compile({ projectId: project.projectId });
        expect(rebuiltSymlink.status).toBe("ready");
        expect(rebuiltSymlink.current).toBe(true);
        expect(rebuiltSymlink.key).not.toBe(staleSymlink.key);
        expect(runnerCalls).toBe(3);

        // Case 1b: Valid workspace filename '..fig.png' removed mid-build.
        deleteAction = "dotdot-file";
        const staleDotDot = yield* manuscripts.compile({
          projectId: project.projectId,
          force: true,
        });
        expect(staleDotDot.status).toBe("ready");
        expect(staleDotDot.current).toBe(false);
        expect(runnerCalls).toBe(4);

        deleteAction = "none";
        NodeFS.writeFileSync(NodePath.join(paperDir, "..fig.png"), "DOTDOT-V2");
        const rebuiltDotDot = yield* manuscripts.compile({ projectId: project.projectId });
        expect(rebuiltDotDot.status).toBe("ready");
        expect(rebuiltDotDot.current).toBe(true);
        expect(rebuiltDotDot.key).not.toBe(staleDotDot.key);
        expect(runnerCalls).toBe(5);

        // Case 1c: Removing symlink target between non-forced builds is also a cache miss.
        NodeFS.rmSync(NodePath.join(paperDir, "real-target.png"), { force: true });
        const missAfterDangling = yield* manuscripts.compile({ projectId: project.projectId });
        expect(missAfterDangling.status).toBe("ready");
        expect(missAfterDangling.current).toBe(false);
        expect(runnerCalls).toBe(6);
      }).pipe(Effect.provide(testLayer), Effect.ensuring(Effect.sync(() => workspace.cleanup())));
    },
  );

  it.effect(
    "recovers from synchronous runner defects and fails independently scoped callers when the service scope closes",
    () => {
      const workspace = createTestWorkspace("papilot-build-dead-actor-");
      const paperDir = writeDisposablePaper(NodePath.join(workspace.stateDir, "paper"), {
        "main.tex":
          "\\documentclass{article}\n\\begin{document}\nDefect Recovery.\n\\end{document}\n",
      });
      const project = workspace.addProject("proj-defect", paperDir, "Defect Paper");

      // Part A: synchronous throw inside compileRunner must fail the caller cleanly,
      // emit a terminal event, and keep the actor healthy for subsequent compiles.
      let callCount = 0;
      const defectLayer = makePapilotTestLayer(workspace, {
        compileRunner: (opts) => {
          callCount += 1;
          if (callCount === 1) {
            throw new Error("synchronous runner defect");
          }
          NodeFS.mkdirSync(opts.outDir, { recursive: true });
          const pdfPath = NodePath.join(opts.outDir, "main.pdf");
          const logPath = NodePath.join(opts.outDir, "main.log");
          NodeFS.writeFileSync(pdfPath, "%PDF-1.4\n%%EOF\n");
          NodeFS.writeFileSync(logPath, "(./main.tex)\n");
          return Promise.resolve({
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
          });
        },
        progressCoalesceMs: 0,
      });

      return Effect.gen(function* () {
        yield* Effect.gen(function* () {
          const manuscripts = yield* ManuscriptService;
          const subReady = yield* Deferred.make<void>();
          const subFiber = yield* manuscripts.subscribe({ projectId: project.projectId }).pipe(
            Stream.tap((event) =>
              event.type === "snapshot" ? Deferred.succeed(subReady, undefined) : Effect.void,
            ),
            Stream.takeUntil(
              (event) => event.type === "build_updated" && event.build.status !== "building",
            ),
            Stream.runCollect,
            Effect.forkChild,
          );
          yield* Deferred.await(subReady);

          const first = yield* manuscripts
            .compile({ projectId: project.projectId, force: true })
            .pipe(Effect.result);
          expect(Result.isFailure(first)).toBe(true);
          if (Result.isFailure(first)) {
            expect(first.failure.code).toBe("internal_error");
          }

          const collected = [...(yield* Fiber.join(subFiber))];
          const terminal = collected.at(-1);
          expect(terminal?.type).toBe("build_updated");
          if (terminal?.type === "build_updated") {
            expect(terminal.build.status).toBe("idle");
          }

          // The next two compiles must still reach the runner and succeed.
          const second = yield* manuscripts.compile({ projectId: project.projectId, force: true });
          expect(second.status).toBe("ready");
          const third = yield* manuscripts.compile({ projectId: project.projectId, force: true });
          expect(third.status).toBe("ready");
          expect(third.key).not.toBe(second.key);
          expect(callCount).toBe(3);
        }).pipe(Effect.provide(defectLayer));

        // Part B: closing the service scope while a compile is blocked must abort the live runner
        // and promptly fail an independently scoped caller.
        let startedResolve: (() => void) | null = null;
        const runnerStarted = new Promise<void>((resolve) => {
          startedResolve = resolve;
        });
        let capturedSignal: AbortSignal | undefined;
        const scopedLayer = makePapilotTestLayer(workspace, {
          compileRunner: (opts) => {
            capturedSignal = opts.signal;
            startedResolve?.();
            return new Promise<CompileResult>(() => {
              // Deliberately never resolves on its own so scope close must wake the caller.
            });
          },
          progressCoalesceMs: 0,
        });

        const serviceScope = yield* Scope.make();
        const serviceContext = yield* Layer.buildWithScope(scopedLayer, serviceScope);
        const scopedManuscripts = yield* ManuscriptService.pipe(Effect.provide(serviceContext));

        const callerFiber = yield* scopedManuscripts
          .compile({ projectId: project.projectId, force: true })
          .pipe(Effect.result, Effect.forkChild);

        yield* Effect.promise(() => runnerStarted);
        expect(capturedSignal?.aborted).toBe(false);

        yield* Scope.close(serviceScope, Exit.void);
        expect(capturedSignal?.aborted).toBe(true);

        const callerResult = yield* Fiber.join(callerFiber);
        expect(Result.isFailure(callerResult)).toBe(true);
        if (Result.isFailure(callerResult)) {
          expect(callerResult.failure.code).toBe("conflict");
        }
      }).pipe(Effect.ensuring(Effect.sync(() => workspace.cleanup())));
    },
  );

  it.effect(
    "invalidates build cache when a live in-workspace symlink is retargeted to different bytes while the old target still exists",
    () => {
      const workspace = createTestWorkspace("papilot-build-retarget-sym-");
      const paperDir = writeDisposablePaper(NodePath.join(workspace.stateDir, "paper"), {
        "main.tex": "\\documentclass{article}\n\\begin{document}\nSymlink.\n\\end{document}\n",
        "target1.png": "IMAGE-VERSION-1",
        "target2.png": "IMAGE-VERSION-2",
      });
      const linkPath = NodePath.join(paperDir, "linked-fig.png");
      NodeFS.symlinkSync(NodePath.join(paperDir, "target1.png"), linkPath);
      const project = workspace.addProject("proj-retarget", paperDir, "Retarget Symlink Paper");

      let runnerCalls = 0;
      const testLayer = makePapilotTestLayer(workspace, {
        compileRunner: async (opts) => {
          runnerCalls += 1;
          NodeFS.mkdirSync(opts.outDir, { recursive: true });
          const pdfPath = NodePath.join(opts.outDir, "main.pdf");
          const logPath = NodePath.join(opts.outDir, "main.log");
          const flsPath = NodePath.join(opts.outDir, "main.fls");
          NodeFS.writeFileSync(pdfPath, `%PDF-1.4\n% build ${runnerCalls}\n%%EOF\n`);
          NodeFS.writeFileSync(logPath, "(./main.tex)\n");
          NodeFS.writeFileSync(
            flsPath,
            [`PWD ${opts.workspaceRoot}`, "INPUT ./main.tex", "INPUT ./linked-fig.png", ""].join(
              "\n",
            ),
          );
          NodeFS.writeFileSync(
            NodePath.join(opts.outDir, "main.fdb_latexmk"),
            minimalFdb(["./main.tex", "./linked-fig.png"]),
          );
          const collected = await collectBuildDependencies({
            flsPath,
            fdbPath: NodePath.join(opts.outDir, "main.fdb_latexmk"),
            cwd: opts.cwd,
            workspaceRoot: opts.workspaceRoot ?? opts.cwd,
            outDir: opts.outDir,
          });
          const depList = Array.isArray(collected) ? collected : collected.dependencies;
          return {
            pdfPath,
            synctexPath: null,
            logPath,
            outDir: opts.outDir,
            jobName: "main",
            warnings: [],
            errors: [],
            transcript: "",
            dependencies: depList,
            ...(Array.isArray(collected)
              ? {}
              : {
                  recordedInputs: collected.recordedInputs,
                  unresolvableDependencies: collected.unresolvable,
                  dependencyCwd: collected.cwd,
                  dependenciesCacheable: collected.cacheable,
                }),
            seconds: 0.01,
          };
        },
        progressCoalesceMs: 0,
      });

      return Effect.gen(function* () {
        const manuscripts = yield* ManuscriptService;
        const first = yield* manuscripts.compile({ projectId: project.projectId });
        expect(first.status).toBe("ready");
        expect(first.current).toBe(true);
        expect(runnerCalls).toBe(1);

        // Retarget linked-fig.png to target2.png while keeping target1.png intact on disk.
        NodeFS.unlinkSync(linkPath);
        NodeFS.symlinkSync(NodePath.join(paperDir, "target2.png"), linkPath);

        const second = yield* manuscripts.compile({ projectId: project.projectId });
        expect(second.status).toBe("ready");
        expect(second.current).toBe(true);
        expect(second.key).not.toBe(first.key);
        expect(runnerCalls).toBe(2);
      }).pipe(Effect.provide(testLayer), Effect.ensuring(Effect.sync(() => workspace.cleanup())));
    },
  );

  it.effect(
    "refuses to commit ready when cancelCompile is acknowledged during post-compile log reading",
    () => {
      const workspace = createTestWorkspace("papilot-build-post-cancel-");
      const paperDir = writeDisposablePaper(NodePath.join(workspace.stateDir, "paper"), {
        "main.tex": "\\documentclass{article}\n\\begin{document}\nPost Cancel.\n\\end{document}\n",
      });
      const project = workspace.addProject("proj-post-cancel", paperDir, "Post Cancel Paper");

      let logReadStartedResolve: (() => void) | null = null;
      const logReadStarted = new Promise<void>((resolve) => {
        logReadStartedResolve = resolve;
      });
      let releaseLogRead: (() => void) | null = null;
      const logReadGate = new Promise<void>((resolve) => {
        releaseLogRead = resolve;
      });

      const testLayer = makePapilotTestLayer(workspace, {
        compileRunner: async (opts) => {
          NodeFS.mkdirSync(opts.outDir, { recursive: true });
          const pdfPath = NodePath.join(opts.outDir, "main.pdf");
          const logPath = NodePath.join(opts.outDir, "main.log");
          NodeFS.writeFileSync(pdfPath, "%PDF-1.4\n%%EOF\n");
          NodeFS.writeFileSync(logPath, "(./main.tex)\n");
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
        readFile: async (filePath, maxBytes) => {
          if (filePath.endsWith(".log")) {
            logReadStartedResolve?.();
            await logReadGate;
          }
          return readBoundedFile(filePath, maxBytes);
        },
        progressCoalesceMs: 0,
      });

      return Effect.gen(function* () {
        const manuscripts = yield* ManuscriptService;
        const subReady = yield* Deferred.make<void>();
        const subFiber = yield* manuscripts.subscribe({ projectId: project.projectId }).pipe(
          Stream.tap((event) =>
            event.type === "snapshot" ? Deferred.succeed(subReady, undefined) : Effect.void,
          ),
          Stream.takeUntil(
            (event) => event.type === "build_updated" && event.build.status !== "building",
          ),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* Deferred.await(subReady);

        const compileFiber = yield* manuscripts
          .compile({ projectId: project.projectId, force: true })
          .pipe(Effect.result, Effect.forkChild);

        yield* Effect.promise(() => logReadStarted);
        const cancelRes = yield* manuscripts.cancelCompile(project.projectId);
        expect(cancelRes).toEqual({ cancelled: true });

        releaseLogRead?.();
        const compileOutcome = yield* Fiber.join(compileFiber);
        expect(Result.isFailure(compileOutcome)).toBe(true);
        if (Result.isFailure(compileOutcome)) {
          expect(compileOutcome.failure.code).toBe("conflict");
        }

        const snap = yield* manuscripts.getSnapshot({ projectId: project.projectId });
        expect(snap.build).toEqual({ status: "idle", current: false });

        const streamEvents = [...(yield* Fiber.join(subFiber))];
        const terminal = streamEvents.at(-1);
        expect(terminal?.type).toBe("build_updated");
        if (terminal?.type === "build_updated") {
          expect(terminal.build).toEqual({ status: "idle", current: false });
        }
      }).pipe(Effect.provide(testLayer), Effect.ensuring(Effect.sync(() => workspace.cleanup())));
    },
  );

  it.effect(
    "keeps subscribers on the newly configured root document when configurePaper switches roots mid-build",
    () => {
      const workspace = createTestWorkspace("papilot-build-root-switch-");
      const paperDir = writeDisposablePaper(NodePath.join(workspace.stateDir, "paper"), {
        "main.tex": "\\documentclass{article}\n\\begin{document}\nMain.\n\\end{document}\n",
        "two.tex": "\\documentclass{article}\n\\begin{document}\nTwo.\n\\end{document}\n",
      });
      const project = workspace.addProject("proj-root-switch", paperDir, "Root Switch Paper");

      let runnerStartedResolve: (() => void) | null = null;
      const runnerStarted = new Promise<void>((resolve) => {
        runnerStartedResolve = resolve;
      });
      let releaseRunner: (() => void) | null = null;
      const runnerGate = new Promise<void>((resolve) => {
        releaseRunner = resolve;
      });

      const testLayer = makePapilotTestLayer(workspace, {
        compileRunner: async () => {
          runnerStartedResolve?.();
          await runnerGate;
          // Deliberately reject with a TeX BuildError even after abort to verify root switch
          // never publishes main.tex's failure over two.tex's idle state.
          throw new BuildError(
            "pdflatex failed on main.tex",
            ["main.tex:2: Undefined control sequence"],
            "! Undefined control sequence.\nl.2 \\oops\n",
          );
        },
        progressCoalesceMs: 0,
      });

      return Effect.gen(function* () {
        const manuscripts = yield* ManuscriptService;
        const events = yield* ManuscriptEvents.ManuscriptEvents;
        yield* manuscripts.configurePaper({ projectId: project.projectId, main: "main.tex" });

        const subReady = yield* Deferred.make<void>();
        const fenceDone = yield* Deferred.make<void>();
        const receivedBuilds: ManuscriptBuild[] = [];
        const subFiber = yield* manuscripts.subscribe({ projectId: project.projectId }).pipe(
          Stream.runForEach((event) =>
            Effect.gen(function* () {
              if (event.type === "snapshot") {
                receivedBuilds.push(event.snapshot.build);
                yield* Deferred.succeed(subReady, undefined);
              } else if (event.type === "build_updated") {
                receivedBuilds.push(event.build);
              } else if (event.type === "outline_updated" && event.outline?.signature === "fence") {
                yield* Deferred.succeed(fenceDone, undefined);
              }
            }),
          ),
          Effect.forkChild,
        );
        yield* Deferred.await(subReady);

        const compileFiber = yield* manuscripts
          .compile({ projectId: project.projectId, force: true })
          .pipe(Effect.result, Effect.forkChild);

        yield* Effect.promise(() => runnerStarted);
        yield* manuscripts.configurePaper({ projectId: project.projectId, main: "two.tex" });

        releaseRunner?.();
        yield* Fiber.join(compileFiber);

        yield* events.publish(project.projectId, {
          type: "outline_updated",
          outline: { document: "two.tex", nodes: [], warnings: [], signature: "fence" },
        });
        yield* Deferred.await(fenceDone);
        yield* Fiber.interrupt(subFiber);

        const snap = yield* manuscripts.getSnapshot({ projectId: project.projectId });
        expect(snap.paper?.main).toBe("two.tex");
        expect(snap.build).toEqual({ status: "idle", current: false });
        expect(receivedBuilds.at(-1)).toEqual(snap.build);
        expect(receivedBuilds.some((build) => build.status === "failed")).toBe(false);
      }).pipe(Effect.provide(testLayer), Effect.ensuring(Effect.sync(() => workspace.cleanup())));
    },
  );

  it.effect(
    "bounds per-subscriber queues in ManuscriptEvents by dropping oldest build_progress events while never dropping terminal build_updated events",
    () => {
      const workspace = createTestWorkspace("papilot-events-bounded-");
      const project = workspace.addProject("proj-bounded", workspace.stateDir, "Bounded Events");

      return Effect.gen(function* () {
        const events = yield* ManuscriptEvents.ManuscriptEvents;
        const delivered = yield* Effect.scoped(
          Effect.gen(function* () {
            const stream = yield* events.openSubscription(project.projectId);
            for (let page = 1; page <= 50; page++) {
              yield* events.publish(project.projectId, {
                type: "build_progress",
                progress: {
                  step: "tex",
                  pass: 1,
                  pages: page,
                  total: 50,
                  startedAt: 1,
                },
              });
            }
            yield* events.publish(project.projectId, {
              type: "build_updated",
              build: { status: "ready", key: "k-ready", current: true },
            });
            yield* events.publish(project.projectId, {
              type: "build_updated",
              build: { status: "failed", key: "k-failed", current: false, error: "boom" },
            });
            return [...(yield* stream.pipe(Stream.take(8), Stream.runCollect))];
          }),
        );

        expect(delivered).toHaveLength(8);
        const progressEvents = delivered.filter((event) => event.type === "build_progress");
        const terminalEvents = delivered.filter((event) => event.type === "build_updated");
        expect(progressEvents.length).toBe(6);
        expect(
          progressEvents.map((event) =>
            event.type === "build_progress" ? event.progress.pages : 0,
          ),
        ).toEqual([45, 46, 47, 48, 49, 50]);
        expect(
          terminalEvents.map((event) =>
            event.type === "build_updated" ? `${event.build.status}:${event.build.key}` : "",
          ),
        ).toEqual(["ready:k-ready", "failed:k-failed"]);
      }).pipe(
        Effect.provide(ManuscriptEvents.makeLayer({ maxBufferSize: 8 })),
        Effect.ensuring(Effect.sync(() => workspace.cleanup())),
      );
    },
  );

  it.effect(
    "settles every acknowledged caller on scope shutdown even when paused mid-commit, mid-publish, or pre-reply",
    () => {
      const workspace = createTestWorkspace("papilot-build-shutdown-pauses-");
      const paperDir = writeDisposablePaper(NodePath.join(workspace.stateDir, "paper"), {
        "main.tex": "\\documentclass{article}\n\\begin{document}\nShutdown.\n\\end{document}\n",
        "two.tex": "\\documentclass{article}\n\\begin{document}\nTwo.\n\\end{document}\n",
      });
      const project = workspace.addProject("proj-shutdown-pauses", paperDir, "Shutdown Pauses");

      const makeMockCompiled = (opts: CompileOptions): CompileResult => {
        NodeFS.mkdirSync(opts.outDir, { recursive: true });
        const pdfPath = NodePath.join(opts.outDir, "main.pdf");
        const logPath = NodePath.join(opts.outDir, "main.log");
        NodeFS.writeFileSync(pdfPath, "%PDF-1.4\n%%EOF\n");
        NodeFS.writeFileSync(logPath, "(./main.tex)\n");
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
      };

      const runShutdownAtPausePoint = (
        point:
          | "compile-publish-ready"
          | "compile-postpublish-prune"
          | "configure-precommit"
          | "configure-publish",
      ) =>
        Effect.gen(function* () {
          const paused = yield* Deferred.make<void>();
          const neverResume = yield* Deferred.make<void>();
          let pauseTriggered = false;

          const baseDeps = Layer.mergeAll(
            makeTestHostLayer(workspace),
            ServerExtensions.layerProjectLifecycleHooks,
            PapilotSqlite.layerMemory,
          );
          const pausedEventsLayer = Layer.effect(
            ManuscriptEvents.ManuscriptEvents,
            Effect.gen(function* () {
              const real = yield* ManuscriptEvents.ManuscriptEvents;
              return ManuscriptEvents.ManuscriptEvents.of({
                ...real,
                publish: (pid, payload) =>
                  Effect.gen(function* () {
                    const shouldPause =
                      !pauseTriggered &&
                      ((point === "compile-publish-ready" &&
                        payload.type === "build_updated" &&
                        payload.build.status === "ready") ||
                        (point === "configure-publish" && payload.type === "paper_updated"));
                    if (shouldPause) {
                      pauseTriggered = true;
                      yield* Deferred.succeed(paused, undefined);
                      yield* Deferred.await(neverResume);
                    }
                    return yield* real.publish(pid, payload);
                  }),
              });
            }),
          ).pipe(Layer.provide(ManuscriptEvents.layer));

          const pausedSettingsLayer = Layer.effect(
            PapilotSettingsService,
            Effect.gen(function* () {
              const real = yield* PapilotSettingsService;
              return PapilotSettingsService.of({
                ...real,
                getCompiler: () =>
                  Effect.gen(function* () {
                    if (point === "configure-precommit" && !pauseTriggered) {
                      pauseTriggered = true;
                      yield* Deferred.succeed(paused, undefined);
                      yield* Deferred.await(neverResume);
                    }
                    return yield* real.getCompiler();
                  }),
              });
            }),
          ).pipe(Layer.provide(papilotSettingsLayer.pipe(Layer.provide(baseDeps))));

          const layer = makeManuscriptLayer({
            compileRunner: async (opts) => makeMockCompiled(opts),
            maxRetainedBuildDirs: 1,
            removeDir: (dir) => {
              if (point === "compile-postpublish-prune" && !pauseTriggered) {
                pauseTriggered = true;
                Deferred.doneUnsafe(paused, Exit.void);
                return new Promise<void>(() => {
                  // Deliberately paused until service scope closes.
                });
              }
              NodeFS.rmSync(dir, { recursive: true, force: true });
              return Promise.resolve();
            },
            progressCoalesceMs: 0,
          }).pipe(
            Layer.provideMerge(
              Layer.mergeAll(
                baseDeps,
                pausedEventsLayer,
                pausedSettingsLayer,
                annotationServiceLayer.pipe(
                  Layer.provide(Layer.mergeAll(baseDeps, pausedEventsLayer)),
                ),
              ),
            ),
          );

          const serviceScope = yield* Scope.make();
          const ctx = yield* Layer.buildWithScope(layer, serviceScope);
          const manuscripts = yield* ManuscriptService.pipe(Effect.provide(ctx));

          if (point === "compile-postpublish-prune") {
            const buildSeg = NodeCrypto.createHash("sha256")
              .update(project.projectId)
              .digest("hex")
              .slice(0, 24);
            NodeFS.mkdirSync(
              NodePath.join(workspace.stateDir, "papilot", "builds", buildSeg, "stale-old-dir"),
              { recursive: true },
            );
          }

          if (point === "compile-publish-ready" || point === "compile-postpublish-prune") {
            yield* manuscripts.configurePaper({ projectId: project.projectId, main: "main.tex" });
          }

          const callerFiber =
            point === "configure-precommit" || point === "configure-publish"
              ? yield* manuscripts
                  .configurePaper({ projectId: project.projectId, main: "two.tex" })
                  .pipe(Effect.asVoid, Effect.result, Effect.forkChild)
              : yield* manuscripts
                  .compile({ projectId: project.projectId, force: true })
                  .pipe(Effect.asVoid, Effect.result, Effect.forkChild);

          yield* Deferred.await(paused);
          expect(pauseTriggered).toBe(true);

          yield* Scope.close(serviceScope, Exit.void);

          const outcome = yield* Fiber.join(callerFiber);
          expect(Result.isFailure(outcome)).toBe(true);
        });

      return Effect.gen(function* () {
        yield* runShutdownAtPausePoint("compile-publish-ready");
        yield* runShutdownAtPausePoint("compile-postpublish-prune");
        yield* runShutdownAtPausePoint("configure-precommit");
        yield* runShutdownAtPausePoint("configure-publish");
      }).pipe(Effect.ensuring(Effect.sync(() => workspace.cleanup())));
    },
  );

  it.effect(
    "invalidates build cache when an ancestor directory symlink is retargeted to another directory with different bytes",
    () => {
      const workspace = createTestWorkspace("papilot-build-dir-symlink-");
      const paperDir = writeDisposablePaper(NodePath.join(workspace.stateDir, "paper"), {
        "main.tex": "\\documentclass{article}\n\\begin{document}\nDir Symlink.\n\\end{document}\n",
        "figs-v1/fig.png": "FIGURE-VERSION-1",
        "figs-v2/fig.png": "FIGURE-VERSION-2",
      });
      const figsLink = NodePath.join(paperDir, "figs");
      NodeFS.symlinkSync(NodePath.join(paperDir, "figs-v1"), figsLink);
      const project = workspace.addProject("proj-dir-symlink", paperDir, "Dir Symlink Paper");

      let runnerCalls = 0;
      const testLayer = makePapilotTestLayer(workspace, {
        compileRunner: async (opts) => {
          runnerCalls += 1;
          NodeFS.mkdirSync(opts.outDir, { recursive: true });
          const pdfPath = NodePath.join(opts.outDir, "main.pdf");
          const logPath = NodePath.join(opts.outDir, "main.log");
          const flsPath = NodePath.join(opts.outDir, "main.fls");
          NodeFS.writeFileSync(pdfPath, `%PDF-1.4\n% build ${runnerCalls}\n%%EOF\n`);
          NodeFS.writeFileSync(logPath, "(./main.tex)\n");
          NodeFS.writeFileSync(
            flsPath,
            [`PWD ${opts.workspaceRoot}`, "INPUT ./main.tex", "INPUT ./figs/fig.png", ""].join(
              "\n",
            ),
          );
          NodeFS.writeFileSync(
            NodePath.join(opts.outDir, "main.fdb_latexmk"),
            minimalFdb(["./main.tex", "./figs/fig.png"]),
          );
          const collected = await collectBuildDependencies({
            flsPath,
            fdbPath: NodePath.join(opts.outDir, "main.fdb_latexmk"),
            cwd: opts.cwd,
            workspaceRoot: opts.workspaceRoot ?? opts.cwd,
            outDir: opts.outDir,
          });
          const depList = Array.isArray(collected) ? collected : collected.dependencies;
          return {
            pdfPath,
            synctexPath: null,
            logPath,
            outDir: opts.outDir,
            jobName: "main",
            warnings: [],
            errors: [],
            transcript: "",
            dependencies: depList,
            ...(Array.isArray(collected)
              ? {}
              : {
                  recordedInputs: collected.recordedInputs,
                  unresolvableDependencies: collected.unresolvable,
                  dependencyCwd: collected.cwd,
                  dependenciesCacheable: collected.cacheable,
                }),
            seconds: 0.01,
          };
        },
        progressCoalesceMs: 0,
      });

      return Effect.gen(function* () {
        const manuscripts = yield* ManuscriptService;
        const first = yield* manuscripts.compile({ projectId: project.projectId });
        expect(first.status).toBe("ready");
        expect(first.current).toBe(true);
        expect(runnerCalls).toBe(1);

        // Retarget ancestor directory symlink `figs` to `figs-v2` while `figs-v1/fig.png` stays untouched.
        NodeFS.unlinkSync(figsLink);
        NodeFS.symlinkSync(NodePath.join(paperDir, "figs-v2"), figsLink);

        const second = yield* manuscripts.compile({ projectId: project.projectId });
        expect(second.status).toBe("ready");
        expect(second.current).toBe(true);
        expect(second.key).not.toBe(first.key);
        expect(runnerCalls).toBe(2);
      }).pipe(Effect.provide(testLayer), Effect.ensuring(Effect.sync(() => workspace.cleanup())));
    },
  );

  it.effect(
    "emits an explicit resync marker followed by a fresh snapshot matching DB state on terminal event overflow instead of silently losing history",
    () => {
      const workspace = createTestWorkspace("papilot-events-overflow-");
      const paperDir = writeDisposablePaper(NodePath.join(workspace.stateDir, "paper"), {
        "main.tex": "\\documentclass{article}\n\\begin{document}\nOverflow.\n\\end{document}\n",
      });
      const project = workspace.addProject("proj-overflow", paperDir, "Overflow Paper");

      const testLayer = makePapilotTestLayer(workspace, {
        compileRunner: async (opts) => {
          NodeFS.mkdirSync(opts.outDir, { recursive: true });
          const pdfPath = NodePath.join(opts.outDir, "main.pdf");
          const logPath = NodePath.join(opts.outDir, "main.log");
          NodeFS.writeFileSync(pdfPath, "%PDF-1.4\n%%EOF\n");
          NodeFS.writeFileSync(logPath, "(./main.tex)\n");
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
        progressCoalesceMs: 0,
      });

      return Effect.gen(function* () {
        const manuscripts = yield* ManuscriptService;
        const events = yield* ManuscriptEvents.ManuscriptEvents;

        const initialReceived = yield* Deferred.make<void>();
        const resumePull = yield* Deferred.make<void>();
        const resyncSnapshotReceived = yield* Deferred.make<void>();
        let seenCount = 0;

        const subFiber = yield* manuscripts.subscribe({ projectId: project.projectId }).pipe(
          Stream.tap((event) =>
            Effect.gen(function* () {
              seenCount += 1;
              if (seenCount === 1) {
                yield* Deferred.succeed(initialReceived, undefined);
                yield* Deferred.await(resumePull);
              } else if (seenCount === 3 && event.type === "snapshot") {
                yield* Deferred.succeed(resyncSnapshotReceived, undefined);
              }
            }),
          ),
          Stream.take(4),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* Deferred.await(initialReceived);

        // Commit a real ready build so DB state has a non-idle build row, then overflow the 256 buffer.
        const built = yield* manuscripts.compile({ projectId: project.projectId, force: true });
        expect(built.status).toBe("ready");
        for (let i = 0; i < 260; i++) {
          yield* events.publish(project.projectId, {
            type: "build_updated",
            build: { status: "ready", key: `overflow-${i}`, current: true, document: "main.tex" },
          });
        }
        const expectedSnap = yield* manuscripts.getSnapshot({ projectId: project.projectId });

        // Resume pulling; once resync + fresh snapshot arrive, publish one contiguous post-resync event.
        yield* Deferred.succeed(resumePull, undefined);
        yield* Deferred.await(resyncSnapshotReceived);
        yield* events.publish(project.projectId, {
          type: "outline_updated",
          outline: { document: "main.tex", nodes: [], warnings: [], signature: "after-resync" },
        });
        const collected = [...(yield* Fiber.join(subFiber))];

        expect(collected[0]?.type).toBe("snapshot");
        expect(collected[1]?.type).toBe("resync");
        if (collected[1]?.type === "resync") {
          expect(collected[1].reason).toBe("overflow");
        }
        expect(collected[2]?.type).toBe("snapshot");
        if (collected[2]?.type === "snapshot") {
          expect(collected[2].snapshot.build).toEqual(expectedSnap.build);
          expect(collected[2].snapshot.paper).toEqual(expectedSnap.paper);
        }
        expect(collected[3]?.type).toBe("outline_updated");
        if (collected[3]?.type === "outline_updated" && collected[2]?.type === "snapshot") {
          expect(collected[3].sequence).toBe(collected[2].sequence + 1);
        }
      }).pipe(Effect.provide(testLayer), Effect.ensuring(Effect.sync(() => workspace.cleanup())));
    },
  );

  it.effect(
    "produces identical traces for the same seed and enforces full publish-time payload, fiber-ownership, post-cancel, and bounded-queue invariants",
    () => {
      const runDeterministicModel = (initialSeed: number) =>
        Effect.gen(function* () {
          const workspace = createTestWorkspace("papilot-build-model-det-");
          const paperDir = writeDisposablePaper(NodePath.join(workspace.stateDir, "paper"), {
            "main.tex":
              "\\documentclass{article}\n\\begin{document}\nActor Main.\n\\end{document}\n",
            "two.tex": "\\documentclass{article}\n\\begin{document}\nActor Two.\n\\end{document}\n",
          });
          const project = workspace.addProject("proj-det-model", paperDir, "Deterministic Paper");

          let seed = initialSeed;
          const nextRand = () => {
            seed = (seed + 0x6d2b79f5) | 0;
            let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
            t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
            return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
          };

          const trace: string[] = [];
          const violations: string[] = [];
          let actorPublishFiber: Fiber.Fiber<unknown, unknown> | null = null;
          let nextCallThrowsSync = false;
          let pauseNextPostRead = false;
          let expectedBuildTransition: "building" | "terminal" = "terminal";
          let sawBuildingInOperation = false;

          interface ActiveRunner {
            readonly opts: CompileOptions;
            readonly finish: (mode: "succeed" | "fail" | "cancel") => void;
          }
          let activeRunner: ActiveRunner | null = null;
          let runnerStartedWaiter: Deferred.Deferred<void> | null = null;
          let runnerAbortedWaiter: Deferred.Deferred<void> | null = null;
          let postReadStartedWaiter: Deferred.Deferred<void> | null = null;
          let releasePostRead: (() => void) | null = null;

          const sqlLayer = PapilotSqlite.layerMemory;
          const baseDeps = Layer.mergeAll(
            makeTestHostLayer(workspace),
            ServerExtensions.layerProjectLifecycleHooks,
            sqlLayer,
          );
          const checkedEventsLayer = Layer.effect(
            ManuscriptEvents.ManuscriptEvents,
            Effect.gen(function* () {
              const realEvents = yield* ManuscriptEvents.ManuscriptEvents;
              const sql = yield* PapilotSqlite.PapilotSqlite;
              return ManuscriptEvents.ManuscriptEvents.of({
                currentSequence: realEvents.currentSequence,
                openSubscription: realEvents.openSubscription,
                subscribe: realEvents.subscribe,
                publish: (pid, payload) =>
                  Effect.gen(function* () {
                    const currentFiber = Fiber.getCurrent() ?? null;
                    if (pid === project.projectId) {
                      if (payload.type === "build_updated") {
                        if (actorPublishFiber === null) {
                          actorPublishFiber = currentFiber;
                        }
                        const paperRows = yield* sql<{ readonly main: string }>`
                          SELECT main FROM paper_projects WHERE project_id = ${pid}
                        `.pipe(
                          Effect.orElseSucceed(
                            () => [] as ReadonlyArray<{ readonly main: string }>,
                          ),
                        );
                        const currentMain = paperRows[0]?.main;
                        const buildRows = currentMain
                          ? yield* sql<{
                              readonly project_id: string;
                              readonly document: string;
                              readonly build_key: string;
                              readonly status: string;
                              readonly tree_hash: string | null;
                              readonly deps_json: string | null;
                              readonly pdf_path: string | null;
                              readonly synctex_path: string | null;
                              readonly pages_json: string | null;
                              readonly problems_json: string | null;
                              readonly error: string | null;
                              readonly failure_id: string | null;
                              readonly built_at: number | null;
                            }>`
                              SELECT project_id, document, build_key, status, tree_hash, deps_json,
                                     pdf_path, synctex_path, pages_json, problems_json, error,
                                     failure_id, built_at
                              FROM manuscript_builds
                              WHERE project_id = ${pid} AND document = ${currentMain}
                            `.pipe(
                              Effect.orElseSucceed(
                                () =>
                                  [] as ReadonlyArray<{
                                    readonly project_id: string;
                                    readonly document: string;
                                    readonly build_key: string;
                                    readonly status: string;
                                    readonly tree_hash: string | null;
                                    readonly deps_json: string | null;
                                    readonly pdf_path: string | null;
                                    readonly synctex_path: string | null;
                                    readonly pages_json: string | null;
                                    readonly problems_json: string | null;
                                    readonly error: string | null;
                                    readonly failure_id: string | null;
                                    readonly built_at: number | null;
                                  }>,
                              ),
                            )
                          : [];
                        const dbRow = buildRows[0];
                        const nowMs = yield* Clock.currentTimeMillis;

                        // Derive expected transition strictly from the model operation, NEVER from observed payload.
                        const isBuildingEvent = expectedBuildTransition === "building";
                        if (isBuildingEvent) {
                          sawBuildingInOperation = true;
                          expectedBuildTransition = "terminal";
                        }
                        const expectedProgress = isBuildingEvent
                          ? {
                              step: "tex" as const,
                              pass: 1,
                              pages: 0,
                              total: null,
                              startedAt: nowMs,
                            }
                          : undefined;
                        let expectedBuild: ManuscriptBuild;
                        if (!dbRow) {
                          expectedBuild = {
                            status: isBuildingEvent ? "building" : "idle",
                            current: false,
                            ...(expectedProgress ? { progress: expectedProgress } : {}),
                            ...(isBuildingEvent && currentMain ? { document: currentMain } : {}),
                          };
                        } else {
                          const parsedPages: PageDimensions[] = dbRow.pages_json
                            ? (JSON.parse(dbRow.pages_json) as PageDimensions[])
                            : [];
                          const parsedProblems: BuildProblem[] = dbRow.problems_json
                            ? (JSON.parse(dbRow.problems_json) as BuildProblem[])
                            : [];
                          const hasPdf = Boolean(
                            dbRow.pdf_path && NodeFS.existsSync(dbRow.pdf_path),
                          );
                          const hasSynctex = Boolean(
                            dbRow.synctex_path && NodeFS.existsSync(dbRow.synctex_path),
                          );
                          const staleBuild = dbRow.deps_json === "[]";
                          const dbStatus: ManuscriptBuild["status"] =
                            dbRow.status === "building" ||
                            dbRow.status === "ready" ||
                            dbRow.status === "failed"
                              ? dbRow.status
                              : "idle";
                          const expectedStatus: ManuscriptBuild["status"] = isBuildingEvent
                            ? "building"
                            : dbStatus;
                          expectedBuild = {
                            status: expectedStatus,
                            key: dbRow.build_key,
                            ...(parsedPages.length > 0 ? { pages: parsedPages } : {}),
                            ...(dbRow.built_at !== null ? { builtAt: dbRow.built_at } : {}),
                            ...(dbRow.error !== null ? { error: dbRow.error } : {}),
                            ...(dbRow.failure_id !== null ? { failureId: dbRow.failure_id } : {}),
                            current: expectedStatus === "ready" && hasPdf && !staleBuild,
                            ...(dbRow.tree_hash !== null ? { tree: dbRow.tree_hash } : {}),
                            problems: countProblems(parsedProblems),
                            ...(expectedProgress ? { progress: expectedProgress } : {}),
                            document: dbRow.document,
                            ...(hasPdf
                              ? { pdfUrl: buildPdfRouteUrl(dbRow.project_id, dbRow.build_key) }
                              : {}),
                            ...(hasSynctex
                              ? {
                                  synctexUrl: buildSynctexRouteUrl(
                                    dbRow.project_id,
                                    dbRow.build_key,
                                  ),
                                }
                              : {}),
                          };
                        }
                        const expectedEvent = {
                          type: "build_updated" as const,
                          build: expectedBuild,
                        };
                        if (!NodeUtil.isDeepStrictEqual(payload, expectedEvent)) {
                          violations.push(
                            `build_updated deep mismatch: actual=${JSON.stringify(payload)}, expected=${JSON.stringify(expectedEvent)}`,
                          );
                        }
                        trace.push(
                          `build_updated:${payload.build.status}:${payload.build.document ?? "-"}:${payload.build.key ? "key" : "nokey"}`,
                        );
                      } else if (payload.type === "build_progress") {
                        if (actorPublishFiber !== null && currentFiber !== actorPublishFiber) {
                          violations.push("build_progress published from non-actor fiber");
                        }
                        trace.push(
                          `build_progress:${payload.progress.step}:${payload.progress.pages}`,
                        );
                      } else if (payload.type === "paper_updated") {
                        trace.push(`paper_updated:${payload.paper?.main ?? "none"}`);
                      } else if (payload.type === "problems_updated") {
                        trace.push(`problems_updated:${payload.problems.errors}`);
                      } else if (
                        payload.type === "outline_updated" &&
                        !payload.outline?.signature.startsWith("fence-")
                      ) {
                        trace.push(`outline_updated:${payload.outline?.document ?? "none"}`);
                      }
                    }
                    return yield* realEvents.publish(pid, payload);
                  }),
              });
            }),
          ).pipe(
            Layer.provide(
              Layer.mergeAll(ManuscriptEvents.makeLayer({ maxBufferSize: 8 }), sqlLayer),
            ),
          );

          const serviceDeps = Layer.mergeAll(
            baseDeps,
            checkedEventsLayer,
            papilotSettingsLayer.pipe(Layer.provide(baseDeps)),
            annotationServiceLayer.pipe(
              Layer.provide(Layer.mergeAll(baseDeps, checkedEventsLayer)),
            ),
          );

          const testLayer = makeManuscriptLayer({
            compileRunner: (opts) => {
              if (nextCallThrowsSync) {
                nextCallThrowsSync = false;
                throw new Error("deterministic sync defect");
              }
              let settled = false;
              let resolveGate: ((mode: "succeed" | "fail" | "cancel") => void) | null = null;
              const gate = new Promise<"succeed" | "fail" | "cancel">((resolve) => {
                resolveGate = resolve;
              });
              const entry: ActiveRunner = {
                opts,
                finish: (mode) => {
                  if (settled) return;
                  settled = true;
                  if (activeRunner === entry) {
                    activeRunner = null;
                  }
                  resolveGate?.(mode);
                },
              };
              activeRunner = entry;
              if (runnerStartedWaiter !== null) {
                const w = runnerStartedWaiter;
                runnerStartedWaiter = null;
                Deferred.doneUnsafe(w, Exit.void);
              }
              const onAbort = () => {
                if (runnerAbortedWaiter !== null) {
                  const w = runnerAbortedWaiter;
                  runnerAbortedWaiter = null;
                  Deferred.doneUnsafe(w, Exit.void);
                }
                entry.finish("cancel");
              };
              if (opts.signal?.aborted) {
                onAbort();
              } else {
                opts.signal?.addEventListener("abort", onAbort, { once: true });
              }

              return gate.then((outcome) => {
                if (outcome === "cancel" || opts.signal?.aborted) {
                  throw new BuildCancelledError();
                }
                if (outcome === "fail") {
                  throw new BuildError("simulated TeX error", ["main.tex:1: Error"], "! Error\n");
                }
                NodeFS.mkdirSync(opts.outDir, { recursive: true });
                const jobName = NodePath.posix.basename(opts.mainFile, ".tex");
                const pdfPath = NodePath.join(opts.outDir, `${jobName}.pdf`);
                const logPath = NodePath.join(opts.outDir, `${jobName}.log`);
                NodeFS.writeFileSync(pdfPath, "%PDF-1.4\n%%EOF\n");
                NodeFS.writeFileSync(logPath, `(./${opts.mainFile})\n`);
                return {
                  pdfPath,
                  synctexPath: null,
                  logPath,
                  outDir: opts.outDir,
                  jobName,
                  warnings: [],
                  errors: [],
                  transcript: "",
                  dependencies: [opts.mainFile],
                  seconds: 0.01,
                };
              });
            },
            // Synchronous file read & directory removal eliminate libuv threadpool jitter.
            readFile: (filePath) => {
              if (pauseNextPostRead && filePath.endsWith(".log")) {
                pauseNextPostRead = false;
                return new Promise((resolve) => {
                  releasePostRead = () => {
                    releasePostRead = null;
                    const buffer = NodeFS.existsSync(filePath)
                      ? NodeFS.readFileSync(filePath)
                      : Buffer.alloc(0);
                    resolve({ buffer, truncated: false });
                  };
                  if (postReadStartedWaiter !== null) {
                    const w = postReadStartedWaiter;
                    postReadStartedWaiter = null;
                    Deferred.doneUnsafe(w, Exit.void);
                  }
                });
              }
              const buffer = NodeFS.existsSync(filePath)
                ? NodeFS.readFileSync(filePath)
                : Buffer.alloc(0);
              return Promise.resolve({ buffer, truncated: false });
            },
            removeDir: (dir) => {
              NodeFS.rmSync(dir, { recursive: true, force: true });
              return Promise.resolve();
            },
            progressCoalesceMs: 0,
          }).pipe(Layer.provideMerge(serviceDeps));

          return yield* Effect.gen(function* () {
            const manuscripts = yield* ManuscriptService;
            const events = yield* ManuscriptEvents.ManuscriptEvents;

            let fenceId = 0;
            const subState: { current: ManuscriptBuild | null } = { current: null };
            const fences = new Map<string, Deferred.Deferred<void>>();
            const subReady = yield* Deferred.make<void>();
            const subFiber = yield* manuscripts.subscribe({ projectId: project.projectId }).pipe(
              Stream.runForEach((event) =>
                Effect.gen(function* () {
                  if (event.type === "snapshot") {
                    subState.current = event.snapshot.build;
                    yield* Deferred.succeed(subReady, undefined);
                  } else if (event.type === "build_updated") {
                    subState.current = event.build;
                  } else if (event.type === "outline_updated" && event.outline) {
                    const waiter = fences.get(event.outline.signature);
                    if (waiter) {
                      fences.delete(event.outline.signature);
                      yield* Deferred.succeed(waiter, undefined);
                    }
                  }
                }),
              ),
              Effect.forkChild,
            );
            yield* Deferred.await(subReady);

            const waitFenceAndCheck = Effect.fn("Model.waitFenceAndCheck")(function* () {
              const sig = `fence-${++fenceId}`;
              const waiter = yield* Deferred.make<void>();
              fences.set(sig, waiter);
              yield* events.publish(project.projectId, {
                type: "outline_updated",
                outline: { document: "main.tex", nodes: [], warnings: [], signature: sig },
              });
              yield* Deferred.await(waiter);
              const snap = yield* manuscripts.getSnapshot({ projectId: project.projectId });
              expect(snap.build.status).not.toBe("building");
              expect(subState.current).toEqual(snap.build);
            });

            // 1. Deterministic barrier-stepped PRNG walk across all build transitions
            // (first 6 rounds guarantee coverage of all 6 modes; remaining 12 follow the PRNG).
            for (let round = 0; round < 18; round++) {
              const mode = round < 6 ? round : Math.floor(nextRand() * 6);
              expectedBuildTransition = "building";
              sawBuildingInOperation = false;
              if (mode === 0) {
                // Compile -> emit progress on actor fiber -> succeed.
                runnerStartedWaiter = yield* Deferred.make<void>();
                const f = yield* manuscripts
                  .compile({ projectId: project.projectId, force: true })
                  .pipe(Effect.forkChild);
                yield* Deferred.await(runnerStartedWaiter);
                activeRunner!.opts.onProgress?.({
                  step: "tex",
                  pass: 1,
                  pages: round + 1,
                  total: null,
                  startedAt: 1,
                });
                activeRunner!.finish("succeed");
                const built = yield* Fiber.join(f);
                expect(built.status).toBe("ready");
              } else if (mode === 1) {
                // Compile -> pause in post-compile log read -> cancelCompile -> release log read.
                // Must NEVER commit `ready`.
                runnerStartedWaiter = yield* Deferred.make<void>();
                postReadStartedWaiter = yield* Deferred.make<void>();
                pauseNextPostRead = true;
                const beforeSnap = yield* manuscripts.getSnapshot({ projectId: project.projectId });
                const f = yield* manuscripts
                  .compile({ projectId: project.projectId, force: true })
                  .pipe(Effect.result, Effect.forkChild);
                yield* Deferred.await(runnerStartedWaiter);
                activeRunner!.finish("succeed");
                yield* Deferred.await(postReadStartedWaiter);
                expect(yield* manuscripts.cancelCompile(project.projectId)).toEqual({
                  cancelled: true,
                });
                releasePostRead!();
                const res = yield* Fiber.join(f);
                expect(Result.isFailure(res)).toBe(true);
                const afterSnap = yield* manuscripts.getSnapshot({ projectId: project.projectId });
                expect(afterSnap.build.key).toBe(beforeSnap.build.key);
              } else if (mode === 2) {
                // Compile A -> supersede by B -> interrupt B while A exits.
                runnerStartedWaiter = yield* Deferred.make<void>();
                runnerAbortedWaiter = yield* Deferred.make<void>();
                const fA = yield* manuscripts
                  .compile({ projectId: project.projectId, force: true })
                  .pipe(Effect.result, Effect.forkChild);
                yield* Deferred.await(runnerStartedWaiter);
                const fB = yield* manuscripts
                  .compile({ projectId: project.projectId, force: true })
                  .pipe(Effect.result, Effect.forkChild);
                yield* Deferred.await(runnerAbortedWaiter);
                yield* Fiber.interrupt(fB);
                yield* Fiber.join(fA);
              } else if (mode === 3) {
                // Compile -> switch root document mid-build -> runner fails.
                const nextDoc = round % 2 === 0 ? "two.tex" : "main.tex";
                runnerStartedWaiter = yield* Deferred.make<void>();
                const f = yield* manuscripts
                  .compile({ projectId: project.projectId, force: true })
                  .pipe(Effect.result, Effect.forkChild);
                yield* Deferred.await(runnerStartedWaiter);
                yield* manuscripts.configurePaper({ projectId: project.projectId, main: nextDoc });
                activeRunner?.finish("fail");
                yield* Fiber.join(f);
              } else if (mode === 4) {
                // Synchronous runner defect -> actor recovers and serves next compile.
                nextCallThrowsSync = true;
                const defectRes = yield* manuscripts
                  .compile({ projectId: project.projectId, force: true })
                  .pipe(Effect.result);
                expect(Result.isFailure(defectRes)).toBe(true);
              } else {
                // Compile -> TeX failure (BuildError).
                runnerStartedWaiter = yield* Deferred.make<void>();
                const f = yield* manuscripts
                  .compile({ projectId: project.projectId, force: true })
                  .pipe(Effect.forkChild);
                yield* Deferred.await(runnerStartedWaiter);
                activeRunner!.finish("fail");
                const failed = yield* Fiber.join(f);
                expect(failed.status).toBe("failed");
              }

              if (!sawBuildingInOperation) {
                violations.push(`round ${round}: missing build_updated(building) start transition`);
              }
              yield* waitFenceAndCheck();
            }

            // 2. Bounded subscriber queue check inside the model (maxBufferSize: 8) driven
            // through real actor progress + terminal build_updated publication.
            expectedBuildTransition = "building";
            sawBuildingInOperation = false;
            const boundedReceived = yield* Effect.scoped(
              Effect.gen(function* () {
                const rawStream = yield* events.openSubscription(project.projectId);
                runnerStartedWaiter = yield* Deferred.make<void>();
                const buildFiber = yield* manuscripts
                  .compile({ projectId: project.projectId, force: true })
                  .pipe(Effect.forkChild);
                yield* Deferred.await(runnerStartedWaiter);
                for (let p = 1; p <= 20; p++) {
                  activeRunner!.opts.onProgress?.({
                    step: "tex",
                    pass: 1,
                    pages: p,
                    total: 20,
                    startedAt: 1,
                  });
                }
                activeRunner!.finish("succeed");
                const built = yield* Fiber.join(buildFiber);
                expect(built.status).toBe("ready");
                return [...(yield* rawStream.pipe(Stream.take(8), Stream.runCollect))];
              }),
            );
            if (!sawBuildingInOperation) {
              violations.push("bounded-queue check: missing build_updated(building) transition");
            }
            expect(boundedReceived).toHaveLength(8);
            expect(
              boundedReceived.some(
                (event) => event.type === "build_updated" && event.build.status === "ready",
              ),
            ).toBe(true);
            expect(
              boundedReceived.filter((event) => event.type === "build_progress").length,
            ).toBeLessThanOrEqual(6);

            yield* Fiber.interrupt(subFiber);
            return { trace, violations };
          }).pipe(
            Effect.provide(testLayer),
            Effect.ensuring(Effect.sync(() => workspace.cleanup())),
          );
        });

      return Effect.gen(function* () {
        const baseline = yield* runDeterministicModel(0x5eed1234);
        expect(baseline.violations).toEqual([]);
        expect(baseline.trace.length).toBeGreaterThan(20);

        // 6 runs with the same seed MUST produce the exact same event trace and publication count.
        for (let i = 1; i < 6; i++) {
          const replay = yield* runDeterministicModel(0x5eed1234);
          expect(replay.violations).toEqual([]);
          expect(replay.trace).toEqual(baseline.trace);
        }
      });
    },
  );

  it.live(
    "fails closed on in-workspace external symlinks and invalidates cache on symlink/.. target edits or retargets",
    () => {
      const workspace = createTestWorkspace("papilot-build-ext-alias-");
      const paperDir = writeDisposablePaper(NodePath.join(workspace.stateDir, "paper"), {
        "main.tex": "\\documentclass{article}\n\\begin{document}\nHi.\n\\end{document}\n",
        "x.tex": "Root X\n",
        "b/deep/keep": "ok\n",
        "b/x.tex": "From B\n",
        "c/deep/keep": "ok\n",
        "c/x.tex": "From B\n",
      });
      const outsideFile = NodePath.join(workspace.stateDir, "outside.png");
      NodeFS.writeFileSync(outsideFile, "EXTERNAL-PNG");
      NodeFS.symlinkSync(outsideFile, NodePath.join(paperDir, "ext.png"));
      const aliasPath = NodePath.join(paperDir, "alias");
      NodeFS.symlinkSync(NodePath.join(paperDir, "b", "deep"), aliasPath);
      const project = workspace.addProject("proj-ext-alias", paperDir, "Ext & Alias Paper");

      let runnerCalls = 0;
      let mode: "external" | "alias" = "external";

      const testLayer = makePapilotTestLayer(workspace, {
        compileRunner: async (opts) => {
          runnerCalls += 1;
          NodeFS.mkdirSync(opts.outDir, { recursive: true });
          const pdfPath = NodePath.join(opts.outDir, "main.pdf");
          const logPath = NodePath.join(opts.outDir, "main.log");
          const flsPath = NodePath.join(opts.outDir, "main.fls");
          NodeFS.writeFileSync(pdfPath, "%PDF-1.4\n%%EOF\n");
          NodeFS.writeFileSync(logPath, "(./main.tex)\n");
          NodeFS.writeFileSync(
            flsPath,
            mode === "external"
              ? [`PWD ${opts.cwd}`, "INPUT ./main.tex", "INPUT ./ext.png", ""].join("\n")
              : [`PWD ${opts.cwd}`, "INPUT ./main.tex", "INPUT ./alias/../x.tex", ""].join("\n"),
          );
          NodeFS.writeFileSync(
            NodePath.join(opts.outDir, "main.fdb_latexmk"),
            minimalFdb(
              mode === "external"
                ? ["./main.tex", "./ext.png"]
                : ["./main.tex", "./alias/../x.tex"],
            ),
          );
          const collected = await collectBuildDependencies({
            flsPath,
            fdbPath: NodePath.join(opts.outDir, "main.fdb_latexmk"),
            cwd: opts.cwd,
            workspaceRoot: opts.workspaceRoot ?? opts.cwd,
            outDir: opts.outDir,
          });
          const depList = Array.isArray(collected) ? collected : collected.dependencies;
          return {
            pdfPath,
            synctexPath: null,
            logPath,
            outDir: opts.outDir,
            jobName: "main",
            warnings: [],
            errors: [],
            transcript: "",
            dependencies: depList,
            ...(Array.isArray(collected)
              ? {}
              : {
                  recordedInputs: collected.recordedInputs,
                  unresolvableDependencies: collected.unresolvable,
                  dependencyCwd: collected.cwd,
                  dependenciesCacheable: collected.cacheable,
                }),
            seconds: 0.01,
          };
        },
        progressCoalesceMs: 0,
      });

      return Effect.gen(function* () {
        const manuscripts = yield* ManuscriptService;

        // 1. In-workspace symlink pointing to an existing external file MUST fail closed (not cached).
        const extFirst = yield* manuscripts.compile({ projectId: project.projectId });
        expect(extFirst.status).toBe("ready");
        expect(extFirst.current).toBe(false);
        expect(runnerCalls).toBe(1);

        const extSecond = yield* manuscripts.compile({ projectId: project.projectId });
        expect(extSecond.status).toBe("ready");
        expect(extSecond.current).toBe(false);
        expect(runnerCalls).toBe(2);

        // 2. symlink/.. (`./alias/../x.tex`) resolves via OS realpath to `b/x.tex`.
        mode = "alias";
        const aliasFirst = yield* manuscripts.compile({ projectId: project.projectId });
        expect(aliasFirst.status).toBe("ready");
        expect(aliasFirst.current).toBe(true);
        expect(runnerCalls).toBe(3);

        // Cache hit when nothing changed.
        const aliasCached = yield* manuscripts.compile({ projectId: project.projectId });
        expect(aliasCached.key).toBe(aliasFirst.key);
        expect(runnerCalls).toBe(3);

        // Editing root `x.tex` does NOT matter; retargeting `alias -> c/deep` (even with identical content) MUST miss cache.
        NodeFS.unlinkSync(aliasPath);
        NodeFS.symlinkSync(NodePath.join(paperDir, "c", "deep"), aliasPath);
        const aliasRetargeted = yield* manuscripts.compile({ projectId: project.projectId });
        expect(aliasRetargeted.status).toBe("ready");
        expect(aliasRetargeted.current).toBe(true);
        expect(aliasRetargeted.key).not.toBe(aliasFirst.key);
        expect(runnerCalls).toBe(4);
      }).pipe(Effect.provide(testLayer), Effect.ensuring(Effect.sync(() => workspace.cleanup())));
    },
  );

  it.live(
    "invalidates legacy unversioned dependency manifests after upgrade so retargeted links trigger a rebuild",
    () => {
      const workspace = createTestWorkspace("papilot-legacy-manifest-");
      const paperDir = writeDisposablePaper(NodePath.join(workspace.stateDir, "paper"), {
        "main.tex": "\\documentclass{article}\n\\begin{document}\nHi.\n\\end{document}\n",
        "figs-v1/fig.png": "IMG-V1-BYTES",
        "figs-v2/fig.png": "IMG-V2-BYTES",
      });
      const figsLink = NodePath.join(paperDir, "figs");
      NodeFS.symlinkSync(NodePath.join(paperDir, "figs-v1"), figsLink);
      const project = workspace.addProject("proj-legacy-deps", paperDir, "Legacy Manifest Paper");

      let runnerCalls = 0;
      const testLayer = makePapilotTestLayer(workspace, {
        compileRunner: async (opts) => {
          runnerCalls += 1;
          NodeFS.mkdirSync(opts.outDir, { recursive: true });
          const pdfPath = NodePath.join(opts.outDir, "main.pdf");
          const logPath = NodePath.join(opts.outDir, "main.log");
          const flsPath = NodePath.join(opts.outDir, "main.fls");
          NodeFS.writeFileSync(pdfPath, "%PDF-1.4\n%%EOF\n");
          NodeFS.writeFileSync(logPath, "(./main.tex)\n");
          NodeFS.writeFileSync(
            flsPath,
            [`PWD ${opts.cwd}`, "INPUT ./main.tex", "INPUT ./figs/fig.png", ""].join("\n"),
          );
          NodeFS.writeFileSync(
            NodePath.join(opts.outDir, "main.fdb_latexmk"),
            minimalFdb(["./main.tex", "./figs/fig.png"]),
          );
          const collected = await collectBuildDependencies({
            flsPath,
            fdbPath: NodePath.join(opts.outDir, "main.fdb_latexmk"),
            cwd: opts.cwd,
            workspaceRoot: opts.workspaceRoot ?? opts.cwd,
            outDir: opts.outDir,
          });
          const depList = Array.isArray(collected) ? collected : collected.dependencies;
          return {
            pdfPath,
            synctexPath: null,
            logPath,
            outDir: opts.outDir,
            jobName: "main",
            warnings: [],
            errors: [],
            transcript: "",
            dependencies: depList,
            ...(Array.isArray(collected)
              ? {}
              : {
                  recordedInputs: collected.recordedInputs,
                  unresolvableDependencies: collected.unresolvable,
                  dependencyCwd: collected.cwd,
                  dependenciesCacheable: collected.cacheable,
                }),
            seconds: 0.01,
          };
        },
        progressCoalesceMs: 0,
      });

      return Effect.gen(function* () {
        const manuscripts = yield* ManuscriptService;
        const sql = yield* PapilotSqlite.PapilotSqlite;

        const first = yield* manuscripts.compile({ projectId: project.projectId });
        expect(first.status).toBe("ready");
        expect(runnerCalls).toBe(1);

        // Overwrite stored deps_json with a pre-upgrade v1 bare-array manifest (recorded only canonical targets, no version).
        const mainSha = NodeCrypto.createHash("sha256")
          .update(NodeFS.readFileSync(NodePath.join(paperDir, "main.tex")))
          .digest("hex");
        const figSha = NodeCrypto.createHash("sha256")
          .update(NodeFS.readFileSync(NodePath.join(paperDir, "figs-v1", "fig.png")))
          .digest("hex");
        const legacyDepsJson = JSON.stringify([
          { path: "main.tex", sha256: mainSha },
          { path: "figs-v1/fig.png", sha256: figSha },
        ]);
        yield* sql`
          UPDATE manuscript_builds
          SET deps_json = ${legacyDepsJson}
          WHERE project_id = ${project.projectId}
        `;

        // Retarget figs -> figs-v2 while figs-v1 stays untouched; legacy v1 manifest MUST be rejected and rebuilt.
        NodeFS.unlinkSync(figsLink);
        NodeFS.symlinkSync(NodePath.join(paperDir, "figs-v2"), figsLink);

        const rebuilt = yield* manuscripts.compile({ projectId: project.projectId });
        expect(rebuilt.status).toBe("ready");
        expect(rebuilt.current).toBe(true);
        expect(rebuilt.key).not.toBe(first.key);
        expect(runnerCalls).toBe(2);

        const rows = yield* sql<{ readonly deps_json: string | null }>`
          SELECT deps_json FROM manuscript_builds WHERE project_id = ${project.projectId}
        `;
        const parsed = JSON.parse(rows[0]!.deps_json!) as {
          version: number;
          cwd: string;
          entries: Array<Record<string, unknown>>;
        };
        expect(parsed.version).toBe(4);
        expect(
          parsed.entries.every(
            (e) =>
              !("sha256" in e) &&
              typeof e.targetStamp === "string" &&
              typeof e.lookupStamp === "string",
          ),
        ).toBe(true);

        // Strict schema validation also rejects a v1 object carrying v2/v3-shaped entries or extra fields.
        const v1ObjManifest = JSON.stringify({ ...parsed, version: 1 });
        yield* sql`
          UPDATE manuscript_builds
          SET deps_json = ${v1ObjManifest}
          WHERE project_id = ${project.projectId}
        `;
        const rebuiltFromV1Obj = yield* manuscripts.compile({ projectId: project.projectId });
        expect(rebuiltFromV1Obj.key).not.toBe(rebuilt.key);
        expect(runnerCalls).toBe(3);

        const extraFieldManifest = JSON.stringify({
          ...parsed,
          entries: parsed.entries.map((entry) => ({ ...entry, sha256: "extra" })),
        });
        yield* sql`
          UPDATE manuscript_builds
          SET deps_json = ${extraFieldManifest}
          WHERE project_id = ${project.projectId}
        `;
        const rebuiltFromExtra = yield* manuscripts.compile({ projectId: project.projectId });
        expect(rebuiltFromExtra.key).not.toBe(rebuiltFromV1Obj.key);
        expect(runnerCalls).toBe(4);
      }).pipe(Effect.provide(testLayer), Effect.ensuring(Effect.sync(() => workspace.cleanup())));
    },
  );

  it.live(
    "performs zero synchronous filesystem calls while pruning superseded build directories",
    () => {
      const workspace = createTestWorkspace("papilot-async-prune-");
      const paperDir = writeDisposablePaper(NodePath.join(workspace.stateDir, "paper"), {
        "main.tex": "\\documentclass{article}\n\\begin{document}\nHi.\n\\end{document}\n",
      });
      const project = workspace.addProject("proj-async-prune", paperDir, "Async Prune Paper");

      const removedDirs: string[] = [];
      const syncCalls: string[] = [];
      let syncSpies: Array<{ mockRestore: () => void }> = [];
      let armStubOnNextReady = false;

      const baseDeps = Layer.mergeAll(
        makeTestHostLayer(workspace),
        ServerExtensions.layerProjectLifecycleHooks,
        PapilotSqlite.layerMemory,
      );
      const interceptingEventsLayer = Layer.effect(
        ManuscriptEvents.ManuscriptEvents,
        Effect.gen(function* () {
          const realEvents = yield* ManuscriptEvents.ManuscriptEvents;
          return ManuscriptEvents.ManuscriptEvents.of({
            currentSequence: realEvents.currentSequence,
            openSubscription: realEvents.openSubscription,
            subscribe: realEvents.subscribe,
            publish: (pid, payload) =>
              Effect.gen(function* () {
                const res = yield* realEvents.publish(pid, payload);
                if (
                  armStubOnNextReady &&
                  payload.type === "build_updated" &&
                  payload.build.status === "ready"
                ) {
                  armStubOnNextReady = false;
                  const cjsFs = NodeModule.createRequire(import.meta.url)(
                    "node:fs",
                  ) as typeof NodeFS;
                  syncSpies = [
                    vi.spyOn(cjsFs, "readdirSync").mockImplementation(() => {
                      syncCalls.push("readdirSync");
                      throw new Error("readdirSync forbidden during pruneSupersededBuildDirs");
                    }),
                    vi.spyOn(cjsFs, "statSync").mockImplementation(() => {
                      syncCalls.push("statSync");
                      throw new Error("statSync forbidden during pruneSupersededBuildDirs");
                    }),
                    vi.spyOn(cjsFs, "lstatSync").mockImplementation(() => {
                      syncCalls.push("lstatSync");
                      throw new Error("lstatSync forbidden during pruneSupersededBuildDirs");
                    }),
                    vi.spyOn(cjsFs, "realpathSync").mockImplementation(() => {
                      syncCalls.push("realpathSync");
                      throw new Error("realpathSync forbidden during pruneSupersededBuildDirs");
                    }),
                    vi.spyOn(cjsFs, "readFileSync").mockImplementation(() => {
                      syncCalls.push("readFileSync");
                      throw new Error("readFileSync forbidden during pruneSupersededBuildDirs");
                    }),
                    vi.spyOn(cjsFs, "existsSync").mockImplementation(() => {
                      syncCalls.push("existsSync");
                      throw new Error("existsSync forbidden during pruneSupersededBuildDirs");
                    }),
                  ];
                  NodeModule.syncBuiltinESMExports();
                }
                return res;
              }),
          });
        }),
      ).pipe(Layer.provide(ManuscriptEvents.layer));

      const serviceDeps = Layer.mergeAll(
        baseDeps,
        interceptingEventsLayer,
        papilotSettingsLayer.pipe(Layer.provide(baseDeps)),
        annotationServiceLayer.pipe(
          Layer.provide(Layer.mergeAll(baseDeps, interceptingEventsLayer)),
        ),
      );

      const testLayer = makeManuscriptLayer({
        maxRetainedBuildDirs: 1,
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
          removedDirs.push(targetDir);
          await NodeFS.promises.rm(targetDir, { recursive: true, force: true });
        },
        progressCoalesceMs: 0,
      }).pipe(Layer.provideMerge(serviceDeps));

      return Effect.gen(function* () {
        const manuscripts = yield* ManuscriptService;

        const first = yield* manuscripts.compile({ projectId: project.projectId, force: true });
        expect(first.status).toBe("ready");

        // Arm the sync-FS bomb right before pruneSupersededBuildDirs runs on the second build.
        armStubOnNextReady = true;
        const secondResult = yield* manuscripts
          .compile({ projectId: project.projectId, force: true })
          .pipe(Effect.result);
        for (const spy of syncSpies) spy.mockRestore();
        syncSpies = [];
        NodeModule.syncBuiltinESMExports();

        expect(syncCalls).toEqual([]);
        expect(Result.isSuccess(secondResult)).toBe(true);
        if (Result.isSuccess(secondResult)) {
          expect(secondResult.success.status).toBe("ready");
          expect(secondResult.success.key).not.toBe(first.key);
        }
        expect(removedDirs.some((dir) => dir.endsWith(first.key!))).toBe(true);
      }).pipe(
        Effect.provide(testLayer),
        Effect.ensuring(
          Effect.sync(() => {
            for (const spy of syncSpies) spy.mockRestore();
            syncSpies = [];
            NodeModule.syncBuiltinESMExports();
            workspace.cleanup();
          }),
        ),
      );
    },
  );

  it.live("invalidates cache when an edited absolute external input changes", () => {
    const workspace = createTestWorkspace("papilot-ext-abs-edit-");
    const paperDir = writeDisposablePaper(NodePath.join(workspace.stateDir, "paper"), {
      "main.tex": "\\documentclass{article}\n\\begin{document}\nHi.\n\\end{document}\n",
    });
    const sharedTex = NodePath.join(workspace.stateDir, "shared.tex");
    NodeFS.writeFileSync(sharedTex, "Shared content v1.\n");
    const project = workspace.addProject("proj-ext-edit", paperDir, "External Edit Paper");

    let runnerCalls = 0;
    const testLayer = makePapilotTestLayer(workspace, {
      compileRunner: async (opts) => {
        runnerCalls += 1;
        await NodeFS.promises.mkdir(opts.outDir, { recursive: true });
        const pdfPath = NodePath.join(opts.outDir, "main.pdf");
        const logPath = NodePath.join(opts.outDir, "main.log");
        const flsPath = NodePath.join(opts.outDir, "main.fls");
        await NodeFS.promises.writeFile(pdfPath, "%PDF-1.4\n%%EOF\n");
        await NodeFS.promises.writeFile(logPath, "(./main.tex)\n");
        await NodeFS.promises.writeFile(
          flsPath,
          [`PWD ${opts.cwd}`, "INPUT ./main.tex", `INPUT ${sharedTex}`, ""].join("\n"),
        );
        await NodeFS.promises.writeFile(
          NodePath.join(opts.outDir, "main.fdb_latexmk"),
          minimalFdb(["./main.tex", sharedTex]),
        );
        const collected = await collectBuildDependencies({
          flsPath,
          fdbPath: NodePath.join(opts.outDir, "main.fdb_latexmk"),
          cwd: opts.cwd,
          workspaceRoot: opts.workspaceRoot ?? opts.cwd,
          outDir: opts.outDir,
        });
        return {
          pdfPath,
          synctexPath: null,
          logPath,
          outDir: opts.outDir,
          jobName: "main",
          warnings: [],
          errors: [],
          transcript: "",
          dependencies: collected.dependencies,
          recordedInputs: collected.recordedInputs,
          unresolvableDependencies: collected.unresolvable,
          dependencyCwd: collected.cwd,
          dependenciesCacheable: collected.cacheable,
          seconds: 0.01,
        };
      },
      progressCoalesceMs: 0,
    });

    return Effect.gen(function* () {
      const manuscripts = yield* ManuscriptService;

      const first = yield* manuscripts.compile({ projectId: project.projectId });
      expect(first.status).toBe("ready");
      expect(first.current).toBe(true);
      expect(runnerCalls).toBe(1);

      const hit = yield* manuscripts.compile({ projectId: project.projectId });
      expect(hit.key).toBe(first.key);
      expect(runnerCalls).toBe(1);

      // Editing the absolute external input MUST invalidate the cache and trigger a rebuild.
      NodeFS.writeFileSync(sharedTex, "Shared content v2 (edited).\n");
      const rebuilt = yield* manuscripts.compile({ projectId: project.projectId });
      expect(rebuilt.status).toBe("ready");
      expect(rebuilt.current).toBe(true);
      expect(rebuilt.key).not.toBe(first.key);
      expect(runnerCalls).toBe(2);
    }).pipe(Effect.provide(testLayer), Effect.ensuring(Effect.sync(() => workspace.cleanup())));
  });

  it.live(
    "hits cache cleanly when workspaceRoot is accessed through a symlinked parent directory",
    () => {
      const workspace = createTestWorkspace("papilot-sym-root-");
      const realPaperDir = writeDisposablePaper(NodePath.join(workspace.stateDir, "real-paper"), {
        "main.tex": "\\documentclass{article}\n\\begin{document}\nSymlink root.\n\\end{document}\n",
        "sub/ch1.tex": "\\section{One}\n",
      });
      const symlinkPaperDir = NodePath.join(workspace.stateDir, "link-paper");
      NodeFS.symlinkSync(realPaperDir, symlinkPaperDir);
      // Host passes the symlink path while TeX records the canonical realpath PWD (like macOS /var -> /private/var).
      const project = workspace.addProject("proj-sym-root", symlinkPaperDir, "Symlink Root Paper");

      let runnerCalls = 0;
      const testLayer = makePapilotTestLayer(workspace, {
        compileRunner: async (opts) => {
          runnerCalls += 1;
          await NodeFS.promises.mkdir(opts.outDir, { recursive: true });
          const pdfPath = NodePath.join(opts.outDir, "main.pdf");
          const logPath = NodePath.join(opts.outDir, "main.log");
          const flsPath = NodePath.join(opts.outDir, "main.fls");
          const canonicalPwd = await NodeFS.promises.realpath(realPaperDir);
          await NodeFS.promises.writeFile(pdfPath, "%PDF-1.4\n%%EOF\n");
          await NodeFS.promises.writeFile(logPath, "(./main.tex)\n");
          await NodeFS.promises.writeFile(
            flsPath,
            [`PWD ${canonicalPwd}`, "INPUT ./main.tex", "INPUT ./sub/ch1.tex", ""].join("\n"),
          );
          await NodeFS.promises.writeFile(
            NodePath.join(opts.outDir, "main.fdb_latexmk"),
            minimalFdb(["./main.tex", "./sub/ch1.tex"]),
          );
          const collected = await collectBuildDependencies({
            flsPath,
            fdbPath: NodePath.join(opts.outDir, "main.fdb_latexmk"),
            cwd: opts.cwd,
            workspaceRoot: opts.workspaceRoot ?? opts.cwd,
            outDir: opts.outDir,
          });
          return {
            pdfPath,
            synctexPath: null,
            logPath,
            outDir: opts.outDir,
            jobName: "main",
            warnings: [],
            errors: [],
            transcript: "",
            dependencies: collected.dependencies,
            recordedInputs: collected.recordedInputs,
            unresolvableDependencies: collected.unresolvable,
            dependencyCwd: collected.cwd,
            dependenciesCacheable: collected.cacheable,
            seconds: 0.01,
          };
        },
        progressCoalesceMs: 0,
      });

      return Effect.gen(function* () {
        const manuscripts = yield* ManuscriptService;

        const first = yield* manuscripts.compile({ projectId: project.projectId });
        expect(first.status).toBe("ready");
        expect(first.current).toBe(true);
        expect(runnerCalls).toBe(1);

        const second = yield* manuscripts.compile({ projectId: project.projectId });
        expect(second.status).toBe("ready");
        expect(second.current).toBe(true);
        expect(second.key).toBe(first.key);
        expect(runnerCalls).toBe(1);
      }).pipe(Effect.provide(testLayer), Effect.ensuring(Effect.sync(() => workspace.cleanup())));
    },
  );

  it.live("never caches a build when recorder files (.fls and .fdb_latexmk) are missing", () => {
    const workspace = createTestWorkspace("papilot-missing-fls-");
    const paperDir = writeDisposablePaper(NodePath.join(workspace.stateDir, "paper"), {
      "main.tex": "\\documentclass{article}\n\\begin{document}\nNo recorder.\n\\end{document}\n",
    });
    const project = workspace.addProject("proj-no-fls", paperDir, "No Recorder Paper");

    let runnerCalls = 0;
    const testLayer = makePapilotTestLayer(workspace, {
      compileRunner: async (opts) => {
        runnerCalls += 1;
        await NodeFS.promises.mkdir(opts.outDir, { recursive: true });
        const pdfPath = NodePath.join(opts.outDir, "main.pdf");
        const logPath = NodePath.join(opts.outDir, "main.log");
        const flsPath = NodePath.join(opts.outDir, "main.fls");
        const fdbPath = NodePath.join(opts.outDir, "main.fdb_latexmk");
        await NodeFS.promises.writeFile(pdfPath, "%PDF-1.4\n%%EOF\n");
        await NodeFS.promises.writeFile(logPath, "(./main.tex)\n");
        // Both recorder files deleted/absent before collecting dependencies.
        await NodeFS.promises.rm(flsPath, { force: true });
        await NodeFS.promises.rm(fdbPath, { force: true });
        const collected = await collectBuildDependencies({
          flsPath,
          fdbPath,
          cwd: opts.cwd,
          workspaceRoot: opts.workspaceRoot ?? opts.cwd,
          outDir: opts.outDir,
        });
        return {
          pdfPath,
          synctexPath: null,
          logPath,
          outDir: opts.outDir,
          jobName: "main",
          warnings: [],
          errors: [],
          transcript: "",
          dependencies: collected.dependencies,
          recordedInputs: collected.recordedInputs,
          unresolvableDependencies: collected.unresolvable,
          dependencyCwd: collected.cwd,
          dependenciesCacheable: collected.cacheable,
          seconds: 0.01,
        };
      },
      progressCoalesceMs: 0,
    });

    return Effect.gen(function* () {
      const manuscripts = yield* ManuscriptService;

      const first = yield* manuscripts.compile({ projectId: project.projectId });
      expect(first.status).toBe("ready");
      expect(first.current).toBe(false);
      expect(runnerCalls).toBe(1);

      const second = yield* manuscripts.compile({ projectId: project.projectId });
      expect(second.status).toBe("ready");
      expect(second.current).toBe(false);
      expect(runnerCalls).toBe(2);
    }).pipe(Effect.provide(testLayer), Effect.ensuring(Effect.sync(() => workspace.cleanup())));
  });

  it.live(
    "checks cache freshness with zero sync FS and zero asset content reads, and detects same-size overwrites with restored mtime via ctimeNs",
    () => {
      const workspace = createTestWorkspace("papilot-stat-freshness-");
      const paperDir = writeDisposablePaper(NodePath.join(workspace.stateDir, "paper"), {
        "main.tex": "\\documentclass{article}\n\\begin{document}\nStat cache.\n\\end{document}\n",
        "asset.bin": "AAAA-1111",
      });
      const project = workspace.addProject("proj-stat-fresh", paperDir, "Stat Freshness Paper");

      let runnerCalls = 0;
      const testLayer = makePapilotTestLayer(workspace, {
        compileRunner: async (opts) => {
          runnerCalls += 1;
          await NodeFS.promises.mkdir(opts.outDir, { recursive: true });
          const pdfPath = NodePath.join(opts.outDir, "main.pdf");
          const logPath = NodePath.join(opts.outDir, "main.log");
          const flsPath = NodePath.join(opts.outDir, "main.fls");
          await NodeFS.promises.writeFile(pdfPath, "%PDF-1.4\n%%EOF\n");
          await NodeFS.promises.writeFile(logPath, "(./main.tex)\n");
          await NodeFS.promises.writeFile(
            flsPath,
            [`PWD ${opts.cwd}`, "INPUT ./main.tex", "INPUT ./asset.bin", ""].join("\n"),
          );
          await NodeFS.promises.writeFile(
            NodePath.join(opts.outDir, "main.fdb_latexmk"),
            minimalFdb(["./main.tex", "./asset.bin"]),
          );
          const collected = await collectBuildDependencies({
            flsPath,
            fdbPath: NodePath.join(opts.outDir, "main.fdb_latexmk"),
            cwd: opts.cwd,
            workspaceRoot: opts.workspaceRoot ?? opts.cwd,
            outDir: opts.outDir,
          });
          return {
            pdfPath,
            synctexPath: null,
            logPath,
            outDir: opts.outDir,
            jobName: "main",
            warnings: [],
            errors: [],
            transcript: "",
            dependencies: collected.dependencies,
            recordedInputs: collected.recordedInputs,
            unresolvableDependencies: collected.unresolvable,
            dependencyCwd: collected.cwd,
            dependenciesCacheable: collected.cacheable,
            seconds: 0.01,
          };
        },
        progressCoalesceMs: 0,
      });

      return Effect.gen(function* () {
        const manuscripts = yield* ManuscriptService;
        // Pin asset.bin mtime to an exact whole second so restoring mtime after a same-size
        // overwrite leaves (dev, ino, size, mtimeNs) bit-for-bit identical and only ctimeNs changes.
        const assetPath = NodePath.join(paperDir, "asset.bin");
        const fixedTimeSec = 1_700_000_000;
        NodeFS.utimesSync(assetPath, fixedTimeSec, fixedTimeSec);

        const first = yield* manuscripts.compile({ projectId: project.projectId });
        expect(first.status).toBe("ready");
        expect(first.current).toBe(true);
        expect(runnerCalls).toBe(1);

        // Cache hit MUST perform zero sync FS calls and zero content readFile calls on asset.bin.
        const cjsFs = NodeModule.createRequire(import.meta.url)("node:fs") as typeof NodeFS;
        const syncCalls: string[] = [];
        const assetReads: string[] = [];
        const origReadFile = cjsFs.promises.readFile.bind(cjsFs.promises);
        const spies = [
          vi.spyOn(cjsFs, "statSync").mockImplementation(() => {
            syncCalls.push("statSync");
            throw new Error("statSync forbidden during freshness check");
          }),
          vi.spyOn(cjsFs, "lstatSync").mockImplementation(() => {
            syncCalls.push("lstatSync");
            throw new Error("lstatSync forbidden during freshness check");
          }),
          vi.spyOn(cjsFs, "realpathSync").mockImplementation(() => {
            syncCalls.push("realpathSync");
            throw new Error("realpathSync forbidden during freshness check");
          }),
          vi.spyOn(cjsFs, "readdirSync").mockImplementation(() => {
            syncCalls.push("readdirSync");
            throw new Error("readdirSync forbidden during freshness check");
          }),
          vi.spyOn(cjsFs, "readFileSync").mockImplementation(() => {
            syncCalls.push("readFileSync");
            throw new Error("readFileSync forbidden during freshness check");
          }),
          vi.spyOn(cjsFs, "existsSync").mockImplementation(() => {
            syncCalls.push("existsSync");
            throw new Error("existsSync forbidden during freshness check");
          }),
          vi.spyOn(cjsFs.promises, "readFile").mockImplementation((async (
            p: NodeFS.PathLike,
            ...rest: unknown[]
          ) => {
            if (String(p).endsWith("asset.bin")) {
              assetReads.push(String(p));
            }
            return (origReadFile as (...args: unknown[]) => Promise<unknown>)(p, ...rest);
          }) as typeof cjsFs.promises.readFile),
        ];
        NodeModule.syncBuiltinESMExports();

        const cachedResult = yield* manuscripts
          .compile({ projectId: project.projectId })
          .pipe(Effect.result);
        for (const spy of spies) spy.mockRestore();
        NodeModule.syncBuiltinESMExports();

        expect(syncCalls).toEqual([]);
        expect(assetReads).toEqual([]);
        expect(Result.isSuccess(cachedResult)).toBe(true);
        if (Result.isSuccess(cachedResult)) {
          expect(cachedResult.success.key).toBe(first.key);
        }
        expect(runnerCalls).toBe(1);

        // Overwrite asset.bin with SAME byte length and restore exact mtimeNs: ONLY ctimeNs changes.
        const beforeBig = NodeFS.statSync(assetPath, { bigint: true });
        NodeFS.writeFileSync(assetPath, "BBBB-2222");
        NodeFS.utimesSync(assetPath, fixedTimeSec, fixedTimeSec);
        const afterBig = NodeFS.statSync(assetPath, { bigint: true });
        expect(afterBig.mtimeNs).toBe(beforeBig.mtimeNs);
        expect(afterBig.size).toBe(beforeBig.size);
        expect(afterBig.ino).toBe(beforeBig.ino);
        expect(afterBig.ctimeNs).not.toBe(beforeBig.ctimeNs);

        const rebuilt = yield* manuscripts.compile({ projectId: project.projectId });
        expect(rebuilt.status).toBe("ready");
        expect(rebuilt.current).toBe(true);
        expect(rebuilt.key).not.toBe(first.key);
        expect(runnerCalls).toBe(2);
      }).pipe(Effect.provide(testLayer), Effect.ensuring(Effect.sync(() => workspace.cleanup())));
    },
  );

  it.live.skipIf(!hasBibtex)(
    "rebuilds in a real latexmk + bibtex run when a cited .bib entry is edited",
    () => {
      const workspace = createTestWorkspace("papilot-real-bibtex-");
      const paperDir = writeDisposablePaper(NodePath.join(workspace.stateDir, "paper"), {
        "main.tex": [
          "\\documentclass{article}",
          "\\begin{document}",
          "Cited work \\cite{alpha}.",
          "\\bibliographystyle{plain}",
          "\\bibliography{refs}",
          "\\end{document}",
          "",
        ].join("\n"),
        "refs.bib": "@article{alpha, title={First Edition}, author={Ada}, year={2025}}\n",
      });
      const project = workspace.addProject("proj-real-bibtex", paperDir, "Real BibTeX Paper");
      let runnerCalls = 0;
      const testLayer = makePapilotTestLayer(workspace, {
        compileRunner: async (opts) => {
          runnerCalls += 1;
          return compileLatex(opts);
        },
        progressCoalesceMs: 0,
      });

      return Effect.gen(function* () {
        const manuscripts = yield* ManuscriptService;

        const first = yield* manuscripts.compile({ projectId: project.projectId });
        expect(first.status).toBe("ready");
        expect(first.current).toBe(true);
        expect(runnerCalls).toBe(1);

        const cached = yield* manuscripts.compile({ projectId: project.projectId });
        expect(cached.key).toBe(first.key);
        expect(runnerCalls).toBe(1);

        // Edit the cited .bib entry (recorded only in .fdb_latexmk with fractional timestamp).
        NodeFS.writeFileSync(
          NodePath.join(paperDir, "refs.bib"),
          "@article{alpha, title={Second Revised Edition}, author={Ada}, year={2026}}\n",
        );

        const rebuilt = yield* manuscripts.compile({ projectId: project.projectId });
        expect(rebuilt.status).toBe("ready");
        expect(rebuilt.current).toBe(true);
        expect(rebuilt.key).not.toBe(first.key);
        expect(runnerCalls).toBe(2);
      }).pipe(Effect.provide(testLayer), Effect.ensuring(Effect.sync(() => workspace.cleanup())));
    },
  );

  it.live.skipIf(!hasLatexmk)(
    "rebuilds in a real latexmk run when a TEXMFHOME symlink into TEXMFDIST is replaced with a local .sty or a TEXMFHOME package is edited",
    () => {
      const workspace = createTestWorkspace("papilot-real-texmfhome-");
      const texmfHome = NodePath.join(workspace.stateDir, "texmf-home");
      const pkgDir = NodePath.join(texmfHome, "tex", "latex");
      NodeFS.mkdirSync(pkgDir, { recursive: true });

      const paperDir = writeDisposablePaper(NodePath.join(workspace.stateDir, "paper"), {
        "main.tex": [
          "\\documentclass{article}",
          "\\usepackage{papilotdistlink}",
          "\\usepackage{papilotlocal}",
          "\\begin{document}",
          "Package tag: \\papilotLocalTag.",
          "\\end{document}",
          "",
        ].join("\n"),
      });
      const project = workspace.addProject("proj-real-texmfhome", paperDir, "Real TEXMFHOME Paper");

      let runnerCalls = 0;
      let resolvedDistRoot = "";
      const testLayer = makePapilotTestLayer(workspace, {
        compileRunner: async (opts) => {
          runnerCalls += 1;
          return compileLatex({
            ...opts,
            env: {
              ...opts.env,
              TEXMFHOME: texmfHome,
              ...(resolvedDistRoot ? { TEXMFDIST: resolvedDistRoot } : {}),
            },
          });
        },
        progressCoalesceMs: 0,
      });

      return Effect.gen(function* () {
        const distRoots = yield* Effect.promise(() => getTexDistributionRoots());
        const distRoot = distRoots[0];
        if (!distRoot) return;
        resolvedDistRoot = distRoot;
        const distAlltt = NodePath.join(distRoot, "tex", "latex", "base", "alltt.sty");
        if (!NodeFS.existsSync(distAlltt)) return;

        const homeLink = NodePath.join(pkgDir, "papilotdistlink.sty");
        const homeLocal = NodePath.join(pkgDir, "papilotlocal.sty");
        NodeFS.symlinkSync(distAlltt, homeLink);
        NodeFS.writeFileSync(
          homeLocal,
          "\\ProvidesPackage{papilotlocal}\n\\newcommand{\\papilotLocalTag}{VersionOne}\n\\endinput\n",
        );

        const manuscripts = yield* ManuscriptService;

        const first = yield* manuscripts.compile({ projectId: project.projectId });
        expect(first.status).toBe("ready");
        expect(first.current).toBe(true);
        expect(runnerCalls).toBe(1);

        const cached = yield* manuscripts.compile({ projectId: project.projectId });
        expect(cached.key).toBe(first.key);
        expect(runnerCalls).toBe(1);

        // 1. Replacing the TEXMFHOME symlink into TEXMFDIST with a local .sty MUST trigger a rebuild.
        NodeFS.unlinkSync(homeLink);
        NodeFS.writeFileSync(
          homeLink,
          "\\ProvidesPackage{papilotdistlink}\n% Local override\n\\endinput\n",
        );
        const afterLinkReplace = yield* manuscripts.compile({ projectId: project.projectId });
        expect(afterLinkReplace.status).toBe("ready");
        expect(afterLinkReplace.current).toBe(true);
        expect(afterLinkReplace.key).not.toBe(first.key);
        expect(runnerCalls).toBe(2);

        // 2. Editing a regular TEXMFHOME package MUST also trigger a rebuild (TEXMFHOME is never exempt).
        NodeFS.writeFileSync(
          homeLocal,
          "\\ProvidesPackage{papilotlocal}\n\\newcommand{\\papilotLocalTag}{VersionTwoEdited}\n\\endinput\n",
        );
        const afterHomeEdit = yield* manuscripts.compile({ projectId: project.projectId });
        expect(afterHomeEdit.status).toBe("ready");
        expect(afterHomeEdit.current).toBe(true);
        expect(afterHomeEdit.key).not.toBe(afterLinkReplace.key);
        expect(runnerCalls).toBe(3);
      }).pipe(Effect.provide(testLayer), Effect.ensuring(Effect.sync(() => workspace.cleanup())));
    },
  );

  // oxlint-disable-next-line t3code/no-global-process-runtime -- POSIX shell shim for TeX upgrade cache invalidation.
  it.live.skipIf(process.platform === "win32")(
    "invalidates persisted build cache hits when the TeX installation behind PATH is upgraded",
    () => {
      const workspace = createTestWorkspace("papilot-tex-upgrade-");
      const binDir = NodePath.join(workspace.stateDir, "fake-tex-bin");
      const distV1 = NodePath.join(workspace.stateDir, "dist-v1");
      const distV2 = NodePath.join(workspace.stateDir, "dist-v2");
      NodeFS.mkdirSync(binDir, { recursive: true });
      NodeFS.mkdirSync(distV1, { recursive: true });
      NodeFS.mkdirSync(distV2, { recursive: true });
      const shimPath = NodePath.join(binDir, "kpsewhich");
      NodeFS.writeFileSync(shimPath, `#!/bin/sh\necho "${distV1}"\n`, { mode: 0o755 });

      const paperDir = writeDisposablePaper(NodePath.join(workspace.stateDir, "paper"), {
        "main.tex": "\\documentclass{article}\n\\begin{document}\nUpgrade.\n\\end{document}\n",
      });
      const project = workspace.addProject("proj-tex-upgrade", paperDir, "TeX Upgrade Paper");

      const prevPath = process.env.PATH;
      process.env.PATH = `${binDir}${NodePath.delimiter}${prevPath ?? ""}`;
      const restorePath = () => {
        if (prevPath === undefined) delete process.env.PATH;
        else process.env.PATH = prevPath;
      };

      let runnerCalls = 0;
      const testLayer = makePapilotTestLayer(workspace, {
        compileRunner: async (opts) => {
          runnerCalls += 1;
          await NodeFS.promises.mkdir(opts.outDir, { recursive: true });
          const pdfPath = NodePath.join(opts.outDir, "main.pdf");
          const logPath = NodePath.join(opts.outDir, "main.log");
          const flsPath = NodePath.join(opts.outDir, "main.fls");
          const fdbPath = NodePath.join(opts.outDir, "main.fdb_latexmk");
          await NodeFS.promises.writeFile(pdfPath, "%PDF-1.4\n%%EOF\n");
          await NodeFS.promises.writeFile(logPath, "(./main.tex)\n");
          await NodeFS.promises.writeFile(
            flsPath,
            [`PWD ${opts.cwd}`, "INPUT ./main.tex", ""].join("\n"),
          );
          await NodeFS.promises.writeFile(fdbPath, minimalFdb(["./main.tex"]));
          const collected = await collectBuildDependencies({
            flsPath,
            fdbPath,
            cwd: opts.cwd,
            workspaceRoot: opts.workspaceRoot ?? opts.cwd,
            outDir: opts.outDir,
          });
          return {
            pdfPath,
            synctexPath: null,
            logPath,
            outDir: opts.outDir,
            jobName: "main",
            warnings: [],
            errors: [],
            transcript: "",
            dependencies: collected.dependencies,
            recordedInputs: collected.recordedInputs,
            unresolvableDependencies: collected.unresolvable,
            dependencyCwd: collected.cwd,
            dependenciesCacheable: collected.cacheable,
            seconds: 0.01,
          };
        },
        progressCoalesceMs: 0,
      });

      return Effect.gen(function* () {
        const manuscripts = yield* ManuscriptService;

        const first = yield* manuscripts.compile({ projectId: project.projectId });
        expect(first.status).toBe("ready");
        expect(first.current).toBe(true);
        expect(runnerCalls).toBe(1);

        const cached = yield* manuscripts.compile({ projectId: project.projectId });
        expect(cached.key).toBe(first.key);
        expect(runnerCalls).toBe(1);

        // Upgrade kpsewhich in place via atomic rename (new inode/mtime behind the exact same PATH).
        const v2Tmp = NodePath.join(binDir, "kpsewhich.v2");
        NodeFS.writeFileSync(v2Tmp, `#!/bin/sh\necho "${distV2}"\n`, { mode: 0o755 });
        NodeFS.renameSync(v2Tmp, shimPath);

        const rebuilt = yield* manuscripts.compile({ projectId: project.projectId });
        expect(rebuilt.status).toBe("ready");
        expect(rebuilt.current).toBe(true);
        expect(rebuilt.key).not.toBe(first.key);
        expect(runnerCalls).toBe(2);
      }).pipe(
        Effect.provide(testLayer),
        Effect.ensuring(
          Effect.sync(() => {
            restorePath();
            workspace.cleanup();
          }),
        ),
      );
    },
  );

  it.live(
    "canonicalizes a non-canonical symlinked recorder PWD so relative outDir artifacts do not break caching",
    () => {
      const workspace = createTestWorkspace("papilot-noncanon-pwd-");
      const realPaperDir = writeDisposablePaper(NodePath.join(workspace.stateDir, "real-paper"), {
        "main.tex":
          "\\documentclass{article}\n\\begin{document}\nNon-canonical PWD.\n\\end{document}\n",
      });
      const symlinkPaperDir = NodePath.join(workspace.stateDir, "link-paper");
      NodeFS.symlinkSync(realPaperDir, symlinkPaperDir);
      const project = workspace.addProject("proj-noncanon-pwd", realPaperDir, "Non-Canonical PWD");

      let runnerCalls = 0;
      let observedDepCwd = "";
      const testLayer = makePapilotTestLayer(workspace, {
        compileRunner: async (opts) => {
          runnerCalls += 1;
          const localOut = NodePath.join(realPaperDir, "out");
          await NodeFS.promises.mkdir(opts.outDir, { recursive: true });
          await NodeFS.promises.mkdir(localOut, { recursive: true });
          const pdfPath = NodePath.join(opts.outDir, "main.pdf");
          const logPath = NodePath.join(opts.outDir, "main.log");
          const flsPath = NodePath.join(localOut, "main.fls");
          const fdbPath = NodePath.join(localOut, "main.fdb_latexmk");
          await NodeFS.promises.writeFile(pdfPath, "%PDF-1.4\n%%EOF\n");
          await NodeFS.promises.writeFile(logPath, "(./main.tex)\n");
          // Supply NON-canonical symlinked PWD plus a missing relative outDir artifact (`out/main.bbl`).
          await NodeFS.promises.writeFile(
            flsPath,
            [`PWD ${symlinkPaperDir}`, "INPUT ./main.tex", "INPUT ./out/main.bbl", ""].join("\n"),
          );
          await NodeFS.promises.writeFile(fdbPath, minimalFdb(["./main.tex", "out/main.bbl"]));
          const collected = await collectBuildDependencies({
            flsPath,
            fdbPath,
            cwd: opts.cwd,
            workspaceRoot: opts.workspaceRoot ?? opts.cwd,
            outDir: localOut,
          });
          observedDepCwd = collected.cwd;
          return {
            pdfPath,
            synctexPath: null,
            logPath,
            outDir: opts.outDir,
            jobName: "main",
            warnings: [],
            errors: [],
            transcript: "",
            dependencies: collected.dependencies,
            recordedInputs: collected.recordedInputs,
            unresolvableDependencies: collected.unresolvable,
            dependencyCwd: collected.cwd,
            dependenciesCacheable: collected.cacheable,
            seconds: 0.01,
          };
        },
        progressCoalesceMs: 0,
      });

      return Effect.gen(function* () {
        const manuscripts = yield* ManuscriptService;

        const first = yield* manuscripts.compile({ projectId: project.projectId });
        expect(first.status).toBe("ready");
        expect(first.current).toBe(true);
        expect(observedDepCwd).toBe(NodeFS.realpathSync(realPaperDir));
        expect(runnerCalls).toBe(1);

        const cached = yield* manuscripts.compile({ projectId: project.projectId });
        expect(cached.key).toBe(first.key);
        expect(runnerCalls).toBe(1);
      }).pipe(Effect.provide(testLayer), Effect.ensuring(Effect.sync(() => workspace.cleanup())));
    },
  );
});
