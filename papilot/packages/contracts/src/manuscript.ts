import { ProjectId, ThreadId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { Annotation } from "./annotations.ts";
import { BuildProblemCounts, BuildProgress, ManuscriptBuild } from "./compile.ts";
import { OutlineResult } from "./outline.ts";
import { PaperProject } from "./paper.ts";

export const ManuscriptGetInput = Schema.Struct({
  projectId: ProjectId,
  /** Read the builds of the thread's checkout: its worktree when it has one, else the root. */
  threadId: Schema.optionalKey(ThreadId),
  document: Schema.optionalKey(Schema.String),
});
export type ManuscriptGetInput = typeof ManuscriptGetInput.Type;

export const ManuscriptSnapshot = Schema.Struct({
  projectId: ProjectId,
  paper: Schema.NullOr(PaperProject),
  build: ManuscriptBuild,
  annotations: Schema.Array(Annotation),
  groupInstructions: Schema.Record(Schema.String, Schema.String),
  problems: BuildProblemCounts,
  outline: Schema.NullOr(OutlineResult),
  sequence: Schema.Number,
});
export type ManuscriptSnapshot = typeof ManuscriptSnapshot.Type;

/** The checkout a build event belongs to: absent for the project root, else a thread worktree. */
const BuildWorkspace = Schema.optionalKey(Schema.String);

export const ManuscriptStreamEvent = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("snapshot"),
    sequence: Schema.Number,
    snapshot: ManuscriptSnapshot,
  }),
  Schema.Struct({
    type: Schema.Literal("resync"),
    sequence: Schema.Number,
    reason: Schema.Literal("overflow"),
  }),
  Schema.Struct({
    type: Schema.Literal("paper_updated"),
    sequence: Schema.Number,
    paper: Schema.NullOr(PaperProject),
  }),
  Schema.Struct({
    type: Schema.Literal("build_updated"),
    sequence: Schema.Number,
    build: ManuscriptBuild,
    workspace: BuildWorkspace,
  }),
  Schema.Struct({
    type: Schema.Literal("build_progress"),
    sequence: Schema.Number,
    progress: BuildProgress,
    workspace: BuildWorkspace,
  }),
  Schema.Struct({
    type: Schema.Literal("problems_updated"),
    sequence: Schema.Number,
    problems: BuildProblemCounts,
    workspace: BuildWorkspace,
  }),
  Schema.Struct({
    type: Schema.Literal("outline_updated"),
    sequence: Schema.Number,
    outline: Schema.NullOr(OutlineResult),
    workspace: BuildWorkspace,
  }),
  Schema.Struct({
    type: Schema.Literal("annotation_upserted"),
    sequence: Schema.Number,
    annotation: Annotation,
  }),
  Schema.Struct({
    type: Schema.Literal("annotation_removed"),
    sequence: Schema.Number,
    annotationId: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("annotations_replaced"),
    sequence: Schema.Number,
    annotations: Schema.Array(Annotation),
    groupInstructions: Schema.Record(Schema.String, Schema.String),
    /** Present when the notes were placed on one checkout's build ("" is the project root). */
    workspace: BuildWorkspace,
  }),
]);
export type ManuscriptStreamEvent = typeof ManuscriptStreamEvent.Type;
