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

export function isDriveRelativeWindowsPath(raw: string): boolean {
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
  dependenciesCacheable?: boolean;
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
  /** Optional monotonic clock in milliseconds (defaults to `performance.now`). */
  readonly now?: () => number;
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
      } catch {}
    };

    const finish = (result: ProcessTerminationResult) => {
      if (done) return;
      done = true;
      clearTimeout(killerTimeoutTimer);
      clearInterval(pollTimer);
      clearTimeout(deadlineTimer);
      resolveSettled?.(result);
    };

    const checkSettledIfReady = () => {
      if (!done && killerFinished && !isProcessAlive(pid, deps)) {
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

  // POSIX: outside an active cancellation (leader already reaped), send zero signals.
  // During an active cancellation, SIGTERM `-pgid`, wait a bounded grace window, and send
  // SIGKILL `-pgid` at most ONCE if wall-clock elapsed time is still within 2.5s.
  const MAX_POSIX_CANCEL_WINDOW_MS = 2_500;
  const boundedGraceMs = Math.min(2_000, Math.max(0, graceMs));
  const killFn = deps?.kill ?? ((targetPid, sig) => process.kill(targetPid, sig));
  const nowFn = deps?.now ?? (() => performance.now());

  let done = false;
  let sigkillSent = false;
  let resolveSettled: ((result: ProcessTerminationResult) => void) | null = null;
  const settled = new Promise<ProcessTerminationResult>((resolve) => {
    resolveSettled = resolve;
  });
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  let pollTimer: ReturnType<typeof setInterval> | undefined;
  let postKillTimer: ReturnType<typeof setTimeout> | undefined;

  const finish = (result: ProcessTerminationResult) => {
    if (done) return;
    done = true;
    clearTimeout(killTimer);
    clearInterval(pollTimer);
    clearTimeout(postKillTimer);
    resolveSettled?.(result);
  };

  if (deps?.isAlreadyReaped?.()) {
    finish({ status: "terminated" });
    return { markReaped: () => {}, settled };
  }

  const isGroupAlive = (): boolean => isProcessAlive(-pid, { kill: killFn });

  const signalGroup = (signal: NodeJS.Signals) => {
    try {
      killFn(-pid, signal);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ESRCH") return;
      try {
        killFn(pid, signal);
      } catch {}
    }
  };

  const cancelStartedAt = nowFn();
  signalGroup("SIGTERM");

  const startGroupGonePoll = () => {
    if (done || pollTimer !== undefined) return;
    const intervalMs = Math.min(50, Math.max(10, Math.floor(boundedGraceMs / 4)));
    pollTimer = setInterval(() => {
      if (!isGroupAlive()) finish({ status: "terminated" });
    }, intervalMs);
    pollTimer.unref();
  };

  killTimer = setTimeout(() => {
    if (done || sigkillSent) return;
    if (!isGroupAlive()) {
      finish({ status: "terminated" });
      return;
    }
    if (nowFn() - cancelStartedAt > MAX_POSIX_CANCEL_WINDOW_MS) {
      finish({
        status: "failed",
        message: `Process ${pid} may still be running (POSIX cancellation window exceeded before SIGKILL).`,
      });
      return;
    }
    sigkillSent = true;
    signalGroup("SIGKILL");
    if (!isGroupAlive()) {
      finish({ status: "terminated" });
      return;
    }
    startGroupGonePoll();
    postKillTimer = setTimeout(
      () => {
        finish(
          !isGroupAlive()
            ? { status: "terminated" }
            : { status: "failed", message: `Process ${pid} may still be running after SIGKILL.` },
        );
      },
      Math.min(250, Math.max(25, Math.floor(boundedGraceMs / 2))),
    );
    postKillTimer.unref();
  }, boundedGraceMs);
  killTimer.unref();

  return {
    markReaped: () => {
      if (done) return;
      if (!isGroupAlive()) {
        finish({ status: "terminated" });
        return;
      }
      startGroupGonePoll();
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

const hasDotDotSegment = (rawPath: string): boolean => rawPath.split(/[\\/]+/).includes("..");

const isStrictlyUnderDir = (dir: string, absPath: string, caseInsensitive = false): boolean =>
  isRelativePathInside(
    NodePath.relative(
      caseInsensitive ? dir.toLowerCase() : dir,
      caseInsensitive ? absPath.toLowerCase() : absPath,
    ),
  );

// Join recorder path without lexical normalization so symlink/.. traversals reach the OS verbatim.
export function joinRawPath(baseDir: string, rawPath: string): string {
  if (isAbsoluteAnyPlatform(rawPath)) return rawPath;
  return baseDir.endsWith(NodePath.sep)
    ? `${baseDir}${rawPath}`
    : `${baseDir}${NodePath.sep}${rawPath}`;
}

const DEPENDENCY_BATCH_SIZE = 32;
const KPSEWHICH_TIMEOUT_MS = 3_000;
const KPSEWHICH_MAX_STDOUT_BYTES = 64 * 1024;

export interface TexDistributionInfo {
  readonly identity: string | null;
  readonly roots: ReadonlyArray<string>;
  readonly rawRoots: ReadonlyArray<string>;
}

const texDistributionCache = new Map<string, TexDistributionInfo>();
const texDistributionInFlight = new Map<string, Promise<TexDistributionInfo>>();

async function resolveKpsewhichBinary(
  env: NodeJS.ProcessEnv,
): Promise<{ readonly realBin: string; readonly identity: string } | null> {
  const pathValue = env.PATH ?? env.Path ?? "";
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Platform executable lookup.
  const isWin = process.platform === "win32";
  const names = isWin
    ? ["kpsewhich.exe", "kpsewhich.cmd", "kpsewhich.bat", "kpsewhich"]
    : ["kpsewhich"];
  const accessMode = isWin ? NodeFS.constants.F_OK : NodeFS.constants.X_OK;
  for (const dir of pathValue.split(NodePath.delimiter)) {
    if (!dir) continue;
    for (const name of names) {
      const candidate = NodePath.join(dir, name);
      try {
        await NodeFS.promises.access(candidate, accessMode);
        const realBin = await NodeFS.promises.realpath(candidate);
        const stat = await NodeFS.promises.stat(realBin, { bigint: true });
        if (stat.isFile()) return { realBin, identity: `${realBin}:${stat.ino}:${stat.mtimeNs}` };
      } catch {}
    }
  }
  return null;
}

function queryKpsewhichVar(
  binPath: string,
  name: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<string | null> {
  return new Promise((resolve) => {
    let settled = false;
    let bytes = 0;
    const chunks: Buffer[] = [];
    // oxlint-disable-next-line t3code/no-global-process-runtime -- Detached process group for hard SIGKILL.
    const isPosix = process.platform !== "win32";
    const child = NodeChildProcess.spawn(binPath, [`-var-value=${name}`], {
      env,
      detached: isPosix,
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    });
    const finish = (value: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      try {
        if (isPosix && child.pid) process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {
        try {
          child.kill("SIGKILL");
        } catch {}
      }
      child.stdout?.destroy();
      finish(null);
    }, timeoutMs);
    timer.unref();
    child.stdout?.on("data", (chunk: Buffer) => {
      if (bytes < KPSEWHICH_MAX_STDOUT_BYTES) {
        chunks.push(chunk.subarray(0, KPSEWHICH_MAX_STDOUT_BYTES - bytes));
        bytes += chunk.byteLength;
      }
    });
    child.once("error", () => finish(null));
    child.once("close", (code) => {
      finish(code === 0 ? Buffer.concat(chunks).toString("utf8").trim() : null);
    });
  });
}

// Resolves TEXMFDIST/TEXMFSYSDIST via kpsewhich; caches only complete resolved lookups by binary identity.
export async function getTexDistributionInfo(
  env: NodeJS.ProcessEnv = process.env,
  options?: { readonly timeoutMs?: number },
): Promise<TexDistributionInfo> {
  const bin = await resolveKpsewhichBinary(env);
  if (!bin) return { identity: null, roots: [], rawRoots: [] };
  const cacheKey = `${bin.identity}\0${env.TEXMFDIST ?? ""}\0${env.TEXMFSYSDIST ?? ""}`;
  const cached = texDistributionCache.get(cacheKey);
  if (cached) return cached;
  const inFlight = texDistributionInFlight.get(cacheKey);
  if (inFlight) return inFlight;

  const timeoutMs = Math.max(1, options?.timeoutMs ?? KPSEWHICH_TIMEOUT_MS);
  const promise = (async (): Promise<TexDistributionInfo> => {
    const [dist, sysDist] = await Promise.all([
      queryKpsewhichVar(bin.realBin, "TEXMFDIST", env, timeoutMs),
      queryKpsewhichVar(bin.realBin, "TEXMFSYSDIST", env, timeoutMs),
    ]);
    const rawDirs = new Set<string>();
    for (const raw of [dist, sysDist]) {
      if (raw === null) continue;
      for (const part of raw.split(NodePath.delimiter)) {
        const cleaned = part.trim().replace(/^!+/, "");
        if (cleaned) rawDirs.add(cleaned);
      }
    }
    const rawRoots = [...new Set([...rawDirs].map((dir) => NodePath.resolve(dir)))];
    const realDirs = await Promise.all(
      [...rawDirs].map((dir) => NodeFS.promises.realpath(dir).catch(() => null)),
    );
    const roots = [...new Set(realDirs.filter((dir): dir is string => dir !== null))];
    const info: TexDistributionInfo = { identity: bin.identity, roots, rawRoots };
    if (
      dist !== null &&
      sysDist !== null &&
      roots.length > 0 &&
      realDirs.every((d) => d !== null)
    ) {
      texDistributionCache.set(cacheKey, info);
    }
    return info;
  })().finally(() => {
    texDistributionInFlight.delete(cacheKey);
  });
  texDistributionInFlight.set(cacheKey, promise);
  return promise;
}

export async function getTexDistributionRoots(
  env: NodeJS.ProcessEnv = process.env,
  options?: { readonly timeoutMs?: number },
): Promise<ReadonlyArray<string>> {
  return (await getTexDistributionInfo(env, options)).roots;
}

const FDB_VERSION_RE = /^\s*# Fdb version (\d+)\s*$/;
const FDB_RULE_RE =
  /^\s*\["([^"]+)"\]\s+-?\d+(?:\.\d+)?\s+"[^"]*"\s+"[^"]*"\s+"[^"]*"\s+-?\d+(?:\.\d+)?\s+-?\d+\s*$/;
const FDB_TEX_RULE_RE = /^(?:pdf|xe|lua|dvilua)?latex(?:\s|$)/i;
const FDB_GENERATED_HEADER_RE = /^\s*\(generated\)\s*$/;
const FDB_REWRITTEN_HEADER_RE = /^\s*\(rewritten before read\)\s*$/;
const FDB_SOURCE_HEADER_RE = /^\s*\(source\)\s*$/;
const FDB_SOURCE_ENTRY_RE =
  /^\s*"([^"]+)"\s+-?\d+(?:\.\d+)?\s+-?\d+(?:\s+[^\s"]+)?(?:\s+"([^"]*)")?\s*$/;
