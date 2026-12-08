// @effect-diagnostics nodeBuiltinImport:off -- Reads PDF files synchronously when opened by path.
import * as NodeFS from "node:fs";
import { characterAppearance } from "./glyphs.ts";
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
  allocBytes,
  allocUtf16,
  concatMatrix,
  free,
  getDouble,
  getFloat,
  getInt32,
  malloc,
  pdfBoxToTopDown,
  pdfium,
  readPageObjectBoundsPdf,
  readPageObjectMatrix,
  readPathSegments,
  readRgbaColor,
  readUtf16,
  renderPageRegion,
  setInt32,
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

function rgbaLuminance(rgba: readonly [number, number, number, number]): number {
  return (rgba[0] * 0.3 + rgba[1] * 0.59 + rgba[2] * 0.11) / 255;
}

function readClipBoundsTopDown(
  objHandle: number,
  parentMatrix: PdfMatrix,
  pageHeight: number,
): Rect | null {
  const clip = pdfium.FPDFPageObj_GetClipPath(objHandle);
  if (!clip) return null;
  const pathCount = pdfium.FPDFClipPath_CountPaths(clip);
  if (pathCount <= 0) return null;
  let result: Rect | null = null;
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
      const px = x * parentMatrix[0] + y * parentMatrix[2] + parentMatrix[4];
      const py = x * parentMatrix[1] + y * parentMatrix[3] + parentMatrix[5];
      if (px < minX) minX = px;
      if (px > maxX) maxX = px;
      if (py < minY) minY = py;
      if (py > maxY) maxY = py;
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
      const rect = pdfBoxToTopDown(minX, minY, maxX, maxY, pageHeight);
      result = result ? intersect(result, rect) : rect;
    }
  }
  return result;
}

