// @effect-diagnostics nodeBuiltinImport:off -- Isolated PDF probe worker runs outside the Effect server runtime.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodePerfHooks from "node:perf_hooks";
import { mupdf, PdfDocument } from "../render/pdf.ts";
import { SynctexIndex } from "../render/synctex.ts";

export interface PdfProbeOptions {
  readonly pdfPath: string;
  readonly texFile?: string | undefined;
  readonly texLine?: number | undefined;
  readonly cwd?: string | undefined;
  readonly scale?: number | undefined;
  readonly skipSynctex?: boolean | undefined;
}

export interface PdfProbeResult {
  readonly ok: true;
  readonly pdfPath: string;
  readonly pageCount: number;
  readonly textLength: number;
  readonly page1TextPreview: string;
  readonly page1LineCount: number;
  readonly page1WordCount: number;
  readonly pngBytes: number;
  readonly pngWidth: number;
  readonly pngHeight: number;
  readonly pngSignatureValid: boolean;
  readonly synctex: {
    readonly skipped: boolean;
    readonly available: boolean;
    readonly forwardQuery?: { readonly file: string; readonly line: number } | undefined;
    readonly forwardMatches: number;
    readonly inverseQuery?:
      | { readonly page: number; readonly x: number; readonly y: number }
      | undefined;
    readonly inverseMatches: number;
    readonly inverseFirst?: { readonly input: string; readonly line: number } | undefined;
  };
  readonly timingsMs: {
    readonly openPdf: number;
    readonly extractText: number;
    readonly renderPage1Png: number;
    readonly synctexOpen: number;
    readonly synctexForward: number;
    readonly synctexInverse: number;
    readonly total: number;
  };
  readonly memory: {
    readonly peakRssKiB: number;
    readonly peakRssMiB: number;
    readonly finalRssMiB: number;
  };
  readonly runtime: {
    readonly nodeVersion: string;
    readonly execPath: string;
    readonly pid: number;
  };
}

const PNG_MAGIC = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function roundMs(value: number): number {
  return Math.round(value * 100) / 100;
}

function hasPngSignature(bytes: Uint8Array): boolean {
  if (bytes.length < PNG_MAGIC.length) return false;
  for (let i = 0; i < PNG_MAGIC.length; i++) {
    if (bytes[i] !== PNG_MAGIC[i]) return false;
  }
  return true;
}

function hasSynctexSidecar(pdfPath: string): boolean {
  const stem = pdfPath.replace(/\.pdf$/i, "");
  return NodeFS.existsSync(`${stem}.synctex.gz`) || NodeFS.existsSync(`${stem}.synctex`);
}

