// @effect-diagnostics nodeBuiltinImport:off -- Disposable LaTeX fixtures for SyncTeX tests.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { describe, expect, it } from "@effect/vitest";
import { MAX_SYNCTEX_LINE } from "@papilot/contracts";
import { whichExecutable } from "@papilot/latex/installation";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";

import { ManuscriptService } from "./ManuscriptService.ts";
import { createTestWorkspace, makePapilotTestLayer, writeDisposablePaper } from "../testHelpers.ts";

const hasLatexmk = Boolean(whichExecutable("latexmk") && whichExecutable("pdflatex"));

describe("ManuscriptService SyncTeX forward and inverse lookup", () => {
  it.effect("rejects unbounded, non-integer, and non-positive SyncTeX forward line numbers", () => {
    const workspace = createTestWorkspace("papilot-synctex-bounds-");
    const paperDir = writeDisposablePaper(NodePath.join(workspace.stateDir, "paper"));
    const project = workspace.addProject("proj-sync-bounds", paperDir, "Bounds Paper");

    return Effect.gen(function* () {
      const manuscripts = yield* ManuscriptService;

      // Item 3: Unsafe integer above MAX_SAFE_INTEGER must fail fast with invalid_input, never stall.
      for (const badLine of [0, -5, 1.5, MAX_SYNCTEX_LINE + 1, Number.MAX_SAFE_INTEGER + 2]) {
        const res = yield* manuscripts
          .synctexForward({
            projectId: project.projectId,
            file: "main.tex",
            line: badLine,
          })
          .pipe(Effect.result);
        expect(Result.isFailure(res)).toBe(true);
        if (Result.isFailure(res)) {
          expect(res.failure.code).toBe("invalid_input");
        }
      }
    }).pipe(
      Effect.provide(makePapilotTestLayer(workspace)),
      Effect.ensuring(Effect.sync(() => workspace.cleanup())),
    );
  });

  it.live.skipIf(!hasLatexmk)(
    "resolves source lines to PDF boxes, maps PDF coordinates back to the originating .tex file, and blocks symlink escapes",
    () => {
      const workspace = createTestWorkspace("papilot-synctex-service-");
      const outsideDir = NodePath.join(workspace.stateDir, "outside");
      NodeFS.mkdirSync(outsideDir, { recursive: true });
      const outsideFile = NodePath.join(outsideDir, "secret.tex");
      NodeFS.writeFileSync(outsideFile, "TOP SECRET\n");

      const paperDir = writeDisposablePaper(NodePath.join(workspace.stateDir, "paper"));
      NodeFS.symlinkSync(outsideFile, NodePath.join(paperDir, "escape.tex"));
      const project = workspace.addProject("proj-sync", paperDir, "Sync Paper");

      return Effect.gen(function* () {
        const manuscripts = yield* ManuscriptService;
        const built = yield* manuscripts.compile({ projectId: project.projectId });
        expect(built.status).toBe("ready");

        // Item 2: Forward lookup rejects symlink pointing outside workspaceRoot.
        const escaped = yield* manuscripts
          .synctexForward({
            projectId: project.projectId,
            file: "escape.tex",
            line: 1,
          })
          .pipe(Effect.result);
        expect(Result.isFailure(escaped)).toBe(true);
        if (Result.isFailure(escaped)) {
          expect(escaped.failure.code).toBe("invalid_input");
        }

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
