// @effect-diagnostics nodeBuiltinImport:off -- Reads PDF files synchronously via node:fs.
import * as NodeFS from "node:fs";
import { characterAppearance } from "./glyphs.ts";
import { PdfInspector, type PagePdfMetadata } from "./pdfInspect.ts";
import { encodePng } from "./png.ts";
import { renderPageSvg } from "./svg.ts";
import type {
  PdfBackendAdapter,
  PdfDestination,
  PdfDocumentAdapter,
  PdfMatrix,
  PdfPageAdapter,
  PdfPngImage,
} from "./pdfAdapter.ts";
import {
  FPDF_FILLMODE_NONE,
  FPDF_PAGEOBJ_FORM,
  FPDF_PAGEOBJ_IMAGE,
  FPDF_PAGEOBJ_PATH,
  FPDF_PAGEOBJ_SHADING,
  type PageDisplayTransform,
  allocBytes,
  allocUtf16,
  applyMatrix,
  concatMatrix,
  free,
  getDouble,
  getFloat,
  getInt32,
  malloc,
  pdfPointToDisplay,
  pdfRectToDisplay,
  pdfium,
  readPageDisplayTransform,
  readPageObjectBoundsPdf,
  readPageObjectMatrix,
  readPathSegments,
  readRgbaColor,
  readUtf16,
  renderPageRegion,
  setInt32,
  snapToPageScale,
  transformRect,
} from "./pdfiumRuntime.ts";
import type { Rect, Span } from "../types.ts";

export type {
  PdfBackendAdapter,
  PdfCharBox,
  PdfColor,
  PdfColorSpace,
  PdfDestination,
  PdfDocumentAdapter,
  PdfGlyphIdentity,
  PdfMatrix,
  PdfOutlineEntry,
  PdfPageAdapter,
  PdfPaintObject,
  PdfPathCommand,
  PdfPngImage,
  PdfRaster,
  PdfRect,
  PdfStrokeStyle,
  PdfTextBlock,
  PdfTextGlyphRunItem,
  PdfTextLine,
  PdfWordBox,
} from "./pdfAdapter.ts";

const IDENTITY: PdfMatrix = [1, 0, 0, 1, 0, 0];

export const union = (a: Rect, b: Rect): Rect => [
  Math.min(a[0], b[0]),
  Math.min(a[1], b[1]),
  Math.max(a[2], b[2]),
  Math.max(a[3], b[3]),
];
export const intersect = (a: Rect, b: Rect): Rect => [
  Math.max(a[0], b[0]),
  Math.max(a[1], b[1]),
  Math.min(a[2], b[2]),
  Math.min(a[3], b[3]),
];
export const intersects = (a: Rect, b: Rect) =>
  a[0] < b[2] && a[2] > b[0] && a[1] < b[3] && a[3] > b[1];
export const containsCenter = (a: Rect, b: Rect) =>
  a[0] <= (b[0] + b[2]) / 2 &&
  (b[0] + b[2]) / 2 <= a[2] &&
  a[1] <= (b[1] + b[3]) / 2 &&
  (b[1] + b[3]) / 2 <= a[3];

export interface Character {
  text: string;
  rect: Rect;
  /** Translation-independent glyph appearance, before text normalization. */
  appearance?: string;
  origin?: [number, number];
}
export interface Word {
  text: string;
  rect: Rect;
}
export interface Line {
  text: string;
  rect: Rect;
  chars: Character[];
}
export interface TextBlock {
  text: string;
  rect: Rect;
  lines: Line[];
}
export interface OutlineEntry {
  level: number;
  title: string;
  uri: string;
  name: string;
  page: number;
  y: number;
}
export interface Raster {
  width: number;
  height: number;
  channels: number;
  stride: number;
  pixels: Uint8Array;
}

const EMPTY_PAGE_METADATA: PagePdfMetadata = {
  ambiguousUnicodes: new Set(),
  allUnicodesAmbiguous: false,
  hasBlendModes: false,
  blendModesInvoked: new Set(),
};

function rgbaLuminance(rgba: readonly [number, number, number, number]): number {
  return (rgba[0] * 0.3 + rgba[1] * 0.59 + rgba[2] * 0.11) / 255;
}

function readClipBoundsDisplay(
  objHandle: number,
  parentMatrix: PdfMatrix,
  displayTransform: PageDisplayTransform,
): Rect | null {
  const clip = pdfium.FPDFPageObj_GetClipPath(objHandle);
  if (!clip) return null;
  const pathCount = pdfium.FPDFClipPath_CountPaths(clip);
  if (pathCount <= 0) return null;
  let result: Rect | null = null;
  const toDisplay = concatMatrix(parentMatrix, displayTransform.pdfToDisplay);
  for (let p = 0; p < pathCount; p++) {
    const segCount = pdfium.FPDFClipPath_CountPathSegments(clip, p);
    if (segCount <= 0) continue;
    const commands = readPathSegments(segCount, (s) =>
      pdfium.FPDFClipPath_GetPathSegment(clip, p, s),
    );
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    const includePoint = (x: number, y: number) => {
      const [dx, dy] = applyMatrix(x, y, toDisplay);
      if (dx < minX) minX = dx;
      if (dx > maxX) maxX = dx;
      if (dy < minY) minY = dy;
      if (dy > maxY) maxY = dy;
    };
    for (const cmd of commands) {
      if (cmd.kind === "M" || cmd.kind === "L") {
        includePoint(cmd.x, cmd.y);
      } else if (cmd.kind === "C") {
        includePoint(cmd.x1, cmd.y1);
        includePoint(cmd.x2, cmd.y2);
        includePoint(cmd.x3, cmd.y3);
      }
    }
    if (Number.isFinite(minX)) {
      const rect: Rect = [minX, minY, maxX, maxY];
      result = result ? intersect(result, rect) : rect;
    }
  }
  return result;
}

function collectDrawings(
  pageHandle: number,
  pageBounds: Rect,
  displayTransform: PageDisplayTransform,
): Rect[] {
  const drawings: Rect[] = [];
  let fillModePtr = 0;
  let strokePtr = 0;

  const walk = (objHandle: number, parentMatrix: PdfMatrix, ancestorClip: Rect | null): void => {
    const type = pdfium.FPDFPageObj_GetType(objHandle);
    const ownClip = readClipBoundsDisplay(objHandle, parentMatrix, displayTransform);
    const activeClip =
      ancestorClip && ownClip ? intersect(ancestorClip, ownClip) : (ownClip ?? ancestorClip);

    if (type === FPDF_PAGEOBJ_FORM) {
      const formMatrix = concatMatrix(readPageObjectMatrix(objHandle), parentMatrix);
      const count = pdfium.FPDFFormObj_CountObjects(objHandle);
      for (let i = 0; i < count; i++) {
        walk(pdfium.FPDFFormObj_GetObject(objHandle, i), formMatrix, activeClip);
      }
      return;
    }

    const pdfBounds = readPageObjectBoundsPdf(objHandle);
    if (!pdfBounds) return;
    const transformed = transformRect(pdfBounds, parentMatrix);
    let rect = intersect(
      pdfRectToDisplay(
        transformed[0],
        transformed[1],
        transformed[2],
        transformed[3],
        displayTransform,
      ),
      pageBounds,
    );
    if (activeClip) rect = intersect(rect, activeClip);
    if (rect[2] <= rect[0] || rect[3] <= rect[1]) return;

    if (type === FPDF_PAGEOBJ_IMAGE || type === FPDF_PAGEOBJ_SHADING) {
      drawings.push(rect);
      return;
    }

    if (type === FPDF_PAGEOBJ_PATH) {
      if (!pdfium.FPDFPath_GetDrawMode(objHandle, fillModePtr, strokePtr)) return;
      const fillMode = getInt32(fillModePtr);
      const stroked = getInt32(strokePtr) !== 0;
      let dark = false;
      if (fillMode !== FPDF_FILLMODE_NONE) {
        const fill = readRgbaColor((r, g, b, a) =>
          pdfium.FPDFPageObj_GetFillColor(objHandle, r, g, b, a),
        );
        if (fill && fill[3] > 0 && rgbaLuminance(fill) < 0.8) dark = true;
      }
      if (!dark && stroked) {
        const stroke = readRgbaColor((r, g, b, a) =>
          pdfium.FPDFPageObj_GetStrokeColor(objHandle, r, g, b, a),
        );
        if (stroke && stroke[3] > 0 && rgbaLuminance(stroke) < 0.8) dark = true;
      }
      if (dark) drawings.push(rect);
    }
  };

  try {
    fillModePtr = malloc(4);
    strokePtr = malloc(4);
    const count = pdfium.FPDFPage_CountObjects(pageHandle);
    for (let i = 0; i < count; i++) {
      walk(pdfium.FPDFPage_GetObject(pageHandle, i), IDENTITY, null);
    }
  } finally {
    if (fillModePtr) free(fillModePtr);
    if (strokePtr) free(strokePtr);
  }
  return drawings;
}

