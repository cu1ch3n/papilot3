import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";
import { PDFDocument, PDFName } from "@cantoo/pdf-lib";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { PdfDocument } from "../src/render/pdf.ts";
import {
  MAX_METADATA_STREAM_DECODED_BYTES,
  PdfInspector,
  collectCMapCollisions,
  decodePdfStreamBytes,
} from "../src/render/pdfInspect.ts";
import { paintChanges } from "../src/render/paint.ts";
import {
  anchorClipPad,
  float32SnapQuantum,
  free,
  getInt32,
  malloc,
  pdfium,
  withInactiveObjects,
} from "../src/render/pdfiumRuntime.ts";
import { buildPdfFixture } from "./pdfFixture.ts";

const docs: PdfDocument[] = [];
const tempDirs: string[] = [];

afterEach(() => {
  for (const doc of docs.splice(0)) doc.close();
  for (const dir of tempDirs.splice(0)) NodeFS.rmSync(dir, { recursive: true, force: true });
});

function openPdf(bytes: Uint8Array): PdfDocument {
  const doc = new PdfDocument(bytes);
  docs.push(doc);
  return doc;
}

function compileLatex(texSource: string): Uint8Array {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "papilot-pdfium-reg-"));
  tempDirs.push(dir);
  NodeFS.writeFileSync(NodePath.join(dir, "doc.tex"), texSource, "utf8");
  NodeChildProcess.execFileSync(
    "pdflatex",
    ["-interaction=nonstopmode", "-halt-on-error", "doc.tex"],
    {
      cwd: dir,
      stdio: "pipe",
    },
  );
  // Run twice when hyperref/outlines are used so bookmarks populate.
  if (texSource.includes("hyperref")) {
    NodeChildProcess.execFileSync(
      "pdflatex",
      ["-interaction=nonstopmode", "-halt-on-error", "doc.tex"],
      {
        cwd: dir,
        stdio: "pipe",
      },
    );
  }
  return NodeFS.readFileSync(NodePath.join(dir, "doc.pdf"));
}

