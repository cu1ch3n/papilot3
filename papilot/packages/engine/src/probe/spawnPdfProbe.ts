// @effect-diagnostics nodeBuiltinImport:off -- Parent probe harness spawns an isolated worker process like DocumentText.ts.
import * as NodeChildProcess from "node:child_process";
import * as NodePerfHooks from "node:perf_hooks";
import * as NodeSea from "node:sea";
import {
  PAPILOT_PDF_PROBE_SUBCOMMAND,
  type PdfProbeOptions,
  type PdfProbeResult,
} from "./pdfProbeWorker.ts";

export interface SpawnPdfProbeOptions extends PdfProbeOptions {
  /** Executable to spawn (defaults to process.execPath). */
  readonly executablePath?: string | undefined;
  /**
   * Script that dispatches the probe subcommand, ignored for SEA executables. Defaults to the
   * entry registered with `registerPdfProbeEntry`; without one, callers must pass it.
   */
  readonly entryPath?: string | undefined;
  /** Whether executablePath is a standalone SEA binary (omit entryPath). */
  readonly isExecutable?: boolean | undefined;
  /** Working directory for the spawned worker. */
  readonly spawnCwd?: string | undefined;
  /** Timeout in milliseconds (default 30_000). */
  readonly timeoutMs?: number | undefined;
  /** Extra environment overrides. */
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
}

export interface SpawnPdfProbeResponse {
  readonly result: PdfProbeResult;
  readonly wallTimeMs: number;
  readonly command: string;
  readonly args: ReadonlyArray<string>;
}

let registeredEntryPath: string | undefined;

/**
 * Registers the script that dispatches the probe subcommand. The Papilot server bootstrap
 * registers the server entry; the probe never falls back to `process.argv[1]`, which may be a
 * wrapper that would relaunch its own startup.
 */
export function registerPdfProbeEntry(entryPath: string): () => void {
  registeredEntryPath = entryPath;
  return () => {
    if (registeredEntryPath === entryPath) registeredEntryPath = undefined;
  };
}

export async function spawnPdfProbe(options: SpawnPdfProbeOptions): Promise<SpawnPdfProbeResponse> {
  const executable = options.executablePath ?? process.execPath;
  const isExecutable = options.isExecutable ?? NodeSea.isSea();
  const subcommandArgs: string[] = ["--pdf", options.pdfPath];
  if (options.texFile !== undefined) subcommandArgs.push("--tex", options.texFile);
  if (options.texLine !== undefined) subcommandArgs.push("--line", String(options.texLine));
  if (options.cwd !== undefined) subcommandArgs.push("--cwd", options.cwd);
  if (options.scale !== undefined) subcommandArgs.push("--scale", String(options.scale));
  if (options.minPages !== undefined) subcommandArgs.push("--min-pages", String(options.minPages));
  if (options.minTextLength !== undefined) {
    subcommandArgs.push("--min-text", String(options.minTextLength));
  }
  if (options.expectText !== undefined) subcommandArgs.push("--expect-text", options.expectText);
  if (options.minInverseMatches !== undefined) {
    subcommandArgs.push("--min-inverse", String(options.minInverseMatches));
  }
  if (options.minForwardMatches !== undefined) {
    subcommandArgs.push("--min-forward", String(options.minForwardMatches));
  }
  if (options.expectInverseFile !== undefined) {
    subcommandArgs.push("--expect-inverse-file", options.expectInverseFile);
  }
  if (options.skipSynctex) subcommandArgs.push("--skip-synctex");

  const entryPath = isExecutable ? undefined : (options.entryPath ?? registeredEntryPath);
  if (!isExecutable && !entryPath) {
    throw new Error(
      `spawnPdfProbe needs an entryPath, or a registered entry, that dispatches ${PAPILOT_PDF_PROBE_SUBCOMMAND}.`,
    );
  }
  const args = [...(entryPath ? [entryPath] : []), PAPILOT_PDF_PROBE_SUBCOMMAND, ...subcommandArgs];

  const timeoutMs = options.timeoutMs ?? 30_000;
  const start = NodePerfHooks.performance.now();
  const stdout = await new Promise<string>((resolve, reject) => {
    NodeChildProcess.execFile(
      executable,
      args,
      {
        cwd: options.spawnCwd,
        timeout: timeoutMs,
        // A worker stuck inside synchronous WASM never runs a SIGTERM handler.
        killSignal: "SIGKILL",
        maxBuffer: 8 * 1024 * 1024,
        encoding: "utf8",
        windowsHide: true,
        env: {
          ...process.env,
          ...options.env,
          ELECTRON_RUN_AS_NODE: "1",
        },
      },
      (error, out, err) => {
        if (error?.killed) {
          reject(new Error(`PDF probe worker exceeded its ${timeoutMs} ms budget and was killed.`));
          return;
        }
        if (error) {
          const detail = [err?.trim(), out?.trim()].filter(Boolean).join("\n");
          reject(
            new Error(`PDF probe worker failed (${error.message})${detail ? `:\n${detail}` : ""}`),
          );
          return;
        }
        resolve(out);
      },
    );
  });
  const wallTimeMs = Math.round((NodePerfHooks.performance.now() - start) * 100) / 100;
  const lines = stdout
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);
  const lastJsonLine = lines.at(-1);
  if (!lastJsonLine) {
    throw new Error(`PDF probe worker returned empty stdout.`);
  }
  const result = JSON.parse(lastJsonLine) as PdfProbeResult;
  return { result, wallTimeMs, command: executable, args };
}

