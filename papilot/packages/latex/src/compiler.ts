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
  seconds: number;
}

interface KillSpawnHandle {
  readonly unref?: () => void;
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
  readonly readProcessStartTime?: (pid: number) => string | null;
  readonly leaderStartTime?: string | null;
}

export function readProcessStartTime(
  pid: number,
  deps?: Pick<KillProcessTreeDeps, "platform" | "readProcessStartTime">,
): string | null {
  if (deps?.readProcessStartTime) {
    return deps.readProcessStartTime(pid);
  }
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Pure non-Effect POSIX start-time probe.
  const platform = deps?.platform ?? process.platform;
  if (platform === "win32" || !Number.isInteger(pid) || pid <= 0) {
    return null;
  }
  if (platform === "linux") {
    try {
      const stat = NodeFS.readFileSync(`/proc/${pid}/stat`, "utf8");
      const rparen = stat.lastIndexOf(")");
      if (rparen === -1) return null;
      const fields = stat
        .slice(rparen + 2)
        .trim()
        .split(/\s+/);
      // Field 22 in /proc/<pid>/stat is starttime (index 19 after comm + state).
      return fields[19] ?? null;
    } catch {
      return null;
    }
  }
  try {
    const res = NodeChildProcess.spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], {
      encoding: "utf8",
      timeout: 500,
    });
    if (res.status !== 0) return null;
    const value = (res.stdout ?? "").trim();
    return value.length > 0 ? value : null;
  } catch {
    return null;
  }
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
      killer.on?.("error", () => {
        try {
          killFn(pid, signal);
        } catch {
          // Process already exited.
        }
      });
      killer.unref?.();
      return killer;
    } catch {
      try {
        killFn(pid, signal);
      } catch {
        // Process already exited.
      }
      return null;
    }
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

