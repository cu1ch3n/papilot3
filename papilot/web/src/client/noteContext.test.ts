import { describe, expect, it } from "vite-plus/test";

import type { ManuscriptAnnotation } from "./manuscriptClient";
import { noteCommentId, noteToReviewComment } from "./noteContext";

const note = (overrides: Partial<ManuscriptAnnotation> = {}): ManuscriptAnnotation => ({
  id: "n1",
  page: 1,
  rect: [0.1, 0.2, 0.4, 0.25],
  rects: [[0.1, 0.2, 0.4, 0.25]],
  quote: "an initial result",
  comment: "Say which result.",
  kind: "text",
  source: { file: "sections/intro.tex", lines: [12, 13], excerpt: "We show an initial result." },
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  ...overrides,
});

describe("noteToReviewComment", () => {
  it("anchors a note to the LaTeX lines SyncTeX mapped it to, with the PDF text it marks", () => {
    expect(noteToReviewComment(note())).toEqual({
      id: noteCommentId("n1"),
      sectionId: "file:sections/intro.tex",
      sectionTitle: "PDF note",
      filePath: "sections/intro.tex",
      startIndex: 11,
      endIndex: 12,
      rangeLabel: "L12 to L13",
      text: 'Say which result.\nPDF text on page 2: "an initial result"',
      diff: "We show an initial result.",
      fenceLanguage: "tex",
    });
  });

  it("phrases delete and replace marks the way the old Papilot did", () => {
    expect(noteToReviewComment(note({ kind: "delete", comment: "" })).text).toBe(
      'Delete the marked text.\nPDF text on page 2: "an initial result"',
    );
    expect(noteToReviewComment(note({ kind: "delete", comment: "a first result" })).text).toBe(
      'Replace the marked text with: a first result\nPDF text on page 2: "an initial result"',
    );
  });

  it("gives a note SyncTeX could not place its page area and any quoted text", () => {
    const unplaced = noteToReviewComment(
      note({ kind: "region", quote: "", source: undefined, comment: "" }),
    );
    expect(unplaced).toMatchObject({
      filePath: "(compiled PDF)",
      rangeLabel: "page 2",
      text: "(no comment)\nMarked region on page 2, area left 0.100 top 0.200 right 0.400 bottom 0.250 (fractions of the page): a figure, equation or other non-text area",
      diff: "",
    });
    expect(noteToReviewComment(note({ kind: "region", source: undefined })).text).toBe(
      'Say which result.\nMarked region on page 2, area left 0.100 top 0.200 right 0.400 bottom 0.250 (fractions of the page), containing "an initial result"',
    );
  });

  it("warns the agent when the note's text is gone from the latest build", () => {
    const detached = noteToReviewComment(note({ detached: true }));
    expect(detached.text).toBe(
      'Say which result.\nPDF text on page 2: "an initial result"\nThis text was not found in the latest build; it may have been rewritten or removed.',
    );
    expect(detached.rangeLabel).toBe("text not found");
  });
});
