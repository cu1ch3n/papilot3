// @effect-diagnostics nodeBuiltinImport:off -- Uses node:crypto for deterministic glyph appearance hashes.
import * as NodeCrypto from "node:crypto";
import type { PdfMatrix, PdfPathCommand, PdfRaster, PdfRect } from "./pdfAdapter.ts";
import {
  FPDF_TEXTRENDERMODE_FILL_STROKE,
  FPDF_TEXTRENDERMODE_FILL_STROKE_CLIP,
  FPDF_TEXTRENDERMODE_STROKE,
  FPDF_TEXTRENDERMODE_STROKE_CLIP,
  type PageDisplayTransform,
  free,
  getDouble,
  getFloat,
  isolatePageObject,
  malloc,
  pdfRectToDisplay,
  pdfium,
  readPathSegments,
  readRgbaColor,
  renderPageRegion,
  snapToPageScale,
  transformRect,
} from "./pdfiumRuntime.ts";

const rounded = (n: number) => Math.round(n * 1000) / 1000;

function sha256(data: string | Uint8Array): string {
  return NodeCrypto.createHash("sha256").update(data).digest("hex");
}

function isStrokedTextMode(mode: number): boolean {
  return (
    mode === FPDF_TEXTRENDERMODE_STROKE ||
    mode === FPDF_TEXTRENDERMODE_FILL_STROKE ||
    mode === FPDF_TEXTRENDERMODE_STROKE_CLIP ||
    mode === FPDF_TEXTRENDERMODE_FILL_STROKE_CLIP
  );
}

function pathCommandsBounds(commands: ReadonlyArray<PdfPathCommand>): PdfRect | null {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const include = (x: number, y: number) => {
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  };
  for (const cmd of commands) {
    if (cmd.kind === "M" || cmd.kind === "L") {
      include(cmd.x, cmd.y);
    } else if (cmd.kind === "C") {
      include(cmd.x1, cmd.y1);
      include(cmd.x2, cmd.y2);
      include(cmd.x3, cmd.y3);
    }
  }
  return Number.isFinite(minX) ? [minX, minY, maxX, maxY] : null;
}

export function readCharTightPdfBox(textPageHandle: number, charIndex: number): PdfRect | null {
  const ptr = malloc(32);
  try {
    if (!pdfium.FPDFText_GetCharBox(textPageHandle, charIndex, ptr, ptr + 8, ptr + 16, ptr + 24)) {
      return null;
    }
    const l = getDouble(ptr);
    const r = getDouble(ptr + 8);
    const b = getDouble(ptr + 16);
    const t = getDouble(ptr + 24);
    if (!(r > l && t > b)) return null;
    return [l, b, r, t];
  } finally {
    free(ptr);
  }
}

export function readCharLoosePdfBox(
  textPageHandle: number,
  charIndex: number,
  pageExtent: number,
): PdfRect | null {
  const ptr = malloc(16);
  try {
    if (!pdfium.FPDFText_GetLooseCharBox(textPageHandle, charIndex, ptr)) {
      return null;
    }
    const l = snapToPageScale(getFloat(ptr), pageExtent);
    const t = snapToPageScale(getFloat(ptr + 4), pageExtent);
    const r = snapToPageScale(getFloat(ptr + 8), pageExtent);
    const b = snapToPageScale(getFloat(ptr + 12), pageExtent);
    if (!(r > l || t > b)) return null;
    return [Math.min(l, r), Math.min(b, t), Math.max(l, r), Math.max(b, t)];
  } finally {
    free(ptr);
  }
}

/**
 * Returns the normalized outline commands from `FPDFFont_GetGlyphPath` only when
 * PDFium's reverse Unicode-to-charcode lookup is unambiguous and matches the character's
 * actual rendered bounding box. Returns `null` when a `/ToUnicode` collision, encoding
 * mismatch, or symbolic font requires per-glyph isolated rasterization instead.
 */
