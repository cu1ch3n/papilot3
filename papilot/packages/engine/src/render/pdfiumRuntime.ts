// @effect-diagnostics nodeBuiltinImport:off -- Loads pdfium.wasm from Node SEA, staged sibling asset, or workspace package.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeSea from "node:sea";
import * as NodeURL from "node:url";
import { init, type WrappedPdfiumModule } from "@embedpdf/pdfium";
import type { PdfMatrix, PdfPathCommand, PdfRaster, PdfRect } from "./pdfAdapter.ts";

export const FPDF_BITMAP_GRAY = 1;
export const FPDF_BITMAP_BGR = 2;
export const FPDF_BITMAP_BGRX = 3;
export const FPDF_BITMAP_BGRA = 4;

export const FPDF_PAGEOBJ_TEXT = 1;
export const FPDF_PAGEOBJ_PATH = 2;
export const FPDF_PAGEOBJ_IMAGE = 3;
export const FPDF_PAGEOBJ_SHADING = 4;
export const FPDF_PAGEOBJ_FORM = 5;

export const FPDF_SEGMENT_LINETO = 0;
export const FPDF_SEGMENT_BEZIERTO = 1;
export const FPDF_SEGMENT_MOVETO = 2;

export const FPDF_FILLMODE_NONE = 0;
export const FPDF_FILLMODE_ALTERNATE = 1;
export const FPDF_FILLMODE_WINDING = 2;

export const FPDF_TEXTRENDERMODE_FILL = 0;
export const FPDF_TEXTRENDERMODE_STROKE = 1;
export const FPDF_TEXTRENDERMODE_FILL_STROKE = 2;
export const FPDF_TEXTRENDERMODE_INVISIBLE = 3;
export const FPDF_TEXTRENDERMODE_FILL_CLIP = 4;
export const FPDF_TEXTRENDERMODE_STROKE_CLIP = 5;
export const FPDF_TEXTRENDERMODE_FILL_STROKE_CLIP = 6;
export const FPDF_TEXTRENDERMODE_CLIP = 7;

function loadPdfiumWasmBinary(): Uint8Array {
  if (NodeSea.isSea()) {
    return new Uint8Array(NodeSea.getRawAsset("pdfium.wasm"));
  }
  const siblingUrl = new URL("./pdfium.wasm", import.meta.url);
  if (siblingUrl.protocol === "file:") {
    const siblingPath = NodeURL.fileURLToPath(siblingUrl);
    if (NodeFS.existsSync(siblingPath)) {
      return NodeFS.readFileSync(siblingPath);
    }
  }
  const requireFromHere = NodeModule.createRequire(import.meta.url);
  return NodeFS.readFileSync(requireFromHere.resolve("@embedpdf/pdfium/pdfium.wasm"));
}

const wasmBinary = loadPdfiumWasmBinary();
const wasmArrayBuffer = new ArrayBuffer(wasmBinary.byteLength);
new Uint8Array(wasmArrayBuffer).set(wasmBinary);
export const pdfium: WrappedPdfiumModule = await init({
  wasmBinary: wasmArrayBuffer,
});
pdfium.PDFiumExt_Init();

// Access HEAPU8 dynamically on every read/write because WASM memory can grow.
export function heapU8(): Uint8Array {
  return pdfium.pdfium.HEAPU8;
}

export function malloc(size: number): number {
  const ptr = pdfium.pdfium.wasmExports.malloc(Math.max(1, size));
  if (!ptr) {
    throw new Error(`PDFium WASM malloc(${size}) failed.`);
  }
  return ptr;
}

export function free(ptr: number): void {
  if (ptr) pdfium.pdfium.wasmExports.free(ptr);
}

export function getInt32(ptr: number): number {
  return pdfium.pdfium.getValue(ptr, "i32");
}

export function setInt32(ptr: number, value: number): void {
  pdfium.pdfium.setValue(ptr, value, "i32");
}

export function getUint32(ptr: number): number {
  return pdfium.pdfium.getValue(ptr, "i32") >>> 0;
}

export function getFloat(ptr: number): number {
  return pdfium.pdfium.getValue(ptr, "float");
}

