// @effect-diagnostics nodeBuiltinImport:off -- Uses node:crypto for paint-layer content digests.
import * as NodeCrypto from "node:crypto";
import { intersect, union, type PdfDocument, type PdfPage, type Raster } from "./pdf.ts";
import type { PdfMatrix, PdfPathCommand } from "./pdfAdapter.ts";
import {
  FPDF_ANNOT,
  FPDF_ANNOT_FLAG_HIDDEN,
  FPDF_ANNOT_FLAG_NOVIEW,
  FPDF_FILLMODE_NONE,
  FPDF_PAGEOBJ_FORM,
  FPDF_PAGEOBJ_IMAGE,
  FPDF_PAGEOBJ_PATH,
  FPDF_PAGEOBJ_SHADING,
  FPDF_PAGEOBJ_TEXT,
  type PageDisplayTransform,
  anchorClipPad,
  applyMatrix,
  concatMatrix,
  free,
  getFloat,
  getInt32,
  malloc,
  pdfPointToDisplay,
  pdfRectToDisplay,
  pdfium,
  readBitmapPixels,
  readPageObjectBoundsPdf,
  readPageObjectMatrix,
  readPathSegments,
  readRgbaColor,
  renderPageRegion,
  snapToPageScale,
  transformRect,
  withInactiveObjects,
} from "./pdfiumRuntime.ts";
import type { PaintArea, PaintEffect, Rect } from "../types.ts";

/** Drawings have physical positions, independently of the word stream. */
export type { PaintArea, PaintEffect } from "../types.ts";

export interface PaintAnchor {
  before: { page: number; rect: Rect; appearance?: string };
  after: { page: number; rect: Rect; appearance?: string };
}

interface Operation {
  page: number;
  rect: Rect;
  frame: Rect;
  key: string;
  order: number;
  handle: number;
  needsIsolatedKey: boolean;
}

interface PagePaint {
  page: PdfPage;
  bounds: Rect;
  operations: Operation[];
  textHandles: number[];
  topLevelHandles: number[];
}

const IDENTITY: PdfMatrix = [1, 0, 0, 1, 0, 0];

const hash = (value: string | Uint8Array | Uint8ClampedArray) =>
  NodeCrypto.createHash("sha256").update(value).digest("hex");

const rounded = (n: number) => Math.round(n * 1000) / 1000;

const overlaps = (a: Rect, b: Rect) => a[0] <= b[2] && b[0] <= a[2] && a[1] <= b[3] && b[1] <= a[3];

function hasVisibleAlpha(pixels: Uint8Array): boolean {
  for (let i = 3; i < pixels.length; i += 4) {
    if (pixels[i]! > 0) return true;
  }
  return false;
}

function paintLayerRaster(layer: PagePaint, clip: Rect): Raster {
  return withInactiveObjects(layer.textHandles, () =>
    renderPageRegion(layer.page.pageHandle, clip, {
      scale: 2,
      alpha: true,
      origin: true,
      flags: FPDF_ANNOT,
    }),
  );
}

function withoutRaster(layer: PagePaint, omitHandles: ReadonlySet<number>, clip: Rect): Raster {
  let omitAnnotations = false;
  const pageHandles: number[] = [];
  for (const handle of omitHandles) {
    if (handle < 0) omitAnnotations = true;
    else pageHandles.push(handle);
  }
  return withInactiveObjects(pageHandles, () =>
    renderPageRegion(layer.page.pageHandle, clip, {
      scale: 2,
      alpha: false,
      origin: true,
      flags: omitAnnotations ? 0 : FPDF_ANNOT,
    }),
  );
}

function isolatedObjectRaster(layer: PagePaint, targetHandle: number, clip: Rect): Raster {
  if (targetHandle < 0) {
    return withInactiveObjects(layer.topLevelHandles, () =>
      renderPageRegion(layer.page.pageHandle, clip, {
        scale: 2,
        alpha: true,
        origin: true,
        flags: FPDF_ANNOT,
      }),
    );
  }
  const inactive: number[] = [...layer.textHandles];
  for (const op of layer.operations) {
    if (op.handle > 0 && op.handle !== targetHandle) inactive.push(op.handle);
  }
  return withInactiveObjects(inactive, () =>
    renderPageRegion(layer.page.pageHandle, clip, {
      scale: 2,
      alpha: true,
      origin: true,
      flags: 0,
    }),
  );
}

function transformCommandsTopDown(
  commands: ReadonlyArray<PdfPathCommand>,
  pdfMatrix: PdfMatrix,
  displayTransform: PageDisplayTransform,
  origin: Rect,
): unknown[] {
  const toDisplay = concatMatrix(pdfMatrix, displayTransform.pdfToDisplay);
  const rel = (x: number, y: number): [number, number] => {
    const [dx, dy] = applyMatrix(x, y, toDisplay);
    return [rounded(dx - origin[0]), rounded(dy - origin[1])];
  };
  return commands.map((cmd) => {
    if (cmd.kind === "Z") return ["Z"];
    if (cmd.kind === "M" || cmd.kind === "L") return [cmd.kind, rel(cmd.x, cmd.y)];
    return ["C", rel(cmd.x1, cmd.y1), rel(cmd.x2, cmd.y2), rel(cmd.x3, cmd.y3)];
  });
}