const FDB_GENERATED_ENTRY_RE = /^\s*"[^"]+"\s*$/;

async function readRecorderFile(
  filePath: string,
): Promise<{ readonly text: string | null; readonly readError: boolean }> {
  try {
    return { text: await NodeFS.promises.readFile(filePath, "utf8"), readError: false };
  } catch (error) {
    return { text: null, readError: (error as NodeJS.ErrnoException)?.code !== "ENOENT" };
  }
}

export async function collectBuildDependencies(options: {
  readonly flsPath: string;
  readonly fdbPath: string;
  readonly cwd: string;
  readonly workspaceRoot: string;
  readonly outDir: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly exemptRoots?: ReadonlyArray<string>;
}): Promise<CollectedDependencies> {
  const [flsRead, fdbRead] = await Promise.all([
    readRecorderFile(options.flsPath),
    readRecorderFile(options.fdbPath),
  ]);

  let recorderPwd = options.cwd;
  const rawPaths = new Set<string>();
  let flsParseError = false;
  let fdbParseError = false;

  if (flsRead.text !== null) {
    let sawPwd = false;
    let inputCount = 0;
    for (const line of flsRead.text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      if (line.startsWith("PWD ")) {
        const pwdValue = line.slice(4).trim();
        if (pwdValue) {
          sawPwd = true;
          recorderPwd = pwdValue;
        } else flsParseError = true;
      } else if (line.startsWith("INPUT ")) {
        const value = line.slice(6).trim();
        if (value) {
          inputCount++;
          rawPaths.add(value);
        } else flsParseError = true;
      } else if (line.startsWith("OUTPUT ")) {
        if (!line.slice(7).trim()) flsParseError = true;
      } else flsParseError = true;
    }
    if (!sawPwd || inputCount === 0) flsParseError = true;
  }

  if (fdbRead.text !== null) {
    let fdbVersion: number | null = null;
    let section: "none" | "source" | "generated" | "rewritten" = "none";
    const parsedRules = new Set<string>();
    const referencedRules = new Set<string>();
    let ruleSources = 0;
    let sawGenerated = false;
    let sawRewritten = false;
    let sawTexRule = false;
    const isRuleComplete = () =>
      ruleSources > 0 && sawGenerated && (fdbVersion === 3 || sawRewritten);
    if (!fdbRead.text.endsWith("\n")) fdbParseError = true;
    for (const line of fdbRead.text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (fdbVersion === null) {
        const num = Number(FDB_VERSION_RE.exec(line)?.[1]);
        if (num === 3 || num === 4) fdbVersion = num;
        else {
          fdbParseError = true;
          break;
        }
        continue;
      }
      if (trimmed.startsWith("#")) continue;
      const ruleMatch = FDB_RULE_RE.exec(line);
      if (ruleMatch) {
        if (parsedRules.size > 0 && !isRuleComplete()) fdbParseError = true;
        const ruleName = ruleMatch[1]!;
        if (parsedRules.has(ruleName)) fdbParseError = true;
        parsedRules.add(ruleName);
        if (FDB_TEX_RULE_RE.test(ruleName)) sawTexRule = true;
        ruleSources = 0;
        sawGenerated = false;
        sawRewritten = false;
        section = "source";
      } else if (FDB_GENERATED_HEADER_RE.test(line)) {
        if (parsedRules.size === 0 || sawGenerated) fdbParseError = true;
        sawGenerated = true;
        section = "generated";
      } else if (FDB_REWRITTEN_HEADER_RE.test(line)) {
        if (parsedRules.size === 0 || !sawGenerated || sawRewritten) fdbParseError = true;
        sawRewritten = true;
        section = "rewritten";
      } else if (FDB_SOURCE_HEADER_RE.test(line)) {
        if (parsedRules.size === 0 || sawGenerated) fdbParseError = true;
        section = "source";
      } else if (section === "source") {
        const srcMatch = FDB_SOURCE_ENTRY_RE.exec(line);
        if (srcMatch?.[1]?.trim()) {
          rawPaths.add(srcMatch[1]);
          if (srcMatch[2]) referencedRules.add(srcMatch[2]);
          ruleSources++;
        } else fdbParseError = true;
      } else if (section === "generated" || section === "rewritten") {
        if (!FDB_GENERATED_ENTRY_RE.test(line)) fdbParseError = true;
      } else fdbParseError = true;
    }
    if (
      fdbVersion === null ||
      parsedRules.size === 0 ||
      !sawTexRule ||
      !isRuleComplete() ||
      [...referencedRules].some((rule) => !parsedRules.has(rule))
    ) {
      fdbParseError = true;
    }
  }

  const [realRoot, realOutDir, realRecorderPwd, exemptInfo] = await Promise.all([
    NodeFS.promises.realpath(options.workspaceRoot).catch(() => null),
    NodeFS.promises.realpath(options.outDir).catch(() => null),
    NodeFS.promises.realpath(recorderPwd).catch(() => recorderPwd),
    options.exemptRoots !== undefined
      ? Promise.all(
          options.exemptRoots.map((root) => NodeFS.promises.realpath(root).catch(() => null)),
        ).then((dirs) => ({
          roots: [...new Set(dirs.filter((dir): dir is string => dir !== null))],
          rawRoots: [...new Set(options.exemptRoots!.map((root) => NodePath.resolve(root)))],
        }))
      : getTexDistributionInfo(options.env),
  ]);

  const uniqueRawPaths = [...rawPaths];
  const missingOrUnreadableRecorder =
    flsRead.readError ||
    fdbRead.readError ||
    flsRead.text === null ||
    fdbRead.text === null ||
    flsParseError ||
    fdbParseError ||
    uniqueRawPaths.length === 0;

  if (realRoot === null) {
    return {
      cwd: realRecorderPwd,
      dependencies: [],
      recordedInputs: [],
      unresolvable: uniqueRawPaths.sort(),
      cacheable: false,
    };
  }

  const resolvedWorkspaceRoot = NodePath.resolve(options.workspaceRoot);
  const resolvedOutDir = NodePath.resolve(options.outDir);
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Platform case-folding check.
  const caseInsensitivePlatform = process.platform === "darwin" || process.platform === "win32";
  const allExemptRoots = [...new Set([...exemptInfo.roots, ...exemptInfo.rawRoots])];

  const isUnderAnyRoot = (roots: ReadonlyArray<string>, absPath: string): boolean =>
    roots.some(
      (root) =>
        (caseInsensitivePlatform
          ? absPath.toLowerCase() === root.toLowerCase()
          : absPath === root) || isStrictlyUnderDir(root, absPath, caseInsensitivePlatform),
    );

  const isDirectAbsoluteExternalPath = (rawPath: string): boolean => {
    const isWinAbs = rawPath.startsWith("\\\\") || /^[A-Za-z]:[\\/]/u.test(rawPath);
    if ((!rawPath.startsWith("/") && !isWinAbs) || hasDotDotSegment(rawPath)) return false;
    const normalized = isWinAbs ? NodePath.win32.resolve(rawPath) : NodePath.resolve(rawPath);
    return !isUnderAnyRoot([resolvedWorkspaceRoot, realRoot], normalized);
  };

  const isMissingOutDirArtifact = (rawPath: string): boolean => {
    if (hasDotDotSegment(rawPath)) return false;
    const candidate = isAbsoluteAnyPlatform(rawPath)
      ? NodePath.resolve(rawPath)
      : NodePath.resolve(realRecorderPwd, rawPath);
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
        if (isDriveRelativeWindowsPath(rawPath)) {
          return { kind: "unresolvable" as const, rawPath };
        }
        const joined = joinRawPath(realRecorderPwd, rawPath);
        let realPath: string;
        try {
          realPath = await NodeFS.promises.realpath(joined);
        } catch {
          return isMissingOutDirArtifact(rawPath)
            ? { kind: "skip" as const }
            : { kind: "unresolvable" as const, rawPath };
        }

        if (realOutDir !== null && isStrictlyUnderDir(realOutDir, realPath)) {
          return { kind: "skip" as const };
        }
        // Exempt ONLY when BOTH the raw lookup path and resolved realpath lie in a dist root.
        const lookupInExemptDist =
          isAbsoluteAnyPlatform(rawPath) &&
          !hasDotDotSegment(rawPath) &&
          isUnderAnyRoot(allExemptRoots, NodePath.resolve(rawPath));
        if (lookupInExemptDist && isUnderAnyRoot(exemptInfo.roots, realPath)) {
          return { kind: "skip" as const };
        }

        const inWorkspace = isStrictlyUnderDir(realRoot, realPath);
        if (!inWorkspace) {
          if (realPath === realRoot) return { kind: "skip" as const };
          if (!isDirectAbsoluteExternalPath(rawPath)) {
            return { kind: "unresolvable" as const, rawPath };
          }
        }

        const stat = await NodeFS.promises.stat(realPath).catch(() => null);
        if (!stat) return { kind: "unresolvable" as const, rawPath };
        if (!stat.isFile()) return { kind: "skip" as const };

        const relative = inWorkspace
          ? NodePath.relative(realRoot, realPath).split(NodePath.sep).join("/")
          : realPath;
        return {
          kind: "input" as const,
          entry: { rawPath, realPath, relative } satisfies RecordedInputDependency,
        };
      }),
    );

    for (const outcome of results) {
      if (outcome.kind === "input") recordedInputs.push(outcome.entry);
      else if (outcome.kind === "unresolvable") unresolvable.push(outcome.rawPath);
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
    cwd: realRecorderPwd,
    dependencies,
    recordedInputs,
    unresolvable,
    cacheable: !missingOrUnreadableRecorder && unresolvable.length === 0,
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
  let terminationFailure: string | null = null;

  const exitCode = await new Promise<number | null>((resolve, reject) => {
    let settledPromise = false;
    const resolveOnce = (code: number | null) => {
      if (settledPromise) return;
      settledPromise = true;
      resolve(code);
    };
    const rejectOnce = (error: unknown) => {
      if (settledPromise) return;
      settledPromise = true;
      reject(error);
    };

    // oxlint-disable-next-line t3code/no-global-process-runtime -- Pure non-Effect latexmk runner.
    const isPosix = process.platform !== "win32";
    const child = NodeChildProcess.spawn(command, args, {
      cwd,
      env,
      detached: isPosix,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    let aborted = false;
    let leaderReaped = false;
    let pipesClosed = false;
    let termination: ProcessTerminationHandle | null = null;

    const cleanupMainTimer = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };

    const forceSettleAborted = () => {
      cleanupMainTimer();
      child.stdout?.destroy();
      child.stderr?.destroy();
      resolveOnce(null);
    };

    const onAbort = () => {
      if (aborted) return;
      aborted = true;
      const doneReaped = () => leaderReaped && (!isPosix || pipesClosed);
      if (!child.pid || doneReaped() || (leaderReaped && isPosix && !isProcessAlive(-child.pid))) {
        forceSettleAborted();
        return;
      }
      termination = startProcessTreeTermination(child.pid, killGraceMs, {
        isAlreadyReaped: doneReaped,
      });
      if (leaderReaped) termination.markReaped();
      void termination.settled.then((result) => {
        if (result.status === "failed") terminationFailure = result.message;
        forceSettleAborted();
      });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      onAbort();
    }, timeoutMs);
    timer.unref();

    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();

    const onData = (chunk: Buffer) => {
      transcriptBuffer.push(chunk);
      progress(chunk);
    };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);

    child.once("exit", () => {
      leaderReaped = true;
      termination?.markReaped();
    });

    child.once("error", (error: NodeJS.ErrnoException) => {
      leaderReaped = true;
      pipesClosed = true;
      cleanupMainTimer();
      termination?.markReaped();
      if (error.code === "ENOENT") {
        rejectOnce(
          new BuildError(
            compiler === "phitex"
              ? "PhiTeX was not found. Install it from phitex.org, or choose latexmk in Settings."
              : `${command} was not found. Install TeX Live (or MacTeX) with latexmk.`,
          ),
        );
      } else {
        rejectOnce(new BuildError(error.message));
      }
    });

    child.once("close", (code) => {
      leaderReaped = true;
      pipesClosed = true;
      cleanupMainTimer();
      if (termination !== null) {
        termination.markReaped();
        return;
      }
      resolveOnce(code);
    });
  });

  if (terminationFailure !== null) throw new BuildError(terminationFailure);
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

  const collectedDeps = await collectBuildDependencies({
    flsPath,
    fdbPath,
    cwd,
    workspaceRoot,
    outDir,
    env,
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
    dependenciesCacheable: collectedDeps.cacheable,
    seconds: Number(((Date.now() - startedAt) / 1000).toFixed(2)),
  };
}