export function runPdfProbe(options: PdfProbeOptions): PdfProbeResult {
  const totalStart = NodePerfHooks.performance.now();
  const pdfPath = NodePath.resolve(options.pdfPath);
  const scale = options.scale ?? 2;

  const openStart = NodePerfHooks.performance.now();
  const doc = new PdfDocument(pdfPath);
  const openPdfMs = NodePerfHooks.performance.now() - openStart;

  let pageCount = 0;
  let textLength = 0;
  let page1TextPreview = "";
  let page1LineCount = 0;
  let page1WordCount = 0;
  let page1Center: [number, number] = [100, 100];
  let pngBytes = 0;
  let pngWidth = 0;
  let pngHeight = 0;
  let pngSignatureValid = false;
  let extractTextMs = 0;
  let renderPage1PngMs = 0;

  try {
    pageCount = doc.length;

    const extractStart = NodePerfHooks.performance.now();
    const pageTexts: string[] = [];
    for (let i = 0; i < pageCount; i++) {
      const page = doc.page(i);
      const pageText = page.text();
      pageTexts.push(pageText);
      if (i === 0) {
        page1TextPreview = pageText.replaceAll(/\s+/g, " ").trim().slice(0, 160);
        page1LineCount = page.lines.length;
        page1WordCount = page.words.length;
        const sampleWord = page.words.find((w) => w.text.trim().length >= 3) ?? page.words[0];
        if (sampleWord) {
          page1Center = [
            (sampleWord.rect[0] + sampleWord.rect[2]) / 2,
            (sampleWord.rect[1] + sampleWord.rect[3]) / 2,
          ];
        } else {
          page1Center = [
            (page.bounds[0] + page.bounds[2]) / 2,
            (page.bounds[1] + page.bounds[3]) / 2,
          ];
        }
      }
    }
    textLength = pageTexts.reduce((sum, text) => sum + text.length, 0);
    extractTextMs = NodePerfHooks.performance.now() - extractStart;

    const renderStart = NodePerfHooks.performance.now();
    const firstPage = doc.page(0);
    const pixmap = firstPage.raw.toPixmap(
      mupdf.Matrix.scale(scale, scale),
      mupdf.ColorSpace.DeviceRGB,
      false,
    );
    try {
      const png = pixmap.asPNG();
      pngBytes = png.byteLength;
      pngWidth = pixmap.getWidth();
      pngHeight = pixmap.getHeight();
      pngSignatureValid = hasPngSignature(png);
    } finally {
      pixmap.destroy();
    }
    renderPage1PngMs = NodePerfHooks.performance.now() - renderStart;
  } finally {
    doc.close();
  }

  let synctexOpenMs = 0;
  let synctexForwardMs = 0;
  let synctexInverseMs = 0;
  const skipped = Boolean(options.skipSynctex);
  const available = !skipped && hasSynctexSidecar(pdfPath);
  let forwardMatches = 0;
  let inverseMatches = 0;
  let forwardQuery: { readonly file: string; readonly line: number } | undefined;
  let inverseQuery: { readonly page: number; readonly x: number; readonly y: number } | undefined;
  let inverseFirst: { readonly input: string; readonly line: number } | undefined;

  if (available) {
    const cwd = options.cwd ? NodePath.resolve(options.cwd) : NodePath.dirname(pdfPath);
    const synctexStart = NodePerfHooks.performance.now();
    const index = new SynctexIndex(pdfPath, { cwd, root: cwd });
    synctexOpenMs = NodePerfHooks.performance.now() - synctexStart;

    try {
      const inverseStart = NodePerfHooks.performance.now();
      inverseQuery = { page: 1, x: page1Center[0], y: page1Center[1] };
      const inverseResults = index.edit(inverseQuery.page, inverseQuery.x, inverseQuery.y);
      synctexInverseMs = NodePerfHooks.performance.now() - inverseStart;
      inverseMatches = inverseResults.length;
      if (inverseResults[0]) {
        inverseFirst = { input: inverseResults[0].input, line: inverseResults[0].line };
      }

      const targetFile = options.texFile ?? inverseFirst?.input;
      const targetLine = options.texLine ?? inverseFirst?.line ?? 1;
      if (targetFile) {
        const forwardStart = NodePerfHooks.performance.now();
        forwardQuery = { file: targetFile, line: targetLine };
        const forwardResults = index.view(targetFile, targetLine);
        synctexForwardMs = NodePerfHooks.performance.now() - forwardStart;
        forwardMatches = forwardResults.length;
      }
    } finally {
      index.close();
    }
  }

  const totalMs = NodePerfHooks.performance.now() - totalStart;
  const peakRssKiB = process.resourceUsage().maxRSS;
  const finalRssMiB = Math.round((process.memoryUsage().rss / (1024 * 1024)) * 100) / 100;

  return {
    ok: true,
    pdfPath,
    pageCount,
    textLength,
    page1TextPreview,
    page1LineCount,
    page1WordCount,
    pngBytes,
    pngWidth,
    pngHeight,
    pngSignatureValid,
    synctex: {
      skipped,
      available,
      forwardQuery,
      forwardMatches,
      inverseQuery,
      inverseMatches,
      inverseFirst,
    },
    timingsMs: {
      openPdf: roundMs(openPdfMs),
      extractText: roundMs(extractTextMs),
      renderPage1Png: roundMs(renderPage1PngMs),
      synctexOpen: roundMs(synctexOpenMs),
      synctexForward: roundMs(synctexForwardMs),
      synctexInverse: roundMs(synctexInverseMs),
      total: roundMs(totalMs),
    },
    memory: {
      peakRssKiB,
      peakRssMiB: Math.round((peakRssKiB / 1024) * 100) / 100,
      finalRssMiB,
    },
    runtime: {
      nodeVersion: process.versions.node,
      execPath: process.execPath,
      pid: process.pid,
    },
  };
}

export function parsePdfProbeArgs(args: ReadonlyArray<string>): PdfProbeOptions {
  let pdfPath: string | undefined;
  let texFile: string | undefined;
  let texLine: number | undefined;
  let cwd: string | undefined;
  let scale: number | undefined;
  let skipSynctex = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--pdf" && args[i + 1]) {
      pdfPath = args[++i];
    } else if (arg === "--tex" && args[i + 1]) {
      texFile = args[++i];
    } else if (arg === "--line" && args[i + 1]) {
      texLine = Number(args[++i]);
    } else if (arg === "--cwd" && args[i + 1]) {
      cwd = args[++i];
    } else if (arg === "--scale" && args[i + 1]) {
      scale = Number(args[++i]);
    } else if (arg === "--skip-synctex") {
      skipSynctex = true;
    } else if (!arg.startsWith("-") && !pdfPath) {
      pdfPath = arg;
    }
  }

  if (!pdfPath) {
    throw new Error("Expected a PDF path (--pdf <path> or positional argument).");
  }

  return { pdfPath, texFile, texLine, cwd, scale, skipSynctex };
}

export async function runPdfProbeCli(args: ReadonlyArray<string>): Promise<void> {
  const options = parsePdfProbeArgs(args);
  const result = runPdfProbe(options);
  process.stdout.write(`${JSON.stringify(result)}\n`);
}
