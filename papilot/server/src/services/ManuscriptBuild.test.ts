// @effect-diagnostics nodeBuiltinImport:off -- Disposable LaTeX fixtures for build service tests.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { describe, expect, it } from "@effect/vitest";
import type { ManuscriptBuild, PapilotRpcError } from "@papilot/contracts";
import {
  BuildCancelledError,
  collectBuildDependencies,
  type CompileOptions,
  type CompileResult,
} from "@papilot/latex/compiler";
import { whichExecutable } from "@papilot/latex/installation";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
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
        cancelHook = () => manuscripts.cancelCompile(project.projectId).pipe(Effect.ignore);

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

  it.live(
    "guarantees every subscriber reaches a terminal build_updated equal to getSnapshot().build across A-cancel/B-interrupt/C-cache-hit and randomized interleavings",
    () => {
      const workspace = createTestWorkspace("papilot-build-actor-prop-");
      const paperDir = writeDisposablePaper(NodePath.join(workspace.stateDir, "paper"), {
        "main.tex": "\\documentclass{article}\n\\begin{document}\nActor Test.\n\\end{document}\n",
      });
      const project = workspace.addProject("proj-actor", paperDir, "Actor Paper");

      // Deterministic PRNG (mulberry32) so randomized interleavings are 100% reproducible.
      let seed = 0x5eed1234;
      const nextRand = () => {
        seed = (seed + 0x6d2b79f5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };

      let autoFinish = false;
      let startNotify: (() => void) | null = null;
      let abortNotify: (() => void) | null = null;
      const activeRunners = new Set<{
        readonly finish: (mode: "succeed" | "cancel") => void;
      }>();
      const finishActiveRunners = () => {
        for (const r of Array.from(activeRunners)) r.finish("succeed");
      };

      const testLayer = makePapilotTestLayer(workspace, {
        compileRunner: async (opts) => {
          let settled = false;
          let resolveGate: ((mode: "succeed" | "cancel") => void) | null = null;
          const gate = new Promise<"succeed" | "cancel">((resolve) => {
            resolveGate = resolve;
          });
          const entry = {
            finish: (mode: "succeed" | "cancel") => {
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
            // Delay abort exit by one or two microtasks randomly to exercise shutdown interleavings.
            if (nextRand() < 0.5) {
              queueMicrotask(() => entry.finish("cancel"));
            } else {
              queueMicrotask(() => queueMicrotask(() => entry.finish("cancel")));
            }
          };
          if (opts.signal?.aborted) {
            onAbort();
          } else {
            opts.signal?.addEventListener("abort", onAbort, { once: true });
          }
          if (autoFinish && !opts.signal?.aborted) {
            queueMicrotask(() => entry.finish("succeed"));
          }

          const outcome = await gate;
          if (outcome === "cancel" || opts.signal?.aborted) {
            throw new BuildCancelledError();
          }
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

        // Track subscriber build states continuously across all runs (folded from snapshot + build_updated).
        interface SubHandle {
          readonly state: { current: unknown };
          waiter: {
            readonly expectedJson: string;
            readonly done: Deferred.Deferred<void>;
          } | null;
          readonly fiber: Fiber.Fiber<void, PapilotRpcError>;
        }
        const startSubscriber = () =>
          Effect.gen(function* () {
            const ready = yield* Deferred.make<void>();
            const handle: SubHandle = {
              state: { current: null },
              waiter: null,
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
                  }
                  if (
                    handle.waiter !== null &&
                    JSON.stringify(handle.state.current) === handle.waiter.expectedJson
                  ) {
                    const done = handle.waiter.done;
                    handle.waiter = null;
                    yield* Deferred.succeed(done, undefined);
                  }
                }),
              ),
              Effect.forkChild,
            );
            (handle as { fiber: Fiber.Fiber<void, PapilotRpcError> }).fiber = fiber;
            yield* Deferred.await(ready);
            return handle;
          });

        const waitUntilSubscriberMatches = (sub: SubHandle, expected: unknown) =>
          Effect.gen(function* () {
            const expectedJson = JSON.stringify(expected);
            if (JSON.stringify(sub.state.current) === expectedJson) return;
            const done = yield* Deferred.make<void>();
            sub.waiter = { expectedJson, done };
            if (JSON.stringify(sub.state.current) === expectedJson) {
              sub.waiter = null;
              return;
            }
            yield* Deferred.await(done).pipe(Effect.timeoutOption("1 second"));
            sub.waiter = null;
            expect(sub.state.current).toEqual(expected);
          });

        const subGlobal = yield* startSubscriber();

        // Phase 0: Start from idle (no prior build) and exercise cancel/interrupt returning exact idle state.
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
          yield* waitUntilSubscriberMatches(subGlobal, snapIdle.build);
        }

        // Phase 1: Targeted A-cancel / B-interrupt / C-cache-hit sequence (after establishing a cached build).
        autoFinish = false;
        const startedSeed = new Promise<void>((resolve) => {
          startNotify = resolve;
        });
        const seedBuildFiber = yield* manuscripts
          .compile({ projectId: project.projectId, force: true })
          .pipe(Effect.forkChild);
        yield* Effect.promise(() => startedSeed);
        finishActiveRunners();
        const cachedSeed = yield* Fiber.join(seedBuildFiber);
        expect(cachedSeed.status).toBe("ready");
        yield* waitUntilSubscriberMatches(subGlobal, cachedSeed);

        for (let round = 0; round < 5; round++) {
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
          yield* waitUntilSubscriberMatches(subGlobal, snap.build);
        }

        // Phase 2: 25 randomized interleavings of compile(force), compile(cached), cancel, interrupt, and finish.
        for (let trial = 0; trial < 25; trial++) {
          autoFinish = false;
          const subTrial = yield* startSubscriber();
          const inFlightFibers: Array<Fiber.Fiber<ManuscriptBuild, PapilotRpcError>> = [];

          for (let step = 0; step < 10; step++) {
            const roll = nextRand();
            if (roll < 0.32) {
              inFlightFibers.push(
                yield* manuscripts
                  .compile({ projectId: project.projectId, force: true })
                  .pipe(Effect.forkChild),
              );
            } else if (roll < 0.54) {
              inFlightFibers.push(
                yield* manuscripts
                  .compile({ projectId: project.projectId, force: false })
                  .pipe(Effect.forkChild),
              );
            } else if (roll < 0.72) {
              yield* manuscripts.cancelCompile(project.projectId);
            } else if (roll < 0.88 && inFlightFibers.length > 0) {
              const idx = Math.floor(nextRand() * inFlightFibers.length);
              const picked = inFlightFibers.splice(idx, 1)[0]!;
              yield* Fiber.interrupt(picked);
            } else {
              finishActiveRunners();
            }
            yield* Effect.yieldNow;
          }

          // Drain any remaining runners and await every forked caller fiber.
          autoFinish = true;
          finishActiveRunners();
          for (const f of inFlightFibers) {
            yield* Fiber.join(f).pipe(Effect.result);
          }

          const finalSnap = yield* manuscripts.getSnapshot({ projectId: project.projectId });
          expect(finalSnap.build.status).not.toBe("building");
          expect(yield* manuscripts.cancelCompile(project.projectId)).toEqual({ cancelled: false });

          yield* waitUntilSubscriberMatches(subGlobal, finalSnap.build);
          yield* waitUntilSubscriberMatches(subTrial, finalSnap.build);
          yield* Fiber.interrupt(subTrial.fiber);
        }

        yield* Fiber.interrupt(subGlobal.fiber);
      }).pipe(Effect.provide(testLayer), Effect.ensuring(Effect.sync(() => workspace.cleanup())));
    },
  );
});
