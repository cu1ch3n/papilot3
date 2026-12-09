import type {
  Annotation,
  BuildProblem as ServerBuildProblem,
  BuildProgress as ServerBuildProgress,
} from "@papilot/contracts";

import type {
  AnnotationKind,
  BuildProblem,
  BuildProgress,
  ManuscriptAnnotation,
} from "./manuscriptClient";

export const toIso = (ms: number | undefined) => new Date(ms ?? Date.now()).toISOString();

const PROGRESS_PHASE: Record<ServerBuildProgress["step"], BuildProgress["phaseCode"]> = {
  tex: "running-latex",
  bibliography: "bibliography",
  pdf: "finalizing",
};

export function toProgress(progress: ServerBuildProgress | undefined): BuildProgress | null {
  if (!progress) return null;
  return {
    phase: progress.step,
    phaseCode: PROGRESS_PHASE[progress.step],
    pass: progress.pass,
    ...(progress.total ? { progress: Math.min(1, progress.pages / progress.total) } : {}),
    startedAt: progress.startedAt,
  };
}

export function toProblems(problems: ReadonlyArray<ServerBuildProblem>): BuildProblem[] {
  return problems.map((problem, index) => ({
    id: `${index}:${problem.kind}:${problem.file ?? ""}:${problem.line ?? ""}`,
    severity: problem.severity,
    kind: problem.kind,
    message: problem.message,
    ...(problem.file !== undefined ? { file: problem.file } : {}),
    ...(problem.line !== undefined ? { line: problem.line } : {}),
    ...(problem.page !== undefined ? { page: problem.page } : {}),
    ...(problem.rect !== undefined ? { rect: problem.rect } : {}),
    ...(problem.count !== undefined ? { count: problem.count } : {}),
  }));
}

export const fromServerKind = (kind: Annotation["kind"]): AnnotationKind =>
  kind === "rect" ? "region" : kind;
export const toServerKind = (kind: AnnotationKind): Annotation["kind"] =>
  kind === "region" ? "rect" : kind;

export function toManuscriptAnnotation(annotation: Annotation): ManuscriptAnnotation {
  return {
    id: annotation.id,
    page: annotation.page,
    rect: annotation.rect,
    rects: annotation.rects ?? [annotation.rect],
    quote: annotation.quote,
    comment: annotation.comment,
    kind: fromServerKind(annotation.kind),
    group: annotation.group === "blue" ? "yellow" : annotation.group,
    stamp: annotation.stamp,
    buildKey: annotation.key,
    source: annotation.source ?? undefined,
    ...(annotation.detached ? { detached: true } : {}),
    createdAt: toIso(annotation.createdAt),
    updatedAt: toIso(annotation.updatedAt),
  };
}
