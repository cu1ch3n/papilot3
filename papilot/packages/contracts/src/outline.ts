import { ProjectId, ThreadId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

export const MAX_SYNCTEX_LINE = 1_000_000;
export const MAX_SYNCTEX_LINE_SPAN = 40;
export const MAX_SYNCTEX_PAGE = 100_000;

export const PositiveLineNumber = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: MAX_SYNCTEX_LINE }),
);
export const NonNegativePageIndex = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: MAX_SYNCTEX_PAGE }),
);

export const LineSpan = Schema.Tuple([PositiveLineNumber, PositiveLineNumber]);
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
  threadId: Schema.optionalKey(ThreadId),
  document: Schema.optionalKey(Schema.String),
});
export type OutlineGetInput = typeof OutlineGetInput.Type;