function readClipInfo(
  objHandle: number,
  parentMatrix: PdfMatrix,
  displayTransform: PageDisplayTransform,
): { readonly rect: Rect | null; readonly paths: PdfPathCommand[][] } {
  const clip = pdfium.FPDFPageObj_GetClipPath(objHandle);
  if (!clip) return { rect: null, paths: [] };
  const pathCount = pdfium.FPDFClipPath_CountPaths(clip);
  if (pathCount <= 0) return { rect: null, paths: [] };
  const paths: PdfPathCommand[][] = [];
  let clipRect: Rect | null = null;
  const toDisplay = concatMatrix(parentMatrix, displayTransform.pdfToDisplay);
  for (let p = 0; p < pathCount; p++) {
    const segCount = pdfium.FPDFClipPath_CountPathSegments(clip, p);
    if (segCount <= 0) continue;
    const commands = readPathSegments(segCount, (s) =>
      pdfium.FPDFClipPath_GetPathSegment(clip, p, s),
    );
    paths.push(commands);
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
      const r: Rect = [minX, minY, maxX, maxY];
      clipRect = clipRect ? intersect(clipRect, r) : r;
    }
  }
  return { rect: clipRect, paths };
}

function readStrokeDescriptor(objHandle: number, fullMatrix: PdfMatrix): unknown[] {
  const widthPtr = malloc(4);
  let width = 1;
  try {
    if (pdfium.FPDFPageObj_GetStrokeWidth(objHandle, widthPtr)) {
      width = getFloat(widthPtr);
    }
  } finally {
    free(widthPtr);
  }
  const cap = pdfium.FPDFPageObj_GetLineCap(objHandle);
  const join = pdfium.FPDFPageObj_GetLineJoin(objHandle);
  const dashCount = pdfium.FPDFPageObj_GetDashCount(objHandle);
  const dashes: number[] = [];
  let phase = 0;
  if (dashCount > 0) {
    const dashPtr = malloc(dashCount * 4);
    const phasePtr = malloc(4);
    try {
      if (pdfium.FPDFPageObj_GetDashArray(objHandle, dashPtr, dashCount)) {
        for (let i = 0; i < dashCount; i++) dashes.push(rounded(getFloat(dashPtr + i * 4)));
      }
      if (pdfium.FPDFPageObj_GetDashPhase(objHandle, phasePtr)) {
        phase = rounded(getFloat(phasePtr));
      }
    } finally {
      free(dashPtr);
      free(phasePtr);
    }
  }
  return [
    rounded(width),
    cap,
    join,
    phase,
    dashes,
    [
      rounded(fullMatrix[0]),
      rounded(fullMatrix[1]),
      rounded(fullMatrix[2]),
      rounded(fullMatrix[3]),
    ],
  ];
}

