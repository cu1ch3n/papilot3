import { ProjectId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

export const LATEX_ENGINES = ["pdflatex", "xelatex", "lualatex"] as const;
export const LatexEngine = Schema.Literals(LATEX_ENGINES);
export type LatexEngine = typeof LatexEngine.Type;

export const LATEX_COMPILERS = ["latexmk", "phitex"] as const;
export const LatexCompiler = Schema.Literals(LATEX_COMPILERS);
export type LatexCompiler = typeof LatexCompiler.Type;

export const PaperProject = Schema.Struct({
  projectId: ProjectId,
  main: Schema.String,
  engine: LatexEngine,
  compiler: LatexCompiler,
  sourceDir: Schema.String,
  haltOnError: Schema.Boolean,
  latexmkrc: Schema.NullOr(Schema.String),
  createdAt: Schema.Number,
  updatedAt: Schema.Number,
});
export type PaperProject = typeof PaperProject.Type;

export const PaperProjectGetInput = Schema.Struct({
  projectId: ProjectId,
});
export type PaperProjectGetInput = typeof PaperProjectGetInput.Type;

export const PaperProjectGetResult = Schema.Struct({
  paper: Schema.NullOr(PaperProject),
});
export type PaperProjectGetResult = typeof PaperProjectGetResult.Type;

export const PaperProjectListResult = Schema.Struct({
  papers: Schema.Array(PaperProject),
});
export type PaperProjectListResult = typeof PaperProjectListResult.Type;

export const PaperProjectConfigureInput = Schema.Struct({
  projectId: ProjectId,
  main: Schema.optionalKey(Schema.String),
  engine: Schema.optionalKey(LatexEngine),
  compiler: Schema.optionalKey(LatexCompiler),
  sourceDir: Schema.optionalKey(Schema.String),
  haltOnError: Schema.optionalKey(Schema.Boolean),
  latexmkrc: Schema.optionalKey(Schema.NullOr(Schema.String)),
});
export type PaperProjectConfigureInput = typeof PaperProjectConfigureInput.Type;

export const PaperProjectDetectInput = Schema.Struct({
  projectId: ProjectId,
});
export type PaperProjectDetectInput = typeof PaperProjectDetectInput.Type;

export const PaperProjectDetectResult = Schema.Struct({
  main: Schema.NullOr(Schema.String),
  engine: LatexEngine,
  candidates: Schema.Array(Schema.String),
  paper: Schema.NullOr(PaperProject),
});
export type PaperProjectDetectResult = typeof PaperProjectDetectResult.Type;

export const RepositoryFile = Schema.Struct({
  path: Schema.String,
  root: Schema.optionalKey(Schema.Literal(true)),
});
export type RepositoryFile = typeof RepositoryFile.Type;

export const RepositoryFiles = Schema.Struct({
  document: Schema.NullOr(Schema.String),
  files: Schema.Array(RepositoryFile),
});
export type RepositoryFiles = typeof RepositoryFiles.Type;

export const SystemRequirementId = Schema.Literals(["git", "latexmk", "synctex", "tex-engine"]);
export type SystemRequirementId = typeof SystemRequirementId.Type;

export const SystemRequirementCheck = Schema.Struct({
  id: SystemRequirementId,
  ok: Schema.Boolean,
  failureReason: Schema.optionalKey(Schema.Literals(["timeout", "failed"])),
});
export type SystemRequirementCheck = typeof SystemRequirementCheck.Type;

export const SystemRequirements = Schema.Struct({
  platform: Schema.String,
  checks: Schema.Array(SystemRequirementCheck),
});
export type SystemRequirements = typeof SystemRequirements.Type;

export const LatexDistribution = Schema.Literals(["MacTeX", "BasicTeX", "TeX Live", "MiKTeX"]);
export type LatexDistribution = typeof LatexDistribution.Type;

export const LatexInstallation = Schema.Struct({
  distribution: Schema.NullOr(LatexDistribution),
  version: Schema.NullOr(Schema.String),
  path: Schema.String,
});
export type LatexInstallation = typeof LatexInstallation.Type;

export const LatexDetectResult = Schema.Struct({
  installation: Schema.NullOr(LatexInstallation),
  compiler: LatexCompiler,
  phitex: Schema.NullOr(Schema.String),
});
export type LatexDetectResult = typeof LatexDetectResult.Type;

export const CompilerChoice = Schema.Struct({
  compiler: LatexCompiler,
  phitex: Schema.NullOr(Schema.String),
});
export type CompilerChoice = typeof CompilerChoice.Type;
