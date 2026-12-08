// @effect-diagnostics nodeBuiltinImport:off -- Disposable LaTeX fixtures for build service tests.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { describe, expect, it } from "@effect/vitest";
import { whichExecutable } from "@papilot/latex/installation";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";

import { ManuscriptService } from "./ManuscriptService.ts";
import { createTestWorkspace, makePapilotTestLayer, writeDisposablePaper } from "../testHelpers.ts";

const hasLatexmk = Boolean(whichExecutable("latexmk") && whichExecutable("pdflatex"));

describe("ManuscriptService build pipeline", () => {
  it.live.skipIf(!hasLatexmk)(
    "compiles a disposable LaTeX paper, streams build updates, reports problems & log, and resolves PDF artifact",
    () => {
      const workspace = createTestWorkspace("papilot-build-service-");
      const paperDir = writeDisposablePaper(NodePath.join(workspace.stateDir, "paper"), {
        "main.tex": [
          "\\documentclass{article}",
          "\\begin{document}",
          "\\section{Introduction}",
          "See Section~\\ref{sec:missing} for details.",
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

        const problems = yield* manuscripts.getProblems({ projectId: project.projectId });
        expect(problems.status).toBe("ready");
        expect(problems.log).toBe(true);
        expect(
          problems.problems.some((p) => p.kind === "reference" && p.key === "sec:missing"),
        ).toBe(true);

        const logResult = yield* manuscripts.getLog({ projectId: project.projectId });
        expect(logResult.log).toContain("sec:missing");

        const artifact = yield* manuscripts.resolveBuildArtifact(project.projectId, "latest");
        expect(artifact).not.toBeNull();
        expect(NodeFS.existsSync(artifact!.pdfPath)).toBe(true);

        // A broken LaTeX edit with haltOnError produces a failed build status & problem entry.
        yield* manuscripts.configurePaper({
          projectId: project.projectId,
          haltOnError: true,
        });
        NodeFS.writeFileSync(
          NodePath.join(paperDir, "main.tex"),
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
});