function collectDrawings(pageHandle: number, pageBounds: Rect, pageHeight: number): Rect[] {
  const drawings: Rect[] = [];
  const fillModePtr = malloc(4);
  const strokePtr = malloc(4);

  const walk = (objHandle: number, parentMatrix: PdfMatrix, ancestorClip: Rect | null): void => {
    const type = pdfium.FPDFPageObj_GetType(objHandle);
    const ownClip = readClipBoundsTopDown(objHandle, parentMatrix, pageHeight);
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
      pdfBoxToTopDown(transformed[0], transformed[1], transformed[2], transformed[3], pageHeight),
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
    const count = pdfium.FPDFPage_CountObjects(pageHandle);
    for (let i = 0; i < count; i++) {
      walk(pdfium.FPDFPage_GetObject(pageHandle, i), IDENTITY, null);
    }
  } finally {
    free(fillModePtr);
    free(strokePtr);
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

function extractTextLayout(
  docHandle: number,
  pageHandle: number,
  textPageHandle: number,
  pageHeight: number,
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

  const loosePtr = malloc(16);
  const dL = malloc(8);
  const dR = malloc(8);
  const dB = malloc(8);
  const dT = malloc(8);
  const oxPtr = malloc(8);
  const oyPtr = malloc(8);

  const lines: Line[] = [];
  const lineInkRects: Rect[] = [];

  let currentChars: ExtractedChar[] = [];
  let lineFontSize = 12;
  let lineBaseY = 0;
  let lastNonSpaceRect: Rect | null = null;

  const flushLine = () => {
    while (
      currentChars.length > 0 &&
      currentChars[currentChars.length - 1]!.isGenerated &&
      /^\s+$/u.test(currentChars[currentChars.length - 1]!.char.text)
    ) {
      currentChars.pop();
    }
    while (
      currentChars.length > 0 &&
      currentChars[0]!.isGenerated &&
      /^\s+$/u.test(currentChars[0]!.char.text)
    ) {
      currentChars.shift();
    }
    if (currentChars.length === 0) {
      lastNonSpaceRect = null;
      return;
    }

    let lineRect = currentChars[0]!.char.rect;
    let inkRect: Rect | null = null;
    const chars: Character[] = [];
    let text = "";
    for (const item of currentChars) {
      chars.push(item.char);
      text += item.char.text;
      lineRect = union(lineRect, item.char.rect);
      if (item.tightRect && !/^\s+$/u.test(item.char.text)) {
        inkRect = inkRect ? union(inkRect, item.tightRect) : item.tightRect;
      }
    }
    lines.push({ text, rect: lineRect, chars });
    if (inkRect && inkRect[3] > inkRect[1]) {
      lineInkRects.push(inkRect);
    }
    currentChars = [];
    lastNonSpaceRect = null;
  };

  try {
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
      const originX = hasOrigin ? getDouble(oxPtr) : 0;
      const originYTop = hasOrigin ? pageHeight - getDouble(oyPtr) : 0;

      let looseRect: Rect | null = null;
      if (pdfium.FPDFText_GetLooseCharBox(textPageHandle, i, loosePtr)) {
        // FPDFText_GetLooseCharBox writes float32 values; snapping to 1e-4 pt removes
        // float32 ULP drift across translated copies so origin-pinned rasters stay identical.
        const snap = (v: number) => Math.round(v * 1e4) / 1e4;
        const l = snap(getFloat(loosePtr));
        const t = snap(getFloat(loosePtr + 4));
        const r = snap(getFloat(loosePtr + 8));
        const b = snap(getFloat(loosePtr + 12));
        if (r > l || t > b) {
          looseRect = pdfBoxToTopDown(l, b, r, t, pageHeight);
        }
      }

      let tightRect: Rect | null = null;
      if (pdfium.FPDFText_GetCharBox(textPageHandle, i, dL, dR, dB, dT)) {
        const l = getDouble(dL);
        const r = getDouble(dR);
        const b = getDouble(dB);
        const t = getDouble(dT);
        if (r > l && t > b) {
          tightRect = pdfBoxToTopDown(l, b, r, t, pageHeight);
        }
      }

      if (endIdx > i) {
        if (pdfium.FPDFText_GetLooseCharBox(textPageHandle, endIdx, loosePtr)) {
          const l = getFloat(loosePtr);
          const t = getFloat(loosePtr + 4);
          const r = getFloat(loosePtr + 8);
          const b = getFloat(loosePtr + 12);
          if (r > l || t > b) {
            const lowRect = pdfBoxToTopDown(l, b, r, t, pageHeight);
            looseRect = looseRect ? union(looseRect, lowRect) : lowRect;
          }
        }
        if (pdfium.FPDFText_GetCharBox(textPageHandle, endIdx, dL, dR, dB, dT)) {
          const l = getDouble(dL);
          const r = getDouble(dR);
          const b = getDouble(dB);
          const t = getDouble(dT);
          if (r > l && t > b) {
            const lowTight = pdfBoxToTopDown(l, b, r, t, pageHeight);
            tightRect = tightRect ? union(tightRect, lowTight) : lowTight;
          }
        }
      }

      const rect: Rect = looseRect ??
        tightRect ?? [
          originX,
          originYTop - fontSize * 0.8,
          originX + fontSize * 0.25,
          originYTop + fontSize * 0.2,
        ];

      const isSpace = /^\s+$/u.test(charText);
      const appearance = characterAppearance(
        docHandle,
        pageHandle,
        textPageHandle,
        i,
        charText,
        fontSize,
        shapeCache,
      );
      const charObj: Character = {
        text: charText,
        rect,
        origin: [originX, originYTop],
        appearance,
      };

      if (!isSpace && currentChars.length > 0) {
        const prev = currentChars[currentChars.length - 1]!;
        const refSize = Math.max(lineFontSize, fontSize, 4);
        const baselineDelta = Math.abs(originYTop - lineBaseY);
        const prevBox = lastNonSpaceRect ?? prev.char.rect;
        const verticalOverlap = Math.min(prevBox[3], rect[3]) - Math.max(prevBox[1], rect[1]);
        const minHeight = Math.max(1, Math.min(prevBox[3] - prevBox[1], rect[3] - rect[1]));
        const horizontalGap = rect[0] - prevBox[2];
        const wrappedBack = rect[0] < prevBox[0] - refSize * 0.5;
        const farVertical = baselineDelta > refSize * 0.65 && verticalOverlap < minHeight * 0.25;
        const columnGap = horizontalGap > Math.max(refSize * 1.8, 16);
        const afterSoftHyphen = prev.isSoftHyphen && (wrappedBack || farVertical || columnGap);

        if (
          farVertical ||
          columnGap ||
          (wrappedBack && baselineDelta > refSize * 0.25) ||
          afterSoftHyphen
        ) {
          flushLine();
        }
      }

      if (currentChars.length === 0 && !isSpace) {
        lineFontSize = fontSize;
        lineBaseY = originYTop;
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
            lineBaseY = originYTop;
          }
        }
      }

      if (isHyphen || u === 0x0002) {
        // Check if the next character starts a new line (PDFium omits \r\n after soft hyphen).
        if (i + 1 < count) {
          const nextU = pdfium.FPDFText_GetUnicode(textPageHandle, i + 1);
          if (nextU !== 0x0d && nextU !== 0x0a && nextU !== 0) {
            if (pdfium.FPDFText_GetCharOrigin(textPageHandle, i + 1, oxPtr, oyPtr)) {
              const nextOx = getDouble(oxPtr);
              const nextOyTop = pageHeight - getDouble(oyPtr);
              if (
                Math.abs(nextOyTop - originYTop) > fontSize * 0.4 ||
                nextOx < originX - fontSize * 0.5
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
    free(loosePtr);
    free(dL);
    free(dR);
    free(dB);
    free(dT);
    free(oxPtr);
    free(oyPtr);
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
    const sameBlock =
      prevBlock !== undefined &&
      prevLine !== undefined &&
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

export class PdfPage implements PdfPageAdapter {
  private columns?: boolean;
  private bands?: Span[];
  private inkRects: Rect[];
  private rulerLines?: Set<Line>;
  private closed = false;
  readonly docHandle: number;
  readonly pageHandle: number;
  readonly textPageHandle: number;
  bounds: Rect;
  blocks: TextBlock[] = [];
  lines: Line[] = [];
  words: Word[] = [];
  /** The boxes of the dark shapes and the images the page prints. */
  drawings: Rect[] = [];
  label: string;
  number: number;

  constructor(
    docHandle: number,
    number: number,
    label: string,
    shapeCache = new Map<string, string>(),
  ) {
    this.docHandle = docHandle;
    this.number = number;
    this.label = label;
    const pageHandle = pdfium.FPDF_LoadPage(docHandle, number);
    if (!pageHandle) {
      throw new Error(`Failed to load PDF page ${number}.`);
    }
    this.pageHandle = pageHandle;
    const width = pdfium.FPDF_GetPageWidthF(pageHandle);
    const height = pdfium.FPDF_GetPageHeightF(pageHandle);
    this.bounds = [0, 0, width, height];

    const textPageHandle = pdfium.FPDFText_LoadPage(pageHandle);
    if (!textPageHandle) {
      pdfium.FPDF_ClosePage(pageHandle);
      throw new Error(`Failed to load PDF text page ${number}.`);
    }
    this.textPageHandle = textPageHandle;

    this.drawings = collectDrawings(pageHandle, this.bounds, height);
    const extracted = extractTextLayout(docHandle, pageHandle, textPageHandle, height, shapeCache);
    this.blocks = extracted.blocks;
    this.lines = extracted.lines;
    this.words = extracted.words;
    this.inkRects = extracted.inkRects;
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
      const middle = this.bounds[0] + this.width / 2;
      const prose = this.lines.filter(
        (l) => l.text.trim().split(/\s+/).length >= 5 && l.rect[2] - l.rect[0] > this.width * 0.25,
      );
      const left = prose.filter((l) => l.rect[2] < middle);
      const right = prose.filter((l) => l.rect[0] > middle);
      this.columns =
        left.filter((a) =>
          right.some((b) => Math.min(a.rect[3], b.rect[3]) - Math.max(a.rect[1], b.rect[1]) > 3),
        ).length >= 3 && 2 * (left.length + right.length) > prose.length;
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
    const results: Rect[] = [];
    const needlePtr = allocUtf16(needle);
    const handle = pdfium.FPDFText_FindStart(this.textPageHandle, needlePtr, 0, 0);
    free(needlePtr);
    if (!handle) return results;

    const loosePtr = malloc(16);
    const snap = (v: number) => Math.round(v * 1e4) / 1e4;
    try {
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
          const l = snap(getFloat(loosePtr));
          const t = snap(getFloat(loosePtr + 4));
          const r = snap(getFloat(loosePtr + 8));
          const b = snap(getFloat(loosePtr + 12));
          if (r <= l && t <= b) continue;
          const rect = pdfBoxToTopDown(l, b, r, t, this.height);
          if (
            current &&
            Math.min(current[3], rect[3]) - Math.max(current[1], rect[1]) > 0 &&
            rect[0] >= current[0] - 4
          ) {
            current = union(current, rect);
          } else {
            if (current) results.push(current);
            current = rect;
          }
        }
        if (current) results.push(current);
      }
    } finally {
      free(loosePtr);
      pdfium.FPDFText_FindClose(handle);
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
      this.height,
      top,
      bottom,
      left,
      right,
    );
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    pdfium.FPDFText_ClosePage(this.textPageHandle);
    pdfium.FPDF_ClosePage(this.pageHandle);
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
  readonly hasPageLabels: boolean;
  outline: OutlineEntry[] = [];

  constructor(input: string | Uint8Array) {
    const bytes = typeof input === "string" ? NodeFS.readFileSync(input) : input;
    this.docBufPtr = allocBytes(bytes);
    const docHandle = pdfium.FPDF_LoadMemDocument(this.docBufPtr, bytes.byteLength, "");
    if (!docHandle) {
      free(this.docBufPtr);
      this.docBufPtr = 0;
      throw new Error("Failed to open PDF document with PDFium.");
    }
    this.docHandle = docHandle;
    this.hasPageLabels = this.length > 0 && pdfium.FPDF_GetPageLabel(docHandle, 0, 0, 0) > 0;
    this.loadNamedDests();
    this.loadOutline();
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
        if (getInt32(hasX)) {
          const val = getFloat(xPtr);
          if (Number.isFinite(val)) x = val;
        }
        if (getInt32(hasY)) {
          const val = getFloat(yPtr);
          if (Number.isFinite(val)) {
            const { height } = this.pageSize(page);
            y = height > 0 ? height - val : val;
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
      this.pages.set(
        number,
        new PdfPage(this.docHandle, number, this.pageLabel(number), this.shapeCache),
      );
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