export function resolveTrustedGlyphCommands(
  textPageHandle: number,
  charIndex: number,
  fontHandle: number,
  codePoint: number,
  fontSize: number,
  linear: readonly [number, number, number, number],
  originPdf: readonly [number, number] | null,
  ambiguousUnicodes: ReadonlySet<number>,
  allUnicodesAmbiguous = false,
): PdfPathCommand[] | null {
  if (!fontHandle || codePoint <= 0) return null;
  if (allUnicodesAmbiguous || ambiguousUnicodes.has(codePoint)) return null;
  if (pdfium.FPDFText_HasUnicodeMapError(textPageHandle, charIndex) !== 0) return null;

  const glyphPath = pdfium.FPDFFont_GetGlyphPath(fontHandle, codePoint, 32);
  if (!glyphPath) return null;
  const segCount = pdfium.FPDFGlyphPath_CountGlyphSegments(glyphPath);
  if (segCount <= 0) return null;

  const commands = readPathSegments(segCount, (i) =>
    pdfium.FPDFGlyphPath_GetGlyphPathSegment(glyphPath, i),
  );
  if (commands.length === 0) return null;

  // Cross-check the returned outline bbox against the character's actual rendered bbox
  // so non-ToUnicode encoding collisions or font-subset mismatches cannot slip through.
  if (originPdf) {
    const tightBox = readCharTightPdfBox(textPageHandle, charIndex);
    const glyphBounds = pathCommandsBounds(commands);
    if (tightBox && glyphBounds) {
      const glyphToPdf: PdfMatrix = [
        fontSize * linear[0],
        fontSize * linear[1],
        fontSize * linear[2],
        fontSize * linear[3],
        originPdf[0],
        originPdf[1],
      ];
      const expected = transformRect(glyphBounds, glyphToPdf);
      const tol = Math.max(0.5, fontSize * 0.08);
      if (
        Math.abs(expected[0] - tightBox[0]) > tol ||
        Math.abs(expected[1] - tightBox[1]) > tol ||
        Math.abs(expected[2] - tightBox[2]) > tol ||
        Math.abs(expected[3] - tightBox[3]) > tol
      ) {
        return null;
      }
    }
  }

  return commands;
}

export function renderIsolatedGlyphBitmap(
  pageHandle: number,
  textObjHandle: number,
  tightDisplayRect: PdfRect,
  scale = 2,
): PdfRaster {
  if (
    !textObjHandle ||
    tightDisplayRect[2] <= tightDisplayRect[0] ||
    tightDisplayRect[3] <= tightDisplayRect[1]
  ) {
    return { width: 0, height: 0, channels: 4, stride: 0, pixels: new Uint8Array(0) };
  }
  return isolatePageObject(pageHandle, textObjHandle, () =>
    renderPageRegion(pageHandle, tightDisplayRect, { scale, alpha: true, origin: true, flags: 0 }),
  );
}

/**
 * Computes a translation-independent, font-name-independent fingerprint for a single glyph
 * by hashing its verified outline segments, or falling back to an isolated per-glyph
 * tight-box bitmap hash when `/ToUnicode` collides or outlines are unavailable.
 */