function collect(document: PdfDocument, pageNumber: number): PagePaint {
  const page = document.page(pageNumber);
  const bounds = page.bounds;
  const displayTransform = page.displayTransform;
  const pageExtent = Math.max(displayTransform.width, displayTransform.height);
  const snapRect = (r: Rect): Rect => [
    snapToPageScale(r[0], pageExtent),
    snapToPageScale(r[1], pageExtent),
    snapToPageScale(r[2], pageExtent),
    snapToPageScale(r[3], pageExtent),
  ];
  const operations: Operation[] = [];
  const textHandles: number[] = [];
  let sequence = 0;

  let fillModePtr = 0;
  let strokePtr = 0;
  const imageCache = new Map<number, string>();

  const imageHash = (objHandle: number): string => {
    const cached = imageCache.get(objHandle);
    if (cached) return cached;
    let bmp = pdfium.FPDFImageObj_GetRenderedBitmap(document.docHandle, page.pageHandle, objHandle);
    if (!bmp) bmp = pdfium.FPDFImageObj_GetBitmap(objHandle);
    let key = "empty-image";
    if (bmp) {
      try {
        const pixels = readBitmapPixels(bmp, 4);
        key = hash(JSON.stringify([pixels.width, pixels.height, hash(pixels.pixels)]));
      } finally {
        pdfium.FPDFBitmap_Destroy(bmp);
      }
    }
    imageCache.set(objHandle, key);
    return key;
  };

  interface FrameScope {
    readonly rect: Rect;
  }

  const walk = (
    objHandle: number,
    parentMatrix: PdfMatrix,
    ancestorClips: ReadonlyArray<{
      readonly rect: Rect;
      readonly paths: PdfPathCommand[][];
      readonly matrix: PdfMatrix;
    }>,
    frameScope: FrameScope | null,
    ancestorTransparent: boolean,
  ): void => {
    const type = pdfium.FPDFPageObj_GetType(objHandle);
    const hasTransparency = ancestorTransparent || pdfium.FPDFPageObj_HasTransparency(objHandle);

    if (type === FPDF_PAGEOBJ_TEXT) {
      textHandles.push(objHandle);
      return;
    }

    const ownClip = readClipInfo(objHandle, parentMatrix, displayTransform);
    const nextClips =
      ownClip.rect !== null
        ? [...ancestorClips, { rect: ownClip.rect, paths: ownClip.paths, matrix: parentMatrix }]
        : ancestorClips;

    if (type === FPDF_PAGEOBJ_FORM) {
      const pdfBounds = readPageObjectBoundsPdf(objHandle);
      let nextFrame = frameScope;
      if (!nextFrame && pdfBounds) {
        const transformed = transformRect(pdfBounds, parentMatrix);
        const formRect = intersect(
          pdfRectToDisplay(
            transformed[0],
            transformed[1],
            transformed[2],
            transformed[3],
            displayTransform,
          ),
          bounds,
        );
        if (JSON.stringify(formRect) !== JSON.stringify(bounds)) {
          nextFrame = { rect: formRect };
        }
      }
      const formMatrix = concatMatrix(readPageObjectMatrix(objHandle), parentMatrix);
      const count = pdfium.FPDFFormObj_CountObjects(objHandle);
      for (let i = 0; i < count; i++) {
        walk(
          pdfium.FPDFFormObj_GetObject(objHandle, i),
          formMatrix,
          nextClips,
          nextFrame,
          hasTransparency,
        );
      }
      return;
    }

    const pdfBounds = readPageObjectBoundsPdf(objHandle);
    let rect: Rect;
    if (pdfBounds) {
      const transformed = transformRect(pdfBounds, parentMatrix);
      rect = intersect(
        snapRect(
          pdfRectToDisplay(
            transformed[0],
            transformed[1],
            transformed[2],
            transformed[3],
            displayTransform,
          ),
        ),
        bounds,
      );
    } else if (type === FPDF_PAGEOBJ_SHADING) {
      rect = [...bounds];
    } else {
      return;
    }

    for (const clip of nextClips) {
      rect = intersect(rect, clip.rect);
    }
    if (rect[2] <= rect[0] || rect[3] <= rect[1]) return;

    const clipDescriptor = nextClips.map((c) =>
      c.paths.map((p) => transformCommandsTopDown(p, c.matrix, displayTransform, rect)),
    );
    const frame =
      frameScope?.rect ??
      nextClips.find((c) => JSON.stringify(c.rect) !== JSON.stringify(bounds))?.rect ??
      bounds;

    if (type === FPDF_PAGEOBJ_PATH) {
      if (!pdfium.FPDFPath_GetDrawMode(objHandle, fillModePtr, strokePtr)) return;
      const fillMode = getInt32(fillModePtr);
      const stroked = getInt32(strokePtr) !== 0;
      if (fillMode === FPDF_FILLMODE_NONE && !stroked) return;

      const objMatrix = readPageObjectMatrix(objHandle);
      const fullMatrix = concatMatrix(objMatrix, parentMatrix);
      const segCount = pdfium.FPDFPath_CountSegments(objHandle);
      const commands = readPathSegments(segCount, (s) =>
        pdfium.FPDFPath_GetPathSegment(objHandle, s),
      );
      const fillColor =
        fillMode !== FPDF_FILLMODE_NONE
          ? readRgbaColor((r, g, b, a) => pdfium.FPDFPageObj_GetFillColor(objHandle, r, g, b, a))
          : null;
      const strokeColor = stroked
        ? readRgbaColor((r, g, b, a) => pdfium.FPDFPageObj_GetStrokeColor(objHandle, r, g, b, a))
        : null;
      const displayFullMatrix = concatMatrix(fullMatrix, displayTransform.pdfToDisplay);
      const descriptor = [
        "path",
        fillMode,
        fillColor,
        stroked ? readStrokeDescriptor(objHandle, displayFullMatrix) : null,
        strokeColor,
        transformCommandsTopDown(commands, fullMatrix, displayTransform, rect),
        clipDescriptor,
        hasTransparency,
      ];
      operations.push({
        page: pageNumber,
        rect,
        frame,
        key: hash(JSON.stringify(descriptor)),
        order: sequence++,
        handle: objHandle,
        needsIsolatedKey: hasTransparency,
      });
      return;
    }

    if (type === FPDF_PAGEOBJ_IMAGE) {
      const objMatrix = readPageObjectMatrix(objHandle);
      const fullMatrix = concatMatrix(objMatrix, parentMatrix);
      const corners = (
        [
          [0, 0],
          [1, 0],
          [0, 1],
        ] as const
      ).map(([x, y]) => {
        const [px, py] = applyMatrix(x, y, fullMatrix);
        const [dx, dy] = pdfPointToDisplay(px, py, displayTransform);
        return [rounded(dx - rect[0]), rounded(dy - rect[1])];
      });
      const descriptor = ["image", imageHash(objHandle), corners, clipDescriptor, hasTransparency];
      operations.push({
        page: pageNumber,
        rect,
        frame,
        key: hash(JSON.stringify(descriptor)),
        order: sequence++,
        handle: objHandle,
        needsIsolatedKey: hasTransparency,
      });
      return;
    }

    if (type === FPDF_PAGEOBJ_SHADING) {
      const descriptor = [
        "shade",
        rounded(rect[2] - rect[0]),
        rounded(rect[3] - rect[1]),
        clipDescriptor,
      ];
      operations.push({
        page: pageNumber,
        rect,
        frame,
        key: hash(JSON.stringify(descriptor)),
        order: sequence++,
        handle: objHandle,
        needsIsolatedKey: true,
      });
    }
  };

  const topLevelHandles: number[] = [];
  try {
    fillModePtr = malloc(4);
    strokePtr = malloc(4);
    const count = pdfium.FPDFPage_CountObjects(page.pageHandle);
    for (let i = 0; i < count; i++) {
      const obj = pdfium.FPDFPage_GetObject(page.pageHandle, i);
      topLevelHandles.push(obj);
      walk(obj, IDENTITY, [], null, false);
    }
  } finally {
    if (fillModePtr) free(fillModePtr);
    if (strokePtr) free(strokePtr);
  }

  // Include visible annotation appearance streams so annotation-only edits appear in paintChanges.
  const annotCount = pdfium.FPDFPage_GetAnnotCount(page.pageHandle);
  if (annotCount > 0) {
    let rectPtr = 0;
    try {
      rectPtr = malloc(16);
      const visibleAnnots: Array<{
        readonly index: number;
        readonly subtype: number;
        readonly rect: Rect;
      }> = [];
      for (let a = 0; a < annotCount; a++) {
        const annot = pdfium.FPDFPage_GetAnnot(page.pageHandle, a);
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
          const clipped = intersect(displayRect, bounds);
          if (clipped[2] <= clipped[0] || clipped[3] <= clipped[1]) continue;
          const subtype = pdfium.FPDFAnnot_GetSubtype(annot);
          visibleAnnots.push({ index: a, subtype, rect: clipped });
        } finally {
          pdfium.FPDFPage_CloseAnnot(annot);
        }
      }
      if (visibleAnnots.length > 0) {
        withInactiveObjects(topLevelHandles, () => {
          for (const item of visibleAnnots) {
            const raster = renderPageRegion(page.pageHandle, item.rect, {
              scale: 2,
              alpha: true,
              origin: true,
              flags: FPDF_ANNOT,
            });
            if (raster.width <= 0 || raster.height <= 0 || !hasVisibleAlpha(raster.pixels)) {
              continue;
            }
            const rect = snapRect(item.rect);
            operations.push({
              page: pageNumber,
              rect,
              frame: rect,
              key: hash(
                JSON.stringify([
                  "annot",
                  item.subtype,
                  raster.width,
                  raster.height,
                  hash(raster.pixels),
                ]),
              ),
              order: sequence++,
              handle: -(item.index + 1),
              needsIsolatedKey: false,
            });
          }
        });
      }
    } finally {
      if (rectPtr) free(rectPtr);
    }
  }

  const pagePaint: PagePaint = { page, bounds, operations, textHandles, topLevelHandles };

  // Shadings and transparent/soft-masked objects carry appearance beyond their vector
  // metadata (such as SMask luminosity coverage or gradient color stops). Refine their
  // translation-independent key with an isolated rendered bitmap digest.
  for (const op of operations) {
    if (!op.needsIsolatedKey) continue;
    const isolated = isolatedObjectRaster(pagePaint, op.handle, op.rect);
    op.key = hash(JSON.stringify([op.key, isolated.width, isolated.height, hash(isolated.pixels)]));
  }

  return pagePaint;
}

