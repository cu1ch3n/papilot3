import { useComposerDraftStore, type ComposerThreadTarget } from "~/composerDraftStore";
import type { ThreadRouteTarget } from "~/threadRoutes";

import type { ManuscriptAnnotation } from "./manuscriptClient";
import { noteCommentId, noteToReviewComment } from "./noteContext";

export function composerTargetFor(target: ThreadRouteTarget): ComposerThreadTarget {
  return target.kind === "server" ? target.threadRef : target.draftId;
}

/** Adds the note to the thread's composer, or refreshes it when already there. */
export function putNoteInComposer(target: ThreadRouteTarget, note: ManuscriptAnnotation): void {
  useComposerDraftStore
    .getState()
    .addReviewComment(composerTargetFor(target), noteToReviewComment(note), {
      insertAtCaret: false,
    });
}

export function removeNoteFromComposer(target: ThreadRouteTarget, noteId: string): void {
  useComposerDraftStore
    .getState()
    .removeReviewComment(composerTargetFor(target), noteCommentId(noteId));
}

/**
 * Keeps the composer's note chips in step with the notes themselves, whichever thread changed
 * them: a deleted note's chip leaves, an edited or moved note's chip is refreshed.
 */
export function syncNotesInComposer(
  target: ThreadRouteTarget,
  notes: ReadonlyArray<ManuscriptAnnotation>,
): void {
  const store = useComposerDraftStore.getState();
  const composerTarget = composerTargetFor(target);
  const byChipId = new Map(notes.map((note) => [noteCommentId(note.id), note]));
  for (const chip of store.getComposerDraft(composerTarget)?.reviewComments ?? []) {
    if (!chip.id.startsWith(noteCommentId(""))) continue;
    const note = byChipId.get(chip.id);
    if (!note) {
      store.removeReviewComment(composerTarget, chip.id);
      continue;
    }
    const next = noteToReviewComment(note);
    if (
      next.text !== chip.text ||
      next.filePath !== chip.filePath ||
      next.rangeLabel !== chip.rangeLabel ||
      next.diff !== chip.diff
    ) {
      store.addReviewComment(composerTarget, next, {
        insertAtCaret: false,
        appendReference: false,
      });
    }
  }
}