interface ExtractedChar {
  readonly char: Character;
  readonly tightRect: Rect | null;
  readonly fontSize: number;
  readonly isGenerated: boolean;
  readonly isSoftHyphen: boolean;
}

interface RawExtractedLine {
  readonly items: ExtractedChar[];
  readonly rect: Rect;
  readonly fontSize: number;
  readonly horizontal: boolean;
}

function projectRectRange(rect: Rect, ux: number, uy: number): [number, number] {
  const p0 = rect[0] * ux + rect[1] * uy;
  const p1 = rect[2] * ux + rect[1] * uy;
  const p2 = rect[0] * ux + rect[3] * uy;
  const p3 = rect[2] * ux + rect[3] * uy;
  return [Math.min(p0, p1, p2, p3), Math.max(p0, p1, p2, p3)];
}

function buildRawLine(items: ExtractedChar[], horizontal: boolean): RawExtractedLine | null {
  const trimmed = [...items];
  while (
    trimmed.length > 0 &&
    trimmed[trimmed.length - 1]!.isGenerated &&
    /^\s+$/u.test(trimmed[trimmed.length - 1]!.char.text)
  ) {
    trimmed.pop();
  }
  while (trimmed.length > 0 && trimmed[0]!.isGenerated && /^\s+$/u.test(trimmed[0]!.char.text)) {
    trimmed.shift();
  }
  if (trimmed.length === 0) return null;

  let rect = trimmed[0]!.char.rect;
  let maxSize = 0;
  for (const item of trimmed) {
    rect = union(rect, item.char.rect);
    if (!/^\s+$/u.test(item.char.text) && item.fontSize > maxSize) {
      maxSize = item.fontSize;
    }
  }
  return { items: trimmed, rect, fontSize: maxSize || trimmed[0]!.fontSize || 12, horizontal };
}

interface LineGapCandidate {
  readonly lineIndex: number;
  readonly splitIndex: number;
  readonly gapStart: number;
  readonly gapEnd: number;
  readonly gapWidth: number;
  readonly fontSize: number;
  readonly yMid: number;
  readonly leftEndX: number;
  readonly rightStartX: number;
}

/**
 * Splits merged horizontal rows at column gutters evidenced by gaps aligned vertically
 * across multiple rows (e.g. 10pt two-column prose with a 15pt gutter), without splitting
 * occasional wide inter-word spaces in single-column justified paragraphs.
 */
function countWordsInItems(
  items: ReadonlyArray<ExtractedChar>,
  start: number,
  end: number,
): number {
  let words = 0;
  let inWord = false;
  for (let i = start; i < end; i++) {
    const isSpace = /^\s+$/u.test(items[i]!.char.text);
    if (isSpace) {
      inWord = false;
    } else if (!inWord) {
      words += 1;
      inWord = true;
    }
  }
  return words;
}

interface LineSpanGap {
  readonly lineIndex: number;
  readonly gapStart: number;
  readonly gapEnd: number;
  readonly gapWidth: number;
  readonly yMid: number;
}

/** Shared page-level two-column prose classifier used by gutter splitting and `PdfPage.twoColumns`. */
function isTwoColumnLayout(
  lines: ReadonlyArray<{ readonly text: string; readonly rect: Rect }>,
  boundsLeft: number,
  pageWidth: number,
): boolean {
  if (pageWidth <= 0) return false;
  const middle = boundsLeft + pageWidth / 2;
  const prose = lines.filter(
    (l) => l.text.trim().split(/\s+/).length >= 5 && l.rect[2] - l.rect[0] > pageWidth * 0.25,
  );
  const left = prose.filter((l) => l.rect[2] < middle);
  const right = prose.filter((l) => l.rect[0] > middle);
  const overlapsY = (a: { readonly rect: Rect }, b: { readonly rect: Rect }): boolean =>
    Math.min(a.rect[3], b.rect[3]) - Math.max(a.rect[1], b.rect[1]) > 3;

  // Reject 3-column layouts where a middle column crosses `middle` on the same rows as left & right.
  const centerColumnRows = lines.filter(
    (c) =>
      c.text.trim().length > 0 &&
      c.rect[0] <= middle &&
      c.rect[2] >= middle &&
      c.rect[2] - c.rect[0] < pageWidth * 0.6 &&
      left.some((a) => overlapsY(c, a)) &&
      right.some((b) => overlapsY(c, b)),
  ).length;
  if (centerColumnRows >= 3) return false;

  return (
    left.filter((a) => right.some((b) => overlapsY(a, b))).length >= 3 &&
    2 * (left.length + right.length) > prose.length
  );
}

function findAlignedInternalGutterX(
  gaps: ReadonlyArray<LineSpanGap>,
  minRows: number,
): number | null {
  if (gaps.length < minRows) return null;
  for (const cand of gaps) {
    const x = (cand.gapStart + cand.gapEnd) / 2;
    const rows = new Set<number>();
    for (const other of gaps) {
      if (other.gapStart <= x && other.gapEnd >= x) {
        rows.add(Math.round(other.yMid / 3));
      }
    }
    if (rows.size >= minRows) return x;
  }
  return null;
}

