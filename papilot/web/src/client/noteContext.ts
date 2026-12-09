import type { ReviewCommentContext } from "~/reviewCommentContext";

import type { ManuscriptAnnotation } from "./manuscriptClient";

// A PDF note reaches the agent as a review comment on the LaTeX lines SyncTeX mapped it to, so
// it rides the composer's existing context chips and is sent with the message. The wording
// follows the old Papilot note format; it is read by the agent, so it stays English.
const NOTE_SECTION_TITLE = "PDF note";

export const noteCommentId = (noteId: string) => `papilot-note:${noteId}`;

function noteInstruction(note: ManuscriptAnnotation): string {
  if (note.kind === "delete") {
    const replacement = note.comment.trim();
    return replacement ? `Replace the marked text with: ${replacement}` : "Delete the marked text.";
  }
  return note.comment.trim() || "(no comment)";
}

export function noteToReviewComment(note: ManuscriptAnnotation): ReviewCommentContext {
  const page = `page ${note.page + 1}`;
  const marked =
    note.kind === "region"
      ? `Marked region on ${page}: a figure, equation or other non-text area`
      : note.quote
        ? `PDF text on ${page}: "${note.quote}"`
        : `Marked point on ${page}`;
  const [start, end] = note.source?.lines ?? [1, 1];
  return {
    id: noteCommentId(note.id),
    sectionId: note.source ? `file:${note.source.file}` : "papilot:pdf",
    sectionTitle: NOTE_SECTION_TITLE,
    filePath: note.source?.file ?? "(compiled PDF)",
    startIndex: start - 1,
    endIndex: end - 1,
    rangeLabel: note.source ? (start === end ? `L${start}` : `L${start} to L${end}`) : page,
    text: `${noteInstruction(note)}\n${marked}`,
    diff: note.source?.excerpt ?? "",
    fenceLanguage: "tex",
  };
}
