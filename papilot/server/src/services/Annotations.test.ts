import { describe, expect, it } from "@effect/vitest";
import type { ProjectId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { AnnotationService } from "./AnnotationService.ts";
import { createTestWorkspace, makePapilotTestLayer } from "../testHelpers.ts";

describe("AnnotationService", () => {
  it.effect(
    "supports create/update/delete/restore across text, rect, point, and delete kinds, plus color groups and batch undo",
    () => {
      const workspace = createTestWorkspace("papilot-annotations-");
      const projectId = "proj-paper" as ProjectId;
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
});