// Split merged two-column prose lines using column-scale evidence so single-column tables stay intact.
// Three-column layouts are a pre-existing limitation matching `PdfPage.twoColumns`.
function splitLinesByAlignedGutters(
  rawLines: RawExtractedLine[],
  pageWidth: number,
): RawExtractedLine[] {
  const horizontalLines = rawLines.filter((l) => l.horizontal);
  if (horizontalLines.length < 3 || pageWidth <= 0) return rawLines;

  let textMinY = Infinity;
  let textMaxY = -Infinity;
  for (const line of horizontalLines) {
    if (line.rect[1] < textMinY) textMinY = line.rect[1];
    if (line.rect[3] > textMaxY) textMaxY = line.rect[3];
  }
  const textHeight = Math.max(1, textMaxY - textMinY);

  const allWideGaps: LineSpanGap[] = [];
  const lineMedianWordGap = new Map<number, number>();
  const candidates: LineGapCandidate[] = [];
  for (let lineIndex = 0; lineIndex < rawLines.length; lineIndex++) {
    const line = rawLines[lineIndex]!;
    if (!line.horizontal || line.items.length < 12) continue;
    const minGap = Math.max(line.fontSize * 0.9, 6);
    const yMid = (line.rect[1] + line.rect[3]) / 2;

    const nonSpaceIndices: number[] = [];
    for (let i = 0; i < line.items.length; i++) {
      if (!/^\s+$/u.test(line.items[i]!.char.text)) nonSpaceIndices.push(i);
    }
    if (nonSpaceIndices.length < 12) continue;

    const wordGaps: number[] = [];
    for (let k = 0; k < nonSpaceIndices.length - 1; k++) {
      const leftIdx = nonSpaceIndices[k]!;
      const rightIdx = nonSpaceIndices[k + 1]!;
      const leftItem = line.items[leftIdx]!;
      const rightItem = line.items[rightIdx]!;
      const gapStart = leftItem.char.rect[2];
      const gapEnd = rightItem.char.rect[0];
      const gapWidth = gapEnd - gapStart;
      if (gapWidth >= Math.max(line.fontSize * 0.18, 1.5)) {
        wordGaps.push(gapWidth);
      }
      if (gapWidth < minGap) continue;

      allWideGaps.push({ lineIndex, gapStart, gapEnd, gapWidth, yMid });

      const center = (gapStart + gapEnd) / 2;
      if (center < pageWidth * 0.3 || center > pageWidth * 0.7) continue;

      // Both sides of a two-column gutter must match `isTwoColumnLayout` prose criteria.
      const leftSpan = gapStart - line.rect[0];
      const rightSpan = line.rect[2] - gapEnd;
      if (leftSpan <= pageWidth * 0.25 || rightSpan <= pageWidth * 0.25) continue;

      const leftWords = countWordsInItems(line.items, 0, leftIdx + 1);
      const rightWords = countWordsInItems(line.items, rightIdx, line.items.length);
      if (leftWords < 5 || rightWords < 5) continue;

      candidates.push({
        lineIndex,
        splitIndex: rightIdx,
        gapStart,
        gapEnd,
        gapWidth,
        fontSize: line.fontSize,
        yMid,
        leftEndX: gapStart,
        rightStartX: gapEnd,
      });
    }
    if (wordGaps.length > 0) {
      wordGaps.sort((a, b) => a - b);
      lineMedianWordGap.set(lineIndex, wordGaps[Math.floor(wordGaps.length / 2)]!);
    }
  }

  if (candidates.length < 3) return rawLines;

  let bestGutter: { readonly x: number; readonly rowCount: number } | null = null;

  for (const cand of candidates) {
    const x = (cand.gapStart + cand.gapEnd) / 2;
    const matching = candidates.filter((c) => c.gapStart <= x && c.gapEnd >= x);
    if (matching.length < 3) continue;

    const distinctRows = new Set(matching.map((c) => Math.round(c.yMid / 3)));
    const minRequiredRows = horizontalLines.length >= 10 ? 5 : 3;
    if (distinctRows.size < minRequiredRows) continue;

    const widths = matching.map((c) => c.gapWidth).sort((a, b) => a - b);
    const sizes = matching.map((c) => c.fontSize).sort((a, b) => a - b);
    const medianGap = widths[Math.floor(widths.length / 2)]!;
    const medianSize = sizes[Math.floor(sizes.length / 2)]!;
    if (medianGap < Math.max(medianSize * 1.0, 8)) continue;

    // Verify column-edge alignment: either right-column starts or left-column ends cluster tightly.
    const edgeTol = Math.max(medianSize * 1.2, 12);
    const rightStarts = matching.map((c) => c.rightStartX).sort((a, b) => a - b);
    const leftEnds = matching.map((c) => c.leftEndX).sort((a, b) => a - b);
    const rightMedian = rightStarts[Math.floor(rightStarts.length / 2)]!;
    const leftMedian = leftEnds[Math.floor(leftEnds.length / 2)]!;
    const alignedRight = rightStarts.filter((v) => Math.abs(v - rightMedian) <= edgeTol).length;
    const alignedLeft = leftEnds.filter((v) => Math.abs(v - leftMedian) <= edgeTol).length;
    if (Math.max(alignedRight, alignedLeft) < minRequiredRows) continue;

    // Require the aligned gutter to span most of the text block and balance left/right counts.
    const bandLeft = Math.max(...matching.map((c) => c.gapStart));
    const bandRight = Math.min(...matching.map((c) => c.gapEnd));
    const gx = (bandLeft + bandRight) / 2;
    const matchingLineIndices = new Set(matching.map((c) => c.lineIndex));

    // Reject 4+-column tables (both halves have aligned internal gutters) and 3-column layouts
    // (a pair of aligned gutters straddling the page center), without requiring similar left/right
    // text widths so genuine 2-column pages with short prose lines opposite a local table still split.
    const internalMinRows = Math.max(3, Math.ceil(distinctRows.size * 0.5));
    const isTableGutterGap = (g: LineSpanGap): boolean => {
      const wordGap = lineMedianWordGap.get(g.lineIndex) ?? 0;
      return g.gapWidth >= Math.max(medianGap * 0.75, wordGap * 1.45);
    };
    const leftInternalGaps = allWideGaps.filter(
      (g) => matchingLineIndices.has(g.lineIndex) && g.gapEnd < bandLeft - 4 && isTableGutterGap(g),
    );
    const rightInternalGaps = allWideGaps.filter(
      (g) =>
        matchingLineIndices.has(g.lineIndex) && g.gapStart > bandRight + 4 && isTableGutterGap(g),
    );
    const leftInternalX = findAlignedInternalGutterX(leftInternalGaps, internalMinRows);
    const rightInternalX = findAlignedInternalGutterX(rightInternalGaps, internalMinRows);
    const isFourPlusColumnTable = leftInternalX !== null && rightInternalX !== null;
    const isThreeColumnStraddle =
      (leftInternalX !== null && leftInternalX < pageWidth * 0.45 && gx > pageWidth * 0.55) ||
      (rightInternalX !== null && gx < pageWidth * 0.45 && rightInternalX > pageWidth * 0.55);
    if (isFourPlusColumnTable || isThreeColumnStraddle) {
      continue;
    }

    let leftLines = matchingLineIndices.size;
    let rightLines = matchingLineIndices.size;
    let crossingLines = 0;
    let colMinY = Infinity;
    let colMaxY = -Infinity;

    for (let idx = 0; idx < rawLines.length; idx++) {
      const line = rawLines[idx]!;
      if (!line.horizontal) continue;
      if (matchingLineIndices.has(idx)) {
        if (line.rect[1] < colMinY) colMinY = line.rect[1];
        if (line.rect[3] > colMaxY) colMaxY = line.rect[3];
        continue;
      }
      if (line.rect[2] <= gx + 2) {
        leftLines += 1;
        if (line.rect[1] < colMinY) colMinY = line.rect[1];
        if (line.rect[3] > colMaxY) colMaxY = line.rect[3];
      } else if (line.rect[0] >= gx - 2) {
        rightLines += 1;
        if (line.rect[1] < colMinY) colMinY = line.rect[1];
        if (line.rect[3] > colMaxY) colMaxY = line.rect[3];
      } else {
        crossingLines += 1;
      }
    }

    const colSpan = Math.max(0, colMaxY - colMinY);
    if (colSpan < textHeight * 0.45) continue;
    const maxSide = Math.max(leftLines, rightLines);
    const minSide = Math.min(leftLines, rightLines);
    if (minSide < Math.max(3, Math.floor(maxSide * 0.4))) continue;
    if (leftLines + rightLines <= crossingLines * 2) continue;

    if (
      !bestGutter ||
      distinctRows.size > bestGutter.rowCount ||
      (distinctRows.size === bestGutter.rowCount &&
        Math.abs(gx - pageWidth / 2) < Math.abs(bestGutter.x - pageWidth / 2))
    ) {
      bestGutter = { x: gx, rowCount: distinctRows.size };
    }
  }

  if (!bestGutter) return rawLines;
  const gutters = [bestGutter.x];

  const result: RawExtractedLine[] = [];
  for (const line of rawLines) {
    if (!line.horizontal) {
      result.push(line);
      continue;
    }
    const minSplitGap = Math.max(line.fontSize * 0.85, 5);
    const splitPoints: number[] = [];
    for (const gx of gutters) {
      let prevNonSpaceIdx = -1;
      for (let i = 0; i < line.items.length; i++) {
        if (/^\s+$/u.test(line.items[i]!.char.text)) continue;
        if (prevNonSpaceIdx >= 0) {
          const prevRect = line.items[prevNonSpaceIdx]!.char.rect;
          const currRect = line.items[i]!.char.rect;
          if (prevRect[2] <= gx && currRect[0] >= gx && currRect[0] - prevRect[2] >= minSplitGap) {
            splitPoints.push(i);
            break;
          }
        }
        prevNonSpaceIdx = i;
      }
    }

    if (splitPoints.length === 0) {
      result.push(line);
      continue;
    }

    let start = 0;
    for (const splitAt of splitPoints) {
      const part = buildRawLine(line.items.slice(start, splitAt), true);
      if (part) result.push(part);
      start = splitAt;
    }
    const tail = buildRawLine(line.items.slice(start), true);
    if (tail) result.push(tail);
  }

  const tentativeLines = result.map((raw) => ({
    text: raw.items.map((item) => item.char.text).join(""),
    rect: raw.rect,
  }));
  return isTwoColumnLayout(tentativeLines, 0, pageWidth) ? result : rawLines;
}

