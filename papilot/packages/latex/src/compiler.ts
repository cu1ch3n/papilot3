import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type { BuildProgress, LatexEngine } from "@papilot/contracts";

import { cleanRelativePath } from "./documents.ts";
import { progressReader } from "./progress.ts";
import { canonicalInside } from "./synctex.ts";
import { unwrapLog } from "./texLog.ts";

export const MAX_TRANSCRIPT_BYTES = 2 * 1024 * 1024;
export const MAX_LOG_BYTES = 4 * 1024 * 1024;

export class BuildError extends Error {
  details: string[];
  log?: string;
  /** The run was killed (timeout), so its output directory may hold half-written files. */
  killed: boolean;

  constructor(message: string, details: string[] = [], log?: string, killed = false) {
    super(message);
    this.name = "BuildError";
    this.details = details;
    this.killed = killed;
    if (log !== undefined) this.log = log;
  }
}

export class BuildCancelledError extends Error {
  constructor(message = "Build cancelled.") {
    super(message);
    this.name = "BuildCancelledError";
  }
}

export function buildDate(
  now = new Date(),
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  return env.SOURCE_DATE_EPOCH
    ? { SOURCE_DATE_EPOCH: env.SOURCE_DATE_EPOCH }
    : {
        SOURCE_DATE_EPOCH: String(
          Date.UTC(now.getFullYear(), now.getMonth(), now.getDate(), 12) / 1000,
        ),
        FORCE_SOURCE_DATE: "1",
      };
}

