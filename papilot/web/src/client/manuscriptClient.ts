export type ManuscriptRect = readonly [number, number, number, number];

export type AnnotationColorGroup = "yellow" | "green" | "purple" | "orange" | "red";

export type AnnotationKind = "text" | "region" | "point" | "delete";

export interface ManuscriptAnnotation {
  readonly id: string;
  readonly page: number;
  readonly rect: ManuscriptRect;
  readonly rects: ReadonlyArray<ManuscriptRect>;
  readonly quote: string;
  readonly comment: string;
  readonly kind: AnnotationKind;
  readonly group?: AnnotationColorGroup | undefined;
  readonly stamp?: string | undefined;
  readonly buildKey?: string | undefined;
  /** The LaTeX lines SyncTeX mapped the note to, when known. */
  readonly source?: ManuscriptSourceRange | undefined;
  /** The note's text could not be found in the latest build, so it has no place on its pages. */
  readonly detached?: boolean | undefined;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ManuscriptSourceRange {
  readonly file: string;
  readonly lines: readonly [number, number];
  readonly excerpt?: string | undefined;
}

export interface CreateAnnotationInput {
  readonly page: number;
  readonly rect: ManuscriptRect;
  readonly rects: ReadonlyArray<ManuscriptRect>;
  readonly quote: string;
  readonly comment: string;
  readonly kind: AnnotationKind;
  readonly group?: AnnotationColorGroup | undefined;
  readonly stamp?: string | undefined;
}

export interface UpdateAnnotationInput {
  readonly comment?: string | undefined;
  readonly group?: AnnotationColorGroup | null | undefined;
}

export type BuildStatusKind = "idle" | "building" | "ready" | "failed" | "unknown";

export type BuildProgressPhase = "compiling" | "running-latex" | "bibliography" | "finalizing";

export interface BuildProgress {
  readonly phase: string;
  readonly phaseCode?: BuildProgressPhase | undefined;
  readonly engine?: string | undefined;
  readonly pass?: number | undefined;
  readonly totalPasses?: number | undefined;
  readonly detail?: string | undefined;
  readonly progress?: number | undefined;
  readonly startedAt: number;
}

export type BuildProblemSeverity = "error" | "warning" | "minor";

export interface BuildProblem {
  readonly id: string;
  readonly severity: BuildProblemSeverity;
  readonly kind: string;
  readonly message: string;
  readonly file?: string | undefined;
  readonly line?: number | undefined;
  readonly page?: number | undefined;
  readonly rect?: ManuscriptRect | undefined;
  readonly count?: number | undefined;
}

export interface ManuscriptBuildState {
  readonly status: BuildStatusKind;
  readonly buildKey: string | null;
  readonly progress: BuildProgress | null;
  readonly problems: ReadonlyArray<BuildProblem>;
  readonly error: string | null;
  readonly updatedAt: string;
}

export interface OutlineItem {
  readonly id: string;
  readonly title: string;
  readonly page: number;
  readonly level: number;
}

export interface ManuscriptClient {
  loadPdfBytes(projectId: string | null, buildKey?: string | null): Promise<ArrayBuffer>;
  getBuildState(projectId: string | null): ManuscriptBuildState;
  subscribeBuildState(
    projectId: string | null,
    listener: (state: ManuscriptBuildState) => void,
  ): () => void;
  compile(projectId: string | null): Promise<ManuscriptBuildState>;
  listAnnotations(projectId: string | null): ReadonlyArray<ManuscriptAnnotation>;
  subscribeAnnotations(
    projectId: string | null,
    listener: (annotations: ReadonlyArray<ManuscriptAnnotation>) => void,
  ): () => void;
  createAnnotation(
    projectId: string | null,
    input: CreateAnnotationInput,
  ): Promise<ManuscriptAnnotation>;
  updateAnnotation(
    projectId: string | null,
    id: string,
    patch: UpdateAnnotationInput,
  ): Promise<ManuscriptAnnotation | null>;
  deleteAnnotation(projectId: string | null, id: string): Promise<boolean>;
  restoreAnnotation(
    projectId: string | null,
    annotation: ManuscriptAnnotation,
  ): Promise<ManuscriptAnnotation>;
  /** Headings placed on the pages of `buildKey`, or of the latest build. */
  getOutline(
    projectId: string | null,
    buildKey?: string | null,
  ): Promise<ReadonlyArray<OutlineItem>>;
}

let activeClient: ManuscriptClient | null = null;
const clientListeners = new Set<() => void>();

export function setManuscriptClient(client: ManuscriptClient | null): void {
  activeClient = client;
  for (const listener of clientListeners) {
    listener();
  }
}

export function getActiveManuscriptClient(): ManuscriptClient | null {
  return activeClient;
}

export function subscribeActiveManuscriptClient(listener: () => void): () => void {
  clientListeners.add(listener);
  return () => {
    clientListeners.delete(listener);
  };
}