interface Snapshot {
  area: PaintArea;
  paint: Raster;
  full: Raster;
  without: Raster;
  context: boolean;
  omitHandles?: ReadonlySet<number>;
}

function snapshot(
  layer: PagePaint,
  clip: Rect,
  omitHandles?: ReadonlySet<number>,
  context = false,
): Snapshot {
  const source = layer.page;
  const paint = paintLayerRaster(layer, clip);
  const full = source.raster(clip, 2, false, true);
  return {
    area: {
      page: source.number,
      clip,
      label: source.label,
      signature: hash(
        JSON.stringify([full.width, full.height, hash(full.pixels), hash(paint.pixels)]),
      ),
    },
    paint,
    full,
    without: omitHandles ? withoutRaster(layer, omitHandles, clip) : full,
    context,
    omitHandles,
  };
}

interface Region {
  page: number;
  rect: Rect;
  context?: boolean;
}

function coalesce(regions: Region[]): Region[] {
  const result: Region[] = [];
  for (const item of regions) {
    let page = item.page;
    let rect = item.rect;
    let context = item.context;
    let merged = true;
    while (merged) {
      merged = false;
      for (let i = result.length - 1; i >= 0; i--) {
        if (result[i]!.page === page && overlaps(result[i]!.rect, rect)) {
          rect = union(rect, result[i]!.rect);
          context = context || result[i]!.context;
          result.splice(i, 1);
          merged = true;
        }
      }
    }
    result.push({ page, rect, context });
  }
  return result;
}

