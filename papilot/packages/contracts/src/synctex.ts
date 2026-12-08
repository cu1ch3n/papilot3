import { ProjectId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { NormalizedRect } from "./compile.ts";
import { LineSpan } from "./outline.ts";

export const SourceAnchor = Schema.Struct({
  file: Schema.String,
  revision: Schema.String,
  lines: LineSpan,
  quote: Schema.optionalKey(Schema.String),
});
export type SourceAnchor = typeof SourceAnchor.Type;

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

export const MAX_SYNCTEX_LINE = 1_000_000;
export const MAX_SYNCTEX_LINE_SPAN = 40;
export const MAX_SYNCTEX_PAGE = 100_000;

export const PositiveLineNumber = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: MAX_SYNCTEX_LINE }),
);
export const NonNegativePageIndex = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: MAX_SYNCTEX_PAGE }),
);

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

export const AnchorCaptureInput = Schema.Struct({
  projectId: ProjectId,
  buildKey: Schema.optionalKey(Schema.String),
  page: Schema.Number,
  rect: NormalizedRect,
  quote: Schema.optionalKey(Schema.String),
});
export type AnchorCaptureInput = typeof AnchorCaptureInput.Type;

export const AnchorCaptureResult = Schema.Struct({
  source: Schema.NullOr(SourceAnchor),
});
export type AnchorCaptureResult = typeof AnchorCaptureResult.Type;

export const AnchorResolveRequest = Schema.Struct({
  id: Schema.String,
  source: SourceAnchor,
  near: Schema.Number,
});
export type AnchorResolveRequest = typeof AnchorResolveRequest.Type;

export const AnchorResolveInput = Schema.Struct({
  projectId: ProjectId,
  buildKey: Schema.optionalKey(Schema.String),
  anchors: Schema.Array(AnchorResolveRequest),
});
export type AnchorResolveInput = typeof AnchorResolveInput.Type;

export const AnchorResolveItem = Schema.Struct({
  id: Schema.String,
  place: Schema.NullOr(SourcePlace),
});
export type AnchorResolveItem = typeof AnchorResolveItem.Type;

export const AnchorResolveResult = Schema.Struct({
  anchors: Schema.Array(AnchorResolveItem),
});
export type AnchorResolveResult = typeof AnchorResolveResult.Type;
