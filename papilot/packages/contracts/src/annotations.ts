import { ProjectId, ThreadId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { NormalizedRect } from "./compile.ts";
import { LineSpan, NonNegativePageIndex } from "./outline.ts";

export const NOTE_GROUPS = ["yellow", "green", "purple", "orange", "red"] as const;
export const CanonicalNoteGroup = Schema.Literals(NOTE_GROUPS);
export type CanonicalNoteGroup = typeof CanonicalNoteGroup.Type;

export const NoteGroup = Schema.Literals(["yellow", "green", "purple", "orange", "red", "blue"]);
export type NoteGroup = typeof NoteGroup.Type;

export const canonicalGroup = (group: NoteGroup): CanonicalNoteGroup =>
  group === "blue" ? "yellow" : group;

export const GROUP_COLORS: Readonly<Record<NoteGroup, string>> = {
  yellow: "#f5bd00",
  blue: "#f5bd00",
  green: "#14a35a",
  purple: "#8a46f0",
  orange: "#f5841f",
  red: "#e5482d",
};

export const GROUP_NAMES: Readonly<Record<NoteGroup, string>> = {
  yellow: "Yellow",
  blue: "Yellow",
  green: "Green",
  purple: "Purple",
  orange: "Orange",
  red: "Red",
};

export const GroupInstructions = Schema.Record(CanonicalNoteGroup, Schema.String);
export type GroupInstructions = typeof GroupInstructions.Type;

export const ANNOTATION_KINDS = ["text", "rect", "point", "delete"] as const;
export const AnnotationKind = Schema.Literals(ANNOTATION_KINDS);
export type AnnotationKind = typeof AnnotationKind.Type;

export const AnnotationSource = Schema.Struct({
  file: Schema.String,
  lines: LineSpan,
  excerpt: Schema.optionalKey(Schema.String),
  /** The source file's revision when the note was made; later builds follow the lines from it. */
  revision: Schema.optionalKey(Schema.String),
  /** Where these lines sat on the page of the note's build, so the note can move with them. */
  place: Schema.optionalKey(Schema.Struct({ page: NonNegativePageIndex, rect: NormalizedRect })),
});
export type AnnotationSource = typeof AnnotationSource.Type;

export const Annotation = Schema.Struct({
  id: Schema.String,
  projectId: ProjectId,
  key: Schema.String,
  document: Schema.optionalKey(Schema.String),
  kind: AnnotationKind,
  page: NonNegativePageIndex,
  rect: NormalizedRect,
  rects: Schema.optionalKey(Schema.Array(NormalizedRect)),
  comment: Schema.String,
  quote: Schema.String,
  group: Schema.optionalKey(NoteGroup),
  groupInstruction: Schema.optionalKey(Schema.String),
  stamp: Schema.optionalKey(Schema.String),
  context: Schema.optionalKey(Schema.Array(Schema.String)),
  source: Schema.NullOr(AnnotationSource),
  /** Set when the note's text could not be found on this build; its place is stale. */
  detached: Schema.optionalKey(Schema.Boolean),
  threadId: Schema.optionalKey(ThreadId),
  createdAt: Schema.Number,
  updatedAt: Schema.Number,
  deletedAt: Schema.optionalKey(Schema.Number),
  deletedBatch: Schema.optionalKey(Schema.String),
});
export type Annotation = typeof Annotation.Type;

export const QUICK_NOTE_LIMIT = 8;
export const PRESET_QUICK_NOTES = ["polish", "tighten", "runt", "connect", "verify"] as const;

export const QuickNote = Schema.Struct({
  id: Schema.String,
  label: Schema.optionalKey(Schema.String),
  instruction: Schema.optionalKey(Schema.String),
  icon: Schema.optionalKey(Schema.String),
});
export type QuickNote = typeof QuickNote.Type;

export const NoteSection = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  level: Schema.Number,
  notes: Schema.Array(Schema.String),
});
export type NoteSection = typeof NoteSection.Type;

export const PageReadingLayout = Schema.Struct({
  gutter: Schema.Number,
  spanning: Schema.Array(Schema.Tuple([Schema.Number, Schema.Number])),
});
export type PageReadingLayout = typeof PageReadingLayout.Type;

