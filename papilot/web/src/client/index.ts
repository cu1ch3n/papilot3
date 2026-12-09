export {
  createFixtureManuscriptClient,
  type FixtureManuscriptClientOptions,
} from "./fixtureManuscriptClient";
export {
  getActiveManuscriptClient,
  setManuscriptClient,
  subscribeActiveManuscriptClient,
  type AnnotationColorGroup,
  type AnnotationKind,
  type BuildProblem,
  type BuildProblemSeverity,
  type BuildProgress,
  type BuildStatusKind,
  type CreateAnnotationInput,
  type ManuscriptAnnotation,
  type ManuscriptBuildState,
  type ManuscriptClient,
  type ManuscriptRect,
  type OutlineItem,
  type UpdateAnnotationInput,
} from "./manuscriptClient";
export {
  isPaperThread,
  PAPER_WORKSPACE_QUERY_PARAM,
  PAPER_WORKSPACE_STORAGE_KEY,
  resetPaperThreadModeForTests,
  setPaperProjectDetector,
  setPaperWorkspaceOverride,
  type PaperProjectDetector,
} from "./paperThreadMode";