export function paintChanges(
  old: PdfDocument,
  next: PdfDocument,
  anchors: Iterable<PaintAnchor> = [],
): PaintEffect[] {
  const left: PagePaint[] = [];
  const right: PagePaint[] = [];
  for (let n = 0; n < old.length; n++) left.push(collect(old, n));
  for (let n = 0; n < next.length; n++) right.push(collect(next, n));

  const a = left.flatMap((p) => p.operations);
  const b = right.flatMap((p) => p.operations);
  const paired = new Map<number, number>();
  const used = new Set<number>();
  const backdrop = new Map<Operation, boolean>();

  // A uniformly painted page supplies a viewport background rather than
  // coordinates inside a drawing. Its colour still participates in all
  // final compositing checks. Test pixels, never a colour/shape whitelist.
  const isBackdrop = (item: Operation, pages: PagePaint[]) => {
    const saved = backdrop.get(item);
    if (saved !== undefined) return saved;
    const layer = pages[item.page]!;
    if (JSON.stringify(item.rect) !== JSON.stringify(layer.bounds)) {
      backdrop.set(item, false);
      return false;
    }
    const image = isolatedObjectRaster(layer, item.handle, layer.bounds);
    const uniform =
      image.pixels.length > 0 &&
      image.pixels[3]! > 0 &&
      image.pixels.every((value, i) => value === image.pixels[i % 4]);
    backdrop.set(item, uniform);
    return uniform;
  };

  const position = (item: Operation, delta = [0, 0]) =>
    JSON.stringify([item.page, item.rect.map((v, i) => rounded(v - delta[i % 2]!))]);

  const offsets = new Map<number, number[]>();
  for (let page = 0; page < Math.min(left.length, right.length); page++) {
    const aa = left[page]!.operations.filter((op) => !isBackdrop(op, left));
    const bb = right[page]!.operations.filter((op) => !isBackdrop(op, right));
    if (!aa.length || !bb.length) continue;
    const ar = aa.map((op) => op.rect).reduce(union);
    const br = bb.map((op) => op.rect).reduce(union);
    const delta = [br[0] - ar[0], br[1] - ar[1]];
    const keys = new Set(aa.map((op) => op.key + position(op)));
    const score = (offset: number[]) =>
      bb.filter((op) => keys.has(op.key + position(op, offset))).length;
    offsets.set(page, score(delta) > score([0, 0]) ? delta : [0, 0]);
  }

  // Match repeated equal objects at their shared-frame positions first.
  const exact = new Map<string, number[]>();
  const buckets = new Map<string, number[]>();
  b.forEach((item, i) => {
    const key =
      item.key + position(item, isBackdrop(item, right) ? [0, 0] : offsets.get(item.page));
    if (!exact.has(key)) exact.set(key, []);
    exact.get(key)!.push(i);
    if (!buckets.has(item.key)) buckets.set(item.key, []);
    buckets.get(item.key)!.push(i);
  });

  const take = (indices: number[] | undefined) => {
    if (!indices) return undefined;
    while (indices.length > 0) {
      const i = indices.pop()!;
      if (!used.has(i)) return i;
    }
    return undefined;
  };

  a.forEach((item, i) => {
    const j = take(exact.get(item.key + position(item)));
    if (j !== undefined) {
      paired.set(i, j);
      used.add(j);
    }
  });
  a.forEach((item, i) => {
    if (paired.has(i)) return;
    const j = take(buckets.get(item.key));
    if (j !== undefined) {
      paired.set(i, j);
      used.add(j);
    }
  });

  const changedA = new Set(a.map((_, i) => i).filter((i) => !paired.has(i)));
  const changedB = new Set(b.map((_, i) => i).filter((i) => !used.has(i)));
  const movingA = new Set<number>();
  const movingB = new Set<number>();
  const framesA = new Map<number, Rect>();
  const framesB = new Map<number, Rect>();
  const movements = new Map<string, [number, number][]>();

  for (const [i, j] of paired) {
    const key = JSON.stringify([a[i]!.page, a[i]!.frame, b[j]!.page, b[j]!.frame]);
    if (!movements.has(key)) movements.set(key, []);
    movements.get(key)!.push([i, j]);
  }

  for (const pairs of movements.values()) {
    const anchored = pairs.filter(
      ([i, j]) => !isBackdrop(a[i]!, left) || !isBackdrop(b[j]!, right),
    );
    const delta = ([i, j]: [number, number]) => [
      rounded(b[j]!.rect[0] - a[i]!.rect[0]),
      rounded(b[j]!.rect[1] - a[i]!.rect[1]),
    ];
    const common = new Set(anchored.map((pair) => JSON.stringify(delta(pair)))).size <= 1;
    for (const [i, j] of anchored) {
      if (a[i]!.page === b[j]!.page && delta([i, j]).every((v) => v === 0)) continue;
      changedA.add(i);
      changedB.add(j);
      movingA.add(i);
      movingB.add(j);
      if (!common) {
        const rect = union(a[i]!.rect, b[j]!.rect);
        const put = (frames: Map<number, Rect>, page: number) =>
          frames.set(page, frames.has(page) ? union(frames.get(page)!, rect) : rect);
        put(framesA, a[i]!.page);
        put(framesB, b[j]!.page);
      }
    }
  }

  const contextA = new Set(movingA);
  const contextB = new Set(movingB);

  type Spatial = { rect: Rect; index: number } | { rect: Rect; left: Spatial; right: Spatial };

  const spatial = (items: Operation[], pages: PagePaint[]) => {
    const byPage = new Map<number, number[]>();
    const result = new Map<number, Spatial>();
    items.forEach((item, i) => {
      if (isBackdrop(item, pages)) return;
      if (!byPage.has(item.page)) byPage.set(item.page, []);
      byPage.get(item.page)!.push(i);
    });
    const build = (indices: number[]): Spatial => {
      const rect = indices.map((i) => items[i]!.rect).reduce(union);
      if (indices.length === 1) return { rect, index: indices[0]! };
      const axis = rect[2] - rect[0] > rect[3] - rect[1] ? 0 : 1;
      indices.sort((i, j) => items[i]!.rect[axis] - items[j]!.rect[axis]);
      const mid = indices.length >> 1;
      return {
        rect,
        left: build(indices.slice(0, mid)),
        right: build(indices.slice(mid)),
      };
    };
    for (const [page, indices] of byPage) result.set(page, build(indices));
    return result;
  };

  const indexA = spatial(a, left);
  const indexB = spatial(b, right);
  const touched = (glyph: PaintAnchor["before"], index: Map<number, Spatial>) => {
    const result: number[] = [];
    const visit = (node: Spatial | undefined) => {
      if (!node || !overlaps(node.rect, glyph.rect)) return;
      if ("index" in node) result.push(node.index);
      else {
        visit(node.left);
        visit(node.right);
      }
    };
    visit(index.get(glyph.page));
    return result;
  };

  const sameRaster = (x: Raster, y: Raster) =>
    x.width === y.width &&
    x.height === y.height &&
    x.channels === y.channels &&
    x.pixels.every((v, i) => v === y.pixels[i]);

  const padAnchor = (r: Rect, page: PdfPage): Rect => {
    const pad = anchorClipPad(Math.max(page.width, page.height), 2);
    return [r[0] - pad, r[1] - pad, r[2] + pad, r[3] + pad];
  };

  for (const anchor of anchors) {
    const aa = touched(anchor.before, indexA);
    const bb = touched(anchor.after, indexB);
    if (!aa.length && !bb.length) continue;
    const beforePage = old.page(anchor.before.page);
    const afterPage = next.page(anchor.after.page);
    const beforeClip = padAnchor(anchor.before.rect, beforePage);
    const afterClip = padAnchor(anchor.after.rect, afterPage);
    const p = beforePage.raster(beforeClip, 2, false, true);
    const q = afterPage.raster(afterClip, 2, false, true);
    if (sameRaster(p, q)) continue;
    if (
      anchor.before.appearance !== anchor.after.appearance &&
      sameRaster(
        paintLayerRaster(left[anchor.before.page]!, beforeClip),
        paintLayerRaster(right[anchor.after.page]!, afterClip),
      )
    ) {
      continue;
    }
    const oldRect =
      anchor.before.page === anchor.after.page
        ? union(anchor.before.rect, anchor.after.rect)
        : anchor.before.rect;
    const newRect = anchor.before.page === anchor.after.page ? oldRect : anchor.after.rect;
    const expand = (frames: Map<number, Rect>, page: number, rect: Rect) =>
      frames.set(page, frames.has(page) ? union(frames.get(page)!, rect) : rect);
    expand(framesA, anchor.before.page, oldRect);
    expand(framesB, anchor.after.page, newRect);
    for (const i of aa) {
      changedA.add(i);
      contextA.add(i);
      const j = paired.get(i);
      if (j !== undefined) {
        changedB.add(j);
        contextB.add(j);
      }
    }
    for (const j of bb) {
      changedB.add(j);
      contextB.add(j);
    }
  }

  const reverse = new Map([...paired].map(([i, j]) => [j, i]));
  const tested = new Set<string>();
  const interaction = (i: number, j: number) => {
    if (i === j) return;
    const key = [Math.min(i, j), Math.max(i, j)].join(":");
    if (tested.has(key)) return;
    tested.add(key);
    const x = paired.get(i)!;
    const y = paired.get(j)!;
    const oldOverlap = a[i]!.page === a[j]!.page && overlaps(a[i]!.rect, a[j]!.rect);
    const newOverlap = b[x]!.page === b[y]!.page && overlaps(b[x]!.rect, b[y]!.rect);
    if (!oldOverlap && !newOverlap) return;
    const relative = (first: Operation, second: Operation) => {
      if (first.page !== second.page || !overlaps(first.rect, second.rect)) return null;
      const front = first.order > second.order ? first : second;
      const r = intersect(first.rect, second.rect);
      return [
        rounded(r[0] - front.rect[0]),
        rounded(r[1] - front.rect[1]),
        rounded(r[2] - front.rect[0]),
        rounded(r[3] - front.rect[1]),
      ];
    };
    const inverted = (a[i]!.order - a[j]!.order) * (b[x]!.order - b[y]!.order) < 0;
    if (
      inverted ||
      JSON.stringify(relative(a[i]!, a[j]!)) !== JSON.stringify(relative(b[x]!, b[y]!))
    ) {
      changedA.add(i);
      changedA.add(j);
      changedB.add(x);
      changedB.add(y);
      return;
    }
    if (
      oldOverlap &&
      newOverlap &&
      (rounded(a[i]!.rect[0] - a[j]!.rect[0]) !== rounded(b[x]!.rect[0] - b[y]!.rect[0]) ||
        rounded(a[i]!.rect[1] - a[j]!.rect[1]) !== rounded(b[x]!.rect[1] - b[y]!.rect[1]))
    ) {
      const oi = a[i]!.order > a[j]!.order ? i : j;
      const ni = paired.get(oi)!;
      const op = a[oi]!;
      const np = b[ni]!;
      const p = paintLayerRaster(left[op.page]!, op.rect);
      const q = paintLayerRaster(right[np.page]!, np.rect);
      if (
        p.width !== q.width ||
        p.height !== q.height ||
        p.pixels.some((v, k) => v !== q.pixels[k])
      ) {
        changedA.add(oi);
        changedB.add(ni);
      }
    }
  };

  const interactions = (items: Operation[], indices: number[], original: (i: number) => number) => {
    const ordered = indices.sort(
      (i, j) => items[i]!.page - items[j]!.page || items[i]!.rect[1] - items[j]!.rect[1],
    );
    let active: number[] = [];
    for (const i of ordered) {
      active = active.filter(
        (j) => items[j]!.page === items[i]!.page && items[j]!.rect[3] >= items[i]!.rect[1],
      );
      for (const j of active) {
        if (overlaps(items[i]!.rect, items[j]!.rect)) {
          interaction(original(i), original(j));
        }
      }
      active.push(i);
    }
  };

  interactions(a, [...paired.keys()], (i) => i);
  interactions(b, [...reverse.keys()], (i) => reverse.get(i)!);

  const batches = (
    items: Operation[],
    selected: Set<number>,
    pages: PagePaint[],
    moving: Set<number>,
  ) => {
    const byPage = new Map<number, { rect: Rect; ids: number[] }>();
    for (const i of selected) {
      const item = items[i]!;
      const entry = byPage.get(item.page);
      if (entry) {
        entry.rect = union(entry.rect, item.rect);
        entry.ids.push(i);
      } else {
        byPage.set(item.page, { rect: item.rect, ids: [i] });
      }
    }
    return [...byPage]
      .filter(([, group]) => !group.ids.some((i) => moving.has(i)))
      .map(([page, { rect, ids }]) => {
        const image = paintLayerRaster(pages[page]!, rect);
        return {
          ids,
          key: hash(JSON.stringify([image.width, image.height, hash(image.pixels)])),
        };
      });
  };

  const ba = batches(a, changedA, left, contextA);
  const bb = batches(b, changedB, right, contextB);
  const matchedBatches = new Set<number>();
  for (const batch of ba) {
    const index = bb.findIndex((other, i) => !matchedBatches.has(i) && other.key === batch.key);
    if (index >= 0) {
      matchedBatches.add(index);
      for (const i of batch.ids) changedA.delete(i);
      for (const i of bb[index]!.ids) changedB.delete(i);
    }
  }

  const joint = coalesce(
    (
      [
        [a, changedA, movingA],
        [b, changedB, movingB],
      ] as const
    ).flatMap(([items, selected, moving]) =>
      [...selected]
        .filter((i) => !moving.has(i))
        .map((i) => ({ page: items[i]!.page, rect: items[i]!.rect })),
    ),
  );

  const regions = (items: Operation[], selected: Set<number>, pages: PagePaint[]) => {
    const frames = items === a ? framesA : framesB;
    const moving = items === a ? movingA : movingB;
    const context = items === a ? contextA : contextB;
    const omitByPage = new Map<number, Set<number>>();
    for (const i of selected) {
      const { page, handle } = items[i]!;
      if (!omitByPage.has(page)) omitByPage.set(page, new Set());
      omitByPage.get(page)!.add(handle);
    }
    const groups = coalesce(
      [...selected].map((i) => ({
        page: items[i]!.page,
        rect: frames.has(items[i]!.page)
          ? union(items[i]!.rect, frames.get(items[i]!.page)!)
          : moving.has(i)
            ? items[i]!.rect
            : joint.find(
                (group) => group.page === items[i]!.page && overlaps(group.rect, items[i]!.rect),
              )!.rect,
        context: context.has(i),
      })),
    );
    return groups
      .sort((x, y) => x.page - y.page || x.rect[1] - y.rect[1] || x.rect[0] - y.rect[0])
      .map(({ page, rect, context }) => {
        const clip = intersect(
          [rect[0] - 1, rect[1] - 1, rect[2] + 1, rect[3] + 1],
          pages[page]!.bounds,
        );
        return snapshot(pages[page]!, clip, omitByPage.get(page), context);
      })
      .filter((item) => item.full.pixels.some((p, i) => p !== item.without.pixels[i]));
  };

  const before = regions(a, changedA, left);
  const after = regions(b, changedB, right);
  const result: PaintEffect[] = [];

  const matched = new Set<number>();
  const remaining = before.filter((item) => {
    const i = after.findIndex(
      (other, index) =>
        !matched.has(index) &&
        other.area.signature === item.area.signature &&
        !differentContribution(item, other),
    );
    if (i < 0) return true;
    matched.add(i);
    return false;
  });
  const additions = after.filter((_, i) => !matched.has(i));

  const background = (
    reference: (typeof before)[number] | undefined,
    doc: PdfDocument,
    pages: PagePaint[],
  ) => {
    if (!reference || reference.area.page >= doc.length) return undefined;
    const page = reference.area.page;
    const p = doc.page(page);
    const clip = intersect(reference.area.clip, p.bounds);
    if (clip[2] <= clip[0] || clip[3] <= clip[1]) return undefined;
    return snapshot(pages[page]!, clip);
  };

  for (let i = 0; i < Math.max(remaining.length, additions.length); i++) {
    let x = remaining[i] ?? background(additions[i], old, left);
    let y = additions[i] ?? background(remaining[i], next, right);
    if (
      x &&
      y &&
      (x.context || y.context) &&
      x.area.page === y.area.page &&
      (x.area.clip[0] !== y.area.clip[0] || x.area.clip[1] !== y.area.clip[1]) &&
      differentContribution(x, y)
    ) {
      const clip = union(x.area.clip, y.area.clip);
      x = snapshot(left[x.area.page]!, clip, x.omitHandles, x.context);
      y = snapshot(right[y.area.page]!, clip, y.omitHandles, y.context);
    }
    if (visibleDifference(x, y)) {
      result.push({
        kind: "paint",
        before: x ? [x.area] : [],
        after: y ? [y.area] : [],
      });
    }
  }
  return result;
}

