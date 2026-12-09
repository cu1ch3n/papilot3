import { ProjectId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { BuildProblemCounts, BuildProgress, ManuscriptBuild } from "./compile.ts";
import { OutlineResult } from "./outline.ts";
import { PaperProject } from "./paper.ts";

export const ManuscriptGetInput = Schema.Struct({
  projectId: ProjectId,
  document: Schema.optionalKey(Schema.String),
});
export type ManuscriptGetInput = typeof ManuscriptGetInput.Type;

export const ManuscriptSnapshot = Schema.Struct({
  projectId: ProjectId,
  paper: Schema.NullOr(PaperProject),
  build: ManuscriptBuild,
  problems: BuildProblemCounts,
  outline: Schema.NullOr(OutlineResult),
  sequence: Schema.Number,
});
export type ManuscriptSnapshot = typeof ManuscriptSnapshot.Type;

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
  }),
  Schema.Struct({
    type: Schema.Literal("build_progress"),
    sequence: Schema.Number,
    progress: BuildProgress,
  }),
  Schema.Struct({
    type: Schema.Literal("problems_updated"),
    sequence: Schema.Number,
    problems: BuildProblemCounts,
  }),
  Schema.Struct({
    type: Schema.Literal("outline_updated"),
    sequence: Schema.Number,
    outline: Schema.NullOr(OutlineResult),
  }),
]);
export type ManuscriptStreamEvent = typeof ManuscriptStreamEvent.Type;
