import { ProjectId, ThreadId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

export const NormalizedRect = Schema.Tuple([
  Schema.Number,
  Schema.Number,
  Schema.Number,
  Schema.Number,
]);
export type NormalizedRect = typeof NormalizedRect.Type;

export const PageDimensions = Schema.Tuple([Schema.Number, Schema.Number]);
export type PageDimensions = typeof PageDimensions.Type;

export const BuildProgressStep = Schema.Literals(["tex", "bibliography", "pdf"]);
export type BuildProgressStep = typeof BuildProgressStep.Type;

export const BuildProgress = Schema.Struct({
  step: BuildProgressStep,
  pass: Schema.Number,
  pages: Schema.Number,
  total: Schema.NullOr(Schema.Number),
  startedAt: Schema.Number,
});
export type BuildProgress = typeof BuildProgress.Type;

export const BuildProblemKind = Schema.Literals([
  "error",
  "missing-file",
  "reference",
  "citation",
  "label",
  "glyph",
  "overfull",
  "other",
]);
export type BuildProblemKind = typeof BuildProblemKind.Type;

export const BuildProblemSeverity = Schema.Literals(["error", "warning", "minor"]);
export type BuildProblemSeverity = typeof BuildProblemSeverity.Type;

export const BuildProblem = Schema.Struct({
  kind: BuildProblemKind,
  severity: BuildProblemSeverity,
  message: Schema.String,
  key: Schema.optionalKey(Schema.String),
  file: Schema.optionalKey(Schema.String),
  line: Schema.optionalKey(Schema.Number),
  end: Schema.optionalKey(Schema.Number),
  amount: Schema.optionalKey(Schema.Number),
  count: Schema.optionalKey(Schema.Number),
  page: Schema.optionalKey(Schema.Number),
  rect: Schema.optionalKey(NormalizedRect),
});
export type BuildProblem = typeof BuildProblem.Type;

export const BuildProblemCounts = Schema.Struct({
  errors: Schema.Number,
  warnings: Schema.Number,
  minor: Schema.Number,
});
export type BuildProblemCounts = typeof BuildProblemCounts.Type;

export function countProblems(
  problems: ReadonlyArray<Pick<BuildProblem, "severity" | "kind" | "key">>,
): BuildProblemCounts {
  let errors = 0;
  let warnings = 0;
  let minor = 0;
  const labels = new Set<string>();
  for (const problem of problems) {
    if (problem.kind === "label" && problem.key) {
      if (labels.has(problem.key)) continue;
      labels.add(problem.key);
    }
    if (problem.severity === "error") errors += 1;
    else if (problem.severity === "warning") warnings += 1;
    else minor += 1;
  }
  return { errors, warnings, minor };
}

export const ManuscriptBuildStatus = Schema.Literals(["idle", "building", "ready", "failed"]);
export type ManuscriptBuildStatus = typeof ManuscriptBuildStatus.Type;

export const ManuscriptBuild = Schema.Struct({
  status: ManuscriptBuildStatus,
  key: Schema.optionalKey(Schema.String),
  pages: Schema.optionalKey(Schema.Array(PageDimensions)),
  builtAt: Schema.optionalKey(Schema.Number),
  error: Schema.optionalKey(Schema.String),
  failureId: Schema.optionalKey(Schema.String),
  current: Schema.Boolean,
  problems: Schema.optionalKey(BuildProblemCounts),
  progress: Schema.optionalKey(BuildProgress),
  document: Schema.optionalKey(Schema.String),
  pdfUrl: Schema.optionalKey(Schema.String),
  synctexUrl: Schema.optionalKey(Schema.String),
});
export type ManuscriptBuild = typeof ManuscriptBuild.Type;

export const ManuscriptProblems = Schema.Struct({
  status: ManuscriptBuildStatus,
  key: Schema.optionalKey(Schema.String),
  failureId: Schema.optionalKey(Schema.String),
  problems: Schema.Array(BuildProblem),
  log: Schema.Boolean,
});
export type ManuscriptProblems = typeof ManuscriptProblems.Type;

export const ManuscriptCompileInput = Schema.Struct({
  projectId: ProjectId,
  /** Compile the thread's checkout: its worktree when it has one, else the project root. */
  threadId: Schema.optionalKey(ThreadId),
  document: Schema.optionalKey(Schema.String),
  force: Schema.optionalKey(Schema.Boolean),
});
export type ManuscriptCompileInput = typeof ManuscriptCompileInput.Type;

export const ManuscriptChooseDocumentInput = Schema.Struct({
  projectId: ProjectId,
  document: Schema.String,
});
export type ManuscriptChooseDocumentInput = typeof ManuscriptChooseDocumentInput.Type;

export const ManuscriptLogInput = Schema.Struct({
  projectId: ProjectId,
  threadId: Schema.optionalKey(ThreadId),
  document: Schema.optionalKey(Schema.String),
});
export type ManuscriptLogInput = typeof ManuscriptLogInput.Type;

export const ManuscriptLogResult = Schema.Struct({
  key: Schema.optionalKey(Schema.String),
  log: Schema.String,
});
export type ManuscriptLogResult = typeof ManuscriptLogResult.Type;
