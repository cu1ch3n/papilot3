import { encodePng } from "./png.ts";
import type { PdfMatrix, PdfPathCommand, PdfRect } from "./pdfAdapter.ts";
import {
  FPDF_FILLMODE_ALTERNATE,
  FPDF_FILLMODE_NONE,
  FPDF_PAGEOBJ_FORM,
  FPDF_PAGEOBJ_IMAGE,
  FPDF_PAGEOBJ_PATH,
  FPDF_PAGEOBJ_SHADING,
  FPDF_PAGEOBJ_TEXT,
  FPDF_TEXTRENDERMODE_CLIP,
  FPDF_TEXTRENDERMODE_FILL_STROKE,
  FPDF_TEXTRENDERMODE_FILL_STROKE_CLIP,
  FPDF_TEXTRENDERMODE_INVISIBLE,
  FPDF_TEXTRENDERMODE_STROKE,
  FPDF_TEXTRENDERMODE_STROKE_CLIP,
  applyMatrix,
  concatMatrix,
  free,
  getDouble,
  getFloat,
  getInt32,
  malloc,
  pdfBoxToTopDown,
  pdfium,
  readBitmapPixels,
  readPageObjectBoundsPdf,
  readPageObjectMatrix,
  readPathSegments,
  readRgbaColor,
  renderPageRegion,
  transformRect,
} from "./pdfiumRuntime.ts";

const IDENTITY: PdfMatrix = [1, 0, 0, 1, 0, 0];

function fmt(n: number): string {
  if (Math.abs(n) < 1e-6) return "0";
  const rounded = Math.round(n * 1000) / 1000;
  return String(rounded);
}

function rgbaToSvg(rgba: readonly [number, number, number, number]): {
  readonly color: string;
  readonly opacity: number;
} {
  const hex =
    "#" +
    rgba[0].toString(16).padStart(2, "0") +
    rgba[1].toString(16).padStart(2, "0") +
    rgba[2].toString(16).padStart(2, "0");
  return { color: hex, opacity: Math.round((rgba[3] / 255) * 1000) / 1000 };
}

function lineCapName(cap: number): string {
  return cap === 1 ? "round" : cap === 2 ? "square" : "butt";
}

function lineJoinName(join: number): string {
  return join === 1 ? "round" : join === 2 ? "bevel" : "miter";
}

function commandsToRawSvgD(commands: ReadonlyArray<PdfPathCommand>): string {
  const parts: string[] = [];
  for (const cmd of commands) {
    if (cmd.kind === "M") parts.push(`M${fmt(cmd.x)} ${fmt(cmd.y)}`);
    else if (cmd.kind === "L") parts.push(`L${fmt(cmd.x)} ${fmt(cmd.y)}`);
    else if (cmd.kind === "C") {
      parts.push(
        `C${fmt(cmd.x1)} ${fmt(cmd.y1)} ${fmt(cmd.x2)} ${fmt(cmd.y2)} ${fmt(cmd.x3)} ${fmt(cmd.y3)}`,
      );
    } else parts.push("Z");
  }
  return parts.join(" ");
}

function commandsToViewportSvgD(
  commands: ReadonlyArray<PdfPathCommand>,
  pdfMatrix: PdfMatrix,
  pageHeight: number,
  left: number,
  top: number,
): string {
  const mapPoint = (x: number, y: number): [number, number] => {
    const [px, py] = applyMatrix(x, y, pdfMatrix);
    return [px - left, pageHeight - py - top];
  };
  const parts: string[] = [];
  for (const cmd of commands) {
    if (cmd.kind === "M") {
      const [x, y] = mapPoint(cmd.x, cmd.y);
      parts.push(`M${fmt(x)} ${fmt(y)}`);
    } else if (cmd.kind === "L") {
      const [x, y] = mapPoint(cmd.x, cmd.y);
      parts.push(`L${fmt(x)} ${fmt(y)}`);
    } else if (cmd.kind === "C") {
      const [x1, y1] = mapPoint(cmd.x1, cmd.y1);
      const [x2, y2] = mapPoint(cmd.x2, cmd.y2);
      const [x3, y3] = mapPoint(cmd.x3, cmd.y3);
      parts.push(`C${fmt(x1)} ${fmt(y1)} ${fmt(x2)} ${fmt(y2)} ${fmt(x3)} ${fmt(y3)}`);
    } else {
      parts.push("Z");
    }
  }
  return parts.join(" ");
}

