// @effect-diagnostics nodeBuiltinImport:off -- File-backed SQLite and disposable LaTeX fixtures.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { whichExecutable } from "@papilot/latex/installation";
import type { ProjectId } from "@t3tools/contracts";
import * as ServerExtensions from "@t3tools/shared/serverExtensions";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";

import * as PapilotSqlite from "../persistence/PapilotSqlite.ts";
import {
  createTestWorkspace,
  makePapilotTestLayer,
  makeTestHostLayer,
  writeDisposablePaper,
} from "../testHelpers.ts";
import { AnnotationService, layer as annotationServiceLayer } from "./AnnotationService.ts";
import { ManuscriptEvents, layer as manuscriptEventsLayer } from "./ManuscriptEvents.ts";
import { ManuscriptService, makeLayer as makeManuscriptLayer } from "./ManuscriptService.ts";
import { layer as settingsServiceLayer } from "./PapilotSettingsService.ts";

const hasLatexmk = Boolean(whichExecutable("latexmk") && whichExecutable("pdflatex"));

describe("AnnotationService", () => {
  it.effect(
    "supports create/update/delete/restore across text, rect, point, and delete kinds, plus color groups and batch undo",
    () => {
      const workspace = createTestWorkspace("papilot-annotations-");
      const project = workspace.addProject("proj-paper", workspace.stateDir, "Paper");
      const projectId = project.projectId;
      return Effect.gen(function* () {
        const service = yield* AnnotationService;

        const textNote = yield* service.create({
          projectId,
          key: "build-a",
          document: "main.tex",
          kind: "text",
          page: 0,
          rect: [0.1, 0.2, 0.5, 0.24],
          comment: "Clarify claim",
          quote: "important result",
          group: "blue",
          source: { file: "main.tex", lines: [12, 13] },
        });
        // Legacy blue normalizes to yellow.
        expect(textNote.group).toBe("yellow");

        const rectNote = yield* service.create({
          projectId,
          key: "build-a",
          document: "main.tex",
          kind: "rect",
          page: 1,
          rect: [0.2, 0.3, 0.8, 0.6],
          comment: "Enlarge axis labels",
        });
        const pointNote = yield* service.create({
          projectId,
          key: "build-a",
          document: "main.tex",
          kind: "point",
          page: 0,
          rect: [0.3, 0.4, 0.31, 0.41],
          quote: "insert ‸ here",
          comment: "Add citation",
          stamp: "Verify",
        });
        const deleteNote = yield* service.create({
          projectId,
          key: "build-a",
          document: "main.tex",
          kind: "delete",
          page: 0,
          rect: [0.1, 0.5, 0.3, 0.52],
          quote: "redundant",
          comment: "",
        });

        const listed = yield* service.list({ projectId });
        expect(listed.annotations.map((item) => item.kind)).toEqual([
          "text",
          "rect",
          "point",
          "delete",
        ]);

        const updated = yield* service.update({
          projectId,
          annotationId: textNote.id,
          comment: "Updated wording",
          group: "green",
          groupInstruction: "Tighten",
        });
        expect(updated.comment).toBe("Updated wording");
        expect(updated.group).toBe("green");
        expect(updated.groupInstruction).toBe("Tighten");

        const deleted = yield* service.delete({ projectId, annotationId: pointNote.id });
        expect(deleted.deletedAt).toBeDefined();
        expect((yield* service.list({ projectId })).annotations).toHaveLength(3);

        const restored = yield* service.restore({ projectId, annotationId: pointNote.id });
        expect(restored.deletedAt).toBeUndefined();
        expect((yield* service.list({ projectId })).annotations).toHaveLength(4);

        const regrouped = yield* service.regroup({
          projectId,
          ids: [rectNote.id, deleteNote.id],
          group: "purple",
        });
        expect(regrouped.changed).toEqual([rectNote.id, deleteNote.id]);
        expect(regrouped.failed).toEqual([]);

        const instructions = yield* service.setGroupInstructions({
          projectId,
          instructions: { purple: "Check figures and cut filler", green: "Tighten prose" },
        });
        expect(instructions.groupInstructions).toEqual({
          green: "Tighten prose",
          purple: "Check figures and cut filler",
        });

        const cleared = yield* service.batchClear({
          projectId,
          ids: [rectNote.id, deleteNote.id],
        });
        expect(cleared.changed).toHaveLength(2);
        expect(cleared.batch).toBeDefined();
        expect(cleared.annotations).toHaveLength(2);

        const undone = yield* service.batchUndoClear({
          projectId,
          batch: cleared.batch!,
        });
        expect([...(undone.restoredIds ?? [])].sort()).toEqual([rectNote.id, deleteNote.id].sort());
        expect(undone.annotations).toHaveLength(4);

        // Clearing a document leaves another document's notes alone.
        const appendixNote = yield* service.create({
          projectId,
          key: "build-a",
          document: "appendix.tex",
          page: 0,
          rect: [0.1, 0.1, 0.2, 0.2],
          comment: "Elsewhere",
        });
        const clearedMain = yield* service.batchClear({ projectId, document: "main.tex" });
        expect(clearedMain.changed).toHaveLength(4);
        expect(clearedMain.annotations.map((item) => item.id)).toEqual([appendixNote.id]);
        yield* service.batchUndoClear({ projectId, batch: clearedMain.batch! });

        // With no document given and no paper to take its root from, a note has nowhere to go.
        const homeless = yield* service
          .create({ projectId, key: "build-a", page: 0, rect: [0.1, 0.1, 0.2, 0.2], comment: "?" })
          .pipe(Effect.flip);
        expect(homeless.code).toBe("invalid_input");
        // Nor can it name a document its checkout doesn't have.
        const nowhere = yield* (yield* ManuscriptService)
          .createAnnotation({
            projectId,
            key: "build-a",
            document: "else.tex",
            page: 0,
            rect: [0.1, 0.1, 0.2, 0.2],
            comment: "?",
          })
          .pipe(Effect.flip);
        expect(nowhere.code).toBe("invalid_input");

        yield* service.saveAnchorSource(projectId, "a".repeat(64), "line 1\nline 2");
        expect(yield* service.getAnchorSource(projectId, "a".repeat(64))).toBe("line 1\nline 2");

        yield* service.deleteForProject(projectId);
        expect((yield* service.list({ projectId })).annotations).toEqual([]);
        expect(yield* service.getAnchorSource(projectId, "a".repeat(64))).toBeNull();
      }).pipe(
        Effect.provide(makePapilotTestLayer(workspace)),
        Effect.ensuring(Effect.sync(() => workspace.cleanup())),
      );
    },
  );

  it.effect(
    "serializes concurrent batchClear accurately, validates setGroupInstructions atomically, and rejects deleted projects",
    () => {
      const workspace = createTestWorkspace("papilot-annotations-races-");
      const project = workspace.addProject("proj-race", workspace.stateDir, "Race Paper");
      const projectId = project.projectId;
      return Effect.gen(function* () {
        const service = yield* AnnotationService;
        const events = yield* ManuscriptEvents;

        const a1 = yield* service.create({
          projectId,
          key: "b1",
          document: "main.tex",
          kind: "text",
          page: 0,
          rect: [0.1, 0.1, 0.2, 0.2],
          comment: "One",
        });
        const a2 = yield* service.create({
          projectId,
          key: "b1",
          document: "main.tex",
          kind: "text",
          page: 0,
          rect: [0.2, 0.2, 0.3, 0.3],
          comment: "Two",
        });

        // Item 13: Concurrent batchClear calls never report the same ID twice.
        const [clear1, clear2] = yield* Effect.all(
          [
            service.batchClear({ projectId, ids: [a1.id, a2.id] }),
            service.batchClear({ projectId, ids: [a1.id, a2.id] }),
          ],
          { concurrency: "unbounded" },
        );
        const set1 = new Set(clear1.changed);
        const set2 = new Set(clear2.changed);
        const overlap = [...set1].filter((id) => set2.has(id));
        expect(overlap).toEqual([]);
        expect([...set1, ...set2].sort()).toEqual([a1.id, a2.id].sort());

        // Item 14: Partial group instruction patch with one invalid key commits NOTHING and emits NO event.
        const seqBefore = yield* events.currentSequence(projectId);
        const eventFiber = yield* events
          .subscribe(projectId)
          .pipe(Stream.take(1), Stream.runCollect, Effect.forkChild);
        yield* Effect.yieldNow;

        const invalidPatch = yield* service
          .setGroupInstructions({
            projectId,
            instructions: { green: "Should not persist", bogus: "Invalid group" },
          })
          .pipe(Effect.result);
        expect(Result.isFailure(invalidPatch)).toBe(true);
        if (Result.isFailure(invalidPatch)) {
          expect(invalidPatch.failure.code).toBe("invalid_input");
        }
        expect(yield* service.getGroupInstructions(projectId)).toEqual({});
        expect(yield* events.currentSequence(projectId)).toBe(seqBefore);
        yield* Fiber.interrupt(eventFiber);

        // Item 12: Deleted/non-existent project is rejected by AnnotationService.
        workspace.projects.delete(projectId);
        const missingCreate = yield* service
          .create({
            projectId,
            key: "b1",
            kind: "text",
            page: 0,
            rect: [0.1, 0.1, 0.2, 0.2],
            comment: "After delete",
          })
          .pipe(Effect.result);
        expect(Result.isFailure(missingCreate)).toBe(true);
        if (Result.isFailure(missingCreate)) {
          expect(missingCreate.failure.code).toBe("not_found");
        }

        const missingList = yield* service
          .list({ projectId: "proj-nonexistent" as ProjectId })
          .pipe(Effect.result);
        expect(Result.isFailure(missingList)).toBe(true);
      }).pipe(
        Effect.provide(makePapilotTestLayer(workspace)),
        Effect.ensuring(Effect.sync(() => workspace.cleanup())),
      );
    },
  );

  it.live(
    "preserves concurrent field edits on file-backed SQLite with production reader and writer workers",
    () => {
      const workspace = createTestWorkspace("papilot-annotations-disk-");
      const project = workspace.addProject("proj-disk", workspace.stateDir, "Disk Paper");
      const dbPath = NodePath.join(workspace.stateDir, "papilot.sqlite");
      const diskLayer = annotationServiceLayer.pipe(
        Layer.provideMerge(manuscriptEventsLayer),
        Layer.provideMerge(makeTestHostLayer(workspace)),
        Layer.provideMerge(ServerExtensions.layerProjectLifecycleHooks),
        Layer.provideMerge(PapilotSqlite.layerFromPath(dbPath)),
        Layer.provide(NodeServices.layer),
      );

      return Effect.gen(function* () {
        const service = yield* AnnotationService;
        const created = yield* service.create({
          projectId: project.projectId,
          key: "b1",
          document: "main.tex",
          kind: "text",
          page: 0,
          rect: [0.1, 0.1, 0.2, 0.2],
          comment: "Initial comment",
          quote: "Initial quote",
        });

        // Item B: Repeat concurrent comment + quote updates on file-backed reader/writer workers.
        for (let i = 1; i <= 5; i++) {
          yield* Effect.all(
            [
              service.update({
                projectId: project.projectId,
                annotationId: created.id,
                comment: `Comment ${i}`,
              }),
              service.update({
                projectId: project.projectId,
                annotationId: created.id,
                quote: `Quote ${i}`,
              }),
            ],
            { concurrency: "unbounded" },
          );
          const listed = yield* service.list({ projectId: project.projectId });
          expect(listed.annotations).toHaveLength(1);
          expect(listed.annotations[0]?.comment).toBe(`Comment ${i}`);
          expect(listed.annotations[0]?.quote).toBe(`Quote ${i}`);
        }
      }).pipe(Effect.provide(diskLayer), Effect.ensuring(Effect.sync(() => workspace.cleanup())));
    },
  );

  it.live.skipIf(!hasLatexmk)(
    "moves a PDF note with its text when lines are inserted above, through a recompile and a server restart, keeps it through a light edit, and detaches it once the text is replaced",
    () => {
      const workspace = createTestWorkspace("papilot-annotations-loop-");
      const intro = (...paragraphs: string[]) =>
        ["Opening words.", "", ...paragraphs.flatMap((p) => [p, ""]), "Closing words.", ""].join(
          "\n",
        );
      const pelicans = "A unique paragraph about pelicans.";
      const paperDir = writeDisposablePaper(NodePath.join(workspace.stateDir, "paper"), {
        "main.tex": [
          "\\pdfcompresslevel=0 \\pdfobjcompresslevel=0",
          "\\documentclass{article}",
          "\\begin{document}",
          "\\section{Introduction}",
          "\\input{sections/intro}",
          "\\end{document}",
          "",
        ].join("\n"),
        "sections/intro.tex": intro(pelicans),
      });
      const introPath = NodePath.join(paperDir, "sections/intro.tex");
      const project = workspace.addProject("proj-loop", paperDir, "Loop Paper");
      const projectId = project.projectId;
      const dbPath = NodePath.join(workspace.stateDir, "papilot.sqlite");
      // Each provide builds a fresh server on the same database, as a restart would.
      const serverLayer = () =>
        makeManuscriptLayer().pipe(
          Layer.provideMerge(
            Layer.mergeAll(annotationServiceLayer, settingsServiceLayer).pipe(
              Layer.provideMerge(manuscriptEventsLayer),
            ),
          ),
          Layer.provideMerge(makeTestHostLayer(workspace)),
          Layer.provideMerge(ServerExtensions.layerProjectLifecycleHooks),
          Layer.provideMerge(PapilotSqlite.layerFromPath(dbPath)),
          Layer.provide(NodeServices.layer),
        );
      const compile = Effect.gen(function* () {
        const built = yield* (yield* ManuscriptService).compile({ projectId });
        expect(built.status).toBe("ready");
        return built;
      });
      const snapshot = Effect.gen(function* () {
        return yield* (yield* ManuscriptService).getSnapshot({ projectId });
      });

      const annotateThenInsert = Effect.gen(function* () {
        const manuscripts = yield* ManuscriptService;
        const built = yield* compile;
        const forward = yield* manuscripts.synctexForward({
          projectId,
          file: "sections/intro.tex",
          line: 3,
        });
        const place = forward.place!;
        const note = yield* manuscripts.createAnnotation({
          projectId,
          key: built.key!,
          kind: "text",
          page: place.page,
          rect: place.rect,
          comment: "Name the birds by count.",
          quote: pelicans,
        });
        expect(note.document).toBe("main.tex");
        expect(note.source).toMatchObject({ file: "sections/intro.tex", lines: [3, 3] });

        NodeFS.writeFileSync(
          introPath,
          intro("A new paragraph lands above the marked one.", pelicans),
        );
        const rebuilt = yield* compile;
        expect(rebuilt.key).not.toBe(built.key);
        return note;
      });

      return Effect.gen(function* () {
        const note = yield* annotateThenInsert.pipe(Effect.provide(serverLayer()));
        const moved = (yield* snapshot.pipe(Effect.provide(serverLayer()))).annotations;
        expect(moved).toHaveLength(1);
        expect(moved[0]).toMatchObject({
          id: note.id,
          page: note.page,
          source: { file: "sections/intro.tex", lines: [5, 5] },
        });
        expect(moved[0]?.detached).toBeUndefined();
        expect(moved[0]!.rect[1]).toBeGreaterThan(note.rect[1]);

        // A rewrite of the marked line follows in place; the quote tells a light edit from new text.
        const rewrite = (marked: string) =>
          Effect.gen(function* () {
            NodeFS.writeFileSync(introPath, intro(marked));
            yield* compile;
            return (yield* snapshot).annotations;
          }).pipe(Effect.provide(serverLayer()));
        const edited = yield* rewrite("A unique paragraph about brown pelicans.");
        expect(edited[0]).toMatchObject({
          id: note.id,
          source: { lines: [3, 3], excerpt: "A unique paragraph about brown pelicans." },
        });
        expect(edited[0]?.detached).toBeUndefined();
        const replaced = yield* rewrite("Sediment cores show no seasonal trend at all.");
        expect(replaced).toMatchObject([{ id: note.id, detached: true }]);
      }).pipe(Effect.ensuring(Effect.sync(() => workspace.cleanup())));
    },
  );

  it.live.skipIf(!hasLatexmk)(
    "puts a note on boxed text where its quote is written, not where a later macro typeset it, and keeps it there through a recompile",
    () => {
      const workspace = createTestWorkspace("papilot-annotations-boxed-");
      const quote = "The tradeoff between speed and accuracy is not inevitable.";
      const main = (body: string) =>
        [
          "\\documentclass{article}",
          // Like acmart's abstract: the text is kept here and typeset where \\kept appears.
          "\\newcommand{\\keep}[1]{\\gdef\\kept{#1}}",
          `\\keep{${quote}}`,
          "",
          "",
          "",
          "",
          "\\begin{document}",
          "\\kept",
          "",
          body,
          "\\end{document}",
          "",
        ].join("\n");
      const paperDir = writeDisposablePaper(NodePath.join(workspace.stateDir, "paper"), {
        "main.tex": main("Body text that follows."),
      });
      const project = workspace.addProject("proj-boxed", paperDir, "Boxed Paper");
      const projectId = project.projectId;
      return Effect.gen(function* () {
        const manuscripts = yield* ManuscriptService;
        const built = yield* manuscripts.compile({ projectId });
        expect(built.status).toBe("ready");
        const typeset = yield* manuscripts.synctexForward({ projectId, file: "main.tex", line: 9 });
        const note = yield* manuscripts.createAnnotation({
          projectId,
          key: built.key!,
          kind: "text",
          page: typeset.place!.page,
          rect: typeset.place!.rect,
          comment: "Say why.",
          quote,
        });
        expect(note.source).toMatchObject({ file: "main.tex", lines: [3, 3] });

        NodeFS.writeFileSync(NodePath.join(paperDir, "main.tex"), main("Revised body text."));
        expect((yield* manuscripts.compile({ projectId })).key).not.toBe(built.key);
        const [kept] = (yield* manuscripts.getSnapshot({ projectId })).annotations;
        expect(kept).toMatchObject({ id: note.id, source: { file: "main.tex", lines: [3, 3] } });
        expect(kept?.detached).toBeUndefined();
      }).pipe(
        Effect.provide(makePapilotTestLayer(workspace)),
        Effect.ensuring(Effect.sync(() => workspace.cleanup())),
      );
    },
  );
});
