// @effect-diagnostics nodeBuiltinImport:off -- Isolated PDF probe worker runs outside the Effect server runtime.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodePerfHooks from "node:perf_hooks";
import { pdfiumPdfBackend } from "../render/pdf.ts";
import type { PdfBackendAdapter } from "../render/pdfAdapter.ts";
import { SynctexIndex } from "../render/synctex.ts";

export const PAPILOT_PDF_PROBE_SUBCOMMAND = "__papilot-pdf-probe";

export interface PdfProbeExpectations {
  readonly minPages?: number | undefined;
  readonly minTextLength?: number | undefined;
  readonly expectText?: string | undefined;
  readonly minInverseMatches?: number | undefined;
  readonly minForwardMatches?: number | undefined;
  readonly expectInverseFile?: string | undefined;
}

export interface PdfProbeOptions extends PdfProbeExpectations {
  readonly pdfPath: string;
  readonly backend?: PdfBackendAdapter | undefined;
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

export function assertPdfProbeResult(
  result: Omit<PdfProbeResult, "ok">,
  expectations: PdfProbeExpectations & { readonly fullText?: string | undefined },
): void {
  const failures: string[] = [];
  const minPages = expectations.minPages ?? 1;
  const minTextLength = expectations.minTextLength ?? 1;

  if (result.pageCount < minPages) {
    failures.push(`pageCount ${result.pageCount} < expected minimum ${minPages}`);
  }
  if (result.textLength < minTextLength) {
    failures.push(`textLength ${result.textLength} < expected minimum ${minTextLength}`);
  }
  if (expectations.expectText !== undefined) {
    const haystack = expectations.fullText ?? result.page1TextPreview;
    if (!haystack.includes(expectations.expectText)) {
      failures.push(
        `extracted text did not contain expected substring "${expectations.expectText}"`,
      );
    }
  }
  if (
    !result.pngSignatureValid ||
    result.pngBytes <= 0 ||
    result.pngWidth <= 0 ||
    result.pngHeight <= 0
  ) {
    failures.push(
      `invalid PNG output (signatureValid=${String(result.pngSignatureValid)}, bytes=${result.pngBytes}, ${result.pngWidth}x${result.pngHeight})`,
    );
  }
  if (!result.synctex.skipped) {
    const minInverse = expectations.minInverseMatches ?? 1;
    const minForward = expectations.minForwardMatches ?? 1;
    if (!result.synctex.available) {
      failures.push(`missing SyncTeX sidecar next to ${result.pdfPath}`);
    } else {
      if (result.synctex.inverseMatches < minInverse) {
        failures.push(
          `SyncTeX inverse lookup returned ${result.synctex.inverseMatches} matches (< ${minInverse})`,
        );
      }
      if (result.synctex.forwardMatches < minForward) {
        failures.push(
          `SyncTeX forward lookup returned ${result.synctex.forwardMatches} matches (< ${minForward})`,
        );
      }
      if (expectations.expectInverseFile !== undefined) {
        const normalizedInput = result.synctex.inverseFirst?.input.replaceAll("\\", "/") ?? "";
        if (!normalizedInput.endsWith(expectations.expectInverseFile)) {
          failures.push(
            `SyncTeX inverse input "${normalizedInput}" did not end with "${expectations.expectInverseFile}"`,
          );
        }
      }
    }
  }

  if (failures.length > 0) {
    throw new Error(`PDF probe assertion failed for ${result.pdfPath}: ${failures.join("; ")}`);
  }
}

export function runPdfProbe(options: PdfProbeOptions): PdfProbeResult {
  const totalStart = NodePerfHooks.performance.now();
  const pdfPath = NodePath.resolve(options.pdfPath);
  const scale = options.scale ?? 2;

  const openStart = NodePerfHooks.performance.now();
  const doc = (options.backend ?? pdfiumPdfBackend).open(pdfPath);
  const openPdfMs = NodePerfHooks.performance.now() - openStart;

  let pageCount = 0;
  let textLength = 0;
  let fullText = "";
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
    fullText = pageTexts.join("\n");
    textLength = pageTexts.reduce((sum, text) => sum + text.length, 0);
    extractTextMs = NodePerfHooks.performance.now() - extractStart;

    const renderStart = NodePerfHooks.performance.now();
    if (pageCount > 0) {
      const rendered = doc.page(0).renderPng(scale);
      pngBytes = rendered.bytes.byteLength;
      pngWidth = rendered.width;
      pngHeight = rendered.height;
      pngSignatureValid = hasPngSignature(rendered.bytes);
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

  const summary: Omit<PdfProbeResult, "ok"> = {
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

  assertPdfProbeResult(summary, {
    minPages: options.minPages,
    minTextLength: options.minTextLength,
    expectText: options.expectText,
    minInverseMatches: options.minInverseMatches,
    minForwardMatches: options.minForwardMatches,
    expectInverseFile: options.expectInverseFile,
    fullText,
  });

  return { ok: true, ...summary };
}

export function parsePdfProbeArgs(args: ReadonlyArray<string>): PdfProbeOptions {
  let pdfPath: string | undefined;
  let texFile: string | undefined;
  let texLine: number | undefined;
  let cwd: string | undefined;
  let scale: number | undefined;
  let skipSynctex = false;
  let minPages: number | undefined;
  let minTextLength: number | undefined;
  let expectText: string | undefined;
  let minInverseMatches: number | undefined;
  let minForwardMatches: number | undefined;
  let expectInverseFile: string | undefined;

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
    } else if (arg === "--min-pages" && args[i + 1]) {
      minPages = Number(args[++i]);
    } else if (arg === "--min-text" && args[i + 1]) {
      minTextLength = Number(args[++i]);
    } else if (arg === "--expect-text" && args[i + 1]) {
      expectText = args[++i];
    } else if (arg === "--min-inverse" && args[i + 1]) {
      minInverseMatches = Number(args[++i]);
    } else if (arg === "--min-forward" && args[i + 1]) {
      minForwardMatches = Number(args[++i]);
    } else if (arg === "--expect-inverse-file" && args[i + 1]) {
      expectInverseFile = args[++i];
    } else if (arg === "--skip-synctex") {
      skipSynctex = true;
    } else if (!arg.startsWith("-") && !pdfPath) {
      pdfPath = arg;
    }
  }

  if (!pdfPath) {
    throw new Error("Expected a PDF path (--pdf <path> or positional argument).");
  }

  return {
    pdfPath,
    texFile,
    texLine,
    cwd,
    scale,
    skipSynctex,
    minPages,
    minTextLength,
    expectText,
    minInverseMatches,
    minForwardMatches,
    expectInverseFile,
  };
}

export async function runPdfProbeCli(args: ReadonlyArray<string>): Promise<void> {
  const options = parsePdfProbeArgs(args);
  const result = runPdfProbe(options);
  process.stdout.write(`${JSON.stringify(result)}\n`);
}