export function errors(text: string): string[] {
  const lines = text.split(/\r?\n/);
  const result: string[] = [];
  const startsError = (line: string) =>
    /^(\S[^\n]*):(\d+): (.+)$/.test(line) || line.startsWith("! ");
  for (const [i, line] of lines.entries()) {
    if (!startsError(line)) continue;
    let message = line;
    let last = line;
    let end = i + 1;
    for (; end < lines.length && end < i + 20; end++) {
      const next = lines[end] ?? "";
      if (
        !next.trim() ||
        startsError(next) ||
        /^(?:See |Type |l\.\d+ |\s*\.\.\.|\s*<)/.test(next)
      ) {
        break;
      }
      message += (last.length >= 78 ? "" : " ") + next;
      last = next;
    }
    const context = lines
      .slice(end, end + 12)
      .find((l) => /^l\.\d+ /.test(l))
      ?.trim();
    result.push(
      message
        .replace(/^! |^\.\//, "")
        .replace(/\s+/g, " ")
        .trim() + (context ? `  [${context}]` : ""),
    );
    if (result.length === 8) break;
  }
  return result;
}

export function compilerDiagnostics(log: string, transcript: string): string[] {
  const details = [...errors(log), ...errors(transcript)];
  for (const line of transcript.split(/\r?\n/)) {
    if (/---line \d+ of file |\b(?:ERROR|FATAL) - /.test(line)) details.push(line.trim());
  }
  for (const traceback of transcript.split("Traceback (most recent call last):").slice(1)) {
    const exception = traceback
      .split(/\r?\n/)
      .find((line) => /^[\w.]+(?:Error|Exception): /.test(line));
    if (!exception) continue;
    const minted = traceback.slice(0, traceback.indexOf(exception)).includes("latexminted");
    details.push((minted ? "latexminted: " : "") + exception);
    if (minted && exception.includes("unexpected keyword argument 'color'")) {
      details.push(
        "latexminted is incompatible with this Python version. Update latexminted or select a compatible Python on PATH, then restart the service and retry.",
      );
    }
  }
  return [...new Set(details)];
}

export function warnings(text: string): string[] {
  const patterns: [RegExp, string][] = [
    [/LaTeX Warning: Reference `([^']+)' on page/g, "Undefined reference: "],
    [/Warning: Citation [`']([^']+)' on page/g, "Undefined citation: "],
    [/LaTeX Warning: Label `([^']+)' multiply defined/g, "Label defined twice: "],
    [/Missing character: There is no (\S+)/g, "Missing glyph: "],
  ];
  return [
    ...new Set(
      patterns.flatMap(([re, label]) => [...text.matchAll(re)].map((m) => label + (m[1] ?? ""))),
    ),
  ].sort();
}

export function fatalLog(log: Buffer | string): boolean {
  return /^(?:!\s*|[^\r\n]+:\d+:\s*)?(?:Emergency stop\.|TeX capacity exceeded)|^\s*\*\*\* \(job aborted|^\s*!?\s*==> Fatal error occurred|^\(That makes 100 errors; please try again\.\)/m.test(
    unwrapLog(log).join("\n"),
  );
}

export function safeMainArg(mainFile: string): string {
  const clean = cleanRelativePath(mainFile);
  if (!clean) {
    throw new BuildError("LaTeX root document path must not be empty.");
  }
  return `./${clean}`;
}

export function safeJobName(mainFile: string): string {
  const raw = NodePath.posix.basename(mainFile.replaceAll("\\", "/"), ".tex").trim();
  const sanitized = raw.replace(/[^A-Za-z0-9._-]+/g, "_");
  if (!sanitized || sanitized.startsWith("-") || sanitized.startsWith(".")) {
    const stripped = sanitized.replace(/^[-.]+/, "");
    return stripped ? `doc_${stripped}` : "main";
  }
  return sanitized;
}

function isDriveRelativeWindowsPath(raw: string): boolean {
  return /^[A-Za-z]:(?![\\/])/u.test(raw);
}

function isAbsoluteAnyPlatform(raw: string): boolean {
  return (
    raw.startsWith("/") ||
    raw.startsWith("\\") ||
    /^[A-Za-z]:[\\/]/u.test(raw) ||
    NodePath.isAbsolute(raw)
  );
}

function assertRegularFileSync(realPath: string, missingMsg: string, notFileMsg: string): void {
  let stat: NodeFS.Stats;
  try {
    stat = NodeFS.statSync(realPath);
  } catch {
    throw new BuildError(missingMsg);
  }
  if (!stat.isFile()) throw new BuildError(notFileMsg);
}

export function validateCompileMainFile(
  cwd: string,
  workspaceRoot: string,
  mainFile: string,
): {
  readonly relative: string;
  readonly arg: string;
  readonly jobName: string;
  readonly realPath: string;
} {
  if (
    !mainFile ||
    mainFile.includes("\0") ||
    isAbsoluteAnyPlatform(mainFile) ||
    isDriveRelativeWindowsPath(mainFile)
  ) {
    throw new BuildError(`Invalid root document path '${mainFile}'.`);
  }
  let clean: string;
  try {
    clean = cleanRelativePath(mainFile);
  } catch {
    throw new BuildError(`Invalid root document path '${mainFile}'.`);
  }
  if (!clean || !/\.tex$/i.test(clean)) {
    throw new BuildError(`Root document '${mainFile}' must be a regular .tex file.`);
  }
  const absolute = NodePath.resolve(cwd, ...clean.split("/"));
  const canonicalInWorkspace = canonicalInside(workspaceRoot, absolute);
  if (!canonicalInWorkspace || !canonicalInside(cwd, absolute)) {
    throw new BuildError(`Root document '${mainFile}' resolves outside the workspace.`);
  }
  assertRegularFileSync(
    canonicalInWorkspace.realPath,
    `Root document '${mainFile}' does not exist.`,
    `Root document '${mainFile}' must be a regular .tex file.`,
  );
  return {
    relative: clean,
    arg: safeMainArg(clean),
    jobName: safeJobName(clean),
    realPath: canonicalInWorkspace.realPath,
  };
}

export function validateLatexmkrcPath(
  cwd: string,
  workspaceRoot: string,
  latexmkrc: string,
): { readonly arg: string; readonly realPath: string; readonly workspaceRelative: string } {
  if (
    !latexmkrc ||
    latexmkrc.includes("\0") ||
    isAbsoluteAnyPlatform(latexmkrc) ||
    isDriveRelativeWindowsPath(latexmkrc)
  ) {
    throw new BuildError("Absolute or invalid latexmkrc paths are not allowed.");
  }
  const canonical = canonicalInside(
    workspaceRoot,
    NodePath.resolve(cwd, ...latexmkrc.replaceAll("\\", "/").split("/")),
  );
  if (!canonical) {
    throw new BuildError("latexmkrc resolves outside the project workspace.");
  }
  assertRegularFileSync(
    canonical.realPath,
    "latexmkrc file does not exist.",
    "latexmkrc must be a regular file.",
  );
  const relFromCwd = NodePath.relative(NodeFS.realpathSync(cwd), canonical.realPath)
    .split(NodePath.sep)
    .join("/");
  return {
    arg:
      relFromCwd.startsWith("./") || relFromCwd.startsWith("../") ? relFromCwd : `./${relFromCwd}`,
    realPath: canonical.realPath,
    workspaceRelative: canonical.relative,
  };
}

export function latexmkArgs(options: {
  engine: LatexEngine;
  jobName: string;
  outDir: string;
  haltOnError?: boolean;
  allowShellEscape?: boolean;
  latexmkrc?: string | null;
  mainFile: string;
}): string[] {
  const engineFlag: Record<LatexEngine, string> = {
    pdflatex: "-pdf",
    xelatex: "-pdfxe",
    lualatex: "-pdflua",
  };
  const rcArg = options.latexmkrc
    ? options.latexmkrc.startsWith("./") || options.latexmkrc.startsWith("../")
      ? options.latexmkrc
      : `./${options.latexmkrc.replaceAll("\\", "/")}`
    : null;
  return [
    "-norc",
    ...(rcArg ? ["-r", rcArg] : []),
    engineFlag[options.engine],
    `-outdir=${options.outDir}`,
    `-jobname=${options.jobName}`,
    "-recorder",
    "-synctex=1",
    "-interaction=nonstopmode",
    options.allowShellEscape ? "-shell-escape" : "-no-shell-escape",
    // -f lets latexmk finish bibtex/makeindex and reruns after a recoverable error, so a PDF
    // with errors still appears.
    ...(options.haltOnError ? ["-halt-on-error"] : ["-f"]),
    "-file-line-error",
    safeMainArg(options.mainFile),
  ];
}

export interface CompileOptions {
  /** Absolute directory latexmk runs in (contains `mainFile`). */
  cwd: string;
  /** Root the main file and latexmkrc must stay inside (defaults to `cwd`). */
  workspaceRoot?: string;
  /** Relative filename of the root `.tex` file inside `cwd` (e.g. `main.tex`). */
  mainFile: string;
  /** latexmk's persistent `-outdir` for this document. */
  outDir: string;
  engine: LatexEngine;
  haltOnError?: boolean;
  /** Keep TeX shell-escape disabled unless explicitly opted in. */
  allowShellEscape?: boolean;
  latexmkrc?: string | null;
  timeoutMs?: number;
  maxTranscriptBytes?: number;
  maxLogBytes?: number;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  onProgress?: (progress: BuildProgress) => void;
}

export interface CompileResult {
  pdfPath: string;
  synctexPath: string | null;
  logPath: string;
  outDir: string;
  jobName: string;
  warnings: string[];
  errors: string[];
  transcript: string;
  seconds: number;
}

export function createBoundedTailBuffer(maxBytes: number): {
  readonly push: (chunk: Buffer) => void;
  readonly toString: (encoding?: BufferEncoding) => string;
  readonly byteLength: () => number;
  readonly isTruncated: () => boolean;
} {
  const limit = Math.max(1, maxBytes);
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  let truncated = false;

  const push = (chunk: Buffer) => {
    if (chunk.byteLength === 0) return;
    if (chunk.byteLength >= limit) {
      chunks.length = 0;
      chunks.push(chunk.subarray(chunk.byteLength - limit));
      totalBytes = limit;
      truncated = true;
      return;
    }
    chunks.push(chunk);
    totalBytes += chunk.byteLength;
    while (totalBytes > limit && chunks.length > 0) {
      const overflow = totalBytes - limit;
      const head = chunks[0]!;
      if (head.byteLength <= overflow) {
        chunks.shift();
        totalBytes -= head.byteLength;
      } else {
        chunks[0] = head.subarray(overflow);
        totalBytes -= overflow;
      }
      truncated = true;
    }
  };

  return {
    push,
    byteLength: () => totalBytes,
    isTruncated: () => truncated,
    toString(encoding: BufferEncoding = "latin1") {
      const body = Buffer.concat(chunks, totalBytes).toString(encoding);
      return truncated ? `[output truncated to last ${limit} bytes]\n${body}` : body;
    },
  };
}

export async function readBoundedFile(
  filePath: string,
  maxBytes: number = MAX_LOG_BYTES,
): Promise<{ readonly buffer: Buffer; readonly truncated: boolean }> {
  const limit = Math.max(1, maxBytes);
  const handle = await NodeFS.promises.open(filePath, "r").catch(() => null);
  if (!handle) return { buffer: Buffer.alloc(0), truncated: false };
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size === 0) return { buffer: Buffer.alloc(0), truncated: false };
    const truncated = stat.size > limit;
    const length = truncated ? limit : stat.size;
    const offset = truncated ? stat.size - limit : 0;
    const buffer = Buffer.allocUnsafe(length);
    const { bytesRead } = await handle.read(buffer, 0, length, offset);
    return { buffer: buffer.subarray(0, bytesRead), truncated };
  } finally {
    await handle.close();
  }
}

const isRelativePathInside = (rel: string): boolean =>
  Boolean(rel) && !NodePath.isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${NodePath.sep}`);

/**
 * Kills the whole process tree: the detached group on POSIX. On Windows, `taskkill /T` finds the
 * descendants through the leader, so it must run while the leader is alive; a failure rejects.
 */
export function killProcessTree(
  pid: number,
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Pure non-Effect latexmk runner.
  platform: NodeJS.Platform = process.platform,
  spawn: typeof NodeChildProcess.spawn = NodeChildProcess.spawn,
): Promise<void> {
  if (platform !== "win32") {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {}
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    const taskkill = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
      stdio: ["ignore", "ignore", "pipe"],
      windowsHide: true,
    });
    let stderr = "";
    taskkill.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    taskkill.once("error", (error) => reject(new Error(`taskkill failed: ${error.message}`)));
    taskkill.once("close", (code) => {
      if (code === 0) resolve();
      else
        reject(
          new Error(
            `taskkill exited with code ${code}${stderr.trim() ? `: ${stderr.trim()}` : ""}`,
          ),
        );
    });
  });
}