function finalizeRawLine(raw: RawExtractedLine): {
  readonly line: Line;
  readonly inkRect: Rect | null;
} {
  let lineRect = raw.items[0]!.char.rect;
  let inkRect: Rect | null = null;
  const chars: Character[] = [];
  let text = "";
  for (const item of raw.items) {
    chars.push(item.char);
    text += item.char.text;
    lineRect = union(lineRect, item.char.rect);
    if (item.tightRect && !/^\s+$/u.test(item.char.text)) {
      inkRect = inkRect ? union(inkRect, item.tightRect) : item.tightRect;
    }
  }
  return {
    line: { text, rect: lineRect, chars },
    inkRect: inkRect && inkRect[3] > inkRect[1] ? inkRect : null,
  };
}

function extractTextLayout(
  pageHandle: number,
  textPageHandle: number,
  displayTransform: PageDisplayTransform,
  pageMeta: PagePdfMetadata,
  shapeCache: Map<string, string>,
): {
  readonly blocks: TextBlock[];
  readonly lines: Line[];
  readonly words: Word[];
  readonly inkRects: Rect[];
} {
  const count = pdfium.FPDFText_CountChars(textPageHandle);
  if (count <= 0) {
    return { blocks: [], lines: [], words: [], inkRects: [] };
  }

  const pageExtent = Math.max(displayTransform.width, displayTransform.height);
  const rawLines: RawExtractedLine[] = [];

  let loosePtr = 0;
  let dL = 0;
  let dR = 0;
  let dB = 0;
  let dT = 0;
  let oxPtr = 0;
  let oyPtr = 0;
  let matPtr = 0;

  let currentChars: ExtractedChar[] = [];
  let lineFontSize = 12;
  let lineDirX = 1;
  let lineDirY = 0;
  let linePerp = 0;
  let lastNonSpaceRect: Rect | null = null;

  const flushLine = () => {
    const built = buildRawLine(currentChars, Math.abs(lineDirX) >= Math.abs(lineDirY));
    if (built) rawLines.push(built);
    currentChars = [];
    lastNonSpaceRect = null;
  };

  try {
    loosePtr = malloc(16);
    dL = malloc(8);
    dR = malloc(8);
    dB = malloc(8);
    dT = malloc(8);
    oxPtr = malloc(8);
    oyPtr = malloc(8);
    matPtr = malloc(24);

    for (let i = 0; i < count; i++) {
      const u = pdfium.FPDFText_GetUnicode(textPageHandle, i);
      if (u === 0) continue;
      if (u === 0x0d || u === 0x0a) {
        flushLine();
        continue;
      }

      const isGenerated = pdfium.FPDFText_IsGenerated(textPageHandle, i) === 1;
      const isHyphen = pdfium.FPDFText_IsHyphen(textPageHandle, i) === 1;

      let charText: string;
      let endIdx = i;
      if (isHyphen || u === 0x0002 || u === 0xfffe) {
        charText = "-";
      } else if (u >= 0xd800 && u <= 0xdbff && i + 1 < count) {
        const low = pdfium.FPDFText_GetUnicode(textPageHandle, i + 1);
        if (low >= 0xdc00 && low <= 0xdfff) {
          charText = String.fromCodePoint(0x10000 + ((u - 0xd800) << 10) + (low - 0xdc00));
          endIdx = i + 1;
        } else {
          charText = String.fromCharCode(u);
        }
      } else {
        charText = String.fromCodePoint(u);
      }

      const fontSize = pdfium.FPDFText_GetFontSize(textPageHandle, i) || 12;
      const hasOrigin = pdfium.FPDFText_GetCharOrigin(textPageHandle, i, oxPtr, oyPtr);
      const [originX, originY] = hasOrigin
        ? pdfPointToDisplay(getDouble(oxPtr), getDouble(oyPtr), displayTransform)
        : [0, 0];

      // Determine displayed writing-direction unit vector for this character.
      let ux = 1;
      let uy = 0;
      if (pdfium.FPDFText_GetMatrix(textPageHandle, i, matPtr)) {
        const tm: PdfMatrix = [
          getFloat(matPtr),
          getFloat(matPtr + 4),
          getFloat(matPtr + 8),
          getFloat(matPtr + 12),
          0,
          0,
        ];
        const disp = concatMatrix(tm, displayTransform.pdfToDisplay);
        const len = Math.hypot(disp[0], disp[1]);
        if (len > 1e-6) {
          ux = disp[0] / len;
          uy = disp[1] / len;
        }
      } else {
        const len = Math.hypot(displayTransform.pdfToDisplay[0], displayTransform.pdfToDisplay[1]);
        if (len > 1e-6) {
          ux = displayTransform.pdfToDisplay[0] / len;
          uy = displayTransform.pdfToDisplay[1] / len;
        }
      }
      const perp = originX * -uy + originY * ux;

      let looseRect: Rect | null = null;
      if (pdfium.FPDFText_GetLooseCharBox(textPageHandle, i, loosePtr)) {
        const l = snapToPageScale(getFloat(loosePtr), pageExtent);
        const t = snapToPageScale(getFloat(loosePtr + 4), pageExtent);
        const r = snapToPageScale(getFloat(loosePtr + 8), pageExtent);
        const b = snapToPageScale(getFloat(loosePtr + 12), pageExtent);
        if (r > l || t > b) {
          looseRect = pdfRectToDisplay(l, b, r, t, displayTransform);
        }
      }

      let tightRect: Rect | null = null;
      if (pdfium.FPDFText_GetCharBox(textPageHandle, i, dL, dR, dB, dT)) {
        const l = getDouble(dL);
        const r = getDouble(dR);
        const b = getDouble(dB);
        const t = getDouble(dT);
        if (r > l && t > b) {
          tightRect = pdfRectToDisplay(l, b, r, t, displayTransform);
        }
      }

      if (endIdx > i) {
        if (pdfium.FPDFText_GetLooseCharBox(textPageHandle, endIdx, loosePtr)) {
          const l = snapToPageScale(getFloat(loosePtr), pageExtent);
          const t = snapToPageScale(getFloat(loosePtr + 4), pageExtent);
          const r = snapToPageScale(getFloat(loosePtr + 8), pageExtent);
          const b = snapToPageScale(getFloat(loosePtr + 12), pageExtent);
          if (r > l || t > b) {
            const lowRect = pdfRectToDisplay(l, b, r, t, displayTransform);
            looseRect = looseRect ? union(looseRect, lowRect) : lowRect;
          }
        }
        if (pdfium.FPDFText_GetCharBox(textPageHandle, endIdx, dL, dR, dB, dT)) {
          const l = getDouble(dL);
          const r = getDouble(dR);
          const b = getDouble(dB);
          const t = getDouble(dT);
          if (r > l && t > b) {
            const lowTight = pdfRectToDisplay(l, b, r, t, displayTransform);
            tightRect = tightRect ? union(tightRect, lowTight) : lowTight;
          }
        }
      }

      const rect: Rect = looseRect ??
        tightRect ?? [
          originX,
          originY - fontSize * 0.8,
          originX + fontSize * 0.25,
          originY + fontSize * 0.2,
        ];

      const isSpace = /^\s+$/u.test(charText);
      const appearance = characterAppearance(
        pageHandle,
        textPageHandle,
        displayTransform,
        i,
        charText,
        fontSize,
        pageMeta.ambiguousUnicodes,
        shapeCache,
        pageMeta.allUnicodesAmbiguous,
      );
      const charObj: Character = {
        text: charText,
        rect,
        origin: [originX, originY],
        appearance,
      };

      if (!isSpace && currentChars.length > 0) {
        const prev = currentChars[currentChars.length - 1]!;
        const refSize = Math.max(lineFontSize, fontSize, 4);
        const dirChanged = ux * lineDirX + uy * lineDirY < 0.7;
        const currPerp = originX * -lineDirY + originY * lineDirX;
        const baselineDelta = Math.abs(currPerp - linePerp);
        const prevBox = lastNonSpaceRect ?? prev.char.rect;
        const [prevAlong0, prevAlong1] = projectRectRange(prevBox, lineDirX, lineDirY);
        const [currAlong0, currAlong1] = projectRectRange(rect, lineDirX, lineDirY);
        const [prevCross0, prevCross1] = projectRectRange(prevBox, -lineDirY, lineDirX);
        const [currCross0, currCross1] = projectRectRange(rect, -lineDirY, lineDirX);
        const crossOverlap = Math.min(prevCross1, currCross1) - Math.max(prevCross0, currCross0);
        const minCross = Math.max(1, Math.min(prevCross1 - prevCross0, currCross1 - currCross0));
        const advanceGap = currAlong0 - prevAlong1;
        const wrappedBack = currAlong0 < prevAlong0 - refSize * 0.5 && currAlong1 < prevAlong1;
        const farPerp = baselineDelta > refSize * 0.65 && crossOverlap < minCross * 0.25;
        const wideColumnJump = advanceGap > Math.max(refSize * 2.2, 20);
        const afterSoftHyphen =
          prev.isSoftHyphen && (wrappedBack || farPerp || wideColumnJump || dirChanged);

        if (
          dirChanged ||
          farPerp ||
          wideColumnJump ||
          (wrappedBack && baselineDelta > refSize * 0.25) ||
          afterSoftHyphen
        ) {
          flushLine();
        }
      }

      if (currentChars.length === 0 && !isSpace) {
        lineFontSize = fontSize;
        lineDirX = ux;
        lineDirY = uy;
        linePerp = perp;
      }

      if (!(currentChars.length === 0 && isGenerated && isSpace)) {
        currentChars.push({
          char: charObj,
          tightRect,
          fontSize,
          isGenerated,
          isSoftHyphen: isHyphen || u === 0x0002,
        });
        if (!isSpace) {
          lastNonSpaceRect = rect;
          if (fontSize > lineFontSize) {
            lineFontSize = fontSize;
            lineDirX = ux;
            lineDirY = uy;
            linePerp = perp;
          }
        }
      }

      if (isHyphen || u === 0x0002) {
        // Check if the next character starts a new line (PDFium omits \r\n after soft hyphen).
        if (i + 1 < count) {
          const nextU = pdfium.FPDFText_GetUnicode(textPageHandle, i + 1);
          if (nextU !== 0x0d && nextU !== 0x0a && nextU !== 0) {
            if (pdfium.FPDFText_GetCharOrigin(textPageHandle, i + 1, oxPtr, oyPtr)) {
              const [nextOx, nextOy] = pdfPointToDisplay(
                getDouble(oxPtr),
                getDouble(oyPtr),
                displayTransform,
              );
              const nextPerp = nextOx * -lineDirY + nextOy * lineDirX;
              const currAlong = originX * lineDirX + originY * lineDirY;
              const nextAlong = nextOx * lineDirX + nextOy * lineDirY;
              if (
                Math.abs(nextPerp - linePerp) > fontSize * 0.4 ||
                nextAlong < currAlong - fontSize * 0.5
              ) {
                flushLine();
              }
            }
          }
        }
      }

      i = endIdx;
    }
    flushLine();
  } finally {
    if (matPtr) free(matPtr);
    if (oyPtr) free(oyPtr);
    if (oxPtr) free(oxPtr);
    if (dT) free(dT);
    if (dB) free(dB);
    if (dR) free(dR);
    if (dL) free(dL);
    if (loosePtr) free(loosePtr);
  }

  const splitRawLines = splitLinesByAlignedGutters(rawLines, displayTransform.width);
  const lines: Line[] = [];
  const lineInkRects: Rect[] = [];
  for (const raw of splitRawLines) {
    const finalized = finalizeRawLine(raw);
    lines.push(finalized.line);
    if (finalized.inkRect) lineInkRects.push(finalized.inkRect);
  }

  // Group visual lines into blocks by vertical proximity and column overlap.
  const heights = lines
    .map((l) => l.rect[3] - l.rect[1])
    .filter((h) => h > 0)
    .sort((a, b) => a - b);
  const medianHeight = heights.length > 0 ? heights[Math.floor(heights.length / 2)]! : 12;

  const blocks: TextBlock[] = [];
  for (const line of lines) {
    const prevBlock = blocks.at(-1);
    const prevLine = prevBlock?.lines.at(-1);
    const sameRowHorizontalSplit =
      prevLine !== undefined &&
      Math.min(line.rect[3], prevLine.rect[3]) - Math.max(line.rect[1], prevLine.rect[1]) >
        medianHeight * 0.4 &&
      (line.rect[0] >= prevLine.rect[2] || prevLine.rect[0] >= line.rect[2]);
    const sameBlock =
      prevBlock !== undefined &&
      prevLine !== undefined &&
      !sameRowHorizontalSplit &&
      line.rect[1] >= prevLine.rect[1] - medianHeight * 0.5 &&
      line.rect[1] - prevLine.rect[3] <= medianHeight * 1.5 &&
      line.rect[0] <= prevBlock.rect[2] + medianHeight * 2 &&
      line.rect[2] >= prevBlock.rect[0] - medianHeight * 2;
    if (sameBlock) {
      prevBlock.lines.push(line);
      prevBlock.rect = union(prevBlock.rect, line.rect);
      prevBlock.text += line.text + "\n";
    } else {
      blocks.push({
        rect: [...line.rect],
        text: line.text + "\n",
        lines: [line],
      });
    }
  }

  // Build word list from lines (same logic as MuPDF backend).
  const words: Word[] = [];
  for (const line of lines) {
    let word: Word | null = null;
    for (const char of line.chars) {
      if (/\s/u.test(char.text)) {
        word = null;
      } else if (word) {
        word.text += char.text;
        word.rect = union(word.rect, char.rect);
      } else {
        word = { text: char.text, rect: [...char.rect] };
        words.push(word);
      }
    }
  }

  lineInkRects.sort((a, b) => a[1] - b[1]);
  return { blocks, lines, words, inkRects: lineInkRects };
}

