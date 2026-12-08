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
  isDriveRelativeWindowsPath,
  joinRawPath,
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

const DEPENDENCY_MANIFEST_VERSION = 3 as const;
const DEPENDENCY_STAT_BATCH_SIZE = 32;
const PRUNE_STAT_BATCH_SIZE = 16;

const DependencyDigestSchema = Schema.Struct({
  rawPath: Schema.NonEmptyString,
  realPath: Schema.NonEmptyString,
  relative: Schema.NonEmptyString,
  dev: Schema.NonEmptyString,
  ino: Schema.NonEmptyString,
  size: Schema.NonEmptyString,
  mtimeNs: Schema.NonEmptyString,
  ctimeNs: Schema.NonEmptyString,
});

const DependencyManifestV3Schema = Schema.Struct({
  version: Schema.Literal(DEPENDENCY_MANIFEST_VERSION),
  cwd: Schema.NonEmptyString,
  entries: Schema.NonEmptyArray(DependencyDigestSchema),
});

const decodeDependencyManifestV3 = Schema.decodeUnknownOption(
  Schema.fromJsonString(DependencyManifestV3Schema),
  { onExcessProperty: "error" },
);

type DependencyDigest = typeof DependencyDigestSchema.Type;

interface DependencyManifestV3 {
  readonly version: typeof DEPENDENCY_MANIFEST_VERSION;
  readonly cwd: string;
  readonly entries: ReadonlyArray<DependencyDigest>;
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

interface FileStatFingerprint {
  readonly dev: string;
  readonly ino: string;
  readonly size: string;
  readonly mtimeNs: string;
  readonly ctimeNs: string;
}

async function statFileFingerprintAsync(realPath: string): Promise<FileStatFingerprint | null> {
  try {
    const stat = await NodeFS.promises.stat(realPath, { bigint: true });
    if (!stat.isFile()) return null;
    return {
      dev: String(stat.dev),
      ino: String(stat.ino),
      size: String(stat.size),
      mtimeNs: String(stat.mtimeNs),
      ctimeNs: String(stat.ctimeNs),
    };
  } catch {
    return null;
  }
}

function fingerprintsMatch(a: FileStatFingerprint, b: FileStatFingerprint): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs
  );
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

function isDirectAbsoluteExternalPath(rawPath: string, canonicalRoot: string): boolean {
  if (
    isDriveRelativeWindowsPath(rawPath) ||
    rawPath.split(/[\\/]+/).includes("..") ||
    !(rawPath.startsWith("/") || rawPath.startsWith("\\") || /^[A-Za-z]:[\\/]/u.test(rawPath))
  ) {
    return false;
  }
  const normalized = NodePath.resolve(rawPath);
  return normalized !== canonicalRoot && !isStrictlyInsideRealRoot(canonicalRoot, normalized);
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
  let realPath: string;
  try {
    realPath = await NodeFS.promises.realpath(joinRawPath(canonicalRoot, clean));
  } catch {
    return null;
  }
  if (!isStrictlyInsideRealRoot(canonicalRoot, realPath)) return null;
  const stat = await NodeFS.promises.stat(realPath).catch(() => null);
  if (!stat?.isFile()) return null;
  return {
    realPath,
    relative: NodePath.relative(canonicalRoot, realPath).split(NodePath.sep).join("/"),
  };
}

async function computeCompilerConfigHashAsync(
  paper: PaperProject,
  canonicalRoot: string,
  allowShellEscape: boolean,
): Promise<string> {
  let rcStamp: FileStatFingerprint | "invalid" | null = null;
  if (paper.latexmkrc) {
    const resolvedRc = await resolveCanonicalFileInsideAsync(canonicalRoot, paper.latexmkrc);
    rcStamp = resolvedRc
      ? ((await statFileFingerprintAsync(resolvedRc.realPath)) ?? "invalid")
      : "invalid";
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
        rcStamp,
        allowShellEscape,
      ]),
    )
    .digest("hex")
    .slice(0, 24);
}

interface DependencyManifestBuild {
  readonly manifest: DependencyManifestV3;
  readonly missingOrUnreadable: string[];
}

function toCwdRawPath(
  canonicalRoot: string,
  canonicalCwd: string,
  workspaceRelative: string,
): string {
  const clean = cleanRelativePath(workspaceRelative);
  if (canonicalRoot === canonicalCwd) {
    return clean;
  }
  const cwdRel = NodePath.relative(canonicalRoot, canonicalCwd).split(NodePath.sep).join("/");
  return NodePath.posix.relative(cwdRel || ".", clean);
}

function parseDependencyManifestV3(raw: string | null): DependencyManifestV3 | null {
  if (!raw) return null;
  const decoded = decodeDependencyManifestV3(raw);
  return Option.isSome(decoded) ? decoded.value : null;
}

function fileExistsAsync(filePath: string | null | undefined): Promise<boolean> {
  return filePath
    ? NodeFS.promises.access(filePath).then(
        () => true,
        () => false,
      )
    : Promise.resolve(false);
}

async function resolveTrackedInputAsync(
  canonicalRoot: string,
  canonicalCwd: string,
  rawPath: string,
): Promise<DependencyDigest | null> {
  if (isDriveRelativeWindowsPath(rawPath)) return null;
  const realPath = await NodeFS.promises
    .realpath(joinRawPath(canonicalCwd, rawPath))
    .catch(() => null);
  if (!realPath) return null;
  const inWorkspace = isStrictlyInsideRealRoot(canonicalRoot, realPath);
  if (!inWorkspace && !isDirectAbsoluteExternalPath(rawPath, canonicalRoot)) return null;
  const fp = await statFileFingerprintAsync(realPath);
  if (!fp) return null;
  const relative = inWorkspace
    ? NodePath.relative(canonicalRoot, realPath).split(NodePath.sep).join("/")
    : realPath;
  return { rawPath, realPath, relative, ...fp };
}