export function setFloat(ptr: number, value: number): void {
  pdfium.pdfium.setValue(ptr, value, "float");
}

export function getDouble(ptr: number): number {
  return pdfium.pdfium.getValue(ptr, "double");
}

export function readUtf16(ptr: number, byteLen: number): string {
  const chars = Math.max(0, (byteLen >> 1) - 1);
  if (chars === 0) return "";
  let out = "";
  for (let i = 0; i < chars; i++) {
    out += String.fromCharCode(pdfium.pdfium.getValue(ptr + i * 2, "i16") & 0xffff);
  }
  return out;
}

export function readUtf8(ptr: number, byteLen: number): string {
  const len = Math.max(0, byteLen - 1);
  if (len === 0) return "";
  return new TextDecoder("utf-8").decode(heapU8().subarray(ptr, ptr + len));
}

export function allocUtf16(text: string): number {
  const ptr = malloc((text.length + 1) * 2);
  for (let i = 0; i < text.length; i++) {
    pdfium.pdfium.setValue(ptr + i * 2, text.charCodeAt(i), "i16");
  }
  pdfium.pdfium.setValue(ptr + text.length * 2, 0, "i16");
  return ptr;
}

export function allocBytes(bytes: Uint8Array): number {
  const ptr = malloc(bytes.byteLength);
  heapU8().set(bytes, ptr);
  return ptr;
}

export function concatMatrix(inner: PdfMatrix, outer: PdfMatrix): PdfMatrix {
  return [
    inner[0] * outer[0] + inner[1] * outer[2],
    inner[0] * outer[1] + inner[1] * outer[3],
    inner[2] * outer[0] + inner[3] * outer[2],
    inner[2] * outer[1] + inner[3] * outer[3],
    inner[4] * outer[0] + inner[5] * outer[2] + outer[4],
    inner[4] * outer[1] + inner[5] * outer[3] + outer[5],
  ];
}

export function applyMatrix(x: number, y: number, m: PdfMatrix): [number, number] {
  return [x * m[0] + y * m[2] + m[4], x * m[1] + y * m[3] + m[5]];
}

export function transformRect(rect: PdfRect, m: PdfMatrix): [number, number, number, number] {
  const p0 = applyMatrix(rect[0], rect[1], m);
  const p1 = applyMatrix(rect[2], rect[1], m);
  const p2 = applyMatrix(rect[0], rect[3], m);
  const p3 = applyMatrix(rect[2], rect[3], m);
  return [
    Math.min(p0[0], p1[0], p2[0], p3[0]),
    Math.min(p0[1], p1[1], p2[1], p3[1]),
    Math.max(p0[0], p1[0], p2[0], p3[0]),
    Math.max(p0[1], p1[1], p2[1], p3[1]),
  ];
}

/** Converts a PDF bottom-left rect `[left, bottom, right, top]` to top-down `[x0, y0, x1, y1]`. */
export function pdfBoxToTopDown(
  left: number,
  bottom: number,
  right: number,
  top: number,
  pageHeight: number,
): [number, number, number, number] {
  const x0 = Math.min(left, right);
  const x1 = Math.max(left, right);
  const y0 = pageHeight - Math.max(bottom, top);
  const y1 = pageHeight - Math.min(bottom, top);
  return [x0, y0, x1, y1];
}

/** Converts a PDF bottom-left matrix into a top-down page matrix. */
export function pdfMatrixToTopDown(m: PdfMatrix, pageHeight: number): PdfMatrix {
  return [m[0], -m[1], m[2], -m[3], m[4], pageHeight - m[5]];
}

export function readPageObjectMatrix(objHandle: number): PdfMatrix {
  const ptr = malloc(24);
  try {
    if (!pdfium.FPDFPageObj_GetMatrix(objHandle, ptr)) {
      return [1, 0, 0, 1, 0, 0];
    }
    return [
      getFloat(ptr),
      getFloat(ptr + 4),
      getFloat(ptr + 8),
      getFloat(ptr + 12),
      getFloat(ptr + 16),
      getFloat(ptr + 20),
    ];
  } finally {
    free(ptr);
  }
}