function searchExtractedLines(lines: ReadonlyArray<Line>, needle: string): Rect[] {
  const needleUnits = Array.from(needle.replace(/\s+/gu, " ").trim().toLocaleLowerCase());
  if (needleUnits.length === 0) return [];

  interface StreamUnit {
    readonly unit: string;
    readonly lineIndex: number;
    readonly rect: Rect | null;
  }

  const stream: StreamUnit[] = [];
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
    const line = lines[lineIndex]!;
    if (stream.length > 0 && stream[stream.length - 1]!.unit !== " ") {
      stream.push({ unit: " ", lineIndex: -1, rect: null });
    }
    for (const ch of line.chars) {
      if (/^\s+$/u.test(ch.text)) {
        if (stream.length > 0 && stream[stream.length - 1]!.unit !== " ") {
          stream.push({ unit: " ", lineIndex, rect: ch.rect });
        }
        continue;
      }
      for (const unit of Array.from(ch.text.toLocaleLowerCase())) {
        stream.push({ unit, lineIndex, rect: ch.rect });
      }
    }
  }

  const results: Rect[] = [];
  for (let start = 0; start <= stream.length - needleUnits.length; start++) {
    let matched = true;
    for (let k = 0; k < needleUnits.length; k++) {
      if (stream[start + k]!.unit !== needleUnits[k]) {
        matched = false;
        break;
      }
    }
    if (!matched) continue;

    let activeLine = -2;
    let currentRect: Rect | null = null;
    for (let k = 0; k < needleUnits.length; k++) {
      const item = stream[start + k]!;
      if (!item.rect) continue;
      if (item.lineIndex === activeLine && currentRect) {
        currentRect = union(currentRect, item.rect);
      } else {
        if (currentRect) results.push(currentRect);
        activeLine = item.lineIndex;
        currentRect = [...item.rect];
      }
    }
    if (currentRect) results.push(currentRect);
  }
  return results;
}

