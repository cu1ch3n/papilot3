import fs from "node:fs";
import * as mupdf from "./mupdfRuntime.ts";
import { glyphShapes } from "./glyphs.ts";
import type {
  PdfBackendAdapter,
  PdfDocumentAdapter,
  PdfPageAdapter,
  PdfPngImage,
} from "./pdfAdapter.ts";
import type { Rect, Span } from "../types.ts";
export { mupdf };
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
// mupdf.js's walk turns each character into a string with String.fromCharCode,
// which keeps only the low 16 bits: math italic 𝐹 (U+1D439) arrives as the
// Hangul syllable 퐹 (U+D439). The JSON export spells every line correctly, one
// code point per character, so a character comes from there whenever the two
// agree on its low 16 bits.
export function walkText(
  text: mupdf.StructuredText,
  walker: Parameters<mupdf.StructuredText["walk"]>[0],
) {
  const lines = (
    JSON.parse(text.asJSON()) as { blocks: { lines?: { text: string }[] }[] }
  ).blocks.flatMap((b) => (b.lines ?? []).map((l) => Array.from(l.text)));
  let next = 0,
    line: string[] = [],
    index = 0;
  text.walk({
    ...walker,
    beginLine: (...args) => {
      line = lines[next++] ?? [];
      index = 0;
      walker.beginLine?.(...args);
    },
    onChar: (c, ...args) => {
      const full = line[index++];
      walker.onChar?.(
        full !== undefined &&
          (full.codePointAt(0)! & 0xffff) === c.charCodeAt(0)
          ? full
          : c,
        ...args,
      );
    },
  });
}
// How light a colour of a shape is, from 0 (black) to 1 (white).
function luminance(color: ArrayLike<number>) {
  const c = Array.from(color);
  if (c.length === 4)
    return (1 - c[0] * 0.3 - c[1] * 0.59 - c[2] * 0.11) * (1 - c[3]);
  if (c.length === 3) return c[0] * 0.3 + c[1] * 0.59 + c[2] * 0.11;
  return c[0] ?? 0;
}
export class PdfPage implements PdfPageAdapter {
  private columns?: boolean;
  private bands?: Span[];
  private inkRects?: Rect[];
  private rulerLines?: Set<Line>;
  raw: mupdf.Page;
  bounds: Rect;
  blocks: TextBlock[] = [];
  lines: Line[] = [];
  words: Word[] = [];
  /** The boxes of the dark shapes and the images the page prints. */
  drawings: Rect[] = [];
  label: string;
  number: number;
  constructor(
    document: mupdf.Document,
    number: number,
    shapeCache = new Map<string, string>(),
  ) {
    this.number = number;
    this.raw = document.loadPage(number);
    this.bounds = this.raw.getBounds();
    this.label = this.raw.getLabel() || String(number + 1);
    const text = this.raw.toStructuredText(
      "preserve-whitespace,preserve-ligatures,vectors,preserve-images",
    );
    const shapes = glyphShapes(this.raw, shapeCache);
    let block: TextBlock, line: Line;
    const rounded = (n: number) => Math.round(n * 1000) / 1000;
    walkText(text, {
      onVector: (rect, _flags, color) => {
        if (luminance(color) < 0.8) this.drawings.push([...rect] as Rect);
      },
      onImageBlock: (rect) => this.drawings.push([...rect] as Rect),
      beginTextBlock: (rect) => {
        block = { rect, text: "", lines: [] };
        this.blocks.push(block);
      },
      beginLine: (rect) => {
        shapes.line();
        line = { rect, text: "", chars: [] };
        block.lines.push(line);
        this.lines.push(line);
      },
      onChar: (c, origin, font, size, quad, color) => {
        const xs = [quad[0], quad[2], quad[4], quad[6]],
          ys = [quad[1], quad[3], quad[5], quad[7]];
        line.chars.push({
          text: c,
          origin: [origin[0], origin[1]],
          appearance: JSON.stringify([
            c.normalize("NFC"),
            shapes.char(c, origin, font) ??
              font.getName().replace(/^[A-Z]{6}\+/, ""),
            rounded(size),
            Array.from(color).map(rounded),
          ]),
          rect: [
            Math.min(...xs),
            Math.min(...ys),
            Math.max(...xs),
            Math.max(...ys),
          ],
        });
        line.text += c;
      },
      endLine: () => {
        block.text += line.text + "\n";
        let word: Word | null = null;
        for (const char of line.chars) {
          if (/\s/u.test(char.text)) word = null;
          else if (word) {
            word.text += char.text;
            word.rect = union(word.rect, char.rect);
          } else {
            word = { text: char.text, rect: [...char.rect] };
            this.words.push(word);
          }
        }
      },
    });
    text.destroy();
  }
  get width() {
    return this.bounds[2] - this.bounds[0];
  }
  /** Regularly spaced line numbers in the outer margin. */
  get lineRulers(): ReadonlySet<Line> {
    if (this.rulerLines) return this.rulerLines;
    const rulers = (this.rulerLines = new Set());
    const prose = this.lines.filter(
      (line) => line.rect[2] - line.rect[0] > this.width * 0.25 &&
        line.text.trim().split(/\s+/).length >= 5,
    );
    if (!prose.length) return rulers;
    const left = Math.min(...prose.map(line => line.rect[0]));
    const right = Math.max(...prose.map(line => line.rect[2]));
    const heights = prose.map(line => line.rect[3] - line.rect[1]).sort((a, b) => a - b);
    const proseHeight = heights[Math.floor(heights.length / 2)];
    const numbers = this.lines.filter(
      (line) => /^\d+$/.test(line.text.trim()) &&
        line.rect[2] - line.rect[0] <= 18 &&
        line.rect[3] - line.rect[1] < proseHeight * 0.85,
    );
    const outer = this.width * 0.15;
    const margins = [
      numbers.filter((line) => line.rect[2] <= Math.min(left - 8, this.bounds[0] + outer)),
      numbers.filter((line) => line.rect[0] >= Math.max(right + 8, this.bounds[2] - outer)),
    ];
    // A numeric label alone says little. A line ruler increments regularly
    // down the side of the page and uses a fixed left or right alignment.
    for (const margin of margins) {
      margin.sort((a, b) => a.rect[1] - b.rect[1]);
      let run: Line[] = [];
      let spacing = 0;
      function finish() {
        if (run.length >= 6) run.forEach((line) => rulers.add(line));
      }
      for (const line of margin) {
        const last = run.at(-1);
        if (!last) {
          run.push(line);
          continue;
        }
        const first = run[0];
        const aligned =
          Math.abs(line.rect[0] - first.rect[0]) < 1.5 ||
          Math.abs(line.rect[2] - first.rect[2]) < 1.5;
        const step = line.rect[1] - last.rect[1];
        if (
          Number(line.text) === Number(last.text) + 1 && aligned && step > 0 &&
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
  // Font metrics describe text layout, but may miss much of a math glyph.
  // Cropping text needs its painted outline instead. Read it only on pages that
  // need crops; keeping it separate also preserves the text's reading order.
  get textInk(): Rect[] {
    if (!this.inkRects) {
      const text = this.raw.toStructuredText("accurate-bboxes"),
        rects: Rect[] = [];
      text.walk({ beginLine: (rect) => rects.push([...rect] as Rect) });
      text.destroy();
      this.inkRects = rects
        .filter((r) => r[3] > r[1])
        .sort((a, b) => a[1] - b[1]);
    }
    return this.inkRects;
  }
  get twoColumns() {
    if (this.columns === undefined) {
      const middle = this.bounds[0] + this.width / 2;
      const prose = this.lines.filter(
        (l) =>
          l.text.trim().split(/\s+/).length >= 5 &&
          l.rect[2] - l.rect[0] > this.width * 0.25,
      );
      const left = prose.filter((l) => l.rect[2] < middle),
        right = prose.filter((l) => l.rect[0] > middle);
      // Lines side by side, and more of them than lines across the middle:
      // a page of one column may set a few lines side by side, as two
      // displays in a row.
      this.columns =
        left.filter((a) =>
          right.some(
            (b) =>
              Math.min(a.rect[3], b.rect[3]) - Math.max(a.rect[1], b.rect[1]) >
              3,
          ),
        ).length >= 3 && 2 * (left.length + right.length) > prose.length;
    }
    return this.columns;
  }
  // On a page with two columns, the heights at which something prints across
  // the gutter between them: a title, an abstract, a wide figure or table.
  // A column's text leaves the gutter blank; a glyph, a dark shape or an
  // image that crosses it inks it.
  get spanning(): Span[] {
    if (this.bands) return this.bands;
    this.bands = [];
    if (!this.twoColumns) return this.bands;
    const middle = this.bounds[0] + this.width / 2,
      gutter = (r: Rect) => r[0] < middle + 4 && r[2] > middle - 4,
      inked: Span[] = [
        ...this.lines.flatMap((l) =>
          l.chars
            .filter((c) => c.text.trim() && gutter(c.rect))
            .map((c): Span => [c.rect[1], c.rect[3]]),
        ),
        ...this.drawings
          .filter(gutter)
          .map((r): Span => [r[1] - 0.5, r[3] + 0.5]),
      ].sort((a, b) => a[0] - b[0]);
    // Inked heights join unless a line of column prose prints between them:
    // an author block or a table may leave the gutter blank on some rows.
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
        (y0 <= last[1] ||
          !prose.some((l) => l.rect[1] >= last[1] - 1 && l.rect[3] <= y0 + 1))
      )
        last[1] = Math.max(last[1], y1);
      else this.bands.push([y0, y1]);
    }
    return this.bands;
  }
  // The half of a page with two columns that a rect lies in, if either.
  private side(rect: Rect) {
    if (!this.twoColumns) return -1;
    const middle = this.bounds[0] + this.width / 2;
    return rect[2] <= middle ? 0 : rect[0] >= middle ? 1 : -1;
  }
  /** The column a rect prints in: -1 on a page without columns, across the
   * gutter, or in a band printed across both columns, such as a cell of a
   * wide table. */
  column(rect: Rect) {
    const side = this.side(rect),
      middle = (rect[1] + rect[3]) / 2;
    return side >= 0 &&
      this.spanning.some(([a, b]) => middle >= a && middle <= b)
      ? -1
      : side;
  }
  columnBounds(column: number): [number, number] {
    const middle = this.bounds[0] + this.width / 2;
    return column === 0
      ? [this.bounds[0], middle]
      : column === 1
        ? [middle, this.bounds[2]]
        : [this.bounds[0], this.bounds[2]];
  }
  get height() {
    return this.bounds[3] - this.bounds[1];
  }
  search(needle: string): Rect[] {
    return this.raw
      .search(needle, {})
      .flat()
      .map((q) => [
        Math.min(q[0], q[2], q[4], q[6]),
        Math.min(q[1], q[3], q[5], q[7]),
        Math.max(q[0], q[2], q[4], q[6]),
        Math.max(q[1], q[3], q[5], q[7]),
      ]);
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
  // With `origin`, the clip's corner is pixel (0, 0) exactly, so the same
  // content renders to the same pixels wherever it sits on the page; else
  // the page's own pixel grid, which shifts content by a fraction of a pixel.
  private displayList?: mupdf.DisplayList;
  raster(clip: Rect, scale = 2, gray = false, origin = false): Raster {
    const matrix: mupdf.Matrix = origin
        ? [scale, 0, 0, scale, -clip[0] * scale, -clip[1] * scale]
        : [scale, 0, 0, scale, 0, 0],
      rect: Rect = origin
        ? [
            0,
            0,
            Math.ceil((clip[2] - clip[0]) * scale),
            Math.ceil((clip[3] - clip[1]) * scale),
          ]
        : [
            Math.floor(clip[0] * scale),
            Math.floor(clip[1] * scale),
            Math.ceil(clip[2] * scale),
            Math.ceil(clip[3] * scale),
          ],
      pixmap = new mupdf.Pixmap(
        gray ? mupdf.ColorSpace.DeviceGray : mupdf.ColorSpace.DeviceRGB,
        rect,
        false,
      );
    pixmap.clear(255);
    const device = new mupdf.DrawDevice(mupdf.Matrix.identity, pixmap);
    (this.displayList ??= this.raw.toDisplayList()).run(device, matrix);
    device.close();
    device.destroy();
    const result = {
      width: pixmap.getWidth(),
      height: pixmap.getHeight(),
      channels: pixmap.getNumberOfComponents(),
      stride: pixmap.getStride(),
      pixels: new Uint8Array(pixmap.getPixels()),
    };
    pixmap.destroy();
    return result;
  }
  renderPng(scale = 2): PdfPngImage {
    const pixmap = this.raw.toPixmap(
      mupdf.Matrix.scale(scale, scale),
      mupdf.ColorSpace.DeviceRGB,
      false,
    );
    try {
      return {
        bytes: new Uint8Array(pixmap.asPNG()),
        width: pixmap.getWidth(),
        height: pixmap.getHeight(),
      };
    } finally {
      pixmap.destroy();
    }
  }
  svg(top: number, bottom: number, left = 0, right = this.width) {
    const buffer = new mupdf.Buffer(),
      writer = new mupdf.DocumentWriter(buffer, "svg", "text=path"),
      device = writer.beginPage([0, 0, right - left, bottom - top]);
    this.raw.run(device, [1, 0, 0, 1, -left, -top]);
    writer.endPage();
    writer.close();
    // mupdf gives every glyph a data-text attribute, which nothing reads.
    // A glyph whose name maps to a control character (ZapfDingbats' ✗ is
    // "a23", read as U+0017) is written as a reference XML forbids, and
    // the browser then drops the whole image.
    const svg = buffer.asString().replace(/ data-text="[^"]*"/g, "");
    device.destroy();
    writer.destroy();
    buffer.destroy();
    return svg;
  }
  close() {
    this.displayList?.destroy();
    this.raw.destroy();
  }
}
export class PdfDocument implements PdfDocumentAdapter {
  raw: mupdf.Document;
  private pages = new Map<number, PdfPage>();
  outline: OutlineEntry[] = [];
  constructor(input: string | Uint8Array) {
    this.raw = mupdf.Document.openDocument(
      typeof input === "string" ? fs.readFileSync(input) : input,
      "application/pdf",
    );
    const walk = (
      items: NonNullable<ReturnType<mupdf.Document["loadOutline"]>>,
      level: number,
    ) => {
      for (const item of items) {
        const uri = item.uri ?? "",
          dest = this.destination(uri);
        this.outline.push({
          level,
          title: item.title ?? "",
          uri,
          name:
            new URLSearchParams(uri.replace(/^#/, "")).get("nameddest") ?? "",
          page: dest?.page ?? item.page ?? -1,
          y: dest?.y ?? 0,
        });
        if (item.down) walk(item.down, level + 1);
      }
    };
    walk(this.raw.loadOutline() ?? [], 1);
  }
  get length() {
    return this.raw.countPages();
  }
  private shapeCache = new Map<string, string>();
  page(number: number) {
    if (!this.pages.has(number))
      this.pages.set(number, new PdfPage(this.raw, number, this.shapeCache));
    return this.pages.get(number)!;
  }
  destination(uri: string) {
    if (!uri) return null;
    try {
      const dest = this.raw.resolveLinkDestination(uri);
      return dest.page >= 0
        ? {
            page: dest.page,
            y: Number.isFinite(dest.y) ? dest.y : 0,
            x: Number.isFinite(dest.x) ? dest.x : 0,
          }
        : null;
    } catch {
      return null;
    }
  }
  close() {
    for (const page of this.pages.values()) page.close();
    this.raw.destroy();
  }
}

export const mupdfPdfBackend: PdfBackendAdapter = {
  name: "mupdf",
  open: (input) => new PdfDocument(input),
};
