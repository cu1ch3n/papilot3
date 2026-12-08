// @effect-diagnostics nodeBuiltinImport:off -- Disposable LaTeX fixtures for SyncTeX tests.
import * as NodePath from "node:path";

import { describe, expect, it } from "@effect/vitest";
import { whichExecutable } from "@papilot/latex/installation";
import * as Effect from "effect/Effect";

import { ManuscriptService } from "./ManuscriptService.ts";
import { createTestWorkspace, makePapilotTestLayer, writeDisposablePaper } from "../testHelpers.ts";

const hasLatexmk = Boolean(whichExecutable("latexmk") && whichExecutable("pdflatex"));

describe("ManuscriptService SyncTeX forward and inverse lookup", () => {
  it.live.skipIf(!hasLatexmk)(
    "resolves source lines to PDF boxes and maps PDF coordinates back to the originating .tex file and line",
    () => {
      const workspace = createTestWorkspace("papilot-synctex-service-");
      const paperDir = writeDisposablePaper(NodePath.join(workspace.stateDir, "paper"));
      const project = workspace.addProject("proj-sync", paperDir, "Sync Paper");

      return Effect.gen(function* () {
        const manuscripts = yield* ManuscriptService;
        const built = yield* manuscripts.compile({ projectId: project.projectId });
        expect(built.status).toBe("ready");

        const forward = yield* manuscripts.synctexForward({
          projectId: project.projectId,
          file: "sections/intro.tex",
          line: 3,
        });
        expect(forward.buildKey).toBe(built.key);
        expect(forward.boxes.length).toBeGreaterThan(0);
        expect(forward.place).not.toBeNull();
        expect(forward.place?.page).toBe(0);

        const rect = forward.place!.rect;
        const inverse = yield* manuscripts.synctexInverse({
          projectId: project.projectId,
          page: forward.place!.page,
          x: (rect[0] + rect[2]) / 2,
          y: (rect[1] + rect[3]) / 2,
          normalized: true,
        });
        expect(inverse.primary).not.toBeNull();
        expect(inverse.primary?.file).toBe("sections/intro.tex");
        expect(inverse.primary?.lines[0]).toBe(3);
        expect(inverse.primary?.excerpt).toContain("pelicans");
      }).pipe(
        Effect.provide(makePapilotTestLayer(workspace)),
        Effect.ensuring(Effect.sync(() => workspace.cleanup())),
      );
    },
  );
});
