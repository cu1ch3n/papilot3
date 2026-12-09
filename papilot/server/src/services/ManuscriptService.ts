// @effect-diagnostics nodeBuiltinImport:off cryptoRandomUUID:off abortControllerInEffect:off globalDateInEffect:off -- Interfaces directly with @papilot/latex synchronous/Node compilation, SyncTeX, and filesystem helpers.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  countProblems,
  MAX_SYNCTEX_LINE,
  MAX_SYNCTEX_LINE_SPAN,
  MAX_SYNCTEX_PAGE,
  PapilotRpcError,
  type AnchorCaptureInput,
  type AnchorCaptureResult,
  type AnchorResolveInput,
  type AnchorResolveItem,
  type AnchorResolveResult,
  type Annotation,
  type AnnotationCreateInput,
  type AnnotationSource,
  type BuildProblem,
  type BuildProblemCounts,
  type BuildProgress,
  type LatexEngine,
  type ManuscriptBuild,
  type ManuscriptChooseDocumentInput,
  type ManuscriptCompileInput,
  type ManuscriptGetInput,
  type ManuscriptLogInput,
  type ManuscriptLogResult,
  type ManuscriptProblems,
  type ManuscriptSnapshot,
  type ManuscriptStreamEvent,
  type NormalizedRect,
  type OutlineGetInput,
  type OutlineResult,
  type PageDimensions,
  type PaperProject,
  type PaperProjectConfigureInput,
  type PaperProjectDetectResult,
  type RepositoryFiles,
  type SourcePlace,
  type SynctexBox,
  type SynctexForwardInput,
  type SynctexForwardResult,
  type SynctexInverseInput,
  type SynctexInverseResult,
} from "@papilot/contracts";
import {
  computeRevision,
  findQuoteLines,
  quoteSpans,
  followAnchor,
  linesOf,
  opcodesWithin,
  quoteSurvives,
  sourceExcerptFromText,
  type LineOp,
} from "@papilot/latex/anchors";
import {
  BuildCancelledError,
  BuildError,
  compileLatex,
  MAX_LOG_BYTES,
  readBoundedFile,
  safeJobName,
  type CompileOptions,
  type CompileResult,
} from "@papilot/latex/compiler";
import {
  cleanRelativePath,
  detectEngine,
  findLatexmkrc,
  inspectPaper,
  listRepositoryDocuments,
  resolveCanonicalFileInside,
} from "@papilot/latex/documents";
import { buildOutline } from "@papilot/latex/outline";
import { readPdfPageSizes } from "@papilot/latex/pdfPages";
import {
  collectProblems,
  locateProblems,
  parseBibliographyLog,
  scrubLog,
  sortProblems,
  type PageGeometry,
} from "@papilot/latex/problems";
import {
  canonicalInside,
  resolveSynctexInput,
  SynctexIndex,
  type ViewResult,
} from "@papilot/latex/synctex";
import type { ProjectId, ThreadId } from "@t3tools/contracts";
import * as ServerExtensions from "@t3tools/shared/serverExtensions";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { PapilotSqlite } from "../persistence/PapilotSqlite.ts";
import { AnnotationService } from "./AnnotationService.ts";
import { ManuscriptEvents } from "./ManuscriptEvents.ts";

const PROGRESS_COALESCE_MS = 100;

export interface ManuscriptServiceOptions {
  readonly compileRunner?: (options: CompileOptions) => Promise<CompileResult>;
  readonly progressCoalesceMs?: number;
  readonly removeDir?: (targetDir: string) => Promise<void>;
  /** Copies a built artifact into its published directory; replaceable in tests. */
  readonly copyFile?: (from: string, to: string, mode?: number) => Promise<void>;
  readonly readFile?: (
    filePath: string,
    maxBytes?: number,
  ) => Promise<{ readonly buffer: Buffer; readonly truncated: boolean }>;
  readonly inspectPaper?: typeof inspectPaper;
}

interface PaperProjectRow {
  readonly project_id: string;
  readonly main: string;
  readonly engine: string;
  readonly source_dir: string;
  readonly halt_on_error: number;
  readonly latexmkrc: string | null;
  readonly latexmkrc_disabled: number;
  readonly created_at: number;
  readonly updated_at: number;
}

interface ManuscriptBuildRow {
  readonly project_id: string;
  /** "" for the project root, otherwise the thread worktree that was compiled. */
  readonly workspace: string;
  readonly document: string;
  readonly build_key: string;
  readonly status: string;
  readonly pdf_path: string | null;
  readonly synctex_path: string | null;
  readonly log_path: string | null;
  readonly pages_json: string | null;
  readonly problems_json: string | null;
  readonly error: string | null;
  readonly failure_id: string | null;
  readonly built_at: number | null;
  readonly updated_at: number;
}

export interface ResolvedBuildArtifact {
  readonly projectId: ProjectId;
  readonly buildKey: string;
  /** The checkout this build compiled: the project root or a thread worktree. */
  readonly root: string;
  readonly document: string;
  readonly pdfPath: string;
  readonly synctexPath: string | null;
  readonly logPath: string | null;
  readonly pages: ReadonlyArray<PageDimensions>;
}

const ZERO_PROBLEMS: BuildProblemCounts = { errors: 0, warnings: 0, minor: 0 };

function toJsonString(value: unknown): string {
  return JSON.stringify(value);
}

function nextId(): string {
  return NodeCrypto.randomUUID();
}

function toLatexEngine(value: string): LatexEngine {
  return value === "xelatex" || value === "lualatex" ? value : "pdflatex";
}

function toBuildStatus(value: string): ManuscriptBuild["status"] {
  if (value === "building" || value === "ready" || value === "failed") return value;
  return "idle";
}

