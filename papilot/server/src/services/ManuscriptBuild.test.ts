// @effect-diagnostics nodeBuiltinImport:off -- Disposable LaTeX fixtures for build service tests.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { describe, expect, it } from "@effect/vitest";
import type { ManuscriptBuild, PapilotRpcError } from "@papilot/contracts";
import {
  BuildCancelledError,
  BuildError,
  collectBuildDependencies,
  readBoundedFile,
  type CompileOptions,
  type CompileResult,
} from "@papilot/latex/compiler";
import { whichExecutable } from "@papilot/latex/installation";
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
import { ManuscriptService, makeLayer as makeManuscriptLayer } from "./ManuscriptService.ts";
import { layer as papilotSettingsLayer } from "./PapilotSettingsService.ts";
import * as PapilotSqlite from "../persistence/PapilotSqlite.ts";
import {
  createTestWorkspace,
  makePapilotTestLayer,
  makeTestHostLayer,
  writeDisposablePaper,
} from "../testHelpers.ts";

const hasLatexmk = Boolean(whichExecutable("latexmk") && whichExecutable("pdflatex"));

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
          if (runnerCalls === 2) {
            // Forced build where TeX consumed fig.png and fig.png was deleted before TeX exited.
            NodeFS.rmSync(NodePath.join(paperDir, "fig.png"), { force: true });
          }
          const dependencies = collectBuildDependencies({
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
            dependencies,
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
          if (deleteAction === "symlink-target") {
            NodeFS.rmSync(NodePath.join(paperDir, "real-target.png"), { force: true });
          } else if (deleteAction === "dotdot-file") {
            NodeFS.rmSync(NodePath.join(paperDir, "..fig.png"), { force: true });
          }
          const dependencies = collectBuildDependencies({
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
            dependencies,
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
          return {
            pdfPath,
            synctexPath: null,
            logPath,
            outDir: opts.outDir,
            jobName: "main",
            warnings: [],
            errors: [],
            transcript: "",
            dependencies: collectBuildDependencies({
              flsPath,
              fdbPath: NodePath.join(opts.outDir, "main.fdb_latexmk"),
              cwd: opts.cwd,
              workspaceRoot: opts.workspaceRoot ?? opts.cwd,
              outDir: opts.outDir,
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
    "maintains instant DB-before-publish and subscriber/snapshot consistency across deterministic interleavings of compile, cancel, root-switch, defect, postprocess, and interrupt",
    () => {
      const workspace = createTestWorkspace("papilot-build-actor-prop-");
      const paperDir = writeDisposablePaper(NodePath.join(workspace.stateDir, "paper"), {
        "main.tex": "\\documentclass{article}\n\\begin{document}\nActor Main.\n\\end{document}\n",
        "two.tex": "\\documentclass{article}\n\\begin{document}\nActor Two.\n\\end{document}\n",
      });
      const project = workspace.addProject("proj-actor", paperDir, "Actor Paper");

      // Deterministic PRNG (mulberry32) with zero wall-clock timers.
      let seed = 0x5eed1234;
      const nextRand = () => {
        seed = (seed + 0x6d2b79f5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };

      let autoFinish = false;
      let nextCallThrowsSync = false;
      let startNotify: (() => void) | null = null;
      let abortNotify: (() => void) | null = null;
      const activeRunners = new Set<{
        readonly opts: CompileOptions;
        readonly finish: (mode: "succeed" | "fail" | "cancel") => void;
      }>();
      const activePostReads = new Set<() => void>();
      let pausePostReads = false;

      const finishActiveRunners = (mode: "succeed" | "fail" | "cancel" = "succeed") => {
        for (const r of Array.from(activeRunners)) r.finish(mode);
      };
      const releasePostReads = () => {
        for (const release of Array.from(activePostReads)) {
          activePostReads.delete(release);
          release();
        }
      };

      // Intercept ManuscriptEvents.publish synchronously on the actor fiber to verify
      // DB-before-publish and active-root consistency at the exact instant of publication.
      const instantViolations: string[] = [];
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
                if (pid === project.projectId && payload.type === "build_updated") {
                  const paperRows = yield* sql<{ readonly main: string }>`
                    SELECT main FROM paper_projects WHERE project_id = ${pid}
                  `.pipe(
                    Effect.orElseSucceed(() => [] as ReadonlyArray<{ readonly main: string }>),
                  );
                  const currentMain = paperRows[0]?.main;
                  const buildRows = currentMain
                    ? yield* sql<{ readonly build_key: string; readonly status: string }>`
                        SELECT build_key, status FROM manuscript_builds
                        WHERE project_id = ${pid} AND document = ${currentMain}
                      `.pipe(
                        Effect.orElseSucceed(
                          () =>
                            [] as ReadonlyArray<{
                              readonly build_key: string;
                              readonly status: string;
                            }>,
                        ),
                      )
                    : [];
                  const dbRow = buildRows[0];
                  if (payload.build.status === "ready" || payload.build.status === "failed") {
                    if (
                      !dbRow ||
                      dbRow.build_key !== payload.build.key ||
                      dbRow.status !== payload.build.status
                    ) {
                      instantViolations.push(
                        `DB mismatch at publish: event=${payload.build.status}:${payload.build.key ?? "none"}, db=${dbRow?.status ?? "none"}:${dbRow?.build_key ?? "none"} (main=${currentMain ?? "none"})`,
                      );
                    }
                  } else if (payload.build.status === "idle" && dbRow) {
                    instantViolations.push(
                      `idle published while DB row exists: db=${dbRow.status}:${dbRow.build_key} (main=${currentMain ?? "none"})`,
                    );
                  }
                }
                return yield* realEvents.publish(pid, payload);
              }),
          });
        }),
      ).pipe(Layer.provide(Layer.mergeAll(ManuscriptEvents.layer, sqlLayer)));

      const serviceDeps = Layer.mergeAll(
        baseDeps,
        checkedEventsLayer,
        papilotSettingsLayer.pipe(Layer.provide(baseDeps)),
        annotationServiceLayer.pipe(Layer.provide(Layer.mergeAll(baseDeps, checkedEventsLayer))),
      );

      const testLayer = makeManuscriptLayer({
        compileRunner: (opts) => {
          if (nextCallThrowsSync) {
            nextCallThrowsSync = false;
            throw new Error("deterministic sync defect");
          }
          return (async () => {
            let settled = false;
            let resolveGate: ((mode: "succeed" | "fail" | "cancel") => void) | null = null;
            const gate = new Promise<"succeed" | "fail" | "cancel">((resolve) => {
              resolveGate = resolve;
            });
            const entry = {
              opts,
              finish: (mode: "succeed" | "fail" | "cancel") => {
                if (settled) return;
                settled = true;
                activeRunners.delete(entry);
                resolveGate?.(mode);
              },
            };
            activeRunners.add(entry);
            startNotify?.();
            startNotify = null;

            const onAbort = () => {
              abortNotify?.();
              abortNotify = null;
              entry.finish("cancel");
            };
            if (opts.signal?.aborted) {
              onAbort();
            } else {
              opts.signal?.addEventListener("abort", onAbort, { once: true });
            }
            if (autoFinish && !opts.signal?.aborted) {
              entry.finish("succeed");
            }

            const outcome = await gate;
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
          })();
        },
        readFile: async (filePath, maxBytes) => {
          if (pausePostReads && filePath.endsWith(".log")) {
            await new Promise<void>((resolve) => {
              activePostReads.add(resolve);
            });
          }
          return readBoundedFile(filePath, maxBytes);
        },
        progressCoalesceMs: 0,
      }).pipe(Layer.provideMerge(serviceDeps));

      return Effect.gen(function* () {
        const manuscripts = yield* ManuscriptService;
        const events = yield* ManuscriptEvents.ManuscriptEvents;

        let fenceCounter = 0;
        interface SubHandle {
          readonly state: { current: unknown };
          readonly fences: Map<string, Deferred.Deferred<void>>;
          readonly fiber: Fiber.Fiber<void, PapilotRpcError>;
        }
        const startSubscriber = () =>
          Effect.gen(function* () {
            const ready = yield* Deferred.make<void>();
            const fences = new Map<string, Deferred.Deferred<void>>();
            const handle: SubHandle = {
              state: { current: null },
              fences,
              fiber: undefined as unknown as Fiber.Fiber<void, PapilotRpcError>,
            };
            const fiber = yield* manuscripts.subscribe({ projectId: project.projectId }).pipe(
              Stream.runForEach((event) =>
                Effect.gen(function* () {
                  if (event.type === "snapshot") {
                    handle.state.current = event.snapshot.build;
                    yield* Deferred.succeed(ready, undefined);
                  } else if (event.type === "build_updated") {
                    handle.state.current = event.build;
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
            (handle as { fiber: Fiber.Fiber<void, PapilotRpcError> }).fiber = fiber;
            yield* Deferred.await(ready);
            return handle;
          });

        // Strict FIFO fence: publishing an outline marker after quiescence proves every
        // preceding build_updated event has been delivered without timers or polling.
        const assertSubscribersMatch = (subs: ReadonlyArray<SubHandle>, expected: unknown) =>
          Effect.gen(function* () {
            const sig = `fence-${++fenceCounter}`;
            const waiters = yield* Effect.forEach(subs, (sub) =>
              Deferred.make<void>().pipe(
                Effect.tap((deferred) => Effect.sync(() => sub.fences.set(sig, deferred))),
              ),
            );
            yield* events.publish(project.projectId, {
              type: "outline_updated",
              outline: { document: "main.tex", nodes: [], warnings: [], signature: sig },
            });
            for (const waiter of waiters) {
              yield* Deferred.await(waiter);
            }
            for (const sub of subs) {
              expect(sub.state.current).toEqual(expected);
            }
          });

        const subGlobal = yield* startSubscriber();

        // Phase 0: Idle -> A superseded by B -> B interrupted while A shutting down.
        for (let round = 0; round < 3; round++) {
          autoFinish = false;
          const startedA = new Promise<void>((resolve) => {
            startNotify = resolve;
          });
          const abortedA = new Promise<void>((resolve) => {
            abortNotify = resolve;
          });
          const fiberA = yield* manuscripts
            .compile({ projectId: project.projectId, force: true })
            .pipe(Effect.forkChild);
          yield* Effect.promise(() => startedA);
          const fiberB = yield* manuscripts
            .compile({ projectId: project.projectId, force: true })
            .pipe(Effect.forkChild);
          yield* Effect.promise(() => abortedA);
          yield* Fiber.interrupt(fiberB);
          yield* Fiber.join(fiberA).pipe(Effect.result);
          const snapIdle = yield* manuscripts.getSnapshot({ projectId: project.projectId });
          expect(snapIdle.build).toEqual({ status: "idle", current: false });
          yield* assertSubscribersMatch([subGlobal], snapIdle.build);
        }

        // Phase 1: Cached build -> A superseded by B -> B interrupted -> C cache hit.
        autoFinish = false;
        const startedSeed = new Promise<void>((resolve) => {
          startNotify = resolve;
        });
        const seedBuildFiber = yield* manuscripts
          .compile({ projectId: project.projectId, force: true })
          .pipe(Effect.forkChild);
        yield* Effect.promise(() => startedSeed);
        finishActiveRunners("succeed");
        const cachedSeed = yield* Fiber.join(seedBuildFiber);
        expect(cachedSeed.status).toBe("ready");
        yield* assertSubscribersMatch([subGlobal], cachedSeed);

        for (let round = 0; round < 3; round++) {
          autoFinish = false;
          const startedA = new Promise<void>((resolve) => {
            startNotify = resolve;
          });
          const abortedA = new Promise<void>((resolve) => {
            abortNotify = resolve;
          });
          const fiberA = yield* manuscripts
            .compile({ projectId: project.projectId, force: true })
            .pipe(Effect.forkChild);
          yield* Effect.promise(() => startedA);
          const fiberB = yield* manuscripts
            .compile({ projectId: project.projectId, force: true })
            .pipe(Effect.forkChild);
          yield* Effect.promise(() => abortedA);
          yield* Fiber.interrupt(fiberB);
          const fiberC = yield* manuscripts
            .compile({ projectId: project.projectId, force: false })
            .pipe(Effect.forkChild);

          const resA = yield* Fiber.join(fiberA).pipe(Effect.result);
          const resC = yield* Fiber.join(fiberC);
          expect(Result.isFailure(resA)).toBe(true);
          expect(resC.status).toBe("ready");
          expect(resC.key).toBe(cachedSeed.key);

          const snap = yield* manuscripts.getSnapshot({ projectId: project.projectId });
          expect(snap.build).toEqual(cachedSeed);
          yield* assertSubscribersMatch([subGlobal], snap.build);
        }

        // Phase 2: 25 deterministic interleavings across compile, cancel, root-switch, defect,
        // paused postprocessing, progress, and fiber interruption.
        for (let trial = 0; trial < 25; trial++) {
          autoFinish = false;
          pausePostReads = trial % 2 === 1;
          const subTrial = yield* startSubscriber();
          const inFlightFibers: Array<Fiber.Fiber<ManuscriptBuild, PapilotRpcError>> = [];

          for (let step = 0; step < 12; step++) {
            const roll = nextRand();
            if (roll < 0.24) {
              inFlightFibers.push(
                yield* manuscripts
                  .compile({ projectId: project.projectId, force: true })
                  .pipe(Effect.forkChild),
              );
            } else if (roll < 0.38) {
              inFlightFibers.push(
                yield* manuscripts
                  .compile({ projectId: project.projectId, force: false })
                  .pipe(Effect.forkChild),
              );
            } else if (roll < 0.52) {
              yield* manuscripts.cancelCompile(project.projectId);
            } else if (roll < 0.62) {
              const targetDoc = nextRand() < 0.5 ? "main.tex" : "two.tex";
              yield* manuscripts.configurePaper({ projectId: project.projectId, main: targetDoc });
            } else if (roll < 0.72 && inFlightFibers.length > 0) {
              const idx = Math.floor(nextRand() * inFlightFibers.length);
              const picked = inFlightFibers.splice(idx, 1)[0]!;
              yield* Fiber.interrupt(picked);
            } else if (roll < 0.8) {
              for (const r of activeRunners) {
                r.opts.onProgress?.({
                  step: "tex",
                  pass: 1,
                  pages: step + 1,
                  total: null,
                  startedAt: 1,
                });
              }
            } else if (roll < 0.86) {
              nextCallThrowsSync = true;
              inFlightFibers.push(
                yield* manuscripts
                  .compile({ projectId: project.projectId, force: true })
                  .pipe(Effect.forkChild),
              );
            } else if (roll < 0.94) {
              finishActiveRunners(nextRand() < 0.75 ? "succeed" : "fail");
            } else {
              releasePostReads();
            }
            yield* Effect.yieldNow;
          }

          // Deterministically drain every active runner, postprocessor, and caller fiber.
          autoFinish = true;
          pausePostReads = false;
          nextCallThrowsSync = false;
          finishActiveRunners("succeed");
          releasePostReads();
          for (const f of inFlightFibers) {
            yield* Fiber.join(f).pipe(Effect.result);
          }

          const finalSnap = yield* manuscripts.getSnapshot({ projectId: project.projectId });
          expect(finalSnap.build.status).not.toBe("building");
          expect(yield* manuscripts.cancelCompile(project.projectId)).toEqual({ cancelled: false });
          expect(instantViolations).toEqual([]);

          yield* assertSubscribersMatch([subGlobal, subTrial], finalSnap.build);
          yield* Fiber.interrupt(subTrial.fiber);
        }

        // Final liveness check: actor must still complete a fresh build cleanly.
        const healthy = yield* manuscripts.compile({ projectId: project.projectId, force: true });
        expect(healthy.status).toBe("ready");
        expect(instantViolations).toEqual([]);
        yield* assertSubscribersMatch([subGlobal], healthy);
        yield* Fiber.interrupt(subGlobal.fiber);
      }).pipe(Effect.provide(testLayer), Effect.ensuring(Effect.sync(() => workspace.cleanup())));
    },
  );
});