export class PdfPage implements PdfPageAdapter {
  private columns?: boolean;
  private bands?: Span[];
  private inkRects: Rect[];
  private rulerLines?: Set<Line>;
  private closed = false;
  private readonly pageMeta: PagePdfMetadata;
  readonly docHandle: number;
  readonly pageHandle: number;
  readonly textPageHandle: number;
  readonly displayTransform: PageDisplayTransform;
  bounds: Rect;
  blocks: TextBlock[] = [];
  lines: Line[] = [];
  words: Word[] = [];
  /** The boxes of the dark shapes and the images the page prints. */
  drawings: Rect[] = [];
  label: string;
  number: number;
  private readonly onClose: (() => void) | undefined;

  constructor(
    docHandle: number,
    number: number,
    label: string,
    shapeCache = new Map<string, string>(),
    pageMeta: PagePdfMetadata = EMPTY_PAGE_METADATA,
    onClose?: () => void,
  ) {
    this.docHandle = docHandle;
    this.number = number;
    this.label = label;
    this.pageMeta = pageMeta;
    this.onClose = onClose;

    let pageHandle = 0;
    let textPageHandle = 0;
    try {
      pageHandle = pdfium.FPDF_LoadPage(docHandle, number);
      if (!pageHandle) {
        throw new Error(`Failed to load PDF page ${number}.`);
      }
      textPageHandle = pdfium.FPDFText_LoadPage(pageHandle);
      if (!textPageHandle) {
        throw new Error(`Failed to load PDF text page ${number}.`);
      }
      this.pageHandle = pageHandle;
      this.textPageHandle = textPageHandle;
      this.displayTransform = readPageDisplayTransform(pageHandle);
      this.bounds = [0, 0, this.displayTransform.width, this.displayTransform.height];

      this.drawings = collectDrawings(pageHandle, this.bounds, this.displayTransform);
      const extracted = extractTextLayout(
        pageHandle,
        textPageHandle,
        this.displayTransform,
        pageMeta,
        shapeCache,
      );
      this.blocks = extracted.blocks;
      this.lines = extracted.lines;
      this.words = extracted.words;
      this.inkRects = extracted.inkRects;
    } catch (error) {
      if (textPageHandle) pdfium.FPDFText_ClosePage(textPageHandle);
      if (pageHandle) pdfium.FPDF_ClosePage(pageHandle);
      throw error;
    }
  }

  get width() {
    return this.bounds[2] - this.bounds[0];
  }

  get height() {
    return this.bounds[3] - this.bounds[1];
  }

  /** Regularly spaced line numbers in the outer margin. */
  get lineRulers(): ReadonlySet<Line> {
    if (this.rulerLines) return this.rulerLines;
    const rulers = (this.rulerLines = new Set());
    const prose = this.lines.filter(
      (line) =>
        line.rect[2] - line.rect[0] > this.width * 0.25 &&
        line.text.trim().split(/\s+/).length >= 5,
    );
    if (!prose.length) return rulers;
    const left = Math.min(...prose.map((line) => line.rect[0]));
    const right = Math.max(...prose.map((line) => line.rect[2]));
    const heights = prose.map((line) => line.rect[3] - line.rect[1]).sort((a, b) => a - b);
    const proseHeight = heights[Math.floor(heights.length / 2)]!;
    const numbers = this.lines.filter(
      (line) =>
        /^\d+$/.test(line.text.trim()) &&
        line.rect[2] - line.rect[0] <= 18 &&
        line.rect[3] - line.rect[1] < proseHeight * 0.85,
    );
    const outer = this.width * 0.15;
    const margins = [
      numbers.filter((line) => line.rect[2] <= Math.min(left - 8, this.bounds[0] + outer)),
      numbers.filter((line) => line.rect[0] >= Math.max(right + 8, this.bounds[2] - outer)),
    ];
    for (const margin of margins) {
      margin.sort((a, b) => a.rect[1] - b.rect[1]);
      let run: Line[] = [];
      let spacing = 0;
      const finish = () => {
        if (run.length >= 6) run.forEach((line) => rulers.add(line));
      };
      for (const line of margin) {
        const last = run.at(-1);
        if (!last) {
          run.push(line);
          continue;
        }
        const first = run[0]!;
        const aligned =
          Math.abs(line.rect[0] - first.rect[0]) < 1.5 ||
          Math.abs(line.rect[2] - first.rect[2]) < 1.5;
        const step = line.rect[1] - last.rect[1];
        if (
          Number(line.text) === Number(last.text) + 1 &&
          aligned &&
          step > 0 &&
          (run.length === 1 || Math.abs(step - spacing) < 0.75)
        ) {
          if (run.length === 1) spacing = step;
          run.push(line);
        } else {
          finish();
          run = [line];
        }
      }
      finish();
    }
    return rulers;
  }

  get textInk(): Rect[] {
    return this.inkRects;
  }

  get twoColumns() {
    if (this.columns === undefined) {
      this.columns = isTwoColumnLayout(this.lines, this.bounds[0], this.width);
    }
    return this.columns;
  }

