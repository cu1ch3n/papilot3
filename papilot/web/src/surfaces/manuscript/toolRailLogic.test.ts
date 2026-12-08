import { describe, expect, it } from "vite-plus/test";
import type { ManuscriptAnnotation } from "../../client/manuscriptClient";
import {
  EMPTY_ANNOTATION_HISTORY,
  EMPTY_SCOPED_HISTORY,
  PDF_TOOL_ARIA_KEYSHORTCUTS,
  pdfToolAriaKeyshortcuts,
  popRedoEntry,
  popScopedRedo,
  popScopedUndo,
  popUndoEntry,
  PRESET_STAMPS,
  pushAnnotationHistory,
  pushScopedHistory,
  readScopedHistory,
  resolveToolShortcut,
  updateScopedHistoryAnnotation,
  type ShortcutKeyEventLike,
} from "./toolRailLogic";
import { createFixtureManuscriptClient } from "../../client/fixtureManuscriptClient";

function makeKey(overrides: Partial<ShortcutKeyEventLike> & { key: string }): ShortcutKeyEventLike {
  return {
    code: overrides.code ?? `Key${overrides.key.toUpperCase()}`,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    ...overrides,
  };
}

const baseState = {
  tool: "select" as const,
  lockedStamp: null,
  stampCount: PRESET_STAMPS.length,
  sourceToolEnabled: true,
};

const sampleAnnotation: ManuscriptAnnotation = {
  id: "n-1",
  page: 0,
  rect: [0.1, 0.2, 0.5, 0.3],
  rects: [[0.1, 0.2, 0.5, 0.3]],
  quote: "Sample quote",
  comment: "Fix phrasing",
  kind: "text",
  createdAt: "2026-12-08T09:00:00.000Z",
  updatedAt: "2026-12-08T09:00:00.000Z",
};

