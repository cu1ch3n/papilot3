import samplePaperPdfUrl from "../fixtures/sample-paper.pdf?url";
import type {
  BuildProblem,
  CreateAnnotationInput,
  ManuscriptAnnotation,
  ManuscriptBuildState,
  ManuscriptClient,
  OutlineItem,
  UpdateAnnotationInput,
} from "./manuscriptClient";

const DEFAULT_PROJECT_KEY = "__fixture__";

const DEFAULT_OUTLINE: ReadonlyArray<OutlineItem> = [
  { id: "sec-1", title: "1 Philosophy: the page comes first", page: 1, level: 0 },
  { id: "sec-2", title: "2 A note has a precise address", page: 2, level: 0 },
  { id: "sec-3", title: "3 Render first. Review. Then apply.", page: 2, level: 0 },
];

const DEFAULT_PROBLEMS: ReadonlyArray<BuildProblem> = [
  {
    id: "prob-1",
    severity: "warning",
    kind: "citation",
    message: "Citation 'papilot2026' on page 1 undefined",
    file: "main.tex",
    line: 33,
    page: 0,
    rect: [0.09, 0.54, 0.72, 0.58],
  },
  {
    id: "prob-2",
    severity: "minor",
    kind: "overfull",
    message: "Overfull \\hbox (4.2pt too wide) in paragraph at lines 75--79",
    file: "main.tex",
    line: 77,
    page: 1,
    rect: [0.12, 0.41, 0.88, 0.47],
    count: 1,
  },
];

const INITIAL_ANNOTATIONS: ReadonlyArray<ManuscriptAnnotation> = [
  {
    id: "fixture-note-1",
    page: 0,
    rect: [0.09, 0.14, 0.78, 0.21],
    rects: [[0.09, 0.14, 0.78, 0.21]],
    quote: "Write on the page your readers will see.",
    comment: "Sharpen the opening claim so the LaTeX workflow is immediately clear.",
    kind: "text",
    group: "yellow",
    buildKey: "fixture-v1",
    createdAt: "2026-12-08T09:00:00.000Z",
    updatedAt: "2026-12-08T09:00:00.000Z",
  },
];

export interface FixtureManuscriptClientOptions {
  readonly pdfUrl?: string;
  readonly pdfBytes?: () => Promise<ArrayBuffer>;
  readonly initialBuildState?: Partial<ManuscriptBuildState>;
  readonly initialAnnotations?: ReadonlyArray<ManuscriptAnnotation>;
  readonly outline?: ReadonlyArray<OutlineItem>;
  readonly compileDelayMs?: number;
}

interface ProjectFixtureBucket {
  buildState: ManuscriptBuildState;
  annotations: ReadonlyArray<ManuscriptAnnotation>;
  buildListeners: Set<(state: ManuscriptBuildState) => void>;
  annotationListeners: Set<(annotations: ReadonlyArray<ManuscriptAnnotation>) => void>;
  buildRevision: number;
  nextNoteId: number;
}

