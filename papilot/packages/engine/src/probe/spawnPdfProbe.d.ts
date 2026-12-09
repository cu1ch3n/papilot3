import type { PdfProbeOptions, PdfProbeResult } from "@papilot/engine/probe";

export interface SpawnPdfProbeOptions extends PdfProbeOptions {
  readonly executablePath?: string | undefined;
  readonly entryPath?: string | undefined;
  readonly isExecutable?: boolean | undefined;
  readonly spawnCwd?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}

export interface SpawnPdfProbeResponse {
  readonly result: PdfProbeResult;
  readonly wallTimeMs: number;
  readonly command: string;
  readonly args: ReadonlyArray<string>;
}

export declare function registerPdfProbeEntry(entryPath: string): () => void;
export declare function spawnPdfProbe(
  options: SpawnPdfProbeOptions,
): Promise<SpawnPdfProbeResponse>;