if (import.meta.main) {
  const raw = process.argv.slice(2);
  let executablePath: string | undefined;
  let entryPath: string | undefined;
  let isExecutable: boolean | undefined;
  let pdfPath: string | undefined;
  let texFile: string | undefined;
  let texLine: number | undefined;
  let cwd: string | undefined;
  let minPages: number | undefined;
  let minTextLength: number | undefined;
  let expectText: string | undefined;
  let minInverseMatches: number | undefined;
  let minForwardMatches: number | undefined;
  let expectInverseFile: string | undefined;
  let skipSynctex = false;

  for (let i = 0; i < raw.length; i++) {
    const arg = raw[i]!;
    if (arg === "--exec" && raw[i + 1]) executablePath = raw[++i];
    else if (arg === "--entry" && raw[i + 1]) entryPath = raw[++i];
    else if (arg === "--sea") isExecutable = true;
    else if (arg === "--pdf" && raw[i + 1]) pdfPath = raw[++i];
    else if (arg === "--tex" && raw[i + 1]) texFile = raw[++i];
    else if (arg === "--line" && raw[i + 1]) texLine = Number(raw[++i]);
    else if (arg === "--cwd" && raw[i + 1]) cwd = raw[++i];
    else if (arg === "--min-pages" && raw[i + 1]) minPages = Number(raw[++i]);
    else if (arg === "--min-text" && raw[i + 1]) minTextLength = Number(raw[++i]);
    else if (arg === "--expect-text" && raw[i + 1]) expectText = raw[++i];
    else if (arg === "--min-inverse" && raw[i + 1]) minInverseMatches = Number(raw[++i]);
    else if (arg === "--min-forward" && raw[i + 1]) minForwardMatches = Number(raw[++i]);
    else if (arg === "--expect-inverse-file" && raw[i + 1]) expectInverseFile = raw[++i];
    else if (arg === "--skip-synctex") skipSynctex = true;
  }

  // This script cannot dispatch the subcommand itself, so it must not default to re-running itself.
  if (!pdfPath || (!entryPath && !isExecutable)) {
    throw new Error(
      "Usage: spawnPdfProbe.ts --pdf <path> (--entry <server bin.ts|bin.mjs> | --sea) [--exec <bin>] [--tex <file>] [--line <n>] [--cwd <dir>] [--min-pages <n>] [--min-text <n>] [--expect-text <str>] [--min-inverse <n>] [--min-forward <n>] [--expect-inverse-file <suffix>] [--skip-synctex]",
    );
  }

  const response = await spawnPdfProbe({
    executablePath,
    entryPath,
    isExecutable,
    pdfPath,
    texFile,
    texLine,
    cwd,
    minPages,
    minTextLength,
    expectText,
    minInverseMatches,
    minForwardMatches,
    expectInverseFile,
    skipSynctex,
  });
  process.stdout.write(`${JSON.stringify(response, null, 2)}\n`);
}