export function createFixtureManuscriptClient(
  options: FixtureManuscriptClientOptions = {},
): ManuscriptClient {
  const buckets = new Map<string, ProjectFixtureBucket>();
  const pdfUrl = options.pdfUrl ?? samplePaperPdfUrl;
  const compileDelayMs = options.compileDelayMs ?? 240;
  const outline = options.outline ?? DEFAULT_OUTLINE;

  const getBucket = (projectId: string | null): ProjectFixtureBucket => {
    const key = projectId ?? DEFAULT_PROJECT_KEY;
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = {
        buildState: {
          status: "ready",
          buildKey: "fixture-v1",
          progress: null,
          problems: DEFAULT_PROBLEMS,
          error: null,
          updatedAt: "2026-12-08T09:00:00.000Z",
          ...options.initialBuildState,
        },
        annotations: [...(options.initialAnnotations ?? INITIAL_ANNOTATIONS)],
        buildListeners: new Set(),
        annotationListeners: new Set(),
        buildRevision: 1,
        nextNoteId: 2,
      };
      buckets.set(key, bucket);
    }
    return bucket;
  };

  const emitBuild = (bucket: ProjectFixtureBucket) => {
    for (const listener of bucket.buildListeners) {
      listener(bucket.buildState);
    }
  };

  const emitAnnotations = (bucket: ProjectFixtureBucket) => {
    for (const listener of bucket.annotationListeners) {
      listener(bucket.annotations);
    }
  };

  return {
    async loadPdfBytes(): Promise<ArrayBuffer> {
      if (options.pdfBytes) {
        return options.pdfBytes();
      }
      const response = await fetch(pdfUrl);
      if (!response.ok) {
        throw new Error(`Failed to load fixture PDF (${response.status})`);
      }
      return response.arrayBuffer();
    },

    getBuildState(projectId: string | null): ManuscriptBuildState {
      return getBucket(projectId).buildState;
    },

    subscribeBuildState(
      projectId: string | null,
      listener: (state: ManuscriptBuildState) => void,
    ): () => void {
      const bucket = getBucket(projectId);
      bucket.buildListeners.add(listener);
      return () => {
        bucket.buildListeners.delete(listener);
      };
    },

    async compile(projectId: string | null): Promise<ManuscriptBuildState> {
      const bucket = getBucket(projectId);
      const startedAt = Date.now();
      bucket.buildState = {
        ...bucket.buildState,
        status: "building",
        error: null,
        progress: {
          phase: "running-latex",
          phaseCode: "running-latex",
          engine: "pdflatex",
          pass: 1,
          totalPasses: 2,
          detail: "main.tex",
          progress: 0.45,
          startedAt,
        },
      };
      emitBuild(bucket);

      if (compileDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, compileDelayMs));
      }

      bucket.buildRevision += 1;
      const nowIso = new Date().toISOString();
      bucket.buildState = {
        status: "ready",
        buildKey: `fixture-v${bucket.buildRevision}`,
        progress: null,
        problems: bucket.buildState.problems,
        error: null,
        updatedAt: nowIso,
      };
      emitBuild(bucket);
      return bucket.buildState;
    },

    listAnnotations(projectId: string | null): ReadonlyArray<ManuscriptAnnotation> {
      return getBucket(projectId).annotations;
    },

    subscribeAnnotations(
      projectId: string | null,
      listener: (annotations: ReadonlyArray<ManuscriptAnnotation>) => void,
    ): () => void {
      const bucket = getBucket(projectId);
      bucket.annotationListeners.add(listener);
      return () => {
        bucket.annotationListeners.delete(listener);
      };
    },

    async createAnnotation(
      projectId: string | null,
      input: CreateAnnotationInput,
    ): Promise<ManuscriptAnnotation> {
      const bucket = getBucket(projectId);
      const nowIso = new Date().toISOString();
      const annotation: ManuscriptAnnotation = {
        id: `note-${bucket.nextNoteId++}`,
        page: input.page,
        rect: input.rect,
        rects: input.rects,
        quote: input.quote,
        comment: input.comment,
        kind: input.kind,
        ...(input.group !== undefined ? { group: input.group } : {}),
        ...(input.stamp !== undefined ? { stamp: input.stamp } : {}),
        ...(bucket.buildState.buildKey !== null ? { buildKey: bucket.buildState.buildKey } : {}),
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      bucket.annotations = [...bucket.annotations, annotation];
      emitAnnotations(bucket);
      return annotation;
    },

    async updateAnnotation(
      projectId: string | null,
      id: string,
      patch: UpdateAnnotationInput,
    ): Promise<ManuscriptAnnotation | null> {
      const bucket = getBucket(projectId);
      let updated: ManuscriptAnnotation | null = null;
      bucket.annotations = bucket.annotations.map((item) => {
        if (item.id !== id) return item;
        const nextGroup = patch.group === null ? undefined : (patch.group ?? item.group);
        updated = {
          ...item,
          comment: patch.comment ?? item.comment,
          ...(nextGroup !== undefined ? { group: nextGroup } : { group: undefined }),
          updatedAt: new Date().toISOString(),
        };
        return updated;
      });
      if (updated !== null) {
        emitAnnotations(bucket);
      }
      return updated;
    },

    async deleteAnnotation(projectId: string | null, id: string): Promise<boolean> {
      const bucket = getBucket(projectId);
      const next = bucket.annotations.filter((item) => item.id !== id);
      if (next.length === bucket.annotations.length) return false;
      bucket.annotations = next;
      emitAnnotations(bucket);
      return true;
    },

    async restoreAnnotation(
      projectId: string | null,
      annotation: ManuscriptAnnotation,
    ): Promise<ManuscriptAnnotation> {
      const bucket = getBucket(projectId);
      const exists = bucket.annotations.some((item) => item.id === annotation.id);
      if (!exists) {
        bucket.annotations = [...bucket.annotations, annotation];
        emitAnnotations(bucket);
      }
      return annotation;
    },

    async getOutline(): Promise<ReadonlyArray<OutlineItem>> {
      return outline;
    },
  };
}

let defaultFixtureClient: ManuscriptClient | null = null;

export function getDefaultFixtureManuscriptClient(): ManuscriptClient {
  defaultFixtureClient ??= createFixtureManuscriptClient();
  return defaultFixtureClient;
}
