import { msg } from "gt-react";

import { m } from "~/i18n/messages";
import type { ReviewCommentContext } from "~/reviewCommentContext";

import type { ManuscriptAnnotation } from "./manuscriptClient";

// A PDF note reaches the agent as a review comment on the LaTeX lines SyncTeX mapped it to, so
// it rides the composer's existing context chips and is sent with the message. The wording
// follows the old Papilot note format; it is read by the agent, so it stays English. Only the
// chip's place label is in the UI language.
const NOTE_SECTION_TITLE = "PDF note";

const textGone = () =>
  m(
    msg({
      context: "where a note sits, after its file name, once its text is gone",
    })`text not found`,
  );

export const noteCommentId = (noteId: string) => `papilot-note:${noteId}`;

function noteInstruction(note: ManuscriptAnnotation): string {
  if (note.kind === "delete") {
    const replacement = note.comment.trim();
    return replacement ? `Replace the marked text with: ${replacement}` : "Delete the marked text.";
  }
  return note.comment.trim() || "(no comment)";
}

// Without source lines the agent has only the PDF to go on, so the mark carries its exact spot.
function areaOn(note: ManuscriptAnnotation): string {
  const [left, top, right, bottom] = note.rect.map((value) => value.toFixed(3));
  return `, area left ${left} top ${top} right ${right} bottom ${bottom} (fractions of the page)`;
}

export function noteToReviewComment(note: ManuscriptAnnotation): ReviewCommentContext {
  const page = `page ${note.page + 1}`;
  const where = note.source ? page : `${page}${areaOn(note)}`;
  const marked =
    note.kind === "region"
      ? note.quote
        ? `Marked region on ${where}, containing "${note.quote}"`
        : `Marked region on ${where}: a figure, equation or other non-text area`
      : note.quote
        ? `PDF text on ${where}: "${note.quote}"`
        : `Marked point on ${where}`;
  const detached = note.detached
    ? "\nThis text was not found in the latest build; it may have been rewritten or removed."
    : "";
  const [start, end] = note.source?.lines ?? [1, 1];
  const lines = start === end ? `L${start}` : `L${start} to L${end}`;
  return {
    id: noteCommentId(note.id),
    sectionId: note.source ? `file:${note.source.file}` : "papilot:pdf",
    sectionTitle: NOTE_SECTION_TITLE,
    filePath: note.source?.file ?? "(compiled PDF)",
    startIndex: start - 1,
    endIndex: end - 1,
    rangeLabel: note.detached ? textGone() : note.source ? lines : page,
    text: `${noteInstruction(note)}\n${marked}${detached}`,
    diff: note.source?.excerpt ?? "",
    fenceLanguage: "tex",
  };
}
