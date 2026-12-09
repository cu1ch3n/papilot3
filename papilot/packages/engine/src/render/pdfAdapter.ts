/** Bounding box `[x0, y0, x1, y1]` in page points (top-down coordinate system). */
export type PdfRect = readonly [x0: number, y0: number, x1: number, y1: number];

/** 2D affine transform matrix `[a, b, c, d, e, f]` mapping `(x, y)` to `(ax + cy + e, bx + dy + f)`. */
export type PdfMatrix = readonly [a: number, b: number, c: number, d: number, e: number, f: number];

export type PdfColorSpace = "gray" | "rgb" | "cmyk" | (string & {});

export interface PdfColor {
  readonly space: PdfColorSpace;
  readonly components: ReadonlyArray<number>;
  readonly alpha: number;
}

/**
 * Canonical glyph identity independent of font subset prefixes (e.g. `ABCDEF+CMR10`).
 * Backends fingerprint the rendered glyph outline/bitmap at a canonical scale so font
 * re-subsetting across TeX compilations does not appear as a visual change.
 */
export interface PdfGlyphIdentity {
  readonly fontId: string;
  readonly glyphId: number;
  readonly writingMode: number;
  readonly fingerprint: string;
}

export interface PdfCharBox {
  readonly text: string;
  readonly rect: PdfRect;
  readonly origin?: readonly [number, number] | undefined;
  readonly appearance?: string | undefined;
}

export interface PdfWordBox {
  readonly text: string;
  readonly rect: PdfRect;
}

export interface PdfTextLine {
  readonly text: string;
  readonly rect: PdfRect;
  readonly chars: ReadonlyArray<PdfCharBox>;
}

export interface PdfTextBlock {
  readonly text: string;
  readonly rect: PdfRect;
  readonly lines: ReadonlyArray<PdfTextLine>;
}

export type PdfPathCommand =
  | { readonly kind: "M"; readonly x: number; readonly y: number }
  | { readonly kind: "L"; readonly x: number; readonly y: number }
  | {
      readonly kind: "C";
      readonly x1: number;
      readonly y1: number;
      readonly x2: number;
      readonly y2: number;
      readonly x3: number;
      readonly y3: number;
    }
  | { readonly kind: "Z" };

export interface PdfStrokeStyle {
  readonly lineWidth: number;
  readonly lineCap: number | string;
  readonly lineJoin: number | string;
  readonly miterLimit: number;
  readonly dashPhase: number;
  readonly dashes: ReadonlyArray<number>;
}

export interface PdfTextGlyphRunItem {
  readonly glyph: PdfGlyphIdentity;
  readonly unicode: number;
  readonly matrix: PdfMatrix;
}

/**
 * Backend-agnostic painted drawing objects used by the visual diff (`paint.ts`)
 * and glyph fingerprinting (`glyphs.ts`) layers.
 */
export type PdfPaintObject =
  | {
      readonly kind: "path";
      readonly operation: "fill" | "stroke";
      readonly evenOdd?: boolean | undefined;
      readonly commands: ReadonlyArray<PdfPathCommand>;
      readonly stroke?: PdfStrokeStyle | undefined;
      readonly matrix: PdfMatrix;
      readonly bounds: PdfRect;
      readonly color: PdfColor;
    }
  | {
      readonly kind: "image";
      readonly isMask: boolean;
      readonly width: number;
      readonly height: number;
      readonly contentHash: string;
      readonly matrix: PdfMatrix;
      readonly bounds: PdfRect;
      readonly color?: PdfColor | undefined;
      readonly alpha: number;
    }
  | {
      readonly kind: "text";
      readonly operation: "fill" | "stroke";
      readonly glyphs: ReadonlyArray<PdfTextGlyphRunItem>;
      readonly stroke?: PdfStrokeStyle | undefined;
      readonly matrix: PdfMatrix;
      readonly bounds: PdfRect;
      readonly color: PdfColor;
    }
  | {
      readonly kind: "shade";
      readonly contentHash: string;
      readonly matrix: PdfMatrix;
      readonly bounds: PdfRect;
      readonly alpha: number;
    };

export interface PdfRaster {
  readonly width: number;
  readonly height: number;
  readonly channels: number;
  readonly stride: number;
  readonly pixels: Uint8Array;
}

export interface PdfPngImage {
  readonly bytes: Uint8Array;
  readonly width: number;
  readonly height: number;
}

export interface PdfDestination {
  readonly page: number;
  readonly x: number;
  readonly y: number;
}

export interface PdfOutlineEntry {
  readonly level: number;
  readonly title: string;
  readonly uri: string;
  readonly name: string;
  readonly page: number;
  readonly y: number;
}

export interface PdfPageAdapter {
  readonly number: number;
  readonly label: string;
  readonly bounds: PdfRect;
  readonly width: number;
  readonly blocks: ReadonlyArray<PdfTextBlock>;
  readonly lines: ReadonlyArray<PdfTextLine>;
  readonly words: ReadonlyArray<PdfWordBox>;
  readonly drawings: ReadonlyArray<PdfRect>;
  readonly textInk: ReadonlyArray<PdfRect>;
  text(clip?: PdfRect): string;
  raster(clip: PdfRect, scale?: number, gray?: boolean, origin?: boolean): PdfRaster;
  renderPng(scale?: number): PdfPngImage;
  svg(top: number, bottom: number, left?: number, right?: number): string;
  close(): void;
}

export interface PdfDocumentAdapter {
  readonly length: number;
  readonly outline: ReadonlyArray<PdfOutlineEntry>;
  page(number: number): PdfPageAdapter;
  destination(uri: string): PdfDestination | null;
  close(): void;
}

export interface PdfBackendAdapter {
  readonly name: string;
  open(input: string | Uint8Array): PdfDocumentAdapter;
}