export function readPageObjectBoundsPdf(
  objHandle: number,
): [left: number, bottom: number, right: number, top: number] | null {
  const ptr = malloc(16);
  try {
    if (!pdfium.FPDFPageObj_GetBounds(objHandle, ptr, ptr + 4, ptr + 8, ptr + 12)) {
      return null;
    }
    return [getFloat(ptr), getFloat(ptr + 4), getFloat(ptr + 8), getFloat(ptr + 12)];
  } finally {
    free(ptr);
  }
}

export function readPathSegments(
  count: number,
  getSegment: (index: number) => number,
): PdfPathCommand[] {
  const commands: PdfPathCommand[] = [];
  if (count <= 0) return commands;
  const px = malloc(4);
  const py = malloc(4);
  try {
    let i = 0;
    while (i < count) {
      const seg = getSegment(i);
      const type = pdfium.FPDFPathSegment_GetType(seg);
      const close = pdfium.FPDFPathSegment_GetClose(seg);
      pdfium.FPDFPathSegment_GetPoint(seg, px, py);
      const x = getFloat(px);
      const y = getFloat(py);
      if (type === FPDF_SEGMENT_MOVETO) {
        commands.push({ kind: "M", x, y });
        i += 1;
      } else if (type === FPDF_SEGMENT_LINETO) {
        commands.push({ kind: "L", x, y });
        if (close) commands.push({ kind: "Z" });
        i += 1;
      } else if (type === FPDF_SEGMENT_BEZIERTO && i + 2 < count) {
        const seg2 = getSegment(i + 1);
        const seg3 = getSegment(i + 2);
        pdfium.FPDFPathSegment_GetPoint(seg2, px, py);
        const x2 = getFloat(px);
        const y2 = getFloat(py);
        pdfium.FPDFPathSegment_GetPoint(seg3, px, py);
        const x3 = getFloat(px);
        const y3 = getFloat(py);
        const close3 = pdfium.FPDFPathSegment_GetClose(seg3);
        commands.push({ kind: "C", x1: x, y1: y, x2, y2, x3, y3 });
        if (close3) commands.push({ kind: "Z" });
        i += 3;
      } else {
        i += 1;
      }
    }
  } finally {
    free(px);
    free(py);
  }
  return commands;
}

export function readRgbaColor(
  getter: (r: number, g: number, b: number, a: number) => boolean,
): [number, number, number, number] | null {
  const ptr = malloc(16);
  try {
    if (!getter(ptr, ptr + 4, ptr + 8, ptr + 12)) return null;
    return [getUint32(ptr), getUint32(ptr + 4), getUint32(ptr + 8), getUint32(ptr + 12)];
  } finally {
    free(ptr);
  }
}

export function readBitmapPixels(bitmapHandle: number, targetChannels: 1 | 3 | 4): PdfRaster {
  const width = pdfium.FPDFBitmap_GetWidth(bitmapHandle);
  const height = pdfium.FPDFBitmap_GetHeight(bitmapHandle);
  const srcStride = pdfium.FPDFBitmap_GetStride(bitmapHandle);
  const srcPtr = pdfium.FPDFBitmap_GetBuffer(bitmapHandle);
  const format = pdfium.FPDFBitmap_GetFormat(bitmapHandle);
  const stride = width * targetChannels;
  const pixels = new Uint8Array(stride * height);
  if (width <= 0 || height <= 0 || !srcPtr) {
    return { width: 0, height: 0, channels: targetChannels, stride: 0, pixels: new Uint8Array(0) };
  }
  const src = heapU8();
  if (targetChannels === 1 && format === FPDF_BITMAP_GRAY) {
    for (let y = 0; y < height; y++) {
      const rowStart = srcPtr + y * srcStride;
      pixels.set(src.subarray(rowStart, rowStart + width), y * stride);
    }
    return { width, height, channels: 1, stride, pixels };
  }
  const srcBpp = format === FPDF_BITMAP_BGR ? 3 : format === FPDF_BITMAP_GRAY ? 1 : 4;
  for (let y = 0; y < height; y++) {
    const srcRow = srcPtr + y * srcStride;
    let dst = y * stride;
    for (let x = 0; x < width; x++) {
      const at = srcRow + x * srcBpp;
      if (srcBpp === 1) {
        const g = src[at]!;
        if (targetChannels === 1) {
          pixels[dst++] = g;
        } else if (targetChannels === 3) {
          pixels[dst++] = g;
          pixels[dst++] = g;
          pixels[dst++] = g;
        } else {
          pixels[dst++] = g;
          pixels[dst++] = g;
          pixels[dst++] = g;
          pixels[dst++] = 255;
        }
      } else {
        const b = src[at]!;
        const g = src[at + 1]!;
        const r = src[at + 2]!;
        const a = srcBpp === 4 ? src[at + 3]! : 255;
        if (targetChannels === 1) {
          pixels[dst++] = Math.round(r * 0.299 + g * 0.587 + b * 0.114);
        } else if (targetChannels === 3) {
          pixels[dst++] = r;
          pixels[dst++] = g;
          pixels[dst++] = b;
        } else {
          pixels[dst++] = r;
          pixels[dst++] = g;
          pixels[dst++] = b;
          pixels[dst++] = a;
        }
      }
    }
  }
  return { width, height, channels: targetChannels, stride, pixels };
}

