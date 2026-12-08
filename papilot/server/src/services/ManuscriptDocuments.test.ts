// @effect-diagnostics nodeBuiltinImport:off -- Disposable LaTeX fixtures for document service tests.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { describe, expect, it } from "@effect/vitest";
import * as ServerExtensions from "@t3tools/shared/serverExtensions";
import * as Effect from "effect/Effect";

import { ManuscriptService } from "./ManuscriptService.ts";
import { createTestWorkspace, makePapilotTestLayer, writeDisposablePaper } from "../testHelpers.ts";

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
});
