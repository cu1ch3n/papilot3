// @effect-diagnostics nodeBuiltinImport:off -- Uses node:crypto for deterministic glyph appearance hashes.
import * as NodeCrypto from "node:crypto";
import {
  FPDF_TEXTRENDERMODE_FILL_STROKE,
  FPDF_TEXTRENDERMODE_FILL_STROKE_CLIP,
  FPDF_TEXTRENDERMODE_STROKE,
  FPDF_TEXTRENDERMODE_STROKE_CLIP,
  free,
  getFloat,
  malloc,
  pdfium,
  readBitmapPixels,
  readPathSegments,
  readRgbaColor,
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

/**
 * Computes a translation-independent, font-name-independent fingerprint for a glyph
 * by hashing its normalized PDFium outline segments, falling back to a rendered bitmap
 * hash for symbolic fonts (such as CMEX10) whose outlines are not exposed via Unicode.
 */
export function glyphFingerprint(
  docHandle: number,
  pageHandle: number,
  textObjHandle: number,
  fontHandle: number,
  codePoint: number,
  renderMode: number,
  cache: Map<string, string>,
): string {
  const key = `${fontHandle}:${codePoint}:${renderMode}`;
  const cached = cache.get(key);
  if (cached !== undefined) return cached;

  let result = "empty";
  const glyphPath = fontHandle ? pdfium.FPDFFont_GetGlyphPath(fontHandle, codePoint, 32) : 0;
  if (glyphPath) {
    const segCount = pdfium.FPDFGlyphPath_CountGlyphSegments(glyphPath);
    if (segCount > 0) {
      const commands = readPathSegments(segCount, (i) =>
        pdfium.FPDFGlyphPath_GetGlyphPathSegment(glyphPath, i),
      );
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
      result = `path:${sha256(JSON.stringify(canonical))}`;
    }
  } else if (textObjHandle) {
    const bmp = pdfium.FPDFTextObj_GetRenderedBitmap(docHandle, pageHandle, textObjHandle, 2.0);
    if (bmp) {
      try {
        const raster = readBitmapPixels(bmp, 4);
        if (raster.pixels.byteLength > 0) {
          result = `bmp:${raster.width}x${raster.height}:${sha256(raster.pixels)}`;
        }
      } finally {
        pdfium.FPDFBitmap_Destroy(bmp);
      }
    }
  }

  cache.set(key, result);
  return result;
}

export function characterAppearance(
  docHandle: number,
  pageHandle: number,
  textPageHandle: number,
  charIndex: number,
  charText: string,
  fontSize: number,
  cache: Map<string, string>,
): string {
  const textObj = pdfium.FPDFText_GetTextObject(textPageHandle, charIndex);
  const font = textObj ? pdfium.FPDFTextObj_GetFont(textObj) : 0;
  const renderMode = textObj ? pdfium.FPDFTextObj_GetTextRenderMode(textObj) : 0;
  const codePoint = charText.codePointAt(0) ?? 0;

  const matPtr = malloc(24);
  let linear: [number, number, number, number] = [1, 0, 0, 1];
  try {
    if (pdfium.FPDFText_GetMatrix(textPageHandle, charIndex, matPtr)) {
      linear = [
        rounded(getFloat(matPtr)),
        rounded(getFloat(matPtr + 4)),
        rounded(getFloat(matPtr + 8)),
        rounded(getFloat(matPtr + 12)),
      ];
    }
  } finally {
    free(matPtr);
  }

  const fillColor = readRgbaColor((r, g, b, a) =>
    pdfium.FPDFText_GetFillColor(textPageHandle, charIndex, r, g, b, a),
  );
  const strokeColor = isStrokedTextMode(renderMode)
    ? readRgbaColor((r, g, b, a) =>
        pdfium.FPDFText_GetStrokeColor(textPageHandle, charIndex, r, g, b, a),
      )
    : null;
  const shape = glyphFingerprint(
    docHandle,
    pageHandle,
    textObj,
    font,
    codePoint,
    renderMode,
    cache,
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