function intersectsRect(a: PdfRect, b: PdfRect): boolean {
  return a[0] < b[2] && a[2] > b[0] && a[1] < b[3] && a[3] > b[1];
}

function intersectRect(a: PdfRect, b: PdfRect): PdfRect {
  return [Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.min(a[2], b[2]), Math.min(a[3], b[3])];
}

interface TextCharEntry {
  readonly index: number;
  readonly codePoint: number;
}

function indexTextObjects(textPageHandle: number): Map<number, TextCharEntry[]> {
  const map = new Map<number, TextCharEntry[]>();
  const count = pdfium.FPDFText_CountChars(textPageHandle);
  for (let i = 0; i < count; i++) {
    const u = pdfium.FPDFText_GetUnicode(textPageHandle, i);
    if (u <= 0) continue;
    let codePoint = u;
    const charIndex = i;
    if (u >= 0xd800 && u <= 0xdbff && i + 1 < count) {
      const low = pdfium.FPDFText_GetUnicode(textPageHandle, i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        codePoint = 0x10000 + ((u - 0xd800) << 10) + (low - 0xdc00);
        i += 1;
      }
    }
    const obj = pdfium.FPDFText_GetTextObject(textPageHandle, charIndex);
    if (!obj) continue;
    let list = map.get(obj);
    if (!list) {
      list = [];
      map.set(obj, list);
    }
    list.push({ index: charIndex, codePoint });
  }
  return map;
}

function encodeRasterDataUri(
  pixels: Uint8Array,
  width: number,
  height: number,
  channels: 1 | 3 | 4,
): string {
  const png = encodePng(pixels, width, height, channels);
  return `data:image/png;base64,${Buffer.from(png).toString("base64")}`;
}