  get spanning(): Span[] {
    if (this.bands) return this.bands;
    this.bands = [];
    if (!this.twoColumns) return this.bands;
    const middle = this.bounds[0] + this.width / 2;
    const gutter = (r: Rect) => r[0] < middle + 4 && r[2] > middle - 4;
    const inked: Span[] = [
      ...this.lines.flatMap((l) =>
        l.chars
          .filter((c) => c.text.trim() && gutter(c.rect))
          .map((c): Span => [c.rect[1], c.rect[3]]),
      ),
      ...this.drawings.filter(gutter).map((r): Span => [r[1] - 0.5, r[3] + 0.5]),
    ].sort((a, b) => a[0] - b[0]);
    const prose = this.lines.filter(
      (l) =>
        this.side(l.rect) >= 0 &&
        l.text.trim().split(/\s+/).length >= 5 &&
        l.rect[2] - l.rect[0] > this.width * 0.25,
    );
    for (const [y0, y1] of inked) {
      const last = this.bands.at(-1);
      if (
        last &&
        (y0 <= last[1] || !prose.some((l) => l.rect[1] >= last[1] - 1 && l.rect[3] <= y0 + 1))
      ) {
        last[1] = Math.max(last[1], y1);
      } else {
        this.bands.push([y0, y1]);
      }
    }
    return this.bands;
  }

  private side(rect: Rect) {
    if (!this.twoColumns) return -1;
    const middle = this.bounds[0] + this.width / 2;
    return rect[2] <= middle ? 0 : rect[0] >= middle ? 1 : -1;
  }

  column(rect: Rect) {
    const side = this.side(rect);
    const middle = (rect[1] + rect[3]) / 2;
    return side >= 0 && this.spanning.some(([a, b]) => middle >= a && middle <= b) ? -1 : side;
  }

  columnBounds(column: number): [number, number] {
    const middle = this.bounds[0] + this.width / 2;
    return column === 0
      ? [this.bounds[0], middle]
      : column === 1
        ? [middle, this.bounds[2]]
        : [this.bounds[0], this.bounds[2]];
  }

  search(needle: string): Rect[] {
    if (!needle) return [];
    const hasSupplementary = Array.from(needle).some((ch) => (ch.codePointAt(0) ?? 0) > 0xffff);
    if (hasSupplementary) {
      return searchExtractedLines(this.lines, needle);
    }

    const results: Rect[] = [];
    const pageExtent = Math.max(this.width, this.height);
    const verticalQuarterTurn =
      this.displayTransform.rotation === 1 || this.displayTransform.rotation === 3;
    let needlePtr = 0;
    let handle = 0;
    let loosePtr = 0;
    try {
      needlePtr = allocUtf16(needle);
      handle = pdfium.FPDFText_FindStart(this.textPageHandle, needlePtr, 0, 0);
      if (!handle) return results;
      loosePtr = malloc(16);

      while (pdfium.FPDFText_FindNext(handle)) {
        const start = pdfium.FPDFText_GetSchResultIndex(handle);
        const count = pdfium.FPDFText_GetSchCount(handle);
        if (count <= 0) continue;
        // Group matched characters into per-line layout rects using GetLooseCharBox
        // so search rects match page.lines / page.words bounds consistently.
        let current: Rect | null = null;
        for (let idx = start; idx < start + count; idx++) {
          const u = pdfium.FPDFText_GetUnicode(this.textPageHandle, idx);
          if (u === 0 || u === 0x0d || u === 0x0a) {
            if (current) {
              results.push(current);
              current = null;
            }
            continue;
          }
          if (!pdfium.FPDFText_GetLooseCharBox(this.textPageHandle, idx, loosePtr)) continue;
          const l = snapToPageScale(getFloat(loosePtr), pageExtent);
          const t = snapToPageScale(getFloat(loosePtr + 4), pageExtent);
          const r = snapToPageScale(getFloat(loosePtr + 8), pageExtent);
          const b = snapToPageScale(getFloat(loosePtr + 12), pageExtent);
          if (r <= l && t <= b) continue;
          const rect = pdfRectToDisplay(l, b, r, t, this.displayTransform);
          const sameHorizontalLine =
            current !== null &&
            Math.min(current[3], rect[3]) - Math.max(current[1], rect[1]) > 0 &&
            rect[0] >= current[0] - 4;
          const sameVerticalLine =
            current !== null &&
            verticalQuarterTurn &&
            Math.min(current[2], rect[2]) - Math.max(current[0], rect[0]) > 0;
          if (sameHorizontalLine || sameVerticalLine) {
            current = union(current!, rect);
          } else {
            if (current) results.push(current);
            current = rect;
          }
        }
        if (current) results.push(current);
      }
    } finally {
      if (loosePtr) free(loosePtr);
      if (handle) pdfium.FPDFText_FindClose(handle);
      if (needlePtr) free(needlePtr);
    }
    return results;
  }

  text(clip: Rect = this.bounds) {
    return this.lines
      .map((l) =>
        l.chars
          .filter((c) => containsCenter(clip, c.rect))
          .map((c) => c.text)
          .join(""),
      )
      .filter(Boolean)
      .join("\n");
  }

  raster(clip: Rect, scale = 2, gray = false, origin = false): Raster {
    return renderPageRegion(this.pageHandle, clip, { scale, gray, origin });
  }

  renderPng(scale = 2): PdfPngImage {
    const rendered = this.raster(this.bounds, scale, false, true);
    return {
      bytes: encodePng(rendered.pixels, rendered.width, rendered.height, 3, rendered.stride),
      width: rendered.width,
      height: rendered.height,
    };
  }

  svg(top: number, bottom: number, left = 0, right = this.width) {
    return renderPageSvg(
      this.docHandle,
      this.pageHandle,
      this.textPageHandle,
      this.displayTransform,
      top,
      bottom,
      left,
      right,
      this.pageMeta.ambiguousUnicodes,
      this.pageMeta.hasBlendModes,
      this.pageMeta.allUnicodesAmbiguous,
    );
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    pdfium.FPDFText_ClosePage(this.textPageHandle);
    pdfium.FPDF_ClosePage(this.pageHandle);
    this.onClose?.();
  }
}

export class PdfDocument implements PdfDocumentAdapter {
  readonly docHandle: number;
  private docBufPtr: number;
  private closed = false;
  private pages = new Map<number, PdfPage>();
  private shapeCache = new Map<string, string>();
  private namedDests = new Map<string, PdfDestination>();
  private namedDestsByLoc = new Map<string, string[]>();
  private pageSizes = new Map<number, { width: number; height: number }>();
  private pageTransforms = new Map<number, PageDisplayTransform>();
  private readonly inspector: PdfInspector;
  readonly hasPageLabels: boolean;
  outline: OutlineEntry[] = [];

  constructor(input: string | Uint8Array) {
    const bytes = typeof input === "string" ? NodeFS.readFileSync(input) : input;
    this.docBufPtr = allocBytes(bytes);
    let docHandle = 0;
    try {
      docHandle = pdfium.FPDF_LoadMemDocument(this.docBufPtr, bytes.byteLength, "");
      if (!docHandle) {
        throw new Error("Failed to open PDF document with PDFium.");
      }
      this.docHandle = docHandle;
      this.inspector = new PdfInspector(bytes, {
        pageObjectNumbers: Array.from({ length: this.length }, (_, index) =>
          pdfium.EPDFDoc_GetPageObjectNumberByIndex(docHandle, index),
        ),
      });
      this.hasPageLabels = this.length > 0 && pdfium.FPDF_GetPageLabel(docHandle, 0, 0, 0) > 0;
      this.loadNamedDests();
      this.loadOutline();
    } catch (error) {
      if (docHandle) pdfium.FPDF_CloseDocument(docHandle);
      if (this.docBufPtr) {
        free(this.docBufPtr);
        this.docBufPtr = 0;
      }
      throw error;
    }
  }

  get length() {
    return pdfium.FPDF_GetPageCount(this.docHandle);
  }

  pageSize(number: number): { width: number; height: number } {
    const cached = this.pageSizes.get(number);
    if (cached) return cached;
    const sizePtr = malloc(8);
    try {
      if (pdfium.FPDF_GetPageSizeByIndexF(this.docHandle, number, sizePtr)) {
        const size = { width: getFloat(sizePtr), height: getFloat(sizePtr + 4) };
        this.pageSizes.set(number, size);
        return size;
      }
      return { width: 0, height: 0 };
    } finally {
      free(sizePtr);
    }
  }

