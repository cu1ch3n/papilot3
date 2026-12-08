// @effect-diagnostics nodeBuiltinImport:off -- Disposable LaTeX fixtures for reading anchor tests.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { describe, expect, it } from "@effect/vitest";
import { whichExecutable } from "@papilot/latex/installation";
import * as Effect from "effect/Effect";

import { ManuscriptService } from "./ManuscriptService.ts";
import { createTestWorkspace, makePapilotTestLayer, writeDisposablePaper } from "../testHelpers.ts";

const hasLatexmk = Boolean(whichExecutable("latexmk") && whichExecutable("pdflatex"));

describe("ManuscriptService reading anchors", () => {
  it.live.skipIf(!hasLatexmk)(
    "captures a source anchor and re-resolves it after re-pagination and source edits, returning null on deletion",
    () => {
      const workspace = createTestWorkspace("papilot-anchors-service-");
      const paperDir = writeDisposablePaper(NodePath.join(workspace.stateDir, "paper"));
      const project = workspace.addProject("proj-anchors", paperDir, "Anchor Paper");

      return Effect.gen(function* () {
        const manuscripts = yield* ManuscriptService;
        const firstBuild = yield* manuscripts.compile({ projectId: project.projectId });
        expect(firstBuild.status).toBe("ready");

        const forward = yield* manuscripts.synctexForward({
          projectId: project.projectId,
          file: "sections/intro.tex",
          line: 3,
        });
        expect(forward.place).not.toBeNull();

        const captured = yield* manuscripts.captureAnchor({
          projectId: project.projectId,
          page: forward.place!.page,
          rect: forward.place!.rect,
          quote: "pelicans",
        });
        expect(captured.source).not.toBeNull();
        expect(captured.source?.file).toBe("sections/intro.tex");
        expect(captured.source?.lines).toEqual([3, 3]);

        // Insert a page break in main.tex and extra lines above the anchored paragraph.
        const mainPath = NodePath.join(paperDir, "main.tex");
        const introPath = NodePath.join(paperDir, "sections/intro.tex");
        NodeFS.writeFileSync(
          mainPath,
          NodeFS.readFileSync(mainPath, "utf8").replace(
            "\\input{sections/intro}",
            "Inserted page.\\newpage\n\\input{sections/intro}",
          ),
        );
        NodeFS.writeFileSync(
          introPath,
          "% added header comment\n\n" + NodeFS.readFileSync(introPath, "utf8"),
        );

        const secondBuild = yield* manuscripts.compile({ projectId: project.projectId });
        expect(secondBuild.status).toBe("ready");

        const resolved = yield* manuscripts.resolveAnchors({
          projectId: project.projectId,
          anchors: [{ id: "pelicans", source: captured.source!, near: 0 }],
        });
        expect(resolved.anchors[0]?.place?.page).toBe(1);

        // Deleting the anchored line causes resolveAnchors to return null rather than jumping elsewhere.
        NodeFS.writeFileSync(
          introPath,
          NodeFS.readFileSync(introPath, "utf8").replace(
            "A unique paragraph about pelicans.\n",
            "",
          ),
        );
        yield* manuscripts.compile({ projectId: project.projectId });
        const deleted = yield* manuscripts.resolveAnchors({
          projectId: project.projectId,
          anchors: [{ id: "pelicans", source: captured.source!, near: 1 }],
        });
        expect(deleted.anchors[0]?.place).toBeNull();

        // Replacing the anchored source file with a symlink outside workspace returns null (blocks symlink escape).
        const outsideDir = NodePath.join(workspace.stateDir, "outside-anchor");
        NodeFS.mkdirSync(outsideDir, { recursive: true });
        const outsideTex = NodePath.join(outsideDir, "escaped.tex");
        NodeFS.writeFileSync(outsideTex, "Opening words.\n\nA unique paragraph about pelicans.\n");
        NodeFS.rmSync(introPath);
        NodeFS.symlinkSync(outsideTex, introPath);
        const escaped = yield* manuscripts.resolveAnchors({
          projectId: project.projectId,
          anchors: [{ id: "pelicans", source: captured.source!, near: 1 }],
        });
        expect(escaped.anchors[0]?.place).toBeNull();
      }).pipe(
        Effect.provide(makePapilotTestLayer(workspace)),
        Effect.ensuring(Effect.sync(() => workspace.cleanup())),
      );
    },
  );
});