export function glyphFingerprint(
  pageHandle: number,
  textPageHandle: number,
  displayTransform: PageDisplayTransform,
  charIndex: number,
  textObjHandle: number,
  fontHandle: number,
  codePoint: number,
  fontSize: number,
  linear: readonly [number, number, number, number],
  originPdf: readonly [number, number] | null,
  renderMode: number,
  ambiguousUnicodes: ReadonlySet<number>,
  cache: Map<string, string>,
  allUnicodesAmbiguous = false,
): string {
  const canUseCache =
    fontHandle !== 0 &&
    !allUnicodesAmbiguous &&
    !ambiguousUnicodes.has(codePoint) &&
    pdfium.FPDFText_HasUnicodeMapError(textPageHandle, charIndex) === 0;
  const cacheKey = `${fontHandle}:${codePoint}:${renderMode}`;

  const commands = resolveTrustedGlyphCommands(
    textPageHandle,
    charIndex,
    fontHandle,
    codePoint,
    fontSize,
    linear,
    originPdf,
    ambiguousUnicodes,
    allUnicodesAmbiguous,
  );
  if (commands) {
    if (canUseCache) {
      const cached = cache.get(cacheKey);
      if (cached !== undefined) return cached;
    }
    const canonical = commands.map((cmd) => {
      if (cmd.kind === "Z") return "Z";
      if (cmd.kind === "C") {
        return [
          "C",
          Math.round(cmd.x1 * 1000),
          Math.round(cmd.y1 * 1000),
          Math.round(cmd.x2 * 1000),
          Math.round(cmd.y2 * 1000),
          Math.round(cmd.x3 * 1000),
          Math.round(cmd.y3 * 1000),
        ];
      }
      return [cmd.kind, Math.round(cmd.x * 1000), Math.round(cmd.y * 1000)];
    });
    const result = `path:${sha256(JSON.stringify(canonical))}`;
    if (canUseCache) cache.set(cacheKey, result);
    return result;
  }

  // Fallback: fingerprint this individual character's isolated tight-box raster,
  // never the whole text object and never cached under a colliding Unicode key.
  if (textObjHandle) {
    const pageExtent = Math.max(displayTransform.width, displayTransform.height);
    const pdfBox =
      readCharTightPdfBox(textPageHandle, charIndex) ??
      readCharLoosePdfBox(textPageHandle, charIndex, pageExtent);
    if (pdfBox) {
      const displayRect = pdfRectToDisplay(
        pdfBox[0],
        pdfBox[1],
        pdfBox[2],
        pdfBox[3],
        displayTransform,
      );
      const snapped: PdfRect = [
        snapToPageScale(displayRect[0], pageExtent),
        snapToPageScale(displayRect[1], pageExtent),
        snapToPageScale(displayRect[2], pageExtent),
        snapToPageScale(displayRect[3], pageExtent),
      ];
      const raster = renderIsolatedGlyphBitmap(pageHandle, textObjHandle, snapped, 2);
      if (raster.pixels.byteLength > 0) {
        return `bmp:${raster.width}x${raster.height}:${sha256(raster.pixels)}`;
      }
    }
  }

  return "empty";
}

export function characterAppearance(
  pageHandle: number,
  textPageHandle: number,
  displayTransform: PageDisplayTransform,
  charIndex: number,
  charText: string,
  fontSize: number,
  ambiguousUnicodes: ReadonlySet<number>,
  cache: Map<string, string>,
  allUnicodesAmbiguous = false,
): string {
  const textObj = pdfium.FPDFText_GetTextObject(textPageHandle, charIndex);
  const font = textObj ? pdfium.FPDFTextObj_GetFont(textObj) : 0;
  const renderMode = textObj ? pdfium.FPDFTextObj_GetTextRenderMode(textObj) : 0;
  const codePoint = charText.codePointAt(0) ?? 0;

  let matPtr = 0;
  let originPtr = 0;
  let rawLinear: [number, number, number, number] = [1, 0, 0, 1];
  let originPdf: [number, number] | null = null;
  try {
    matPtr = malloc(24);
    originPtr = malloc(16);
    if (pdfium.FPDFText_GetMatrix(textPageHandle, charIndex, matPtr)) {
      rawLinear = [
        getFloat(matPtr),
        getFloat(matPtr + 4),
        getFloat(matPtr + 8),
        getFloat(matPtr + 12),
      ];
    }
    if (pdfium.FPDFText_GetCharOrigin(textPageHandle, charIndex, originPtr, originPtr + 8)) {
      originPdf = [getDouble(originPtr), getDouble(originPtr + 8)];
    }
  } finally {
    if (originPtr) free(originPtr);
    if (matPtr) free(matPtr);
  }

  const linear: [number, number, number, number] = [
    rounded(rawLinear[0]),
    rounded(rawLinear[1]),
    rounded(rawLinear[2]),
    rounded(rawLinear[3]),
  ];

  const fillColor = readRgbaColor((r, g, b, a) =>
    pdfium.FPDFText_GetFillColor(textPageHandle, charIndex, r, g, b, a),
  );
  const strokeColor = isStrokedTextMode(renderMode)
    ? readRgbaColor((r, g, b, a) =>
        pdfium.FPDFText_GetStrokeColor(textPageHandle, charIndex, r, g, b, a),
      )
    : null;
  const shape = glyphFingerprint(
    pageHandle,
    textPageHandle,
    displayTransform,
    charIndex,
    textObj,
    font,
    codePoint,
    fontSize,
    rawLinear,
    originPdf,
    renderMode,
    ambiguousUnicodes,
    cache,
    allUnicodesAmbiguous,
  );

  return JSON.stringify([
    charText.normalize("NFC"),
    shape,
    renderMode,
    rounded(fontSize),
    linear,
    fillColor,
    strokeColor,
  ]);
}
