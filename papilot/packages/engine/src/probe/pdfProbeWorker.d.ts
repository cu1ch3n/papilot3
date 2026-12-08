import type { PdfBackendAdapter } from "../render/pdfAdapter.ts";

export declare const PAPILOT_PDF_PROBE_SUBCOMMAND = "__papilot-pdf-probe";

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

export declare function assertPdfProbeResult(
  result: Omit<PdfProbeResult, "ok">,
  expectations: PdfProbeExpectations & { readonly fullText?: string | undefined },
): void;
export declare function runPdfProbe(options: PdfProbeOptions): PdfProbeResult;
export declare function parsePdfProbeArgs(args: ReadonlyArray<string>): PdfProbeOptions;
export declare function runPdfProbeCli(args: ReadonlyArray<string>): Promise<void>;