async function buildDependencyManifestAsync(
  canonicalRoot: string,
  cwd: string,
  rawPaths: ReadonlyArray<string>,
): Promise<DependencyManifestBuild> {
  const uniqueRaw = [...new Set(rawPaths.map((value) => value.trim()).filter(Boolean))].sort();
  const canonicalCwd = await NodeFS.promises.realpath(cwd).catch(() => cwd);
  const entries: DependencyDigest[] = [];
  const missingOrUnreadable: string[] = [];

  for (let i = 0; i < uniqueRaw.length; i += DEPENDENCY_STAT_BATCH_SIZE) {
    const batch = uniqueRaw.slice(i, i + DEPENDENCY_STAT_BATCH_SIZE);
    const resolved = await Promise.all(
      batch.map((rawPath) => resolveTrackedInputAsync(canonicalRoot, canonicalCwd, rawPath)),
    );
    for (let j = 0; j < batch.length; j++) {
      const entry = resolved[j]!;
      if (entry) entries.push(entry);
      else missingOrUnreadable.push(batch[j]!);
    }
  }
  return {
    manifest: { version: DEPENDENCY_MANIFEST_VERSION, cwd: canonicalCwd, entries },
    missingOrUnreadable,
  };
}

function hashDependencyManifest(manifest: DependencyManifestV3): string {
  const hash = NodeCrypto.createHash("sha256");
  hash.update(`v${manifest.version}\0${manifest.cwd}\0`);
  for (const entry of manifest.entries) {
    hash.update(
      `${entry.rawPath}\0${entry.realPath}\0${entry.dev}:${entry.ino}:${entry.size}:${entry.mtimeNs}:${entry.ctimeNs}\0`,
    );
  }
  return hash.digest("hex").slice(0, 16);
}