export function isProcessGroupAlive(
  pgid: number,
  deps?: Pick<KillProcessTreeDeps, "platform" | "kill">,
): boolean {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Pure non-Effect process-group probe.
  const platform = deps?.platform ?? process.platform;
  if (platform === "win32") return false;
  const killFn = deps?.kill ?? ((targetPid, sig) => process.kill(targetPid, sig));
  try {
    killFn(-pgid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

function isPosixGroupStillOurs(
  pid: number,
  leaderStartTime: string | null,
  deps?: KillProcessTreeDeps,
): boolean {
  if (!isProcessGroupAlive(pid, deps)) return false;
  if (leaderStartTime === null) return true;
  if (isProcessAlive(pid, deps)) {
    const currentStart = readProcessStartTime(pid, deps);
    if (currentStart !== null && currentStart !== leaderStartTime) {
      // PID/PGID was reused by a new leader process; do not signal a replacement group.
      return false;
    }
  }
  return true;
}

export function startProcessTreeTermination(
  pid: number,
  graceMs = 2_000,
  deps?: KillProcessTreeDeps,
): { readonly cancelIfGone: () => void; readonly settled: Promise<void> } {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Pure non-Effect subprocess escalation.
  const platform = deps?.platform ?? process.platform;
  if (platform === "win32") {
    let done = false;
    let resolveSettled: (() => void) | null = null;
    const settled = new Promise<void>((resolve) => {
      resolveSettled = resolve;
    });
    let pollTimer: ReturnType<typeof setInterval> | undefined;
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      if (done) return;
      done = true;
      if (pollTimer !== undefined) clearInterval(pollTimer);
      if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
      resolveSettled?.();
    };
    const waitUntilPidGone = () => {
      if (!isProcessAlive(pid, deps)) {
        finish();
        return;
      }
      pollTimer = setInterval(
        () => {
          if (!isProcessAlive(pid, deps)) {
            finish();
          }
        },
        Math.min(50, Math.max(10, Math.floor(graceMs / 4))),
      );
      pollTimer.unref();
      deadlineTimer = setTimeout(
        () => {
          if (isProcessAlive(pid, deps)) {
            const killFn = deps?.kill ?? ((targetPid, sig) => process.kill(targetPid, sig));
            try {
              killFn(pid, "SIGKILL");
            } catch {
              // Process already exited.
            }
          }
          finish();
        },
        Math.max(0, graceMs),
      );
      deadlineTimer.unref();
    };

    const killer = killProcessTree(pid, "SIGTERM", deps);
    if (killer && (killer.once || killer.on)) {
      let killerDone = false;
      const onKillerExit = () => {
        if (killerDone) return;
        killerDone = true;
        waitUntilPidGone();
      };
      const listen = killer.once
        ? (event: string, fn: (...args: unknown[]) => void) => killer.once!(event, fn)
        : (event: string, fn: (...args: unknown[]) => void) => killer.on!(event, fn);
      listen("close", onKillerExit);
      listen("exit", onKillerExit);
      listen("error", onKillerExit);
    } else {
      waitUntilPidGone();
    }
    return {
      cancelIfGone: () => {
        if (!isProcessAlive(pid, deps)) {
          finish();
        }
      },
      settled,
    };
  }

  const leaderStartTime =
    deps?.leaderStartTime !== undefined ? deps.leaderStartTime : readProcessStartTime(pid, deps);
  killProcessTree(pid, "SIGTERM", deps);

  let done = false;
  let resolveSettled: (() => void) | null = null;
  const settled = new Promise<void>((resolve) => {
    resolveSettled = resolve;
  });
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  let pollTimer: ReturnType<typeof setInterval> | undefined;
  const finish = () => {
    if (done) return;
    done = true;
    if (killTimer !== undefined) clearTimeout(killTimer);
    if (pollTimer !== undefined) clearInterval(pollTimer);
    resolveSettled?.();
  };
  const checkGone = () => {
    if (!isPosixGroupStillOurs(pid, leaderStartTime, deps)) {
      finish();
    }
  };
  pollTimer = setInterval(checkGone, Math.min(50, Math.max(10, Math.floor(graceMs / 4))));
  pollTimer.unref();
  killTimer = setTimeout(
    () => {
      if (isPosixGroupStillOurs(pid, leaderStartTime, deps)) {
        killProcessTree(pid, "SIGKILL", deps);
      }
      const reapTimer = setTimeout(finish, 25);
      reapTimer.unref();
    },
    Math.max(0, graceMs),
  );
  killTimer.unref();
  return {
    cancelIfGone: checkGone,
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

function tryNativeRealpath(filePath: string): string | null {
  try {
    return typeof NodeFS.realpathSync.native === "function"
      ? NodeFS.realpathSync.native(filePath)
      : NodeFS.realpathSync(filePath);
  } catch {
    try {
      return NodeFS.realpathSync(filePath);
    } catch {
      return null;
    }
  }
}

function isRelativePathInside(rel: string): boolean {
  if (!rel || NodePath.isAbsolute(rel)) return false;
  return rel !== ".." && !rel.startsWith(`..${NodePath.sep}`);
}

/**
 * Resolves the workspace-relative path of `absolutePath` WITHOUT dereferencing ANY ancestor
 * or leaf symlink/junction inside `rootDir`, handling missing leaves and case-insensitive
 * roots via native realpath + `(dev, ino)` matching.
 */
function resolveWorkspaceRelativeLexical(rootDir: string, absolutePath: string): string | null {
  const resolvedRoot = NodePath.resolve(rootDir);
  const realRoot = tryNativeRealpath(resolvedRoot);
  const normalizedAbs = NodePath.resolve(absolutePath);

  // Direct lexical containment preserves all ancestor and leaf symlink names inside workspace.
  const directRel = NodePath.relative(resolvedRoot, normalizedAbs);
  if (isRelativePathInside(directRel)) {
    return directRel.split(NodePath.sep).join("/");
  }
  if (realRoot !== null) {
    const realRel = NodePath.relative(realRoot, normalizedAbs);
    if (isRelativePathInside(realRel)) {
      return realRel.split(NodePath.sep).join("/");
    }
  }

  // Case-insensitive or mount-alias root fallback via root (dev, ino) without dereferencing
  // intermediate symlink/junction components below the workspace root.
  let rootStat: NodeFS.Stats;
  try {
    rootStat = NodeFS.statSync(realRoot ?? resolvedRoot);
  } catch {
    return null;
  }
  const trailing: string[] = [];
  let cursor = normalizedAbs;
  while (true) {
    try {
      const stat = NodeFS.statSync(cursor);
      if (stat.dev === rootStat.dev && stat.ino === rootStat.ino) {
        return trailing.length > 0 ? trailing.reverse().join("/") : null;
      }
    } catch {
      // Missing segment: keep walking up until an existing ancestor matches root (dev, ino).
    }
    const parent = NodePath.dirname(cursor);
    if (parent === cursor) return null;
    const base = NodePath.basename(cursor);
    if (base === "..") return null;
    trailing.push(base);
    cursor = parent;
  }
}

function resolveDanglingSymlinkTarget(startPath: string, maxHops = 16): string | null {
  let current = NodePath.resolve(startPath);
  for (let hop = 0; hop < maxHops; hop++) {
    let stat: NodeFS.Stats;
    try {
      stat = NodeFS.lstatSync(current);
    } catch {
      return current;
    }
    if (!stat.isSymbolicLink()) return null;
    try {
      const linkTarget = NodeFS.readlinkSync(current);
      current = NodePath.resolve(NodePath.dirname(current), linkTarget);
    } catch {
      return null;
    }
  }
  return null;
}

export function collectBuildDependencies(options: {
  readonly flsPath: string;
  readonly fdbPath: string;
  readonly cwd: string;
  readonly workspaceRoot: string;
  readonly outDir: string;
}): string[] {
  const candidates = new Set<string>();
  const seenRawPaths = new Set<string>();
  const seenAbsolutePaths = new Set<string>();

  const recordPath = (rawPath: string) => {
    const trimmed = rawPath.trim();
    if (!trimmed || seenRawPaths.has(trimmed)) return;
    seenRawPaths.add(trimmed);
    const absolute = NodePath.resolve(options.cwd, trimmed);
    if (seenAbsolutePaths.has(absolute)) return;
    seenAbsolutePaths.add(absolute);

    if (
      canonicalInside(options.outDir, absolute) ||
      resolveWorkspaceRelativeLexical(options.outDir, absolute) !== null
    ) {
      return;
    }
    const canonical = canonicalInside(options.workspaceRoot, absolute);
    if (canonical) {
      try {
        if (!NodeFS.statSync(canonical.realPath).isFile()) return;
      } catch {
        return;
      }
      candidates.add(canonical.relative);
      // Always record the workspace-relative requested path as well so retargeting ANY
      // ancestor directory symlink/junction or leaf symlink invalidates cache lookups.
      const lexicalRel = resolveWorkspaceRelativeLexical(options.workspaceRoot, absolute);
      if (lexicalRel) {
        candidates.add(lexicalRel);
      }
      return;
    }
    // Check target existence via statSync (follows symlinks): if the target exists on disk
    // outside the workspace (e.g., TeX Live system files), do not track it.
    try {
      NodeFS.statSync(absolute);
      return;
    } catch {
      // Target is missing (deleted regular file or dangling symlink).
    }
    const missingRel = resolveWorkspaceRelativeLexical(options.workspaceRoot, absolute);
    if (!missingRel) return;
    try {
      if (NodeFS.lstatSync(absolute).isSymbolicLink()) {
        const missingTarget = resolveDanglingSymlinkTarget(absolute);
        if (
          missingTarget &&
          resolveWorkspaceRelativeLexical(options.outDir, missingTarget) !== null
        ) {
          return;
        }
      }
    } catch {
      // Deleted regular file (lstat ENOENT); fall through and record missingRel.
    }
    candidates.add(missingRel);
  };

  try {
    const fls = NodeFS.readFileSync(options.flsPath, "utf8");
    for (const line of fls.split(/\r?\n/)) {
      if (line.startsWith("INPUT ")) {
        recordPath(line.slice("INPUT ".length));
      }
    }
  } catch {
    // .fls is absent for phitex or aborted builds.
  }

  try {
    const fdb = NodeFS.readFileSync(options.fdbPath, "utf8");
    let inSourceBlock = false;
    for (const line of fdb.split(/\r?\n/)) {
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
      if (quoted?.[1]) {
        recordPath(quoted[1]);
      }
    }
  } catch {
    // .fdb_latexmk is absent for phitex or aborted builds.
  }

  return [...candidates].sort();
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

    const leaderStartTime = child.pid ? readProcessStartTime(child.pid) : null;
    let termination: ReturnType<typeof startProcessTreeTermination> | null = null;
    const onAbort = () => {
      if (termination === null && child.pid) {
        termination = startProcessTreeTermination(child.pid, killGraceMs, { leaderStartTime });
      }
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

    child.once("error", (error: NodeJS.ErrnoException) => {
      cleanupMainTimer();
      termination?.cancelIfGone();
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
      cleanupMainTimer();
      if (termination !== null) {
        // Keep group SIGKILL escalation alive until the entire process group is gone.
        termination.cancelIfGone();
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

  const synctexPath = NodeFS.existsSync(synctexGzPath)
    ? synctexGzPath
    : NodeFS.existsSync(synctexPlainPath)
      ? synctexPlainPath
      : null;

  const dependencies = collectBuildDependencies({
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
    dependencies,
    seconds: Number(((Date.now() - startedAt) / 1000).toFixed(2)),
  };
}
