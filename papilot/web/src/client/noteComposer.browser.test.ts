import { afterEach, describe, expect, it } from "vite-plus/test";
import { DraftId, useComposerDraftStore } from "~/composerDraftStore";

import type { ManuscriptAnnotation } from "./manuscriptClient";
import { putNoteInComposer, removeNoteFromComposer } from "./noteComposer";
import { noteCommentId } from "./noteContext";

const draftId = DraftId.make("papilot-note-draft");
const target = { kind: "draft" as const, draftId };

const note: ManuscriptAnnotation = {
  id: "n1",
  page: 0,
  rect: [0.1, 0.2, 0.4, 0.25],
  rects: [[0.1, 0.2, 0.4, 0.25]],
  quote: "an initial result",
  comment: "Say which result.",
  kind: "text",
  source: { file: "main.tex", lines: [12, 12], excerpt: "We show an initial result." },
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

const reviewComments = () =>
  useComposerDraftStore.getState().draftsByThreadKey[draftId]?.reviewComments ?? [];

describe("PDF notes in the thread composer", () => {
  afterEach(() => {
    removeNoteFromComposer(target, note.id);
  });

  it("adds a note as a context chip once, refreshes it on edit, and removes it on delete", () => {
    putNoteInComposer(target, note);
    putNoteInComposer(target, { ...note, comment: "Name the result." });
    expect(reviewComments()).toHaveLength(1);
    expect(reviewComments()[0]).toMatchObject({
      id: noteCommentId("n1"),
      filePath: "main.tex",
      rangeLabel: "L12",
      text: 'Name the result.\nPDF text on page 1: "an initial result"',
    });

    removeNoteFromComposer(target, note.id);
    expect(reviewComments()).toHaveLength(0);
  });
});
