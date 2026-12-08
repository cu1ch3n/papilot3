// @effect-diagnostics nodeBuiltinImport:off cryptoRandomUUID:off abortControllerInEffect:off globalDateInEffect:off -- Interfaces directly with @papilot/latex synchronous/Node compilation, SyncTeX, and filesystem helpers.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  countProblems,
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
import { BuildCancelledError, BuildError, compileLatex } from "@papilot/latex/compiler";
import {
  cleanRelativePath,
  detectEngine,
  findLatexmkrc,
  inspectPaper,
  listRepositoryDocuments,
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
  relativeInside,
  resolveSynctexInput,
  SynctexIndex,
  type ViewResult,
} from "@papilot/latex/synctex";
import type { ProjectId } from "@t3tools/contracts";
import * as ServerExtensions from "@t3tools/shared/serverExtensions";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { PapilotSqlite } from "../persistence/PapilotSqlite.ts";
import { AnnotationService } from "./AnnotationService.ts";
import { ManuscriptEvents } from "./ManuscriptEvents.ts";
import { PapilotSettingsService } from "./PapilotSettingsService.ts";

interface PaperProjectRow {
  readonly project_id: string;
  readonly main: string;
  readonly engine: string;
  readonly compiler: string;
  readonly source_dir: string;
  readonly halt_on_error: number;
  readonly latexmkrc: string | null;
  readonly created_at: number;
  readonly updated_at: number;
}

