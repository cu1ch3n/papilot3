import { describe, expect, it } from "@effect/vitest";
import { QUICK_NOTE_LIMIT } from "@papilot/contracts";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";

import { PapilotSettingsService } from "./PapilotSettingsService.ts";
import { createTestWorkspace, makePapilotTestLayer } from "../testHelpers.ts";

describe("PapilotSettingsService", () => {
  it.effect("reads default settings, persists updates, and validates quick notes limit", () => {
    const workspace = createTestWorkspace("papilot-settings-");
    return Effect.gen(function* () {
      const service = yield* PapilotSettingsService;

      const initial = yield* service.getSettings();
      expect(initial.compiler).toBe("latexmk");
      expect(initial.quickNotes.length).toBe(5);
      expect(initial.indirectChanges).toBe(false);

      const updated = yield* service.updateSettings({
        indirectChanges: true,
        quickNotes: [
          { id: "polish", label: "Polish", instruction: "Polish prose" },
          { id: "tighten" },
        ],
      });
      expect(updated.indirectChanges).toBe(true);
      expect(updated.quickNotes).toEqual([
        { id: "polish", label: "Polish", instruction: "Polish prose" },
        { id: "tighten" },
      ]);

      const tooMany = Array.from({ length: QUICK_NOTE_LIMIT + 1 }, (_, i) => ({
        id: `note-${i}`,
      }));
      const failed = yield* service.setQuickNotes(tooMany).pipe(Effect.result);
      expect(Result.isFailure(failed)).toBe(true);
      if (Result.isFailure(failed)) {
        expect(failed.failure.code).toBe("invalid_input");
      }

      const duplicate = yield* service
        .setQuickNotes([{ id: "dup" }, { id: "dup" }])
        .pipe(Effect.result);
      expect(Result.isFailure(duplicate)).toBe(true);
    }).pipe(
      Effect.provide(makePapilotTestLayer(workspace)),
      Effect.ensuring(Effect.sync(() => workspace.cleanup())),
    );
  });
});
