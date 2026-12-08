import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type { BuildProgress, LatexCompiler, LatexEngine } from "@papilot/contracts";

import { cleanRelativePath } from "./documents.ts";
import { stripComments } from "./outline.ts";
import { progressReader } from "./progress.ts";
import { canonicalInside } from "./synctex.ts";
import { unwrapLog } from "./texLog.ts";
import { sourceInputKey, sourceInputs, structuralSource } from "./texSource.ts";

export const MAX_TRANSCRIPT_BYTES = 2 * 1024 * 1024;
export const MAX_LOG_BYTES = 4 * 1024 * 1024;

export class BuildError extends Error {
  details: string[];
  log?: string;

  constructor(message: string, details: string[] = [], log?: string) {
    super(message);
    this.name = "BuildError";
    this.details = details;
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

export function includes(text: string): string[] {
  return [...stripComments(text).matchAll(/^\s*\\include\{([^}]+)\}/gm)]
    .map((m) => m[1]?.trim() ?? "")
    .filter(Boolean);
}

export function affectedTargets(
  texts: Record<string, string>,
  changed: readonly string[],
  targets: readonly string[],
): string[] {
  const owners: Record<string, Set<string>> = {};
  const read = (file: string) => texts[file];
  function visit(
    file: string,
    target: string,
    seen: Set<string>,
    importDirs: readonly string[] = [],
  ) {
    const key = sourceInputKey(file, importDirs);
    const text = read(file);
    if (seen.has(key) || text == null) return;
    seen.add(key);
    (owners[file] ??= new Set()).add(target);
    for (const input of sourceInputs(structuralSource(text), ".", read, importDirs)) {
      visit(input.file, target, seen, input.importDirs);
    }
  }
  for (const target of targets) {
    visit(NodePath.posix.extname(target) ? target : `${target}.tex`, target, new Set());
  }
  const selected = new Set<string>();
  for (const file of changed) {
    const fileOwners = owners[file];
    if (!fileOwners) return ["full"];
    for (const owner of fileOwners) selected.add(owner);
  }
  return [...selected].sort();
}

export function auxiliaryDiagnostics(details: readonly string[] = []): boolean {
  return details.some((line) => {
    const file = /^([^\r\n]+?):\d+:/.exec(line)?.[1];
    if (!file) return false;
    const normalized = NodePath.posix.normalize(file.replaceAll("\\", "/"));
    const absolute = NodePath.posix.isAbsolute(normalized) || /^[a-z]:\//i.test(normalized);
    return normalized.startsWith("build/") || (absolute && normalized.includes("/build/"));
  });
}

export function auxiliaryBuildError(error: unknown): error is BuildError {
  return error instanceof BuildError && auxiliaryDiagnostics(error.details);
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

function isAbsoluteAnyPlatform(raw: string): boolean {
  return (
    raw.startsWith("/") ||
    raw.startsWith("\\") ||
    /^[A-Za-z]:/u.test(raw) ||
    NodePath.isAbsolute(raw)
  );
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
  if (!mainFile || mainFile.includes("\0") || isAbsoluteAnyPlatform(mainFile)) {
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
  const canonicalInCwd = canonicalInside(cwd, absolute);
  if (!canonicalInWorkspace || !canonicalInCwd) {
    throw new BuildError(`Root document '${mainFile}' resolves outside the workspace.`);
  }
  let stat: NodeFS.Stats;
  try {
    stat = NodeFS.statSync(canonicalInWorkspace.realPath);
  } catch {
    throw new BuildError(`Root document '${mainFile}' does not exist.`);
  }
  if (!stat.isFile()) {
    throw new BuildError(`Root document '${mainFile}' must be a regular .tex file.`);
  }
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
  if (!latexmkrc || latexmkrc.includes("\0") || isAbsoluteAnyPlatform(latexmkrc)) {
    throw new BuildError("Absolute or invalid latexmkrc paths are not allowed.");
  }
  const normalized = latexmkrc.replaceAll("\\", "/");
  const absolute = NodePath.resolve(cwd, ...normalized.split("/"));
  const canonical = canonicalInside(workspaceRoot, absolute);
  if (!canonical) {
    throw new BuildError("latexmkrc resolves outside the project workspace.");
  }
  let stat: NodeFS.Stats;
  try {
    stat = NodeFS.statSync(canonical.realPath);
  } catch {
    throw new BuildError("latexmkrc file does not exist.");
  }
  if (!stat.isFile()) {
    throw new BuildError("latexmkrc must be a regular file.");
  }
  const realCwd = NodeFS.realpathSync(cwd);
  const relFromCwd = NodePath.relative(realCwd, canonical.realPath).split(NodePath.sep).join("/");
  const arg =
    relFromCwd.startsWith("./") || relFromCwd.startsWith("../") ? relFromCwd : `./${relFromCwd}`;
  return {
    arg,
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
    xelatex: "-xelatex",
    lualatex: "-lualatex",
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
    ...(options.haltOnError ? ["-halt-on-error"] : ["-f"]),
    "-file-line-error",
    safeMainArg(options.mainFile),
  ];
}

export interface CompileOptions {
  /** Absolute directory TeX runs in (contains `mainFile`). */
  cwd: string;
  /** Optional project workspace root used to enforce canonical path containment (defaults to `cwd`). */
  workspaceRoot?: string;
  /** Relative filename of the root `.tex` file inside `cwd` (e.g. `main.tex`). */
  mainFile: string;
  /** Absolute directory where build artifacts (`.pdf`, `.synctex.gz`, `.log`, `.aux`) are written. */
  outDir: string;
  engine: LatexEngine;
  compiler?: LatexCompiler;
  haltOnError?: boolean;
  /** Keep TeX shell-escape disabled unless explicitly opted in. */
  allowShellEscape?: boolean;
  latexmkrc?: string | null;
  timeoutMs?: number;
  killGraceMs?: number;
  maxTranscriptBytes?: number;
  maxLogBytes?: number;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  onProgress?: (progress: BuildProgress) => void;
}

export interface RecordedInputDependency {
  /** Raw path exactly as recorded by TeX (.fls / .fdb_latexmk), with no lexical normalization. */
  readonly rawPath: string;
  /** OS-resolved realpath returned by fs.promises.realpath. */
  readonly realPath: string;
  /** POSIX workspace-relative path of `realPath` inside canonical `workspaceRoot`. */
  readonly relative: string;
}

export interface CollectedDependencies {
  /** Recorder PWD (from `.fls` `PWD <dir>`, falling back to `options.cwd`). */
  readonly cwd: string;
  /** Sorted unique workspace-relative canonical dependency paths. */
  readonly dependencies: string[];
  /** Every in-workspace recorded file resolved by the OS without lexical normalization. */
  readonly recordedInputs: RecordedInputDependency[];
  /** Recorded paths that could not be resolved or escaped `workspaceRoot` via a relative/in-workspace path. */
  readonly unresolvable: string[];
  /** False when any recorded input could not be resolved or escaped `workspaceRoot` (fail closed). */
  readonly cacheable: boolean;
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
  dependencies: string[];
  recordedInputs?: RecordedInputDependency[];
  unresolvableDependencies?: string[];
  dependencyCwd?: string;
  seconds: number;
}

interface KillSpawnHandle {
  readonly unref?: () => void;
  readonly kill?: (signal?: NodeJS.Signals | number) => boolean | void;
  readonly on?: (event: string, listener: (...args: unknown[]) => void) => void;
  readonly once?: (event: string, listener: (...args: unknown[]) => void) => void;
}

export interface KillProcessTreeDeps {
  readonly platform?: NodeJS.Platform;
  readonly kill?: (pid: number, signal?: NodeJS.Signals | number) => boolean | void;
  readonly spawn?: (
    command: string,
    args: ReadonlyArray<string>,
    options: NodeChildProcess.SpawnOptions,
  ) => KillSpawnHandle;
  /** Windows-only per-invocation timeout for the async `taskkill` helper (capped at overall deadline). */
  readonly taskkillTimeoutMs?: number;
  /** Optional guard returning true if the leader process has already exited and been reaped. */
  readonly isAlreadyReaped?: () => boolean;
}

export type ProcessTerminationResult =
  | { readonly status: "terminated" }
  | { readonly status: "failed"; readonly message: string };

export interface ProcessTerminationHandle {
  /** Notify termination tracking that the spawned child leader has exited and been reaped. */
  readonly markReaped: () => void;
  /** Settles once termination is confirmed or the overall deadline reports failure. */
  readonly settled: Promise<ProcessTerminationResult>;
}

export function isProcessAlive(pid: number, deps?: Pick<KillProcessTreeDeps, "kill">): boolean {
  const killFn = deps?.kill ?? ((targetPid, sig) => process.kill(targetPid, sig));
  try {
    killFn(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

export function killProcessTree(
  pid: number,
  signal: NodeJS.Signals,
  deps?: KillProcessTreeDeps,
): KillSpawnHandle | null {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Pure non-Effect subprocess killer.
  const platform = deps?.platform ?? process.platform;
  const killFn = deps?.kill ?? ((targetPid, sig) => process.kill(targetPid, sig));
  const spawnFn = deps?.spawn ?? NodeChildProcess.spawn;

  if (platform === "win32") {
    try {
      const killer = spawnFn("taskkill", ["/PID", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
      killer.unref?.();
      return killer;
    } catch {
      return null;
    }
  }

  if (deps?.isAlreadyReaped?.()) {
    return null;
  }

  try {
    killFn(-pid, signal);
  } catch {
    try {
      killFn(pid, signal);
    } catch {
      // Process already exited.
    }
  }
  return null;
}

export function startProcessTreeTermination(
  pid: number,
  graceMs = 2_000,
  deps?: KillProcessTreeDeps,
): ProcessTerminationHandle {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Pure non-Effect subprocess escalation.
  const platform = deps?.platform ?? process.platform;

  if (platform === "win32") {
    const overallDeadlineMs = Math.max(0, graceMs);
    const helperTimeoutMs = Math.max(
      0,
      Math.min(overallDeadlineMs, deps?.taskkillTimeoutMs ?? Math.floor(overallDeadlineMs * 0.8)),
    );
    let done = false;
    let killerFinished = false;
    let killerFailureReason: string | null = null;
    let killer: KillSpawnHandle | null = null;
    let resolveSettled: ((result: ProcessTerminationResult) => void) | null = null;
    const settled = new Promise<ProcessTerminationResult>((resolve) => {
      resolveSettled = resolve;
    });

    let killerTimeoutTimer: ReturnType<typeof setTimeout> | undefined;
    let pollTimer: ReturnType<typeof setInterval> | undefined;
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;

    const abortHungKiller = () => {
      try {
        killer?.kill?.("SIGKILL");
      } catch {
        // Ignore if taskkill already exited.
      }
    };

    const finish = (result: ProcessTerminationResult) => {
      if (done) return;
      done = true;
      if (killerTimeoutTimer !== undefined) clearTimeout(killerTimeoutTimer);
      if (pollTimer !== undefined) clearInterval(pollTimer);
      if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
      resolveSettled?.(result);
    };

    const checkSettledIfReady = () => {
      if (done || !killerFinished) return;
      if (!isProcessAlive(pid, deps)) {
        finish({ status: "terminated" });
      }
    };

    const startPidPoll = () => {
      if (done || pollTimer !== undefined) return;
      const pollIntervalMs = Math.min(50, Math.max(10, Math.floor(overallDeadlineMs / 4)));
      pollTimer = setInterval(checkSettledIfReady, pollIntervalMs);
      pollTimer.unref();
    };

    const onKillerDone = (reason?: string) => {
      if (done || killerFinished) return;
      killerFinished = true;
      if (reason) killerFailureReason = reason;
      if (killerTimeoutTimer !== undefined) {
        clearTimeout(killerTimeoutTimer);
        killerTimeoutTimer = undefined;
      }
      checkSettledIfReady();
      startPidPoll();
    };

    // Single overall deadline starts immediately when termination begins.
    deadlineTimer = setTimeout(() => {
      if (done) return;
      if (!killerFinished) {
        abortHungKiller();
        killerFinished = true;
        killerFailureReason ??= `taskkill timed out after ${overallDeadlineMs}ms`;
      }
      if (!isProcessAlive(pid, deps)) {
        finish({ status: "terminated" });
        return;
      }
      const detail = killerFailureReason ? ` (${killerFailureReason})` : "";
      finish({
        status: "failed",
        message: `Process ${pid} may still be running after ${overallDeadlineMs}ms termination deadline${detail}.`,
      });
    }, overallDeadlineMs);
    deadlineTimer.unref();

    const spawnFn = deps?.spawn ?? NodeChildProcess.spawn;
    try {
      killer = spawnFn("taskkill", ["/PID", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
      killer.unref?.();
    } catch (error) {
      killerFinished = true;
      killerFailureReason = `taskkill failed to spawn: ${error instanceof Error ? error.message : String(error)}`;
    }

    if (killer && (killer.once || killer.on)) {
      const listen = killer.once
        ? (event: string, fn: (...args: unknown[]) => void) => killer!.once!(event, fn)
        : (event: string, fn: (...args: unknown[]) => void) => killer!.on!(event, fn);
      listen("close", () => onKillerDone());
      listen("exit", () => onKillerDone());
      listen("error", (err) =>
        onKillerDone(
          `taskkill failed: ${err instanceof Error ? err.message : String(err ?? "unknown error")}`,
        ),
      );
      killerTimeoutTimer = setTimeout(() => {
        if (done || killerFinished) return;
        abortHungKiller();
        onKillerDone(`taskkill timed out after ${helperTimeoutMs}ms`);
      }, helperTimeoutMs);
      killerTimeoutTimer.unref();
    } else if (!killerFinished) {
      onKillerDone("taskkill returned no completion handle");
    } else {
      checkSettledIfReady();
      startPidPoll();
    }

    return {
      markReaped: checkSettledIfReady,
      settled,
    };
  }

  // POSIX: signal `-pgid` strictly while the spawned child leader has not been reaped.
  // Once the leader exits and is reaped, stop signalling the group completely to prevent
  // ever signalling a reused PID/PGID without blocking the event loop on external probes.
  let reaped = Boolean(deps?.isAlreadyReaped?.());
  let done = false;
  let resolveSettled: ((result: ProcessTerminationResult) => void) | null = null;
  const settled = new Promise<ProcessTerminationResult>((resolve) => {
    resolveSettled = resolve;
  });
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  let postKillTimer: ReturnType<typeof setTimeout> | undefined;

  const finish = (result: ProcessTerminationResult) => {
    if (done) return;
    done = true;
    if (killTimer !== undefined) clearTimeout(killTimer);
    if (postKillTimer !== undefined) clearTimeout(postKillTimer);
    resolveSettled?.(result);
  };

  if (reaped) {
    finish({ status: "terminated" });
    return {
      markReaped: () => {},
      settled,
    };
  }

  const signalGroup = (signal: NodeJS.Signals) => {
    if (reaped || done) return;
    const killFn = deps?.kill ?? ((targetPid, sig) => process.kill(targetPid, sig));
    try {
      killFn(-pid, signal);
    } catch {
      try {
        killFn(pid, signal);
      } catch {
        // Process already exited.
      }
    }
  };

  signalGroup("SIGTERM");

  killTimer = setTimeout(
    () => {
      if (reaped || done) return;
      signalGroup("SIGKILL");
      if (!isProcessAlive(pid, deps)) {
        finish({ status: "terminated" });
        return;
      }
      postKillTimer = setTimeout(
        () => {
          if (reaped || !isProcessAlive(pid, deps)) {
            finish({ status: "terminated" });
          } else {
            finish({
              status: "failed",
              message: `Process ${pid} may still be running after SIGKILL.`,
            });
          }
        },
        Math.min(250, Math.max(25, Math.floor(graceMs / 2))),
      );
      postKillTimer.unref();
    },
    Math.max(0, graceMs),
  );
  killTimer.unref();

  return {
    markReaped: () => {
      reaped = true;
      finish({ status: "terminated" });
    },
    settled,
  };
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
  let handle: NodeFS.promises.FileHandle;
  try {
    handle = await NodeFS.promises.open(filePath, "r");
  } catch {
    return { buffer: Buffer.alloc(0), truncated: false };
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size === 0) {
      return { buffer: Buffer.alloc(0), truncated: false };
    }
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

function isRelativePathInside(rel: string): boolean {
  if (!rel || NodePath.isAbsolute(rel)) return false;
  return rel !== ".." && !rel.startsWith(`..${NodePath.sep}`);
}

function hasDotDotSegment(rawPath: string): boolean {
  return rawPath.split(/[\\/]+/).includes("..");
}

function isStrictlyUnderDir(dir: string, absPath: string, caseInsensitive = false): boolean {
  const lhs = caseInsensitive ? dir.toLowerCase() : dir;
  const rhs = caseInsensitive ? absPath.toLowerCase() : absPath;
  const rel = NodePath.relative(lhs, rhs);
  return isRelativePathInside(rel);
}

/**
 * Joins a recorder path against `baseDir` WITHOUT lexical normalization (`path.resolve` /
 * `path.normalize`) so symlink/.. traversals such as `alias/../x.tex` reach the OS kernel
 * verbatim, matching how TeX opened the file.
 */
export function joinRawPath(baseDir: string, rawPath: string): string {
  if (isAbsoluteAnyPlatform(rawPath)) {
    return rawPath;
  }
  return baseDir.endsWith(NodePath.sep)
    ? `${baseDir}${rawPath}`
    : `${baseDir}${NodePath.sep}${rawPath}`;
}

const DEPENDENCY_BATCH_SIZE = 32;

export async function collectBuildDependencies(options: {
  readonly flsPath: string;
  readonly fdbPath: string;
  readonly cwd: string;
  readonly workspaceRoot: string;
  readonly outDir: string;
}): Promise<CollectedDependencies> {
  const [flsText, fdbText] = await Promise.all([
    NodeFS.promises.readFile(options.flsPath, "utf8").catch(() => null),
    NodeFS.promises.readFile(options.fdbPath, "utf8").catch(() => null),
  ]);

  let recorderPwd = options.cwd;
  const rawPaths = new Set<string>();

  if (flsText !== null) {
    for (const line of flsText.split(/\r?\n/)) {
      if (line.startsWith("PWD ")) {
        const pwdValue = line.slice("PWD ".length).trim();
        if (pwdValue) {
          recorderPwd = pwdValue;
        }
      } else if (line.startsWith("INPUT ")) {
        const value = line.slice("INPUT ".length).trim();
        if (value) {
          rawPaths.add(value);
        }
      }
    }
  }

  if (fdbText !== null) {
    let inSourceBlock = false;
    for (const line of fdbText.split(/\r?\n/)) {
      if (/^\s*\["/.test(line)) {
        inSourceBlock = true;
        continue;
      }
      if (/^\s*\(generated\)/.test(line)) {
        inSourceBlock = false;
        continue;
      }
      if (!inSourceBlock) continue;
      const quoted = /^\s*"([^"]+)"\s+\d+\s+\d+/.exec(line);
      const value = quoted?.[1]?.trim();
      if (value) {
        rawPaths.add(value);
      }
    }
  }

  const uniqueRawPaths = [...rawPaths];
  const [realRoot, realOutDir] = await Promise.all([
    NodeFS.promises.realpath(options.workspaceRoot).catch(() => null),
    NodeFS.promises.realpath(options.outDir).catch(() => null),
  ]);

  if (realRoot === null) {
    const unresolvable = uniqueRawPaths.sort();
    return {
      cwd: recorderPwd,
      dependencies: [],
      recordedInputs: [],
      unresolvable,
      cacheable: false,
    };
  }

  const resolvedWorkspaceRoot = NodePath.resolve(options.workspaceRoot);
  const resolvedOutDir = NodePath.resolve(options.outDir);
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Platform case-folding check.
  const caseInsensitivePlatform = process.platform === "darwin" || process.platform === "win32";

  const isExternalSystemPath = (rawPath: string): boolean => {
    if (!isAbsoluteAnyPlatform(rawPath) || hasDotDotSegment(rawPath)) {
      return false;
    }
    const normalized = NodePath.resolve(rawPath);
    const sameRoot = (a: string, b: string) =>
      caseInsensitivePlatform ? a.toLowerCase() === b.toLowerCase() : a === b;
    if (
      sameRoot(normalized, resolvedWorkspaceRoot) ||
      sameRoot(normalized, realRoot) ||
      isStrictlyUnderDir(resolvedWorkspaceRoot, normalized, caseInsensitivePlatform) ||
      isStrictlyUnderDir(realRoot, normalized, caseInsensitivePlatform)
    ) {
      return false;
    }
    return true;
  };

  const isMissingOutDirArtifact = (rawPath: string): boolean => {
    if (hasDotDotSegment(rawPath)) return false;
    const candidate = isAbsoluteAnyPlatform(rawPath)
      ? NodePath.resolve(rawPath)
      : NodePath.resolve(recorderPwd, rawPath);
    return (
      isStrictlyUnderDir(resolvedOutDir, candidate, caseInsensitivePlatform) ||
      (realOutDir !== null && isStrictlyUnderDir(realOutDir, candidate, caseInsensitivePlatform))
    );
  };

  const recordedInputs: RecordedInputDependency[] = [];
  const unresolvable: string[] = [];

  for (let i = 0; i < uniqueRawPaths.length; i += DEPENDENCY_BATCH_SIZE) {
    const batch = uniqueRawPaths.slice(i, i + DEPENDENCY_BATCH_SIZE);
    const results = await Promise.all(
      batch.map(async (rawPath) => {
        const joined = joinRawPath(recorderPwd, rawPath);
        let realPath: string;
        try {
          realPath = await NodeFS.promises.realpath(joined);
        } catch {
          if (isMissingOutDirArtifact(rawPath)) {
            return { kind: "skip" as const };
          }
          return { kind: "unresolvable" as const, rawPath };
        }

        if (realOutDir !== null && isStrictlyUnderDir(realOutDir, realPath)) {
          return { kind: "skip" as const };
        }

        if (!isStrictlyUnderDir(realRoot, realPath)) {
          if (realPath === realRoot) {
            return { kind: "skip" as const };
          }
          if (isExternalSystemPath(rawPath)) {
            return { kind: "skip" as const };
          }
          // Any relative or in-workspace path resolving outside workspaceRoot fails closed.
          return { kind: "unresolvable" as const, rawPath };
        }

        let stat: NodeFS.Stats;
        try {
          stat = await NodeFS.promises.stat(realPath);
        } catch {
          return { kind: "unresolvable" as const, rawPath };
        }
        if (!stat.isFile()) {
          return { kind: "skip" as const };
        }

        const relative = NodePath.relative(realRoot, realPath).split(NodePath.sep).join("/");
        return {
          kind: "input" as const,
          entry: { rawPath, realPath, relative } satisfies RecordedInputDependency,
        };
      }),
    );

    for (const outcome of results) {
      if (outcome.kind === "input") {
        recordedInputs.push(outcome.entry);
      } else if (outcome.kind === "unresolvable") {
        unresolvable.push(outcome.rawPath);
      }
    }
  }

  recordedInputs.sort((a, b) =>
    a.rawPath === b.rawPath
      ? a.realPath.localeCompare(b.realPath)
      : a.rawPath.localeCompare(b.rawPath),
  );
  unresolvable.sort();
  const dependencies = [...new Set(recordedInputs.map((entry) => entry.relative))].sort();

  return {
    cwd: recorderPwd,
    dependencies,
    recordedInputs,
    unresolvable,
    cacheable: unresolvable.length === 0,
  };
}

export async function compileLatex(options: CompileOptions): Promise<CompileResult> {
  const {
    cwd,
    workspaceRoot = cwd,
    mainFile,
    outDir,
    engine,
    compiler = "latexmk",
    haltOnError = false,
    allowShellEscape = false,
    latexmkrc = null,
    timeoutMs = 300_000,
    killGraceMs = 2_000,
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
  const flsPath = NodePath.join(outDir, `${jobName}.fls`);
  const fdbPath = NodePath.join(outDir, `${jobName}.fdb_latexmk`);
  const synctexGzPath = NodePath.join(outDir, `${jobName}.synctex.gz`);
  const synctexPlainPath = NodePath.join(outDir, `${jobName}.synctex`);

  const previousPdfStat = await NodeFS.promises.stat(pdfPath).catch(() => null);
  const startedAt = Date.now();

  const relativeOutDir = NodePath.relative(cwd, outDir);
  const outDirArg = isRelativePathInside(relativeOutDir)
    ? relativeOutDir.split(NodePath.sep).join("/")
    : outDir;

  const command = compiler === "phitex" ? "phitex" : "latexmk";
  const args =
    compiler === "phitex"
      ? [
          "compile",
          "--engine",
          engine,
          "--outdir",
          outDirArg,
          ...(haltOnError ? ["--halt-on-error"] : []),
          validatedMain.arg,
        ]
      : latexmkArgs({
          engine,
          jobName,
          outDir: outDirArg,
          haltOnError,
          allowShellEscape,
          latexmkrc: validatedRc?.arg ?? null,
          mainFile: validatedMain.relative,
        });

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...buildDate(new Date(), options.env ?? process.env),
    ...options.env,
  };

  const progress = progressReader((value) => {
    onProgress?.({ ...value, startedAt });
  }, null);

  const transcriptBuffer = createBoundedTailBuffer(maxTranscriptBytes);
  let timedOut = false;

  const exitCode = await new Promise<number | null>((resolve, reject) => {
    const child = NodeChildProcess.spawn(command, args, {
      cwd,
      env,
      // oxlint-disable-next-line t3code/no-global-process-runtime -- Pure non-Effect latexmk runner.
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    let leaderReaped = false;
    let termination: ProcessTerminationHandle | null = null;
    const onAbort = () => {
      if (leaderReaped || termination !== null || !child.pid) return;
      termination = startProcessTreeTermination(child.pid, killGraceMs, {
        isAlreadyReaped: () => leaderReaped,
      });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      onAbort();
    }, timeoutMs);
    timer.unref();

    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) {
      onAbort();
    }

    const onData = (chunk: Buffer) => {
      transcriptBuffer.push(chunk);
      progress(chunk);
    };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);

    const cleanupMainTimer = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };

    child.once("exit", () => {
      leaderReaped = true;
      termination?.markReaped();
    });

    child.once("error", (error: NodeJS.ErrnoException) => {
      leaderReaped = true;
      cleanupMainTimer();
      termination?.markReaped();
      if (error.code === "ENOENT") {
        reject(
          new BuildError(
            compiler === "phitex"
              ? "PhiTeX was not found. Install it from phitex.org, or choose latexmk in Settings."
              : `${command} was not found. Install TeX Live (or MacTeX) with latexmk.`,
          ),
        );
      } else {
        reject(new BuildError(error.message));
      }
    });

    child.once("close", (code) => {
      leaderReaped = true;
      cleanupMainTimer();
      if (termination !== null) {
        termination.markReaped();
        void termination.settled.then(() => resolve(code));
        return;
      }
      resolve(code);
    });
  });

  if (signal?.aborted) throw new BuildCancelledError();
  if (timedOut) {
    throw new BuildError(`LaTeX compilation timed out after ${Math.round(timeoutMs / 1000)}s.`);
  }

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

  const [hasSynctexGz, hasSynctexPlain] = await Promise.all([
    NodeFS.promises.access(synctexGzPath).then(
      () => true,
      () => false,
    ),
    NodeFS.promises.access(synctexPlainPath).then(
      () => true,
      () => false,
    ),
  ]);
  const synctexPath = hasSynctexGz ? synctexGzPath : hasSynctexPlain ? synctexPlainPath : null;

  const collectedDeps = await collectBuildDependencies({
    flsPath,
    fdbPath,
    cwd,
    workspaceRoot,
    outDir,
  });

  return {
    pdfPath,
    synctexPath,
    logPath,
    outDir,
    jobName,
    warnings: warningList,
    errors: exitCode === 0 ? [] : diagnostics,
    transcript,
    dependencies: collectedDeps.dependencies,
    recordedInputs: collectedDeps.recordedInputs,
    unresolvableDependencies: collectedDeps.unresolvable,
    dependencyCwd: collectedDeps.cwd,
    seconds: Number(((Date.now() - startedAt) / 1000).toFixed(2)),
  };
}