  private pageTransform(number: number): PageDisplayTransform | null {
    const existingPage = this.pages.get(number);
    if (existingPage) return existingPage.displayTransform;
    const cached = this.pageTransforms.get(number);
    if (cached) return cached;
    const handle = pdfium.FPDF_LoadPage(this.docHandle, number);
    if (!handle) return null;
    try {
      const transform = readPageDisplayTransform(handle);
      this.pageTransforms.set(number, transform);
      return transform;
    } finally {
      pdfium.FPDF_ClosePage(handle);
    }
  }

  pageLabel(number: number): string {
    const byteLen = pdfium.FPDF_GetPageLabel(this.docHandle, number, 0, 0);
    if (byteLen <= 2) return String(number + 1);
    const buf = malloc(byteLen);
    try {
      const written = pdfium.FPDF_GetPageLabel(this.docHandle, number, buf, byteLen);
      const label = readUtf16(buf, written);
      return label || String(number + 1);
    } finally {
      free(buf);
    }
  }

  private resolveDestHandle(destHandle: number): PdfDestination | null {
    if (!destHandle) return null;
    const page = pdfium.FPDFDest_GetDestPageIndex(this.docHandle, destHandle);
    if (page < 0) return null;
    const ptr = malloc(24);
    try {
      const hasX = ptr;
      const hasY = ptr + 4;
      const hasZ = ptr + 8;
      const xPtr = ptr + 12;
      const yPtr = ptr + 16;
      const zPtr = ptr + 20;
      let x = 0;
      let y = 0;
      if (pdfium.FPDFDest_GetLocationInPage(destHandle, hasX, hasY, hasZ, xPtr, yPtr, zPtr)) {
        const gotX = getInt32(hasX) !== 0;
        const gotY = getInt32(hasY) !== 0;
        const rawX = gotX ? getFloat(xPtr) : Number.NaN;
        const rawY = gotY ? getFloat(yPtr) : Number.NaN;
        const transform = this.pageTransform(page);
        if (transform) {
          const [cx0, cy0, cx1, cy1] = transform.cropBox;
          const pdfX = Number.isFinite(rawX)
            ? rawX
            : transform.rotation === 2 || transform.rotation === 3
              ? cx1
              : cx0;
          const pdfY = Number.isFinite(rawY)
            ? rawY
            : transform.rotation === 1 || transform.rotation === 2
              ? cy0
              : cy1;
          const [dx, dy] = pdfPointToDisplay(pdfX, pdfY, transform);
          if (gotX || transform.rotation % 2 === 1) x = dx;
          if (gotY || transform.rotation % 2 === 1) y = dy;
        } else {
          if (Number.isFinite(rawX)) x = rawX;
          if (Number.isFinite(rawY)) {
            const { height } = this.pageSize(page);
            y = height > 0 ? height - rawY : rawY;
          }
        }
      }
      return { page, x, y };
    } finally {
      free(ptr);
    }
  }

  private loadNamedDests(): void {
    const count = pdfium.FPDF_CountNamedDests(this.docHandle);
    if (count <= 0) return;
    const lenPtr = malloc(4);
    try {
      for (let i = 0; i < count; i++) {
        setInt32(lenPtr, 0);
        pdfium.FPDF_GetNamedDest(this.docHandle, i, 0, lenPtr);
        const byteLen = getInt32(lenPtr);
        if (byteLen <= 0) continue;
        const nameBuf = malloc(byteLen);
        try {
          setInt32(lenPtr, byteLen);
          const destHandle = pdfium.FPDF_GetNamedDest(this.docHandle, i, nameBuf, lenPtr);
          const name = readUtf16(nameBuf, getInt32(lenPtr));
          if (!name) continue;
          const dest = this.resolveDestHandle(destHandle);
          if (!dest) continue;
          this.namedDests.set(name, dest);
          const locKey = `${dest.page}:${Math.round(dest.x)}:${Math.round(dest.y)}`;
          const list = this.namedDestsByLoc.get(locKey);
          if (list) list.push(name);
          else this.namedDestsByLoc.set(locKey, [name]);
        } finally {
          free(nameBuf);
        }
      }
    } finally {
      free(lenPtr);
    }
  }

  private loadOutline(): void {
    const walk = (bookmarkHandle: number, level: number): void => {
      let current = bookmarkHandle;
      while (current) {
        const titleLen = pdfium.FPDFBookmark_GetTitle(current, 0, 0);
        let title = "";
        if (titleLen > 2) {
          const buf = malloc(titleLen);
          try {
            const written = pdfium.FPDFBookmark_GetTitle(current, buf, titleLen);
            title = readUtf16(buf, written);
          } finally {
            free(buf);
          }
        }

        let destHandle = pdfium.FPDFBookmark_GetDest(this.docHandle, current);
        if (!destHandle) {
          const action = pdfium.FPDFBookmark_GetAction(current);
          if (action) {
            destHandle = pdfium.FPDFAction_GetDest(this.docHandle, action);
          }
        }
        const dest = this.resolveDestHandle(destHandle);
        const locKey = dest ? `${dest.page}:${Math.round(dest.x)}:${Math.round(dest.y)}` : "";
        const name = (locKey ? this.namedDestsByLoc.get(locKey)?.[0] : undefined) ?? "";
        const uri = name
          ? `#nameddest=${encodeURIComponent(name)}`
          : dest
            ? `#page=${dest.page + 1}`
            : "";

        this.outline.push({
          level,
          title,
          uri,
          name,
          page: dest?.page ?? -1,
          y: dest?.y ?? 0,
        });

        const child = pdfium.FPDFBookmark_GetFirstChild(this.docHandle, current);
        if (child) walk(child, level + 1);
        current = pdfium.FPDFBookmark_GetNextSibling(this.docHandle, current);
      }
    };

    const first = pdfium.FPDFBookmark_GetFirstChild(this.docHandle, 0);
    if (first) walk(first, 1);
  }

  page(number: number): PdfPage {
    if (!this.pages.has(number)) {
      const page = new PdfPage(
        this.docHandle,
        number,
        this.pageLabel(number),
        this.shapeCache,
        this.inspector.inspectPage(number),
        () => {
          if (this.pages.get(number) === page) this.pages.delete(number);
        },
      );
      this.pageTransforms.set(number, page.displayTransform);
      this.pages.set(number, page);
    }
    return this.pages.get(number)!;
  }

  destination(uri: string): PdfDestination | null {
    if (!uri) return null;
    const clean = uri.replace(/^#/, "");
    const params = new URLSearchParams(clean);
    const named = params.get("nameddest");
    if (named) {
      const cached = this.namedDests.get(named);
      if (cached) return cached;
      const handle = pdfium.FPDF_GetNamedDestByName(this.docHandle, named);
      return this.resolveDestHandle(handle);
    }
    const pageParam = params.get("page");
    if (pageParam) {
      const parsed = Number.parseInt(pageParam, 10);
      if (Number.isInteger(parsed) && parsed >= 1 && parsed <= this.length) {
        return { page: parsed - 1, x: 0, y: 0 };
      }
    }
    const direct = this.namedDests.get(clean);
    if (direct) return direct;
    return null;
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    for (const page of this.pages.values()) page.close();
    this.pages.clear();
    pdfium.FPDF_CloseDocument(this.docHandle);
    if (this.docBufPtr) {
      free(this.docBufPtr);
      this.docBufPtr = 0;
    }
  }
}

export const pdfiumPdfBackend: PdfBackendAdapter = {
  name: "pdfium",
  open: (input) => new PdfDocument(input),
};
