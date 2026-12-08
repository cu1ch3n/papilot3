import {
  readCharLoosePdfBox,
  readCharTightPdfBox,
  renderIsolatedGlyphBitmap,
  resolveTrustedGlyphCommands,
} from "./glyphs.ts";
import { encodePng } from "./png.ts";
import type { PdfMatrix, PdfPathCommand, PdfRect } from "./pdfAdapter.ts";
import {
  FPDF_ANNOT,
  FPDF_ANNOT_FLAG_HIDDEN,
  FPDF_ANNOT_FLAG_NOVIEW,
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
  type PageDisplayTransform,
  applyMatrix,
  concatMatrix,
  free,
  getDouble,
  getFloat,
  getInt32,
  malloc,
  pdfRectToDisplay,
  pdfium,
  readBitmapPixels,
  readPageObjectBoundsPdf,
  readPageObjectMatrix,
  readPathSegments,
  readRgbaColor,
  renderPageRegion,
  transformRect,
  withInactiveObjects,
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
  pdfToViewport: PdfMatrix,
): string {
  const toViewport = concatMatrix(pdfMatrix, pdfToViewport);
  const parts: string[] = [];
  for (const cmd of commands) {
    if (cmd.kind === "M") {
      const [x, y] = applyMatrix(cmd.x, cmd.y, toViewport);
      parts.push(`M${fmt(x)} ${fmt(y)}`);
    } else if (cmd.kind === "L") {
      const [x, y] = applyMatrix(cmd.x, cmd.y, toViewport);
      parts.push(`L${fmt(x)} ${fmt(y)}`);
    } else if (cmd.kind === "C") {
      const [x1, y1] = applyMatrix(cmd.x1, cmd.y1, toViewport);
      const [x2, y2] = applyMatrix(cmd.x2, cmd.y2, toViewport);
      const [x3, y3] = applyMatrix(cmd.x3, cmd.y3, toViewport);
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

function unionRect(a: PdfRect, b: PdfRect): PdfRect {
  return [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])];
}

function wrapWithClips(clipIds: ReadonlyArray<string>, content: string): string {
  let out = content;
  for (let i = clipIds.length - 1; i >= 0; i--) {
    out = `<g clip-path="url(#${clipIds[i]})">${out}</g>`;
  }
  return out;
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

function hasVisibleAlpha(pixels: Uint8Array): boolean {
  for (let i = 3; i < pixels.length; i += 4) {
    if (pixels[i]! > 0) return true;
  }
  return false;
}

function coalesceRects(rects: ReadonlyArray<PdfRect>): PdfRect[] {
  const result: PdfRect[] = [];
  for (const item of rects) {
    let rect: PdfRect = [...item];
    let merged = true;
    while (merged) {
      merged = false;
      for (let i = result.length - 1; i >= 0; i--) {
        if (intersectsRect(result[i]!, rect)) {
          rect = unionRect(rect, result[i]!);
          result.splice(i, 1);
          merged = true;
        }
      }
    }
    result.push(rect);
  }
  return result;
}

export function renderPageSvg(
  docHandle: number,
  pageHandle: number,
  textPageHandle: number,
  displayTransform: PageDisplayTransform,
  top: number,
  bottom: number,
  left: number,
  right: number,
  ambiguousUnicodes: ReadonlySet<number> = new Set(),
  hasBlendModes = false,
  allUnicodesAmbiguous = false,
): string {
  const viewWidth = Math.max(0, right - left);
  const viewHeight = Math.max(0, bottom - top);
  const viewRect: PdfRect = [left, top, right, bottom];
  const pageExtent = Math.max(displayTransform.width, displayTransform.height);
  const pdfToViewport = concatMatrix(displayTransform.pdfToDisplay, [1, 0, 0, 1, -left, -top]);

  const defs: string[] = [];
  const body: string[] = [];
  const emittedRects: PdfRect[] = [];
  const glyphDefIds = new Map<string, string>();
  const clipDefIds = new Map<string, string>();
  let glyphSeq = 0;
  let clipSeq = 0;
  let maskSeq = 0;

  const textCharsByObj = indexTextObjects(textPageHandle);
  const topLevelObjects: number[] = [];
  const topCount = pdfium.FPDFPage_CountObjects(pageHandle);
  for (let i = 0; i < topCount; i++) {
    topLevelObjects.push(pdfium.FPDFPage_GetObject(pageHandle, i));
  }

  interface ObjectTreeFrame {
    readonly siblings: ReadonlyArray<number>;
    readonly index: number;
    readonly handle: number;
  }

  interface PendingFallback {
    readonly mode: "isolated" | "backdrop";
    readonly clipKey: string;
    readonly clipIds: ReadonlyArray<string>;
    readonly objectPaths: Array<ReadonlyArray<ObjectTreeFrame>>;
    lastObjectPath: ReadonlyArray<ObjectTreeFrame>;
    region: PdfRect;
  }

  let pendingFallback: PendingFallback | null = null;

  const rectArea = (r: PdfRect): number => Math.max(0, r[2] - r[0]) * Math.max(0, r[3] - r[1]);

  const canMergeFallbackRects = (a: PdfRect, b: PdfRect): boolean => {
    const pad = 8;
    const expanded: PdfRect = [a[0] - pad, a[1] - pad, a[2] + pad, a[3] + pad];
    if (intersectsRect(expanded, b)) return true;
    const merged = unionRect(a, b);
    return rectArea(merged) <= (rectArea(a) + rectArea(b)) * 1.5 + 256;
  };

  const snapRegion = (r: PdfRect): PdfRect => [
    Math.max(viewRect[0], Math.floor(r[0] * 2) / 2),
    Math.max(viewRect[1], Math.floor(r[1] * 2) / 2),
    Math.min(viewRect[2], Math.ceil(r[2] * 2) / 2),
    Math.min(viewRect[3], Math.ceil(r[3] * 2) / 2),
  ];

  const collectInactiveForIsolated = (
    objectPaths: ReadonlyArray<ReadonlyArray<ObjectTreeFrame>>,
  ): number[] => {
    const keepHandles = new Set<number>();
    for (const path of objectPaths) {
      for (const frame of path) {
        keepHandles.add(frame.handle);
      }
    }
    const seen = new Set<number>();
    const inactive: number[] = [];
    const addInactiveSiblings = (siblings: ReadonlyArray<number>): void => {
      for (const h of siblings) {
        if (!keepHandles.has(h) && !seen.has(h)) {
          seen.add(h);
          inactive.push(h);
        }
      }
    };
    addInactiveSiblings(topLevelObjects);
    for (const path of objectPaths) {
      for (let level = 1; level < path.length; level++) {
        addInactiveSiblings(path[level]!.siblings);
      }
    }
    return inactive;
  };

  const collectInactiveAfterPath = (path: ReadonlyArray<ObjectTreeFrame>): number[] => {
    const inactive: number[] = [];
    for (const frame of path) {
      for (let i = frame.index + 1; i < frame.siblings.length; i++) {
        inactive.push(frame.siblings[i]!);
      }
    }
    return inactive;
  };

  const flushPendingFallback = (): void => {
    const pending = pendingFallback;
    if (!pending) return;
    pendingFallback = null;

    const region =
      pending.mode === "backdrop"
        ? snapRegion(pending.region)
        : intersectRect(pending.region, viewRect);
    if (region[2] <= region[0] || region[3] <= region[1]) return;

    if (pending.mode === "isolated") {
      // Deactivate non-target siblings at every Form nesting level so parent Form siblings
      // emitted as vectors are never double-painted inside an isolated descendant raster.
      const inactive = collectInactiveForIsolated(pending.objectPaths);
      const raster = withInactiveObjects(inactive, () =>
        renderPageRegion(pageHandle, region, { scale: 2, alpha: true, origin: true, flags: 0 }),
      );
      if (raster.width <= 0 || raster.height <= 0 || !hasVisibleAlpha(raster.pixels)) return;
      const href = encodeRasterDataUri(raster.pixels, raster.width, raster.height, 4);
      const img = `<image href="${href}" x="${fmt(region[0] - left)}" y="${fmt(region[1] - top)}" width="${fmt(region[2] - region[0])}" height="${fmt(region[3] - region[1])}" preserveAspectRatio="none"/>`;
      body.push(pending.clipIds.length > 0 ? wrapWithClips(pending.clipIds, img) : img);
      emittedRects.push(region);
      return;
    }

    // Backdrop-blended fallback: render everything up to `lastObjectPath` (deactivating later
    // siblings at every nesting level) over white backdrop, masking out prior SVG under `region`.
    const raster = withInactiveObjects(collectInactiveAfterPath(pending.lastObjectPath), () =>
      renderPageRegion(pageHandle, region, { scale: 2, alpha: false, origin: true, flags: 0 }),
    );
    if (raster.width <= 0 || raster.height <= 0) return;

    if (body.length > 0 && emittedRects.some((r) => intersectsRect(r, region))) {
      const maskId = `m${++maskSeq}`;
      const holeRect = `<rect x="${fmt(region[0] - left)}" y="${fmt(region[1] - top)}" width="${fmt(region[2] - region[0])}" height="${fmt(region[3] - region[1])}" fill="black"/>`;
      const hole = pending.clipIds.length > 0 ? wrapWithClips(pending.clipIds, holeRect) : holeRect;
      defs.push(
        `<mask id="${maskId}" maskUnits="userSpaceOnUse" x="0" y="0" width="${viewWidth}" height="${viewHeight}"><rect x="0" y="0" width="${viewWidth}" height="${viewHeight}" fill="white"/>${hole}</mask>`,
      );
      const previous = body.join("");
      body.length = 0;
      body.push(`<g mask="url(#${maskId})">${previous}</g>`);
    }

    const rgba = new Uint8Array(raster.width * raster.height * 4);
    for (let src = 0, dst = 0; src < raster.pixels.length; src += 3, dst += 4) {
      rgba[dst] = raster.pixels[src]!;
      rgba[dst + 1] = raster.pixels[src + 1]!;
      rgba[dst + 2] = raster.pixels[src + 2]!;
      rgba[dst + 3] = 255;
    }
    const href = encodeRasterDataUri(rgba, raster.width, raster.height, 4);
    const img = `<image href="${href}" x="${fmt(region[0] - left)}" y="${fmt(region[1] - top)}" width="${fmt(region[2] - region[0])}" height="${fmt(region[3] - region[1])}" preserveAspectRatio="none"/>`;
    body.push(pending.clipIds.length > 0 ? wrapWithClips(pending.clipIds, img) : img);
    emittedRects.push(region);
  };

  const pushVectorBody = (markup: string, rect: PdfRect): void => {
    flushPendingFallback();
    body.push(markup);
    emittedRects.push(rect);
  };

  const getOrCreateGlyphDef = (
    fontHandle: number,
    codePoint: number,
    commands: ReadonlyArray<PdfPathCommand>,
  ): string | null => {
    const key = `${fontHandle}:${codePoint}`;
    const existing = glyphDefIds.get(key);
    if (existing) return existing;
    const d = commandsToRawSvgD(commands);
    if (!d) return null;
    const id = `g${++glyphSeq}`;
    defs.push(`<path id="${id}" d="${d}"/>`);
    glyphDefIds.set(key, id);
    return id;
  };

  // Emit one `<clipPath>` per clip path index so successive PDF clips intersect via nested `<g>`
  // elements rather than unioning sibling `<path>` elements inside a single `<clipPath>`.
  const getClipIds = (objHandle: number, parentMatrix: PdfMatrix): string[] => {
    const clip = pdfium.FPDFPageObj_GetClipPath(objHandle);
    if (!clip) return [];
    const pathCount = pdfium.FPDFClipPath_CountPaths(clip);
    if (pathCount <= 0) return [];
    const ids: string[] = [];
    for (let p = 0; p < pathCount; p++) {
      const segCount = pdfium.FPDFClipPath_CountPathSegments(clip, p);
      if (segCount <= 0) continue;
      const commands = readPathSegments(segCount, (s) =>
        pdfium.FPDFClipPath_GetPathSegment(clip, p, s),
      );
      const d = commandsToViewportSvgD(commands, parentMatrix, pdfToViewport);
      if (!d) continue;
      let id = clipDefIds.get(d);
      if (!id) {
        id = `c${++clipSeq}`;
        defs.push(`<clipPath id="${id}"><path d="${d}"/></clipPath>`);
        clipDefIds.set(d, id);
      }
      ids.push(id);
    }
    return ids;
  };

  const rasterFallbackForObject = (
    objectPath: ReadonlyArray<ObjectTreeFrame>,
    clipRect: PdfRect,
    clipIds: ReadonlyArray<string>,
    compositeOverBackdrop: boolean,
  ): void => {
    const region = intersectRect(clipRect, viewRect);
    if (region[2] <= region[0] || region[3] <= region[1]) return;

    const mode: "isolated" | "backdrop" = compositeOverBackdrop ? "backdrop" : "isolated";
    const clipKey = clipIds.join(",");
    if (
      pendingFallback &&
      pendingFallback.mode === mode &&
      pendingFallback.clipKey === clipKey &&
      canMergeFallbackRects(pendingFallback.region, region)
    ) {
      pendingFallback.objectPaths.push(objectPath);
      pendingFallback.lastObjectPath = objectPath;
      pendingFallback.region = unionRect(pendingFallback.region, region);
      return;
    }

    flushPendingFallback();
    pendingFallback = {
      mode,
      clipKey,
      clipIds,
      objectPaths: [objectPath],
      lastObjectPath: objectPath,
      region,
    };
  };

  const emitStrokeAttrs = (objHandle: number, scaleFactor: number): string => {
    const strokeRgba = readRgbaColor((r, g, b, a) =>
      pdfium.FPDFPageObj_GetStrokeColor(objHandle, r, g, b, a),
    );
    if (!strokeRgba) return "";
    const { color, opacity } = rgbaToSvg(strokeRgba);
    let widthPtr = 0;
    let strokeWidth = 1;
    try {
      widthPtr = malloc(4);
      if (pdfium.FPDFPageObj_GetStrokeWidth(objHandle, widthPtr)) {
        strokeWidth = getFloat(widthPtr);
      }
    } finally {
      if (widthPtr) free(widthPtr);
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
      let dashPtr = 0;
      let phasePtr = 0;
      try {
        dashPtr = malloc(dashCount * 4);
        phasePtr = malloc(4);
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
        if (dashPtr) free(dashPtr);
        if (phasePtr) free(phasePtr);
      }
    }
    return attrs.filter(Boolean).join(" ");
  };

  const emitTextObject = (
    objHandle: number,
    parentMatrix: PdfMatrix,
    objectPath: ReadonlyArray<ObjectTreeFrame>,
    topDownRect: PdfRect,
    ancestorClipIds: ReadonlyArray<string>,
  ): void => {
    const renderMode = pdfium.FPDFTextObj_GetTextRenderMode(objHandle);
    if (renderMode === FPDF_TEXTRENDERMODE_INVISIBLE || renderMode === FPDF_TEXTRENDERMODE_CLIP) {
      return;
    }
    const clipIds = [...ancestorClipIds, ...getClipIds(objHandle, parentMatrix)];
    if (hasBlendModes && pdfium.FPDFPageObj_HasTransparency(objHandle)) {
      rasterFallbackForObject(objectPath, topDownRect, clipIds, true);
      return;
    }

    const chars = textCharsByObj.get(objHandle);
    if (!chars || chars.length === 0) return;

    const font = pdfium.FPDFTextObj_GetFont(objHandle);
    const hasFill =
      renderMode !== FPDF_TEXTRENDERMODE_STROKE && renderMode !== FPDF_TEXTRENDERMODE_STROKE_CLIP;
    const hasStroke =
      renderMode === FPDF_TEXTRENDERMODE_STROKE ||
      renderMode === FPDF_TEXTRENDERMODE_FILL_STROKE ||
      renderMode === FPDF_TEXTRENDERMODE_STROKE_CLIP ||
      renderMode === FPDF_TEXTRENDERMODE_FILL_STROKE_CLIP;

    let oxPtr = 0;
    let oyPtr = 0;
    let matPtr = 0;
    const elements: string[] = [];
    try {
      oxPtr = malloc(8);
      oyPtr = malloc(8);
      matPtr = malloc(24);
      for (const entry of chars) {
        if (entry.codePoint <= 0x20) continue;
        const fontSize = pdfium.FPDFText_GetFontSize(textPageHandle, entry.index);
        const hasOrigin = pdfium.FPDFText_GetCharOrigin(textPageHandle, entry.index, oxPtr, oyPtr);
        const originPdf: [number, number] | null = hasOrigin
          ? [getDouble(oxPtr), getDouble(oyPtr)]
          : null;
        let linear: [number, number, number, number] = [1, 0, 0, 1];
        if (pdfium.FPDFText_GetMatrix(textPageHandle, entry.index, matPtr)) {
          linear = [
            getFloat(matPtr),
            getFloat(matPtr + 4),
            getFloat(matPtr + 8),
            getFloat(matPtr + 12),
          ];
        }

        const trustedCommands = resolveTrustedGlyphCommands(
          textPageHandle,
          entry.index,
          font,
          entry.codePoint,
          fontSize,
          linear,
          originPdf,
          ambiguousUnicodes,
          allUnicodesAmbiguous,
        );
        const glyphId =
          trustedCommands && originPdf
            ? getOrCreateGlyphDef(font, entry.codePoint, trustedCommands)
            : null;

        if (glyphId && originPdf) {
          const glyphToPdf: PdfMatrix = [
            fontSize * linear[0],
            fontSize * linear[1],
            fontSize * linear[2],
            fontSize * linear[3],
            originPdf[0],
            originPdf[1],
          ];
          const m = concatMatrix(glyphToPdf, pdfToViewport);
          const attrs: string[] = [
            `href="#${glyphId}"`,
            `transform="matrix(${fmt(m[0])} ${fmt(m[1])} ${fmt(m[2])} ${fmt(m[3])} ${fmt(m[4])} ${fmt(m[5])})"`,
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
          elements.push(`<use ${attrs.join(" ")}/>`);
          continue;
        }

        // Per-glyph isolated raster fallback for colliding `/ToUnicode`, mismatched encodings,
        // or symbolic fonts whose outlines are unavailable via Unicode lookup.
        const pdfBox =
          readCharTightPdfBox(textPageHandle, entry.index) ??
          readCharLoosePdfBox(textPageHandle, entry.index, pageExtent);
        if (!pdfBox) continue;
        const charDisplayRect = pdfRectToDisplay(
          pdfBox[0],
          pdfBox[1],
          pdfBox[2],
          pdfBox[3],
          displayTransform,
        );
        const region = intersectRect(charDisplayRect, viewRect);
        if (region[2] <= region[0] || region[3] <= region[1]) continue;
        const raster = renderIsolatedGlyphBitmap(pageHandle, objHandle, region, 2);
        if (raster.width > 0 && raster.height > 0 && hasVisibleAlpha(raster.pixels)) {
          const href = encodeRasterDataUri(raster.pixels, raster.width, raster.height, 4);
          elements.push(
            `<image href="${href}" x="${fmt(region[0] - left)}" y="${fmt(region[1] - top)}" width="${fmt(region[2] - region[0])}" height="${fmt(region[3] - region[1])}" preserveAspectRatio="none"/>`,
          );
        }
      }
    } finally {
      if (oxPtr) free(oxPtr);
      if (oyPtr) free(oyPtr);
      if (matPtr) free(matPtr);
    }

    if (elements.length > 0) {
      const content = elements.join("");
      pushVectorBody(clipIds.length > 0 ? wrapWithClips(clipIds, content) : content, topDownRect);
    }
  };

  const emitPathObject = (
    objHandle: number,
    parentMatrix: PdfMatrix,
    objectPath: ReadonlyArray<ObjectTreeFrame>,
    topDownRect: PdfRect,
    ancestorClipIds: ReadonlyArray<string>,
  ): void => {
    let fillModePtr = 0;
    let strokePtr = 0;
    let fillMode = FPDF_FILLMODE_NONE;
    let stroked = false;
    try {
      fillModePtr = malloc(4);
      strokePtr = malloc(4);
      if (pdfium.FPDFPath_GetDrawMode(objHandle, fillModePtr, strokePtr)) {
        fillMode = getInt32(fillModePtr);
        stroked = getInt32(strokePtr) !== 0;
      }
    } finally {
      if (fillModePtr) free(fillModePtr);
      if (strokePtr) free(strokePtr);
    }
    if (fillMode === FPDF_FILLMODE_NONE && !stroked) return;

    const clipIds = [...ancestorClipIds, ...getClipIds(objHandle, parentMatrix)];
    const fillRgba =
      fillMode !== FPDF_FILLMODE_NONE
        ? (readRgbaColor((r, g, b, a) =>
            pdfium.FPDFPageObj_GetFillColor(objHandle, r, g, b, a),
          ) ?? [0, 0, 0, 255])
        : null;
    const strokeRgba = stroked
      ? readRgbaColor((r, g, b, a) => pdfium.FPDFPageObj_GetStrokeColor(objHandle, r, g, b, a))
      : null;

    // Objects marked transparent despite opaque fill/stroke carry a soft mask or non-Normal
    // blend mode; rasterize them via PDFium so compositing matches raster output.
    const objHasTransparency = pdfium.FPDFPageObj_HasTransparency(objHandle);
    const opaqueColors =
      (fillRgba === null || fillRgba[3] === 255) && (strokeRgba === null || strokeRgba[3] === 255);
    if (objHasTransparency && (opaqueColors || hasBlendModes)) {
      rasterFallbackForObject(objectPath, topDownRect, clipIds, hasBlendModes);
      return;
    }

    const segCount = pdfium.FPDFPath_CountSegments(objHandle);
    if (segCount <= 0) return;
    const objMatrix = readPageObjectMatrix(objHandle);
    const fullMatrix = concatMatrix(objMatrix, parentMatrix);
    const commands = readPathSegments(segCount, (s) =>
      pdfium.FPDFPath_GetPathSegment(objHandle, s),
    );
    const d = commandsToViewportSvgD(commands, fullMatrix, pdfToViewport);
    if (!d) return;

    const attrs: string[] = [`d="${d}"`];
    if (fillRgba) {
      const { color, opacity } = rgbaToSvg(fillRgba);
      attrs.push(`fill="${color}"`);
      if (opacity < 1) attrs.push(`fill-opacity="${fmt(opacity)}"`);
      if (fillMode === FPDF_FILLMODE_ALTERNATE) attrs.push('fill-rule="evenodd"');
    } else {
      attrs.push('fill="none"');
    }
    if (stroked) {
      const displayMatrix = concatMatrix(fullMatrix, pdfToViewport);
      const scaleFactor = Math.hypot(displayMatrix[0], displayMatrix[1]) || 1;
      const strokeAttr = emitStrokeAttrs(objHandle, scaleFactor);
      if (strokeAttr) attrs.push(strokeAttr);
    }
    const pathEl = `<path ${attrs.join(" ")}/>`;
    pushVectorBody(clipIds.length > 0 ? wrapWithClips(clipIds, pathEl) : pathEl, topDownRect);
  };

  const emitImageObject = (
    objHandle: number,
    parentMatrix: PdfMatrix,
    objectPath: ReadonlyArray<ObjectTreeFrame>,
    ancestorClipIds: ReadonlyArray<string>,
  ): void => {
    const pdfBounds = readPageObjectBoundsPdf(objHandle);
    if (!pdfBounds) return;
    const box = transformRect(pdfBounds, parentMatrix);
    const rect = pdfRectToDisplay(box[0], box[1], box[2], box[3], displayTransform);
    if (!intersectsRect(rect, viewRect)) return;

    const clipIds = [...ancestorClipIds, ...getClipIds(objHandle, parentMatrix)];
    if (
      displayTransform.rotation !== 0 ||
      (hasBlendModes && pdfium.FPDFPageObj_HasTransparency(objHandle))
    ) {
      rasterFallbackForObject(
        objectPath,
        rect,
        clipIds,
        hasBlendModes && pdfium.FPDFPageObj_HasTransparency(objHandle),
      );
      return;
    }

    let bmp = pdfium.FPDFImageObj_GetRenderedBitmap(docHandle, pageHandle, objHandle);
    if (!bmp) bmp = pdfium.FPDFImageObj_GetBitmap(objHandle);
    if (!bmp) return;
    try {
      const raster = readBitmapPixels(bmp, 4);
      if (raster.width <= 0 || raster.height <= 0) return;
      const href = encodeRasterDataUri(raster.pixels, raster.width, raster.height, 4);
      const fillRgba = readRgbaColor((r, g, b, a) =>
        pdfium.FPDFPageObj_GetFillColor(objHandle, r, g, b, a),
      );
      const opacityAttr =
        fillRgba && fillRgba[3] < 255 ? ` opacity="${fmt(fillRgba[3] / 255)}"` : "";
      const img = `<image href="${href}" x="${fmt(rect[0] - left)}" y="${fmt(rect[1] - top)}" width="${fmt(rect[2] - rect[0])}" height="${fmt(rect[3] - rect[1])}" preserveAspectRatio="none"${opacityAttr}/>`;
      pushVectorBody(clipIds.length > 0 ? wrapWithClips(clipIds, img) : img, rect);
    } finally {
      pdfium.FPDFBitmap_Destroy(bmp);
    }
  };

  const walkObject = (
    objHandle: number,
    parentMatrix: PdfMatrix,
    objectPath: ReadonlyArray<ObjectTreeFrame>,
    ancestorClipIds: ReadonlyArray<string>,
  ): void => {
    const type = pdfium.FPDFPageObj_GetType(objHandle);
    const pdfBounds = readPageObjectBoundsPdf(objHandle);
    let topDownRect: PdfRect = viewRect;
    if (pdfBounds) {
      const box = transformRect(pdfBounds, parentMatrix);
      topDownRect = pdfRectToDisplay(box[0], box[1], box[2], box[3], displayTransform);
      if (type !== FPDF_PAGEOBJ_SHADING && !intersectsRect(topDownRect, viewRect)) return;
    }

    if (type === FPDF_PAGEOBJ_TEXT) {
      emitTextObject(objHandle, parentMatrix, objectPath, topDownRect, ancestorClipIds);
    } else if (type === FPDF_PAGEOBJ_PATH) {
      emitPathObject(objHandle, parentMatrix, objectPath, topDownRect, ancestorClipIds);
    } else if (type === FPDF_PAGEOBJ_IMAGE) {
      emitImageObject(objHandle, parentMatrix, objectPath, ancestorClipIds);
    } else if (type === FPDF_PAGEOBJ_SHADING) {
      const clipIds = [...ancestorClipIds, ...getClipIds(objHandle, parentMatrix)];
      rasterFallbackForObject(objectPath, topDownRect, clipIds, hasBlendModes);
    } else if (type === FPDF_PAGEOBJ_FORM) {
      const formClipIds = [...ancestorClipIds, ...getClipIds(objHandle, parentMatrix)];
      // Form XObjects with group opacity, transparency groups, soft masks, or blend modes
      // cannot be flattened child-by-child because children report their own local opaque colors.
      if (pdfium.FPDFPageObj_HasTransparency(objHandle)) {
        rasterFallbackForObject(objectPath, topDownRect, formClipIds, hasBlendModes);
        return;
      }
      const formMatrix = concatMatrix(readPageObjectMatrix(objHandle), parentMatrix);
      const count = pdfium.FPDFFormObj_CountObjects(objHandle);
      const formChildren: number[] = [];
      for (let i = 0; i < count; i++) {
        formChildren.push(pdfium.FPDFFormObj_GetObject(objHandle, i));
      }
      for (let i = 0; i < formChildren.length; i++) {
        const childHandle = formChildren[i]!;
        walkObject(
          childHandle,
          formMatrix,
          [...objectPath, { siblings: formChildren, index: i, handle: childHandle }],
          formClipIds,
        );
      }
    }
  };

  for (let i = 0; i < topLevelObjects.length; i++) {
    const handle = topLevelObjects[i]!;
    walkObject(handle, IDENTITY, [{ siblings: topLevelObjects, index: i, handle }], []);
  }
  flushPendingFallback();

  // Render visible annotations (including appearance streams and PDFium-generated appearances)
  // above page content while preserving every page object's active state.
  const annotCount = pdfium.FPDFPage_GetAnnotCount(pageHandle);
  if (annotCount > 0) {
    const annotRegions: PdfRect[] = [];
    let rectPtr = 0;
    try {
      rectPtr = malloc(16);
      for (let a = 0; a < annotCount; a++) {
        const annot = pdfium.FPDFPage_GetAnnot(pageHandle, a);
        if (!annot) continue;
        try {
          const flags = pdfium.FPDFAnnot_GetFlags(annot);
          if ((flags & (FPDF_ANNOT_FLAG_HIDDEN | FPDF_ANNOT_FLAG_NOVIEW)) !== 0) continue;
          if (!pdfium.FPDFAnnot_GetRect(annot, rectPtr)) continue;
          const l = getFloat(rectPtr);
          const t = getFloat(rectPtr + 4);
          const r = getFloat(rectPtr + 8);
          const b = getFloat(rectPtr + 12);
          const displayRect = pdfRectToDisplay(l, b, r, t, displayTransform);
          const clipped = intersectRect(displayRect, viewRect);
          if (clipped[2] > clipped[0] && clipped[3] > clipped[1]) {
            annotRegions.push(clipped);
          }
        } finally {
          pdfium.FPDFPage_CloseAnnot(annot);
        }
      }
    } finally {
      if (rectPtr) free(rectPtr);
    }

    if (annotRegions.length > 0) {
      const mergedRegions = coalesceRects(annotRegions);
      withInactiveObjects(topLevelObjects, () => {
        for (const region of mergedRegions) {
          const raster = renderPageRegion(pageHandle, region, {
            scale: 2,
            alpha: true,
            origin: true,
            flags: FPDF_ANNOT,
          });
          if (raster.width <= 0 || raster.height <= 0 || !hasVisibleAlpha(raster.pixels)) continue;
          const href = encodeRasterDataUri(raster.pixels, raster.width, raster.height, 4);
          body.push(
            `<image href="${href}" x="${fmt(region[0] - left)}" y="${fmt(region[1] - top)}" width="${fmt(region[2] - region[0])}" height="${fmt(region[3] - region[1])}" preserveAspectRatio="none"/>`,
          );
        }
      });
    }
  }

  const defsMarkup = defs.length > 0 ? `<defs>${defs.join("")}</defs>` : "";
  return `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" version="1.1" width="${viewWidth}" height="${viewHeight}" viewBox="0 0 ${viewWidth} ${viewHeight}">${defsMarkup}${body.join("")}</svg>`;
}