async function isDependencyManifestFreshAsync(
  canonicalRoot: string,
  rawDepsJson: string | null,
  requiredWorkspaceFiles: ReadonlyArray<string>,
): Promise<boolean> {
  const manifest = parseDependencyManifestV3(rawDepsJson);
  if (!manifest) return false;

  const recordedRealPaths = new Set(manifest.entries.map((entry) => entry.realPath));
  const recordedRelatives = new Set(manifest.entries.map((entry) => entry.relative));
  for (const required of requiredWorkspaceFiles) {
    const resolved = await resolveCanonicalFileInsideAsync(canonicalRoot, required);
    if (
      !resolved ||
      (!recordedRealPaths.has(resolved.realPath) && !recordedRelatives.has(resolved.relative))
    ) {
      return false;
    }
  }

  for (let i = 0; i < manifest.entries.length; i += DEPENDENCY_STAT_BATCH_SIZE) {
    const batch = manifest.entries.slice(i, i + DEPENDENCY_STAT_BATCH_SIZE);
    const checks = await Promise.all(
      batch.map(async (expected) => {
        const actual = await resolveTrackedInputAsync(
          canonicalRoot,
          manifest.cwd,
          expected.rawPath,
        );
        return (
          actual !== null &&
          actual.realPath === expected.realPath &&
          fingerprintsMatch(actual, expected)
        );
      }),
    );
    if (checks.some((ok) => !ok)) return false;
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
  readonly defect?: boolean;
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
  const readFileImpl = options.readFile ?? readBoundedFile;
  const inspectPaperImpl = options.inspectPaper ?? inspectPaper;

  const sql = yield* PapilotSqlite;
  const host = yield* ServerExtensions.ServerExtensionHost;
  const annotations = yield* AnnotationService;
  const settings = yield* PapilotSettingsService;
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
    readonly paper: PaperProject;
    readonly force: boolean;
    readonly reply: OwnedReply<ManuscriptBuild>;
    readonly settled: OwnedReply<void>;
  }

  interface PostProcessResult {
    readonly compiled: CompileResult;
    readonly pages: ReadonlyArray<PageDimensions>;
    readonly sortedProblems: ReadonlyArray<BuildProblem>;
    readonly postBuild: DependencyManifestBuild;
  }

  type ProjectActorCommand =
    | {
        readonly _tag: "compile";
        readonly job: CompileJob;
      }
    | {
        readonly _tag: "cancel";
        readonly reply: OwnedReply<{ readonly cancelled: boolean }>;
      }
    | {
        readonly _tag: "interrupt_job";
        readonly jobId: number;
      }
    | {
        readonly _tag: "ensure_paper";
        readonly project: ServerExtensions.ServerExtensionProject;
        readonly reply: OwnedReply<PaperProject | null>;
      }
    | {
        readonly _tag: "configure_paper";
        readonly input: PaperProjectConfigureInput;
        readonly reply: OwnedReply<PaperProject>;
      }
    | {
        readonly _tag: "delete_project";
        readonly done: OwnedReply<string | null>;
      }
    | {
        readonly _tag: "runner_progress";
        readonly jobId: number;
        readonly progress: BuildProgress;
      }
    | {
        readonly _tag: "runner_exited";
        readonly jobId: number;
        readonly outcome: Result.Result<CompileResult, CompileFailureInfo>;
      }
    | {
        readonly _tag: "runner_postprocessed";
        readonly jobId: number;
        readonly outcome: Result.Result<PostProcessResult, PapilotRpcError>;
      }
    | {
        readonly _tag: "shutdown";
      };

  interface ProjectCompileActor {
    readonly projectId: ProjectId;
    readonly mailbox: Queue.Queue<ProjectActorCommand>;
    readonly exited: Deferred.Deferred<void>;
    readonly getActiveProgress: (document?: string) => BuildProgress | undefined;
  }

  const projectActors = new Map<ProjectId, ProjectCompileActor>();
  const inFlightBuildKeys = new Set<string>();
  const pendingReplySettlers = new Map<ProjectId, Set<ShutdownSettler>>();
  const globalReplySettlers = new Set<ShutdownSettler>();
  let nextJobId = 0;
  let serviceClosed = false;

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
          Effect.gen(function* () {
            unregister();
            yield* Deferred.succeed(deferred, value).pipe(Effect.ignore);
          }),
        ),
      fail: (error: PapilotRpcError) =>
        Effect.uninterruptible(
          Effect.gen(function* () {
            unregister();
            yield* Deferred.fail(deferred, error).pipe(Effect.ignore);
          }),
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
    document?: string,
  ): BuildProgress | undefined => projectActors.get(projectId)?.getActiveProgress(document);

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
      serviceClosed = true;
      const shutdownError = new PapilotRpcError({
        code: "conflict",
        message: "Manuscript service is shutting down.",
      });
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

  const readBuildRow = Effect.fn("ManuscriptService.readBuildRow")(function* (
    projectId: ProjectId,
    document?: string,
  ) {
    const targetDocument = document ?? (yield* getPaper(projectId))?.main;
    if (targetDocument === undefined) return undefined;
    const rows = yield* sql<ManuscriptBuildRow>`
        SELECT project_id, document, build_key, status, tree_hash, config_hash, deps_json,
               pdf_path, synctex_path, log_path, pages_json, problems_json, error, failure_id, built_at, updated_at
        FROM manuscript_builds
        WHERE project_id = ${projectId} AND document = ${targetDocument}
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
        const candidates = entries.filter(
          (entry) => entry.isDirectory() && !keepNames.has(entry.name),
        );
        const superseded: Array<{ readonly name: string; readonly mtimeMs: number }> = [];
        for (let i = 0; i < candidates.length; i += PRUNE_STAT_BATCH_SIZE) {
          const batch = candidates.slice(i, i + PRUNE_STAT_BATCH_SIZE);
          const stats = await Promise.all(
            batch.map((entry) =>
              NodeFS.promises
                .stat(NodePath.join(buildRoot, entry.name))
                .then((stat) => ({ name: entry.name, mtimeMs: stat.mtimeMs }))
                .catch(() => null),
            ),
          );
          for (const item of stats) {
            if (item !== null) superseded.push(item);
          }
        }
        const allowedSuperseded = Math.max(0, maxRetainedBuildDirs - keepNames.size);
        superseded.sort((a, b) => b.mtimeMs - a.mtimeMs);
        return superseded
          .slice(allowedSuperseded)
          .map((item) => NodePath.join(buildRoot, item.name));
      });

      yield* Effect.forEach(
        staleDirs,
        (staleDir) => removeDirectoryWithRetry(staleDir).pipe(Effect.ignore),
        { concurrency: 4, discard: true },
      );
    },
  );

  const readCurrentBuildState = Effect.fn("ManuscriptService.readCurrentBuildState")(function* (
    projectId: ProjectId,
  ) {
    const paper = yield* getPaper(projectId).pipe(Effect.orElseSucceed(() => null));
    const document = paper?.main;
    const row =
      document !== undefined
        ? yield* readBuildRow(projectId, document).pipe(Effect.orElseSucceed(() => undefined))
        : undefined;
    return rowToManuscriptBuild(row, activeProgressForProject(projectId, document), document);
  });

  const failCommandOnExit = Effect.fn("ManuscriptService.failCommandOnExit")(function* (
    cmd: ProjectActorCommand,
    error: PapilotRpcError,
  ) {
    switch (cmd._tag) {
      case "compile":
        yield* cmd.job.reply.fail(error);
        yield* cmd.job.settled.succeed(undefined);
        return;
      case "cancel":
        yield* cmd.reply.succeed({ cancelled: false });
        return;
      case "ensure_paper":
      case "configure_paper":
        yield* cmd.reply.fail(error);
        return;
      case "delete_project":
        yield* cmd.done.succeed(null);
        return;
      default:
        return;
    }
  });

  const makeConflictError = (message = "Compilation was superseded or cancelled.") =>
    new PapilotRpcError({
      code: "conflict",
      message,
    });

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

    const actorInsertPaperIfMissing = Effect.fn("ManuscriptService.actor.insertPaperIfMissing")(
      function* (paper: PaperProject) {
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
            0,
            ${paper.createdAt},
            ${paper.updatedAt}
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

    const actorDeleteProjectRows = Effect.fn("ManuscriptService.actor.deleteProjectRows")(
      function* () {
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
      },
    );

    const actorPerformEnsurePaper = Effect.fn("ManuscriptService.actor.performEnsurePaper")(
      function* (project: ServerExtensions.ServerExtensionProject) {
        const liveProject = yield* host.getProject(project.projectId);
        if (Option.isNone(liveProject)) {
          return { inserted: false, paper: null };
        }
        const existingBefore = yield* getPaper(project.projectId);
        if (existingBefore) {
          return { inserted: false, paper: existingBefore };
        }
        const inspected = yield* Effect.sync(() =>
          inspectPaperImpl(liveProject.value.workspaceRoot),
        );
        if (!inspected.main) {
          return { inserted: false, paper: null };
        }
        const compiler = yield* settings.getCompiler();
        const now = yield* Clock.currentTimeMillis;
        return yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const liveInTx = yield* host.getProject(project.projectId);
              if (Option.isNone(liveInTx)) {
                return { inserted: false, paper: null };
              }
              const existingInTx = yield* getPaper(project.projectId);
              if (existingInTx) {
                return { inserted: false, paper: existingInTx };
              }
              const candidate: PaperProject = {
                projectId: project.projectId,
                main: inspected.main!,
                engine: inspected.engine,
                compiler,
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
      function* (input: PaperProjectConfigureInput) {
        const project = yield* requireProject(input.projectId);
        const inspected = yield* Effect.sync(() => inspectPaperImpl(project.workspaceRoot));
        const defaultCompiler = yield* settings.getCompiler();

        return yield* sql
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
                const resolvedRc = resolveCanonicalFileInside(
                  project.workspaceRoot,
                  input.latexmkrc,
                );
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
                  existing && !input.main
                    ? existing.latexmkrc
                    : (existing?.latexmkrc ?? detectedRc);
                validatedLatexmkrc = candidateRc
                  ? (resolveCanonicalFileInside(project.workspaceRoot, candidateRc)?.relative ??
                    null)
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
              return {
                previousMain: existing?.main ?? null,
                paper,
              };
            }),
          )
          .pipe(Effect.mapError(mapSqlError("configure paper project")));
      },
    );

    // All mutable compile/config lifecycle state stays private to this actor fiber.
    let activeProgress: { readonly document: string; readonly progress: BuildProgress } | null =
      null;

    interface RunningCompileState {
      readonly job: CompileJob;
      readonly paper: PaperProject;
      readonly controller: AbortController;
      readonly buildKey: string;
      readonly outDir: string;
      readonly canonicalWorkspaceRoot: string;
      readonly cwd: string;
      readonly mainFile: string;
      readonly configHash: string;
      readonly initialTreeHash: string;
      readonly outline: OutlineResult;
      readonly baseInputFiles: ReadonlyArray<string>;
      readonly existingRow: ManuscriptBuildRow | undefined;
      readonly preBuildByRawPath: ReadonlyMap<string, DependencyDigest>;
      readonly preBuildByRelative: ReadonlyMap<string, DependencyDigest>;
      readonly buildStartWallMs: number;
      phase: "compiling" | "postprocessing";
      cancelled: boolean;
      progress: BuildProgress;
      lastPublishedStep: string | null;
      lastPublishedPass: number;
      lastPublishedPages: number;
      lastPublishedAt: number;
    }

    let running: RunningCompileState | null = null;
    let pending: CompileJob | null = null;
    let buildingPublished = false;
    let deleting = false;
    let deleteCommitted = false;
    let closed = false;
    const pendingDeletes: Array<OwnedReply<string | null>> = [];

    const actor: ProjectCompileActor = {
      projectId,
      mailbox,
      exited,
      getActiveProgress: (document?: string) => {
        if (!activeProgress) return undefined;
        if (document !== undefined && activeProgress.document !== document) return undefined;
        return activeProgress.progress;
      },
    };

    const resolvePendingDeletes = Effect.fn("ManuscriptService.actor.resolvePendingDeletes")(
      function* (trashDir: string | null = null, error?: PapilotRpcError) {
        while (pendingDeletes.length > 0) {
          const done = pendingDeletes.shift()!;
          if (error) {
            yield* done.fail(error);
          } else {
            yield* done.succeed(trashDir);
          }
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
        if (closed || deleting || !buildingPublished || running !== null || pending !== null) {
          return;
        }
        buildingPublished = false;
        const terminalBuild = yield* readCurrentBuildState(projectId);
        yield* events
          .publish(projectId, {
            type: "build_updated",
            build: terminalBuild,
          })
          .pipe(Effect.ignore);
      },
    );

    const handleControlCommand = Effect.fn("ManuscriptService.actor.handleControlCommand")(
      function* (cmd: ProjectActorCommand) {
        switch (cmd._tag) {
          case "compile": {
            if (closed || deleting) {
              yield* failJob(cmd.job, makeConflictError("Compilation was cancelled."));
              return;
            }
            if (pending !== null) {
              const superseded = pending;
              pending = null;
              yield* failJob(superseded, makeConflictError());
            }
            pending = cmd.job;
            if (running !== null) {
              running.cancelled = true;
              running.controller.abort();
            }
            return;
          }
          case "cancel": {
            let cancelled = false;
            if (pending !== null) {
              const superseded = pending;
              pending = null;
              cancelled = true;
              yield* failJob(superseded, makeConflictError());
            }
            if (running !== null && !running.cancelled) {
              running.cancelled = true;
              running.controller.abort();
              cancelled = true;
            }
            if (running === null && pending === null) {
              yield* flushTerminalIfIdle();
            }
            yield* cmd.reply.succeed({ cancelled });
            return;
          }
          case "interrupt_job": {
            if (pending !== null && pending.id === cmd.jobId) {
              const interrupted = pending;
              pending = null;
              yield* interrupted.settled.succeed(undefined);
              if (running === null) {
                yield* flushTerminalIfIdle();
              }
            } else if (running !== null && running.job.id === cmd.jobId) {
              running.cancelled = true;
              running.controller.abort();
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
              yield* events
                .publish(projectId, { type: "paper_updated", paper })
                .pipe(Effect.ignore);
            }
            yield* cmd.reply.succeed(paper);
            return;
          }
          case "configure_paper": {
            if (closed || deleting) {
              yield* cmd.reply.fail(
                new PapilotRpcError({
                  code: "unavailable",
                  message: "Manuscript service is shutting down.",
                }),
              );
              return;
            }
            const outcome = yield* actorPerformConfigurePaper(cmd.input).pipe(Effect.result);
            if (Result.isFailure(outcome)) {
              yield* cmd.reply.fail(outcome.failure);
              return;
            }
            const { previousMain, paper } = outcome.success;
            if (!closed && !deleting) {
              yield* events
                .publish(projectId, { type: "paper_updated", paper })
                .pipe(Effect.ignore);
            }
            if (previousMain !== null && previousMain !== paper.main) {
              if (pending !== null && pending.paper.main !== paper.main) {
                const superseded = pending;
                pending = null;
                yield* failJob(superseded, makeConflictError());
              }
              if (running !== null && running.paper.main !== paper.main) {
                running.cancelled = true;
                running.controller.abort();
                activeProgress = null;
              }
              buildingPublished = false;
              if (!closed && !deleting) {
                const currentBuild = yield* readCurrentBuildState(projectId);
                yield* events
                  .publish(projectId, { type: "build_updated", build: currentBuild })
                  .pipe(Effect.ignore);
              }
            }
            yield* cmd.reply.succeed(paper);
            return;
          }
          case "delete_project": {
            deleting = true;
            pendingDeletes.push(cmd.done);
            if (pending !== null) {
              const superseded = pending;
              pending = null;
              yield* failJob(superseded, makeConflictError("Compilation was cancelled."));
            }
            buildingPublished = false;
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

    const canStartPending = () => !closed && !deleting && running === null && pending !== null;
    const isActorOpen = () => !closed;

    const tryStartPending = Effect.fn("ManuscriptService.actor.tryStartPending")(function* () {
      while (canStartPending()) {
        const job = pending!;
        pending = null;

        const latestPaper = (yield* getPaper(projectId)) ?? job.paper;
        if (latestPaper.main !== job.paper.main) {
          yield* flushTerminalIfIdle();
          yield* failJob(job, makeConflictError());
          continue;
        }
        const paper = latestPaper;
        const { project } = job;

        // Canonicalize workspaceRoot once so symlinked roots (e.g. macOS /var -> /private/var)
        // never diverge from TeX's recorded PWD or canonical dependency realpaths.
        const canonicalWorkspaceRoot = yield* Effect.promise(() =>
          NodeFS.promises.realpath(project.workspaceRoot).catch(() => null),
        );
        if (!canonicalWorkspaceRoot) {
          yield* flushTerminalIfIdle();
          yield* failJob(
            job,
            new PapilotRpcError({
              code: "invalid_input",
              message: `Workspace directory for project '${projectId}' does not exist.`,
            }),
          );
          continue;
        }

        // Re-validate root document & latexmkrc canonically without sync FS calls.
        const validatedMain = yield* Effect.promise(() =>
          resolveCanonicalFileInsideAsync(canonicalWorkspaceRoot, paper.main),
        );
        if (!validatedMain || !/\.tex$/i.test(validatedMain.relative)) {
          yield* flushTerminalIfIdle();
          yield* failJob(
            job,
            new PapilotRpcError({
              code: "invalid_input",
              message: `Root document '${paper.main}' is missing, not a regular .tex file, or outside the workspace.`,
            }),
          );
          continue;
        }

        let validatedRcRelative: string | null = null;
        if (paper.latexmkrc) {
          const resolvedRc = yield* Effect.promise(() =>
            resolveCanonicalFileInsideAsync(canonicalWorkspaceRoot, paper.latexmkrc!),
          );
          if (!resolvedRc) {
            yield* flushTerminalIfIdle();
            yield* failJob(
              job,
              new PapilotRpcError({
                code: "invalid_input",
                message: `Configured latexmkrc '${paper.latexmkrc}' is missing or resolves outside the project workspace.`,
              }),
            );
            continue;
          }
          validatedRcRelative = resolvedRc.relative;
        }

        const allowShellEscape = false;
        const configHash = yield* Effect.promise(() =>
          computeCompilerConfigHashAsync(paper, canonicalWorkspaceRoot, allowShellEscape),
        );
        const existingRow = yield* readBuildRow(projectId, paper.main);

        const [existingPdfAvailable, existingSynctexAvailable] = yield* Effect.promise(() =>
          Promise.all([
            fileExistsAsync(existingRow?.pdf_path),
            fileExistsAsync(existingRow?.synctex_path),
          ]),
        );
        const requiredCacheFiles = [
          validatedMain.relative,
          ...(validatedRcRelative ? [validatedRcRelative] : []),
        ];
        const cacheFresh =
          !job.force &&
          existingRow !== undefined &&
          existingRow.status === "ready" &&
          existingRow.config_hash === configHash &&
          existingPdfAvailable &&
          (yield* Effect.promise(() =>
            isDependencyManifestFreshAsync(
              canonicalWorkspaceRoot,
              existingRow.deps_json,
              requiredCacheFiles,
            ),
          ));

        if (cacheFresh && existingRow) {
          const cachedBuild = rowToManuscriptBuild(existingRow, undefined, undefined, {
            hasPdf: existingPdfAvailable,
            hasSynctex: existingSynctexAvailable,
          });
          if (buildingPublished && !closed && !deleting) {
            buildingPublished = false;
            const currentBuild = yield* readCurrentBuildState(projectId);
            yield* events
              .publish(projectId, {
                type: "build_updated",
                build: currentBuild,
              })
              .pipe(Effect.ignore);
          }
          yield* succeedJob(job, cachedBuild);
          continue;
        }

        const outline = yield* Effect.sync(() =>
          readOutlineForWorkspace(canonicalWorkspaceRoot, validatedMain.relative),
        );
        const baseInputFiles = [
          ...outlineSourceFiles(outline, validatedMain.relative),
          ...(validatedRcRelative ? [validatedRcRelative] : []),
        ];

        const docRelDir = NodePath.posix.dirname(validatedMain.relative);
        const cwd =
          docRelDir === "."
            ? canonicalWorkspaceRoot
            : NodePath.join(canonicalWorkspaceRoot, docRelDir);
        const mainFile = NodePath.posix.basename(validatedMain.relative);

        // Snapshot known inputs BEFORE TeX starts so mid-build edits or symlink retargets are detected.
        const priorManifest = parseDependencyManifestV3(existingRow?.deps_json ?? null);
        const priorRawPaths =
          priorManifest && priorManifest.cwd === cwd
            ? priorManifest.entries.map((entry) => entry.rawPath)
            : [];
        const baseRawPaths = baseInputFiles.map((rel) =>
          toCwdRawPath(canonicalWorkspaceRoot, cwd, rel),
        );
        const preBuild = yield* Effect.promise(() =>
          buildDependencyManifestAsync(canonicalWorkspaceRoot, cwd, [
            ...baseRawPaths,
            ...priorRawPaths,
          ]),
        );
        const preBuildByRawPath = new Map(
          preBuild.manifest.entries.map((entry) => [entry.rawPath, entry] as const),
        );
        const preBuildByRelative = new Map(
          preBuild.manifest.entries.map((entry) => [entry.relative, entry] as const),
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
        const outDir = NodePath.join(
          host.stateDir,
          "papilot",
          "builds",
          safeSegment(projectId),
          buildKey,
        );
        const latexmkrcArg = validatedRcRelative
          ? NodePath.posix.relative(docRelDir === "." ? "." : docRelDir, validatedRcRelative)
          : null;
        const controller = new AbortController();

        const nextRun: RunningCompileState = {
          job,
          paper,
          controller,
          buildKey,
          outDir,
          canonicalWorkspaceRoot,
          cwd,
          mainFile,
          configHash,
          initialTreeHash,
          outline,
          baseInputFiles,
          existingRow,
          preBuildByRawPath,
          preBuildByRelative,
          buildStartWallMs,
          phase: "compiling",
          cancelled: false,
          progress: initialProgress,
          lastPublishedStep: null,
          lastPublishedPass: -1,
          lastPublishedPages: -1,
          lastPublishedAt: 0,
        };
        running = nextRun;
        activeProgress = { document: paper.main, progress: initialProgress };
        buildingPublished = true;

        yield* events
          .publish(projectId, {
            type: "build_updated",
            build: rowToManuscriptBuild(existingRow, initialProgress, paper.main),
          })
          .pipe(Effect.ignore);

        // Drain any control commands that arrived during or before publishing `building`
        // so a pre-spawn cancel/supersede/root-change prevents spawning TeX at all.
        const queuedBeforeSpawn = yield* Queue.clear(mailbox);
        for (const queuedCmd of queuedBeforeSpawn) {
          yield* handleControlCommand(queuedCmd);
        }

        if (closed || deleting || nextRun.cancelled || pending !== null) {
          running = null;
          activeProgress = null;
          yield* failJob(job, makeConflictError());
          if (deleting) {
            yield* commitPendingDelete();
            return;
          }
          if (pending === null) {
            yield* flushTerminalIfIdle();
          }
          continue;
        }

        const launchCompileRunner = () => {
          let runnerPromise: Promise<CompileResult>;
          try {
            runnerPromise = compileRunner({
              cwd,
              workspaceRoot: canonicalWorkspaceRoot,
              mainFile,
              outDir,
              engine: paper.engine,
              compiler: paper.compiler,
              haltOnError: paper.haltOnError,
              allowShellEscape,
              latexmkrc: latexmkrcArg,
              signal: controller.signal,
              onProgress: (progress) => {
                Queue.offerUnsafe(mailbox, {
                  _tag: "runner_progress",
                  jobId: job.id,
                  progress,
                });
              },
            });
          } catch (error) {
            Queue.offerUnsafe(mailbox, {
              _tag: "runner_exited",
              jobId: job.id,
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
                jobId: job.id,
                outcome: Result.succeed(result),
              });
            },
            (error) => {
              Queue.offerUnsafe(mailbox, {
                _tag: "runner_exited",
                jobId: job.id,
                outcome: Result.fail(classifyCompileError(error)),
              });
            },
          );
        };

        inFlightBuildKeys.add(buildKey);
        yield* Effect.sync(launchCompileRunner);
        return;
      }
    });

    const cleanupAbandonedRun = Effect.fn("ManuscriptService.actor.cleanupAbandonedRun")(function* (
      activeRun: RunningCompileState,
      error: PapilotRpcError,
    ) {
      inFlightBuildKeys.delete(activeRun.buildKey);
      running = null;
      activeProgress = null;
      yield* removeDirectoryWithRetry(activeRun.outDir).pipe(Effect.ignore);
      yield* pruneSupersededBuildDirs(projectId).pipe(Effect.ignore);
      if (deleting) {
        yield* failJob(activeRun.job, error);
        yield* commitPendingDelete();
        return;
      }
      if (pending === null) {
        yield* flushTerminalIfIdle();
      }
      yield* failJob(activeRun.job, error);
      if (pending !== null) {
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
          if (!closed && !deleting && running === null && pending !== null) {
            yield* tryStartPending();
          }
          return;
        }

        case "runner_progress": {
          if (
            closed ||
            deleting ||
            running === null ||
            running.job.id !== cmd.jobId ||
            running.phase !== "compiling" ||
            running.cancelled
          ) {
            return;
          }
          running.progress = cmd.progress;
          activeProgress = { document: running.paper.main, progress: cmd.progress };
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
            yield* events
              .publish(projectId, { type: "build_progress", progress: cmd.progress })
              .pipe(Effect.ignore);
          }
          return;
        }

        case "runner_exited": {
          if (running === null || running.job.id !== cmd.jobId) {
            return;
          }
          const activeRun = running;

          if (
            !closed &&
            !deleting &&
            !activeRun.cancelled &&
            Result.isSuccess(cmd.outcome) &&
            (activeRun.progress.step !== activeRun.lastPublishedStep ||
              activeRun.progress.pass !== activeRun.lastPublishedPass ||
              activeRun.progress.pages !== activeRun.lastPublishedPages)
          ) {
            activeRun.lastPublishedStep = activeRun.progress.step;
            activeRun.lastPublishedPass = activeRun.progress.pass;
            activeRun.lastPublishedPages = activeRun.progress.pages;
            yield* events
              .publish(projectId, { type: "build_progress", progress: activeRun.progress })
              .pipe(Effect.ignore);
          }

          if (closed || deleting || activeRun.cancelled || pending !== null) {
            yield* cleanupAbandonedRun(activeRun, makeConflictError());
            return;
          }

          if (Result.isFailure(cmd.outcome)) {
            const err = cmd.outcome.failure;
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
                new PapilotRpcError({
                  code: "internal_error",
                  message: `LaTeX compiler runner failed: ${err.message}`,
                }),
              );
              return;
            }

            const failureId = nextId();
            const details = err.details;
            const logText = err.log;
            const logPath = NodePath.join(
              activeRun.outDir,
              `${NodePath.posix.basename(activeRun.mainFile, ".tex")}.log`,
            );
            if (logText && !NodeFS.existsSync(logPath)) {
              yield* Effect.promise(() =>
                NodeFS.promises
                  .mkdir(activeRun.outDir, { recursive: true })
                  .then(() => NodeFS.promises.writeFile(logPath, logText, "utf8"))
                  .catch(() => undefined),
              );
            }
            const collected = logText
              ? collectProblems(logText, {
                  cwd: activeRun.cwd,
                  root: activeRun.job.project.workspaceRoot,
                  sourceDir: activeRun.paper.sourceDir,
                  outDir: activeRun.outDir,
                })
              : [];
            const rawProblems: BuildProblem[] = sortProblems(
              collected.length > 0
                ? collected.map(({ source: _source, occurrence: _occ, ...problem }) => problem)
                : fallbackDiagnosticProblems(details.length > 0 ? details : [err.message]),
            );
            const failedAt = yield* Clock.currentTimeMillis;
            const failedRow: ManuscriptBuildRow = {
              project_id: projectId,
              document: activeRun.paper.main,
              build_key: activeRun.buildKey,
              status: "failed",
              tree_hash: activeRun.initialTreeHash,
              config_hash: activeRun.configHash,
              deps_json: null,
              pdf_path: activeRun.existingRow?.pdf_path ?? null,
              synctex_path: activeRun.existingRow?.synctex_path ?? null,
              log_path: NodeFS.existsSync(logPath) ? logPath : null,
              pages_json: activeRun.existingRow?.pages_json ?? null,
              problems_json: toJsonString(rawProblems),
              error: err.message,
              failure_id: failureId,
              built_at: activeRun.existingRow?.built_at ?? null,
              updated_at: failedAt,
            };
            yield* actorSaveBuildRow(failedRow);
            inFlightBuildKeys.delete(activeRun.buildKey);
            running = null;
            activeProgress = null;
            buildingPublished = false;

            const currentPaper = yield* getPaper(projectId).pipe(Effect.orElseSucceed(() => null));
            const currentBuild = yield* readCurrentBuildState(projectId);
            if (!closed && !deleting) {
              yield* events
                .publish(projectId, { type: "build_updated", build: currentBuild })
                .pipe(Effect.ignore);
              if (currentPaper?.main === activeRun.paper.main) {
                yield* events
                  .publish(projectId, {
                    type: "problems_updated",
                    problems: countProblems(rawProblems),
                  })
                  .pipe(Effect.ignore);
              }
            }
            yield* pruneSupersededBuildDirs(projectId).pipe(Effect.ignore);
            yield* succeedJob(activeRun.job, rowToManuscriptBuild(failedRow));
            if (pending !== null) {
              yield* tryStartPending();
            }
            return;
          }

          // Run post-processing off the actor loop so cancel/supersede/root-change can arrive
          // before SQLite commit and abort committing `ready`.
          activeRun.phase = "postprocessing";
          const compiled = cmd.outcome.success;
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
                root: activeRun.job.project.workspaceRoot,
                sourceDir: activeRun.paper.sourceDir,
                outDir: activeRun.outDir,
              });
              const locatedProblems: BuildProblem[] =
                compiled.synctexPath && pages.length > 0 && parsedProblems.length > 0
                  ? yield* Effect.sync(() =>
                      locateProblems(
                        parsedProblems,
                        compiled.pdfPath,
                        makePageGeometryLookup(pages),
                        undefined,
                        { root: activeRun.job.project.workspaceRoot, cwd: activeRun.cwd },
                      ),
                    )
                  : parsedProblems.map(
                      ({ source: _source, occurrence: _occ, ...problem }) => problem,
                    );
              const sortedProblems = sortProblems(locatedProblems);
              const manifestCwd = yield* Effect.promise(() =>
                NodeFS.promises
                  .realpath(compiled.dependencyCwd ?? activeRun.cwd)
                  .catch(() => activeRun.cwd),
              );
              const baseRawPaths = activeRun.baseInputFiles.map((rel) =>
                toCwdRawPath(activeRun.canonicalWorkspaceRoot, manifestCwd, rel),
              );
              const compiledRawPaths =
                compiled.recordedInputs !== undefined
                  ? compiled.recordedInputs.map((entry) => entry.rawPath)
                  : compiled.dependencies.map((rel) =>
                      toCwdRawPath(activeRun.canonicalWorkspaceRoot, manifestCwd, rel),
                    );
              const postBuild = yield* Effect.promise(() =>
                buildDependencyManifestAsync(activeRun.canonicalWorkspaceRoot, manifestCwd, [
                  ...baseRawPaths,
                  ...compiledRawPaths,
                ]),
              );
              return {
                compiled,
                pages,
                sortedProblems,
                postBuild,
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
                    jobId: activeRun.job.id,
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
          if (running === null || running.job.id !== cmd.jobId) {
            return;
          }
          const activeRun = running;

          // Check cancel/supersede/delete/shutdown under the actor BEFORE committing `ready`.
          if (closed || deleting || activeRun.cancelled || pending !== null) {
            yield* cleanupAbandonedRun(activeRun, makeConflictError());
            return;
          }

          if (Result.isFailure(cmd.outcome)) {
            yield* cleanupAbandonedRun(activeRun, cmd.outcome.failure);
            return;
          }

          const { compiled, pages, sortedProblems, postBuild } = cmd.outcome.success;
          const postBuildManifest = postBuild.manifest;

          // Detect edits, deletions, symlink retargets, escapes, missing recorder, or unreadable deps.
          const hasUnresolvableRecordedDeps =
            compiled.dependenciesCacheable === false ||
            (compiled.unresolvableDependencies?.length ?? 0) > 0;
          let modifiedDuringBuild =
            hasUnresolvableRecordedDeps ||
            postBuild.missingOrUnreadable.length > 0 ||
            postBuildManifest.entries.length === 0;
          if (!modifiedDuringBuild) {
            const postBuildRelatives = new Set(
              postBuildManifest.entries.map((entry) => entry.relative),
            );
            for (const baseFile of activeRun.baseInputFiles) {
              if (activeRun.preBuildByRelative.has(baseFile) && !postBuildRelatives.has(baseFile)) {
                modifiedDuringBuild = true;
                break;
              }
            }
          }
          if (!modifiedDuringBuild) {
            const buildStartMsBig = BigInt(activeRun.buildStartWallMs);
            for (const entry of postBuildManifest.entries) {
              const preEntry = activeRun.preBuildByRawPath.get(entry.rawPath);
              if (preEntry !== undefined) {
                if (entry.realPath !== preEntry.realPath || !fingerprintsMatch(entry, preEntry)) {
                  modifiedDuringBuild = true;
                  break;
                }
                continue;
              }
              const preByRel = activeRun.preBuildByRelative.get(entry.relative);
              if (preByRel !== undefined) {
                if (!fingerprintsMatch(entry, preByRel)) {
                  modifiedDuringBuild = true;
                  break;
                }
                continue;
              }
              if (
                activeRun.buildStartWallMs > 0 &&
                (BigInt(entry.mtimeNs) / 1_000_000n > buildStartMsBig ||
                  BigInt(entry.ctimeNs) / 1_000_000n > buildStartMsBig)
              ) {
                modifiedDuringBuild = true;
                break;
              }
            }
          }

          const treeHash = modifiedDuringBuild ? null : hashDependencyManifest(postBuildManifest);
          const depsJson = modifiedDuringBuild ? "[]" : toJsonString(postBuildManifest);
          const builtAt = yield* Clock.currentTimeMillis;
          const readyRow: ManuscriptBuildRow = {
            project_id: projectId,
            document: activeRun.paper.main,
            build_key: activeRun.buildKey,
            status: "ready",
            tree_hash: treeHash,
            config_hash: activeRun.configHash,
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
          yield* actorSaveBuildRow(readyRow);
          inFlightBuildKeys.delete(activeRun.buildKey);
          running = null;
          activeProgress = null;
          buildingPublished = false;

          const currentPaper = yield* getPaper(projectId).pipe(Effect.orElseSucceed(() => null));
          const currentBuild = yield* readCurrentBuildState(projectId);
          if (!closed && !deleting) {
            yield* events
              .publish(projectId, { type: "build_updated", build: currentBuild })
              .pipe(Effect.ignore);
            if (currentPaper?.main === activeRun.paper.main) {
              yield* events
                .publish(projectId, {
                  type: "problems_updated",
                  problems: countProblems(sortedProblems),
                })
                .pipe(Effect.ignore);
              yield* events
                .publish(projectId, { type: "outline_updated", outline: activeRun.outline })
                .pipe(Effect.ignore);
            }
          }
          yield* pruneSupersededBuildDirs(projectId).pipe(Effect.ignore);
          const [readyHasPdf, readyHasSynctex] = yield* Effect.promise(() =>
            Promise.all([
              fileExistsAsync(readyRow.pdf_path),
              fileExistsAsync(readyRow.synctex_path),
            ]),
          );
          yield* succeedJob(
            activeRun.job,
            rowToManuscriptBuild(readyRow, undefined, undefined, {
              hasPdf: readyHasPdf,
              hasSynctex: readyHasSynctex,
            }),
          );
          if (pending !== null) {
            yield* tryStartPending();
          }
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
                inFlightBuildKeys.delete(activeRun.buildKey);
                running = null;
                activeProgress = null;
                yield* failJob(activeRun.job, err);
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
            inFlightBuildKeys.delete(activeRun.buildKey);
            yield* failJob(activeRun.job, exitError);
          }
          if (pending !== null) {
            const superseded = pending;
            pending = null;
            yield* failJob(superseded, exitError);
          }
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
    const existing = projectActors.get(projectId);
    if (existing) {
      return existing;
    }
    return yield* startProjectActor(projectId);
  });

  const enqueueCommand = Effect.fn("ManuscriptService.enqueueCommand")(function* (
    projectId: ProjectId,
    command: ProjectActorCommand,
  ) {
    if (serviceClosed) return null;
    for (let attempt = 0; attempt < 4; attempt++) {
      if (serviceClosed) return null;
      const actor = yield* getOrStartActor(projectId);
      if (Queue.offerUnsafe(actor.mailbox, command)) {
        return actor;
      }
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
      yield* reply.fail(
        new PapilotRpcError({
          code: "unavailable",
          message: "Manuscript service is shutting down.",
        }),
      );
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
    const existing = yield* getPaper(project.projectId);
    if (existing) return existing;
    return yield* dispatchActorRequest<PaperProject | null>(project.projectId, (reply) => ({
      _tag: "ensure_paper",
      project,
      reply,
    }));
  });

  const configurePaper = Effect.fn("ManuscriptService.configurePaper")(function* (
    input: PaperProjectConfigureInput,
  ) {
    yield* requireProject(input.projectId);
    return yield* dispatchActorRequest<PaperProject>(input.projectId, (reply) => ({
      _tag: "configure_paper",
      input,
      reply,
    }));
  });

  const detectPaper = Effect.fn("ManuscriptService.detectPaper")(function* (projectId: ProjectId) {
    const project = yield* requireProject(projectId);
    const inspected = yield* Effect.sync(() => inspectPaperImpl(project.workspaceRoot));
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

  const cancelCompile = Effect.fn("ManuscriptService.cancelCompile")(function* (
    projectId: ProjectId,
  ) {
    const actor = projectActors.get(projectId);
    if (!actor || serviceClosed) {
      return { cancelled: false };
    }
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

    const replyDeferred = yield* Deferred.make<ManuscriptBuild, PapilotRpcError>();
    const settledDeferred = yield* Deferred.make<void, PapilotRpcError>();
    const reply = registerOwnedReply(input.projectId, replyDeferred);
    const settled = registerOwnedReply(input.projectId, settledDeferred, () =>
      Deferred.succeed(settledDeferred, undefined).pipe(Effect.ignore),
    );
    const job: CompileJob = {
      id: ++nextJobId,
      project,
      paper,
      force: Boolean(input.force),
      reply,
      settled,
    };

    const actor = yield* enqueueCommand(input.projectId, {
      _tag: "compile",
      job,
    });
    if (!actor) {
      yield* failJob(job, makeConflictError("Compilation was cancelled."));
      return yield* Deferred.await(replyDeferred);
    }

    return yield* Deferred.await(replyDeferred).pipe(
      Effect.onInterrupt(() =>
        Effect.gen(function* () {
          const actor = projectActors.get(input.projectId);
          if (actor) {
            Queue.offerUnsafe(actor.mailbox, {
              _tag: "interrupt_job",
              jobId: job.id,
            });
          }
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
      document,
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
        let minSequence = snapshot.sequence;
        const liveWithResync = live.pipe(
          Stream.flatMap((event): Stream.Stream<ManuscriptStreamEvent, PapilotRpcError> => {
            if (event.type === "resync") {
              return Stream.unwrap(
                Effect.gen(function* () {
                  const fresh = yield* getSnapshot(input);
                  minSequence = Math.max(minSequence, fresh.sequence);
                  const freshEvent: ManuscriptStreamEvent = {
                    type: "snapshot",
                    sequence: fresh.sequence,
                    snapshot: fresh,
                  };
                  return Stream.fromArray<ManuscriptStreamEvent>([event, freshEvent]);
                }),
              );
            }
            if (event.sequence <= minSequence) {
              return Stream.empty;
            }
            return Stream.make(event);
          }),
        );
        return Stream.concat(Stream.make(initial), liveWithResync);
      }),
    );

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
