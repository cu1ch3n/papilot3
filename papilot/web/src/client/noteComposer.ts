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
