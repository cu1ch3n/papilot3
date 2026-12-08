import { ProjectId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

export const LineSpan = Schema.Tuple([Schema.Number, Schema.Number]);
export type LineSpan = typeof LineSpan.Type;

export const OutlineHeadingKind = Schema.Literals([
  "part",
  "chapter",
  "section",
  "subsection",
  "subsubsection",
]);
export type OutlineHeadingKind = typeof OutlineHeadingKind.Type;

export const OutlineHeading = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  kind: OutlineHeadingKind,
  level: Schema.Number,
  number: Schema.String,
  file: Schema.String,
  line: Schema.Number,
  parent: Schema.NullOr(Schema.String),
  labels: Schema.Array(Schema.String),
  ranges: Schema.Record(Schema.String, Schema.Array(LineSpan)),
  files: Schema.Array(Schema.String),
});
export type OutlineHeading = typeof OutlineHeading.Type;

export const OutlineResult = Schema.Struct({
  document: Schema.String,
  nodes: Schema.Array(OutlineHeading),
  warnings: Schema.Array(Schema.String),
  signature: Schema.String,
});
export type OutlineResult = typeof OutlineResult.Type;

export const OutlineGetInput = Schema.Struct({
  projectId: ProjectId,
  document: Schema.optionalKey(Schema.String),
});
export type OutlineGetInput = typeof OutlineGetInput.Type;