export function renderPageSvg(
  docHandle: number,
  pageHandle: number,
  textPageHandle: number,
  pageHeight: number,
  top: number,
  bottom: number,
  left: number,
  right: number,
): string {
  const viewWidth = Math.max(0, right - left);
  const viewHeight = Math.max(0, bottom - top);
  const viewRect: PdfRect = [left, top, right, bottom];

  const defs: string[] = [];
  const body: string[] = [];
  const glyphDefIds = new Map<string, string | null>();
  const clipDefIds = new Map<string, string>();
  let glyphSeq = 0;
  let clipSeq = 0;

  const textCharsByObj = indexTextObjects(textPageHandle);
  const topLevelObjects: number[] = [];
  const topCount = pdfium.FPDFPage_CountObjects(pageHandle);
  for (let i = 0; i < topCount; i++) {
    topLevelObjects.push(pdfium.FPDFPage_GetObject(pageHandle, i));
  }

  const getOrCreateGlyphDef = (fontHandle: number, codePoint: number): string | null => {
    const key = `${fontHandle}:${codePoint}`;
    if (glyphDefIds.has(key)) return glyphDefIds.get(key)!;
    const gp = fontHandle ? pdfium.FPDFFont_GetGlyphPath(fontHandle, codePoint, 32) : 0;
    if (!gp) {
      glyphDefIds.set(key, null);
      return null;
    }
    const segCount = pdfium.FPDFGlyphPath_CountGlyphSegments(gp);
    if (segCount <= 0) {
      glyphDefIds.set(key, null);
      return null;
    }
    const commands = readPathSegments(segCount, (i) =>
      pdfium.FPDFGlyphPath_GetGlyphPathSegment(gp, i),
    );
    const d = commandsToRawSvgD(commands);
    if (!d) {
      glyphDefIds.set(key, null);
      return null;
    }
    const id = `g${++glyphSeq}`;
    defs.push(`<path id="${id}" d="${d}"/>`);
    glyphDefIds.set(key, id);
    return id;
  };

  const getClipAttr = (objHandle: number, parentMatrix: PdfMatrix): string => {
    const clip = pdfium.FPDFPageObj_GetClipPath(objHandle);
    if (!clip) return "";
    const pathCount = pdfium.FPDFClipPath_CountPaths(clip);
    if (pathCount <= 0) return "";
    const pathParts: string[] = [];
    for (let p = 0; p < pathCount; p++) {
      const segCount = pdfium.FPDFClipPath_CountPathSegments(clip, p);
      if (segCount <= 0) continue;
      const commands = readPathSegments(segCount, (s) =>
        pdfium.FPDFClipPath_GetPathSegment(clip, p, s),
      );
      const d = commandsToViewportSvgD(commands, parentMatrix, pageHeight, left, top);
      if (d) pathParts.push(d);
    }
    if (pathParts.length === 0) return "";
    const key = pathParts.join("|");
    let id = clipDefIds.get(key);
    if (!id) {
      id = `c${++clipSeq}`;
      defs.push(
        `<clipPath id="${id}">${pathParts.map((d) => `<path d="${d}"/>`).join("")}</clipPath>`,
      );
      clipDefIds.set(key, id);
    }
    return ` clip-path="url(#${id})"`;
  };

  const rasterFallbackForTopObject = (topObj: number, clipRect: PdfRect): void => {
    const region = intersectRect(clipRect, viewRect);
    if (region[2] <= region[0] || region[3] <= region[1]) return;
    for (const other of topLevelObjects) {
      if (other !== topObj) pdfium.FPDFPageObj_SetIsActive(other, false);
    }
    try {
      const raster = renderPageRegion(pageHandle, region, { scale: 2, alpha: true, origin: true });
      if (raster.width <= 0 || raster.height <= 0) return;
      const href = encodeRasterDataUri(raster.pixels, raster.width, raster.height, 4);
      body.push(
        `<image href="${href}" x="${fmt(region[0] - left)}" y="${fmt(region[1] - top)}" width="${fmt(region[2] - region[0])}" height="${fmt(region[3] - region[1])}" preserveAspectRatio="none"/>`,
      );
    } finally {
      for (const other of topLevelObjects) {
        if (other !== topObj) pdfium.FPDFPageObj_SetIsActive(other, true);
      }
    }
  };

  const emitStrokeAttrs = (objHandle: number, scaleFactor: number): string => {
    const strokeRgba = readRgbaColor((r, g, b, a) =>
      pdfium.FPDFPageObj_GetStrokeColor(objHandle, r, g, b, a),
    );
    if (!strokeRgba) return "";
    const { color, opacity } = rgbaToSvg(strokeRgba);
    const widthPtr = malloc(4);
    let strokeWidth = 1;
    try {
      if (pdfium.FPDFPageObj_GetStrokeWidth(objHandle, widthPtr)) {
        strokeWidth = getFloat(widthPtr);
      }
    } finally {
      free(widthPtr);
    }
    const cap = lineCapName(pdfium.FPDFPageObj_GetLineCap(objHandle));
    const join = lineJoinName(pdfium.FPDFPageObj_GetLineJoin(objHandle));
    const effectiveWidth = strokeWidth * scaleFactor;
    const attrs = [
      `stroke="${color}"`,
      opacity < 1 ? `stroke-opacity="${fmt(opacity)}"` : "",
      `stroke-width="${fmt(effectiveWidth)}"`,
      cap !== "butt" ? `stroke-linecap="${cap}"` : "",
      join !== "miter" ? `stroke-linejoin="${join}"` : "",
    ];
    const dashCount = pdfium.FPDFPageObj_GetDashCount(objHandle);
    if (dashCount > 0) {
      const dashPtr = malloc(dashCount * 4);
      const phasePtr = malloc(4);
      try {
        if (pdfium.FPDFPageObj_GetDashArray(objHandle, dashPtr, dashCount)) {
          const dashes: string[] = [];
          for (let d = 0; d < dashCount; d++) {
            dashes.push(fmt(getFloat(dashPtr + d * 4) * scaleFactor));
          }
          attrs.push(`stroke-dasharray="${dashes.join(" ")}"`);
        }
        if (pdfium.FPDFPageObj_GetDashPhase(objHandle, phasePtr)) {
          const phase = getFloat(phasePtr) * scaleFactor;
          if (phase !== 0) attrs.push(`stroke-dashoffset="${fmt(phase)}"`);
        }
      } finally {
        free(dashPtr);
        free(phasePtr);
      }
    }
    return attrs.filter(Boolean).join(" ");
  };

  const emitTextObject = (objHandle: number, parentMatrix: PdfMatrix): void => {
    const renderMode = pdfium.FPDFTextObj_GetTextRenderMode(objHandle);
    if (renderMode === FPDF_TEXTRENDERMODE_INVISIBLE || renderMode === FPDF_TEXTRENDERMODE_CLIP) {
      return;
    }
    const chars = textCharsByObj.get(objHandle);
    if (!chars || chars.length === 0) return;

    const font = pdfium.FPDFTextObj_GetFont(objHandle);
    const clipAttr = getClipAttr(objHandle, parentMatrix);
    const hasFill =
      renderMode !== FPDF_TEXTRENDERMODE_STROKE && renderMode !== FPDF_TEXTRENDERMODE_STROKE_CLIP;
    const hasStroke =
      renderMode === FPDF_TEXTRENDERMODE_STROKE ||
      renderMode === FPDF_TEXTRENDERMODE_FILL_STROKE ||
      renderMode === FPDF_TEXTRENDERMODE_STROKE_CLIP ||
      renderMode === FPDF_TEXTRENDERMODE_FILL_STROKE_CLIP;

    const oxPtr = malloc(8);
    const oyPtr = malloc(8);
    const matPtr = malloc(24);
    let needBitmapFallback = false;
    try {
      for (const entry of chars) {
        if (entry.codePoint <= 0x20) continue;
        const glyphId = getOrCreateGlyphDef(font, entry.codePoint);
        if (!glyphId) {
          needBitmapFallback = true;
          continue;
        }
        const fontSize = pdfium.FPDFText_GetFontSize(textPageHandle, entry.index);
        if (!pdfium.FPDFText_GetCharOrigin(textPageHandle, entry.index, oxPtr, oyPtr)) continue;
        const ox = getDouble(oxPtr);
        const oy = getDouble(oyPtr);
        let tm: PdfMatrix = [1, 0, 0, 1, ox, oy];
        if (pdfium.FPDFText_GetMatrix(textPageHandle, entry.index, matPtr)) {
          tm = [
            getFloat(matPtr),
            getFloat(matPtr + 4),
            getFloat(matPtr + 8),
            getFloat(matPtr + 12),
            ox,
            oy,
          ];
        }
        const a = fontSize * tm[0];
        const b = -fontSize * tm[1];
        const c = fontSize * tm[2];
        const d = -fontSize * tm[3];
        const e = ox - left;
        const f = pageHeight - oy - top;

        const attrs: string[] = [
          `href="#${glyphId}"`,
          `transform="matrix(${fmt(a)} ${fmt(b)} ${fmt(c)} ${fmt(d)} ${fmt(e)} ${fmt(f)})"`,
        ];
        if (hasFill) {
          const fillRgba = readRgbaColor((r, g, bVal, alpha) =>
            pdfium.FPDFText_GetFillColor(textPageHandle, entry.index, r, g, bVal, alpha),
          ) ?? [0, 0, 0, 255];
          const { color, opacity } = rgbaToSvg(fillRgba);
          attrs.push(`fill="${color}"`);
          if (opacity < 1) attrs.push(`fill-opacity="${fmt(opacity)}"`);
        } else {
          attrs.push('fill="none"');
        }
        if (hasStroke) {
          const strokeRgba = readRgbaColor((r, g, bVal, alpha) =>
            pdfium.FPDFText_GetStrokeColor(textPageHandle, entry.index, r, g, bVal, alpha),
          );
          if (strokeRgba) {
            const { color, opacity } = rgbaToSvg(strokeRgba);
            attrs.push(`stroke="${color}"`);
            if (opacity < 1) attrs.push(`stroke-opacity="${fmt(opacity)}"`);
            attrs.push('stroke-width="0.04"');
          }
        }
        body.push(`<use ${attrs.join(" ")}${clipAttr}/>`);
      }
    } finally {
      free(oxPtr);
      free(oyPtr);
      free(matPtr);
    }

    if (needBitmapFallback) {
      const pdfBounds = readPageObjectBoundsPdf(objHandle);
      const bmp = pdfium.FPDFTextObj_GetRenderedBitmap(docHandle, pageHandle, objHandle, 2.0);
      if (bmp && pdfBounds) {
        try {
          const raster = readBitmapPixels(bmp, 4);
          if (raster.width > 0 && raster.height > 0) {
            const box = transformRect(pdfBounds, parentMatrix);
            const rect = pdfBoxToTopDown(box[0], box[1], box[2], box[3], pageHeight);
            const href = encodeRasterDataUri(raster.pixels, raster.width, raster.height, 4);
            body.push(
              `<image href="${href}" x="${fmt(rect[0] - left)}" y="${fmt(rect[1] - top)}" width="${fmt(rect[2] - rect[0])}" height="${fmt(rect[3] - rect[1])}" preserveAspectRatio="none"${clipAttr}/>`,
            );
          }
        } finally {
          pdfium.FPDFBitmap_Destroy(bmp);
        }
      }
    }
  };

  const emitPathObject = (objHandle: number, parentMatrix: PdfMatrix): void => {
    const fillModePtr = malloc(4);
    const strokePtr = malloc(4);
    let fillMode = FPDF_FILLMODE_NONE;
    let stroked = false;
    try {
      if (pdfium.FPDFPath_GetDrawMode(objHandle, fillModePtr, strokePtr)) {
        fillMode = getInt32(fillModePtr);
        stroked = getInt32(strokePtr) !== 0;
      }
    } finally {
      free(fillModePtr);
      free(strokePtr);
    }
    if (fillMode === FPDF_FILLMODE_NONE && !stroked) return;

    const segCount = pdfium.FPDFPath_CountSegments(objHandle);
    if (segCount <= 0) return;
    const objMatrix = readPageObjectMatrix(objHandle);
    const fullMatrix = concatMatrix(objMatrix, parentMatrix);
    const commands = readPathSegments(segCount, (s) =>
      pdfium.FPDFPath_GetPathSegment(objHandle, s),
    );
    const d = commandsToViewportSvgD(commands, fullMatrix, pageHeight, left, top);
    if (!d) return;

    const attrs: string[] = [`d="${d}"`];
    if (fillMode !== FPDF_FILLMODE_NONE) {
      const fillRgba = readRgbaColor((r, g, b, a) =>
        pdfium.FPDFPageObj_GetFillColor(objHandle, r, g, b, a),
      ) ?? [0, 0, 0, 255];
      const { color, opacity } = rgbaToSvg(fillRgba);
      attrs.push(`fill="${color}"`);
      if (opacity < 1) attrs.push(`fill-opacity="${fmt(opacity)}"`);
      if (fillMode === FPDF_FILLMODE_ALTERNATE) attrs.push('fill-rule="evenodd"');
    } else {
      attrs.push('fill="none"');
    }
    if (stroked) {
      const scaleFactor = Math.hypot(fullMatrix[0], fullMatrix[1]) || 1;
      const strokeAttr = emitStrokeAttrs(objHandle, scaleFactor);
      if (strokeAttr) attrs.push(strokeAttr);
    }
    const clipAttr = getClipAttr(objHandle, parentMatrix);
    body.push(`<path ${attrs.join(" ")}${clipAttr}/>`);
  };

  const emitImageObject = (objHandle: number, parentMatrix: PdfMatrix): void => {
    const pdfBounds = readPageObjectBoundsPdf(objHandle);
    if (!pdfBounds) return;
    const box = transformRect(pdfBounds, parentMatrix);
    const rect = pdfBoxToTopDown(box[0], box[1], box[2], box[3], pageHeight);
    if (!intersectsRect(rect, viewRect)) return;

    let bmp = pdfium.FPDFImageObj_GetRenderedBitmap(docHandle, pageHandle, objHandle);
    if (!bmp) bmp = pdfium.FPDFImageObj_GetBitmap(objHandle);
    if (!bmp) return;
    try {
      const raster = readBitmapPixels(bmp, 4);
      if (raster.width <= 0 || raster.height <= 0) return;
      const href = encodeRasterDataUri(raster.pixels, raster.width, raster.height, 4);
      const clipAttr = getClipAttr(objHandle, parentMatrix);
      body.push(
        `<image href="${href}" x="${fmt(rect[0] - left)}" y="${fmt(rect[1] - top)}" width="${fmt(rect[2] - rect[0])}" height="${fmt(rect[3] - rect[1])}" preserveAspectRatio="none"${clipAttr}/>`,
      );
    } finally {
      pdfium.FPDFBitmap_Destroy(bmp);
    }
  };

  const walkObject = (objHandle: number, parentMatrix: PdfMatrix, topObj: number): void => {
    const type = pdfium.FPDFPageObj_GetType(objHandle);
    const pdfBounds = readPageObjectBoundsPdf(objHandle);
    let topDownRect: PdfRect = viewRect;
    if (pdfBounds) {
      const box = transformRect(pdfBounds, parentMatrix);
      topDownRect = pdfBoxToTopDown(box[0], box[1], box[2], box[3], pageHeight);
      if (type !== FPDF_PAGEOBJ_SHADING && !intersectsRect(topDownRect, viewRect)) return;
    }

    if (type === FPDF_PAGEOBJ_TEXT) {
      emitTextObject(objHandle, parentMatrix);
    } else if (type === FPDF_PAGEOBJ_PATH) {
      emitPathObject(objHandle, parentMatrix);
    } else if (type === FPDF_PAGEOBJ_IMAGE) {
      emitImageObject(objHandle, parentMatrix);
    } else if (type === FPDF_PAGEOBJ_SHADING) {
      rasterFallbackForTopObject(topObj, topDownRect);
    } else if (type === FPDF_PAGEOBJ_FORM) {
      const formMatrix = concatMatrix(readPageObjectMatrix(objHandle), parentMatrix);
      const formClip = getClipAttr(objHandle, parentMatrix);
      if (formClip) body.push(`<g${formClip}>`);
      const count = pdfium.FPDFFormObj_CountObjects(objHandle);
      for (let i = 0; i < count; i++) {
        walkObject(pdfium.FPDFFormObj_GetObject(objHandle, i), formMatrix, topObj);
      }
      if (formClip) body.push("</g>");
    }
  };

  for (const topObj of topLevelObjects) {
    walkObject(topObj, IDENTITY, topObj);
  }

  const defsMarkup = defs.length > 0 ? `<defs>${defs.join("")}</defs>` : "";
  return `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" version="1.1" width="${viewWidth}" height="${viewHeight}" viewBox="0 0 ${viewWidth} ${viewHeight}">${defsMarkup}${body.join("")}</svg>`;
}