interface ManuscriptBuildRow {
  readonly project_id: string;
  readonly document: string;
  readonly build_key: string;
  readonly status: string;
  readonly tree_hash: string | null;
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

function resolveWorkspaceFile(
  workspaceRoot: string,
  rawRelative: string,
): { readonly relative: string; readonly absolute: string } | null {
  let clean: string;
  try {
    clean = cleanRelativePath(rawRelative);
  } catch {
    return null;
  }
  if (!clean) return null;
  const absolute = NodePath.resolve(workspaceRoot, ...clean.split("/"));
  const inside = relativeInside(workspaceRoot, absolute);
  if (!inside) return null;
  return { relative: clean, absolute };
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
  return {
    status,
    key: row.build_key,
    ...(pages.length > 0 ? { pages } : {}),
    ...(row.built_at !== null ? { builtAt: row.built_at } : {}),
    ...(row.error !== null ? { error: row.error } : {}),
    ...(row.failure_id !== null ? { failureId: row.failure_id } : {}),
    current: status === "ready" && hasPdf,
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

function computeBuildKey(
  paper: PaperProject,
  treeHash: string,
  force: boolean | undefined,
): string {
  return NodeCrypto.createHash("sha256")
    .update(
      toJsonString([
        paper.main,
        paper.engine,
        paper.compiler,
        paper.haltOnError,
        treeHash,
        force ? nextId() : "cached",
      ]),
    )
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
    const resolved = resolveWorkspaceFile(workspaceRoot, joined);
    if (!resolved || !NodeFS.existsSync(resolved.absolute)) return null;
    try {
      const stat = NodeFS.statSync(resolved.absolute);
      if (!stat.isFile() || stat.size > 4_000_000) return null;
      return NodeFS.readFileSync(resolved.absolute, "utf8");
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

function hashWorkspaceTexFiles(workspaceRoot: string, files: readonly string[]): string {
  const hash = NodeCrypto.createHash("sha256");
  for (const relative of [...files].sort()) {
    const resolved = resolveWorkspaceFile(workspaceRoot, relative);
    if (!resolved) continue;
    hash.update(relative);
    hash.update("\0");
    try {
      hash.update(NodeFS.readFileSync(resolved.absolute));
    } catch {
      // Missing file contributes empty bytes.
    }
    hash.update("\0");
  }
  return hash.digest("hex").slice(0, 16);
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

const makeManuscriptService = Effect.gen(function* () {
  const sql = yield* PapilotSqlite;
  const host = yield* ServerExtensions.ServerExtensionHost;
  const annotations = yield* AnnotationService;
  const settings = yield* PapilotSettingsService;
  const events = yield* ManuscriptEvents;

  const projectLocks = new Map<ProjectId, Semaphore.Semaphore>();
  const activeControllers = new Map<ProjectId, AbortController>();
  const activeProgress = new Map<ProjectId, BuildProgress>();

  const getLock = (projectId: ProjectId) => {
    let lock = projectLocks.get(projectId);
    if (!lock) {
      lock = Semaphore.makeUnsafe(1);
      projectLocks.set(projectId, lock);
    }
    return lock;
  };

  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      for (const controller of activeControllers.values()) {
        controller.abort();
      }
      activeControllers.clear();
      activeProgress.clear();
    }),
  );

  const mapSqlError = (operation: string) => (error: unknown) =>
    new PapilotRpcError({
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

  const getPaper = Effect.fn("ManuscriptService.getPaper")(function* (projectId: ProjectId) {
    const rows = yield* sql<PaperProjectRow>`
      SELECT project_id, main, engine, compiler, source_dir, halt_on_error, latexmkrc, created_at, updated_at
      FROM paper_projects
      WHERE project_id = ${projectId}
    `.pipe(Effect.mapError(mapSqlError("load paper project")));
    return rows[0] ? rowToPaper(rows[0]) : null;
  });

  const listPapers = Effect.fn("ManuscriptService.listPapers")(function* () {
    const rows = yield* sql<PaperProjectRow>`
      SELECT project_id, main, engine, compiler, source_dir, halt_on_error, latexmkrc, created_at, updated_at
      FROM paper_projects
      ORDER BY updated_at DESC, project_id ASC
    `.pipe(Effect.mapError(mapSqlError("list paper projects")));
    return rows.map(rowToPaper);
  });

  const upsertPaper = Effect.fn("ManuscriptService.upsertPaper")(function* (paper: PaperProject) {
    yield* sql`
      INSERT INTO paper_projects (
        project_id, main, engine, compiler, source_dir, halt_on_error, latexmkrc, created_at, updated_at
      )
      VALUES (
        ${paper.projectId},
        ${paper.main},
        ${paper.engine},
        ${paper.compiler},
        ${paper.sourceDir},
        ${paper.haltOnError ? 1 : 0},
        ${paper.latexmkrc},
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
    const paper = yield* upsertPaper({
      projectId: project.projectId,
      main: inspected.main,
      engine: inspected.engine,
      compiler,
      sourceDir: inspected.sourceDir,
      haltOnError: false,
      latexmkrc: inspected.latexmkrc,
      createdAt: now,
      updatedAt: now,
    });
    yield* events.publish(project.projectId, { type: "paper_updated", paper });
    return paper;
  });

  const configurePaper = Effect.fn("ManuscriptService.configurePaper")(function* (
    input: PaperProjectConfigureInput,
  ) {
    const project = yield* requireProject(input.projectId);
    const existing = yield* getPaper(input.projectId);
    const inspected = yield* Effect.sync(() => inspectPaper(project.workspaceRoot));

    const mainCandidate = input.main ?? existing?.main ?? inspected.main;
    if (!mainCandidate) {
      return yield* new PapilotRpcError({
        code: "invalid_input",
        message: "No LaTeX root document was specified or detected in this project.",
      });
    }
    const resolved = resolveWorkspaceFile(project.workspaceRoot, mainCandidate);
    if (!resolved) {
      return yield* new PapilotRpcError({
        code: "invalid_input",
        message: `Invalid root document path '${mainCandidate}'.`,
      });
    }
    if (!NodeFS.existsSync(resolved.absolute)) {
      return yield* new PapilotRpcError({
        code: "not_found",
        message: `Root document '${resolved.relative}' does not exist in '${project.workspaceRoot}'.`,
      });
    }

    const defaultCompiler = yield* settings.getCompiler();
    const docDir = NodePath.posix.dirname(resolved.relative);
    const derivedSourceDir = docDir === "." ? "" : docDir;
    const detectedEngine = yield* Effect.sync(() =>
      detectEngine(project.workspaceRoot, resolved.relative),
    );
    const detectedRc = yield* Effect.sync(() =>
      findLatexmkrc(project.workspaceRoot, derivedSourceDir),
    );
    const now = yield* Clock.currentTimeMillis;

    const paper = yield* upsertPaper({
      projectId: input.projectId,
      main: resolved.relative,
      engine: input.engine ?? (input.main ? detectedEngine : (existing?.engine ?? detectedEngine)),
      compiler: input.compiler ?? existing?.compiler ?? defaultCompiler,
      sourceDir:
        input.sourceDir ??
        (input.main ? derivedSourceDir : (existing?.sourceDir ?? derivedSourceDir)),
      haltOnError: input.haltOnError ?? existing?.haltOnError ?? false,
      latexmkrc:
        input.latexmkrc !== undefined ? input.latexmkrc : (existing?.latexmkrc ?? detectedRc),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    });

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
        SELECT project_id, document, build_key, status, tree_hash, pdf_path, synctex_path, log_path,
               pages_json, problems_json, error, failure_id, built_at, updated_at
        FROM manuscript_builds
        WHERE project_id = ${projectId} AND document = ${document}
      `.pipe(Effect.mapError(mapSqlError("load manuscript build")));
      return rows[0];
    }
    const paper = yield* getPaper(projectId);
    if (paper) {
      const rows = yield* sql<ManuscriptBuildRow>`
        SELECT project_id, document, build_key, status, tree_hash, pdf_path, synctex_path, log_path,
               pages_json, problems_json, error, failure_id, built_at, updated_at
        FROM manuscript_builds
        WHERE project_id = ${projectId} AND document = ${paper.main}
      `.pipe(Effect.mapError(mapSqlError("load manuscript build")));
      if (rows[0]) return rows[0];
    }
    const rows = yield* sql<ManuscriptBuildRow>`
      SELECT project_id, document, build_key, status, tree_hash, pdf_path, synctex_path, log_path,
             pages_json, problems_json, error, failure_id, built_at, updated_at
      FROM manuscript_builds
      WHERE project_id = ${projectId}
      ORDER BY updated_at DESC
      LIMIT 1
    `.pipe(Effect.mapError(mapSqlError("load latest manuscript build")));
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
      SELECT project_id, document, build_key, status, tree_hash, pdf_path, synctex_path, log_path,
             pages_json, problems_json, error, failure_id, built_at, updated_at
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
        project_id, document, build_key, status, tree_hash, pdf_path, synctex_path, log_path,
        pages_json, problems_json, error, failure_id, built_at, updated_at
      )
      VALUES (
        ${row.project_id},
        ${row.document},
        ${row.build_key},
        ${row.status},
        ${row.tree_hash},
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

  const deletePaperForProject = Effect.fn("ManuscriptService.deletePaperForProject")(function* (
    projectId: ProjectId,
  ) {
    const controller = activeControllers.get(projectId);
    if (controller) {
      controller.abort();
      activeControllers.delete(projectId);
    }
    activeProgress.delete(projectId);
    projectLocks.delete(projectId);

    yield* sql`DELETE FROM paper_projects WHERE project_id = ${projectId}`.pipe(
      Effect.mapError(mapSqlError("delete paper project")),
    );
    yield* sql`DELETE FROM manuscript_builds WHERE project_id = ${projectId}`.pipe(
      Effect.mapError(mapSqlError("delete manuscript builds")),
    );
    yield* annotations.deleteForProject(projectId);

    const buildRoot = NodePath.join(host.stateDir, "papilot", "builds", safeSegment(projectId));
    yield* Effect.promise(() =>
      NodeFS.promises.rm(buildRoot, { recursive: true, force: true }).catch(() => undefined),
    );
  });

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
    const resolved = resolveWorkspaceFile(project.workspaceRoot, document);
    if (!resolved) {
      return yield* new PapilotRpcError({
        code: "invalid_input",
        message: `Document '${document}' is outside the project workspace.`,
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
    const paper = (yield* getPaper(input.projectId)) ?? (yield* ensurePaperForProject(project));
    const document = input.document ?? paper?.main;
    const [buildRow, annotationList, sequence] = yield* Effect.all([
      readBuildRow(input.projectId, document),
      annotations.list({ projectId: input.projectId, ...(document ? { document } : {}) }),
      events.currentSequence(input.projectId),
    ]);
    const build = rowToManuscriptBuild(buildRow, activeProgress.get(input.projectId));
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
        const snapshot = yield* getSnapshot(input);
        const initial: ManuscriptStreamEvent = {
          type: "snapshot",
          sequence: snapshot.sequence,
          snapshot,
        };
        const live = events
          .subscribe(input.projectId)
          .pipe(Stream.filter((event) => event.sequence > snapshot.sequence));
        return Stream.concat(Stream.make(initial), live);
      }),
    );

  const cancelCompile = Effect.fn("ManuscriptService.cancelCompile")((projectId: ProjectId) =>
    Effect.sync(() => {
      const controller = activeControllers.get(projectId);
      if (!controller) return { cancelled: false };
      controller.abort();
      activeControllers.delete(projectId);
      activeProgress.delete(projectId);
      return { cancelled: true };
    }),
  );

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

    const prior = activeControllers.get(input.projectId);
    if (prior) {
      prior.abort();
    }

    const lock = getLock(input.projectId);
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const controller = new AbortController();
        activeControllers.set(input.projectId, controller);

        const outline = yield* Effect.sync(() =>
          readOutlineForWorkspace(project.workspaceRoot, paper.main),
        );
        const treeHash = yield* Effect.sync(() =>
          hashWorkspaceTexFiles(project.workspaceRoot, outlineSourceFiles(outline, paper.main)),
        );
        const buildKey = computeBuildKey(paper, treeHash, input.force);

        const existingRow = yield* readBuildRow(input.projectId, paper.main);
        if (
          !input.force &&
          existingRow &&
          existingRow.status === "ready" &&
          existingRow.build_key === buildKey &&
          existingRow.pdf_path &&
          NodeFS.existsSync(existingRow.pdf_path)
        ) {
          activeControllers.delete(input.projectId);
          return rowToManuscriptBuild(existingRow);
        }

        const startedAt = yield* Clock.currentTimeMillis;
        const initialProgress: BuildProgress = {
          step: "tex",
          pass: 1,
          pages: 0,
          total: null,
          startedAt,
        };
        activeProgress.set(input.projectId, initialProgress);
        yield* events.publish(input.projectId, {
          type: "build_updated",
          build: {
            ...rowToManuscriptBuild(existingRow, initialProgress),
            status: "building",
            document: paper.main,
            progress: initialProgress,
          },
        });

        const docRelDir = NodePath.posix.dirname(paper.main);
        const cwd =
          docRelDir === "."
            ? project.workspaceRoot
            : NodePath.join(project.workspaceRoot, docRelDir);
        const mainFile = NodePath.posix.basename(paper.main);
        const outDir = NodePath.join(
          host.stateDir,
          "papilot",
          "builds",
          safeSegment(input.projectId),
          buildKey,
        );
        const latexmkrcArg = paper.latexmkrc
          ? NodePath.posix.relative(docRelDir === "." ? "." : docRelDir, paper.latexmkrc)
          : null;

        const progressQueue: BuildProgress[] = [];

        const compileAttempt = yield* Effect.tryPromise({
          try: () =>
            compileLatex({
              cwd,
              mainFile,
              outDir,
              engine: paper.engine,
              compiler: paper.compiler,
              haltOnError: paper.haltOnError,
              latexmkrc: latexmkrcArg,
              signal: controller.signal,
              onProgress: (progress) => {
                activeProgress.set(input.projectId, progress);
                progressQueue.push(progress);
              },
            }),
          catch: classifyCompileError,
        }).pipe(Effect.result);

        if (activeControllers.get(input.projectId) === controller) {
          activeControllers.delete(input.projectId);
        }
        activeProgress.delete(input.projectId);

        for (const progress of progressQueue.slice(-3)) {
          yield* events.publish(input.projectId, { type: "build_progress", progress });
        }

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
            project_id: input.projectId,
            document: paper.main,
            build_key: buildKey,
            status: "failed",
            tree_hash: treeHash,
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
          const failedBuild = rowToManuscriptBuild(failedRow);
          yield* events.publish(input.projectId, { type: "build_updated", build: failedBuild });
          yield* events.publish(input.projectId, {
            type: "problems_updated",
            problems: countProblems(rawProblems),
          });
          return failedBuild;
        }

        const compiled = compileAttempt.success;
        const pages = yield* Effect.sync(() => readPdfPageSizes(compiled.pdfPath));
        const logText = yield* Effect.promise(() =>
          NodeFS.promises.readFile(compiled.logPath, "latin1").catch(() => ""),
        );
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
        const builtAt = yield* Clock.currentTimeMillis;
        const readyRow: ManuscriptBuildRow = {
          project_id: input.projectId,
          document: paper.main,
          build_key: buildKey,
          status: "ready",
          tree_hash: treeHash,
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

        const readyBuild = rowToManuscriptBuild(readyRow);
        yield* events.publish(input.projectId, { type: "build_updated", build: readyBuild });
        yield* events.publish(input.projectId, {
          type: "problems_updated",
          problems: countProblems(sortedProblems),
        });
        yield* events.publish(input.projectId, { type: "outline_updated", outline });
        return readyBuild;
      }),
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
    const raw = yield* Effect.promise(() =>
      NodeFS.promises.readFile(row.log_path!, "latin1").catch(() => ""),
    );
    return {
      key: row.build_key,
      log: scrubLog(raw, project.workspaceRoot),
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
    const project = yield* requireProject(input.projectId);
    const artifact = yield* resolveBuildArtifact(input.projectId, input.buildKey ?? "latest");
    if (!artifact) {
      return yield* new PapilotRpcError({
        code: "not_found",
        message: "No compiled PDF is available for SyncTeX forward lookup.",
      });
    }
    const resolvedFile = resolveWorkspaceFile(project.workspaceRoot, input.file);
    if (!resolvedFile) {
      return yield* new PapilotRpcError({
        code: "invalid_input",
        message: `File '${input.file}' is outside the project workspace.`,
      });
    }
    const docRelDir = NodePath.posix.dirname(artifact.document);
    const cwd =
      docRelDir === "." ? project.workspaceRoot : NodePath.join(project.workspaceRoot, docRelDir);
    const endLine = Math.max(input.line, input.endLine ?? input.line);
    const spanLimit = Math.min(endLine, input.line + 40);

    const boxes = yield* Effect.sync(() => {
      const index = new SynctexIndex(artifact.pdfPath, {
        root: project.workspaceRoot,
        cwd,
      });
      try {
        const found: SynctexBox[] = [];
        for (let line = input.line; line <= spanLimit; line++) {
          for (const row of index.view(resolvedFile.absolute, line)) {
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
          const rel = relativeInside(project.workspaceRoot, resolved);
          if (!rel) continue;
          if (!mapped.some((existing) => existing.file === rel && existing.line === hit.line)) {
            mapped.push({ file: rel, line: hit.line });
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

    const resolvedHit = resolveWorkspaceFile(project.workspaceRoot, firstHit.file);
    const excerpt =
      resolvedHit && NodeFS.existsSync(resolvedHit.absolute)
        ? sourceExcerptFromText(
            NodeFS.readFileSync(resolvedHit.absolute, "utf8"),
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
    const resolved = resolveWorkspaceFile(project.workspaceRoot, file);
    if (!resolved || !NodeFS.existsSync(resolved.absolute)) {
      return { source: null } satisfies AnchorCaptureResult;
    }
    const text = yield* Effect.promise(() => NodeFS.promises.readFile(resolved.absolute, "utf8"));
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
        file,
        revision,
        lines: [minLine, maxLine],
        ...(quote ? { quote } : {}),
      },
    } satisfies AnchorCaptureResult;
  });

  const resolveAnchors = Effect.fn("ManuscriptService.resolveAnchors")(function* (
    input: AnchorResolveInput,
  ) {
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
        const resolved = resolveWorkspaceFile(project.workspaceRoot, source.file);
        const current =
          resolved && NodeFS.existsSync(resolved.absolute)
            ? yield* Effect.promise(() =>
                NodeFS.promises.readFile(resolved.absolute, "utf8").catch(() => null),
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

export const layer = Layer.effect(ManuscriptService, makeManuscriptService);