export function renderPageRegion(
  pageHandle: number,
  clip: PdfRect,
  options: {
    readonly scale?: number;
    readonly gray?: boolean;
    readonly alpha?: boolean;
    readonly origin?: boolean;
    readonly flags?: number;
  } = {},
): PdfRaster {
  const scale = options.scale ?? 2;
  const gray = options.gray ?? false;
  const alpha = options.alpha ?? false;
  const origin = options.origin ?? false;
  const channels: 1 | 3 | 4 = gray ? 1 : alpha ? 4 : 3;

  let width: number;
  let height: number;
  let tx: number;
  let ty: number;
  if (origin) {
    width = Math.ceil((clip[2] - clip[0]) * scale);
    height = Math.ceil((clip[3] - clip[1]) * scale);
    tx = -clip[0] * scale;
    ty = -clip[1] * scale;
  } else {
    const x0 = Math.floor(clip[0] * scale);
    const y0 = Math.floor(clip[1] * scale);
    const x1 = Math.ceil(clip[2] * scale);
    const y1 = Math.ceil(clip[3] * scale);
    width = x1 - x0;
    height = y1 - y0;
    tx = -x0;
    ty = -y0;
  }
  if (width <= 0 || height <= 0) {
    return { width: 0, height: 0, channels, stride: 0, pixels: new Uint8Array(0) };
  }

  const format = gray ? FPDF_BITMAP_GRAY : alpha ? FPDF_BITMAP_BGRA : FPDF_BITMAP_BGRX;
  const bitmap = pdfium.FPDFBitmap_CreateEx(width, height, format, 0, 0);
  if (!bitmap) {
    throw new Error(`PDFium FPDFBitmap_CreateEx(${width}, ${height}, ${format}) failed.`);
  }
  const matPtr = malloc(24);
  const clipPtr = malloc(16);
  try {
    pdfium.FPDFBitmap_FillRect(bitmap, 0, 0, width, height, alpha ? 0x00000000 : 0xffffffff);
    setFloat(matPtr, scale);
    setFloat(matPtr + 4, 0);
    setFloat(matPtr + 8, 0);
    setFloat(matPtr + 12, scale);
    setFloat(matPtr + 16, tx);
    setFloat(matPtr + 20, ty);

    setFloat(clipPtr, 0);
    setFloat(clipPtr + 4, 0);
    setFloat(clipPtr + 8, width);
    setFloat(clipPtr + 12, height);

    pdfium.FPDF_RenderPageBitmapWithMatrix(bitmap, pageHandle, matPtr, clipPtr, options.flags ?? 0);
    return readBitmapPixels(bitmap, channels);
  } finally {
    free(matPtr);
    free(clipPtr);
    pdfium.FPDFBitmap_Destroy(bitmap);
  }
}
