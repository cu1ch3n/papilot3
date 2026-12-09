import { ProjectId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { NormalizedRect } from "./compile.ts";
import {
  LineSpan,
  MAX_SYNCTEX_LINE,
  MAX_SYNCTEX_LINE_SPAN,
  MAX_SYNCTEX_PAGE,
  NonNegativePageIndex,
  PositiveLineNumber,
} from "./outline.ts";

export {
  MAX_SYNCTEX_LINE,
  MAX_SYNCTEX_LINE_SPAN,
  MAX_SYNCTEX_PAGE,
  NonNegativePageIndex,
  PositiveLineNumber,
};

export const SourcePlace = Schema.Struct({
  page: Schema.Number,
  rect: NormalizedRect,
});
export type SourcePlace = typeof SourcePlace.Type;

export const SynctexBox = Schema.Struct({
  page: Schema.Number,
  x: Schema.Number,
  y: Schema.Number,
  h: Schema.Number,
  v: Schema.Number,
  W: Schema.Number,
  H: Schema.Number,
});
export type SynctexBox = typeof SynctexBox.Type;

export const SynctexForwardInput = Schema.Struct({
  projectId: ProjectId,
  buildKey: Schema.optionalKey(Schema.String),
  file: Schema.String,
  line: PositiveLineNumber,
  endLine: Schema.optionalKey(PositiveLineNumber),
  nearPage: Schema.optionalKey(NonNegativePageIndex),
});
export type SynctexForwardInput = typeof SynctexForwardInput.Type;

export const SynctexForwardResult = Schema.Struct({
  buildKey: Schema.String,
  boxes: Schema.Array(SynctexBox),
  place: Schema.NullOr(SourcePlace),
});
export type SynctexForwardResult = typeof SynctexForwardResult.Type;

export const SynctexInverseInput = Schema.Struct({
  projectId: ProjectId,
  buildKey: Schema.optionalKey(Schema.String),
  /** 0-based page index. */
  page: NonNegativePageIndex,
  /** Horizontal coordinate: PDF big points from page left, or 0..1 when `normalized` is true. */
  x: Schema.Number,
  /** Vertical coordinate: PDF big points from page top, or 0..1 when `normalized` is true. */
  y: Schema.Number,
  normalized: Schema.optionalKey(Schema.Boolean),
});
export type SynctexInverseInput = typeof SynctexInverseInput.Type;

export const SynctexInverseHit = Schema.Struct({
  file: Schema.String,
  line: Schema.Number,
});
export type SynctexInverseHit = typeof SynctexInverseHit.Type;

export const SynctexInversePrimary = Schema.Struct({
  file: Schema.String,
  lines: LineSpan,
  excerpt: Schema.optionalKey(Schema.String),
});
export type SynctexInversePrimary = typeof SynctexInversePrimary.Type;

export const SynctexInverseResult = Schema.Struct({
  buildKey: Schema.String,
  hits: Schema.Array(SynctexInverseHit),
  primary: Schema.NullOr(SynctexInversePrimary),
});
export type SynctexInverseResult = typeof SynctexInverseResult.Type;
