import type { Annotation } from "@papilot/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  groupNoteEntries,
  groupsWithoutInstructions,
  noteAnchor,
  notesInstructions,
  parseGroupInstructions,
  readNotesInstructions,
  regroupAnnotation,
  sortNoteEntries,
  summarizeNotes,
} from "./notes.ts";

function makeAnnotation(overrides: Partial<Annotation> & { id: string }): Annotation {
  return {
    projectId: "proj-1" as Annotation["projectId"],
    key: "build-1",
    kind: "text",
    page: 0,
    rect: [0.1, 0.2, 0.4, 0.23],
    comment: "Tighten wording",
    quote: "example passage",
    source: { file: "main.tex", lines: [10, 12] },
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  };
}

describe("@papilot/latex notes", () => {
  it("normalizes color groups, parses group instructions, and detects missing group instructions", () => {
    const note = makeAnnotation({ id: "n1", group: "blue", comment: "" });
    const moved = regroupAnnotation(note, "green", "Make concise");
    expect(moved.group).toBe("green");
    expect(moved.groupInstruction).toBe("Make concise");

    const parsed = parseGroupInstructions({ blue: "  Polish tone  ", red: "Cut" });
    expect(parsed).toEqual({ yellow: "Polish tone", red: "Cut" });

    expect(
      groupsWithoutInstructions(
        [
          makeAnnotation({ id: "n1", group: "purple", comment: "" }),
          makeAnnotation({ id: "n2", group: "red", kind: "delete", comment: "" }),
        ],
        {},
      ),
    ).toEqual(["purple"]);
  });

  it("sorts notes by original order, newest first, and two-column PDF reading position", () => {
    const entries = [
      {
        index: 0,
        note: makeAnnotation({
          id: "right-col",
          rect: [0.6, 0.3, 0.85, 0.33],
          createdAt: 100,
          group: "yellow",
        }),
      },
      {
        index: 1,
        note: makeAnnotation({
          id: "left-col",
          rect: [0.1, 0.4, 0.4, 0.43],
          createdAt: 300,
          group: "yellow",
        }),
      },
      {
        index: 2,
        note: makeAnnotation({
          id: "title-span",
          rect: [0.2, 0.08, 0.8, 0.12],
          createdAt: 200,
          group: "green",
        }),
      },
    ];

    const layouts = { 0: { gutter: 0.5, spanning: [[0.05, 0.15] as [number, number]] } };

    expect(sortNoteEntries(entries, "original", "build-1", layouts).map((e) => e.note.id)).toEqual([
      "right-col",
      "left-col",
      "title-span",
    ]);
    expect(sortNoteEntries(entries, "newest", "build-1", layouts).map((e) => e.note.id)).toEqual([
      "left-col",
      "title-span",
      "right-col",
    ]);
    expect(sortNoteEntries(entries, "position", "build-1", layouts).map((e) => e.note.id)).toEqual([
      "title-span",
      "left-col",
      "right-col",
    ]);

    const grouped = groupNoteEntries(entries, "position", "build-1", layouts);
    expect(grouped.map((g) => g.group)).toEqual(["yellow", "green"]);
    expect(grouped[0]?.entries.map((e) => e.note.id)).toEqual(["left-col", "right-col"]);
  });

  it("round-trips notesInstructions and readNotesInstructions across text, point, delete, and color groups", () => {
    const notes: Annotation[] = [
      makeAnnotation({
        id: "n1",
        group: "yellow",
        stamp: "Polish",
        quote: "Hello world",
        comment: "Make clearer",
        source: { file: "sections/intro.tex", lines: [4, 5], excerpt: "Hello world." },
      }),
      makeAnnotation({
        id: "n2",
        kind: "delete",
        quote: "redundant clause",
        comment: "",
        source: { file: "sections/intro.tex", lines: [8, 8] },
      }),
      makeAnnotation({
        id: "n3",
        kind: "point",
        quote: "insert ‸ here",
        comment: "Add citation",
        source: { file: "sections/intro.tex", lines: [12, 12] },
      }),
    ];

    const message = notesInstructions(notes, "Keep equations untouched.", {
      yellow: "Tighten prose",
    });
    const parsed = readNotesInstructions(message);
    expect(parsed).not.toBeNull();
    expect(parsed).toHaveLength(3);
    expect(parsed?.[0]?.group).toBe("yellow");
    expect(parsed?.[0]?.stamp).toBe("Polish");
    expect(parsed?.[1]?.kind).toBe("delete");
    expect(parsed?.[1]?.comment).toBe("");
    expect(parsed?.[2]?.kind).toBe("point");

    const summary = summarizeNotes(notes);
    expect(noteAnchor(summary[0]!).sources).toEqual([
      { file: "sections/intro.tex", lines: [4, 5] },
    ]);
  });
});
