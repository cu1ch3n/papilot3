// @effect-diagnostics nodeBuiltinImport:off -- Disposable LaTeX fixtures for build service tests.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import { describe, expect, it } from "@effect/vitest";
import {
  countProblems,
  type BuildProblem,
  type ManuscriptBuild,
  type PageDimensions,
  type PapilotRpcError,
} from "@papilot/contracts";
import {
  BuildCancelledError,
  BuildError,
  compileLatex,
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
import * as Result from "effect/Result";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { ProjectId, ThreadId } from "@t3tools/contracts";
import * as ServerExtensions from "@t3tools/shared/serverExtensions";
import { layer as annotationServiceLayer } from "./AnnotationService.ts";
import * as ManuscriptEvents from "./ManuscriptEvents.ts";
import {
  buildPdfRouteUrl,
  buildSynctexRouteUrl,
  ManuscriptService,
  makeLayer as makeManuscriptLayer,
} from "./ManuscriptService.ts";
import * as PapilotSqlite from "../persistence/PapilotSqlite.ts";
import {
  createTestWorkspace,
  makePapilotTestLayer,
  makeTestHostLayer,
  writeDisposablePaper,
} from "../testHelpers.ts";

const hasLatexmk = Boolean(whichExecutable("latexmk") && whichExecutable("pdflatex"));
const hasBibtex = Boolean(hasLatexmk && whichExecutable("bibtex"));

function stubCompileResult(outDir: string, mainFile = "main.tex", body = "stub"): CompileResult {
  NodeFS.mkdirSync(outDir, { recursive: true });
  const jobName = NodePath.posix.basename(mainFile, ".tex");
  const pdfPath = NodePath.join(outDir, `${jobName}.pdf`);
  const logPath = NodePath.join(outDir, `${jobName}.log`);
  NodeFS.writeFileSync(pdfPath, `%PDF-1.4\n% ${body}\n%%EOF\n`);
  NodeFS.writeFileSync(logPath, `(./${mainFile})\n`);
  return {
    pdfPath,
    synctexPath: null,
    logPath,
    outDir,
    jobName,
    warnings: [],
    errors: [],
    transcript: "",
    seconds: 0.01,
  };
}

describe("ManuscriptService build pipeline", () => {
  it.live.skipIf(!hasLatexmk)(
    "runs latexmk in place: no TeX pass when unchanged, an edited section shows in the PDF, and a TeX error keeps the last good PDF with parsed errors",
    () => {
      const workspace = createTestWorkspace("papilot-build-service-");
      const mainTex = (body: string) =>
        [
          "\\pdfcompresslevel=0 \\pdfobjcompresslevel=0",
          "\\documentclass{article}",
          "\\input{section}",
          "\\begin{document}",
          "\\section{Introduction}",
          body,
          "\\end{document}",
          "",
        ].join("\n");
      const paperDir = writeDisposablePaper(NodePath.join(workspace.stateDir, "paper"), {
        "paper/section.tex": "\\newcommand{\\sectiontext}{Version 4242}\n",
        "paper/main.tex": mainTex("\\sectiontext. See Section~\\ref{sec:missing}."),
      });
      const project = workspace.addProject("proj-build", paperDir, "Build Paper");
      const segment = (value: string) =>
        NodeCrypto.createHash("sha256").update(value).digest("hex").slice(0, 24);
      const buildDir = NodePath.join(
        workspace.stateDir,
        "papilot",
        "builds",
        segment(project.projectId),
        segment("paper/main.tex"),
        "build",
      );
      const statNs = (path: string) => NodeFS.statSync(path, { bigint: true }).mtimeNs;

      return Effect.gen(function* () {
        const manuscripts = yield* ManuscriptService;
        const projectId = project.projectId;

        const streamFiber = yield* manuscripts.subscribe({ projectId }).pipe(
          Stream.takeUntil(
            (event) => event.type === "build_updated" && event.build.status === "ready",
          ),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* Effect.yieldNow;

        const built = yield* manuscripts.compile({ projectId });
        expect(built.status).toBe("ready");
        expect(built.current).toBe(true);
        expect(built.pages?.length).toBe(1);
        expect(built.pdfUrl).toContain(`/api/papilot/projects/${projectId}/builds/`);
        expect(built.synctexUrl).toContain("/synctex");
        expect(built.problems?.warnings ?? 0).toBeGreaterThanOrEqual(1);
        const types = [...(yield* Fiber.join(streamFiber))].map((event) => event.type);
        expect(types[0]).toBe("snapshot");
        expect(types).toContain("build_updated");

        // Nested root problem paths are not double-prefixed ("paper/paper/main.tex").
        const problems = yield* manuscripts.getProblems({ projectId });
        const missingRef = problems.problems.find(
          (p) => p.kind === "reference" && p.key === "sec:missing",
        );
        expect(missingRef?.file).toBe("paper/main.tex");

        // Unchanged: latexmk's own "nothing to do" — no TeX pass rewrites the PDF or the log.
        const pdfBefore = statNs(NodePath.join(buildDir, "main.pdf"));
        const logBefore = statNs(NodePath.join(buildDir, "main.log"));
        const unchanged = yield* manuscripts.compile({ projectId });
        expect(unchanged.key).toBe(built.key);
        expect(statNs(NodePath.join(buildDir, "main.pdf"))).toBe(pdfBefore);
        expect(statNs(NodePath.join(buildDir, "main.log"))).toBe(logBefore);

        // An edited section rebuilds and the published PDF shows the new text.
        NodeFS.writeFileSync(
          NodePath.join(paperDir, "paper/section.tex"),
          "\\newcommand{\\sectiontext}{Version 7373}\n",
        );
        const edited = yield* manuscripts.compile({ projectId });
        expect(edited.status).toBe("ready");
        expect(edited.key).not.toBe(built.key);
        const editedArtifact = yield* manuscripts.resolveBuildArtifact(projectId, "latest");
        const editedPdf = NodeFS.readFileSync(editedArtifact!.pdfPath, "latin1");
        expect(editedPdf).toContain("7373");
        expect(editedPdf).not.toContain("4242");
        const logResult = yield* manuscripts.getLog({ projectId });
        expect(logResult.log).toContain("sec:missing");

        // A TeX error that yields no PDF keeps serving the last good PDF and reports the errors.
        NodeFS.writeFileSync(
          NodePath.join(paperDir, "paper/main.tex"),
          mainTex("\\input{does-not-exist}"),
        );
        const failed = yield* manuscripts.compile({ projectId });
        expect(failed.status).toBe("failed");
        expect(failed.current).toBe(false);
        expect(failed.failureId).toBeDefined();
        expect(failed.problems?.errors ?? 0).toBeGreaterThanOrEqual(1);
        expect(failed.key).toBe(edited.key);
        expect(failed.pdfUrl).toBeDefined();
        const failedProblems = yield* manuscripts.getProblems({ projectId });
        expect(failedProblems.problems.some((p) => p.severity === "error")).toBe(true);
        const kept = yield* manuscripts.resolveBuildArtifact(projectId, "latest");
        expect(NodeFS.readFileSync(kept!.pdfPath, "latin1")).toBe(editedPdf);

        // latexmk recovers in the same build directory once the error is fixed.
        NodeFS.writeFileSync(NodePath.join(paperDir, "paper/main.tex"), mainTex("\\sectiontext."));
        const recovered = yield* manuscripts.compile({ projectId });
        expect(recovered.status).toBe("ready");
        expect(recovered.current).toBe(true);
      }).pipe(
        Effect.provide(makePapilotTestLayer(workspace)),
        Effect.ensuring(Effect.sync(() => workspace.cleanup())),
      );
    },
  );

  it.live(
    "wipes the build directory only for Clean rebuild, never after a TeX error, a cancel or a timeout",
    () => {
      const workspace = createTestWorkspace("papilot-build-wipe-");
      const paperDir = writeDisposablePaper(NodePath.join(workspace.stateDir, "paper"));
      const project = workspace.addProject("proj-wipe", paperDir, "Wipe Paper");

      type Step = "ok" | "tex-error" | "hang" | "timeout";
      const steps: Step[] = [];
      const sawLeftover: boolean[] = [];
      const started = { next: Promise.withResolvers<void>() };

      const compileRunner = async (opts: CompileOptions): Promise<CompileResult> => {
        const leftover = NodePath.join(opts.outDir, "main.aux");
        sawLeftover.push(NodeFS.existsSync(leftover));
        NodeFS.writeFileSync(leftover, "\\relax\n");
        const step = steps.shift() ?? "ok";
        started.next.resolve();
        if (step === "tex-error")
          throw new BuildError(
            "Undefined control sequence.",
            [],
            "! Undefined control sequence.\n",
          );
        if (step === "timeout")
          throw new BuildError("LaTeX compilation timed out after 300s.", [], undefined, true);
        if (step === "hang") {
          await new Promise<void>((resolve) =>
            opts.signal?.addEventListener("abort", () => resolve(), { once: true }),
          );
          throw new BuildCancelledError();
        }
        return stubCompileResult(opts.outDir);
      };

      return Effect.gen(function* () {
        const manuscripts = yield* ManuscriptService;
        const projectId = project.projectId;
        const compileStep = (step: Step, input: { force?: boolean } = {}) => {
          steps.push(step);
          return manuscripts.compile({ projectId, ...input }).pipe(Effect.result);
        };

        yield* compileStep("ok"); // fresh directory
        yield* compileStep("ok"); // latexmk keeps its aux files between compiles
        yield* compileStep("tex-error");
        yield* compileStep("ok"); // a TeX error doesn't wipe

        started.next = Promise.withResolvers<void>();
        steps.push("hang");
        const hung = yield* manuscripts.compile({ projectId }).pipe(Effect.forkChild);
        yield* Effect.promise(() => started.next.promise);
        expect((yield* manuscripts.cancelCompile(projectId)).cancelled).toBe(true);
        expect(Result.isFailure(yield* Fiber.join(hung).pipe(Effect.result))).toBe(true);
        yield* compileStep("ok"); // a cancel doesn't wipe

        yield* compileStep("timeout");
        yield* compileStep("ok"); // a timeout doesn't wipe

        const rebuilt = yield* compileStep("ok", { force: true }); // Clean rebuild
        expect(Result.isSuccess(rebuilt) && rebuilt.success.status).toBe("ready");

        expect(sawLeftover).toEqual([false, true, true, true, true, true, true, true, false]);
      }).pipe(
        Effect.provide(makePapilotTestLayer(workspace, { compileRunner, progressCoalesceMs: 0 })),
        Effect.ensuring(Effect.sync(() => workspace.cleanup())),
      );
    },
  );

  it.live(
    "publishes each build into its own directory keyed by PDF and SyncTeX content, switches only on commit, prunes superseded keys, and leaves nothing behind when staging fails or is cancelled",
    () => {
      const workspace = createTestWorkspace("papilot-build-publish-");
      const paperDir = writeDisposablePaper(NodePath.join(workspace.stateDir, "paper"));
      const project = workspace.addProject("proj-publish", paperDir, "Publish Paper");
      const synctexOutputs: string[] = [];
      let copyMode: "ok" | "fail-synctex" | "pause-log" = "ok";
      const copied: string[] = [];
      const logCopyStarted = Promise.withResolvers<void>();
      const releaseLogCopy = Promise.withResolvers<void>();

      const compileRunner = async (opts: CompileOptions): Promise<CompileResult> => {
        const result = stubCompileResult(opts.outDir, "main.tex", "identical PDF bytes");
        const synctexPath = NodePath.join(opts.outDir, "main.synctex.gz");
        NodeFS.writeFileSync(synctexPath, synctexOutputs.shift() ?? "A");
        return { ...result, synctexPath };
      };
      // Both files hash fine, so a failure here is the second copy, after the PDF was copied.
      const copyFile = async (from: string, to: string, mode?: number) => {
        copied.push(NodePath.basename(from));
        if (copyMode === "fail-synctex" && from.endsWith(".synctex.gz")) {
          throw new Error("EIO: simulated copy failure");
        }
        if (copyMode === "pause-log" && from.endsWith(".log")) {
          logCopyStarted.resolve();
          await releaseLogCopy.promise;
        }
        await NodeFS.promises.copyFile(from, to, mode);
      };

      return Effect.gen(function* () {
        const manuscripts = yield* ManuscriptService;
        const projectId = project.projectId;
        const publishedRoot = NodePath.join(
          workspace.stateDir,
          "papilot",
          "builds",
          NodeCrypto.createHash("sha256").update(projectId).digest("hex").slice(0, 24),
          NodeCrypto.createHash("sha256").update("main.tex").digest("hex").slice(0, 24),
          "published",
        );

        synctexOutputs.push("A");
        const first = yield* manuscripts.compile({ projectId });
        const firstArtifact = yield* manuscripts.resolveBuildArtifact(projectId, first.key!);
        expect(NodePath.basename(NodePath.dirname(firstArtifact!.pdfPath))).toBe(first.key);
        expect(NodeFS.readFileSync(firstArtifact!.synctexPath!, "utf8")).toBe("A");

        // Same PDF bytes, different SyncTeX: a different key, so cached SyncTeX URLs stay correct.
        synctexOutputs.push("B");
        const second = yield* manuscripts.compile({ projectId });
        expect(second.key).not.toBe(first.key);
        const secondArtifact = yield* manuscripts.resolveBuildArtifact(projectId, second.key!);
        expect(NodeFS.readFileSync(secondArtifact!.synctexPath!, "utf8")).toBe("B");
        expect(yield* manuscripts.resolveBuildArtifact(projectId, first.key!)).toBeNull();
        expect(NodeFS.readdirSync(publishedRoot)).toEqual([second.key]);

        // The second copy fails after the PDF was copied: the served build doesn't change at all.
        copyMode = "fail-synctex";
        synctexOutputs.push("C");
        copied.length = 0;
        const failed = yield* manuscripts.compile({ projectId }).pipe(Effect.result);
        expect(Result.isFailure(failed)).toBe(true);
        expect(copied).toEqual(["main.pdf", "main.synctex.gz"]);
        const still = yield* manuscripts.resolveBuildArtifact(projectId, "latest");
        expect(still?.buildKey).toBe(second.key);
        expect(NodeFS.readFileSync(still!.synctexPath!, "utf8")).toBe("B");
        expect(NodeFS.readdirSync(publishedRoot)).toEqual([second.key]);

        // A cancel after staging removes the staged key directory and its log.
        copyMode = "pause-log";
        synctexOutputs.push("D");
        const cancelled = yield* manuscripts
          .compile({ projectId })
          .pipe(Effect.result, Effect.forkChild);
        yield* Effect.promise(() => logCopyStarted.promise);
        expect(NodeFS.readdirSync(publishedRoot)).toHaveLength(2);
        expect((yield* manuscripts.cancelCompile(projectId)).cancelled).toBe(true);
        releaseLogCopy.resolve();
        expect(Result.isFailure(yield* Fiber.join(cancelled))).toBe(true);
        expect(NodeFS.readdirSync(publishedRoot)).toEqual([second.key]);
        const committedLog = (yield* manuscripts.resolveBuildArtifact(projectId, "latest"))
          ?.logPath;
        expect(NodeFS.readdirSync(NodePath.join(publishedRoot, "..", "logs"))).toEqual([
          NodePath.basename(committedLog!),
        ]);
      }).pipe(
        Effect.provide(
          makePapilotTestLayer(workspace, { compileRunner, copyFile, progressCoalesceMs: 0 }),
        ),
        Effect.ensuring(Effect.sync(() => workspace.cleanup())),
      );
    },
  );

  it.live("deleting a project cancels its compile and removes its build directory", () => {
    const workspace = createTestWorkspace("papilot-build-delete-");
    const paperDir = writeDisposablePaper(NodePath.join(workspace.stateDir, "paper"));
    const project = workspace.addProject("proj-delete", paperDir, "Delete Paper");
    const projectBuilds = NodePath.join(
      workspace.stateDir,
      "papilot",
      "builds",
      NodeCrypto.createHash("sha256").update(project.projectId).digest("hex").slice(0, 24),
    );
    let calls = 0;
    const hanging = Promise.withResolvers<void>();
    let abortedWhileRunning = false;

    const compileRunner = async (opts: CompileOptions): Promise<CompileResult> => {
      if (++calls === 1) return stubCompileResult(opts.outDir);
      hanging.resolve();
      await new Promise<void>((resolve) =>
        opts.signal?.addEventListener("abort", () => resolve(), { once: true }),
      );
      abortedWhileRunning = true;
      throw new BuildCancelledError();
    };

    return Effect.gen(function* () {
      const manuscripts = yield* ManuscriptService;
      const projectId = project.projectId;
      expect((yield* manuscripts.compile({ projectId })).status).toBe("ready");
      expect(NodeFS.existsSync(projectBuilds)).toBe(true);

      const running = yield* manuscripts.compile({ projectId }).pipe(Effect.forkChild);
      yield* Effect.promise(() => hanging.promise);
      workspace.projects.delete(projectId);
      yield* manuscripts.deletePaperForProject(projectId);

      expect(abortedWhileRunning).toBe(true);
      expect(Result.isFailure(yield* Fiber.join(running).pipe(Effect.result))).toBe(true);
      expect(NodeFS.existsSync(projectBuilds)).toBe(false);
      expect(yield* manuscripts.getPaper(projectId)).toBeNull();
      expect(yield* manuscripts.resolveBuildArtifact(projectId, "latest")).toBeNull();
    }).pipe(
      Effect.provide(makePapilotTestLayer(workspace, { compileRunner, progressCoalesceMs: 0 })),
      Effect.ensuring(Effect.sync(() => workspace.cleanup())),
    );
  });

  it.live(
    "coalesces requests during a compile into one follow-up, lets interrupted callers detach without killing the compile, streams progress and the cancel terminal state, and buffers deltas before the snapshot",
    () => {
      const workspace = createTestWorkspace("papilot-build-concurrency-");
      const paperDir = writeDisposablePaper(NodePath.join(workspace.stateDir, "paper"));
      const project = workspace.addProject("proj-conc", paperDir, "Concurrency Paper");

      let calls = 0;
      let mode: "gated" | "progress-cancel" = "gated";
      let gate = Promise.withResolvers<void>();
      let gateStarted = Promise.withResolvers<void>();
      let secondStarted = Promise.withResolvers<void>();
      const progressStarted = Promise.withResolvers<void>();
      const abortedRuns: boolean[] = [];

      const compileRunner = async (opts: CompileOptions): Promise<CompileResult> => {
        const id = ++calls;
        if (mode === "progress-cancel") {
          opts.onProgress?.({ step: "tex", pass: 1, pages: 1, total: 4, startedAt: 1 });
          opts.onProgress?.({ step: "bibliography", pass: 1, pages: 2, total: 4, startedAt: 1 });
          progressStarted.resolve();
          await new Promise<void>((resolve) => {
            if (opts.signal?.aborted) return resolve();
            opts.signal?.addEventListener("abort", () => resolve(), { once: true });
          });
          throw new BuildCancelledError();
        }
        if (id === 1) {
          gateStarted.resolve();
          await gate.promise;
        }
        if (id === 2) secondStarted.resolve();
        abortedRuns.push(Boolean(opts.signal?.aborted));
        return stubCompileResult(opts.outDir, "main.tex", `run ${id}`);
      };
      const rearm = () => {
        calls = 0;
        gate = Promise.withResolvers<void>();
        gateStarted = Promise.withResolvers<void>();
        secondStarted = Promise.withResolvers<void>();
      };
      // Lets forked compile requests reach the project actor's mailbox.
      const settle = Effect.gen(function* () {
        for (let i = 0; i < 25; i++) yield* Effect.yieldNow;
      });

      const testLayer = makePapilotTestLayer(workspace, { compileRunner, progressCoalesceMs: 0 });

      return Effect.gen(function* () {
        const manuscripts = yield* ManuscriptService;
        const projectId = project.projectId;

        // Three requests during a compile, plus one that is interrupted, coalesce into one
        // follow-up compile; latexmk never runs concurrently and the first run isn't aborted.
        const first = yield* manuscripts.compile({ projectId }).pipe(Effect.forkChild);
        yield* Effect.promise(() => gateStarted.promise);
        const followers: Array<Fiber.Fiber<ManuscriptBuild, PapilotRpcError>> = [];
        for (let i = 0; i < 3; i++) {
          followers.push(yield* manuscripts.compile({ projectId }).pipe(Effect.forkChild));
        }
        const detached = yield* manuscripts.compile({ projectId }).pipe(Effect.forkChild);
        yield* settle;
        expect(calls).toBe(1);
        yield* Fiber.interrupt(detached);
        gate.resolve();

        const firstResult = yield* Fiber.join(first);
        expect(firstResult.status).toBe("ready");
        const followerResults: ManuscriptBuild[] = [];
        for (const follower of followers) followerResults.push(yield* Fiber.join(follower));
        expect(calls).toBe(2);
        expect(abortedRuns).toEqual([false, false]);
        expect(new Set(followerResults.map((result) => result.key)).size).toBe(1);
        expect(followerResults[0]!.key).not.toBe(firstResult.key);

        // An interrupted caller detaches; its compile still finishes and isn't aborted.
        rearm();
        abortedRuns.length = 0;
        const lone = yield* manuscripts.compile({ projectId }).pipe(Effect.forkChild);
        yield* Effect.promise(() => gateStarted.promise);
        yield* Fiber.interrupt(lone);
        const joined = yield* manuscripts.compile({ projectId }).pipe(Effect.forkChild);
        yield* settle;
        gate.resolve();
        const joinedResult = yield* Fiber.join(joined);
        expect(joinedResult.status).toBe("ready");
        expect(calls).toBe(2);
        expect(abortedRuns).toEqual([false, false]);

        // The follow-up still runs when the only caller waiting for it disconnects, so an edit made
        // during the first compile reaches a PDF.
        rearm();
        const first2 = yield* manuscripts.compile({ projectId }).pipe(Effect.forkChild);
        yield* Effect.promise(() => gateStarted.promise);
        const queued = yield* manuscripts.compile({ projectId }).pipe(Effect.forkChild);
        yield* settle;
        yield* Fiber.interrupt(queued);
        gate.resolve();
        yield* Fiber.join(first2);
        yield* Effect.promise(() => secondStarted.promise);
        expect(calls).toBe(2);
        // A later request still compiles normally once the follow-up is done.
        const latest = yield* manuscripts.compile({ projectId });
        expect(latest.status).toBe("ready");
        expect(calls).toBe(3);

        // Live progress arrives while compiling, and cancelCompile emits a terminal build_updated.
        mode = "progress-cancel";
        const subOpened = yield* Deferred.make<void>();
        const progressArrived = yield* Deferred.make<void>();
        let sawProgress = false;
        const liveSub = yield* manuscripts.subscribe({ projectId }).pipe(
          Stream.tap((event) =>
            Effect.gen(function* () {
              if (event.type === "snapshot") yield* Deferred.succeed(subOpened, undefined);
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
        const runningBuild = yield* manuscripts.compile({ projectId }).pipe(Effect.forkChild);
        yield* Effect.promise(() => progressStarted.promise);
        yield* Deferred.await(progressArrived);
        const cancelled = yield* manuscripts.cancelCompile(projectId);
        expect(cancelled).toEqual({ cancelled: true });
        const cancelledResult = yield* Fiber.join(runningBuild).pipe(Effect.result);
        expect(Result.isFailure(cancelledResult)).toBe(true);
        const lastEvent = [...(yield* Fiber.join(liveSub))].at(-1);
        expect(lastEvent?.type).toBe("build_updated");
        if (lastEvent?.type === "build_updated") {
          expect(lastEvent.build.status).not.toBe("building");
          // The last good PDF stays published after a cancel.
          expect(lastEvent.build.key).toBe(latest.key);
        }

        // Subscribe buffers deltas before the snapshot so a concurrent change is never lost.
        const snapSeen = yield* Deferred.make<void>();
        const subWithRace = yield* manuscripts.subscribe({ projectId }).pipe(
          Stream.tap((event) =>
            event.type === "snapshot" ? Deferred.succeed(snapSeen, undefined) : Effect.void,
          ),
          Stream.takeUntil(
            (event) => event.type === "paper_updated" && event.paper?.latexmkrc === null,
          ),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* manuscripts.configurePaper({ projectId, haltOnError: true });
        yield* Deferred.await(snapSeen);
        yield* manuscripts.configurePaper({ projectId, latexmkrc: null });
        const subItems = [...(yield* Fiber.join(subWithRace))];
        const firstSnap = subItems[0];
        expect(firstSnap?.type).toBe("snapshot");
        const sawRacedChange =
          (firstSnap?.type === "snapshot" && firstSnap.snapshot.paper?.haltOnError === true) ||
          subItems.some(
            (item) => item.type === "paper_updated" && item.paper?.haltOnError === true,
          );
        expect(sawRacedChange).toBe(true);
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
            seconds: 0.01,
          };
        },
        progressCoalesceMs: 0,
      }).pipe(Layer.provideMerge(annotationServiceLayer), Layer.provide(baseDeps));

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
          seconds: 0.01,
        };
      };

      const runShutdownAtPausePoint = (
        point: "compile-publish-ready" | "configure-precommit" | "configure-publish",
      ) =>
        Effect.gen(function* () {
          const paused = yield* Deferred.make<void>();
          const neverResume = yield* Deferred.make<void>();
          let pauseTriggered = false;

          let hostCalls = 0;
          const pausedHostLayer = Layer.effect(
            ServerExtensions.ServerExtensionHost,
            Effect.gen(function* () {
              const real = yield* ServerExtensions.ServerExtensionHost;
              return ServerExtensions.ServerExtensionHost.of({
                ...real,
                getProject: (projectId) =>
                  Effect.gen(function* () {
                    // configurePaper's third lookup is its in-transaction recheck, just before commit.
                    if (point === "configure-precommit" && ++hostCalls === 3 && !pauseTriggered) {
                      pauseTriggered = true;
                      yield* Deferred.succeed(paused, undefined);
                      yield* Deferred.await(neverResume);
                    }
                    return yield* real.getProject(projectId);
                  }),
              });
            }),
          ).pipe(Layer.provide(makeTestHostLayer(workspace)));
          const baseDeps = Layer.mergeAll(
            pausedHostLayer,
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

          const layer = makeManuscriptLayer({
            compileRunner: async (opts) => makeMockCompiled(opts),
            progressCoalesceMs: 0,
          }).pipe(
            Layer.provideMerge(annotationServiceLayer),
            Layer.provideMerge(Layer.mergeAll(baseDeps, pausedEventsLayer)),
          );

          const serviceScope = yield* Scope.make();
          const ctx = yield* Layer.buildWithScope(layer, serviceScope);
          const manuscripts = yield* ManuscriptService.pipe(Effect.provide(ctx));

          if (point === "compile-publish-ready") {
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
        yield* runShutdownAtPausePoint("configure-precommit");
        yield* runShutdownAtPausePoint("configure-publish");
      }).pipe(Effect.ensuring(Effect.sync(() => workspace.cleanup())));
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
          // build_updated transitions the current operation expects, in order; then terminal.
          let expectedTransitions: Array<"building" | "terminal"> = [];
          let buildingEventsSeen = 0;

          interface ActiveRunner {
            readonly opts: CompileOptions;
            readonly finish: (mode: "succeed" | "fail" | "cancel") => void;
          }
          let activeRunner: ActiveRunner | null = null;
          let runnerStartedWaiter: Deferred.Deferred<void> | null = null;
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
                              readonly pdf_path: string | null;
                              readonly synctex_path: string | null;
                              readonly pages_json: string | null;
                              readonly problems_json: string | null;
                              readonly error: string | null;
                              readonly failure_id: string | null;
                              readonly built_at: number | null;
                            }>`
                              SELECT project_id, document, build_key, status,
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
                        const isBuildingEvent =
                          (expectedTransitions.shift() ?? "terminal") === "building";
                        if (isBuildingEvent) buildingEventsSeen += 1;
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
                            current: expectedStatus === "ready" && hasPdf,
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

          const serviceDeps = Layer.mergeAll(baseDeps, checkedEventsLayer);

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
              const onAbort = () => entry.finish("cancel");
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
                  seconds: 0.01,
                };
              });
            },
            // A synchronous file read eliminates libuv threadpool jitter.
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
            progressCoalesceMs: 0,
          }).pipe(Layer.provideMerge(annotationServiceLayer), Layer.provideMerge(serviceDeps));

          return yield* Effect.gen(function* () {
            const manuscripts = yield* ManuscriptService;
            const events = yield* ManuscriptEvents.ManuscriptEvents;

            let fenceId = 0;
            const subState: { current: ManuscriptBuild | null } = { current: null };
            const fences = new Map<string, Deferred.Deferred<void>>();
            let subBuildingSeen = 0;
            let terminalWaiter: {
              readonly afterBuilding: number;
              readonly done: Deferred.Deferred<void>;
            } | null = null;
            const subReady = yield* Deferred.make<void>();
            const subFiber = yield* manuscripts.subscribe({ projectId: project.projectId }).pipe(
              Stream.runForEach((event) =>
                Effect.gen(function* () {
                  if (event.type === "snapshot") {
                    subState.current = event.snapshot.build;
                    yield* Deferred.succeed(subReady, undefined);
                  } else if (event.type === "build_updated") {
                    subState.current = event.build;
                    if (event.build.status === "building") subBuildingSeen += 1;
                    else if (terminalWaiter && subBuildingSeen >= terminalWaiter.afterBuilding) {
                      yield* Deferred.succeed(terminalWaiter.done, undefined);
                    }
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
              expectedTransitions =
                mode === 2 ? ["building", "terminal", "building"] : ["building"];
              buildingEventsSeen = 0;
              subBuildingSeen = 0;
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
                // Compile A -> B coalesces behind it -> B disconnects -> A finishes, and the
                // follow-up B asked for still runs.
                runnerStartedWaiter = yield* Deferred.make<void>();
                const fA = yield* manuscripts
                  .compile({ projectId: project.projectId, force: true })
                  .pipe(Effect.result, Effect.forkChild);
                yield* Deferred.await(runnerStartedWaiter);
                const fB = yield* manuscripts
                  .compile({ projectId: project.projectId, force: true })
                  .pipe(Effect.result, Effect.forkChild);
                for (let i = 0; i < 25; i++) yield* Effect.yieldNow;
                yield* Fiber.interrupt(fB);
                const followUpCommitted = yield* Deferred.make<void>();
                terminalWaiter = { afterBuilding: 2, done: followUpCommitted };
                runnerStartedWaiter = yield* Deferred.make<void>();
                activeRunner!.finish("succeed");
                const resA = yield* Fiber.join(fA);
                expect(Result.isSuccess(resA)).toBe(true);
                yield* Deferred.await(runnerStartedWaiter);
                activeRunner!.finish("succeed");
                yield* Deferred.await(followUpCommitted);
                terminalWaiter = null;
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

              if (buildingEventsSeen !== (mode === 2 ? 2 : 1)) {
                violations.push(
                  `round ${round}: saw ${buildingEventsSeen} build_updated(building)`,
                );
              }
              yield* waitFenceAndCheck();
            }

            // 2. Bounded subscriber queue check inside the model (maxBufferSize: 8) driven
            // through real actor progress + terminal build_updated publication.
            expectedTransitions = ["building"];
            buildingEventsSeen = 0;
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
            if (buildingEventsSeen !== 1) {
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

  it.live.skipIf(!hasBibtex)(
    "reports BibTeX diagnostics on a ready build and rebuilds through latexmk's bibtex rule when a cited .bib entry is edited",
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
        "refs.bib": [
          "@article{alpha, title={First Edition}, author={Ada}, year={2025}, journal={J}}",
          "@article{alpha, title={Duplicate}, author={Ada}, year={2025}, journal={J}}",
          "",
        ].join("\n"),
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
        // BibTeX's own diagnostics (from main.blg) reach a ready build.
        const repeated = {
          kind: "error",
          severity: "error",
          message: "Repeated entry",
          file: "refs.bib",
          line: 2,
        };
        expect(first.problems?.errors ?? 0).toBeGreaterThanOrEqual(1);
        const firstProblems = yield* manuscripts.getProblems({ projectId: project.projectId });
        expect(firstProblems.problems).toContainEqual(repeated);

        // Every compile runs latexmk; with nothing to do the PDF and its key don't change.
        const unchanged = yield* manuscripts.compile({ projectId: project.projectId });
        expect(unchanged.key).toBe(first.key);
        expect(runnerCalls).toBe(2);
        const unchangedProblems = yield* manuscripts.getProblems({ projectId: project.projectId });
        expect(unchangedProblems.problems).toContainEqual(repeated);

        // latexmk tracks the .bib through its bibtex rule.
        NodeFS.writeFileSync(
          NodePath.join(paperDir, "refs.bib"),
          "@article{alpha, title={Second Revised Edition}, author={Ada}, year={2026}, journal={J}}\n",
        );

        const rebuilt = yield* manuscripts.compile({ projectId: project.projectId });
        expect(rebuilt.status).toBe("ready");
        expect(rebuilt.current).toBe(true);
        expect(rebuilt.key).not.toBe(first.key);
        expect(runnerCalls).toBe(3);
        const rebuiltProblems = yield* manuscripts.getProblems({ projectId: project.projectId });
        expect(rebuiltProblems.problems).not.toContainEqual(repeated);
      }).pipe(Effect.provide(testLayer), Effect.ensuring(Effect.sync(() => workspace.cleanup())));
    },
  );

  it.live(
    "builds a worktree thread's own checkout, in its own directory, beside the project root",
    () => {
      const workspace = createTestWorkspace("papilot-worktree-");
      const doc = (words: string) =>
        `\\documentclass{article}\n\\begin{document}\n${words}\n\\end{document}\n`;
      // The worktree's branch renamed the paper, so its root document isn't the project's.
      const rootDir = writeDisposablePaper(NodePath.join(workspace.stateDir, "root"), {
        "main.tex": doc("From the root."),
      });
      const worktreeDir = writeDisposablePaper(NodePath.join(workspace.stateDir, "worktree"), {
        "draft.tex": doc("From the worktree."),
      });
      const project = workspace.addProject("proj-worktree", rootDir, "Worktree Paper");
      const projectId = project.projectId;
      const threadId = ThreadId.make("thread-worktree");
      const strayThread = ThreadId.make("thread-elsewhere");
      workspace.threads.set(threadId, { projectId, worktreePath: worktreeDir });
      workspace.threads.set(strayThread, {
        projectId: ProjectId.make("proj-other"),
        worktreePath: null,
      });
      // A project whose paper exists only in a worktree, compiled by naming its document.
      const onlyInWorktree = workspace.addProject(
        "proj-branch-only",
        writeDisposablePaper(NodePath.join(workspace.stateDir, "bare"), { "README.md": "Notes\n" }),
        "Branch Paper",
      ).projectId;
      const branchThread = ThreadId.make("thread-branch-only");
      workspace.threads.set(branchThread, { projectId: onlyInWorktree, worktreePath: worktreeDir });
      const runs: Array<{
        readonly cwd: string;
        readonly outDir: string;
        readonly latexmkrc: string | null | undefined;
      }> = [];
      const compileRunner = async (opts: CompileOptions): Promise<CompileResult> => {
        runs.push({
          cwd: NodeFS.realpathSync(opts.cwd),
          outDir: opts.outDir,
          latexmkrc: opts.latexmkrc,
        });
        const text = NodeFS.readFileSync(NodePath.join(opts.cwd, opts.mainFile), "utf8");
        return stubCompileResult(opts.outDir, opts.mainFile, text);
      };

      return Effect.gen(function* () {
        const manuscripts = yield* ManuscriptService;
        expect((yield* manuscripts.getSnapshot({ projectId, threadId })).paper?.main).toBe(
          "draft.tex",
        );
        const fromWorktree = yield* manuscripts.compile({ projectId, threadId });
        expect((yield* manuscripts.getPaper(projectId))?.main).toBe("main.tex");
        const fromRoot = yield* manuscripts.compile({ projectId });
        expect(fromRoot.status).toBe("ready");
        expect(runs.map((run) => run.cwd)).toEqual([
          NodeFS.realpathSync(worktreeDir),
          NodeFS.realpathSync(rootDir),
        ]);
        expect(runs[0]!.outDir).not.toBe(runs[1]!.outDir);
        expect(fromWorktree.key).not.toBe(fromRoot.key);

        const named = yield* manuscripts.compile({
          projectId: onlyInWorktree,
          threadId: branchThread,
          document: "draft.tex",
        });
        expect(named.status).toBe("ready");

        // Each checkout keeps its own latest build, and serves its own PDF.
        expect((yield* manuscripts.getSnapshot({ projectId })).build.key).toBe(fromRoot.key);
        expect((yield* manuscripts.getSnapshot({ projectId, threadId })).build.key).toBe(
          fromWorktree.key,
        );
        const artifact = yield* manuscripts.resolveBuildArtifact(projectId, fromWorktree.key!);
        expect(NodeFS.readFileSync(artifact!.pdfPath, "utf8")).toContain("From the worktree.");

        const refused = yield* manuscripts
          .compile({ projectId, threadId: strayThread })
          .pipe(Effect.flip);
        expect(refused.code).toBe("not_found");

        // Only the root document differs per checkout: a latexmkrc the project disabled stays off.
        NodeFS.writeFileSync(NodePath.join(worktreeDir, "latexmkrc"), "$pdf_mode = 1;\n");
        yield* manuscripts.configurePaper({ projectId, latexmkrc: null });
        yield* manuscripts.compile({ projectId, threadId, force: true });
        expect(runs.at(-1)).toMatchObject({
          cwd: NodeFS.realpathSync(worktreeDir),
          latexmkrc: null,
        });
      }).pipe(
        Effect.provide(makePapilotTestLayer(workspace, { compileRunner, progressCoalesceMs: 0 })),
        Effect.ensuring(Effect.sync(() => workspace.cleanup())),
      );
    },
  );
});
