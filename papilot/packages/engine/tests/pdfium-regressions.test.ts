import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";
import { PDFDocument, PDFName } from "@cantoo/pdf-lib";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { PdfDocument } from "../src/render/pdf.ts";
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
});