function buildRawPdf(objects: ReadonlyArray<string>): Uint8Array {
  let out = "%PDF-1.4\n";
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(out.length);
    out += `${obj}\n`;
  }
  const xrefOffset = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) {
    out += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  out += `trailer << /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

function decodePngRgba(pngBytes: Uint8Array): {
  readonly width: number;
  readonly height: number;
  readonly pixels: Uint8Array;
} {
  const view = new DataView(pngBytes.buffer, pngBytes.byteOffset, pngBytes.byteLength);
  let width = 0;
  let height = 0;
  let colorType = 0;
  const idatChunks: Uint8Array[] = [];
  let offset = 8;
  while (offset + 8 <= pngBytes.byteLength) {
    const length = view.getUint32(offset);
    const type = String.fromCharCode(
      pngBytes[offset + 4]!,
      pngBytes[offset + 5]!,
      pngBytes[offset + 6]!,
      pngBytes[offset + 7]!,
    );
    const data = pngBytes.subarray(offset + 8, offset + 8 + length);
    if (type === "IHDR") {
      width = view.getUint32(offset + 8);
      height = view.getUint32(offset + 12);
      colorType = pngBytes[offset + 17]!;
    } else if (type === "IDAT") {
      idatChunks.push(data);
    } else if (type === "IEND") {
      break;
    }
    offset += 12 + length;
  }
  const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : 1;
  const raw = NodeZlib.inflateSync(Buffer.concat(idatChunks));
  const stride = width * channels;
  const pixels = new Uint8Array(width * height * channels);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]!;
    const srcStart = y * (stride + 1) + 1;
    const dstStart = y * stride;
    for (let i = 0; i < stride; i++) {
      const x = raw[srcStart + i]!;
      const a = i >= channels ? pixels[dstStart + i - channels]! : 0;
      const b = y > 0 ? pixels[dstStart - stride + i]! : 0;
      const c = y > 0 && i >= channels ? pixels[dstStart - stride + i - channels]! : 0;
      let val = x;
      if (filter === 1) val = (x + a) & 0xff;
      else if (filter === 2) val = (x + b) & 0xff;
      else if (filter === 3) val = (x + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        const pr = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
        val = (x + pr) & 0xff;
      }
      pixels[dstStart + i] = val;
    }
  }
  return { width, height, pixels };
}

function extractFirstSvgPng(svg: string): ReturnType<typeof decodePngRgba> | null {
  const match = svg.match(/href="data:image\/png;base64,([^"]+)"/);
  if (!match?.[1]) return null;
  return decodePngRgba(Buffer.from(match[1], "base64"));
}

describe("PDFium backend regressions", () => {
  it("applies rotation and CropBox consistently across text, search, drawings, destinations, and SVG (pdfLaTeX)", () => {
    const pdfBytes = compileLatex(String.raw`\documentclass{article}
\usepackage[letterpaper,left=160pt,top=80pt]{geometry}
\usepackage{hyperref}
\pagestyle{empty}
\pdfpageattr{/Rotate 90 /CropBox [60 80 550 730]}
\begin{document}
\section{RotatedHeading}
HELLO \rule{40pt}{4pt}
\end{document}
`);
    const doc = openPdf(pdfBytes);
    const page = doc.page(0);

    expect(page.width).toBeCloseTo(650, 0);
    expect(page.height).toBeCloseTo(490, 0);

    const word = page.words.find((w) => w.text.includes("HELLO"));
    expect(word).toBeDefined();
    // Displayed coordinates must sit inside [0, 650] x [0, 490] — never negative or unrotated.
    expect(word!.rect[0]).toBeGreaterThan(0);
    expect(word!.rect[1]).toBeGreaterThan(0);
    expect(word!.rect[2]).toBeLessThan(page.width);
    expect(word!.rect[3]).toBeLessThan(page.height);
    // Word runs vertically downwards on a /Rotate 90 page (taller than wide).
    expect(word!.rect[3] - word!.rect[1]).toBeGreaterThan(word!.rect[2] - word!.rect[0]);

    // Compare word bbox against actual dark pixels in the rendered raster.
    const raster = page.raster(page.bounds, 1, true, true);
    const [wx0, wy0, wx1, wy1] = word!.rect;
    let darkInsideWord = 0;
    for (
      let y = Math.max(0, Math.floor(wy0) - 2);
      y <= Math.min(raster.height - 1, Math.ceil(wy1) + 2);
      y++
    ) {
      for (
        let x = Math.max(0, Math.floor(wx0) - 2);
        x <= Math.min(raster.width - 1, Math.ceil(wx1) + 2);
        x++
      ) {
        if (raster.pixels[y * raster.stride + x]! < 200) darkInsideWord++;
      }
    }
    expect(darkInsideWord).toBeGreaterThan(20);

    // Search must match the displayed word bbox.
    const hits = page.search("HELLO");
    expect(hits.length).toBeGreaterThanOrEqual(1);
    expect(hits[0]![0]).toBeCloseTo(word!.rect[0], 0);
    expect(hits[0]![1]).toBeCloseTo(word!.rect[1], 0);
    expect(hits[0]![2]).toBeCloseTo(word!.rect[2], 0);
    expect(hits[0]![3]).toBeCloseTo(word!.rect[3], 0);

    // Drawings (\rule{40pt}{4pt}) must also sit inside displayed bounds.
    expect(page.drawings.length).toBeGreaterThanOrEqual(1);
    for (const d of page.drawings) {
      expect(d[0]).toBeGreaterThanOrEqual(0);
      expect(d[1]).toBeGreaterThanOrEqual(0);
      expect(d[2]).toBeLessThanOrEqual(page.width);
      expect(d[3]).toBeLessThanOrEqual(page.height);
    }

    // Outline destination must resolve into displayed coordinates.
    expect(doc.outline.length).toBeGreaterThanOrEqual(1);
    expect(doc.outline[0]!.y).toBeGreaterThanOrEqual(0);
    expect(doc.outline[0]!.y).toBeLessThanOrEqual(page.height);

    // Full-page SVG must not be blank and must place glyphs inside the [0,650]x[0,490] viewport.
    const svg = page.svg(0, page.height, 0, page.width);
    expect(svg).toContain("<use ");
    const transforms = [...svg.matchAll(/transform="matrix\(([^)]+)\)"/g)].map((m) =>
      m[1]!.split(/\s+/).map(Number),
    );
    expect(transforms.length).toBeGreaterThan(5);
    for (const m of transforms) {
      expect(m[4]!).toBeGreaterThan(0);
      expect(m[4]!).toBeLessThan(page.width);
      expect(m[5]!).toBeGreaterThan(0);
      expect(m[5]!).toBeLessThan(page.height);
    }
  });

  it("distinguishes visibly different glyphs mapped to the same Unicode via /ToUnicode and keeps fingerprints translation-independent", () => {
    const makeCollisionPdf = (
      x1: number,
      y1: number,
      x2: number,
      y2: number,
      sameTextObj = false,
    ) => {
      const cmap = `/CIDInit /ProcSet findresource begin
12 dict begin
begincmap
/CMapType 2 def
1 begincodespacerange
<00> <FF>
endcodespacerange
2 beginbfchar
<41> <0058>
<42> <0058>
endbfchar
endcmap
CMapName currentdict /CMap defineresource pop
end
end`;
      const content = sameTextObj
        ? `BT /F1 20 Tf ${x1} ${y1} Td (A B) Tj ET`
        : `BT /F1 20 Tf ${x1} ${y1} Td (A) Tj ET\nBT /F1 20 Tf ${x2} ${y2} Td (B) Tj ET`;
      return buildRawPdf([
        `1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj`,
        `2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj`,
        `3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Resources << /Font << /F1 4 0 R >> >> /Contents 6 0 R >> endobj`,
        `4 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica /ToUnicode 5 0 R >> endobj`,
        `5 0 obj << /Length ${cmap.length} >>\nstream\n${cmap}\nendstream\nendobj`,
        `6 0 obj << /Length ${content.length} >>\nstream\n${content}\nendstream\nendobj`,
      ]);
    };

    // Two distinct glyphs ("A" and "B") inside ONE text object both mapped to "X".
    const docSameObj = openPdf(makeCollisionPdf(20, 100, 60, 100, true));
    const pageSame = docSameObj.page(0);
    const xChars = pageSame.lines.flatMap((l) => l.chars).filter((c) => c.text === "X");
    expect(xChars).toHaveLength(2);
    expect(xChars[0]!.appearance).toBeDefined();
    expect(xChars[1]!.appearance).toBeDefined();
    expect(xChars[0]!.appearance).not.toBe(xChars[1]!.appearance);

    // SVG must NOT emit two identical `<use href="#g1"/>` sharing the same glyph path.
    const svg = pageSame.svg(0, pageSame.height, 0, pageSame.width);
    const images = [...svg.matchAll(/<image href="data:image\/png;base64,([^"]+)"/g)];
    expect(images).toHaveLength(2);
    expect(images[0]![1]).not.toBe(images[1]![1]);

    // Translation invariance across fractional offsets.
    const docPos1 = openPdf(makeCollisionPdf(20, 100, 60, 100, false));
    const docPos2 = openPdf(makeCollisionPdf(37.3, 142.7, 91.6, 188.2, false));
    const c1 = docPos1
      .page(0)
      .lines.flatMap((l) => l.chars)
      .filter((c) => c.text === "X");
    const c2 = docPos2
      .page(0)
      .lines.flatMap((l) => l.chars)
      .filter((c) => c.text === "X");
    expect(c1).toHaveLength(2);
    expect(c2).toHaveLength(2);
    expect(c1[0]!.appearance).not.toBe(c1[1]!.appearance);
    expect(c1[0]!.appearance).toBe(c2[0]!.appearance);
    expect(c1[1]!.appearance).toBe(c2[1]!.appearance);
  });

  it("intersects nested successive SVG clips via nested <clipPath> groups instead of unioning", () => {
    // Two opposing triangles clipping a 200x200 square intersect into a central diamond.
    const content = [
      "q",
      "20 20 m 180 20 l 100 180 l h W n",
      "20 180 m 180 180 l 100 20 l h W n",
      "0 0 0 rg 0 0 200 200 re f",
      "Q",
    ].join("\n");
    const doc = openPdf(
      buildRawPdf([
        `1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj`,
        `2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj`,
        `3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R >> endobj`,
        `4 0 obj << /Length ${content.length} >>\nstream\n${content}\nendstream\nendobj`,
      ]),
    );
    const svg = doc.page(0).svg(0, 200, 0, 200);
    const clipPaths = [...svg.matchAll(/<clipPath id="(c\d+)">([\s\S]*?)<\/clipPath>/g)];
    // Must emit TWO separate <clipPath> definitions, each containing a single <path>,
    // nested via `<g clip-path="url(#c1)"><g clip-path="url(#c2)">` so SVG intersects them.
    expect(clipPaths).toHaveLength(2);
    for (const cp of clipPaths) {
      const innerPaths = [...cp[2]!.matchAll(/<path /g)];
      expect(innerPaths).toHaveLength(1);
    }
    expect(svg).toMatch(/<g clip-path="url\(#c1\)"><g clip-path="url\(#c2\)">/);
  });

  it("honors transparency group opacity and blend modes in SVG", () => {
    const formContent = "1 0 0 rg 0 0 100 100 re f\n";
    const pageContent = "q /GS1 gs 1 0 0 1 50 50 cm /Fm1 Do Q\n";
    const doc = openPdf(
      buildRawPdf([
        `1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj`,
        `2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj`,
        `3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << /ExtGState << /GS1 << /Type /ExtGState /ca 0.25 /CA 0.25 >> >> /XObject << /Fm1 4 0 R >> >> /Contents 5 0 R >> endobj`,
        `4 0 obj << /Type /XObject /Subtype /Form /BBox [0 0 100 100] /Group << /S /Transparency /CS /DeviceRGB >> /Length ${formContent.length} >>\nstream\n${formContent}\nendstream\nendobj`,
        `5 0 obj << /Length ${pageContent.length} >>\nstream\n${pageContent}\nendstream\nendobj`,
      ]),
    );
    const svg = doc.page(0).svg(0, 200, 0, 200);
    // Must NOT emit an opaque red <path fill="#ff0000"/>.
    expect(svg).not.toContain('fill="#ff0000"');
    const decoded = extractFirstSvgPng(svg);
    expect(decoded).not.toBeNull();
    const cx = Math.floor(decoded!.width / 2);
    const cy = Math.floor(decoded!.height / 2);
    const at = (cy * decoded!.width + cx) * 4;
    expect(decoded!.pixels[at]!).toBeGreaterThan(240);
    expect(decoded!.pixels[at + 1]!).toBeLessThan(15);
    expect(decoded!.pixels[at + 2]!).toBeLessThan(15);
    expect(decoded!.pixels[at + 3]!).toBeGreaterThanOrEqual(58);
    expect(decoded!.pixels[at + 3]!).toBeLessThanOrEqual(70);

    // Non-Normal blend mode: blue square with /BM /Multiply over red square must darken to black.
    const blendPage = "q 1 0 0 rg 20 20 100 100 re f Q\nq /BM1 gs 0 0 1 rg 50 50 100 100 re f Q\n";
    const blendDoc = openPdf(
      buildRawPdf([
        `1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj`,
        `2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj`,
        `3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << /ExtGState << /BM1 << /Type /ExtGState /BM /Multiply >> >> >> /Contents 4 0 R >> endobj`,
        `4 0 obj << /Length ${blendPage.length} >>\nstream\n${blendPage}\nendstream\nendobj`,
      ]),
    );
    const blendSvg = blendDoc.page(0).svg(0, 200, 0, 200);
    const blendPng = extractFirstSvgPng(blendSvg);
    expect(blendPng).not.toBeNull();
    // Top-left quadrant of the blue square overlaps the red square -> Multiply(red, blue) = black.
    const bx = Math.floor(blendPng!.width * 0.25);
    const by = Math.floor(blendPng!.height * 0.75);
    const bAt = (by * blendPng!.width + bx) * 4;
    expect(blendPng!.pixels[bAt]!).toBeLessThan(20);
    expect(blendPng!.pixels[bAt + 1]!).toBeLessThan(20);
    expect(blendPng!.pixels[bAt + 2]!).toBeLessThan(20);
    expect(blendPng!.pixels[bAt + 3]!).toBeGreaterThan(240);
  });

  it("renders visible /Square annotations in both PNG and SVG", async () => {
    const pdf = await PDFDocument.create();
    const p = pdf.addPage([200, 200]);
    const annot = pdf.context.obj({
      Type: PDFName.of("Annot"),
      Subtype: PDFName.of("Square"),
      Rect: [20, 40, 120, 140],
      C: [1, 0, 0],
      IC: [0, 0, 1],
      BS: { W: 2 },
      F: 4,
    });
    p.node.set(PDFName.of("Annots"), pdf.context.obj([pdf.context.register(annot)]));
    const doc = openPdf(await pdf.save());
    const page = doc.page(0);

    // PNG / raster must contain the visible square annotation (not blank white).
    const png = page.renderPng(1);
    const decoded = decodePngRgba(png.bytes);
    let coloredPixels = 0;
    for (let i = 0; i < decoded.pixels.length; i += 3) {
      if (
        decoded.pixels[i]! < 245 ||
        decoded.pixels[i + 1]! < 245 ||
        decoded.pixels[i + 2]! < 245
      ) {
        coloredPixels++;
      }
    }
    expect(coloredPixels).toBeGreaterThan(5000);

    // SVG must also render the annotation.
    const svg = page.svg(0, page.height, 0, page.width);
    const svgAnnotImg = extractFirstSvgPng(svg);
    expect(svgAnnotImg).not.toBeNull();
    let opaquePixels = 0;
    for (let i = 3; i < svgAnnotImg!.pixels.length; i += 4) {
      if (svgAnnotImg!.pixels[i]! > 0) opaquePixels++;
    }
    expect(opaquePixels).toBeGreaterThan(5000);
  });

  it("classifies 10pt two-column pdfLaTeX prose with a 15pt gutter as two columns", () => {
    const paragraph =
      "Scientific typesetting requires accurate column detection even when the inter-column gutter is narrow relative to the body font size. ".repeat(
        18,
      );
    // Row-ordered two-column 10pt prose with an exact 15pt gutter between justified columns.
    const rowLines = Array.from(
      { length: 12 },
      (_, i) =>
        `\\makebox[220pt][s]{Left column prose sentence number ${i + 1} text}\\hspace{15pt}\\makebox[220pt][s]{Right column prose sentence number ${i + 1} text}\\\\`,
    ).join("\n");
    const rowOrderedBytes = compileLatex(String.raw`\documentclass[10pt]{article}
\usepackage[letterpaper,left=78pt,right=78pt,top=72pt]{geometry}
\pagestyle{empty}
\begin{document}
\noindent
${rowLines}
\end{document}
`);
    const rowDoc = openPdf(rowOrderedBytes);
    const rowPage = rowDoc.page(0);
    expect(rowPage.twoColumns).toBe(true);
    const rowMid = rowPage.width / 2;
    expect(rowPage.lines.filter((l) => l.rect[2] < rowMid).length).toBeGreaterThanOrEqual(10);
    expect(rowPage.lines.filter((l) => l.rect[0] > rowMid).length).toBeGreaterThanOrEqual(10);

    // Standard twocolumn class with 15pt columnsep.
    const pdfBytes = compileLatex(String.raw`\documentclass[10pt,twocolumn]{article}
\usepackage[margin=0.75in]{geometry}
\setlength{\columnsep}{15pt}
\pagestyle{empty}
\begin{document}
${paragraph}

${paragraph}
\end{document}
`);
    const doc = openPdf(pdfBytes);
    const page = doc.page(0);
    expect(page.twoColumns).toBe(true);
    const mid = page.width / 2;
    const leftLines = page.lines.filter((l) => l.rect[2] < mid);
    const rightLines = page.lines.filter((l) => l.rect[0] > mid);
    expect(leftLines.length).toBeGreaterThanOrEqual(10);
    expect(rightLines.length).toBeGreaterThanOrEqual(10);

    // Sanity check: single-column justified prose remains single-column.
    const singleBytes = compileLatex(String.raw`\documentclass[10pt]{article}
\usepackage[margin=1in]{geometry}
\pagestyle{empty}
\begin{document}
${paragraph}
\end{document}
`);
    const singleDoc = openPdf(singleBytes);
    expect(singleDoc.page(0).twoColumns).toBe(false);
  });

  it("finds supplementary-plane characters (UTF-16 surrogate pairs like emoji) via page.search()", () => {
    const cmap = `/CIDInit /ProcSet findresource begin
12 dict begin
begincmap
/CMapType 2 def
1 begincodespacerange
<00> <FF>
endcodespacerange
1 beginbfchar
<41> <D83DDE00>
endbfchar
endcmap
CMapName currentdict /CMap defineresource pop
end
end`;
    const content = "BT /F1 14 Tf 20 100 Td (A A) Tj ET";
    const doc = openPdf(
      buildRawPdf([
        `1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj`,
        `2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj`,
        `3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << /Font << /F1 4 0 R >> >> /Contents 6 0 R >> endobj`,
        `4 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica /ToUnicode 5 0 R >> endobj`,
        `5 0 obj << /Length ${cmap.length} >>\nstream\n${cmap}\nendstream\nendobj`,
        `6 0 obj << /Length ${content.length} >>\nstream\n${content}\nendstream\nendobj`,
      ]),
    );
    const page = doc.page(0);
    expect(page.text()).toContain("😀");
    const hits = page.search("😀");
    expect(hits).toHaveLength(2);
    expect(hits[0]![0]).toBeLessThan(hits[1]![0]);
  });

  it("preserves previously-inactive page objects across selective rendering", () => {
    const content = [
      "q 1 0 0 rg 10 10 40 40 re f Q",
      "q 0 1 0 rg 60 10 40 40 re f Q",
      "BT /F1 12 Tf 110 20 Td (Hi) Tj ET",
    ].join("\n");
    const doc = buildPdfFixture((builder) => {
      const font = builder.standardFont("Helvetica");
      builder.addPage({
        bounds: [0, 0, 200, 200],
        resources: { Font: { F1: font } },
        content,
      });
    });
    docs.push(doc);
    const other = buildPdfFixture((builder) => {
      const font = builder.standardFont("Helvetica");
      builder.addPage({
        bounds: [0, 0, 200, 200],
        resources: { Font: { F1: font } },
        content: "q 1 0 0 rg 10 10 40 40 re f Q",
      });
    });
    docs.push(other);

    const page = doc.page(0);
    expect(pdfium.FPDFPage_CountObjects(page.pageHandle)).toBe(3);
    const obj0 = pdfium.FPDFPage_GetObject(page.pageHandle, 0);
    const obj1 = pdfium.FPDFPage_GetObject(page.pageHandle, 1);
    const obj2 = pdfium.FPDFPage_GetObject(page.pageHandle, 2);

    // Mark the text object (obj2) inactive before selective rendering in paintChanges and withInactiveObjects.
    pdfium.FPDFPageObj_SetIsActive(obj2, false);
    paintChanges(doc, other);
    withInactiveObjects([obj0, obj1, obj2], () => {});

    const ptr = malloc(4);
    try {
      expect(pdfium.FPDFPageObj_GetIsActive(obj0, ptr)).toBe(true);
      expect(getInt32(ptr)).toBe(1);
      expect(pdfium.FPDFPageObj_GetIsActive(obj1, ptr)).toBe(true);
      expect(getInt32(ptr)).toBe(1);
      expect(pdfium.FPDFPageObj_GetIsActive(obj2, ptr)).toBe(true);
      expect(getInt32(ptr)).toBe(0);
    } finally {
      free(ptr);
    }
  });

  it("maintains translation invariance across small, standard, and large page scales", () => {
    // Derived tolerances scale with page coordinate magnitude rather than staying fixed constants.
    expect(float32SnapQuantum(200)).toBeLessThanOrEqual(float32SnapQuantum(612));
    expect(float32SnapQuantum(612)).toBeLessThanOrEqual(float32SnapQuantum(5000));
    expect(anchorClipPad(5000, 2)).toBeGreaterThan(anchorClipPad(200, 2));

    for (const [size, dx, dy] of [
      [200, 17.37, 33.75],
      [612, 41.25, 83.75],
      [3000, 127.43, 219.87],
    ] as const) {
      const makeDoc = (ox: number, oy: number) =>
        buildPdfFixture((builder) => {
          const font = builder.standardFont("Helvetica");
          const content = [
            `q 0.2 0.4 0.8 rg ${ox} ${oy} 60 30 re f Q`,
            `BT /F1 12 Tf ${ox + 5} ${oy + 10} Td (Label) Tj ET`,
          ].join("\n");
          builder.addPage({
            bounds: [0, 0, size, size],
            resources: { Font: { F1: font } },
            content,
          });
        });

      const a = makeDoc(20, 20);
      const b = makeDoc(20 + dx, 20 + dy);
      docs.push(a, b);
      const ca = a.page(0).lines[0]!.chars;
      const cb = b.page(0).lines[0]!.chars;
      expect(ca.length).toBe(cb.length);
      const pad = anchorClipPad(size, 2);
      for (let i = 0; i < ca.length; i++) {
        const ra = ca[i]!.rect;
        const rb = cb[i]!.rect;
        const pa = a
          .page(0)
          .raster([ra[0] - pad, ra[1] - pad, ra[2] + pad, ra[3] + pad], 2, false, true);
        const pb = b
          .page(0)
          .raster([rb[0] - pad, rb[1] - pad, rb[2] + pad, rb[3] + pad], 2, false, true);
        expect(pa.width).toBe(pb.width);
        expect(pa.height).toBe(pb.height);
        expect(Buffer.compare(pa.pixels, pb.pixels)).toBe(0);
      }
      const anchors = ca.map((c, i) => ({
        before: { page: 0, rect: c.rect, appearance: c.appearance },
        after: { page: 0, rect: cb[i]!.rect, appearance: cb[i]!.appearance },
      }));
      // A pure translation of identical paint + text must not emit spurious paint changes.
      const effects = paintChanges(a, b, anchors);
      expect(effects).toHaveLength(0);
    }
  });

  it("decodes /ToUnicode CMaps through ASCIIHexDecode, ASCII85, RunLength, LZW, Flate predictors, and filter arrays (HIGH 3)", () => {
    const cmap = [
      "/CIDInit /ProcSet findresource begin",
      "12 dict begin",
      "begincmap",
      "/CIDSystemInfo << /Registry (Test) /Ordering (UCS) /Supplement 0 >> def",
      "/CMapName /Test-UCS def",
      "/CMapType 2 def",
      "1 begincodespacerange",
      "<00> <FF>",
      "endcodespacerange",
      "2 beginbfchar",
      "<48> <0058>",
      "<4E> <0058>",
      "endbfchar",
      "endcmap",
      "CMapName currentdict /CMap defineresource pop",
      "end",
      "end",
    ].join("\n");

    // 1. ASCIIHexDecode-encoded /ToUnicode CMap on Helvetica H and N mapped to the same Unicode X.
    const asciiHexCmap = `${Buffer.from(cmap, "latin1").toString("hex")}>\n`;
    const content = "BT /F1 20 Tf 30 120 Td (H) Tj 60 0 Td (N) Tj ET\n";
    const hexDoc = openPdf(
      buildRawPdf([
        `1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj`,
        `2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj`,
        `3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 240 200] /Resources << /Font << /F1 4 0 R >> >> /Contents 6 0 R >> endobj`,
        `4 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica /ToUnicode 5 0 R >> endobj`,
        `5 0 obj << /Filter /ASCIIHexDecode /Length ${asciiHexCmap.length} >>\nstream\n${asciiHexCmap}\nendstream\nendobj`,
        `6 0 obj << /Length ${content.length} >>\nstream\n${content}\nendstream\nendobj`,
      ]),
    );

    const page = hexDoc.page(0);
    const nonSpaceChars = page.lines.flatMap((l) => l.chars).filter((c) => c.text.trim() !== "");
    expect(nonSpaceChars).toHaveLength(2);
    expect(nonSpaceChars[0]!.text).toBe("X");
    expect(nonSpaceChars[1]!.text).toBe("X");
    expect(nonSpaceChars[0]!.appearance).not.toBe(nonSpaceChars[1]!.appearance);
    const svg = page.svg(0, 200, 0, 240);
    // H and N must NOT share a single `<use href="#g1"/>` glyph definition.
    expect([...svg.matchAll(/<use [^>]*href="#g1"/g)]).toHaveLength(0);

    // 2. Chained filter array: [/ASCIIHexDecode /FlateDecode] on /ToUnicode.
    const flateBytes = NodeZlib.deflateSync(Buffer.from(cmap, "latin1"));
    const chainedHex = `${flateBytes.toString("hex")}>\n`;
    const chainedDoc = openPdf(
      buildRawPdf([
        `1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj`,
        `2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj`,
        `3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 240 200] /Resources << /Font << /F1 4 0 R >> >> /Contents 6 0 R >> endobj`,
        `4 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica /ToUnicode 5 0 R >> endobj`,
        `5 0 obj << /Filter [/ASCIIHexDecode /FlateDecode] /Length ${chainedHex.length} >>\nstream\n${chainedHex}\nendstream\nendobj`,
        `6 0 obj << /Length ${content.length} >>\nstream\n${content}\nendstream\nendobj`,
      ]),
    );
    const chainedChars = chainedDoc
      .page(0)
      .lines.flatMap((l) => l.chars)
      .filter((c) => c.text.trim() !== "");
    expect(chainedChars).toHaveLength(2);
    expect(chainedChars[0]!.appearance).not.toBe(chainedChars[1]!.appearance);

    // 3. Direct filter checks: ASCII85Decode, RunLengthDecode, LZWDecode, FlateDecode + PNG Sub predictor.
    // "Hello world!" in ASCII85: 87cURD]j7BEbo80~>
    const a85 = Buffer.from("87cURD]j7BEbo80~>", "latin1");
    expect(
      Buffer.from(
        decodePdfStreamBytes(a85, new Map([["Filter", "/ASCII85Decode"]]), 1024, {
          remaining: 4096,
        }).bytes!,
      ).toString("latin1"),
    ).toBe("Hello world!");

    // RunLengthDecode: copy 3 bytes "ABC" (len=2), repeat 'Z' 4 times (257-4=253), EOD (128).
    const rl = Uint8Array.from([2, 0x41, 0x42, 0x43, 253, 0x5a, 128]);
    expect(
      Buffer.from(
        decodePdfStreamBytes(rl, new Map([["Filter", "/RunLengthDecode"]]), 1024, {
          remaining: 4096,
        }).bytes!,
      ).toString("latin1"),
    ).toBe("ABCZZZZ");

    // LZWDecode (9-bit MSB-first): Clear(256), 'A'(65), 'B'(66), 'A'(65), 'B'(66)->code 258("AB"), EOD(257).
    const lzwCodes = [256, 65, 66, 258, 257];
    let bitBuf = 0;
    let bitLen = 0;
    const lzwOut: number[] = [];
    for (const code of lzwCodes) {
      bitBuf = (bitBuf << 9) | code;
      bitLen += 9;
      while (bitLen >= 8) {
        bitLen -= 8;
        lzwOut.push((bitBuf >> bitLen) & 0xff);
      }
    }
    if (bitLen > 0) lzwOut.push((bitBuf << (8 - bitLen)) & 0xff);
    expect(
      Buffer.from(
        decodePdfStreamBytes(Uint8Array.from(lzwOut), new Map([["Filter", "/LZWDecode"]]), 1024, {
          remaining: 4096,
        }).bytes!,
      ).toString("latin1"),
    ).toBe("ABAB");

    // FlateDecode with PNG Sub predictor (Predictor 11, Columns 4): 1 row [1, 10, 5, 5, 5] -> [10, 15, 20, 25].
    const predRaw = NodeZlib.deflateSync(Uint8Array.from([1, 10, 5, 5, 5]));
    const predRes = decodePdfStreamBytes(
      predRaw,
      new Map([
        ["Filter", "/FlateDecode"],
        ["DecodeParms", "<< /Predictor 11 /Columns 4 >>"],
      ]),
      1024,
      { remaining: 4096 },
    );
    expect(predRes.ok).toBe(true);
    expect([...predRes.bytes!]).toEqual([10, 15, 20, 25]);
  });

  it("lazily inspects only used /ToUnicode streams and enforces decoded-size budgets (HIGH 2)", () => {
    // Build a 60-page PDF with large Flate-compressed unrelated content streams; opening it must
    // decode zero streams, and loading page 0 must NOT inflate pages 1..59.
    const fillerLine = "q 0 0 0 rg 10 10 1 1 re f Q\n".repeat(400);
    const compressedFiller = NodeZlib.deflateSync(Buffer.from(fillerLine, "latin1"));
    const objects: string[] = [];
    const pageObjNums: number[] = [];
    // Reserve 1=Catalog, 2=Pages, 3=Font
    objects.push(`1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj`);
    objects.push(""); // placeholder for 2
    objects.push(`3 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj`);
    let nextObj = 4;
    for (let p = 0; p < 60; p++) {
      const pageNum = nextObj++;
      const contentNum = nextObj++;
      pageObjNums.push(pageNum);
      objects.push(
        `${pageNum} 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentNum} 0 R >> endobj`,
      );
      objects.push(
        `${contentNum} 0 obj << /Filter /FlateDecode /Length ${compressedFiller.length} >>\nstream\n${compressedFiller.toString("latin1")}\nendstream\nendobj`,
      );
    }
    objects[1] = `2 0 obj << /Type /Pages /Kids [${pageObjNums.map((n) => `${n} 0 R`).join(" ")}] /Count ${pageObjNums.length} >> endobj`;

    const bytes = buildRawPdf(objects);
    const inspector = new PdfInspector(bytes);
    expect(inspector.decodedStreamCount).toBe(0);
    const meta0 = inspector.inspectPage(0);
    expect(meta0.allUnicodesAmbiguous).toBe(false);
    expect(meta0.hasBlendModes).toBe(false);
    // Classic xref + no /ToUnicode + no non-Normal /BM -> zero streams inflated across all 60 pages!
    expect(inspector.decodedStreamCount).toBe(0);

    // Decompression bomb in /ToUnicode (tiny Flate stream expanding beyond 256 KiB cap) must abort
    // cleanly within budget and fail closed (allUnicodesAmbiguous = true).
    const bombPlain = Buffer.alloc(MAX_METADATA_STREAM_DECODED_BYTES + 65536, 0x20);
    const bombFlate = NodeZlib.deflateSync(bombPlain);
    const simpleContent = "BT /F1 12 Tf 30 120 Td (A) Tj ET\n";
    const bombPdf = buildRawPdf([
      `1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj`,
      `2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj`,
      `3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << /Font << /F1 4 0 R >> >> /Contents 6 0 R >> endobj`,
      `4 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica /ToUnicode 5 0 R >> endobj`,
      `5 0 obj << /Filter /FlateDecode /Length ${bombFlate.length} >>\nstream\n${bombFlate.toString("latin1")}\nendstream\nendobj`,
      `6 0 obj << /Length ${simpleContent.length} >>\nstream\n${simpleContent}\nendstream\nendobj`,
    ]);
    const bombInspector = new PdfInspector(bombPdf);
    const bombMeta = bombInspector.inspectPage(0);
    expect(bombMeta.allUnicodesAmbiguous).toBe(true);
  });

  it("avoids double-painting backdrop on overlapping translucent shapes and merges adjacent SVG fallbacks (HIGH 4)", () => {
    // 1. Two overlapping half-opacity rects on a page whose resources also contain an UNUSED
    //    /BM /Multiply ExtGState (e.g. TikZ/PGF): must stay pure vector (0 PNGs) and never double-paint!
    const overlapContent = [
      "q /GSa gs 1 0 0 rg 20 20 100 100 re f Q",
      "q /GSa gs 0 0 0.494 rg 60 60 100 100 re f Q",
    ].join("\n");
    const doc = openPdf(
      buildRawPdf([
        `1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj`,
        `2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj`,
        `3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << /ExtGState << /GSa << /Type /ExtGState /ca 0.5 /CA 0.5 >> /UnusedMul << /Type /ExtGState /BM /Multiply >> >> >> /Contents 4 0 R >> endobj`,
        `4 0 obj << /Length ${overlapContent.length} >>\nstream\n${overlapContent}\nendstream\nendobj`,
      ]),
    );
    const svg = doc.page(0).svg(0, 200, 0, 200);
    expect(svg).not.toContain("data:image/png;base64,");
    const opacities = [...svg.matchAll(/fill-opacity="([0-9.]+)"/g)].map((m) => Number(m[1]));
    expect(opacities).toHaveLength(2);
    for (const op of opacities) {
      expect(op).toBeGreaterThanOrEqual(0.49);
      expect(op).toBeLessThanOrEqual(0.51);
    }
    expect(svg.length).toBeLessThan(1500);

    // 2. When a non-Normal blend mode IS invoked over a half-opacity backdrop:
    //    (a) two consecutive translucent+blended rects merge into ONE <image> (no vector backdrop
    //        underneath, so zero double-painting!), and its overlap RGB matches the full PNG.
    const blendedOverlapContent = [
      "q /GSa gs 1 0 0 rg 20 20 100 100 re f Q",
      "q /GSb gs 0 0 1 rg 60 60 100 100 re f Q",
    ].join("\n");
    const blendedDoc = openPdf(
      buildRawPdf([
        `1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj`,
        `2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj`,
        `3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << /ExtGState << /GSa << /Type /ExtGState /ca 0.5 >> /GSb << /Type /ExtGState /ca 0.5 /BM /Multiply >> >> >> /Contents 4 0 R >> endobj`,
        `4 0 obj << /Length ${blendedOverlapContent.length} >>\nstream\n${blendedOverlapContent}\nendstream\nendobj`,
      ]),
    );
    const blendedSvg = blendedDoc.page(0).svg(0, 200, 0, 200);
    expect([...blendedSvg.matchAll(/<image /g)]).toHaveLength(1);
    expect(blendedSvg).not.toContain("<path ");
    //    (b) when an opaque vector rect precedes a /BM /Multiply rect, SVG punches a <mask> hole
    //        in the earlier vector content so the backdrop is never painted twice.
    const maskedBlendContent = [
      "q 1 0 0 rg 20 20 100 100 re f Q",
      "q /GSb gs 0 0 1 rg 60 60 100 100 re f Q",
    ].join("\n");
    const maskedBlendDoc = openPdf(
      buildRawPdf([
        `1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj`,
        `2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj`,
        `3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << /ExtGState << /GSb << /Type /ExtGState /ca 0.5 /BM /Multiply >> >> >> /Contents 4 0 R >> endobj`,
        `4 0 obj << /Length ${maskedBlendContent.length} >>\nstream\n${maskedBlendContent}\nendstream\nendobj`,
      ]),
    );
    const maskedBlendSvg = maskedBlendDoc.page(0).svg(0, 200, 0, 200);
    expect(maskedBlendSvg).toContain('<mask id="m1"');
    expect(maskedBlendSvg).toContain('mask="url(#m1)"');

    // 3. 24-object page: 24 overlapping semi-transparent paths with an unused /BM /Multiply
    //    must stay compact pure vector (0 PNGs), and 24 adjacent translucent Form XObjects must
    //    merge into ONE <image> rather than emitting 24 embedded PNGs.
    const paths24 = Array.from(
      { length: 24 },
      (_, i) => `q /GSa gs 0.2 0.4 0.8 rg ${10 + i * 5} ${10 + i * 5} 40 40 re f Q`,
    ).join("\n");
    const doc24Paths = openPdf(
      buildRawPdf([
        `1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj`,
        `2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj`,
        `3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 240 240] /Resources << /ExtGState << /GSa << /Type /ExtGState /ca 0.5 >> /UnusedMul << /Type /ExtGState /BM /Multiply >> >> >> /Contents 4 0 R >> endobj`,
        `4 0 obj << /Length ${paths24.length} >>\nstream\n${paths24}\nendstream\nendobj`,
      ]),
    );
    const svg24Paths = doc24Paths.page(0).svg(0, 240, 0, 240);
    expect([...svg24Paths.matchAll(/<image /g)]).toHaveLength(0);
    expect(svg24Paths.length).toBeLessThan(4096);

    const formBody = "0.8 0.1 0.1 rg 0 0 30 30 re f\n";
    const forms24 = Array.from(
      { length: 24 },
      (_, i) => `q /GSa gs 1 0 0 1 ${10 + i * 6} ${10 + i * 4} cm /Fm1 Do Q`,
    ).join("\n");
    const doc24Forms = openPdf(
      buildRawPdf([
        `1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj`,
        `2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj`,
        `3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 240 240] /Resources << /ExtGState << /GSa << /Type /ExtGState /ca 0.5 >> >> /XObject << /Fm1 4 0 R >> >> /Contents 5 0 R >> endobj`,
        `4 0 obj << /Type /XObject /Subtype /Form /BBox [0 0 30 30] /Group << /S /Transparency /CS /DeviceRGB >> /Length ${formBody.length} >>\nstream\n${formBody}\nendstream\nendobj`,
        `5 0 obj << /Length ${forms24.length} >>\nstream\n${forms24}\nendstream\nendobj`,
      ]),
    );
    const svg24Forms = doc24Forms.page(0).svg(0, 240, 0, 240);
    expect([...svg24Forms.matchAll(/<image /g)]).toHaveLength(1);
  });

  it("does not split an 8-row table on a single-column page into cell lines (MEDIUM 7)", () => {
    // Use ~14pt inter-column gaps (below wideColumnJump=22pt, above the old gutter splitter's
    // minGap=10pt) with 4 columns spanning ~450pt so 7da6197165 split all 8 rows into 33 lines.
    const doc = buildPdfFixture((builder) => {
      const font = builder.standardFont("Helvetica");
      const ops: string[] = [
        "BT /F1 11 Tf 72 720 Td (Experimental results across eight configurations are summarized below.) Tj ET",
      ];
      for (let row = 0; row < 8; row++) {
        const y = 690 - row * 16;
        // Each 10pt Courier cell is exactly 15 chars * 6pt = 90pt wide; 105pt advance = 15pt gap.
        ops.push(
          `BT /F2 10 Tf 72 ${y} Td (ConfigModel_00${row + 1}) Tj 105 0 Td (Accuracy_09${row}.5%) Tj 105 0 Td (Latency__01${row}.2m) Tj 105 0 Td (Status___Passed) Tj ET`,
        );
      }
      const mono = builder.standardFont("Courier");
      builder.addPage({
        bounds: [0, 0, 612, 792],
        resources: { Font: { F1: font, F2: mono } },
        content: ops.join("\n"),
      });
    });
    docs.push(doc);

    const page = doc.page(0);
    expect(page.twoColumns).toBe(false);
    // 1 intro line + 8 table rows = 9 lines (must NOT be broken into 33 individual cell lines).
    expect(page.lines.length).toBe(9);
  });

  it("detects annotation-only edits in paintChanges (MEDIUM 8)", async () => {
    const makeDoc = async (
      withSquare: boolean,
      fillColor: [number, number, number] = [0, 0, 1],
    ) => {
      const pdf = await PDFDocument.create();
      const page = pdf.addPage([200, 200]);
      if (withSquare) {
        const annot = pdf.context.obj({
          Type: PDFName.of("Annot"),
          Subtype: PDFName.of("Square"),
          Rect: [30, 40, 130, 140],
          C: [1, 0, 0],
          IC: fillColor,
          BS: { W: 2 },
          F: 4,
        });
        page.node.set(PDFName.of("Annots"), pdf.context.obj([pdf.context.register(annot)]));
      }
      return openPdf(await pdf.save());
    };

    const blank = await makeDoc(false);
    const withBlueSquare = await makeDoc(true, [0, 0, 1]);
    const withBlueSquareCopy = await makeDoc(true, [0, 0, 1]);
    const withGreenSquare = await makeDoc(true, [0, 1, 0]);

    const addedEffects = paintChanges(blank, withBlueSquare);
    expect(addedEffects.length).toBeGreaterThan(0);

    const unchangedEffects = paintChanges(withBlueSquare, withBlueSquareCopy);
    expect(unchangedEffects).toHaveLength(0);

    const colorChangedEffects = paintChanges(withBlueSquare, withGreenSquare);
    expect(colorChangedEffects.length).toBeGreaterThan(0);
  });

  it("decodes #xx PDF name escapes in dictionary keys and fails closed on structural lookup failures (HIGH 2)", () => {
    const cmap = `/CIDInit /ProcSet findresource begin