export const AnnotationsListInput = Schema.Struct({
  projectId: ProjectId,
  document: Schema.optionalKey(Schema.String),
  includeDeleted: Schema.optionalKey(Schema.Boolean),
});
export type AnnotationsListInput = typeof AnnotationsListInput.Type;

export const AnnotationsListResult = Schema.Struct({
  annotations: Schema.Array(Annotation),
  groupInstructions: Schema.Record(Schema.String, Schema.String),
});
export type AnnotationsListResult = typeof AnnotationsListResult.Type;

export const AnnotationCreateInput = Schema.Struct({
  projectId: ProjectId,
  key: Schema.String,
  document: Schema.optionalKey(Schema.String),
  kind: Schema.optionalKey(AnnotationKind),
  page: NonNegativePageIndex,
  rect: NormalizedRect,
  rects: Schema.optionalKey(Schema.Array(NormalizedRect)),
  comment: Schema.String,
  quote: Schema.optionalKey(Schema.String),
  group: Schema.optionalKey(Schema.NullOr(NoteGroup)),
  groupInstruction: Schema.optionalKey(Schema.String),
  stamp: Schema.optionalKey(Schema.String),
  context: Schema.optionalKey(Schema.Array(Schema.String)),
  source: Schema.optionalKey(Schema.NullOr(AnnotationSource)),
});
export type AnnotationCreateInput = typeof AnnotationCreateInput.Type;

export const AnnotationUpdateInput = Schema.Struct({
  projectId: ProjectId,
  annotationId: Schema.String,
  comment: Schema.optionalKey(Schema.String),
  group: Schema.optionalKey(Schema.NullOr(NoteGroup)),
  groupInstruction: Schema.optionalKey(Schema.NullOr(Schema.String)),
  stamp: Schema.optionalKey(Schema.NullOr(Schema.String)),
  rect: Schema.optionalKey(NormalizedRect),
  rects: Schema.optionalKey(Schema.Array(NormalizedRect)),
  quote: Schema.optionalKey(Schema.String),
  source: Schema.optionalKey(Schema.NullOr(AnnotationSource)),
});
export type AnnotationUpdateInput = typeof AnnotationUpdateInput.Type;

export const AnnotationDeleteInput = Schema.Struct({
  projectId: ProjectId,
  annotationId: Schema.String,
});
export type AnnotationDeleteInput = typeof AnnotationDeleteInput.Type;

export const AnnotationRestoreInput = Schema.Struct({
  projectId: ProjectId,
  annotationId: Schema.String,
});
export type AnnotationRestoreInput = typeof AnnotationRestoreInput.Type;

export const AnnotationRegroupInput = Schema.Struct({
  projectId: ProjectId,
  ids: Schema.Array(Schema.String),
  group: Schema.NullOr(NoteGroup),
  groupInstruction: Schema.optionalKey(Schema.String),
});
export type AnnotationRegroupInput = typeof AnnotationRegroupInput.Type;

export const AnnotationBatchClearInput = Schema.Struct({
  projectId: ProjectId,
  document: Schema.optionalKey(Schema.String),
  ids: Schema.optionalKey(Schema.Array(Schema.String)),
});
export type AnnotationBatchClearInput = typeof AnnotationBatchClearInput.Type;

export const AnnotationBatchUndoClearInput = Schema.Struct({
  projectId: ProjectId,
  batch: Schema.String,
});
export type AnnotationBatchUndoClearInput = typeof AnnotationBatchUndoClearInput.Type;

export const AnnotationBatchResult = Schema.Struct({
  batch: Schema.optionalKey(Schema.String),
  changed: Schema.Array(Schema.String),
  restoredIds: Schema.optionalKey(Schema.Array(Schema.String)),
  failed: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      error: Schema.String,
    }),
  ),
  annotations: Schema.Array(Annotation),
});
export type AnnotationBatchResult = typeof AnnotationBatchResult.Type;

export const AnnotationSetGroupInstructionsInput = Schema.Struct({
  projectId: ProjectId,
  instructions: Schema.Record(Schema.String, Schema.NullOr(Schema.String)),
});
export type AnnotationSetGroupInstructionsInput = typeof AnnotationSetGroupInstructionsInput.Type;

export const AnnotationSetGroupInstructionsResult = Schema.Struct({
  groupInstructions: Schema.Record(Schema.String, Schema.String),
});
export type AnnotationSetGroupInstructionsResult = typeof AnnotationSetGroupInstructionsResult.Type;