/** How long to wait for stdio to close after the leader exits or the tree is killed. */
const PIPE_DRAIN_MS = 2_000;

export async function compileLatex(options: CompileOptions): Promise<CompileResult> {
  const {
    cwd,
    workspaceRoot = cwd,
    mainFile,
    outDir,
    engine,
    haltOnError = false,
    allowShellEscape = false,
    latexmkrc = null,
    timeoutMs = 300_000,
    maxTranscriptBytes = MAX_TRANSCRIPT_BYTES,
    maxLogBytes = MAX_LOG_BYTES,
    signal,
    onProgress,
  } = options;

  if (signal?.aborted) throw new BuildCancelledError();

  const validatedMain = validateCompileMainFile(cwd, workspaceRoot, mainFile);
  const validatedRc = latexmkrc ? validateLatexmkrcPath(cwd, workspaceRoot, latexmkrc) : null;

  await NodeFS.promises.mkdir(outDir, { recursive: true });
  const jobName = validatedMain.jobName;
  const pdfPath = NodePath.join(outDir, `${jobName}.pdf`);
  const logPath = NodePath.join(outDir, `${jobName}.log`);
  const synctexGzPath = NodePath.join(outDir, `${jobName}.synctex.gz`);
  const synctexPlainPath = NodePath.join(outDir, `${jobName}.synctex`);

  const previousPdfStat = await NodeFS.promises.stat(pdfPath).catch(() => null);
  const startedAt = Date.now();

  const relativeOutDir = NodePath.relative(cwd, outDir);
  const outDirArg = isRelativePathInside(relativeOutDir)
    ? relativeOutDir.split(NodePath.sep).join("/")
    : outDir;

  const args = latexmkArgs({
    engine,
    jobName,
    outDir: outDirArg,
    haltOnError,
    allowShellEscape,
    latexmkrc: validatedRc?.arg ?? null,
    mainFile: validatedMain.relative,
  });

  const baseEnv = options.env ?? process.env;
  const env: NodeJS.ProcessEnv = { ...baseEnv, ...buildDate(new Date(), baseEnv) };

  const progress = progressReader((value) => {
    onProgress?.({ ...value, startedAt });
  }, null);
  const transcriptBuffer = createBoundedTailBuffer(maxTranscriptBytes);

  const run = await new Promise<{
    readonly code: number | null;
    readonly killed: "cancel" | "timeout" | null;
    readonly teardownFailure: string | null;
  }>((resolve, reject) => {
    // oxlint-disable-next-line t3code/no-global-process-runtime -- Pure non-Effect latexmk runner.
    const isPosix = process.platform !== "win32";
    const child = NodeChildProcess.spawn("latexmk", args, {
      cwd,
      env,
      detached: isPosix,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let killed: "cancel" | "timeout" | null = null;
    let exitCode: number | null = null;
    let leaderExited = false;
    let settled = false;
    let drainTimer: ReturnType<typeof setTimeout> | null = null;
    let teardown: Promise<string | null> | null = null;

    // A cancel followed by the drain bound asks twice; the first teardown stands.
    const killTree = () => {
      if (teardown !== null || child.pid === undefined || (!isPosix && leaderExited)) return;
      teardown = killProcessTree(child.pid).then(
        () => null,
        (error: unknown) => (error instanceof Error ? error.message : String(error)),
      );
    };
    // Settles only after any teardown finished, so a kill is never reported before it happened.
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (drainTimer) clearTimeout(drainTimer);
      signal?.removeEventListener("abort", onAbort);
      child.stdout?.destroy();
      child.stderr?.destroy();
      void (teardown ?? Promise.resolve(null)).then((teardownFailure) =>
        resolve({ code: exitCode, killed, teardownFailure }),
      );
    };
    // A descendant can keep stdio open after latexmk exits; past the drain bound, kill the
    // group so nothing outlives the compile.
    const startDrain = () => {
      drainTimer ??= setTimeout(() => {
        killTree();
        finish();
      }, PIPE_DRAIN_MS);
    };
    const kill = (reason: "cancel" | "timeout") => {
      if (killed || settled) return;
      killed = reason;
      killTree();
      startDrain();
    };
    const onAbort = () => kill("cancel");
    const timer = setTimeout(() => kill("timeout"), timeoutMs);
    timer.unref();
    signal?.addEventListener("abort", onAbort, { once: true });

    const onData = (chunk: Buffer) => {
      transcriptBuffer.push(chunk);
      progress(chunk);
    };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    child.once("exit", (code) => {
      leaderExited = true;
      exitCode = code;
      startDrain();
    });
    child.once("close", (code) => {
      exitCode ??= code;
      finish();
    });
    child.once("error", (error: NodeJS.ErrnoException) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      reject(
        new BuildError(
          error.code === "ENOENT"
            ? "latexmk was not found. Install TeX Live (or MacTeX) with latexmk."
            : error.message,
        ),
      );
    });
    if (signal?.aborted) onAbort();
  });

  if (run.teardownFailure !== null) {
    throw new BuildError(
      `Could not stop LaTeX: ${run.teardownFailure}. Its processes may still be running.`,
      [],
      undefined,
      true,
    );
  }
  if (run.killed === "cancel") throw new BuildCancelledError();
  if (run.killed === "timeout") {
    throw new BuildError(
      `LaTeX compilation timed out after ${Math.round(timeoutMs / 1000)}s.`,
      [],
      undefined,
      true,
    );
  }
  const exitCode = run.code;

  const transcript = transcriptBuffer.toString("latin1");
  const { buffer: logBuffer } = await readBoundedFile(logPath, maxLogBytes);
  const logText = logBuffer.toString("latin1");
  const diagnostics = compilerDiagnostics(logText, transcript);
  const warningList = warnings(logText);

  const nextPdfStat = await NodeFS.promises.stat(pdfPath).catch(() => null);
  const producedPdf =
    nextPdfStat !== null &&
    nextPdfStat.isFile() &&
    nextPdfStat.size > 0 &&
    (previousPdfStat === null ||
      nextPdfStat.mtimeMs !== previousPdfStat.mtimeMs ||
      nextPdfStat.size !== previousPdfStat.size ||
      exitCode === 0);

  if (exitCode !== 0 && (haltOnError || !producedPdf || fatalLog(logBuffer))) {
    throw new BuildError(
      diagnostics[0] ?? `LaTeX compilation failed with exit code ${exitCode ?? "unknown"}.`,
      diagnostics,
      logText || transcript,
    );
  }

  if (!producedPdf) {
    throw new BuildError(
      diagnostics[0] ?? "LaTeX finished without producing a PDF.",
      diagnostics,
      logText || transcript,
    );
  }

  const fileExists = (p: string) =>
    NodeFS.promises.access(p).then(
      () => true,
      () => false,
    );
  const [hasSynctexGz, hasSynctexPlain] = await Promise.all([
    fileExists(synctexGzPath),
    fileExists(synctexPlainPath),
  ]);
  const synctexPath = hasSynctexGz ? synctexGzPath : hasSynctexPlain ? synctexPlainPath : null;

  return {
    pdfPath,
    synctexPath,
    logPath,
    outDir,
    jobName,
    warnings: warningList,
    errors: exitCode === 0 ? [] : diagnostics,
    transcript,
    seconds: Number(((Date.now() - startedAt) / 1000).toFixed(2)),
  };
}