12 dict begin
begincmap
/CMapType 2 def
1 begincodespacerange
<00> <FF>
endcodespacerange
2 beginbfchar
<41> <0058>
<42> <0058>
endbfchar
endcmap
CMapName currentdict /CMap defineresource pop
end
end`;
    const content = "BT /F1 20 Tf 20 100 Td (A B) Tj ET";
    const escapedPdf = buildRawPdf([
      `1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj`,
      `2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj`,
      `3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /R#65sources << /F#6fnt << /F1 4 0 R >> >> /Contents 6 0 R >> endobj`,
      `4 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica /To#55nicode 5 0 R >> endobj`,
      `5 0 obj << /Length ${cmap.length} >>\nstream\n${cmap}\nendstream\nendobj`,
      `6 0 obj << /Length ${content.length} >>\nstream\n${content}\nendstream\nendobj`,
    ]);

    const inspector = new PdfInspector(escapedPdf);
    const meta = inspector.inspectPage(0);
    expect(meta.ambiguousUnicodes.has(0x58)).toBe(true);

    const doc = openPdf(escapedPdf);
    const page = doc.page(0);
    const xChars = page.lines.flatMap((l) => l.chars).filter((c) => c.text === "X");
    expect(xChars).toHaveLength(2);
    expect(xChars[0]!.appearance).not.toBe(xChars[1]!.appearance);
    const svg = page.svg(0, page.height, 0, page.width);
    const images = [...svg.matchAll(/<image href="data:image\/png;base64,([^"]+)"/g)];
    expect(images).toHaveLength(2);
    expect(images[0]![1]).not.toBe(images[1]![1]);

    // Structural lookup failures (corrupt xref or unresolvable page tree) must fail CLOSED.
    const brokenMeta = new PdfInspector(new TextEncoder().encode("not a pdf")).inspectPage(0);
    expect(brokenMeta.allUnicodesAmbiguous).toBe(true);
    expect(brokenMeta.hasBlendModes).toBe(true);

    const missingPagesPdf = buildRawPdf([`1 0 obj << /Type /Catalog /Pages 99 0 R >> endobj`]);
    const missingPagesMeta = new PdfInspector(missingPagesPdf).inspectPage(0);
    expect(missingPagesMeta.allUnicodesAmbiguous).toBe(true);
    expect(missingPagesMeta.hasBlendModes).toBe(true);

    // An unresolved /Kids entry must fail closed for the whole document regardless of sibling order
    // (both [99 0 R 3 0 R] and [3 0 R 99 0 R] must fail closed on page 0).
    for (const kidsOrder of ["[99 0 R 3 0 R]", "[3 0 R 99 0 R]"]) {
      const brokenKidPdf = buildRawPdf([
        `1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj`,
        `2 0 obj << /Type /Pages /Kids ${kidsOrder} /Count 2 >> endobj`,
        `3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >> endobj`,
      ]);
      const brokenKidMeta = new PdfInspector(brokenKidPdf).inspectPage(0);
      expect(brokenKidMeta.allUnicodesAmbiguous, kidsOrder).toBe(true);
      expect(brokenKidMeta.hasBlendModes, kidsOrder).toBe(true);
    }
  });

  it("charges all filter stages to budget, bounds CMap ranges, rejects truncated PNG predictors, enforces deadlines, and survives fuzzing (HIGH 3)", () => {
    // 1. Intermediate AND failed filter stages must both deduct from budget.remaining.
    const invalidHexPayload = NodeZlib.deflateSync(Buffer.from("Z".repeat(8192), "ascii"));
    const failBudget = { remaining: 16384 };
    const failRes = decodePdfStreamBytes(
      invalidHexPayload,
      new Map([["Filter", "[/FlateDecode /ASCIIHexDecode]"]]),
      16384,
      failBudget,
    );
    expect(failRes.ok).toBe(false);
    expect(failBudget.remaining).toBeLessThanOrEqual(8192);

    const validHexPayload = NodeZlib.deflateSync(Buffer.from("41".repeat(2048), "ascii"));
    const chainBudget = { remaining: 16384 };
    const chainRes = decodePdfStreamBytes(
      validHexPayload,
      new Map([["Filter", "[/FlateDecode /ASCIIHexDecode]"]]),
      16384,
      chainBudget,
    );
    expect(chainRes.ok).toBe(true);
    // Stage 1 inflated 4096 bytes + Stage 2 decoded 2048 bytes = 6144 bytes charged.
    expect(chainBudget.remaining).toBeLessThanOrEqual(16384 - 6144);

    // 2. Huge/unsafe-integer CMap beginbfrange must terminate immediately and report failure.
    const unsafeCmap = `begincmap\n1 beginbfrange\n<10000000000000000> <10000000000000001> <0041>\nendbfrange\nendcmap`;
    expect(collectCMapCollisions(unsafeCmap, new Set())).toBe(false);
    const hugeRangeCmap = `begincmap\n${"1 beginbfrange\n<0000> <FFFF> <0041>\nendbfrange\n".repeat(4)}endcmap`;
    expect(collectCMapCollisions(hugeRangeCmap, new Set())).toBe(false);

    // 3. Truncated / misaligned PNG predictor input must return decode-error (not ok: true with empty bytes).
    for (const truncated of [Uint8Array.of(0, 1, 2), Uint8Array.of(0, 1, 2, 3, 4, 0, 5)]) {
      const predBudget = { remaining: 4096 };
      const predRes = decodePdfStreamBytes(
        NodeZlib.deflateSync(truncated),
        new Map([
          ["Filter", "/FlateDecode"],
          ["DecodeParms", "<< /Predictor 12 /Columns 4 /Colors 1 /BitsPerComponent 8 >>"],
        ]),
        4096,
        predBudget,
      );
      expect(predRes.ok).toBe(false);
      expect(predRes.reason).toBe("decode-error");
    }

    // 4. Tail-bounded startxref scan ignores startxref at byte 0 of a 16 MiB buffer and fails closed.
    const bigBuf = new Uint8Array(16 * 1024 * 1024);
    bigBuf.set(new TextEncoder().encode("startxref\n0\n%%EOF"), 0);
    const bigInsp = new PdfInspector(bigBuf);
    const bigMeta = bigInsp.inspectPage(0);
    expect(bigInsp.decodedStreamCount).toBe(0);
    expect(bigMeta.allUnicodesAmbiguous).toBe(true);
    expect(bigMeta.hasBlendModes).toBe(true);

    // 5. Step deadline AND wall-clock deadline both fail closed cleanly.
    const simplePdf = buildRawPdf([
      `1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj`,
      `2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj`,
      `3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] >> endobj`,
    ]);
    const timedOut = new PdfInspector(simplePdf, { maxSteps: 2 }).inspectPage(0);
    expect(timedOut.allUnicodesAmbiguous).toBe(true);
    expect(timedOut.hasBlendModes).toBe(true);

    // Wall-clock deadline check with high maxSteps using an injectable deterministic clock.
    // Advances the clock past the deadline ONLY AFTER the first successful tick check (call 2 returns
    // 10ms <= 50ms; call 3+ returns 200ms > 50ms), so checking the clock only on tick 1 fails this test.
    const multiFontObjs: string[] = [
      `1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj`,
      `2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj`,
      `3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] /Resources << /Font << ${Array.from({ length: 24 }, (_, idx) => `/F${idx} ${idx + 4} 0 R`).join(" ")} >> >> >> endobj`,
      ...Array.from(
        { length: 24 },
        (_, idx) =>
          `${idx + 4} 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj`,
      ),
    ];
    const multiFontPdf = buildRawPdf(multiFontObjs);
    let clockCalls = 0;
    const clockTimedOut = new PdfInspector(multiFontPdf, {
      maxSteps: 100_000,
      maxInspectMs: 50,
      now: () => {
        clockCalls += 1;
        if (clockCalls === 1) return 0; // deadline setup: deadlineAt = 50
        if (clockCalls === 2) return 10; // first tick check succeeds (10 <= 50)
        return 200; // subsequent periodic tick check exceeds deadline (200 > 50)
      },
    }).inspectPage(0);
    expect(clockCalls).toBeGreaterThanOrEqual(3);
    expect(clockTimedOut.allUnicodesAmbiguous).toBe(true);
    expect(clockTimedOut.hasBlendModes).toBe(true);

    // 6. Deterministic fuzz/property check across adversarial payloads: always terminates within budget.
    let seed = 0x1337c0de;
    const nextRand = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed;
    };
    const filters = [
      "/FlateDecode",
      "/ASCIIHexDecode",
      "/ASCII85Decode",
      "/RunLengthDecode",
      "/LZWDecode",
      "[/ASCIIHexDecode /FlateDecode]",
    ];
    for (let i = 0; i < 60; i++) {
      const len = 32 + (nextRand() % 512);
      const raw = new Uint8Array(len);
      for (let k = 0; k < len; k++) raw[k] = nextRand() & 0xff;
      const b = { remaining: 2048 };
      decodePdfStreamBytes(
        raw,
        new Map([
          ["Filter", filters[i % filters.length]!],
          ["DecodeParms", `<< /Predictor ${(i % 6) + 10} /Columns ${(i % 7) + 1} >>`],
        ]),
        1024,
        b,
      );
      expect(b.remaining).toBeGreaterThanOrEqual(0);

      const insp = new PdfInspector(raw, {
        maxTotalDecodedBytes: 4096,
        maxInspectMs: 50,
        maxSteps: 5000,
      });
      const meta = insp.inspectPage(0);
      expect(typeof meta.allUnicodesAmbiguous).toBe("boolean");
    }
  });

  it("isolates nested Form transparency descendants without double-painting siblings across all 3 variants (HIGH 4)", () => {
    const parseHexRgb = (hex: string): [number, number, number] => [
      Number.parseInt(hex.slice(1, 3), 16),
      Number.parseInt(hex.slice(3, 5), 16),
      Number.parseInt(hex.slice(5, 7), 16),
    ];

    // Minimal deterministic Porter-Duff source-over compositor for axis-aligned SVG paths,
    // embedded PNG images, and mask holes over white background.
    const compositeSvgRgb = (svg: string, width: number, height: number): Uint8Array => {
      const canvas = new Uint8Array(width * height * 3);
      canvas.fill(255);

      const masks = new Map<string, [number, number, number, number]>();
      for (const m of svg.matchAll(
        /<mask id="(m\d+)"[^>]*>[\s\S]*?<rect x="([^"]+)" y="([^"]+)" width="([^"]+)" height="([^"]+)" fill="black"\/>[\s\S]*?<\/mask>/g,
      )) {
        const x = Number.parseFloat(m[2]!);
        const y = Number.parseFloat(m[3]!);
        const w = Number.parseFloat(m[4]!);
        const h = Number.parseFloat(m[5]!);
        masks.set(m[1]!, [x, y, x + w, y + h]);
      }

      const blendOver = (
        x: number,
        y: number,
        sr: number,
        sg: number,
        sb: number,
        sa: number,
        hole: [number, number, number, number] | null,
      ) => {
        if (x < 0 || x >= width || y < 0 || y >= height || sa <= 0) return;
        if (
          hole &&
          x + 0.5 >= hole[0] &&
          x + 0.5 <= hole[2] &&
          y + 0.5 >= hole[1] &&
          y + 0.5 <= hole[3]
        ) {
          return;
        }
        const idx = (y * width + x) * 3;
        const a = sa / 255;
        canvas[idx] = Math.round(sr * a + canvas[idx]! * (1 - a));
        canvas[idx + 1] = Math.round(sg * a + canvas[idx + 1]! * (1 - a));
        canvas[idx + 2] = Math.round(sb * a + canvas[idx + 2]! * (1 - a));
      };

      // Extract body markup outside <defs>...</defs>.
      const bodyMarkup = svg.replace(/<defs>[\s\S]*?<\/defs>/, "");
      const renderMarkup = (markup: string, hole: [number, number, number, number] | null) => {
        const maskMatch = /^<g mask="url\(#(m\d+)\)">([\s\S]*)<\/g>([\s\S]*)$/.exec(
          markup.replace(/^<svg[^>]*>/, "").replace(/<\/svg>$/, ""),
        );
        if (maskMatch) {
          const nextHole = masks.get(maskMatch[1]!) ?? hole;
          renderMarkup(maskMatch[2]!, nextHole);
          renderMarkup(maskMatch[3]!, hole);
          return;
        }
        const tokenRe =
          /<path d="([^"]+)"[^>]*fill="(#[0-9a-fA-F]{6})"[^>]*?(?:fill-opacity="([^"]+)")?[^>]*\/>|<image href="data:image\/png;base64,([^"]+)" x="([^"]+)" y="([^"]+)" width="([^"]+)" height="([^"]+)"[^>]*\/>/g;
        for (const tok of markup.matchAll(tokenRe)) {
          if (tok[1]) {
            const nums = [...tok[1].matchAll(/-?\d+(?:\.\d+)?/g)].map((n) =>
              Number.parseFloat(n[0]!),
            );
            const xs = nums.filter((_, idx) => idx % 2 === 0);
            const ys = nums.filter((_, idx) => idx % 2 === 1);
            const [x0, x1] = [Math.min(...xs), Math.max(...xs)];
            const [y0, y1] = [Math.min(...ys), Math.max(...ys)];
            const [r, g, b] = parseHexRgb(tok[2]!);
            const alpha = Math.round((tok[3] ? Number.parseFloat(tok[3]) : 1) * 255);
            for (let py = Math.floor(y0); py < Math.ceil(y1); py++) {
              for (let px = Math.floor(x0); px < Math.ceil(x1); px++) {
                blendOver(px, py, r, g, b, alpha, hole);
              }
            }
          } else if (tok[4]) {
            const img = decodePngRgba(Buffer.from(tok[4], "base64"));
            const ix = Number.parseFloat(tok[5]!);
            const iy = Number.parseFloat(tok[6]!);
            const iw = Number.parseFloat(tok[7]!);
            const ih = Number.parseFloat(tok[8]!);
            for (let py = Math.floor(iy); py < Math.ceil(iy + ih); py++) {
              for (let px = Math.floor(ix); px < Math.ceil(ix + iw); px++) {
                const sx = Math.min(
                  img.width - 1,
                  Math.max(0, Math.floor(((px + 0.5 - ix) / iw) * img.width)),
                );
                const sy = Math.min(
                  img.height - 1,
                  Math.max(0, Math.floor(((py + 0.5 - iy) / ih) * img.height)),
                );
                const si = (sy * img.width + sx) * 4;
                blendOver(
                  px,
                  py,
                  img.pixels[si]!,
                  img.pixels[si + 1]!,
                  img.pixels[si + 2]!,
                  img.pixels[si + 3]!,
                  hole,
                );
              }
            }
          }
        }
      };

      renderMarkup(bodyMarkup, null);
      return canvas;
    };

    const assertMatchesPdfiumAt = (
      pdfBytes: Uint8Array,
      points: ReadonlyArray<readonly [string, number, number]>,
    ) => {
      const doc = openPdf(pdfBytes);
      const page = doc.page(0);
      const refPng = decodePngRgba(page.renderPng(1).bytes);
      const svg = page.svg(0, 200, 0, 200);
      const svgRgb = compositeSvgRgb(svg, 200, 200);
      for (const [label, x, y] of points) {
        const idx = (y * 200 + x) * 3;
        const ref = [refPng.pixels[idx]!, refPng.pixels[idx + 1]!, refPng.pixels[idx + 2]!];
        const got = [svgRgb[idx]!, svgRgb[idx + 1]!, svgRgb[idx + 2]!];
        const maxDiff = Math.max(
          Math.abs(ref[0]! - got[0]!),
          Math.abs(ref[1]! - got[1]!),
          Math.abs(ref[2]! - got[2]!),
        );
        expect(
          maxDiff,
          `${label} at (${x},${y}): ref=${ref.join(",")} got=${got.join(",")}`,
        ).toBeLessThanOrEqual(4);
      }
    };

    // Variant 1: Plain outer Form containing opaque green sibling + nested transparent Form (/ca 0.5 blue).
    const innerForm1 = "0 0 1 rg 50 50 100 100 re f\n";
    const outerForm1 = "0 0.8 0 rg 20 20 100 100 re f\nq /GS1 gs /Inner Do Q\n";
    const page1 = "/Outer Do\n";
    const variant1Pdf = buildRawPdf([
      `1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj`,
      `2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj`,
      `3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << /XObject << /Outer 4 0 R >> >> /Contents 6 0 R >> endobj`,
      `4 0 obj << /Type /XObject /Subtype /Form /BBox [0 0 200 200] /Resources << /ExtGState << /GS1 << /Type /ExtGState /ca 0.5 /CA 0.5 >> >> /XObject << /Inner 5 0 R >> >> /Length ${outerForm1.length} >>\nstream\n${outerForm1}\nendstream\nendobj`,
      `5 0 obj << /Type /XObject /Subtype /Form /BBox [0 0 200 200] /Group << /S /Transparency /CS /DeviceRGB >> /Length ${innerForm1.length} >>\nstream\n${innerForm1}\nendstream\nendobj`,
      `6 0 obj << /Length ${page1.length} >>\nstream\n${page1}\nendstream\nendobj`,
    ]);
    assertMatchesPdfiumAt(variant1Pdf, [
      ["variant1-sibling-only", 35, 165],
      ["variant1-overlap", 85, 115],
      ["variant1-inner-only", 135, 65],
    ]);

    // Directly inspect Variant 1's embedded <image> PNG at the overlap point (85, 115):
    // alpha must be ~127 (half-transparent blue Form) with zero opaque green sibling baked in.
    const variant1Svg = openPdf(variant1Pdf).page(0).svg(0, 200, 0, 200);
    const imgMatch =
      /<image href="data:image\/png;base64,([^"]+)" x="([^"]+)" y="([^"]+)" width="([^"]+)" height="([^"]+)"/.exec(
        variant1Svg,
      );
    expect(imgMatch).not.toBeNull();
    const imgPng = decodePngRgba(Buffer.from(imgMatch![1]!, "base64"));
    const ix = Number.parseFloat(imgMatch![2]!);
    const iy = Number.parseFloat(imgMatch![3]!);
    const iw = Number.parseFloat(imgMatch![4]!);
    const ih = Number.parseFloat(imgMatch![5]!);
    const sx = Math.floor(((85.5 - ix) / iw) * imgPng.width);
    const sy = Math.floor(((115.5 - iy) / ih) * imgPng.height);
    const si = (sy * imgPng.width + sx) * 4;
    const overlapR = imgPng.pixels[si]!;
    const overlapG = imgPng.pixels[si + 1]!;
    const overlapB = imgPng.pixels[si + 2]!;
    const overlapA = imgPng.pixels[si + 3]!;
    expect(overlapA).toBeGreaterThanOrEqual(120);
    expect(overlapA).toBeLessThanOrEqual(136);
    expect(overlapR).toBeLessThan(15);
    expect(overlapG).toBeLessThan(15);
    expect(overlapB).toBeGreaterThanOrEqual(240);

    // Variant 2: Plain outer Form containing opaque red sibling + soft-masked green path (/SMask).
    const smaskForm = "0.5 g 50 50 100 100 re f\n";
    const outerForm2 = "1 0 0 rg 20 20 100 100 re f\nq /SM1 gs 0 1 0 rg 50 50 100 100 re f Q\n";
    assertMatchesPdfiumAt(
      buildRawPdf([
        `1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj`,
        `2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj`,
        `3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << /XObject << /Outer 4 0 R >> >> /Contents 6 0 R >> endobj`,
        `4 0 obj << /Type /XObject /Subtype /Form /BBox [0 0 200 200] /Resources << /ExtGState << /SM1 << /Type /ExtGState /SMask << /Type /Mask /S /Luminosity /G 5 0 R >> >> >> >> /Length ${outerForm2.length} >>\nstream\n${outerForm2}\nendstream\nendobj`,
        `5 0 obj << /Type /XObject /Subtype /Form /BBox [0 0 200 200] /Group << /S /Transparency /CS /DeviceGray >> /Length ${smaskForm.length} >>\nstream\n${smaskForm}\nendstream\nendobj`,
        `6 0 obj << /Length ${page1.length} >>\nstream\n${page1}\nendstream\nendobj`,
      ]),
      [
        ["variant2-sibling-only", 35, 165],
        ["variant2-overlap", 85, 115],
        ["variant2-smask-only", 135, 65],
      ],
    );

    // Variant 3: Plain outer Form with [opaque red sibling, /BM /Multiply green path, trailing semi-transparent blue sibling].
    const outerForm3 =
      "1 0 0 rg 20 20 100 100 re f\nq /BM1 gs 0 1 0 rg 50 50 100 100 re f Q\nq /A1 gs 0 0 1 rg 80 80 100 100 re f Q\n";
    assertMatchesPdfiumAt(
      buildRawPdf([
        `1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj`,
        `2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj`,
        `3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << /XObject << /Outer 4 0 R >> >> /Contents 5 0 R >> endobj`,
        `4 0 obj << /Type /XObject /Subtype /Form /BBox [0 0 200 200] /Resources << /ExtGState << /BM1 << /Type /ExtGState /BM /Multiply >> /A1 << /Type /ExtGState /ca 0.5 /CA 0.5 >> >> >> /Length ${outerForm3.length} >>\nstream\n${outerForm3}\nendstream\nendobj`,
        `5 0 obj << /Length ${page1.length} >>\nstream\n${page1}\nendstream\nendobj`,
      ]),
      [
        ["variant3-red-only", 35, 165],
        ["variant3-red-multiply-green", 65, 135],
        ["variant3-all-three-overlap", 100, 100],
        ["variant3-green-plus-trailing-blue", 135, 65],
        ["variant3-blue-only", 165, 35],
      ],
    );
  });

  it("does not split an 8x4 table with multi-word cell labels into cell lines (MEDIUM 7)", () => {
    const doc = buildPdfFixture((builder) => {
      const font = builder.standardFont("Helvetica");
      const mono = builder.standardFont("Courier");
      const ops: string[] = [
        "BT /F1 11 Tf 72 720 Td (Experimental results across eight configurations are summarized below.) Tj ET",
      ];
      for (let row = 0; row < 8; row++) {
        const y = 690 - row * 16;
        // Same 8x4 table geometry (90pt Courier cells, 15pt gutters), now with multi-word cells
        // so both left and right halves exceed 5 words per row.
        ops.push(
          `BT /F2 10 Tf 72 ${y} Td (Control group ${row + 1}) Tj 105 0 Td (Baseline run 0${row}) Tj 105 0 Td (Pass with notes) Tj 105 0 Td (Delta 0.${row + 1}2 sec) Tj ET`,
        );
      }
      builder.addPage({
        bounds: [0, 0, 612, 792],
        resources: { Font: { F1: font, F2: mono } },
        content: ops.join("\n"),
      });
    });
    docs.push(doc);

    const page = doc.page(0);
    expect(page.twoColumns).toBe(false);
    // 1 intro line + 8 table rows = 9 lines (must NOT split into 17 half-row lines).
    expect(page.lines.length).toBe(9);
  });

  it("keeps genuine two-column reading order when one column holds a table and rejects 3-column misclassification (MEDIUM 5)", () => {
    // 1. Genuine 2-column page: 12 rows where 8 of 12 left-column rows contain a 2-col mini-table
    //    with a 15pt internal gutter while the right column is pure continuous prose.
    //    Central gutter is ~19pt across x=306 (below wideColumnJump=22pt so splitLinesByAlignedGutters handles it).
    const twoColDoc = buildPdfFixture((builder) => {
      const mono = builder.standardFont("Courier");
      const ops: string[] = [];
      for (let row = 0; row < 12; row++) {
        const y = 700 - row * 16;
        // Left column spans x=50..296 (< 306); right column spans x=313..559 (> 306).
        if (row >= 2 && row < 10) {
          // Cell 1: 18 chars (108pt) + 15pt internal gutter (advance 123); Cell 2: 20 chars (120pt) + 20pt central gutter (advance 140).
          ops.push(
            `BT /F1 10 Tf 50 ${y} Td (Metric name row 0${row}) Tj 123 0 Td (Score value 9${row}.1 pct) Tj 140 0 Td (Right column prose explains the model now) Tj ET`,
          );
        } else {
          ops.push(
            `BT /F1 10 Tf 50 ${y} Td (Left column prose discusses the setup row) Tj 263 0 Td (Right column prose explains the model now) Tj ET`,
          );
        }
      }
      builder.addPage({
        bounds: [0, 0, 612, 792],
        resources: { Font: { F1: mono } },
        content: ops.join("\n"),
      });
    });
    docs.push(twoColDoc);

    const twoColPage = twoColDoc.page(0);
    expect(twoColPage.twoColumns).toBe(true);
    expect(twoColPage.lines.length).toBe(24);

    // 2. 3-column page with 25pt gutters (separate column lines, each > 25% of 612pt with >= 5 words):
    //    must NOT misreport twoColumns === true.
    const threeColWideDoc = buildPdfFixture((builder) => {
      const mono = builder.standardFont("Courier");
      const ops: string[] = [];
      for (let row = 0; row < 12; row++) {
        const y = 700 - row * 16;
        // 3 columns of 27 chars * 6pt = 162pt (> 25% of 612pt = 153pt), 26pt gutters between them.
        ops.push(
          `BT /F1 10 Tf 36 ${y} Td (First col one two three ${row + 10}) Tj 188 0 Td (Middle col one two four ${row + 10}) Tj 188 0 Td (Third col one two five  ${row + 10}) Tj ET`,
        );
      }
      builder.addPage({
        bounds: [0, 0, 612, 792],
        resources: { Font: { F1: mono } },
        content: ops.join("\n"),
      });
    });
    docs.push(threeColWideDoc);
    expect(threeColWideDoc.page(0).twoColumns).toBe(false);

    // 3. 3-column page with 16pt gutters (merged into single lines before splitLinesByAlignedGutters):
    //    must neither split asymmetrically into 2 halves nor report twoColumns === true.
    const threeColTightDoc = buildPdfFixture((builder) => {
      const mono = builder.standardFont("Courier");
      const ops: string[] = [];
      for (let row = 0; row < 12; row++) {
        const y = 700 - row * 16;
        // 3 columns of 27 chars * 6pt = 162pt, 16pt gutters (advance 178pt).
        ops.push(
          `BT /F1 10 Tf 46 ${y} Td (First col one two three ${row + 10}) Tj 178 0 Td (Middle col one two four ${row + 10}) Tj 178 0 Td (Third col one two five  ${row + 10}) Tj ET`,
        );
      }
      builder.addPage({
        bounds: [0, 0, 612, 792],
        resources: { Font: { F1: mono } },
        content: ops.join("\n"),
      });
    });
    docs.push(threeColTightDoc);
    const threeColTightPage = threeColTightDoc.page(0);
    expect(threeColTightPage.twoColumns).toBe(false);
    expect(threeColTightPage.lines.length).toBe(12);

    // 4. Genuine 2-column page with shortened right-column prose (~162pt vs 246pt left column,
    //    ratio ~1.52 > 1.35) while 8 of 12 left-column rows contain a 15pt-gutter table:
    //    must STILL classify twoColumns === true and preserve 24 column-ordered lines (MEDIUM 4).
    const shortRightColDoc = buildPdfFixture((builder) => {
      const mono = builder.standardFont("Courier");
      const ops: string[] = [];
      for (let row = 0; row < 12; row++) {
        const y = 700 - row * 16;
        // Left column spans x=50..296 (246pt); right column has 27 chars (162pt) at x=313..475.
        if (row >= 2 && row < 10) {
          ops.push(
            `BT /F1 10 Tf 50 ${y} Td (Metric name row 0${row}) Tj 123 0 Td (Score value 9${row}.1 pct) Tj 140 0 Td (Short right prose line 000${row}) Tj ET`,
          );
        } else {
          ops.push(
            `BT /F1 10 Tf 50 ${y} Td (Left column prose discusses the setup row) Tj 263 0 Td (Short right prose line 000${row}) Tj ET`,
          );
        }
      }
      builder.addPage({
        bounds: [0, 0, 612, 792],
        resources: { Font: { F1: mono } },
        content: ops.join("\n"),
      });
    });
    docs.push(shortRightColDoc);
    const shortRightPage = shortRightColDoc.page(0);
    expect(shortRightPage.twoColumns).toBe(true);
    expect(shortRightPage.lines.length).toBe(24);
  });

  it("rejects asymmetric 3-column layouts whose wide and narrow columns could pass as two columns", () => {
    // Courier 10pt is 6pt per char; both pages use 16pt gutters and 12 rows.
    const pad = (text: string, width: number) => text.padEnd(width, " ").slice(0, width);
    const threeColumnDoc = (
      columns: ReadonlyArray<{ readonly x: number; readonly chars: number }>,
    ) =>
      buildPdfFixture((builder) => {
        const mono = builder.standardFont("Courier");
        const ops: string[] = [];
        for (let row = 0; row < 12; row++) {
          const y = 700 - row * 16;
          const cells = columns.map((column, index) => {
            const advance = index === 0 ? column.x : column.x - columns[index - 1]!.x;
            const text = pad(
              `Column ${index} words for row ${row + 10} and more prose here`,
              column.chars,
            );
            return `${advance} 0 Td (${text}) Tj`;
          });
          ops.push(`BT /F1 10 Tf 0 ${y} Td ${cells.join(" ")} ET`);
        }
        builder.addPage({
          bounds: [0, 0, 612, 792],
          resources: { Font: { F1: mono } },
          content: ops.join("\n"),
        });
      });

    for (const columns of [
      [
        { x: 36, chars: 40 },
        { x: 292, chars: 25 },
        { x: 458, chars: 7 },
      ],
      [
        { x: 112, chars: 7 },
        { x: 170, chars: 25 },
        { x: 336, chars: 40 },
      ],
    ]) {
      const doc = threeColumnDoc(columns);
      docs.push(doc);
      const page = doc.page(0);
      const label = columns.map((column) => `${column.x}+${column.chars * 6}`).join(",");
      expect(page.twoColumns, label).toBe(false);
      expect(page.lines.length, label).toBe(12);
    }
  });

  it("fails closed when the page tree disagrees with its /Count or with PDFium's page order", () => {
    const leaf = (objNum: number, parent: number) =>
      `${objNum} 0 obj << /Type /Page /Parent ${parent} 0 R /MediaBox [0 0 200 200] >> endobj`;
    const failsClosed = (bytes: Uint8Array, pageObjectNumbers?: ReadonlyArray<number>) => {
      const meta = new PdfInspector(
        bytes,
        pageObjectNumbers ? { pageObjectNumbers } : {},
      ).inspectPage(0);
      return meta.allUnicodesAmbiguous && meta.hasBlendModes;
    };

    const valid = buildRawPdf([
      `1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj`,
      `2 0 obj << /Type /Pages /Kids [3 0 R 4 0 R] /Count 3 >> endobj`,
      `3 0 obj << /Type /Pages /Parent 2 0 R /Kids [5 0 R 6 0 R] /Count 2 >> endobj`,
      leaf(4, 2),
      leaf(5, 3),
      leaf(6, 3),
    ]);
    expect(failsClosed(valid)).toBe(false);
    expect(failsClosed(valid, [5, 6, 4])).toBe(false);
    expect(failsClosed(valid, [4, 5, 6]), "PDFium orders pages differently").toBe(true);
    expect(failsClosed(valid, [5, 6]), "PDFium sees fewer pages").toBe(true);

    const indirect: Record<string, ReadonlyArray<string>> = {
      "indirect /Count": [
        `1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj`,
        `2 0 obj << /Type /Pages /Kids [3 0 R] /Count 4 0 R >> endobj`,
        leaf(3, 2),
        `4 0 obj 1 endobj`,
      ],
      "indirect /Kids": [
        `1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj`,
        `2 0 obj << /Type /Pages /Kids 4 0 R /Count 1 >> endobj`,
        leaf(3, 2),
        `4 0 obj [3 0 R] endobj`,
      ],
    };
    for (const [label, objects] of Object.entries(indirect)) {
      const bytes = buildRawPdf(objects);
      const doc = openPdf(bytes);
      expect(doc.length, label).toBe(1);
      expect(pdfium.EPDFDoc_GetPageObjectNumberByIndex(doc.docHandle, 0), label).toBe(3);
      expect(failsClosed(bytes, [3]), label).toBe(false);
    }

    const malformed: Record<string, ReadonlyArray<string>> = {
      "root /Count too high": [
        `1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj`,
        `2 0 obj << /Type /Pages /Kids [3 0 R] /Count 2 >> endobj`,
        leaf(3, 2),
      ],
      "nested /Count too low": [
        `1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj`,
        `2 0 obj << /Type /Pages /Kids [3 0 R 4 0 R] /Count 3 >> endobj`,
        `3 0 obj << /Type /Pages /Parent 2 0 R /Kids [5 0 R 6 0 R] /Count 1 >> endobj`,
        leaf(4, 2),
        leaf(5, 3),
        leaf(6, 3),
      ],
      "duplicate kid": [
        `1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj`,
        `2 0 obj << /Type /Pages /Kids [3 0 R 3 0 R] /Count 2 >> endobj`,
        leaf(3, 2),
      ],
      cycle: [
        `1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj`,
        `2 0 obj << /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >> endobj`,
        leaf(3, 2),
        `4 0 obj << /Type /Pages /Parent 2 0 R /Kids [2 0 R] /Count 1 >> endobj`,
      ],
    };
    for (const [label, objects] of Object.entries(malformed)) {
      expect(failsClosed(buildRawPdf(objects)), label).toBe(true);
    }
  });

  it("evicts a closed page so the document reopens it instead of returning closed handles", () => {
    const doc = buildPdfFixture((builder) => {
      const mono = builder.standardFont("Courier");
      builder.addPage({
        resources: { Font: { F1: mono } },
        content: "BT /F1 12 Tf 72 500 Td (Reopened page text) Tj ET",
      });
    });
    docs.push(doc);

    const first = doc.page(0);
    first.close();
    first.close();
    const reopened = doc.page(0);
    expect(reopened).not.toBe(first);
    expect(reopened.lines.map((line) => line.text).join(" ")).toContain("Reopened page text");
    expect(doc.page(0)).toBe(reopened);
  });
});