function differentContribution(
  a: { full: Raster; without: Raster },
  b: { full: Raster; without: Raster },
) {
  if (a.full.width !== b.full.width || a.full.height !== b.full.height) return true;
  return a.full.pixels.some(
    (value, i) => value - a.without.pixels[i]! !== b.full.pixels[i]! - b.without.pixels[i]!,
  );
}

function visibleDifference(
  a: { paint: Raster; full: Raster; without: Raster; context: boolean } | undefined,
  b: { paint: Raster; full: Raster; without: Raster; context: boolean } | undefined,
) {
  if (
    a &&
    b &&
    (a.context || b.context) &&
    differentContribution(a, b) &&
    (a.full.width !== b.full.width ||
      a.full.height !== b.full.height ||
      a.full.pixels.some((v, i) => v !== b.full.pixels[i]))
  ) {
    return true;
  }
  const width = Math.max(a?.full.width ?? 0, b?.full.width ?? 0);
  const height = Math.max(a?.full.height ?? 0, b?.full.height ?? 0);
  const pixel = (r: Raster | undefined, x: number, y: number, c: number, blank: number) =>
    r && x < r.width && y < r.height ? r.pixels[y * r.stride + x * r.channels + c]! : blank;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const contributionChanged = [0, 1, 2].some(
        (c) =>
          pixel(a?.full, x, y, c, 255) - pixel(a?.without, x, y, c, 255) !==
          pixel(b?.full, x, y, c, 255) - pixel(b?.without, x, y, c, 255),
      );
      const changed =
        ((a?.context || b?.context) && contributionChanged) ||
        [0, 1, 2, 3].some((c) => pixel(a?.paint, x, y, c, 0) !== pixel(b?.paint, x, y, c, 0));
      if (
        changed &&
        [0, 1, 2].some((c) => pixel(a?.full, x, y, c, 255) !== pixel(b?.full, x, y, c, 255)) &&
        [0, 1, 2].some(
          (c) =>
            pixel(a?.full, x, y, c, 255) !== pixel(a?.without, x, y, c, 255) ||
            pixel(b?.full, x, y, c, 255) !== pixel(b?.without, x, y, c, 255),
        )
      ) {
        return true;
      }
    }
  }
  return false;
}
