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
  type BuildProblem,
  type BuildProblemCounts,
  type BuildProgress,
  type LatexCompiler,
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
  followAnchor,
  linesOf,
  opcodesWithin,
  sourceExcerptFromText,
} from "@papilot/latex/anchors";
import {
  BuildCancelledError,
  BuildError,
  compileLatex,
  MAX_LOG_BYTES,
  readBoundedFile,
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
import type { ProjectId } from "@t3tools/contracts";
import * as ServerExtensions from "@t3tools/shared/serverExtensions";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { PapilotSqlite } from "../persistence/PapilotSqlite.ts";
import { AnnotationService } from "./AnnotationService.ts";
import { ManuscriptEvents } from "./ManuscriptEvents.ts";
import { PapilotSettingsService } from "./PapilotSettingsService.ts";

export const MAX_RETAINED_BUILD_DIRS_PER_PROJECT = 2;
const PROGRESS_COALESCE_MS = 100;

export interface ManuscriptServiceOptions {
  readonly compileRunner?: (options: CompileOptions) => Promise<CompileResult>;
  readonly maxRetainedBuildDirs?: number;
  readonly progressCoalesceMs?: number;
  readonly removeDir?: (targetDir: string) => Promise<void>;
}

interface PaperProjectRow {
  readonly project_id: string;
  readonly main: string;
  readonly engine: string;
  readonly compiler: string;
  readonly source_dir: string;
  readonly halt_on_error: number;
  readonly latexmkrc: string | null;
  readonly latexmkrc_disabled: number;
  readonly created_at: number;
  readonly updated_at: number;
}

interface ManuscriptBuildRow {
  readonly project_id: string;
  readonly document: string;
  readonly build_key: string;
  readonly status: string;
  readonly tree_hash: string | null;
  readonly config_hash: string | null;
  readonly deps_json: string | null;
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

interface DependencyDigest {
  readonly path: string;
  readonly sha256: string;
}

export interface ResolvedBuildArtifact {
  readonly projectId: ProjectId;
  readonly buildKey: string;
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

function toLatexCompiler(value: string): LatexCompiler {
  return value === "phitex" ? "phitex" : "latexmk";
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
    compiler: toLatexCompiler(row.compiler),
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
): ManuscriptBuild {
  if (!row) {
    return {
      status: activeProgress ? "building" : "idle",
      current: false,
      ...(activeProgress ? { progress: activeProgress } : {}),
    };
  }
  const pages = parseJsonArray<PageDimensions>(row.pages_json);
  const problems = parseJsonArray<BuildProblem>(row.problems_json);
  const status = activeProgress ? "building" : toBuildStatus(row.status);
  const hasPdf = Boolean(row.pdf_path && NodeFS.existsSync(row.pdf_path));
  const hasSynctex = Boolean(row.synctex_path && NodeFS.existsSync(row.synctex_path));
  const staleBuild = row.deps_json === "[]";
  return {
    status,
    key: row.build_key,
    ...(pages.length > 0 ? { pages } : {}),
    ...(row.built_at !== null ? { builtAt: row.built_at } : {}),
    ...(row.error !== null ? { error: row.error } : {}),
    ...(row.failure_id !== null ? { failureId: row.failure_id } : {}),
    current: status === "ready" && hasPdf && !staleBuild,
    ...(row.tree_hash !== null ? { tree: row.tree_hash } : {}),
    problems: countProblems(problems),
    ...(activeProgress ? { progress: activeProgress } : {}),
    document: row.document,
    ...(hasPdf ? { pdfUrl: buildPdfRouteUrl(row.project_id, row.build_key) } : {}),
    ...(hasSynctex ? { synctexUrl: buildSynctexRouteUrl(row.project_id, row.build_key) } : {}),
  };
}

function safeSegment(value: string): string {
  return NodeCrypto.createHash("sha256").update(value).digest("hex").slice(0, 24);
}

function hashFileSha256(realPath: string): string | null {
  try {
    return NodeCrypto.createHash("sha256").update(NodeFS.readFileSync(realPath)).digest("hex");
  } catch {
    return null;
  }
}

function computeCompilerConfigHash(
  paper: PaperProject,
  workspaceRoot: string,
  allowShellEscape: boolean,
): string {
  let rcHash: string | null = null;
  if (paper.latexmkrc) {
    const resolvedRc = resolveCanonicalFileInside(workspaceRoot, paper.latexmkrc);
    rcHash = resolvedRc ? hashFileSha256(resolvedRc.realPath) : "invalid";
  }
  return NodeCrypto.createHash("sha256")
    .update(
      toJsonString([
        paper.main,
        paper.engine,
        paper.compiler,
        paper.sourceDir,
        paper.haltOnError,
        paper.latexmkrc,
        rcHash,
        allowShellEscape,
      ]),
    )
    .digest("hex")
    .slice(0, 24);
}

interface DependencyManifestBuild {
  readonly manifest: DependencyDigest[];
  readonly missingOrUnreadable: string[];
}

function buildDependencyManifest(
  workspaceRoot: string,
  files: ReadonlyArray<string>,
): DependencyManifestBuild {
  const unique = [...new Set(files)].sort();
  const manifest: DependencyDigest[] = [];
  const missingOrUnreadable: string[] = [];
  for (const relative of unique) {
    let clean: string;
    try {
      clean = cleanRelativePath(relative);
    } catch {
      missingOrUnreadable.push(relative);
      continue;
    }
    if (!clean) {
      missingOrUnreadable.push(relative);
      continue;
    }
    // Follow in-workspace symlinks and reject dangling links, missing targets, or workspace escapes.
    const resolved = resolveCanonicalFileInside(workspaceRoot, clean);
    if (!resolved) {
      missingOrUnreadable.push(clean);
      continue;
    }
    const sha256 = hashFileSha256(resolved.realPath);
    if (sha256 === null) {
      missingOrUnreadable.push(clean);
      continue;
    }
    manifest.push({ path: clean, sha256 });
  }
  return { manifest, missingOrUnreadable };
}

function isFileModifiedAfter(filePath: string, wallMs: number): boolean {
  try {
    // Truncate sub-millisecond filesystem mtime precision to match integer Date/Clock ms.
    return Math.floor(NodeFS.statSync(filePath).mtimeMs) > wallMs;
  } catch {
    return true;
  }
}

function hashDependencyManifest(manifest: ReadonlyArray<DependencyDigest>): string {
  const hash = NodeCrypto.createHash("sha256");
  for (const entry of manifest) {
    hash.update(entry.path);
    hash.update("\0");
    hash.update(entry.sha256);
    hash.update("\0");
  }
  return hash.digest("hex").slice(0, 16);
}

function isDependencyManifestFresh(
  workspaceRoot: string,
  rawDepsJson: string | null,
  requiredFiles: ReadonlyArray<string>,
): boolean {
  const manifest = parseJsonArray<DependencyDigest>(rawDepsJson);
  if (manifest.length === 0) return false;
  const recorded = new Map<string, string>();
  for (const entry of manifest) {
    if (typeof entry?.path !== "string" || typeof entry?.sha256 !== "string") {
      return false;
    }
    recorded.set(entry.path, entry.sha256);
  }
  for (const required of requiredFiles) {
    let cleanRequired: string;
    try {
      cleanRequired = cleanRelativePath(required);
    } catch {
      return false;
    }
    const resolved = resolveCanonicalFileInside(workspaceRoot, required);
    if (!resolved || (!recorded.has(cleanRequired) && !recorded.has(resolved.relative))) {
      return false;
    }
  }
  for (const [relative, expectedSha] of recorded) {
    const resolved = resolveCanonicalFileInside(workspaceRoot, relative);
    if (!resolved) return false;
    const actualSha = hashFileSha256(resolved.realPath);
    if (actualSha === null || actualSha !== expectedSha) {
      return false;
    }
  }
  return true;
}

function computeFreshBuildKey(paper: PaperProject, configHash: string, treeHash: string): string {
  return NodeCrypto.createHash("sha256")
    .update(toJsonString([paper.main, configHash, treeHash, nextId()]))
    .digest("hex")
    .slice(0, 16);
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

function outlineSourceFiles(outline: OutlineResult, main: string): string[] {
  const files = new Set<string>([main]);
  for (const node of outline.nodes) {
    files.add(node.file);
    for (const file of node.files) files.add(file);
  }
  return [...files].sort();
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
  const maxRetainedBuildDirs = Math.max(
    1,
    options.maxRetainedBuildDirs ?? MAX_RETAINED_BUILD_DIRS_PER_PROJECT,
  );
  const progressCoalesceMs = Math.max(0, options.progressCoalesceMs ?? PROGRESS_COALESCE_MS);
  const removeDirImpl =
    options.removeDir ??
    ((targetDir: string) => NodeFS.promises.rm(targetDir, { recursive: true, force: true }));

  const sql = yield* PapilotSqlite;
  const host = yield* ServerExtensions.ServerExtensionHost;
  const annotations = yield* AnnotationService;
  const settings = yield* PapilotSettingsService;
  const events = yield* ManuscriptEvents;
  const clock = yield* Clock.Clock;
  const serviceScope = yield* Effect.scope;

  interface CompileJob {
    readonly id: number;
    readonly project: ServerExtensions.ServerExtensionProject;
    readonly paper: PaperProject;
    readonly force: boolean;
    readonly reply: Deferred.Deferred<ManuscriptBuild, PapilotRpcError>;
    readonly settled: Deferred.Deferred<void>;
    cancelled: boolean;
  }

  interface ProjectCompileActor {
    readonly projectId: ProjectId;
    running: {
      readonly job: CompileJob;
      readonly controller: AbortController;
      progress: BuildProgress | null;
    } | null;
    pending: CompileJob | null;
    buildingPublished: boolean;
    readonly wake: Queue.Queue<void>;
    closed: boolean;
    readonly exited: Deferred.Deferred<void>;
  }

  const projectActors = new Map<ProjectId, ProjectCompileActor>();
  const inFlightBuildKeys = new Set<string>();
  let nextJobId = 0;

  const activeProgressForProject = (
    projectId: ProjectId,
    document?: string,
  ): BuildProgress | undefined => {
    const running = projectActors.get(projectId)?.running;
    if (!running || !running.progress) return undefined;
    if (document !== undefined && running.job.paper.main !== document) return undefined;
    return running.progress;
  };

  const removeDirectoryWithRetry = Effect.fn("ManuscriptService.removeDirectoryWithRetry")(
    function* (targetDir: string) {
      let lastError: PapilotRpcError | null = null;
      for (let attempt = 0; attempt < 3; attempt++) {
        const res = yield* Effect.tryPromise({
          try: () => removeDirImpl(targetDir),
          catch: (error) =>
            new PapilotRpcError({
              code: "internal_error",
              message: `Failed to remove build directory '${targetDir}': ${error instanceof Error ? error.message : String(error)}`,
            }),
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
        lastError ??
        new PapilotRpcError({
          code: "internal_error",
          message: `Failed to remove build directory '${targetDir}'.`,
        })
      );
    },
  );

  yield* Effect.addFinalizer(() =>
    Effect.gen(function* () {
      for (const actor of projectActors.values()) {
        actor.closed = true;
        actor.buildingPublished = false;
        if (actor.pending) {
          const pending = actor.pending;
          actor.pending = null;
          pending.cancelled = true;
          yield* Deferred.fail(
            pending.reply,
            new PapilotRpcError({
              code: "conflict",
              message: "Compilation was cancelled.",
            }),
          ).pipe(Effect.ignore);
          yield* Deferred.succeed(pending.settled, undefined).pipe(Effect.ignore);
        }
        if (actor.running) {
          actor.running.job.cancelled = true;
          actor.running.controller.abort();
        }
        Queue.offerUnsafe(actor.wake, undefined);
      }
      projectActors.clear();
      inFlightBuildKeys.clear();
    }),
  );

  const isPapilotRpcError = Schema.is(PapilotRpcError);
  const mapSqlError = (operation: string) => (error: unknown) =>
    isPapilotRpcError(error)
      ? error
      : new PapilotRpcError({
          code: "internal_error",
          message: `Failed to ${operation}: ${error instanceof Error ? error.message : String(error)}`,
        });

  const requireProject = Effect.fn("ManuscriptService.requireProject")(function* (
    projectId: ProjectId,
  ) {
    const project = yield* host.getProject(projectId);
    if (Option.isNone(project)) {
      return yield* new PapilotRpcError({
        code: "not_found",
        message: `Project '${projectId}' was not found.`,
      });
    }
    return project.value;
  });

  const getPaperRow = Effect.fn("ManuscriptService.getPaperRow")(function* (projectId: ProjectId) {
    const rows = yield* sql<PaperProjectRow>`
        SELECT project_id, main, engine, compiler, source_dir, halt_on_error, latexmkrc, latexmkrc_disabled, created_at, updated_at
        FROM paper_projects
        WHERE project_id = ${projectId}
      `.pipe(Effect.mapError(mapSqlError("load paper project")));
    return rows[0] ?? null;
  });

  const getPaper = Effect.fn("ManuscriptService.getPaper")(function* (projectId: ProjectId) {
    const row = yield* getPaperRow(projectId);
    return row ? rowToPaper(row) : null;
  });

  const listPapers = Effect.fn("ManuscriptService.listPapers")(function* () {
    const rows = yield* sql<PaperProjectRow>`
        SELECT project_id, main, engine, compiler, source_dir, halt_on_error, latexmkrc, latexmkrc_disabled, created_at, updated_at
        FROM paper_projects
        ORDER BY updated_at DESC, project_id ASC
      `.pipe(Effect.mapError(mapSqlError("list paper projects")));
    return rows.map(rowToPaper);
  });

  const upsertPaper = Effect.fn("ManuscriptService.upsertPaper")(function* (
    paper: PaperProject,
    latexmkrcDisabled: boolean,
  ) {
    yield* sql`
        INSERT INTO paper_projects (
          project_id, main, engine, compiler, source_dir, halt_on_error, latexmkrc, latexmkrc_disabled, created_at, updated_at
        )
        VALUES (
          ${paper.projectId},
          ${paper.main},
          ${paper.engine},
          ${paper.compiler},
          ${paper.sourceDir},
          ${paper.haltOnError ? 1 : 0},
          ${paper.latexmkrc},
          ${latexmkrcDisabled ? 1 : 0},
          ${paper.createdAt},
          ${paper.updatedAt}
        )
        ON CONFLICT(project_id) DO UPDATE SET
          main = excluded.main,
          engine = excluded.engine,
          compiler = excluded.compiler,
          source_dir = excluded.source_dir,
          halt_on_error = excluded.halt_on_error,
          latexmkrc = excluded.latexmkrc,
          latexmkrc_disabled = excluded.latexmkrc_disabled,
          updated_at = excluded.updated_at
      `.pipe(Effect.mapError(mapSqlError("save paper project")));
    return paper;
  });

  const ensurePaperForProject = Effect.fn("ManuscriptService.ensurePaperForProject")(function* (
    project: ServerExtensions.ServerExtensionProject,
  ) {
    const existing = yield* getPaper(project.projectId);
    if (existing) return existing;
    const inspected = yield* Effect.sync(() => inspectPaper(project.workspaceRoot));
    if (!inspected.main) return null;
    const compiler = yield* settings.getCompiler();
    const now = yield* Clock.currentTimeMillis;
    const paper = yield* upsertPaper(
      {
        projectId: project.projectId,
        main: inspected.main,
        engine: inspected.engine,
        compiler,
        sourceDir: inspected.sourceDir,
        haltOnError: false,
        latexmkrc: inspected.latexmkrc,
        createdAt: now,
        updatedAt: now,
      },
      false,
    );
    yield* events.publish(project.projectId, { type: "paper_updated", paper });
    return paper;
  });

  const configurePaper = Effect.fn("ManuscriptService.configurePaper")(function* (
    input: PaperProjectConfigureInput,
  ) {
    const project = yield* requireProject(input.projectId);
    const inspected = yield* Effect.sync(() => inspectPaper(project.workspaceRoot));
    const defaultCompiler = yield* settings.getCompiler();

    const paper = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const existingRow = yield* getPaperRow(input.projectId);
          const existing = existingRow ? rowToPaper(existingRow) : null;

          const mainCandidate = input.main ?? existing?.main ?? inspected.main;
          if (!mainCandidate) {
            return yield* new PapilotRpcError({
              code: "invalid_input",
              message: "No LaTeX root document was specified or detected in this project.",
            });
          }
          if (!/\.tex$/i.test(mainCandidate)) {
            return yield* new PapilotRpcError({
              code: "invalid_input",
              message: `Root document '${mainCandidate}' must be a regular .tex file.`,
            });
          }
          const resolved = resolveCanonicalFileInside(project.workspaceRoot, mainCandidate);
          if (!resolved) {
            return yield* new PapilotRpcError({
              code: "invalid_input",
              message: `Root document '${mainCandidate}' is missing, not a regular file, or escapes the workspace.`,
            });
          }

          const docDir = NodePath.posix.dirname(resolved.relative);
          const derivedSourceDir = docDir === "." ? "" : docDir;
          const detectedEngine = yield* Effect.sync(() =>
            detectEngine(project.workspaceRoot, resolved.relative),
          );
          const detectedRc = yield* Effect.sync(() =>
            findLatexmkrc(project.workspaceRoot, derivedSourceDir),
          );

          let validatedLatexmkrc: string | null;
          let latexmkrcDisabled: boolean;
          if (input.latexmkrc === null) {
            validatedLatexmkrc = null;
            latexmkrcDisabled = true;
          } else if (input.latexmkrc !== undefined) {
            const resolvedRc = resolveCanonicalFileInside(project.workspaceRoot, input.latexmkrc);
            if (!resolvedRc) {
              return yield* new PapilotRpcError({
                code: "invalid_input",
                message: `Invalid latexmkrc path '${input.latexmkrc}': must be a regular file inside the project workspace.`,
              });
            }
            validatedLatexmkrc = resolvedRc.relative;
            latexmkrcDisabled = false;
          } else if (existingRow?.latexmkrc_disabled) {
            // Preserve explicit user disablement across unrelated settings updates or document switches.
            validatedLatexmkrc = null;
            latexmkrcDisabled = true;
          } else {
            const candidateRc =
              existing && !input.main ? existing.latexmkrc : (existing?.latexmkrc ?? detectedRc);
            validatedLatexmkrc = candidateRc
              ? (resolveCanonicalFileInside(project.workspaceRoot, candidateRc)?.relative ?? null)
              : null;
            latexmkrcDisabled = false;
          }

          const now = yield* Clock.currentTimeMillis;

          return yield* upsertPaper(
            {
              projectId: input.projectId,
              main: resolved.relative,
              engine:
                input.engine ??
                (input.main ? detectedEngine : (existing?.engine ?? detectedEngine)),
              compiler: input.compiler ?? existing?.compiler ?? defaultCompiler,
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
        }),
      )
      .pipe(Effect.mapError(mapSqlError("configure paper project")));

    yield* events.publish(input.projectId, { type: "paper_updated", paper });
    return paper;
  });

  const detectPaper = Effect.fn("ManuscriptService.detectPaper")(function* (projectId: ProjectId) {
    const project = yield* requireProject(projectId);
    const inspected = yield* Effect.sync(() => inspectPaper(project.workspaceRoot));
    let paper = yield* getPaper(projectId);
    if (!paper && inspected.main) {
      paper = yield* ensurePaperForProject(project);
    }
    return {
      main: inspected.main,
      engine: inspected.engine,
      candidates: inspected.candidates,
      paper,
    } satisfies PaperProjectDetectResult;
  });

  const readBuildRow = Effect.fn("ManuscriptService.readBuildRow")(function* (
    projectId: ProjectId,
    document?: string,
  ) {
    if (document !== undefined) {
      const rows = yield* sql<ManuscriptBuildRow>`
          SELECT project_id, document, build_key, status, tree_hash, config_hash, deps_json,
                 pdf_path, synctex_path, log_path, pages_json, problems_json, error, failure_id, built_at, updated_at
          FROM manuscript_builds
          WHERE project_id = ${projectId} AND document = ${document}
        `.pipe(Effect.mapError(mapSqlError("load manuscript build")));
      return rows[0];
    }
    const paper = yield* getPaper(projectId);
    if (!paper) return undefined;
    const rows = yield* sql<ManuscriptBuildRow>`
        SELECT project_id, document, build_key, status, tree_hash, config_hash, deps_json,
               pdf_path, synctex_path, log_path, pages_json, problems_json, error, failure_id, built_at, updated_at
        FROM manuscript_builds
        WHERE project_id = ${projectId} AND document = ${paper.main}
      `.pipe(Effect.mapError(mapSqlError("load manuscript build")));
    return rows[0];
  });

  const resolveBuildRowByKey = Effect.fn("ManuscriptService.resolveBuildRowByKey")(function* (
    projectId: ProjectId,
    buildKey?: string,
  ) {
    if (!buildKey || buildKey === "latest") {
      return yield* readBuildRow(projectId);
    }
    const rows = yield* sql<ManuscriptBuildRow>`
        SELECT project_id, document, build_key, status, tree_hash, config_hash, deps_json,
               pdf_path, synctex_path, log_path, pages_json, problems_json, error, failure_id, built_at, updated_at
        FROM manuscript_builds
        WHERE project_id = ${projectId} AND build_key = ${buildKey}
        LIMIT 1
      `.pipe(Effect.mapError(mapSqlError("load manuscript build by key")));
    return rows[0];
  });

  const saveBuildRow = Effect.fn("ManuscriptService.saveBuildRow")(function* (
    row: ManuscriptBuildRow,
  ) {
    yield* sql`
        INSERT INTO manuscript_builds (
          project_id, document, build_key, status, tree_hash, config_hash, deps_json,
          pdf_path, synctex_path, log_path, pages_json, problems_json, error, failure_id, built_at, updated_at
        )
        VALUES (
          ${row.project_id},
          ${row.document},
          ${row.build_key},
          ${row.status},
          ${row.tree_hash},
          ${row.config_hash},
          ${row.deps_json},
          ${row.pdf_path},
          ${row.synctex_path},
          ${row.log_path},
          ${row.pages_json},
          ${row.problems_json},
          ${row.error},
          ${row.failure_id},
          ${row.built_at},
          ${row.updated_at}
        )
        ON CONFLICT(project_id, document) DO UPDATE SET
          build_key = excluded.build_key,
          status = excluded.status,
          tree_hash = excluded.tree_hash,
          config_hash = excluded.config_hash,
          deps_json = excluded.deps_json,
          pdf_path = excluded.pdf_path,
          synctex_path = excluded.synctex_path,
          log_path = excluded.log_path,
          pages_json = excluded.pages_json,
          problems_json = excluded.problems_json,
          error = excluded.error,
          failure_id = excluded.failure_id,
          built_at = excluded.built_at,
          updated_at = excluded.updated_at
      `.pipe(Effect.mapError(mapSqlError("save manuscript build")));
  });

  const pruneSupersededBuildDirs = Effect.fn("ManuscriptService.pruneSupersededBuildDirs")(
    function* (projectId: ProjectId) {
      const buildRoot = NodePath.join(host.stateDir, "papilot", "builds", safeSegment(projectId));
      const referencedRows = yield* sql<{
        readonly build_key: string;
        readonly pdf_path: string | null;
        readonly log_path: string | null;
      }>`
          SELECT build_key, pdf_path, log_path
          FROM manuscript_builds
          WHERE project_id = ${projectId}
        `.pipe(Effect.mapError(mapSqlError("list referenced build keys")));

      const keepNames = new Set<string>();
      for (const row of referencedRows) {
        keepNames.add(row.build_key);
        for (const artifactPath of [row.pdf_path, row.log_path]) {
          if (!artifactPath) continue;
          const rel = NodePath.relative(buildRoot, artifactPath);
          const firstSeg = rel.split(NodePath.sep)[0];
          if (firstSeg && firstSeg !== ".." && !NodePath.isAbsolute(rel)) {
            keepNames.add(firstSeg);
          }
        }
      }
      for (const activeKey of inFlightBuildKeys) {
        keepNames.add(activeKey);
      }

      const staleDirs = yield* Effect.promise(async () => {
        let entries: NodeFS.Dirent[];
        try {
          entries = await NodeFS.promises.readdir(buildRoot, { withFileTypes: true });
        } catch {
          return [] as string[];
        }
        const superseded: Array<{ readonly name: string; readonly mtimeMs: number }> = [];
        for (const entry of entries) {
          if (!entry.isDirectory() || keepNames.has(entry.name)) continue;
          try {
            const stat = await NodeFS.promises.stat(NodePath.join(buildRoot, entry.name));
            superseded.push({ name: entry.name, mtimeMs: stat.mtimeMs });
          } catch {
            // Ignore disappearing dirs.
          }
        }
        const allowedSuperseded = Math.max(0, maxRetainedBuildDirs - keepNames.size);
        superseded.sort((a, b) => b.mtimeMs - a.mtimeMs);
        return superseded
          .slice(allowedSuperseded)
          .map((item) => NodePath.join(buildRoot, item.name));
      });

      for (const staleDir of staleDirs) {
        yield* removeDirectoryWithRetry(staleDir).pipe(Effect.ignore);
      }
    },
  );

  const deletePaperForProject = Effect.fn("ManuscriptService.deletePaperForProject")(function* (
    projectId: ProjectId,
  ) {
    const actor = projectActors.get(projectId);
    if (actor) {
      projectActors.delete(projectId);
      actor.closed = true;
      actor.buildingPublished = false;
      if (actor.pending) {
        const pending = actor.pending;
        actor.pending = null;
        pending.cancelled = true;
        yield* Deferred.fail(
          pending.reply,
          new PapilotRpcError({
            code: "conflict",
            message: "Compilation was cancelled.",
          }),
        ).pipe(Effect.ignore);
        yield* Deferred.succeed(pending.settled, undefined).pipe(Effect.ignore);
      }
      if (actor.running) {
        actor.running.job.cancelled = true;
        actor.running.controller.abort();
      }
      Queue.offerUnsafe(actor.wake, undefined);
      yield* Deferred.await(actor.exited).pipe(Effect.ignore);
    }

    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          yield* sql`DELETE FROM paper_projects WHERE project_id = ${projectId}`;
          yield* sql`DELETE FROM manuscript_builds WHERE project_id = ${projectId}`;
          yield* sql`DELETE FROM annotations WHERE project_id = ${projectId}`;
          yield* sql`DELETE FROM annotation_group_instructions WHERE project_id = ${projectId}`;
          yield* sql`DELETE FROM anchor_sources WHERE project_id = ${projectId}`;
        }),
      )
      .pipe(Effect.mapError(mapSqlError("delete project paper state")));

    const buildRoot = NodePath.join(host.stateDir, "papilot", "builds", safeSegment(projectId));
    yield* removeDirectoryWithRetry(buildRoot);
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

      const orphanedIds = yield* sql
        .withTransaction(
          Effect.gen(function* () {
            const rows = yield* sql<{ readonly project_id: string }>`
                SELECT DISTINCT project_id FROM paper_projects
                UNION
                SELECT DISTINCT project_id FROM manuscript_builds
                UNION
                SELECT DISTINCT project_id FROM annotations
                UNION
                SELECT DISTINCT project_id FROM annotation_group_instructions
                UNION
                SELECT DISTINCT project_id FROM anchor_sources
              `;
            const orphans = rows
              .map((row) => row.project_id as ProjectId)
              .filter((id) => !liveIds.has(id));
            for (const orphanId of orphans) {
              yield* sql`DELETE FROM paper_projects WHERE project_id = ${orphanId}`;
              yield* sql`DELETE FROM manuscript_builds WHERE project_id = ${orphanId}`;
              yield* sql`DELETE FROM annotations WHERE project_id = ${orphanId}`;
              yield* sql`DELETE FROM annotation_group_instructions WHERE project_id = ${orphanId}`;
              yield* sql`DELETE FROM anchor_sources WHERE project_id = ${orphanId}`;
            }
            return orphans;
          }),
        )
        .pipe(Effect.mapError(mapSqlError("reconcile orphaned project rows")));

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
      for (const orphanDir of orphanDirs) {
        const removed = yield* removeDirectoryWithRetry(orphanDir).pipe(Effect.result);
        if (Result.isSuccess(removed)) {
          removedDirs++;
        }
      }

      return orphanedIds.length + removedDirs;
    },
  );

  const getOutline = Effect.fn("ManuscriptService.getOutline")(function* (input: OutlineGetInput) {
    const project = yield* requireProject(input.projectId);
    const paper = (yield* getPaper(input.projectId)) ?? (yield* ensurePaperForProject(project));
    const document = input.document ?? paper?.main;
    if (!document) {
      return {
        document: "",
        nodes: [],
        warnings: [],
        signature: "",
      } satisfies OutlineResult;
    }
    const resolved = resolveCanonicalFileInside(project.workspaceRoot, document);
    if (!resolved) {
      return yield* new PapilotRpcError({
        code: "invalid_input",
        message: `Document '${document}' is missing or outside the project workspace.`,
      });
    }
    return yield* Effect.sync(() =>
      readOutlineForWorkspace(project.workspaceRoot, resolved.relative),
    );
  });

  const getSnapshot = Effect.fn("ManuscriptService.getSnapshot")(function* (
    input: ManuscriptGetInput,
  ) {
    const project = yield* requireProject(input.projectId);
    yield* ensurePaperForProject(project);

    // Capture sequence BEFORE reading SQLite in a single transaction.
    // Because every mutator commits SQLite before publishing to ManuscriptEvents,
    // any event with seq <= sequence is guaranteed present in this snapshot, and
    // any later mutation publishes seq > sequence for subscribers.
    const sequence = yield* events.currentSequence(input.projectId);
    const { paper, document, buildRow, annotationList } = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const nextPaper = yield* getPaper(input.projectId);
          const nextDoc = input.document ?? nextPaper?.main;
          const nextBuildRow = yield* readBuildRow(input.projectId, nextDoc);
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
      activeProgressForProject(input.projectId, document),
    );
    const outline = document
      ? yield* Effect.sync(() => readOutlineForWorkspace(project.workspaceRoot, document))
      : null;

    return {
      projectId: input.projectId,
      paper,
      build,
      annotations: annotationList.annotations,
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
        // Subscribe first inside the stream's Scope so every delta emitted while
        // taking the snapshot is buffered and never lost.
        const live = yield* events.openSubscription(input.projectId);
        const snapshot = yield* getSnapshot(input);
        const initial: ManuscriptStreamEvent = {
          type: "snapshot",
          sequence: snapshot.sequence,
          snapshot,
        };
        return Stream.concat(
          Stream.make(initial),
          live.pipe(Stream.filter((event) => event.sequence > snapshot.sequence)),
        );
      }),
    );

  const readCurrentBuildState = Effect.fn("ManuscriptService.readCurrentBuildState")(function* (
    projectId: ProjectId,
  ) {
    const row = yield* readBuildRow(projectId).pipe(Effect.orElseSucceed(() => undefined));
    return rowToManuscriptBuild(row, activeProgressForProject(projectId));
  });

  const flushTerminalIfIdle = Effect.fn("ManuscriptService.flushTerminalIfIdle")(function* (
    actor: ProjectCompileActor,
  ) {
    if (actor.closed || !actor.buildingPublished || actor.pending !== null) return;
    const terminalBuild = yield* readCurrentBuildState(actor.projectId);
    // Re-check after reading SQLite: if a new job arrived while reading, leave
    // buildingPublished = true so that job (including a cache hit) owns the terminal event.
    if (actor.closed || actor.pending !== null) return;
    actor.buildingPublished = false;
    yield* events
      .publish(actor.projectId, {
        type: "build_updated",
        build: terminalBuild,
      })
      .pipe(Effect.ignore);
  });

  const executeCompileJob = Effect.fn("ManuscriptService.executeCompileJob")(function* (
    actor: ProjectCompileActor,
    job: CompileJob,
  ) {
    const { project, paper } = job;
    const isCancelledOrSuperseded = () => actor.closed || job.cancelled || actor.pending !== null;

    if (isCancelledOrSuperseded()) {
      return yield* new PapilotRpcError({
        code: "conflict",
        message: "Compilation was superseded or cancelled.",
      });
    }

    // Re-validate root document & latexmkrc canonically right before running the compiler.
    const validatedMain = resolveCanonicalFileInside(project.workspaceRoot, paper.main);
    if (!validatedMain || !/\.tex$/i.test(validatedMain.relative)) {
      return yield* new PapilotRpcError({
        code: "invalid_input",
        message: `Root document '${paper.main}' is missing, not a regular .tex file, or outside the workspace.`,
      });
    }

    let validatedRcRelative: string | null = null;
    if (paper.latexmkrc) {
      const resolvedRc = resolveCanonicalFileInside(project.workspaceRoot, paper.latexmkrc);
      if (!resolvedRc) {
        return yield* new PapilotRpcError({
          code: "invalid_input",
          message: `Configured latexmkrc '${paper.latexmkrc}' is missing or resolves outside the project workspace.`,
        });
      }
      validatedRcRelative = resolvedRc.relative;
    }

    const outline = yield* Effect.sync(() =>
      readOutlineForWorkspace(project.workspaceRoot, validatedMain.relative),
    );
    const baseInputFiles = [
      ...outlineSourceFiles(outline, validatedMain.relative),
      ...(validatedRcRelative ? [validatedRcRelative] : []),
    ];
    const allowShellEscape = false;
    const configHash = computeCompilerConfigHash(paper, project.workspaceRoot, allowShellEscape);
    const existingRow = yield* readBuildRow(actor.projectId, paper.main);

    if (
      !job.force &&
      existingRow &&
      existingRow.status === "ready" &&
      existingRow.config_hash === configHash &&
      existingRow.pdf_path &&
      NodeFS.existsSync(existingRow.pdf_path) &&
      isDependencyManifestFresh(project.workspaceRoot, existingRow.deps_json, baseInputFiles)
    ) {
      const cachedBuild = rowToManuscriptBuild(existingRow);
      if (actor.buildingPublished && !actor.closed) {
        actor.buildingPublished = false;
        yield* events.publish(actor.projectId, {
          type: "build_updated",
          build: cachedBuild,
        });
      }
      return cachedBuild;
    }

    if (isCancelledOrSuperseded()) {
      return yield* new PapilotRpcError({
        code: "conflict",
        message: "Compilation was superseded or cancelled.",
      });
    }

    // Snapshot known inputs BEFORE TeX starts so mid-build edits are detected and never cached against an old PDF.
    const priorDepPaths = parseJsonArray<DependencyDigest>(existingRow?.deps_json ?? null).map(
      (entry) => entry.path,
    );
    const preBuild = buildDependencyManifest(project.workspaceRoot, [
      ...baseInputFiles,
      ...priorDepPaths,
    ]);
    const preBuildHashes = new Map(
      preBuild.manifest.map((entry) => [entry.path, entry.sha256] as const),
    );
    const buildStartWallMs = clock.currentTimeMillisUnsafe();
    const initialTreeHash = hashDependencyManifest(preBuild.manifest);
    const buildKey = computeFreshBuildKey(paper, configHash, initialTreeHash);

    const startedAt = yield* Clock.currentTimeMillis;
    const initialProgress: BuildProgress = {
      step: "tex",
      pass: 1,
      pages: 0,
      total: null,
      startedAt,
    };
    const controller = new AbortController();
    actor.running = { job, controller, progress: initialProgress };
    actor.buildingPublished = true;
    yield* events.publish(actor.projectId, {
      type: "build_updated",
      build: rowToManuscriptBuild(existingRow, initialProgress),
    });

    const docRelDir = NodePath.posix.dirname(validatedMain.relative);
    const cwd =
      docRelDir === "." ? project.workspaceRoot : NodePath.join(project.workspaceRoot, docRelDir);
    const mainFile = NodePath.posix.basename(validatedMain.relative);
    const outDir = NodePath.join(
      host.stateDir,
      "papilot",
      "builds",
      safeSegment(actor.projectId),
      buildKey,
    );
    const latexmkrcArg = validatedRcRelative
      ? NodePath.posix.relative(docRelDir === "." ? "." : docRelDir, validatedRcRelative)
      : null;

    return yield* Effect.scoped(
      Effect.gen(function* () {
        const progressQueue = yield* Queue.sliding<BuildProgress, Cause.Done>(1);
        const progressFiber = yield* Effect.forkScoped(
          Stream.fromQueue(progressQueue).pipe(
            Stream.runForEach((progress) =>
              events.publish(actor.projectId, { type: "build_progress", progress }),
            ),
          ),
        );

        let lastOfferedStep: string | null = null;
        let lastOfferedPass = -1;
        let lastOfferedPages = -1;
        let lastOfferedAt = 0;

        const handle = yield* Effect.acquireRelease(
          Effect.sync(() => {
            inFlightBuildKeys.add(buildKey);
            // Re-check cancel/supersede synchronously right before spawning compileRunner.
            if (isCancelledOrSuperseded()) {
              controller.abort();
              const cancelledPromise = Promise.reject(new BuildCancelledError());
              cancelledPromise.catch(() => undefined);
              return { controller, promise: cancelledPromise, settled: false };
            }
            const promise = compileRunner({
              cwd,
              workspaceRoot: project.workspaceRoot,
              mainFile,
              outDir,
              engine: paper.engine,
              compiler: paper.compiler,
              haltOnError: paper.haltOnError,
              allowShellEscape,
              latexmkrc: latexmkrcArg,
              signal: controller.signal,
              onProgress: (progress) => {
                if (actor.running?.job === job) {
                  actor.running.progress = progress;
                }
                const nowMs = clock.currentTimeMillisUnsafe();
                const stepOrPassChanged =
                  progress.step !== lastOfferedStep || progress.pass !== lastOfferedPass;
                const pageChangedAfterInterval =
                  progress.pages !== lastOfferedPages &&
                  nowMs - lastOfferedAt >= progressCoalesceMs;
                if (stepOrPassChanged || pageChangedAfterInterval) {
                  lastOfferedStep = progress.step;
                  lastOfferedPass = progress.pass;
                  lastOfferedPages = progress.pages;
                  lastOfferedAt = nowMs;
                  Queue.offerUnsafe(progressQueue, progress);
                }
              },
            });
            return { controller, promise, settled: false };
          }),
          (state) =>
            Effect.gen(function* () {
              if (!state.controller.signal.aborted) {
                state.controller.abort();
              }
              // Wait for the child process to actually exit before running any subsequent job.
              yield* Effect.promise(() => state.promise.catch(() => undefined));
              yield* Queue.end(progressQueue).pipe(Effect.ignore);
              yield* Fiber.await(progressFiber).pipe(Effect.ignore);
              if (actor.running?.job === job) {
                actor.running = null;
              }
              inFlightBuildKeys.delete(buildKey);

              if (!state.settled) {
                // Clean up partial artifacts from cancelled/interrupted builds as well.
                yield* removeDirectoryWithRetry(outDir).pipe(Effect.ignore);
                yield* pruneSupersededBuildDirs(actor.projectId).pipe(Effect.ignore);
              }
            }),
        );

        const compileAttempt = yield* Effect.callback<CompileResult, CompileFailureInfo>(
          (resume) => {
            handle.promise.then(
              (result) => resume(Effect.succeed(result)),
              (error) => resume(Effect.fail(classifyCompileError(error))),
            );
            return Effect.sync(() => {
              if (!handle.controller.signal.aborted) {
                handle.controller.abort();
              }
            });
          },
        ).pipe(Effect.result);

        const finalProgress = actor.running?.job === job ? actor.running.progress : null;
        if (
          finalProgress &&
          (finalProgress.step !== lastOfferedStep ||
            finalProgress.pass !== lastOfferedPass ||
            finalProgress.pages !== lastOfferedPages)
        ) {
          Queue.offerUnsafe(progressQueue, finalProgress);
        }
        yield* Queue.end(progressQueue).pipe(Effect.ignore);
        yield* Fiber.await(progressFiber).pipe(Effect.ignore);

        if (Result.isFailure(compileAttempt)) {
          const err = compileAttempt.failure;
          if (err.cancelled) {
            return yield* new PapilotRpcError({
              code: "conflict",
              message: "Compilation was cancelled.",
            });
          }
          const failureId = nextId();
          const details = err.details;
          const logText = err.log;
          const logPath = NodePath.join(outDir, `${NodePath.posix.basename(mainFile, ".tex")}.log`);
          if (logText && !NodeFS.existsSync(logPath)) {
            yield* Effect.promise(() =>
              NodeFS.promises
                .mkdir(outDir, { recursive: true })
                .then(() => NodeFS.promises.writeFile(logPath, logText, "utf8"))
                .catch(() => undefined),
            );
          }
          const collected = logText
            ? collectProblems(logText, {
                cwd,
                root: project.workspaceRoot,
                sourceDir: paper.sourceDir,
                outDir,
              })
            : [];
          const rawProblems: BuildProblem[] = sortProblems(
            collected.length > 0
              ? collected.map(({ source: _source, occurrence: _occ, ...problem }) => problem)
              : fallbackDiagnosticProblems(details.length > 0 ? details : [err.message]),
          );
          const message = err.message;
          const failedAt = yield* Clock.currentTimeMillis;
          const failedRow: ManuscriptBuildRow = {
            project_id: actor.projectId,
            document: paper.main,
            build_key: buildKey,
            status: "failed",
            tree_hash: initialTreeHash,
            config_hash: configHash,
            deps_json: null,
            pdf_path: existingRow?.pdf_path ?? null,
            synctex_path: existingRow?.synctex_path ?? null,
            log_path: NodeFS.existsSync(logPath) ? logPath : null,
            pages_json: existingRow?.pages_json ?? null,
            problems_json: toJsonString(rawProblems),
            error: message,
            failure_id: failureId,
            built_at: existingRow?.built_at ?? null,
            updated_at: failedAt,
          };
          yield* saveBuildRow(failedRow);
          handle.settled = true;
          actor.running = null;
          actor.buildingPublished = false;
          const failedBuild = rowToManuscriptBuild(failedRow);
          if (!actor.closed) {
            yield* events.publish(actor.projectId, { type: "build_updated", build: failedBuild });
            yield* events.publish(actor.projectId, {
              type: "problems_updated",
              problems: countProblems(rawProblems),
            });
          }
          yield* pruneSupersededBuildDirs(actor.projectId);
          return failedBuild;
        }

        const compiled = compileAttempt.success;
        const pages = yield* Effect.sync(() => readPdfPageSizes(compiled.pdfPath));
        const { buffer: logBuf } = yield* Effect.promise(() =>
          readBoundedFile(compiled.logPath, MAX_LOG_BYTES),
        );
        const logText = logBuf.toString("latin1");
        const parsedProblems = collectProblems(logText, {
          cwd,
          root: project.workspaceRoot,
          sourceDir: paper.sourceDir,
          outDir,
        });

        const locatedProblems: BuildProblem[] =
          compiled.synctexPath && pages.length > 0 && parsedProblems.length > 0
            ? yield* Effect.sync(() =>
                locateProblems(
                  parsedProblems,
                  compiled.pdfPath,
                  makePageGeometryLookup(pages),
                  undefined,
                  { root: project.workspaceRoot, cwd },
                ),
              )
            : parsedProblems.map(({ source: _source, occurrence: _occ, ...problem }) => problem);

        const sortedProblems = sortProblems(locatedProblems);
        const postBuild = buildDependencyManifest(project.workspaceRoot, [
          ...baseInputFiles,
          ...compiled.dependencies,
        ]);
        const postBuildManifest = postBuild.manifest;

        // Detect edits, deletions, dangling symlinks, or unreadable recorded dependencies while TeX ran.
        let modifiedDuringBuild = postBuild.missingOrUnreadable.length > 0;
        if (!modifiedDuringBuild) {
          const postBuildPaths = new Set(postBuildManifest.map((entry) => entry.path));
          for (const baseFile of baseInputFiles) {
            if (preBuildHashes.has(baseFile) && !postBuildPaths.has(baseFile)) {
              modifiedDuringBuild = true;
              break;
            }
          }
        }
        if (!modifiedDuringBuild) {
          for (const entry of postBuildManifest) {
            const preSha = preBuildHashes.get(entry.path);
            if (preSha !== undefined) {
              if (entry.sha256 !== preSha) {
                modifiedDuringBuild = true;
                break;
              }
              continue;
            }
            if (buildStartWallMs > 0) {
              const resolvedDep = resolveCanonicalFileInside(project.workspaceRoot, entry.path);
              if (!resolvedDep || isFileModifiedAfter(resolvedDep.realPath, buildStartWallMs)) {
                modifiedDuringBuild = true;
                break;
              }
            }
          }
        }

        const treeHash = modifiedDuringBuild ? null : hashDependencyManifest(postBuildManifest);
        const depsJson = modifiedDuringBuild ? "[]" : toJsonString(postBuildManifest);
        const builtAt = yield* Clock.currentTimeMillis;
        const readyRow: ManuscriptBuildRow = {
          project_id: actor.projectId,
          document: paper.main,
          build_key: buildKey,
          status: "ready",
          tree_hash: treeHash,
          config_hash: configHash,
          deps_json: depsJson,
          pdf_path: compiled.pdfPath,
          synctex_path: compiled.synctexPath,
          log_path: compiled.logPath,
          pages_json: toJsonString(pages),
          problems_json: toJsonString(sortedProblems),
          error: null,
          failure_id: null,
          built_at: builtAt,
          updated_at: builtAt,
        };
        yield* saveBuildRow(readyRow);
        handle.settled = true;
        actor.running = null;
        actor.buildingPublished = false;
        inFlightBuildKeys.delete(buildKey);

        const readyBuild = rowToManuscriptBuild(readyRow);
        if (!actor.closed) {
          yield* events.publish(actor.projectId, { type: "build_updated", build: readyBuild });
          yield* events.publish(actor.projectId, {
            type: "problems_updated",
            problems: countProblems(sortedProblems),
          });
          yield* events.publish(actor.projectId, { type: "outline_updated", outline });
        }
        yield* pruneSupersededBuildDirs(actor.projectId);
        return readyBuild;
      }),
    );
  });

  const runProjectCompileActor = Effect.fn("ManuscriptService.runProjectCompileActor")(function* (
    actor: ProjectCompileActor,
  ) {
    yield* Effect.gen(function* () {
      while (!actor.closed) {
        const job = actor.pending;
        if (job === null) {
          if (actor.buildingPublished) {
            yield* flushTerminalIfIdle(actor);
            if (actor.pending !== null || actor.closed) continue;
          }
          yield* Queue.take(actor.wake);
          continue;
        }

        actor.pending = null;
        if (job.cancelled) {
          yield* flushTerminalIfIdle(actor);
          yield* Deferred.fail(
            job.reply,
            new PapilotRpcError({
              code: "conflict",
              message: "Compilation was superseded or cancelled.",
            }),
          ).pipe(Effect.ignore);
          yield* Deferred.succeed(job.settled, undefined).pipe(Effect.ignore);
          continue;
        }

        const outcome = yield* executeCompileJob(actor, job).pipe(Effect.result);
        // Ensure actor.running is cleared even if executeCompileJob returned early.
        if (actor.running?.job === job) {
          actor.running = null;
        }
        // If this job ended without clearing buildingPublished (cancelled/invalid) and no replacement
        // is waiting, emit the single terminal event BEFORE resolving the caller's reply.
        yield* flushTerminalIfIdle(actor);
        if (Result.isSuccess(outcome)) {
          yield* Deferred.succeed(job.reply, outcome.success).pipe(Effect.ignore);
        } else {
          yield* Deferred.fail(job.reply, outcome.failure).pipe(Effect.ignore);
        }
        yield* Deferred.succeed(job.settled, undefined).pipe(Effect.ignore);
      }
    }).pipe(
      Effect.ensuring(
        Effect.gen(function* () {
          if (actor.running) {
            actor.running.controller.abort();
            actor.running = null;
          }
          if (actor.pending) {
            const pending = actor.pending;
            actor.pending = null;
            pending.cancelled = true;
            yield* Deferred.fail(
              pending.reply,
              new PapilotRpcError({
                code: "conflict",
                message: "Compilation was cancelled.",
              }),
            ).pipe(Effect.ignore);
            yield* Deferred.succeed(pending.settled, undefined).pipe(Effect.ignore);
          }
          yield* Deferred.succeed(actor.exited, undefined).pipe(Effect.ignore);
        }),
      ),
    );
  });

  const getOrStartActor = Effect.fn("ManuscriptService.getOrStartActor")(function* (
    projectId: ProjectId,
  ) {
    const existing = projectActors.get(projectId);
    if (existing && !existing.closed) {
      return existing;
    }
    const wake = yield* Queue.sliding<void>(1);
    const exited = yield* Deferred.make<void>();
    const actor: ProjectCompileActor = {
      projectId,
      running: null,
      pending: null,
      buildingPublished: false,
      wake,
      closed: false,
      exited,
    };
    projectActors.set(projectId, actor);
    yield* Effect.forkIn(runProjectCompileActor(actor), serviceScope);
    return actor;
  });

  const cancelCompile = Effect.fn("ManuscriptService.cancelCompile")(function* (
    projectId: ProjectId,
  ) {
    const actor = projectActors.get(projectId);
    if (!actor || actor.closed || (actor.running === null && actor.pending === null)) {
      return { cancelled: false };
    }
    if (actor.pending) {
      const pending = actor.pending;
      actor.pending = null;
      pending.cancelled = true;
      yield* Deferred.fail(
        pending.reply,
        new PapilotRpcError({
          code: "conflict",
          message: "Compilation was superseded or cancelled.",
        }),
      ).pipe(Effect.ignore);
      yield* Deferred.succeed(pending.settled, undefined).pipe(Effect.ignore);
    }
    if (actor.running) {
      actor.running.job.cancelled = true;
      actor.running.controller.abort();
    }
    Queue.offerUnsafe(actor.wake, undefined);
    return { cancelled: true };
  });

  const compile = Effect.fn("ManuscriptService.compile")(function* (input: ManuscriptCompileInput) {
    const project = yield* requireProject(input.projectId);
    let paper = (yield* getPaper(input.projectId)) ?? (yield* ensurePaperForProject(project));
    if (input.document) {
      paper = yield* configurePaper({ projectId: input.projectId, main: input.document });
    }
    if (!paper) {
      return yield* new PapilotRpcError({
        code: "invalid_input",
        message: "No LaTeX root document was found for this project.",
      });
    }

    const actor = yield* getOrStartActor(input.projectId);
    const reply = yield* Deferred.make<ManuscriptBuild, PapilotRpcError>();
    const settled = yield* Deferred.make<void>();
    const job: CompileJob = {
      id: ++nextJobId,
      project,
      paper,
      force: Boolean(input.force),
      reply,
      settled,
      cancelled: false,
    };

    if (actor.pending) {
      const superseded = actor.pending;
      actor.pending = null;
      superseded.cancelled = true;
      yield* Deferred.fail(
        superseded.reply,
        new PapilotRpcError({
          code: "conflict",
          message: "Compilation was superseded or cancelled.",
        }),
      ).pipe(Effect.ignore);
      yield* Deferred.succeed(superseded.settled, undefined).pipe(Effect.ignore);
    }
    actor.pending = job;
    if (actor.running) {
      actor.running.job.cancelled = true;
      actor.running.controller.abort();
    }
    Queue.offerUnsafe(actor.wake, undefined);

    return yield* Deferred.await(job.reply).pipe(
      Effect.onInterrupt(() =>
        Effect.gen(function* () {
          let wasRunning = false;
          job.cancelled = true;
          if (actor.pending === job) {
            actor.pending = null;
            yield* Deferred.succeed(job.settled, undefined).pipe(Effect.ignore);
            Queue.offerUnsafe(actor.wake, undefined);
          } else if (actor.running?.job === job) {
            wasRunning = true;
            actor.running.controller.abort();
          }
          if (wasRunning) {
            yield* Deferred.await(job.settled).pipe(Effect.ignore);
          }
        }),
      ),
    );
  });

  const getProblems = Effect.fn("ManuscriptService.getProblems")(function* (
    input: ManuscriptGetInput,
  ) {
    yield* requireProject(input.projectId);
    const row = yield* readBuildRow(input.projectId, input.document);
    if (!row) {
      return {
        status: "idle",
        problems: [],
        log: false,
      } satisfies ManuscriptProblems;
    }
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
    const row = yield* readBuildRow(input.projectId, input.document);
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
      log: scrubLog(text, project.workspaceRoot),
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
    return {
      document: paper?.main ?? null,
      files,
    } satisfies RepositoryFiles;
  });

  const chooseDocument = Effect.fn("ManuscriptService.chooseDocument")(function* (
    input: ManuscriptChooseDocumentInput,
  ) {
    const paper = yield* configurePaper({
      projectId: input.projectId,
      main: input.document,
    });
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
      document: row.document,
      pdfPath: row.pdf_path,
      synctexPath:
        row.synctex_path && NodeFS.existsSync(row.synctex_path) ? row.synctex_path : null,
      logPath: row.log_path && NodeFS.existsSync(row.log_path) ? row.log_path : null,
      pages: parseJsonArray<PageDimensions>(row.pages_json),
    } satisfies ResolvedBuildArtifact;
  });

  const synctexForward = Effect.fn("ManuscriptService.synctexForward")(function* (
    input: SynctexForwardInput,
  ) {
    if (!Number.isSafeInteger(input.line) || input.line < 1 || input.line > MAX_SYNCTEX_LINE) {
      return yield* new PapilotRpcError({
        code: "invalid_input",
        message: `Line number must be an integer between 1 and ${MAX_SYNCTEX_LINE}.`,
      });
    }
    if (
      input.endLine !== undefined &&
      (!Number.isSafeInteger(input.endLine) ||
        input.endLine < 1 ||
        input.endLine > MAX_SYNCTEX_LINE)
    ) {
      return yield* new PapilotRpcError({
        code: "invalid_input",
        message: `End line number must be an integer between 1 and ${MAX_SYNCTEX_LINE}.`,
      });
    }

    const project = yield* requireProject(input.projectId);
    const artifact = yield* resolveBuildArtifact(input.projectId, input.buildKey ?? "latest");
    if (!artifact) {
      return yield* new PapilotRpcError({
        code: "not_found",
        message: "No compiled PDF is available for SyncTeX forward lookup.",
      });
    }
    const resolvedFile = resolveCanonicalFileInside(project.workspaceRoot, input.file);
    if (!resolvedFile) {
      return yield* new PapilotRpcError({
        code: "invalid_input",
        message: `File '${input.file}' is missing or outside the project workspace.`,
      });
    }
    const docRelDir = NodePath.posix.dirname(artifact.document);
    const cwd =
      docRelDir === "." ? project.workspaceRoot : NodePath.join(project.workspaceRoot, docRelDir);
    const rawEnd = input.endLine !== undefined ? Math.max(input.line, input.endLine) : input.line;
    const span = Math.min(rawEnd - input.line, MAX_SYNCTEX_LINE_SPAN);

    const boxes = yield* Effect.sync(() => {
      const index = new SynctexIndex(artifact.pdfPath, {
        root: project.workspaceRoot,
        cwd,
      });
      try {
        const found: SynctexBox[] = [];
        for (let offset = 0; offset <= span; offset++) {
          const line = input.line + offset;
          for (const row of index.view(resolvedFile.realPath, line)) {
            found.push(viewResultToSynctexBox(row));
          }
        }
        return found;
      } finally {
        index.close();
      }
    });

    return {
      buildKey: artifact.buildKey,
      boxes,
      place: boxesToPlace(boxes, artifact.pages, input.nearPage),
    } satisfies SynctexForwardResult;
  });

  const synctexInverse = Effect.fn("ManuscriptService.synctexInverse")(function* (
    input: SynctexInverseInput,
  ) {
    const project = yield* requireProject(input.projectId);
    const artifact = yield* resolveBuildArtifact(input.projectId, input.buildKey ?? "latest");
    if (!artifact) {
      return yield* new PapilotRpcError({
        code: "not_found",
        message: "No compiled PDF is available for SyncTeX inverse lookup.",
      });
    }
    if (!Number.isInteger(input.page) || input.page < 0) {
      return yield* new PapilotRpcError({
        code: "invalid_input",
        message: "Page index must be a non-negative integer.",
      });
    }
    const dims = artifact.pages[input.page];
    const xPt = input.normalized && dims ? input.x * dims[0] : input.x;
    const yPt = input.normalized && dims ? input.y * dims[1] : input.y;
    const docRelDir = NodePath.posix.dirname(artifact.document);
    const cwd =
      docRelDir === "." ? project.workspaceRoot : NodePath.join(project.workspaceRoot, docRelDir);

    const hits = yield* Effect.sync(() => {
      const index = new SynctexIndex(artifact.pdfPath, {
        root: project.workspaceRoot,
        cwd,
      });
      try {
        const rawHits = index.edit(input.page + 1, xPt, yPt);
        const mapped: Array<{ file: string; line: number }> = [];
        for (const hit of rawHits) {
          const resolved = resolveSynctexInput(hit.input, cwd);
          const canonical = canonicalInside(project.workspaceRoot, resolved);
          if (!canonical) continue;
          if (
            !mapped.some(
              (existing) => existing.file === canonical.relative && existing.line === hit.line,
            )
          ) {
            mapped.push({ file: canonical.relative, line: hit.line });
          }
        }
        return mapped;
      } finally {
        index.close();
      }
    });

    const firstHit = hits[0];
    if (!firstHit) {
      return {
        buildKey: artifact.buildKey,
        hits: [],
        primary: null,
      } satisfies SynctexInverseResult;
    }

    const resolvedHit = resolveCanonicalFileInside(project.workspaceRoot, firstHit.file);
    const excerpt = resolvedHit
      ? sourceExcerptFromText(
          NodeFS.readFileSync(resolvedHit.realPath, "utf8"),
          [firstHit.line, firstHit.line],
          5,
        )
      : undefined;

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

  const captureAnchor = Effect.fn("ManuscriptService.captureAnchor")(function* (
    input: AnchorCaptureInput,
  ) {
    if (!Number.isSafeInteger(input.page) || input.page < 0 || input.page > MAX_SYNCTEX_PAGE) {
      return yield* new PapilotRpcError({
        code: "invalid_input",
        message: `Anchor page must be an integer between 0 and ${MAX_SYNCTEX_PAGE}.`,
      });
    }
    const project = yield* requireProject(input.projectId);
    const [x0, y0, x1, y1] = input.rect;
    const probes: ReadonlyArray<readonly [number, number]> = [
      [(x0 + x1) / 2, (y0 + y1) / 2],
      [x0, (y0 + y1) / 2],
      [x1, (y0 + y1) / 2],
    ];
    const lineHits = new Map<string, number[]>();
    for (const [x, y] of probes) {
      const inverse = yield* synctexInverse({
        projectId: input.projectId,
        ...(input.buildKey !== undefined ? { buildKey: input.buildKey } : {}),
        page: input.page,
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
    if (!best) return { source: null } satisfies AnchorCaptureResult;

    const [file, hitLines] = best;
    const resolved = resolveCanonicalFileInside(project.workspaceRoot, file);
    if (!resolved) {
      return { source: null } satisfies AnchorCaptureResult;
    }
    const text = yield* Effect.promise(() => NodeFS.promises.readFile(resolved.realPath, "utf8"));
    const allLines = linesOf(text);
    const minLine = Math.min(...hitLines);
    const maxLine = Math.max(...hitLines);
    if (minLine < 1 || maxLine > allLines.length) {
      return { source: null } satisfies AnchorCaptureResult;
    }
    const revision = computeRevision(text);
    yield* annotations.saveAnchorSource(input.projectId, revision, text);
    const quote = (input.quote ?? "").replace(/‸/g, "").replace(/\s+/g, " ").trim();
    return {
      source: {
        file: resolved.relative,
        revision,
        lines: [minLine, maxLine],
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
        return yield* new PapilotRpcError({
          code: "invalid_input",
          message: `Anchor near page must be an integer between 0 and ${MAX_SYNCTEX_PAGE}.`,
        });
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
        return yield* new PapilotRpcError({
          code: "invalid_input",
          message: `Anchor source lines must be integers between 1 and ${MAX_SYNCTEX_LINE}.`,
        });
      }
    }
    const project = yield* requireProject(input.projectId);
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
        const resolved = resolveCanonicalFileInside(project.workspaceRoot, source.file);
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
  });
});

export const makeLayer = (options: ManuscriptServiceOptions = {}) =>
  Layer.effect(ManuscriptService, makeManuscriptServiceWith(options));

export const layer = makeLayer();