function rowToPaper(row: PaperProjectRow): PaperProject {
  return {
    projectId: row.project_id as ProjectId,
    main: row.main,
    engine: toLatexEngine(row.engine),
    sourceDir: row.source_dir,
    haltOnError: row.halt_on_error !== 0,
    latexmkrc: row.latexmkrc,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function buildPdfRouteUrl(projectId: string, buildKey: string): string {
  return `/api/papilot/projects/${encodeURIComponent(projectId)}/builds/${encodeURIComponent(buildKey)}/pdf`;
}

export function buildSynctexRouteUrl(projectId: string, buildKey: string): string {
  return `/api/papilot/projects/${encodeURIComponent(projectId)}/builds/${encodeURIComponent(buildKey)}/synctex`;
}

function parseJsonArray<T>(raw: string | null): T[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

function rowToManuscriptBuild(
  row: ManuscriptBuildRow | undefined,
  activeProgress?: BuildProgress,
  activeDocument?: string,
  artifactPresence?: { readonly hasPdf: boolean; readonly hasSynctex: boolean },
): ManuscriptBuild {
  if (!row) {
    return {
      status: activeProgress ? "building" : "idle",
      current: false,
      ...(activeProgress ? { progress: activeProgress } : {}),
      ...(activeProgress && activeDocument ? { document: activeDocument } : {}),
    };
  }
  const pages = parseJsonArray<PageDimensions>(row.pages_json);
  const problems = parseJsonArray<BuildProblem>(row.problems_json);
  const status = activeProgress ? "building" : toBuildStatus(row.status);
  const hasPdf =
    artifactPresence !== undefined
      ? artifactPresence.hasPdf
      : Boolean(row.pdf_path && NodeFS.existsSync(row.pdf_path));
  const hasSynctex =
    artifactPresence !== undefined
      ? artifactPresence.hasSynctex
      : Boolean(row.synctex_path && NodeFS.existsSync(row.synctex_path));
  return {
    status,
    key: row.build_key,
    ...(pages.length > 0 ? { pages } : {}),
    ...(row.built_at !== null ? { builtAt: row.built_at } : {}),
    ...(row.error !== null ? { error: row.error } : {}),
    ...(row.failure_id !== null ? { failureId: row.failure_id } : {}),
    current: status === "ready" && hasPdf,
    problems: countProblems(problems),
    ...(activeProgress ? { progress: activeProgress } : {}),
    document: row.document,
    ...(hasPdf ? { pdfUrl: buildPdfRouteUrl(row.project_id, row.build_key) } : {}),
    ...(hasSynctex ? { synctexUrl: buildSynctexRouteUrl(row.project_id, row.build_key) } : {}),
  };
}

/** Build events, and notes placed on a build, from another checkout of the same project. */
function isOtherCheckout(event: ManuscriptStreamEvent, workspace: string): boolean {
  switch (event.type) {
    case "build_updated":
    case "build_progress":
    case "problems_updated":
    case "outline_updated":
      return (event.workspace ?? "") !== workspace;
    case "annotations_replaced":
      return event.workspace !== undefined && event.workspace !== workspace;
    default:
      return false;
  }
}

function safeSegment(value: string): string {
  return NodeCrypto.createHash("sha256").update(value).digest("hex").slice(0, 24);
}

function rpcError(
  code: "not_found" | "invalid_input" | "conflict" | "unavailable" | "internal_error",
  message: string,
): PapilotRpcError {
  return new PapilotRpcError({ code, message });
}

function isStrictlyInsideRealRoot(realRoot: string, candidateRealPath: string): boolean {
  const rel = NodePath.relative(realRoot, candidateRealPath);
  return (
    Boolean(rel) &&
    !NodePath.isAbsolute(rel) &&
    rel !== ".." &&
    !rel.startsWith(`..${NodePath.sep}`)
  );
}

async function resolveCanonicalFileInsideAsync(
  canonicalRoot: string,
  rawRelative: string,
): Promise<{ readonly realPath: string; readonly relative: string } | null> {
  let clean: string;
  try {
    clean = cleanRelativePath(rawRelative);
  } catch {
    return null;
  }
  if (!clean) return null;
  const realPath = await NodeFS.promises
    .realpath(NodePath.join(canonicalRoot, clean))
    .catch(() => null);
  if (!realPath || !isStrictlyInsideRealRoot(canonicalRoot, realPath)) return null;
  const stat = await NodeFS.promises.stat(realPath).catch(() => null);
  if (!stat?.isFile()) return null;
  return {
    realPath,
    relative: NodePath.relative(canonicalRoot, realPath).split(NodePath.sep).join("/"),
  };
}

function fileExistsAsync(filePath: string | null | undefined): Promise<boolean> {
  return filePath
    ? NodeFS.promises.access(filePath).then(
        () => true,
        () => false,
      )
    : Promise.resolve(false);
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function viewResultToSynctexBox([page, x, y, h, v, W, H]: ViewResult): SynctexBox {
  return { page, x, y, h, v, W, H };
}

function boxesToPlace(
  boxes: ReadonlyArray<SynctexBox>,
  pages: ReadonlyArray<PageDimensions>,
  nearPage?: number,
): SourcePlace | null {
  if (boxes.length === 0) return null;
  const targetPage =
    nearPage !== undefined
      ? boxes.reduce((best, box) =>
          Math.abs(box.page - 1 - nearPage) < Math.abs(best.page - 1 - nearPage) ? box : best,
        ).page
      : boxes[0]!.page;
  const pageBoxes = boxes.filter((box) => box.page === targetPage);
  const pageIndex = targetPage - 1;
  const dims = pages[pageIndex];
  if (!dims || dims[0] <= 0 || dims[1] <= 0) return null;
  const [width, height] = dims;
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const box of pageBoxes) {
    const left = box.h;
    const top = box.v - box.H;
    const right = box.h + Math.max(box.W, 12);
    const bottom = box.v + Math.max(box.H * 0.25, 2);
    if (left < x0) x0 = left;
    if (top < y0) y0 = top;
    if (right > x1) x1 = right;
    if (bottom > y1) y1 = bottom;
  }
  const rect: NormalizedRect = [
    clamp01(x0 / width),
    clamp01(y0 / height),
    clamp01(Math.max(x1, x0 + 8) / width),
    clamp01(Math.max(y1, y0 + 8) / height),
  ];
  return { page: pageIndex, rect };
}

function boxesForLines(
  index: SynctexIndex,
  realPath: string,
  line: number,
  endLine: number,
): SynctexBox[] {
  const found: SynctexBox[] = [];
  for (let at = line; at <= Math.min(endLine, line + MAX_SYNCTEX_LINE_SPAN); at++) {
    for (const row of index.view(realPath, at)) found.push(viewResultToSynctexBox(row));
  }
  return found;
}

/** Whether the text under `place` maps back to `lines` of `file`, give or take two lines. */
function landsOn(
  index: SynctexIndex,
  cwd: string,
  artifact: ResolvedBuildArtifact,
  place: SourcePlace,
  file: string,
  [start, end]: readonly [number, number],
): boolean {
  const dims = artifact.pages[place.page];
  if (!dims) return false;
  const x = ((place.rect[0] + place.rect[2]) / 2) * dims[0];
  const y = ((place.rect[1] + place.rect[3]) / 2) * dims[1];
  for (const hit of index.edit(place.page + 1, x, y)) {
    const canonical = canonicalInside(artifact.root, resolveSynctexInput(hit.input, cwd));
    if (!canonical) continue;
    return canonical.relative === file && hit.line >= start - 2 && hit.line <= end + 2;
  }
  return false;
}

function readOutlineForWorkspace(workspaceRoot: string, main: string): OutlineResult {
  const docDir = NodePath.posix.dirname(main);
  const baseDir = docDir === "." ? "" : docDir;
  const read = (relativeFile: string): string | null => {
    const joined = baseDir ? NodePath.posix.join(baseDir, relativeFile) : relativeFile;
    const resolved = resolveCanonicalFileInside(workspaceRoot, joined);
    if (!resolved) return null;
    try {
      const stat = NodeFS.statSync(resolved.realPath);
      if (!stat.isFile() || stat.size > 4_000_000) return null;
      return NodeFS.readFileSync(resolved.realPath, "utf8");
    } catch {
      return null;
    }
  };
  const mainBase = NodePath.posix.basename(main);
  const built = buildOutline(read, mainBase);
  const prefixFile = (file: string) => (baseDir ? NodePath.posix.join(baseDir, file) : file);
  return {
    document: main,
    nodes: built.nodes.map((node) => ({
      ...node,
      file: prefixFile(node.file),
      files: node.files.map(prefixFile),
      ranges: Object.fromEntries(
        Object.entries(node.ranges).map(([file, spans]) => [prefixFile(file), spans]),
      ),
    })),
    warnings: built.warnings,
    signature: built.signature,
  };
}

function makePageGeometryLookup(pages: ReadonlyArray<PageDimensions>) {
  return (pageIndex: number): PageGeometry | null => {
    const dims = pages[pageIndex];
    if (!dims) return null;
    return { bounds: [0, 0, dims[0], dims[1]], width: dims[0], height: dims[1] };
  };
}

interface CompileFailureInfo {
  readonly cancelled: boolean;
  readonly defect?: boolean;
  /** latexmk was killed (timeout), so the build directory may hold half-written files. */
  readonly killed?: boolean;
  readonly message: string;
  readonly details: ReadonlyArray<string>;
  readonly log: string;
}

function classifyCompileError(error: unknown): CompileFailureInfo {
  if (error instanceof BuildCancelledError) {
    return { cancelled: true, message: error.message, details: [], log: "" };
  }
  if (error instanceof BuildError) {
    return {
      cancelled: false,
      killed: error.killed,
      message: error.message,
      details: error.details,
      log: error.log ?? "",
    };
  }
  return {
    cancelled: false,
    message: error instanceof Error ? error.message : String(error),
    details: [],
    log: "",
  };
}

async function sha256FileAsync(filePath: string): Promise<string> {
  const hash = NodeCrypto.createHash("sha256");
  for await (const chunk of NodeFS.createReadStream(filePath)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

/**
 * Copies the PDF and SyncTeX into `published/<key>/`, keyed by both files' content, through a
 * staging directory renamed into place; an existing key already holds identical bytes. The log
 * gets a fresh name per run.
 */
async function stageArtifacts(
  dirs: { readonly published: string; readonly logs: string },
  document: string,
  compiled: CompileResult,
  copyFile: (from: string, to: string, mode?: number) => Promise<void>,
): Promise<{ key: string; pdfPath: string; synctexPath: string | null; logPath: string | null }> {
  const [pdfSha, synctexSha] = await Promise.all([
    sha256FileAsync(compiled.pdfPath),
    compiled.synctexPath ? sha256FileAsync(compiled.synctexPath) : Promise.resolve(""),
  ]);
  const key = NodeCrypto.createHash("sha256")
    .update(`${document}\0${pdfSha}\0${synctexSha}`)
    .digest("hex")
    .slice(0, 16);
  const keyDir = NodePath.join(dirs.published, key);
  const pdfPath = NodePath.join(keyDir, NodePath.basename(compiled.pdfPath));
  const synctexPath = compiled.synctexPath
    ? NodePath.join(keyDir, NodePath.basename(compiled.synctexPath))
    : null;
  if (!(await fileExistsAsync(pdfPath))) {
    const staging = NodePath.join(dirs.published, `.staging-${nextId()}`);
    await NodeFS.promises.mkdir(staging, { recursive: true });
    try {
      for (const file of [compiled.pdfPath, compiled.synctexPath]) {
        if (!file) continue;
        await copyFile(
          file,
          NodePath.join(staging, NodePath.basename(file)),
          NodeFS.constants.COPYFILE_FICLONE,
        );
      }
      await NodeFS.promises.rename(staging, keyDir).catch(async (error: unknown) => {
        if (!(await fileExistsAsync(pdfPath))) throw error;
      });
    } finally {
      await NodeFS.promises.rm(staging, { recursive: true, force: true });
    }
  }
  await NodeFS.promises.mkdir(dirs.logs, { recursive: true });
  const logPath = NodePath.join(dirs.logs, `${nextId()}.log`);
  const logCopied = await copyFile(compiled.logPath, logPath).then(
    () => true,
    () => false,
  );
  return { key, pdfPath, synctexPath, logPath: logCopied ? logPath : null };
}

/** Removes what an abandoned run staged, keeping a key directory the committed row still uses. */
async function discardStagedArtifacts(
  staged: { readonly key: string; readonly pdfPath: string; readonly logPath: string | null },
  committedKey: string | null,
): Promise<void> {
  await Promise.all([
    staged.key === committedKey
      ? Promise.resolve()
      : NodeFS.promises.rm(NodePath.dirname(staged.pdfPath), { recursive: true, force: true }),
    staged.logPath ? NodeFS.promises.rm(staged.logPath, { force: true }) : Promise.resolve(),
  ]).catch(() => undefined);
}

/** Removes every published key directory and log the committed row no longer references. */
async function pruneDocumentDirs(
  dirs: { readonly published: string; readonly logs: string },
  row: { readonly pdf_path: string | null; readonly log_path: string | null },
): Promise<void> {
  const keepKeyDir = row.pdf_path ? NodePath.dirname(row.pdf_path) : null;
  const [published, logs] = await Promise.all([
    NodeFS.promises.readdir(dirs.published).catch(() => [] as string[]),
    NodeFS.promises.readdir(dirs.logs).catch(() => [] as string[]),
  ]);
  await Promise.all([
    ...published
      .map((name) => NodePath.join(dirs.published, name))
      .filter((path) => path !== keepKeyDir)
      .map((path) =>
        NodeFS.promises.rm(path, { recursive: true, force: true }).catch(() => undefined),
      ),
    ...logs
      .map((name) => NodePath.join(dirs.logs, name))
      .filter((path) => path !== row.log_path)
      .map((path) => NodeFS.promises.rm(path, { force: true }).catch(() => undefined)),
  ]);
}

/** BibTeX/biber diagnostics from `<job>.blg`, with file paths relative to the project root. */
async function readBibliographyProblems(
  run: { readonly dirs: { readonly build: string }; readonly root: string; readonly cwd: string },
  jobName: string,
): Promise<BuildProblem[]> {
  const text = await NodeFS.promises
    .readFile(NodePath.join(run.dirs.build, `${jobName}.blg`), "latin1")
    .catch(() => null);
  if (!text) return [];
  return parseBibliographyLog(text).map((problem) => {
    if (!problem.file) return problem;
    const { file, ...rest } = problem;
    const absolute = NodePath.resolve(run.cwd, file);
    return isStrictlyInsideRealRoot(run.root, absolute)
      ? { ...rest, file: NodePath.relative(run.root, absolute).split(NodePath.sep).join("/") }
      : rest;
  });
}

function fallbackDiagnosticProblems(details: ReadonlyArray<string>): BuildProblem[] {
  return details.map((detail) => {
    const match = /^([^:\r\n]+):(\d+):\s*(.+)$/.exec(detail);
    return {
      kind: "error",
      severity: "error",
      message: match?.[3] ?? detail,
      ...(match?.[1] ? { file: match[1] } : {}),
      ...(match?.[2] ? { line: Number(match[2]) } : {}),
    };
  });
}

export class ManuscriptService extends Context.Service<
  ManuscriptService,
  {
    readonly getPaper: (
      projectId: ProjectId,
    ) => Effect.Effect<PaperProject | null, PapilotRpcError>;
    readonly listPapers: () => Effect.Effect<ReadonlyArray<PaperProject>, PapilotRpcError>;
    readonly configurePaper: (
      input: PaperProjectConfigureInput,
    ) => Effect.Effect<PaperProject, PapilotRpcError>;
    readonly detectPaper: (
      projectId: ProjectId,
    ) => Effect.Effect<PaperProjectDetectResult, PapilotRpcError>;
    readonly ensurePaperForProject: (
      project: ServerExtensions.ServerExtensionProject,
    ) => Effect.Effect<PaperProject | null, PapilotRpcError>;
    readonly deletePaperForProject: (projectId: ProjectId) => Effect.Effect<void, PapilotRpcError>;
    readonly reconcileOrphanedProjects: () => Effect.Effect<number, PapilotRpcError>;
    readonly getSnapshot: (
      input: ManuscriptGetInput,
    ) => Effect.Effect<ManuscriptSnapshot, PapilotRpcError>;
    readonly subscribe: (
      input: ManuscriptGetInput,
    ) => Stream.Stream<ManuscriptStreamEvent, PapilotRpcError>;
    readonly compile: (
      input: ManuscriptCompileInput,
    ) => Effect.Effect<ManuscriptBuild, PapilotRpcError>;
    readonly cancelCompile: (
      projectId: ProjectId,
    ) => Effect.Effect<{ readonly cancelled: boolean }, PapilotRpcError>;
    readonly getProblems: (
      input: ManuscriptGetInput,
    ) => Effect.Effect<ManuscriptProblems, PapilotRpcError>;
    readonly getLog: (
      input: ManuscriptLogInput,
    ) => Effect.Effect<ManuscriptLogResult, PapilotRpcError>;
    readonly listDocuments: (
      projectId: ProjectId,
    ) => Effect.Effect<RepositoryFiles, PapilotRpcError>;
    readonly chooseDocument: (
      input: ManuscriptChooseDocumentInput,
    ) => Effect.Effect<PaperProject, PapilotRpcError>;
    readonly getOutline: (input: OutlineGetInput) => Effect.Effect<OutlineResult, PapilotRpcError>;
    readonly synctexForward: (
      input: SynctexForwardInput,
    ) => Effect.Effect<SynctexForwardResult, PapilotRpcError>;
    readonly synctexInverse: (
      input: SynctexInverseInput,
    ) => Effect.Effect<SynctexInverseResult, PapilotRpcError>;
    readonly captureAnchor: (
      input: AnchorCaptureInput,
    ) => Effect.Effect<AnchorCaptureResult, PapilotRpcError>;
    readonly resolveAnchors: (
      input: AnchorResolveInput,
    ) => Effect.Effect<AnchorResolveResult, PapilotRpcError>;
    readonly createAnnotation: (
      input: AnnotationCreateInput,
    ) => Effect.Effect<Annotation, PapilotRpcError>;
    readonly resolveBuildArtifact: (
      projectId: ProjectId,
      buildKey: string,
    ) => Effect.Effect<ResolvedBuildArtifact | null, PapilotRpcError>;
  }
>()("@papilot/server/services/ManuscriptService") {}

const makeManuscriptServiceWith = Effect.fn("ManuscriptService.make")(function* (
  options: ManuscriptServiceOptions = {},
) {
  const compileRunner = options.compileRunner ?? compileLatex;
  const progressCoalesceMs = Math.max(0, options.progressCoalesceMs ?? PROGRESS_COALESCE_MS);
  const removeDirImpl =
    options.removeDir ??
    ((targetDir: string) => NodeFS.promises.rm(targetDir, { recursive: true, force: true }));
  const readFileImpl = options.readFile ?? readBoundedFile;
  const copyFileImpl = options.copyFile ?? NodeFS.promises.copyFile;
  const inspectPaperImpl = options.inspectPaper ?? inspectPaper;

  const sql = yield* PapilotSqlite;
  const host = yield* ServerExtensions.ServerExtensionHost;
  const annotations = yield* AnnotationService;
  const events = yield* ManuscriptEvents;
  const clock = yield* Clock.Clock;
  const serviceScope = yield* Effect.scope;

  type ShutdownSettler = (error: PapilotRpcError) => Effect.Effect<void>;

  interface OwnedReply<A> {
    readonly deferred: Deferred.Deferred<A, PapilotRpcError>;
    readonly succeed: (value: A) => Effect.Effect<void>;
    readonly fail: (error: PapilotRpcError) => Effect.Effect<void>;
    readonly settleOnShutdown: ShutdownSettler;
  }

  interface CompileJob {
    readonly id: number;
    readonly project: ServerExtensions.ServerExtensionProject;
    readonly workspace: string;
    readonly paper: PaperProject;
    readonly force: boolean;
    readonly reply: OwnedReply<ManuscriptBuild>;
    readonly settled: OwnedReply<void>;
  }

  interface PostProcessResult {
    readonly pages: ReadonlyArray<PageDimensions>;
    readonly sortedProblems: ReadonlyArray<BuildProblem>;
    /** Content key of the PDF and SyncTeX; unchanged when latexmk had nothing to do. */
    readonly key: string;
    readonly pdfPath: string;
    readonly synctexPath: string | null;
    readonly logPath: string | null;
  }

  type ProjectActorCommand =
    | { readonly _tag: "compile"; readonly job: CompileJob }
    | { readonly _tag: "cancel"; readonly reply: OwnedReply<{ readonly cancelled: boolean }> }
    | { readonly _tag: "interrupt_job"; readonly jobId: number }
    | {
        readonly _tag: "ensure_paper";
        readonly project: ServerExtensions.ServerExtensionProject;
        readonly reply: OwnedReply<PaperProject | null>;
      }
    | {
        readonly _tag: "configure_paper";
        readonly input: PaperProjectConfigureInput;
        /** The checkout the root document must exist in; the project root when absent. */
        readonly root: string | undefined;
        readonly reply: OwnedReply<PaperProject>;
      }
    | { readonly _tag: "delete_project"; readonly done: OwnedReply<string | null> }
    | { readonly _tag: "runner_progress"; readonly runId: number; readonly progress: BuildProgress }
    | {
        readonly _tag: "runner_exited";
        readonly runId: number;
        readonly outcome: Result.Result<CompileResult, CompileFailureInfo>;
      }
    | {
        readonly _tag: "runner_postprocessed";
        readonly runId: number;
        readonly outcome: Result.Result<PostProcessResult, PapilotRpcError>;
      }
    | { readonly _tag: "shutdown" };

  interface ProjectCompileActor {
    readonly projectId: ProjectId;
    readonly mailbox: Queue.Queue<ProjectActorCommand>;
    readonly exited: Deferred.Deferred<void>;
    readonly getActiveProgress: (workspace: string, document?: string) => BuildProgress | undefined;
  }

  const projectActors = new Map<ProjectId, ProjectCompileActor>();
  const pendingReplySettlers = new Map<ProjectId, Set<ShutdownSettler>>();
  const globalReplySettlers = new Set<ShutdownSettler>();
  let nextJobId = 0;
  let nextRunId = 0;
  let serviceClosed = false;

  /** latexmk's persistent `-outdir`, immutable per-key artifacts, and per-run logs. */
  const documentDirs = (projectId: ProjectId, workspace: string, document: string) => {
    // Worktree builds live inside the project's folder so deleting the project removes them.
    const root = NodePath.join(
      host.stateDir,
      "papilot",
      "builds",
      safeSegment(projectId),
      ...(workspace ? [`w-${safeSegment(workspace)}`] : []),
      safeSegment(document),
    );
    return {
      build: NodePath.join(root, "build"),
      published: NodePath.join(root, "published"),
      logs: NodePath.join(root, "logs"),
    };
  };
  type DocumentDirs = ReturnType<typeof documentDirs>;

  const registerOwnedReply = <A>(
    projectId: ProjectId,
    deferred: Deferred.Deferred<A, PapilotRpcError>,
    onShutdown?: ShutdownSettler,
  ): OwnedReply<A> => {
    let projectSet = pendingReplySettlers.get(projectId);
    if (!projectSet) {
      projectSet = new Set();
      pendingReplySettlers.set(projectId, projectSet);
    }
    const unregister = () => {
      globalReplySettlers.delete(settleOnShutdown);
      const set = pendingReplySettlers.get(projectId);
      set?.delete(settleOnShutdown);
      if (set && set.size === 0) {
        pendingReplySettlers.delete(projectId);
      }
    };
    const settleOnShutdown: ShutdownSettler = (error) =>
      Effect.uninterruptible(
        Effect.gen(function* () {
          unregister();
          if (onShutdown) {
            yield* onShutdown(error);
          } else {
            yield* Deferred.fail(deferred, error).pipe(Effect.ignore);
          }
        }),
      );
    globalReplySettlers.add(settleOnShutdown);
    projectSet.add(settleOnShutdown);

    return {
      deferred,
      settleOnShutdown,
      succeed: (value: A) =>
        Effect.uninterruptible(
          Effect.sync(unregister).pipe(
            Effect.andThen(Deferred.succeed(deferred, value).pipe(Effect.ignore)),
          ),
        ),
      fail: (error: PapilotRpcError) =>
        Effect.uninterruptible(
          Effect.sync(unregister).pipe(
            Effect.andThen(Deferred.fail(deferred, error).pipe(Effect.ignore)),
          ),
        ),
    };
  };

  const settleProjectReplies = Effect.fn("ManuscriptService.settleProjectReplies")(function* (
    projectId: ProjectId,
    error: PapilotRpcError,
  ) {
    const projectSet = pendingReplySettlers.get(projectId);
    if (!projectSet) return;
    const settlers = [...projectSet];
    pendingReplySettlers.delete(projectId);
    for (const settle of settlers) {
      yield* settle(error);
    }
  });

  const activeProgressForProject = (
    projectId: ProjectId,
    workspace: string,
    document?: string,
  ): BuildProgress | undefined =>
    projectActors.get(projectId)?.getActiveProgress(workspace, document);

  const removeDirectoryWithRetry = Effect.fn("ManuscriptService.removeDirectoryWithRetry")(
    function* (targetDir: string) {
      let lastError: PapilotRpcError | null = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        const res = yield* Effect.tryPromise({
          try: () => removeDirImpl(targetDir),
          catch: (error) =>
            rpcError(
              "internal_error",
              `Failed to remove build directory '${targetDir}': ${error instanceof Error ? error.message : String(error)}`,
            ),
        }).pipe(Effect.result);
        if (Result.isSuccess(res)) return;
        lastError = res.failure;
        if (attempt < 2) {
          yield* Effect.yieldNow;
        }
      }
      yield* Effect.logWarning("Failed to remove Papilot build directory", {
        targetDir,
        error: lastError,
      });
      return yield* (
        lastError ?? rpcError("internal_error", `Failed to remove build directory '${targetDir}'.`)
      );
    },
  );

  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      serviceClosed = true;
      const shutdownError = rpcError("conflict", "Manuscript service is shutting down.");
      for (const actor of projectActors.values()) {
        Queue.offerUnsafe(actor.mailbox, { _tag: "shutdown" });
      }
      const remaining = [...globalReplySettlers];
      globalReplySettlers.clear();
      pendingReplySettlers.clear();
      for (const settle of remaining) {
        yield* settle(shutdownError);
      }
      projectActors.clear();
    }),
  );

  const publishBestEffort = (projectId: ProjectId, event: Parameters<typeof events.publish>[1]) =>
    events.publish(projectId, event).pipe(Effect.ignore);

  const isPapilotRpcError = Schema.is(PapilotRpcError);
  const mapSqlError = (operation: string) => (error: unknown) =>
    isPapilotRpcError(error)
      ? error
      : rpcError(
          "internal_error",
          `Failed to ${operation}: ${error instanceof Error ? error.message : String(error)}`,
        );

  const requireProject = Effect.fn("ManuscriptService.requireProject")(function* (
    projectId: ProjectId,
  ) {
    const project = yield* host.getProject(projectId);
    if (Option.isNone(project)) {
      return yield* rpcError("not_found", `Project '${projectId}' was not found.`);
    }
    return project.value;
  });

  const getPaperRow = Effect.fn("ManuscriptService.getPaperRow")(function* (projectId: ProjectId) {
    const rows = yield* sql<PaperProjectRow>`
      SELECT project_id, main, engine, source_dir, halt_on_error, latexmkrc, latexmkrc_disabled, created_at, updated_at
      FROM paper_projects WHERE project_id = ${projectId}
    `.pipe(Effect.mapError(mapSqlError("load paper project")));
    return rows[0] ?? null;
  });

  const getPaper = Effect.fn("ManuscriptService.getPaper")(function* (projectId: ProjectId) {
    const row = yield* getPaperRow(projectId);
    return row ? rowToPaper(row) : null;
  });

  /**
   * The paper a checkout builds: the project's, unless a worktree lacks its root document, then the
   * one found in that worktree. That one is never saved, so it can't redirect the project root.
   * Only the root document and its folder differ; engine and latexmkrc stay the project's.
   */
  const paperIn = Effect.fn("ManuscriptService.paperIn")(function* (
    projectId: ProjectId,
    workspace: string,
  ) {
    const paper = yield* getPaper(projectId);
    if (!workspace || (paper && resolveCanonicalFileInside(workspace, paper.main))) return paper;
    const found = yield* Effect.sync(() => inspectPaperImpl(workspace));
    if (!found.main) return paper;
    if (paper) return { ...paper, main: found.main, sourceDir: found.sourceDir };
    return {
      projectId,
      main: found.main,
      engine: found.engine,
      sourceDir: found.sourceDir,
      haltOnError: false,
      latexmkrc: found.latexmkrc,
      createdAt: 0,
      updatedAt: 0,
    } satisfies PaperProject;
  });

  const listPapers = Effect.fn("ManuscriptService.listPapers")(function* () {
    const rows = yield* sql<PaperProjectRow>`
      SELECT project_id, main, engine, source_dir, halt_on_error, latexmkrc, latexmkrc_disabled, created_at, updated_at
      FROM paper_projects ORDER BY updated_at DESC, project_id ASC
    `.pipe(Effect.mapError(mapSqlError("list paper projects")));
    return rows.map(rowToPaper);
  });

  /**
   * "" is the project root; a thread with its own worktree builds that checkout instead. The path
   * is trusted as stored: setting it and compiling both need orchestration:operate, which can
   * already start a full-access agent (SECURITY.md), so building there grants nothing new.
   */
  const resolveWorkspace = Effect.fn("ManuscriptService.resolveWorkspace")(function* (
    projectId: ProjectId,
    threadId: ThreadId | undefined,
  ) {
    if (threadId === undefined) return "";
    const thread = yield* host.getThreadWorkspace(threadId);
    if (Option.isNone(thread) || thread.value.projectId !== projectId) {
      return yield* rpcError("not_found", `Thread '${threadId}' is not in project '${projectId}'.`);
    }
    return thread.value.worktreePath ?? "";
  });

  const readBuildRow = Effect.fn("ManuscriptService.readBuildRow")(function* (
    projectId: ProjectId,
    workspace: string,
    document?: string,
  ) {
    const targetDocument = document ?? (yield* paperIn(projectId, workspace))?.main;
    if (targetDocument === undefined) return undefined;
    const rows = yield* sql<ManuscriptBuildRow>`
      SELECT project_id, workspace, document, build_key, status,
             pdf_path, synctex_path, log_path, pages_json, problems_json, error, failure_id, built_at, updated_at
      FROM manuscript_builds
      WHERE project_id = ${projectId} AND workspace = ${workspace} AND document = ${targetDocument}
    `.pipe(Effect.mapError(mapSqlError("load manuscript build")));
    return rows[0];
  });

  const resolveBuildRowByKey = Effect.fn("ManuscriptService.resolveBuildRowByKey")(function* (
    projectId: ProjectId,
    buildKey?: string,
  ) {
    if (!buildKey || buildKey === "latest") return yield* readBuildRow(projectId, "");
    const rows = yield* sql<ManuscriptBuildRow>`
      SELECT project_id, workspace, document, build_key, status,
             pdf_path, synctex_path, log_path, pages_json, problems_json, error, failure_id, built_at, updated_at
      FROM manuscript_builds WHERE project_id = ${projectId} AND build_key = ${buildKey} LIMIT 1
    `.pipe(Effect.mapError(mapSqlError("load manuscript build by key")));
    return rows[0];
  });

  const readCurrentBuildState = Effect.fn("ManuscriptService.readCurrentBuildState")(function* (
    projectId: ProjectId,
    workspace: string,
  ) {
    const paper = yield* paperIn(projectId, workspace).pipe(Effect.orElseSucceed(() => null));
    const document = paper?.main;
    const row =
      document !== undefined
        ? yield* readBuildRow(projectId, workspace, document).pipe(
            Effect.orElseSucceed(() => undefined),
          )
        : undefined;
    return rowToManuscriptBuild(
      row,
      activeProgressForProject(projectId, workspace, document),
      document,
    );
  });

  const failCommandOnExit = Effect.fn("ManuscriptService.failCommandOnExit")(function* (
    cmd: ProjectActorCommand,
    error: PapilotRpcError,
  ) {
    if (cmd._tag === "compile") yield* failJob(cmd.job, error);
    else if (cmd._tag === "cancel") yield* cmd.reply.succeed({ cancelled: false });
    else if (cmd._tag === "ensure_paper" || cmd._tag === "configure_paper") {
      yield* cmd.reply.fail(error);
    } else if (cmd._tag === "delete_project") yield* cmd.done.succeed(null);
  });

  const makeConflictError = (message = "Compilation was superseded or cancelled.") =>
    rpcError("conflict", message);

  const failJob = Effect.fn("ManuscriptService.failJob")(function* (
    job: CompileJob,
    error: PapilotRpcError,
  ) {
    yield* job.reply.fail(error);
    yield* job.settled.succeed(undefined);
  });

  const succeedJob = Effect.fn("ManuscriptService.succeedJob")(function* (
    job: CompileJob,
    build: ManuscriptBuild,
  ) {
    yield* job.reply.succeed(build);
    yield* job.settled.succeed(undefined);
  });

  const startProjectActor = Effect.fn("ManuscriptService.startProjectActor")(function* (
    projectId: ProjectId,
  ) {
    const mailbox = yield* Queue.unbounded<ProjectActorCommand>();
    const exited = yield* Deferred.make<void>();

    // All paper-config and compile-state SQL writers stay strictly actor-private so no code path
    // outside this project's serialized mailbox can mutate paper_projects or manuscript_builds.
    const actorUpsertPaper = Effect.fn("ManuscriptService.actor.upsertPaper")(function* (
      paper: PaperProject,
      latexmkrcDisabled: boolean,
    ) {
      yield* sql`
        INSERT INTO paper_projects (
          project_id, main, engine, source_dir, halt_on_error, latexmkrc, latexmkrc_disabled, created_at, updated_at
        )
        VALUES (
          ${paper.projectId}, ${paper.main}, ${paper.engine}, ${paper.sourceDir},
          ${paper.haltOnError ? 1 : 0}, ${paper.latexmkrc}, ${latexmkrcDisabled ? 1 : 0}, ${paper.createdAt}, ${paper.updatedAt}
        )
        ON CONFLICT(project_id) DO UPDATE SET
          main = excluded.main, engine = excluded.engine,
          source_dir = excluded.source_dir, halt_on_error = excluded.halt_on_error,
          latexmkrc = excluded.latexmkrc, latexmkrc_disabled = excluded.latexmkrc_disabled,
          updated_at = excluded.updated_at
      `.pipe(Effect.mapError(mapSqlError("save paper project")));
      return paper;
    });

    const actorInsertPaperIfMissing = Effect.fn("ManuscriptService.actor.insertPaperIfMissing")(
      function* (paper: PaperProject) {
        yield* sql`
          INSERT INTO paper_projects (
            project_id, main, engine, source_dir, halt_on_error, latexmkrc, latexmkrc_disabled, created_at, updated_at
          )
          VALUES (
            ${paper.projectId}, ${paper.main}, ${paper.engine}, ${paper.sourceDir},
            ${paper.haltOnError ? 1 : 0}, ${paper.latexmkrc}, 0, ${paper.createdAt}, ${paper.updatedAt}
          )
          ON CONFLICT(project_id) DO NOTHING
        `.pipe(Effect.mapError(mapSqlError("initialize paper project")));
      },
    );

    const actorSaveBuildRow = Effect.fn("ManuscriptService.actor.saveBuildRow")(function* (
      row: ManuscriptBuildRow,
    ) {
      yield* sql`
        INSERT INTO manuscript_builds (
          project_id, workspace, document, build_key, status,
          pdf_path, synctex_path, log_path, pages_json, problems_json, error, failure_id, built_at, updated_at
        )
        VALUES (
          ${row.project_id}, ${row.workspace}, ${row.document}, ${row.build_key}, ${row.status},
          ${row.pdf_path}, ${row.synctex_path}, ${row.log_path},
          ${row.pages_json}, ${row.problems_json}, ${row.error}, ${row.failure_id}, ${row.built_at}, ${row.updated_at}
        )
        ON CONFLICT(project_id, workspace, document) DO UPDATE SET
          build_key = excluded.build_key, status = excluded.status, pdf_path = excluded.pdf_path,
          synctex_path = excluded.synctex_path, log_path = excluded.log_path, pages_json = excluded.pages_json,
          problems_json = excluded.problems_json, error = excluded.error, failure_id = excluded.failure_id,
          built_at = excluded.built_at, updated_at = excluded.updated_at
      `.pipe(Effect.mapError(mapSqlError("save manuscript build")));
    });

    const actorDeleteProjectRows = Effect.fn("ManuscriptService.actor.deleteProjectRows")(
      function* () {
        yield* sql
          .withTransaction(
            Effect.all([
              sql`DELETE FROM paper_projects WHERE project_id = ${projectId}`,
              sql`DELETE FROM manuscript_builds WHERE project_id = ${projectId}`,
              sql`DELETE FROM annotations WHERE project_id = ${projectId}`,
              sql`DELETE FROM annotation_group_instructions WHERE project_id = ${projectId}`,
              sql`DELETE FROM anchor_sources WHERE project_id = ${projectId}`,
            ]),
          )
          .pipe(Effect.mapError(mapSqlError("delete project paper state")));
      },
    );

    const actorPerformEnsurePaper = Effect.fn("ManuscriptService.actor.performEnsurePaper")(
      function* (project: ServerExtensions.ServerExtensionProject) {
        const liveProject = yield* host.getProject(project.projectId);
        if (Option.isNone(liveProject)) return { inserted: false, paper: null };
        const existingBefore = yield* getPaper(project.projectId);
        if (existingBefore) return { inserted: false, paper: existingBefore };
        const projectRoot = liveProject.value.workspaceRoot;
        const inspected = yield* Effect.sync(() => inspectPaperImpl(projectRoot));
        if (!inspected.main) return { inserted: false, paper: null };
        const now = yield* Clock.currentTimeMillis;
        return yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const liveInTx = yield* host.getProject(project.projectId);
              if (
                Option.isNone(liveInTx) ||
                liveInTx.value.workspaceRoot !== projectRoot ||
                resolveCanonicalFileInside(projectRoot, inspected.main!) === null
              ) {
                return { inserted: false, paper: null };
              }
              const existingInTx = yield* getPaper(project.projectId);
              if (existingInTx) return { inserted: false, paper: existingInTx };
              const candidate: PaperProject = {
                projectId: project.projectId,
                main: inspected.main!,
                engine: inspected.engine,
                sourceDir: inspected.sourceDir,
                haltOnError: false,
                latexmkrc: inspected.latexmkrc,
                createdAt: now,
                updatedAt: now,
              };
              yield* actorInsertPaperIfMissing(candidate);
              const persisted = yield* getPaper(project.projectId);
              return { inserted: true, paper: persisted ?? candidate };
            }),
          )
          .pipe(Effect.mapError(mapSqlError("ensure paper project")));
      },
    );

    const actorPerformConfigurePaper = Effect.fn("ManuscriptService.actor.performConfigurePaper")(
      function* (input: PaperProjectConfigureInput, root: string | undefined) {
        const project = yield* requireProject(input.projectId);
        const checkout = root ?? project.workspaceRoot;
        const inspected = yield* Effect.sync(() => inspectPaperImpl(checkout));

        return yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const liveInTx = yield* host.getProject(input.projectId);
              if (
                Option.isNone(liveInTx) ||
                liveInTx.value.workspaceRoot !== project.workspaceRoot
              ) {
                return yield* rpcError("not_found", `Project '${input.projectId}' was not found.`);
              }
              const existingRow = yield* getPaperRow(input.projectId);
              const existing = existingRow ? rowToPaper(existingRow) : null;

              const mainCandidate = input.main ?? existing?.main ?? inspected.main;
              if (!mainCandidate) {
                return yield* rpcError(
                  "invalid_input",
                  "No LaTeX root document was specified or detected in this project.",
                );
              }
              if (!/\.tex$/i.test(mainCandidate)) {
                return yield* rpcError(
                  "invalid_input",
                  `Root document '${mainCandidate}' must be a regular .tex file.`,
                );
              }
              const resolved = resolveCanonicalFileInside(checkout, mainCandidate);
              if (!resolved) {
                return yield* rpcError(
                  "invalid_input",
                  `Root document '${mainCandidate}' is missing, not a regular file, or escapes the workspace.`,
                );
              }

              const docDir = NodePath.posix.dirname(resolved.relative);
              const derivedSourceDir = docDir === "." ? "" : docDir;
              const detectedEngine = yield* Effect.sync(() =>
                detectEngine(checkout, resolved.relative),
              );
              const detectedRc = yield* Effect.sync(() =>
                findLatexmkrc(checkout, derivedSourceDir),
              );

              let validatedLatexmkrc: string | null;
              let latexmkrcDisabled: boolean;
              if (input.latexmkrc === null) {
                validatedLatexmkrc = null;
                latexmkrcDisabled = true;
              } else if (input.latexmkrc !== undefined) {
                const resolvedRc = resolveCanonicalFileInside(checkout, input.latexmkrc);
                if (!resolvedRc) {
                  return yield* rpcError(
                    "invalid_input",
                    `Invalid latexmkrc path '${input.latexmkrc}': must be a regular file inside the project workspace.`,
                  );
                }
                validatedLatexmkrc = resolvedRc.relative;
                latexmkrcDisabled = false;
              } else if (existingRow?.latexmkrc_disabled) {
                validatedLatexmkrc = null;
                latexmkrcDisabled = true;
              } else {
                const candidateRc =
                  existing && !input.main
                    ? existing.latexmkrc
                    : (existing?.latexmkrc ?? detectedRc);
                validatedLatexmkrc = candidateRc
                  ? (resolveCanonicalFileInside(checkout, candidateRc)?.relative ?? null)
                  : null;
                latexmkrcDisabled = false;
              }

              const now = yield* Clock.currentTimeMillis;
              const paper = yield* actorUpsertPaper(
                {
                  projectId: input.projectId,
                  main: resolved.relative,
                  engine:
                    input.engine ??
                    (input.main ? detectedEngine : (existing?.engine ?? detectedEngine)),
                  sourceDir:
                    input.sourceDir ??
                    (input.main ? derivedSourceDir : (existing?.sourceDir ?? derivedSourceDir)),
                  haltOnError: input.haltOnError ?? existing?.haltOnError ?? false,
                  latexmkrc: validatedLatexmkrc,
                  createdAt: existing?.createdAt ?? now,
                  updatedAt: now,
                },
                latexmkrcDisabled,
              );
              return { previousMain: existing?.main ?? null, paper };
            }),
          )
          .pipe(Effect.mapError(mapSqlError("configure paper project")));
      },
    );

    // All mutable compile/config lifecycle state stays private to this actor fiber.
    let activeProgress: {
      readonly workspace: string;
      readonly document: string;
      readonly progress: BuildProgress;
    } | null = null;

    interface RunningCompileState {
      readonly runId: number;
      /** Callers waiting on this compile. An interrupted caller leaves; the compile continues. */
      readonly jobs: CompileJob[];
      readonly workspace: string;
      readonly paper: PaperProject;
      readonly controller: AbortController;
      readonly dirs: DocumentDirs;
      /** Canonical root of the compiled checkout, and the document directory. */
      readonly root: string;
      readonly cwd: string;
      readonly outline: OutlineResult;
      readonly existingRow: ManuscriptBuildRow | undefined;
      phase: "compiling" | "postprocessing";
      cancelled: boolean;
      progress: BuildProgress;
      lastPublishedStep: string | null;
      lastPublishedPass: number;
      lastPublishedPages: number;
      lastPublishedAt: number;
    }

    let running: RunningCompileState | null = null;
    // Requests that arrive during a compile coalesce into one follow-up compile per workspace,
    // run in arrival order. A follow-up still runs when every caller waiting for it has left.
    const pending: Array<{
      readonly workspace: string;
      readonly jobs: CompileJob[];
      document: string;
      force: boolean;
    }> = [];
    // The workspace whose "building" state was published and still needs a terminal update.
    let buildingWorkspace: string | null = null;
    let deleting = false;
    let deleteCommitted = false;
    let closed = false;
    const pendingDeletes: Array<OwnedReply<string | null>> = [];

    const actor: ProjectCompileActor = {
      projectId,
      mailbox,
      exited,
      getActiveProgress: (workspace: string, document?: string) => {
        if (!activeProgress || activeProgress.workspace !== workspace) return undefined;
        if (document !== undefined && activeProgress.document !== document) return undefined;
        return activeProgress.progress;
      },
    };

    const resolvePendingDeletes = Effect.fn("ManuscriptService.actor.resolvePendingDeletes")(
      function* (trashDir: string | null = null, error?: PapilotRpcError) {
        while (pendingDeletes.length > 0) {
          const done = pendingDeletes.shift()!;
          yield* error ? done.fail(error) : done.succeed(trashDir);
        }
      },
    );

    const commitPendingDelete = Effect.fn("ManuscriptService.actor.commitPendingDelete")(
      function* () {
        if (!deleteCommitted) {
          const deleteOutcome = yield* actorDeleteProjectRows().pipe(Effect.result);
          if (Result.isFailure(deleteOutcome)) {
            deleteCommitted = true;
            closed = true;
            yield* resolvePendingDeletes(null, deleteOutcome.failure);
            return;
          }
          // Atomically detach this project's build directory inside the actor so a recreated
          // project with the same ID can never share the directory being deleted asynchronously.
          const buildsParent = NodePath.join(host.stateDir, "papilot", "builds");
          const buildRoot = NodePath.join(buildsParent, safeSegment(projectId));
          const trashDir = NodePath.join(
            buildsParent,
            `.trash-${safeSegment(projectId)}-${nextId()}`,
          );
          const renameOutcome = yield* Effect.tryPromise({
            try: async () => {
              try {
                await NodeFS.promises.rename(buildRoot, trashDir);
                return trashDir;
              } catch (error) {
                if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
                  return null;
                }
                throw error;
              }
            },
            catch: (error) =>
              new PapilotRpcError({
                code: "internal_error",
                message: `Failed to stage build directory '${buildRoot}' for deletion: ${error instanceof Error ? error.message : String(error)}`,
              }),
          }).pipe(Effect.result);
          deleteCommitted = true;
          closed = true;
          if (Result.isFailure(renameOutcome)) {
            yield* resolvePendingDeletes(null, renameOutcome.failure);
            return;
          }
          yield* resolvePendingDeletes(renameOutcome.success);
          return;
        }
        closed = true;
        yield* resolvePendingDeletes(null);
      },
    );

    const flushTerminalIfIdle = Effect.fn("ManuscriptService.actor.flushTerminalIfIdle")(
      function* () {
        if (
          closed ||
          deleting ||
          buildingWorkspace === null ||
          running !== null ||
          pending.length > 0
        ) {
          return;
        }
        const workspace = buildingWorkspace;
        buildingWorkspace = null;
        const terminalBuild = yield* readCurrentBuildState(projectId, workspace);
        yield* publishBestEffort(projectId, {
          type: "build_updated",
          build: terminalBuild,
          ...(workspace ? { workspace } : {}),
        });
      },
    );

    const failPending = Effect.fn("ManuscriptService.actor.failPending")(function* (
      error: PapilotRpcError,
    ) {
      const jobs = pending.splice(0).flatMap((entry) => entry.jobs);
      for (const job of jobs) yield* failJob(job, error);
    });

    const handleControlCommand = Effect.fn("ManuscriptService.actor.handleControlCommand")(
      function* (cmd: ProjectActorCommand) {
        switch (cmd._tag) {
          case "compile": {
            if (closed || deleting) {
              yield* failJob(cmd.job, makeConflictError("Compilation was cancelled."));
              return;
            }
            const queued = pending.find((entry) => entry.workspace === cmd.job.workspace);
            if (queued === undefined) {
              pending.push({
                workspace: cmd.job.workspace,
                jobs: [cmd.job],
                document: cmd.job.paper.main,
                force: cmd.job.force,
              });
            } else {
              queued.jobs.push(cmd.job);
              queued.document = cmd.job.paper.main;
              queued.force ||= cmd.job.force;
            }
            return;
          }
          case "cancel": {
            let cancelled = false;
            if (pending.length > 0) {
              cancelled = true;
              yield* failPending(makeConflictError());
            }
            if (running !== null && !running.cancelled) {
              running.cancelled = true;
              running.controller.abort();
              cancelled = true;
            }
            if (running === null) {
              yield* flushTerminalIfIdle();
            }
            yield* cmd.reply.succeed({ cancelled });
            return;
          }
          case "interrupt_job": {
            const interrupted = makeConflictError("Compilation request was interrupted.");
            for (const entry of pending) {
              const queuedIndex = entry.jobs.findIndex((job) => job.id === cmd.jobId);
              if (queuedIndex >= 0) {
                const [queued] = entry.jobs.splice(queuedIndex, 1);
                yield* failJob(queued!, interrupted);
                return;
              }
            }
            const index = running ? running.jobs.findIndex((job) => job.id === cmd.jobId) : -1;
            if (running && index >= 0) {
              const [detached] = running.jobs.splice(index, 1);
              yield* failJob(detached!, interrupted);
            }
            return;
          }
          case "ensure_paper": {
            if (closed || deleting) {
              yield* cmd.reply.succeed(null);
              return;
            }
            const outcome = yield* actorPerformEnsurePaper(cmd.project).pipe(Effect.result);
            if (Result.isFailure(outcome)) {
              yield* cmd.reply.fail(outcome.failure);
              return;
            }
            const { inserted, paper } = outcome.success;
            if (inserted && paper && !closed && !deleting) {
              yield* publishBestEffort(projectId, { type: "paper_updated", paper });
            }
            yield* cmd.reply.succeed(paper);
            return;
          }
          case "configure_paper": {
            if (closed || deleting) {
              yield* cmd.reply.fail(
                rpcError("unavailable", "Manuscript service is shutting down."),
              );
              return;
            }
            const outcome = yield* actorPerformConfigurePaper(cmd.input, cmd.root).pipe(
              Effect.result,
            );
            if (Result.isFailure(outcome)) {
              yield* cmd.reply.fail(outcome.failure);
              return;
            }
            const { previousMain, paper } = outcome.success;
            if (!closed && !deleting) {
              yield* publishBestEffort(projectId, { type: "paper_updated", paper });
            }
            if (previousMain !== null && previousMain !== paper.main) {
              if (pending.some((entry) => entry.document !== paper.main)) {
                yield* failPending(makeConflictError());
              }
              const affected = new Set(["", ...(running ? [running.workspace] : [])]);
              if (running !== null && running.paper.main !== paper.main) {
                running.cancelled = true;
                running.controller.abort();
                activeProgress = null;
              }
              buildingWorkspace = null;
              if (!closed && !deleting) {
                for (const workspace of affected) {
                  const currentBuild = yield* readCurrentBuildState(projectId, workspace);
                  yield* publishBestEffort(projectId, {
                    type: "build_updated",
                    build: currentBuild,
                    ...(workspace ? { workspace } : {}),
                  });
                }
              }
            }
            yield* cmd.reply.succeed(paper);
            return;
          }
          case "delete_project": {
            deleting = true;
            pendingDeletes.push(cmd.done);
            yield* failPending(makeConflictError("Compilation was cancelled."));
            buildingWorkspace = null;
            if (running !== null) {
              running.cancelled = true;
              running.controller.abort();
              activeProgress = null;
            } else {
              yield* commitPendingDelete();
            }
            return;
          }
          case "shutdown": {
            closed = true;
            return;
          }
          default:
            return;
        }
      },
    );

    const canStartPending = () => !closed && !deleting && running === null && pending.length > 0;
    const isActorOpen = () => !closed;

    const tryStartPending = Effect.fn("ManuscriptService.actor.tryStartPending")(function* () {
      while (canStartPending()) {
        const requested = pending.shift()!;

        const paper = yield* paperIn(projectId, requested.workspace);
        const jobs: CompileJob[] = [];
        for (const job of requested.jobs) {
          if (paper && job.paper.main === paper.main) jobs.push(job);
          else yield* failJob(job, makeConflictError());
        }
        const rejectAll = Effect.fn("ManuscriptService.actor.rejectAll")(function* (
          error: PapilotRpcError,
        ) {
          yield* flushTerminalIfIdle();
          for (const job of jobs) yield* failJob(job, error);
        });
        if (!paper || paper.main !== requested.document) {
          yield* flushTerminalIfIdle();
          continue;
        }
        const liveProject = yield* host.getProject(projectId);
        if (Option.isNone(liveProject)) {
          yield* rejectAll(rpcError("not_found", `Project '${projectId}' was not found.`));
          continue;
        }
        const project = liveProject.value;

        // Canonicalize workspaceRoot once so symlinked roots (e.g. macOS /var -> /private/var)
        // never diverge from TeX's recorded paths and SyncTeX inputs.
        const canonicalWorkspaceRoot = yield* Effect.promise(() =>
          NodeFS.promises.realpath(requested.workspace || project.workspaceRoot).catch(() => null),
        );
        if (!canonicalWorkspaceRoot) {
          yield* rejectAll(
            rpcError(
              "invalid_input",
              requested.workspace
                ? `Worktree '${requested.workspace}' does not exist.`
                : `Workspace directory for project '${projectId}' does not exist.`,
            ),
          );
          continue;
        }

        const validatedMain = yield* Effect.promise(() =>
          resolveCanonicalFileInsideAsync(canonicalWorkspaceRoot, paper.main),
        );
        if (!validatedMain || !/\.tex$/i.test(validatedMain.relative)) {
          yield* rejectAll(
            rpcError(
              "invalid_input",
              `Root document '${paper.main}' is missing, not a regular .tex file, or outside the workspace.`,
            ),
          );
          continue;
        }

        let validatedRcRelative: string | null = null;
        if (paper.latexmkrc) {
          const resolvedRc = yield* Effect.promise(() =>
            resolveCanonicalFileInsideAsync(canonicalWorkspaceRoot, paper.latexmkrc!),
          );
          if (!resolvedRc) {
            yield* rejectAll(
              rpcError(
                "invalid_input",
                `Configured latexmkrc '${paper.latexmkrc}' is missing or resolves outside the project workspace.`,
              ),
            );
            continue;
          }
          validatedRcRelative = resolvedRc.relative;
        }

        const existingRow = yield* readBuildRow(projectId, requested.workspace, paper.main);
        const outline = yield* Effect.sync(() =>
          readOutlineForWorkspace(canonicalWorkspaceRoot, validatedMain.relative),
        );
        const docRelDir = NodePath.posix.dirname(validatedMain.relative);
        const cwd =
          docRelDir === "."
            ? canonicalWorkspaceRoot
            : NodePath.join(canonicalWorkspaceRoot, docRelDir);
        const mainFile = NodePath.posix.basename(validatedMain.relative);
        const latexmkrcArg = validatedRcRelative
          ? NodePath.posix.relative(docRelDir === "." ? "." : docRelDir, validatedRcRelative)
          : null;
        const dirs = documentDirs(projectId, requested.workspace, paper.main);

        const startedAt = yield* Clock.currentTimeMillis;
        const initialProgress: BuildProgress = {
          step: "tex",
          pass: 1,
          pages: 0,
          total: null,
          startedAt,
        };
        const controller = new AbortController();
        const nextRun: RunningCompileState = {
          runId: ++nextRunId,
          jobs,
          workspace: requested.workspace,
          paper,
          controller,
          dirs,
          root: canonicalWorkspaceRoot,
          cwd,
          outline,
          existingRow,
          phase: "compiling",
          cancelled: false,
          progress: initialProgress,
          lastPublishedStep: null,
          lastPublishedPass: -1,
          lastPublishedPages: -1,
          lastPublishedAt: 0,
        };
        running = nextRun;
        activeProgress = {
          workspace: requested.workspace,
          document: paper.main,
          progress: initialProgress,
        };
        buildingWorkspace = requested.workspace;

        yield* publishBestEffort(projectId, {
          type: "build_updated",
          build: rowToManuscriptBuild(existingRow, initialProgress, paper.main),
          ...(requested.workspace ? { workspace: requested.workspace } : {}),
        });

        // Drain control commands that arrived before spawning so a cancel, delete or root change
        // prevents starting latexmk at all.
        const queuedBeforeSpawn = yield* Queue.clear(mailbox);
        for (const queuedCmd of queuedBeforeSpawn) {
          yield* handleControlCommand(queuedCmd);
        }

        if (closed || deleting || nextRun.cancelled) {
          running = null;
          activeProgress = null;
          for (const job of nextRun.jobs.splice(0)) yield* failJob(job, makeConflictError());
          if (deleting) {
            yield* commitPendingDelete();
            return;
          }
          if (pending.length === 0) {
            yield* flushTerminalIfIdle();
          }
          continue;
        }

        const prepared = yield* Effect.tryPromise({
          try: async () => {
            // Clean rebuild: the user's escape hatch for what latexmk's tracking misses.
            if (requested.force) {
              await NodeFS.promises.rm(dirs.build, { recursive: true, force: true });
            }
            await NodeFS.promises.mkdir(dirs.build, { recursive: true });
          },
          catch: (error) =>
            rpcError(
              "internal_error",
              `Failed to prepare the build directory: ${error instanceof Error ? error.message : String(error)}`,
            ),
        }).pipe(Effect.result);
        if (Result.isFailure(prepared)) {
          running = null;
          activeProgress = null;
          yield* rejectAll(prepared.failure);
          continue;
        }

        const runId = nextRun.runId;
        const launchCompileRunner = () => {
          let runnerPromise: Promise<CompileResult>;
          try {
            runnerPromise = compileRunner({
              cwd,
              workspaceRoot: canonicalWorkspaceRoot,
              mainFile,
              outDir: dirs.build,
              engine: paper.engine,
              haltOnError: paper.haltOnError,
              allowShellEscape: false,
              latexmkrc: latexmkrcArg,
              signal: controller.signal,
              onProgress: (progress) => {
                Queue.offerUnsafe(mailbox, { _tag: "runner_progress", runId, progress });
              },
            });
          } catch (error) {
            Queue.offerUnsafe(mailbox, {
              _tag: "runner_exited",
              runId,
              outcome: Result.fail({
                cancelled: false,
                defect: true,
                message: error instanceof Error ? error.message : String(error),
                details: [],
                log: "",
              }),
            });
            return;
          }
          runnerPromise.then(
            (result) => {
              Queue.offerUnsafe(mailbox, {
                _tag: "runner_exited",
                runId,
                outcome: Result.succeed(result),
              });
            },
            (error) => {
              Queue.offerUnsafe(mailbox, {
                _tag: "runner_exited",
                runId,
                outcome: Result.fail(classifyCompileError(error)),
              });
            },
          );
        };

        yield* Effect.sync(launchCompileRunner);
        return;
      }
    });

    const cleanupAbandonedRun = Effect.fn("ManuscriptService.actor.cleanupAbandonedRun")(function* (
      activeRun: RunningCompileState,
      error: PapilotRpcError,
    ) {
      running = null;
      activeProgress = null;
      const jobs = activeRun.jobs.splice(0);
      if (deleting) {
        for (const job of jobs) yield* failJob(job, error);
        yield* commitPendingDelete();
        return;
      }
      if (pending.length === 0) {
        yield* flushTerminalIfIdle();
      }
      for (const job of jobs) yield* failJob(job, error);
      if (pending.length > 0) {
        yield* tryStartPending();
      }
    });

    const finishRun = Effect.fn("ManuscriptService.actor.finishRun")(function* (
      activeRun: RunningCompileState,
      row: ManuscriptBuildRow,
      problems: ReadonlyArray<BuildProblem>,
    ) {
      // The row commit was the switch; older artifacts and logs are unreachable now.
      yield* Effect.promise(() => pruneDocumentDirs(activeRun.dirs, row));
      running = null;
      activeProgress = null;
      buildingWorkspace = null;
      const currentPaper = yield* paperIn(projectId, activeRun.workspace).pipe(
        Effect.orElseSucceed(() => null),
      );
      const currentBuild = yield* readCurrentBuildState(projectId, activeRun.workspace);
      const workspaceField = activeRun.workspace ? { workspace: activeRun.workspace } : {};
      if (!closed && !deleting) {
        yield* publishBestEffort(projectId, {
          type: "build_updated",
          build: currentBuild,
          ...workspaceField,
        });
        if (currentPaper?.main === activeRun.paper.main) {
          yield* publishBestEffort(projectId, {
            type: "problems_updated",
            problems: countProblems(problems),
            ...workspaceField,
          });
          if (row.status === "ready") {
            yield* publishBestEffort(projectId, {
              type: "outline_updated",
              outline: activeRun.outline,
              ...workspaceField,
            });
            // Subscribers on this checkout re-place their notes on the new build.
            const notes = yield* annotations
              .list({ projectId, document: row.document })
              .pipe(Effect.orElseSucceed(() => null));
            if (notes) {
              yield* publishBestEffort(projectId, {
                type: "annotations_replaced",
                annotations: notes.annotations,
                groupInstructions: notes.groupInstructions,
                workspace: activeRun.workspace,
              });
            }
          }
        }
      }
      const [hasPdf, hasSynctex] = yield* Effect.promise(() =>
        Promise.all([fileExistsAsync(row.pdf_path), fileExistsAsync(row.synctex_path)]),
      );
      const build = rowToManuscriptBuild(row, undefined, undefined, { hasPdf, hasSynctex });
      for (const job of activeRun.jobs.splice(0)) yield* succeedJob(job, build);
      if (pending.length > 0) {
        yield* tryStartPending();
      }
    });

    const handleCommand = Effect.fn("ManuscriptService.actor.handleCommand")(function* (
      cmd: ProjectActorCommand,
    ) {
      switch (cmd._tag) {
        case "compile":
        case "cancel":
        case "interrupt_job":
        case "ensure_paper":
        case "configure_paper":
        case "delete_project":
        case "shutdown": {
          yield* handleControlCommand(cmd);
          if (!closed && !deleting && running === null && pending.length > 0) {
            yield* tryStartPending();
          }
          return;
        }

        case "runner_progress": {
          if (
            closed ||
            deleting ||
            running === null ||
            running.runId !== cmd.runId ||
            running.phase !== "compiling" ||
            running.cancelled
          ) {
            return;
          }
          running.progress = cmd.progress;
          activeProgress = {
            workspace: running.workspace,
            document: running.paper.main,
            progress: cmd.progress,
          };
          const nowMs = clock.currentTimeMillisUnsafe();
          const stepOrPassChanged =
            cmd.progress.step !== running.lastPublishedStep ||
            cmd.progress.pass !== running.lastPublishedPass;
          const pageChangedAfterInterval =
            cmd.progress.pages !== running.lastPublishedPages &&
            nowMs - running.lastPublishedAt >= progressCoalesceMs;
          if (stepOrPassChanged || pageChangedAfterInterval) {
            running.lastPublishedStep = cmd.progress.step;
            running.lastPublishedPass = cmd.progress.pass;
            running.lastPublishedPages = cmd.progress.pages;
            running.lastPublishedAt = nowMs;
            yield* publishBestEffort(projectId, {
              type: "build_progress",
              progress: cmd.progress,
              ...(running.workspace ? { workspace: running.workspace } : {}),
            });
          }
          return;
        }

        case "runner_exited": {
          if (running === null || running.runId !== cmd.runId) {
            return;
          }
          const activeRun = running;
          const outcome = cmd.outcome;

          if (
            !closed &&
            !deleting &&
            !activeRun.cancelled &&
            Result.isSuccess(outcome) &&
            (activeRun.progress.step !== activeRun.lastPublishedStep ||
              activeRun.progress.pass !== activeRun.lastPublishedPass ||
              activeRun.progress.pages !== activeRun.lastPublishedPages)
          ) {
            activeRun.lastPublishedStep = activeRun.progress.step;
            activeRun.lastPublishedPass = activeRun.progress.pass;
            activeRun.lastPublishedPages = activeRun.progress.pages;
            yield* publishBestEffort(projectId, {
              type: "build_progress",
              progress: activeRun.progress,
              ...(activeRun.workspace ? { workspace: activeRun.workspace } : {}),
            });
          }

          if (closed || deleting || activeRun.cancelled) {
            // A cancelled run that reports a kill rather than a cancel couldn't be stopped.
            const teardownFailed =
              Result.isFailure(outcome) && outcome.failure.killed && !outcome.failure.cancelled;
            yield* cleanupAbandonedRun(
              activeRun,
              teardownFailed
                ? rpcError("internal_error", outcome.failure.message)
                : makeConflictError(),
            );
            return;
          }

          if (Result.isFailure(outcome)) {
            const err = outcome.failure;
            if (err.cancelled) {
              yield* cleanupAbandonedRun(
                activeRun,
                makeConflictError("Compilation was cancelled."),
              );
              return;
            }
            if (err.defect) {
              yield* cleanupAbandonedRun(
                activeRun,
                rpcError("internal_error", `LaTeX compiler runner failed: ${err.message}`),
              );
              return;
            }

            // Keep serving the last good PDF; publish this run's log and problems.
            const logText = err.log;
            const logPath = NodePath.join(activeRun.dirs.logs, `${nextId()}.log`);
            const logWritten = logText
              ? yield* Effect.promise(() =>
                  NodeFS.promises
                    .mkdir(activeRun.dirs.logs, { recursive: true })
                    .then(() => NodeFS.promises.writeFile(logPath, logText, "latin1"))
                    .then(
                      () => true,
                      () => false,
                    ),
                )
              : false;
            const collected = logText
              ? collectProblems(logText, {
                  cwd: activeRun.cwd,
                  root: activeRun.root,
                  sourceDir: activeRun.paper.sourceDir,
                  outDir: activeRun.dirs.build,
                })
              : [];
            const bibliography = yield* Effect.promise(() =>
              readBibliographyProblems(activeRun, safeJobName(activeRun.paper.main)),
            );
            const rawProblems: BuildProblem[] = sortProblems([
              ...(collected.length > 0
                ? collected.map(({ source: _source, occurrence: _occ, ...problem }) => problem)
                : fallbackDiagnosticProblems(err.details.length > 0 ? err.details : [err.message])),
              ...bibliography,
            ]);
            const existing = activeRun.existingRow;
            const failedAt = yield* Clock.currentTimeMillis;
            const failedRow: ManuscriptBuildRow = {
              project_id: projectId,
              workspace: activeRun.workspace,
              document: activeRun.paper.main,
              build_key: existing?.build_key ?? nextId(),
              status: "failed",
              pdf_path: existing?.pdf_path ?? null,
              synctex_path: existing?.synctex_path ?? null,
              log_path: logWritten ? logPath : null,
              pages_json: existing?.pages_json ?? null,
              problems_json: toJsonString(rawProblems),
              error: err.message,
              failure_id: nextId(),
              built_at: existing?.built_at ?? null,
              updated_at: failedAt,
            };
            yield* actorSaveBuildRow(failedRow);
            yield* finishRun(activeRun, failedRow, rawProblems);
            return;
          }

          // Post-process off the actor loop so cancel, delete or a root change can still arrive
          // before the commit.
          activeRun.phase = "postprocessing";
          const compiled = outcome.success;
          const workspaceRoot = activeRun.root;
          yield* Effect.forkIn(
            Effect.gen(function* () {
              const pages = yield* Effect.sync(() => readPdfPageSizes(compiled.pdfPath));
              const { buffer: logBuf } = yield* Effect.tryPromise({
                try: () => readFileImpl(compiled.logPath, MAX_LOG_BYTES),
                catch: (error) =>
                  new PapilotRpcError({
                    code: "internal_error",
                    message: `Failed to read build log '${compiled.logPath}': ${error instanceof Error ? error.message : String(error)}`,
                  }),
              });
              const logText = logBuf.toString("latin1");
              const parsedProblems = collectProblems(logText, {
                cwd: activeRun.cwd,
                root: workspaceRoot,
                sourceDir: activeRun.paper.sourceDir,
                outDir: compiled.outDir,
              });
              const locatedProblems: BuildProblem[] =
                compiled.synctexPath && pages.length > 0 && parsedProblems.length > 0
                  ? yield* Effect.sync(() =>
                      locateProblems(
                        parsedProblems,
                        compiled.pdfPath,
                        makePageGeometryLookup(pages),
                        undefined,
                        { root: workspaceRoot, cwd: activeRun.cwd },
                      ),
                    )
                  : parsedProblems.map(
                      ({ source: _source, occurrence: _occ, ...problem }) => problem,
                    );
              const bibliography = yield* Effect.promise(() =>
                readBibliographyProblems(activeRun, compiled.jobName),
              );
              // Staged into a fresh per-key directory; nothing serves it until the row commits.
              const staged = yield* Effect.tryPromise({
                try: () =>
                  stageArtifacts(activeRun.dirs, activeRun.paper.main, compiled, copyFileImpl),
                catch: (error) =>
                  new PapilotRpcError({
                    code: "internal_error",
                    message: `Failed to publish the built PDF: ${error instanceof Error ? error.message : String(error)}`,
                  }),
              });
              return {
                ...staged,
                pages,
                sortedProblems: sortProblems([...locatedProblems, ...bibliography]),
              } satisfies PostProcessResult;
            }).pipe(
              Effect.catchCause((cause) => {
                const squashed = Cause.squash(cause);
                return Effect.fail(
                  isPapilotRpcError(squashed)
                    ? squashed
                    : new PapilotRpcError({
                        code: "internal_error",
                        message: `Build post-processing failed: ${Cause.pretty(cause)}`,
                      }),
                );
              }),
              Effect.result,
              Effect.flatMap((postOutcome) =>
                Effect.sync(() => {
                  Queue.offerUnsafe(mailbox, {
                    _tag: "runner_postprocessed",
                    runId: activeRun.runId,
                    outcome: postOutcome,
                  });
                }),
              ),
            ),
            serviceScope,
          );
          return;
        }

        case "runner_postprocessed": {
          if (running === null || running.runId !== cmd.runId) {
            return;
          }
          const activeRun = running;

          // Check cancel/delete/shutdown under the actor BEFORE publishing.
          if (closed || deleting || activeRun.cancelled) {
            if (Result.isSuccess(cmd.outcome)) {
              const staged = cmd.outcome.success;
              yield* Effect.promise(() =>
                discardStagedArtifacts(staged, activeRun.existingRow?.build_key ?? null),
              );
            }
            yield* cleanupAbandonedRun(activeRun, makeConflictError());
            return;
          }
          if (Result.isFailure(cmd.outcome)) {
            yield* cleanupAbandonedRun(activeRun, cmd.outcome.failure);
            return;
          }

          const { pages, sortedProblems, key, pdfPath, synctexPath, logPath } = cmd.outcome.success;
          const builtAt = yield* Clock.currentTimeMillis;
          const readyRow: ManuscriptBuildRow = {
            project_id: projectId,
            workspace: activeRun.workspace,
            document: activeRun.paper.main,
            build_key: key,
            status: "ready",
            pdf_path: pdfPath,
            synctex_path: synctexPath,
            log_path: logPath,
            pages_json: toJsonString(pages),
            problems_json: toJsonString(sortedProblems),
            error: null,
            failure_id: null,
            built_at: builtAt,
            updated_at: builtAt,
          };
          yield* actorSaveBuildRow(readyRow);
          yield* finishRun(activeRun, readyRow, sortedProblems);
          return;
        }
      }
    });

    const actorProgram = Effect.gen(function* () {
      while (isActorOpen()) {
        const cmd = yield* Queue.take(mailbox);
        yield* handleCommand(cmd).pipe(
          Effect.catchCause((cause) => {
            if (Cause.hasInterruptsOnly(cause)) {
              return Effect.failCause(cause);
            }
            const err = new PapilotRpcError({
              code: "internal_error",
              message: `Manuscript actor command '${cmd._tag}' failed: ${Cause.pretty(cause)}`,
            });
            return Effect.gen(function* () {
              yield* Effect.logError("Manuscript project actor caught unexpected cause", {
                projectId,
                command: cmd._tag,
                cause: Cause.pretty(cause),
              });
              yield* failCommandOnExit(cmd, err);
              if (running !== null) {
                const activeRun = running;
                activeRun.controller.abort();
                running = null;
                activeProgress = null;
                for (const job of activeRun.jobs.splice(0)) yield* failJob(job, err);
              }
              yield* flushTerminalIfIdle();
            });
          }),
        );
      }
    }).pipe(
      Effect.ensuring(
        Effect.gen(function* () {
          closed = true;
          if (projectActors.get(projectId) === actor) {
            projectActors.delete(projectId);
          }
          const exitError = makeConflictError("Compilation was cancelled.");
          if (running !== null) {
            const activeRun = running;
            running = null;
            activeProgress = null;
            activeRun.controller.abort();
            for (const job of activeRun.jobs.splice(0)) yield* failJob(job, exitError);
          }
          yield* failPending(exitError);
          const drained = yield* Queue.clear(mailbox).pipe(
            Effect.catchCause(() => Effect.succeed([] as ProjectActorCommand[])),
          );
          yield* Queue.shutdown(mailbox).pipe(Effect.catchCause(() => Effect.void));
          for (const leftover of drained) {
            if (deleting && leftover._tag === "ensure_paper") {
              yield* leftover.reply.succeed(null);
            } else {
              yield* failCommandOnExit(leftover, exitError);
            }
          }
          if (deleting && !deleteCommitted) {
            yield* commitPendingDelete().pipe(Effect.ignore);
          } else {
            yield* resolvePendingDeletes();
          }
          yield* settleProjectReplies(projectId, exitError);
          yield* Deferred.succeed(exited, undefined).pipe(Effect.ignore);
        }),
      ),
    );

    projectActors.set(projectId, actor);
    yield* Effect.forkIn(actorProgram, serviceScope);
    return actor;
  });

  const getOrStartActor = Effect.fn("ManuscriptService.getOrStartActor")(function* (
    projectId: ProjectId,
  ) {
    return projectActors.get(projectId) ?? (yield* startProjectActor(projectId));
  });

  const enqueueCommand = Effect.fn("ManuscriptService.enqueueCommand")(function* (
    projectId: ProjectId,
    command: ProjectActorCommand,
  ) {
    for (let attempt = 0; attempt < 4; attempt++) {
      if (serviceClosed) return null;
      const actor = yield* getOrStartActor(projectId);
      if (Queue.offerUnsafe(actor.mailbox, command)) return actor;
      yield* Deferred.await(actor.exited).pipe(Effect.ignore);
    }
    return null;
  });

  const dispatchActorRequest = Effect.fn("ManuscriptService.dispatchActorRequest")(function* <A>(
    projectId: ProjectId,
    makeCommand: (reply: OwnedReply<A>) => ProjectActorCommand,
    awaitExit = false,
  ) {
    const replyDeferred = yield* Deferred.make<A, PapilotRpcError>();
    const reply = registerOwnedReply(projectId, replyDeferred);
    const actor = yield* enqueueCommand(projectId, makeCommand(reply));
    if (!actor) {
      yield* reply.fail(rpcError("unavailable", "Manuscript service is shutting down."));
      return yield* Deferred.await(replyDeferred);
    }
    const result = yield* Deferred.await(replyDeferred);
    if (awaitExit) {
      yield* Deferred.await(actor.exited).pipe(Effect.ignore);
    }
    return result;
  });

  const ensurePaperForProject = Effect.fn("ManuscriptService.ensurePaperForProject")(function* (
    project: ServerExtensions.ServerExtensionProject,
  ) {
    return (
      (yield* getPaper(project.projectId)) ??
      (yield* dispatchActorRequest<PaperProject | null>(project.projectId, (reply) => ({
        _tag: "ensure_paper",
        project,
        reply,
      })))
    );
  });

  const configurePaper = Effect.fn("ManuscriptService.configurePaper")(function* (
    input: PaperProjectConfigureInput,
    root?: string,
  ) {
    yield* requireProject(input.projectId);
    return yield* dispatchActorRequest<PaperProject>(input.projectId, (reply) => ({
      _tag: "configure_paper",
      input,
      root,
      reply,
    }));
  });

  const detectPaper = Effect.fn("ManuscriptService.detectPaper")(function* (projectId: ProjectId) {
    const project = yield* requireProject(projectId);
    const inspected = yield* Effect.sync(() => inspectPaperImpl(project.workspaceRoot));
    let paper = yield* getPaper(projectId);
    if (!paper && inspected.main) paper = yield* ensurePaperForProject(project);
    return {
      main: inspected.main,
      engine: inspected.engine,
      candidates: inspected.candidates,
      paper,
    } satisfies PaperProjectDetectResult;
  });

  const cancelCompile = Effect.fn("ManuscriptService.cancelCompile")(function* (
    projectId: ProjectId,
  ) {
    const actor = projectActors.get(projectId);
    if (!actor || serviceClosed) return { cancelled: false };
    const replyDeferred = yield* Deferred.make<{ readonly cancelled: boolean }, PapilotRpcError>();
    const reply = registerOwnedReply(projectId, replyDeferred, () =>
      Deferred.succeed(replyDeferred, { cancelled: false }).pipe(Effect.ignore),
    );
    if (!Queue.offerUnsafe(actor.mailbox, { _tag: "cancel", reply })) {
      yield* reply.succeed({ cancelled: false });
      return { cancelled: false };
    }
    return yield* Deferred.await(replyDeferred);
  });

  const compile = Effect.fn("ManuscriptService.compile")(function* (input: ManuscriptCompileInput) {
    const project = yield* requireProject(input.projectId);
    const workspace = yield* resolveWorkspace(input.projectId, input.threadId);
    yield* ensurePaperForProject(project);
    if (input.document) {
      yield* configurePaper(
        { projectId: input.projectId, main: input.document },
        workspace || project.workspaceRoot,
      );
    }
    const paper = yield* paperIn(input.projectId, workspace);
    if (!paper) {
      return yield* rpcError("invalid_input", "No LaTeX root document was found for this project.");
    }

    const replyDeferred = yield* Deferred.make<ManuscriptBuild, PapilotRpcError>();
    const settledDeferred = yield* Deferred.make<void, PapilotRpcError>();
    const reply = registerOwnedReply(input.projectId, replyDeferred);
    const settled = registerOwnedReply(input.projectId, settledDeferred, () =>
      Deferred.succeed(settledDeferred, undefined).pipe(Effect.ignore),
    );
    const job: CompileJob = {
      id: ++nextJobId,
      project,
      workspace,
      paper,
      force: Boolean(input.force),
      reply,
      settled,
    };

    const actor = yield* enqueueCommand(input.projectId, { _tag: "compile", job });
    if (!actor) {
      yield* failJob(job, makeConflictError("Compilation was cancelled."));
      return yield* Deferred.await(replyDeferred);
    }

    return yield* Deferred.await(replyDeferred).pipe(
      Effect.onInterrupt(() =>
        Effect.gen(function* () {
          const active = projectActors.get(input.projectId);
          if (active) Queue.offerUnsafe(active.mailbox, { _tag: "interrupt_job", jobId: job.id });
          yield* Deferred.await(settledDeferred).pipe(Effect.ignore);
        }),
      ),
    );
  });

  const deleteProjectStateViaActor = Effect.fn("ManuscriptService.deleteProjectStateViaActor")(
    function* (projectId: ProjectId) {
      return yield* dispatchActorRequest<string | null>(
        projectId,
        (done) => ({ _tag: "delete_project", done }),
        true,
      );
    },
  );

  const deletePaperForProject = Effect.fn("ManuscriptService.deletePaperForProject")(function* (
    projectId: ProjectId,
  ) {
    const trashDir = yield* deleteProjectStateViaActor(projectId);
    const buildsParent = NodePath.join(host.stateDir, "papilot", "builds");
    const trashPrefix = `.trash-${safeSegment(projectId)}-`;
    const stagedDirs = yield* Effect.promise(async () => {
      const targets = new Set<string>(trashDir ? [trashDir] : []);
      try {
        const entries = await NodeFS.promises.readdir(buildsParent, { withFileTypes: true });
        for (const entry of entries) {
          if (entry.isDirectory() && entry.name.startsWith(trashPrefix)) {
            targets.add(NodePath.join(buildsParent, entry.name));
          }
        }
      } catch {
        // Parent builds dir does not exist yet.
      }
      return [...targets];
    });
    for (const dir of stagedDirs) {
      yield* removeDirectoryWithRetry(dir);
    }
  });

  const reconcileOrphanedProjects = Effect.fn("ManuscriptService.reconcileOrphanedProjects")(
    function* () {
      // Never treat a failed project inventory read as an empty project list.
      const liveProjects = yield* host.listProjects.pipe(
        Effect.mapError(
          (error) =>
            new PapilotRpcError({
              code: "unavailable",
              message: `Failed to list live projects for orphan reconciliation: ${error instanceof Error ? error.message : String(error)}`,
            }),
        ),
      );
      const liveIds = new Set(liveProjects.map((project) => project.projectId));
      const liveSegments = new Set(liveProjects.map((project) => safeSegment(project.projectId)));

      const orphanedIds = yield* sql<{ readonly project_id: string }>`
          SELECT DISTINCT project_id FROM paper_projects
          UNION
          SELECT DISTINCT project_id FROM manuscript_builds
          UNION
          SELECT DISTINCT project_id FROM annotations
          UNION
          SELECT DISTINCT project_id FROM annotation_group_instructions
          UNION
          SELECT DISTINCT project_id FROM anchor_sources
        `.pipe(
        Effect.map((rows) =>
          rows.map((row) => row.project_id as ProjectId).filter((id) => !liveIds.has(id)),
        ),
        Effect.mapError(mapSqlError("list orphaned project rows")),
      );

      for (const orphanId of orphanedIds) {
        yield* deleteProjectStateViaActor(orphanId);
      }

      const buildsParent = NodePath.join(host.stateDir, "papilot", "builds");
      const orphanDirs = yield* Effect.promise(async () => {
        let entries: NodeFS.Dirent[];
        try {
          entries = await NodeFS.promises.readdir(buildsParent, { withFileTypes: true });
        } catch {
          return [] as string[];
        }
        return entries
          .filter((entry) => entry.isDirectory() && !liveSegments.has(entry.name))
          .map((entry) => NodePath.join(buildsParent, entry.name));
      });

      let removedDirs = 0;
      yield* Effect.forEach(
        orphanDirs,
        (orphanDir) =>
          removeDirectoryWithRetry(orphanDir).pipe(
            Effect.result,
            Effect.map((removed) => {
              if (Result.isSuccess(removed)) removedDirs++;
            }),
          ),
        { concurrency: 4, discard: true },
      );

      return orphanedIds.length + removedDirs;
    },
  );

  const getOutline = Effect.fn("ManuscriptService.getOutline")(function* (input: OutlineGetInput) {
    const project = yield* requireProject(input.projectId);
    const workspace = yield* resolveWorkspace(input.projectId, input.threadId);
    const root = workspace || project.workspaceRoot;
    yield* ensurePaperForProject(project);
    const document = input.document ?? (yield* paperIn(input.projectId, workspace))?.main;
    if (!document)
      return { document: "", nodes: [], warnings: [], signature: "" } satisfies OutlineResult;
    const resolved = resolveCanonicalFileInside(root, document);
    if (!resolved) {
      return yield* rpcError(
        "invalid_input",
        `Document '${document}' is missing or outside the project workspace.`,
      );
    }
    return yield* Effect.sync(() => readOutlineForWorkspace(root, resolved.relative));
  });

  const getSnapshot = Effect.fn("ManuscriptService.getSnapshot")(function* (
    input: ManuscriptGetInput,
  ) {
    const project = yield* requireProject(input.projectId);
    const workspace = yield* resolveWorkspace(input.projectId, input.threadId);
    yield* ensurePaperForProject(project);

    // Capture sequence BEFORE reading SQLite in a single transaction.
    // Because every mutator commits SQLite before publishing to ManuscriptEvents,
    // any event with seq <= sequence is guaranteed present in this snapshot, and
    // any later mutation publishes seq > sequence for subscribers.
    const sequence = yield* events.currentSequence(input.projectId);
    const { paper, document, buildRow, annotationList } = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const nextPaper = yield* paperIn(input.projectId, workspace);
          const nextDoc = input.document ?? nextPaper?.main;
          const nextBuildRow = yield* readBuildRow(input.projectId, workspace, nextDoc);
          const nextAnnotations = yield* annotations.list({
            projectId: input.projectId,
            ...(nextDoc ? { document: nextDoc } : {}),
          });
          return {
            paper: nextPaper,
            document: nextDoc,
            buildRow: nextBuildRow,
            annotationList: nextAnnotations,
          };
        }),
      )
      .pipe(Effect.mapError(mapSqlError("read manuscript snapshot")));

    const build = rowToManuscriptBuild(
      buildRow,
      activeProgressForProject(input.projectId, workspace, document),
      document,
    );
    const outline = document
      ? yield* Effect.sync(() =>
          readOutlineForWorkspace(workspace || project.workspaceRoot, document),
        )
      : null;
    const placed = yield* placeAnnotations(
      input.projectId,
      buildRow?.pdf_path ? yield* resolveBuildArtifact(input.projectId, buildRow.build_key) : null,
      annotationList.annotations,
    );

    return {
      projectId: input.projectId,
      paper,
      build,
      annotations: placed,
      groupInstructions: annotationList.groupInstructions,
      problems: build.problems ?? ZERO_PROBLEMS,
      outline,
      sequence,
    } satisfies ManuscriptSnapshot;
  });

  const subscribe = (
    input: ManuscriptGetInput,
  ): Stream.Stream<ManuscriptStreamEvent, PapilotRpcError> =>
    Stream.unwrap(
      Effect.gen(function* () {
        const workspace = yield* resolveWorkspace(input.projectId, input.threadId);
        const live = yield* events.openSubscription(input.projectId);
        const snapshot = yield* getSnapshot(input);
        const initial: ManuscriptStreamEvent = {
          type: "snapshot",
          sequence: snapshot.sequence,
          snapshot,
        };
        let minSequence = snapshot.sequence;
        // Notes are stored as made; each subscriber sees them placed on its own checkout's build.
        const placeForSubscriber = Effect.fn("ManuscriptService.subscribe.place")(function* (
          event: ManuscriptStreamEvent,
        ) {
          if (event.type !== "annotation_upserted" && event.type !== "annotations_replaced") {
            return Option.some<ManuscriptStreamEvent>(event);
          }
          const main = (yield* paperIn(input.projectId, workspace))?.main;
          const document = input.document ?? main;
          const artifact = yield* placementBuild(input.projectId, workspace, document);
          if (event.type === "annotation_upserted") {
            if (document !== undefined && event.annotation.document !== document) {
              return Option.none<ManuscriptStreamEvent>();
            }
            const [annotation] = yield* placeAnnotations(input.projectId, artifact, [
              event.annotation,
            ]);
            return Option.some<ManuscriptStreamEvent>({
              ...event,
              annotation: annotation ?? event.annotation,
            });
          }
          const listed = yield* annotations.list({
            projectId: input.projectId,
            ...(document !== undefined ? { document } : {}),
          });
          return Option.some<ManuscriptStreamEvent>({
            ...event,
            annotations: yield* placeAnnotations(input.projectId, artifact, listed.annotations),
            groupInstructions: listed.groupInstructions,
          });
        });
        const liveWithResync = live.pipe(
          Stream.flatMap((event): Stream.Stream<ManuscriptStreamEvent, PapilotRpcError> => {
            if (event.type === "resync") {
              return Stream.unwrap(
                getSnapshot(input).pipe(
                  Effect.map((fresh) => {
                    minSequence = Math.max(minSequence, fresh.sequence);
                    return Stream.fromArray<ManuscriptStreamEvent>([
                      event,
                      { type: "snapshot", sequence: fresh.sequence, snapshot: fresh },
                    ]);
                  }),
                ),
              );
            }
            if (event.sequence <= minSequence || isOtherCheckout(event, workspace)) {
              return Stream.empty;
            }
            return Stream.unwrap(
              placeForSubscriber(event).pipe(
                Effect.map((placed) =>
                  Option.isSome(placed) ? Stream.make(placed.value) : Stream.empty,
                ),
              ),
            );
          }),
        );
        return Stream.concat(Stream.make(initial), liveWithResync);
      }),
    );

  const getProblems = Effect.fn("ManuscriptService.getProblems")(function* (
    input: ManuscriptGetInput,
  ) {
    yield* requireProject(input.projectId);
    const workspace = yield* resolveWorkspace(input.projectId, input.threadId);
    const row = yield* readBuildRow(input.projectId, workspace, input.document);
    if (!row) return { status: "idle", problems: [], log: false } satisfies ManuscriptProblems;
    return {
      status: toBuildStatus(row.status),
      key: row.build_key,
      ...(row.failure_id !== null ? { failureId: row.failure_id } : {}),
      problems: parseJsonArray<BuildProblem>(row.problems_json),
      log: Boolean(row.log_path && NodeFS.existsSync(row.log_path)),
    } satisfies ManuscriptProblems;
  });

  const getLog = Effect.fn("ManuscriptService.getLog")(function* (input: ManuscriptLogInput) {
    const project = yield* requireProject(input.projectId);
    const workspace = yield* resolveWorkspace(input.projectId, input.threadId);
    const row = yield* readBuildRow(input.projectId, workspace, input.document);
    if (!row?.log_path || !NodeFS.existsSync(row.log_path)) {
      return {
        ...(row?.build_key ? { key: row.build_key } : {}),
        log: "",
      } satisfies ManuscriptLogResult;
    }
    const { buffer, truncated } = yield* Effect.promise(() =>
      readBoundedFile(row.log_path!, MAX_LOG_BYTES),
    );
    const raw = buffer.toString("latin1");
    const text = truncated ? `[log truncated to last ${MAX_LOG_BYTES} bytes]\n${raw}` : raw;
    return {
      key: row.build_key,
      log: scrubLog(text, workspace || project.workspaceRoot),
    } satisfies ManuscriptLogResult;
  });

  const listDocuments = Effect.fn("ManuscriptService.listDocuments")(function* (
    projectId: ProjectId,
  ) {
    const project = yield* requireProject(projectId);
    const paper = yield* getPaper(projectId);
    const files = yield* Effect.sync(() =>
      listRepositoryDocuments(project.workspaceRoot, paper?.main ?? null),
    );
    return { document: paper?.main ?? null, files } satisfies RepositoryFiles;
  });

  const chooseDocument = Effect.fn("ManuscriptService.chooseDocument")(function* (
    input: ManuscriptChooseDocumentInput,
  ) {
    const paper = yield* configurePaper({ projectId: input.projectId, main: input.document });
    const outline = yield* getOutline({ projectId: input.projectId, document: paper.main });
    yield* events.publish(input.projectId, { type: "outline_updated", outline });
    return paper;
  });

  const resolveBuildArtifact = Effect.fn("ManuscriptService.resolveBuildArtifact")(function* (
    projectId: ProjectId,
    buildKey: string,
  ) {
    // Never serve artifacts for a deleted or unknown project.
    const project = yield* host.getProject(projectId);
    if (Option.isNone(project)) return null;

    const row = yield* resolveBuildRowByKey(projectId, buildKey);
    if (!row?.pdf_path || !NodeFS.existsSync(row.pdf_path)) return null;
    return {
      projectId,
      buildKey: row.build_key,
      root: row.workspace || project.value.workspaceRoot,
      document: row.document,
      pdfPath: row.pdf_path,
      synctexPath:
        row.synctex_path && NodeFS.existsSync(row.synctex_path) ? row.synctex_path : null,
      logPath: row.log_path && NodeFS.existsSync(row.log_path) ? row.log_path : null,
      pages: parseJsonArray<PageDimensions>(row.pages_json),
    } satisfies ResolvedBuildArtifact;
  });

  const withSynctexIndex = <A>(
    root: string,
    artifact: ResolvedBuildArtifact,
    fn: (index: SynctexIndex, cwd: string) => A,
  ) =>
    Effect.sync(() => {
      const dir = NodePath.posix.dirname(artifact.document);
      const cwd = dir === "." ? root : NodePath.join(root, dir);
      const index = new SynctexIndex(artifact.pdfPath, { root, cwd });
      try {
        return fn(index, cwd);
      } finally {
        index.close();
      }
    });

  const synctexForward = Effect.fn("ManuscriptService.synctexForward")(function* (
    input: SynctexForwardInput,
  ) {
    if (!Number.isSafeInteger(input.line) || input.line < 1 || input.line > MAX_SYNCTEX_LINE) {
      return yield* rpcError(
        "invalid_input",
        `Line number must be an integer between 1 and ${MAX_SYNCTEX_LINE}.`,
      );
    }
    if (
      input.endLine !== undefined &&
      (!Number.isSafeInteger(input.endLine) ||
        input.endLine < 1 ||
        input.endLine > MAX_SYNCTEX_LINE)
    ) {
      return yield* rpcError(
        "invalid_input",
        `End line number must be an integer between 1 and ${MAX_SYNCTEX_LINE}.`,
      );
    }

    yield* requireProject(input.projectId);
    const artifact = yield* resolveBuildArtifact(input.projectId, input.buildKey ?? "latest");
    if (!artifact) {
      return yield* rpcError(
        "not_found",
        "No compiled PDF is available for SyncTeX forward lookup.",
      );
    }
    const resolvedFile = resolveCanonicalFileInside(artifact.root, input.file);
    if (!resolvedFile) {
      return yield* rpcError(
        "invalid_input",
        `File '${input.file}' is missing or outside the project workspace.`,
      );
    }
    const rawEnd = input.endLine !== undefined ? Math.max(input.line, input.endLine) : input.line;
    const boxes = yield* withSynctexIndex(artifact.root, artifact, (index) =>
      boxesForLines(index, resolvedFile.realPath, input.line, rawEnd),
    );

    return {
      buildKey: artifact.buildKey,
      boxes,
      place: boxesToPlace(boxes, artifact.pages, input.nearPage),
    } satisfies SynctexForwardResult;
  });

  const synctexInverse = Effect.fn("ManuscriptService.synctexInverse")(function* (
    input: SynctexInverseInput,
  ) {
    yield* requireProject(input.projectId);
    const artifact = yield* resolveBuildArtifact(input.projectId, input.buildKey ?? "latest");
    if (!artifact) {
      return yield* rpcError(
        "not_found",
        "No compiled PDF is available for SyncTeX inverse lookup.",
      );
    }
    if (!Number.isInteger(input.page) || input.page < 0) {
      return yield* rpcError("invalid_input", "Page index must be a non-negative integer.");
    }
    const dims = artifact.pages[input.page];
    const xPt = input.normalized && dims ? input.x * dims[0] : input.x;
    const yPt = input.normalized && dims ? input.y * dims[1] : input.y;

    const hits = yield* withSynctexIndex(artifact.root, artifact, (index, cwd) => {
      const mapped: Array<{ file: string; line: number }> = [];
      for (const hit of index.edit(input.page + 1, xPt, yPt)) {
        const canonical = canonicalInside(artifact.root, resolveSynctexInput(hit.input, cwd));
        if (!canonical) continue;
        if (!mapped.some((e) => e.file === canonical.relative && e.line === hit.line)) {
          mapped.push({ file: canonical.relative, line: hit.line });
        }
      }
      return mapped;
    });

    const firstHit = hits[0];
    if (!firstHit) {
      return {
        buildKey: artifact.buildKey,
        hits: [],
        primary: null,
      } satisfies SynctexInverseResult;
    }

    const resolvedHit = resolveCanonicalFileInside(artifact.root, firstHit.file);
    const sourceLines = resolvedHit
      ? NodeFS.readFileSync(resolvedHit.realPath, "utf8").split(/\r?\n/u)
      : [];
    const excerpt = sourceLines[firstHit.line - 1]?.trimEnd();

    return {
      buildKey: artifact.buildKey,
      hits,
      primary: {
        file: firstHit.file,
        lines: [firstHit.line, firstHit.line],
        ...(excerpt !== undefined ? { excerpt } : {}),
      },
    } satisfies SynctexInverseResult;
  });

  /** The source lines SyncTeX finds under a mark on a build's page, with that file's text. */
  /**
   * The source lines under a mark. SyncTeX names where text was typeset, which for boxed text (an
   * abstract set by \maketitle, say) is not where it is written; then the one place among the
   * build's own source files that holds the marked quote wins.
   */
  const linesUnder = Effect.fn("ManuscriptService.linesUnder")(function* (
    projectId: ProjectId,
    artifact: ResolvedBuildArtifact,
    page: number,
    rect: NormalizedRect,
    quote: string | undefined,
  ) {
    const typeset = yield* synctexLinesUnder(projectId, artifact, page, rect);
    if (!quote) return typeset;
    const holds = (text: string, [start, end]: readonly [number, number]) =>
      quoteSpans(linesOf(text), quote).some(([from, to]) => from <= end && to >= start);
    if (typeset && holds(typeset.text, typeset.lines)) return typeset;
    const inputs = yield* withSynctexIndex(artifact.root, artifact, (index) => index.inputs());
    const written: Array<NonNullable<typeof typeset>> = [];
    for (const input of inputs) {
      const inside = /\.tex$/i.test(input) ? canonicalInside(artifact.root, input) : null;
      if (!inside) continue;
      const text = yield* Effect.promise(() =>
        NodeFS.promises.readFile(inside.realPath, "utf8").catch(() => null),
      );
      if (text === null) continue;
      for (const lines of quoteSpans(linesOf(text), quote)) {
        written.push({ file: inside.relative, realPath: inside.realPath, lines, text });
      }
    }
    return written.length === 1 ? written[0]! : typeset;
  });

  const synctexLinesUnder = Effect.fn("ManuscriptService.synctexLinesUnder")(function* (
    projectId: ProjectId,
    artifact: ResolvedBuildArtifact,
    page: number,
    [x0, y0, x1, y1]: NormalizedRect,
  ) {
    const probes: ReadonlyArray<readonly [number, number]> = [
      [(x0 + x1) / 2, (y0 + y1) / 2],
      [x0, (y0 + y1) / 2],
      [x1, (y0 + y1) / 2],
    ];
    const lineHits = new Map<string, number[]>();
    for (const [x, y] of probes) {
      const inverse = yield* synctexInverse({
        projectId,
        buildKey: artifact.buildKey,
        page,
        x,
        y,
        normalized: true,
      });
      const first = inverse.hits[0];
      if (!first) continue;
      const list = lineHits.get(first.file) ?? [];
      list.push(first.line);
      lineHits.set(first.file, list);
    }

    const best = [...lineHits.entries()].sort((a, b) => b[1].length - a[1].length)[0];
    if (!best) return null;
    const [file, hitLines] = best;
    const resolved = resolveCanonicalFileInside(artifact.root, file);
    if (!resolved) return null;
    const text = yield* Effect.promise(() => NodeFS.promises.readFile(resolved.realPath, "utf8"));
    const lines: [number, number] = [Math.min(...hitLines), Math.max(...hitLines)];
    if (lines[0] < 1 || lines[1] > linesOf(text).length) return null;
    return { file: resolved.relative, realPath: resolved.realPath, lines, text };
  });

  const captureAnchor = Effect.fn("ManuscriptService.captureAnchor")(function* (
    input: AnchorCaptureInput,
  ) {
    if (!Number.isSafeInteger(input.page) || input.page < 0 || input.page > MAX_SYNCTEX_PAGE) {
      return yield* rpcError(
        "invalid_input",
        `Anchor page must be an integer between 0 and ${MAX_SYNCTEX_PAGE}.`,
      );
    }
    yield* requireProject(input.projectId);
    const artifact = yield* resolveBuildArtifact(input.projectId, input.buildKey ?? "latest");
    if (!artifact) return { source: null } satisfies AnchorCaptureResult;
    const under = yield* linesUnder(input.projectId, artifact, input.page, input.rect, input.quote);
    if (!under) return { source: null } satisfies AnchorCaptureResult;
    const revision = computeRevision(under.text);
    yield* annotations.saveAnchorSource(input.projectId, revision, under.text);
    const quote = (input.quote ?? "").replace(/‸/g, "").replace(/\s+/g, " ").trim();
    return {
      source: {
        file: under.file,
        revision,
        lines: under.lines,
        ...(quote ? { quote } : {}),
      },
    } satisfies AnchorCaptureResult;
  });

  const resolveAnchors = Effect.fn("ManuscriptService.resolveAnchors")(function* (
    input: AnchorResolveInput,
  ) {
    for (const request of input.anchors) {
      if (
        !Number.isSafeInteger(request.near) ||
        request.near < 0 ||
        request.near > MAX_SYNCTEX_PAGE
      ) {
        return yield* rpcError(
          "invalid_input",
          `Anchor near page must be an integer between 0 and ${MAX_SYNCTEX_PAGE}.`,
        );
      }
      const [startLine, endLine] = request.source.lines;
      if (
        !Number.isSafeInteger(startLine) ||
        !Number.isSafeInteger(endLine) ||
        startLine < 1 ||
        endLine < 1 ||
        startLine > MAX_SYNCTEX_LINE ||
        endLine > MAX_SYNCTEX_LINE
      ) {
        return yield* rpcError(
          "invalid_input",
          `Anchor source lines must be integers between 1 and ${MAX_SYNCTEX_LINE}.`,
        );
      }
    }
    yield* requireProject(input.projectId);
    const artifact = yield* resolveBuildArtifact(input.projectId, input.buildKey ?? "latest");
    if (!artifact) {
      return {
        anchors: input.anchors.map((item): AnchorResolveItem => ({ id: item.id, place: null })),
      } satisfies AnchorResolveResult;
    }

    const comparisons = new Map<
      string,
      { before: string[]; after: string[]; ops: ReturnType<typeof opcodesWithin> } | null
    >();
    const results: AnchorResolveItem[] = [];

    for (const request of input.anchors) {
      const { source } = request;
      const cacheKey = toJsonString([source.file, source.revision]);
      if (!comparisons.has(cacheKey)) {
        const original = yield* annotations.getAnchorSource(input.projectId, source.revision);
        const resolved = resolveCanonicalFileInside(artifact.root, source.file);
        const current = resolved
          ? yield* Effect.promise(() =>
              NodeFS.promises.readFile(resolved.realPath, "utf8").catch(() => null),
            )
          : null;
        if (original !== null && current !== null) {
          const before = linesOf(original);
          const after = linesOf(current);
          comparisons.set(cacheKey, { before, after, ops: opcodesWithin(before, after, 1000) });
        } else {
          comparisons.set(cacheKey, null);
        }
      }

      const comparison = comparisons.get(cacheKey);
      const followed =
        comparison && source.lines[1] <= comparison.before.length
          ? followAnchor(comparison.before, comparison.after, source.lines, comparison.ops)
          : null;

      if (!followed) {
        results.push({ id: request.id, place: null });
        continue;
      }

      const forward = yield* synctexForward({
        projectId: input.projectId,
        buildKey: artifact.buildKey,
        file: source.file,
        line: followed[0],
        endLine: followed[1],
        nearPage: request.near,
      });

      let place = forward.place;
      if (place) {
        const centerX = (place.rect[0] + place.rect[2]) / 2;
        const centerY = (place.rect[1] + place.rect[3]) / 2;
        const check = yield* synctexInverse({
          projectId: input.projectId,
          buildKey: artifact.buildKey,
          page: place.page,
          x: centerX,
          y: centerY,
          normalized: true,
        });
        const primary = check.primary;
        if (
          !primary ||
          primary.file !== source.file ||
          primary.lines[1] < followed[0] - 2 ||
          primary.lines[0] > followed[1] + 2
        ) {
          place = null;
        }
      }
      results.push({ id: request.id, place });
    }

    return { anchors: results } satisfies AnchorResolveResult;
  });

  /**
   * Creates a note on a build, recording the source lines under it, that file's revision and
   * where those lines sat on the page, so later builds can move the note with its text.
   */
  const createAnnotation = Effect.fn("ManuscriptService.createAnnotation")(function* (
    input: AnnotationCreateInput,
  ) {
    const project = yield* requireProject(input.projectId);
    const artifact = input.key ? yield* resolveBuildArtifact(input.projectId, input.key) : null;
    const document = input.document ?? artifact?.document;
    if (
      document !== undefined &&
      !resolveCanonicalFileInside(artifact?.root ?? project.workspaceRoot, document)
    ) {
      return yield* rpcError(
        "invalid_input",
        `Document '${document}' is missing or outside the checkout this build came from.`,
      );
    }
    const validPage =
      Number.isSafeInteger(input.page) && input.page >= 0 && input.page <= MAX_SYNCTEX_PAGE;
    const under =
      artifact && validPage
        ? yield* linesUnder(input.projectId, artifact, input.page, input.rect, input.quote)
        : null;
    let source: AnnotationSource | null = input.source ?? null;
    if (artifact && under) {
      const revision = computeRevision(under.text);
      yield* annotations.saveAnchorSource(input.projectId, revision, under.text);
      const place = yield* withSynctexIndex(artifact.root, artifact, (index) =>
        boxesToPlace(
          boxesForLines(index, under.realPath, under.lines[0], under.lines[1]),
          artifact.pages,
          input.page,
        ),
      );
      source = {
        file: under.file,
        lines: under.lines,
        excerpt: sourceExcerptFromText(under.text, under.lines),
        revision,
        ...(place ? { place } : {}),
      };
    }
    return yield* annotations.create({
      ...input,
      ...(document !== undefined ? { document } : {}),
      source,
    });
  });

  /**
   * Moves notes made on older builds onto `artifact`: their lines are followed through the source
   * edits since, or found again by quote, then SyncTeX gives the new spot. A note whose text can't
   * be found is marked detached rather than left pointing at the wrong place.
   */
  const placeAnnotations = Effect.fn("ManuscriptService.placeAnnotations")(function* (
    projectId: ProjectId,
    artifact: ResolvedBuildArtifact | null,
    list: ReadonlyArray<Annotation>,
  ) {
    // Without SyncTeX nothing can be placed or checked, so notes stay as they were.
    if (!artifact?.synctexPath) return list;
    const moving = list.filter(
      (note) =>
        note.source?.revision !== undefined &&
        note.key !== artifact.buildKey &&
        note.deletedAt === undefined,
    );
    if (moving.length === 0) return list;

    const currents = new Map<string, { realPath: string; text: string; lines: string[] } | null>();
    const originals = new Map<string, string[] | null>();
    for (const note of moving) {
      const { file, revision } = note.source!;
      if (!currents.has(file)) {
        const resolved = resolveCanonicalFileInside(artifact.root, file);
        const text = resolved
          ? yield* Effect.promise(() =>
              NodeFS.promises.readFile(resolved.realPath, "utf8").catch(() => null),
            )
          : null;
        currents.set(
          file,
          resolved && text !== null
            ? { realPath: resolved.realPath, text, lines: linesOf(text) }
            : null,
        );
      }
      if (!originals.has(revision!)) {
        const original = yield* annotations.getAnchorSource(projectId, revision!);
        originals.set(revision!, original === null ? null : linesOf(original));
      }
    }

    const placed = yield* withSynctexIndex(artifact.root, artifact, (index, cwd) => {
      const built = new Set(index.inputs());
      const diffs = new Map<string, LineOp[] | null>();
      const result = new Map<string, Annotation>();
      for (const note of moving) {
        const source = note.source!;
        const before = originals.get(source.revision!);
        // Without the text the note was made on there is nothing to follow; leave it be.
        if (!before) continue;
        const current = currents.get(source.file);
        let lines: [number, number] | null = null;
        if (current) {
          const diffKey = toJsonString([source.file, source.revision]);
          if (!diffs.has(diffKey)) diffs.set(diffKey, opcodesWithin(before, current.lines, 1000));
          const followed =
            source.lines[1] <= before.length
              ? followAnchor(before, current.lines, source.lines, diffs.get(diffKey) ?? null)
              : null;
          // An in-place rewrite follows too; the quote decides whether it's still the same text.
          lines =
            (followed && quoteSurvives(before, source.lines, current.lines, followed, note.quote)
              ? followed
              : null) ?? findQuoteLines(current.lines, note.quote, source.lines);
        }
        const place =
          current && lines
            ? boxesToPlace(
                boxesForLines(index, current.realPath, lines[0], lines[1]),
                artifact.pages,
                note.page,
              )
            : null;
        if (!current || !lines) {
          result.set(note.id, { ...note, detached: true });
          continue;
        }
        if (!place || !landsOn(index, cwd, artifact, place, source.file, lines)) {
          // Boxed text (an abstract set by \maketitle, say) is typeset away from where it's
          // written, so SyncTeX can't draw it; while the build still reads it, it stays as marked.
          result.set(
            note.id,
            built.has(current.realPath)
              ? {
                  ...note,
                  source: { ...source, lines, excerpt: sourceExcerptFromText(current.text, lines) },
                }
              : { ...note, detached: true },
          );
          continue;
        }
        const from = source.place;
        const dx = from ? place.rect[0] - from.rect[0] : 0;
        const dy = from ? place.rect[1] - from.rect[1] : 0;
        const shift = ([x0, y0, x1, y1]: NormalizedRect): NormalizedRect => [
          clamp01(x0 + dx),
          clamp01(y0 + dy),
          clamp01(x1 + dx),
          clamp01(y1 + dy),
        ];
        const { rects: _rects, ...rest } = note;
        result.set(note.id, {
          ...rest,
          page: place.page,
          rect: from ? shift(note.rect) : place.rect,
          ...(from && note.rects ? { rects: note.rects.map(shift) } : {}),
          source: {
            ...source,
            lines,
            excerpt: sourceExcerptFromText(current.text, lines),
          },
        });
      }
      return result;
    });
    return list.map((note) => placed.get(note.id) ?? note);
  });

  /** The build a checkout's notes are drawn on: its latest PDF for the document. */
  const placementBuild = Effect.fn("ManuscriptService.placementBuild")(function* (
    projectId: ProjectId,
    workspace: string,
    document: string | undefined,
  ) {
    const row = yield* readBuildRow(projectId, workspace, document);
    return row?.pdf_path ? yield* resolveBuildArtifact(projectId, row.build_key) : null;
  });

  return ManuscriptService.of({
    getPaper,
    listPapers,
    configurePaper,
    detectPaper,
    ensurePaperForProject,
    deletePaperForProject,
    reconcileOrphanedProjects,
    getSnapshot,
    subscribe,
    compile,
    cancelCompile,
    getProblems,
    getLog,
    listDocuments,
    chooseDocument,
    getOutline,
    synctexForward,
    synctexInverse,
    captureAnchor,
    resolveAnchors,
    resolveBuildArtifact,
    createAnnotation,
  });
});

export const makeLayer = (options: ManuscriptServiceOptions = {}) =>
  Layer.effect(ManuscriptService, makeManuscriptServiceWith(options));

export const layer = makeLayer();