describe("toolRailLogic", () => {
  it("resolves all 0.15 single-key tool shortcuts", () => {
    expect(resolveToolShortcut(makeKey({ key: "v" }), baseState)).toEqual({
      kind: "tool",
      tool: "select",
    });
    expect(resolveToolShortcut(makeKey({ key: "t" }), baseState)).toEqual({
      kind: "tool",
      tool: "note",
    });
    expect(resolveToolShortcut(makeKey({ key: "q" }), baseState)).toEqual({
      kind: "tool",
      tool: "magic",
    });
    expect(resolveToolShortcut(makeKey({ key: "m" }), baseState)).toEqual({
      kind: "tool",
      tool: "region",
    });
    expect(resolveToolShortcut(makeKey({ key: "p" }), baseState)).toEqual({
      kind: "tool",
      tool: "point",
    });
    expect(resolveToolShortcut(makeKey({ key: "d" }), baseState)).toEqual({
      kind: "tool",
      tool: "delete",
    });
    expect(resolveToolShortcut(makeKey({ key: "e" }), baseState)).toEqual({
      kind: "tool",
      tool: "source",
    });
    expect(resolveToolShortcut(makeKey({ key: "h" }), baseState)).toEqual({
      kind: "tool",
      tool: "hand",
    });
  });

  it("handles Space hand-hold, Escape reset, digit stamp locks, and undo/redo", () => {
    expect(resolveToolShortcut(makeKey({ key: " ", code: "Space" }), baseState)).toEqual({
      kind: "hand-hold",
    });
    expect(
      resolveToolShortcut(makeKey({ key: " ", code: "Space" }), {
        ...baseState,
        isButtonTarget: true,
      }),
    ).toBeNull();

    expect(
      resolveToolShortcut(makeKey({ key: "Escape", code: "Escape" }), {
        ...baseState,
        tool: "region",
      }),
    ).toEqual({ kind: "reset" });
    expect(resolveToolShortcut(makeKey({ key: "Escape", code: "Escape" }), baseState)).toBeNull();

    expect(
      resolveToolShortcut(makeKey({ key: "2", code: "Digit2" }), {
        ...baseState,
        tool: "magic",
      }),
    ).toEqual({ kind: "stamp-lock", slot: 1 });
    expect(
      resolveToolShortcut(makeKey({ key: "0", code: "Digit0" }), {
        ...baseState,
        tool: "magic",
        lockedStamp: 1,
      }),
    ).toEqual({ kind: "stamp-lock", slot: null });

    expect(resolveToolShortcut(makeKey({ key: "z", metaKey: true }), baseState)).toEqual({
      kind: "undo",
    });
    expect(resolveToolShortcut(makeKey({ key: "z", ctrlKey: true }), baseState)).toEqual({
      kind: "undo",
    });
    expect(
      resolveToolShortcut(makeKey({ key: "z", metaKey: true, shiftKey: true }), baseState),
    ).toEqual({ kind: "redo" });
    expect(
      resolveToolShortcut(makeKey({ key: "z", ctrlKey: true, shiftKey: true }), baseState),
    ).toEqual({ kind: "redo" });
    expect(resolveToolShortcut(makeKey({ key: "y", ctrlKey: true }), baseState)).toEqual({
      kind: "redo",
    });
  });

  it("tracks undo and redo annotation history cleanly", () => {
    const pushed = pushAnnotationHistory(EMPTY_ANNOTATION_HISTORY, {
      kind: "create",
      annotation: sampleAnnotation,
    });
    expect(pushed.past).toHaveLength(1);
    expect(pushed.future).toHaveLength(0);

    const undone = popUndoEntry(pushed);
    expect(undone.entry?.kind).toBe("create");
    expect(undone.next.past).toHaveLength(0);
    expect(undone.next.future).toHaveLength(1);

    const redone = popRedoEntry(undone.next);
    expect(redone.entry?.annotation.id).toBe("n-1");
    expect(redone.next.past).toHaveLength(1);
    expect(redone.next.future).toHaveLength(0);
  });

  it("scopes undo and redo history per client and project", () => {
    const clientA = createFixtureManuscriptClient({ compileDelayMs: 0 });
    const clientB = createFixtureManuscriptClient({ compileDelayMs: 0 });
    const noteB: ManuscriptAnnotation = { ...sampleAnnotation, id: "note-b" };
    const noteA: ManuscriptAnnotation = { ...sampleAnnotation, id: "note-a" };
    const noteClientB: ManuscriptAnnotation = { ...sampleAnnotation, id: "note-client-b" };

    let store = pushScopedHistory(EMPTY_SCOPED_HISTORY, clientA, "project-B", {
      kind: "create",
      annotation: noteB,
    });
    store = pushScopedHistory(store, clientA, "project-A", {
      kind: "create",
      annotation: noteA,
    });
    store = pushScopedHistory(store, clientB, "project-B", {
      kind: "create",
      annotation: noteClientB,
    });

    // Undoing in (clientA, project-B) must only pop project-B's entry, leaving project-A and clientB intact.
    const undoB = popScopedUndo(store, clientA, "project-B");
    expect(undoB.entry?.annotation.id).toBe("note-b");
    expect(readScopedHistory(undoB.next, clientA, "project-A").past).toHaveLength(1);
    expect(readScopedHistory(undoB.next, clientB, "project-B").past).toHaveLength(1);

    const redoB = popScopedRedo(undoB.next, clientA, "project-B");
    expect(redoB.entry?.annotation.id).toBe("note-b");
    expect(PDF_TOOL_ARIA_KEYSHORTCUTS.split(/\s+/)).toContain("Q");
    expect(PDF_TOOL_ARIA_KEYSHORTCUTS.split(/\s+/)).toContain("Space");

    // Digits are advertised only when Magic Pen is active (matching resolveToolShortcut).
    const selectKeys = pdfToolAriaKeyshortcuts("select").split(/\s+/);
    expect(selectKeys).toContain("Q");
    expect(selectKeys).not.toContain("0");
    expect(selectKeys).not.toContain("1");
    const magicKeys = pdfToolAriaKeyshortcuts("magic", 5).split(/\s+/);
    expect(magicKeys).toContain("0");
    expect(magicKeys).toContain("1");
    expect(magicKeys).toContain("5");
    expect(magicKeys).not.toContain("6");

    // Updating a note snapshot refreshes past/future entries for that scope only.
    const editedB: ManuscriptAnnotation = { ...noteB, comment: "Updated comment" };
    const updatedStore = updateScopedHistoryAnnotation(redoB.next, clientA, "project-B", editedB);
    const undoneEdited = popScopedUndo(updatedStore, clientA, "project-B");
    expect(undoneEdited.entry?.annotation.comment).toBe("Updated comment");
    const redoneEdited = popScopedRedo(undoneEdited.next, clientA, "project-B");
    expect(redoneEdited.entry?.annotation.comment).toBe("Updated comment");
  });
});
