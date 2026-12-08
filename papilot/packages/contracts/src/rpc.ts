import {
  EnvironmentAuthorizationError,
  ProjectId,
  RpcScopeAuthorization,
} from "@t3tools/contracts";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as Schema from "effect/Schema";

import {
  Annotation,
  AnnotationBatchClearInput,
  AnnotationBatchResult,
  AnnotationBatchUndoClearInput,
  AnnotationCreateInput,
  AnnotationDeleteInput,
  AnnotationRegroupInput,
  AnnotationRestoreInput,
  AnnotationSetGroupInstructionsInput,
  AnnotationSetGroupInstructionsResult,
  AnnotationUpdateInput,
  AnnotationsListInput,
  AnnotationsListResult,
  QuickNote,
} from "./annotations.ts";
import {
  ManuscriptBuild,
  ManuscriptChooseDocumentInput,
  ManuscriptCompileInput,
  ManuscriptLogInput,
  ManuscriptLogResult,
  ManuscriptProblems,
} from "./compile.ts";
import { PapilotRpcError } from "./errors.ts";
import { ManuscriptGetInput, ManuscriptSnapshot, ManuscriptStreamEvent } from "./manuscript.ts";
import { OutlineGetInput, OutlineResult } from "./outline.ts";
import {
  CompilerChoice,
  LatexDetectResult,
  PaperProject,
  PaperProjectConfigureInput,
  PaperProjectDetectInput,
  PaperProjectDetectResult,
  PaperProjectGetInput,
  PaperProjectGetResult,
  PaperProjectListResult,
  RepositoryFiles,
  SystemRequirements,
} from "./paper.ts";
import { PAPILOT_WS_METHODS } from "./scopes.ts";
import {
  PapilotSetCompilerInput,
  PapilotSetQuickNotesInput,
  PapilotSettings,
  PapilotSettingsPatch,
} from "./settings.ts";
import {
  AnchorCaptureInput,
  AnchorCaptureResult,
  AnchorResolveInput,
  AnchorResolveResult,
  SynctexForwardInput,
  SynctexForwardResult,
  SynctexInverseInput,
  SynctexInverseResult,
} from "./synctex.ts";

const PapilotError = Schema.Union([PapilotRpcError, EnvironmentAuthorizationError]);
const EmptyPayload = Schema.Struct({});
const ProjectIdPayload = Schema.Struct({ projectId: ProjectId });

const PapilotPaperGetRpc = Rpc.make(PAPILOT_WS_METHODS.paperGet, {
  payload: PaperProjectGetInput,
  success: PaperProjectGetResult,
  error: PapilotError,
});

const PapilotPaperListRpc = Rpc.make(PAPILOT_WS_METHODS.paperList, {
  payload: EmptyPayload,
  success: PaperProjectListResult,
  error: PapilotError,
});

const PapilotPaperConfigureRpc = Rpc.make(PAPILOT_WS_METHODS.paperConfigure, {
  payload: PaperProjectConfigureInput,
  success: PaperProject,
  error: PapilotError,
});

const PapilotPaperDetectRpc = Rpc.make(PAPILOT_WS_METHODS.paperDetect, {
  payload: PaperProjectDetectInput,
  success: PaperProjectDetectResult,
  error: PapilotError,
});

const PapilotManuscriptGetRpc = Rpc.make(PAPILOT_WS_METHODS.manuscriptGet, {
  payload: ManuscriptGetInput,
  success: ManuscriptSnapshot,
  error: PapilotError,
});

const PapilotManuscriptSubscribeRpc = Rpc.make(PAPILOT_WS_METHODS.manuscriptSubscribe, {
  payload: ManuscriptGetInput,
  success: ManuscriptStreamEvent,
  error: PapilotError,
  stream: true,
});

const PapilotManuscriptCompileRpc = Rpc.make(PAPILOT_WS_METHODS.manuscriptCompile, {
  payload: ManuscriptCompileInput,
  success: ManuscriptBuild,
  error: PapilotError,
});

const PapilotManuscriptCancelCompileRpc = Rpc.make(PAPILOT_WS_METHODS.manuscriptCancelCompile, {
  payload: ProjectIdPayload,
  success: Schema.Struct({ cancelled: Schema.Boolean }),
  error: PapilotError,
});

const PapilotManuscriptProblemsRpc = Rpc.make(PAPILOT_WS_METHODS.manuscriptProblems, {
  payload: ManuscriptGetInput,
  success: ManuscriptProblems,
  error: PapilotError,
});

const PapilotManuscriptLogRpc = Rpc.make(PAPILOT_WS_METHODS.manuscriptLog, {
  payload: ManuscriptLogInput,
  success: ManuscriptLogResult,
  error: PapilotError,
});

const PapilotManuscriptDocumentsRpc = Rpc.make(PAPILOT_WS_METHODS.manuscriptDocuments, {
  payload: ProjectIdPayload,
  success: RepositoryFiles,
  error: PapilotError,
});

const PapilotManuscriptChooseDocumentRpc = Rpc.make(PAPILOT_WS_METHODS.manuscriptChooseDocument, {
  payload: ManuscriptChooseDocumentInput,
  success: PaperProject,
  error: PapilotError,
});

const PapilotOutlineGetRpc = Rpc.make(PAPILOT_WS_METHODS.outlineGet, {
  payload: OutlineGetInput,
  success: OutlineResult,
  error: PapilotError,
});

const PapilotAnnotationsListRpc = Rpc.make(PAPILOT_WS_METHODS.annotationsList, {
  payload: AnnotationsListInput,
  success: AnnotationsListResult,
  error: PapilotError,
});

const PapilotAnnotationsCreateRpc = Rpc.make(PAPILOT_WS_METHODS.annotationsCreate, {
  payload: AnnotationCreateInput,
  success: Annotation,
  error: PapilotError,
});

const PapilotAnnotationsUpdateRpc = Rpc.make(PAPILOT_WS_METHODS.annotationsUpdate, {
  payload: AnnotationUpdateInput,
  success: Annotation,
  error: PapilotError,
});

const PapilotAnnotationsDeleteRpc = Rpc.make(PAPILOT_WS_METHODS.annotationsDelete, {
  payload: AnnotationDeleteInput,
  success: Annotation,
  error: PapilotError,
});

const PapilotAnnotationsRestoreRpc = Rpc.make(PAPILOT_WS_METHODS.annotationsRestore, {
  payload: AnnotationRestoreInput,
  success: Annotation,
  error: PapilotError,
});

const PapilotAnnotationsRegroupRpc = Rpc.make(PAPILOT_WS_METHODS.annotationsRegroup, {
  payload: AnnotationRegroupInput,
  success: AnnotationBatchResult,
  error: PapilotError,
});

const PapilotAnnotationsBatchClearRpc = Rpc.make(PAPILOT_WS_METHODS.annotationsBatchClear, {
  payload: AnnotationBatchClearInput,
  success: AnnotationBatchResult,
  error: PapilotError,
});

const PapilotAnnotationsBatchUndoClearRpc = Rpc.make(PAPILOT_WS_METHODS.annotationsBatchUndoClear, {
  payload: AnnotationBatchUndoClearInput,
  success: AnnotationBatchResult,
  error: PapilotError,
});

const PapilotAnnotationsSetGroupInstructionsRpc = Rpc.make(
  PAPILOT_WS_METHODS.annotationsSetGroupInstructions,
  {
    payload: AnnotationSetGroupInstructionsInput,
    success: AnnotationSetGroupInstructionsResult,
    error: PapilotError,
  },
);

const PapilotSynctexForwardRpc = Rpc.make(PAPILOT_WS_METHODS.synctexForward, {
  payload: SynctexForwardInput,
  success: SynctexForwardResult,
  error: PapilotError,
});

const PapilotSynctexInverseRpc = Rpc.make(PAPILOT_WS_METHODS.synctexInverse, {
  payload: SynctexInverseInput,
  success: SynctexInverseResult,
  error: PapilotError,
});

const PapilotAnchorsCaptureRpc = Rpc.make(PAPILOT_WS_METHODS.anchorsCapture, {
  payload: AnchorCaptureInput,
  success: AnchorCaptureResult,
  error: PapilotError,
});

const PapilotAnchorsResolveRpc = Rpc.make(PAPILOT_WS_METHODS.anchorsResolve, {
  payload: AnchorResolveInput,
  success: AnchorResolveResult,
  error: PapilotError,
});

const PapilotSettingsGetRpc = Rpc.make(PAPILOT_WS_METHODS.settingsGet, {
  payload: EmptyPayload,
  success: PapilotSettings,
  error: PapilotError,
});

const PapilotSettingsUpdateRpc = Rpc.make(PAPILOT_WS_METHODS.settingsUpdate, {
  payload: PapilotSettingsPatch,
  success: PapilotSettings,
  error: PapilotError,
});

const PapilotQuickNotesGetRpc = Rpc.make(PAPILOT_WS_METHODS.quickNotesGet, {
  payload: EmptyPayload,
  success: Schema.Struct({ quickNotes: Schema.Array(QuickNote) }),
  error: PapilotError,
});

const PapilotQuickNotesSetRpc = Rpc.make(PAPILOT_WS_METHODS.quickNotesSet, {
  payload: PapilotSetQuickNotesInput,
  success: Schema.Struct({ quickNotes: Schema.Array(QuickNote) }),
  error: PapilotError,
});

const PapilotLatexDetectRpc = Rpc.make(PAPILOT_WS_METHODS.latexDetect, {
  payload: EmptyPayload,
  success: LatexDetectResult,
  error: PapilotError,
});

const PapilotLatexSetCompilerRpc = Rpc.make(PAPILOT_WS_METHODS.latexSetCompiler, {
  payload: PapilotSetCompilerInput,
  success: CompilerChoice,
  error: PapilotError,
});

const PapilotSystemRequirementsRpc = Rpc.make(PAPILOT_WS_METHODS.systemRequirements, {
  payload: EmptyPayload,
  success: SystemRequirements,
  error: PapilotError,
});

export const PapilotRpcGroup = RpcGroup.make(
  PapilotPaperGetRpc,
  PapilotPaperListRpc,
  PapilotPaperConfigureRpc,
  PapilotPaperDetectRpc,
  PapilotManuscriptGetRpc,
  PapilotManuscriptSubscribeRpc,
  PapilotManuscriptCompileRpc,
  PapilotManuscriptCancelCompileRpc,
  PapilotManuscriptProblemsRpc,
  PapilotManuscriptLogRpc,
  PapilotManuscriptDocumentsRpc,
  PapilotManuscriptChooseDocumentRpc,
  PapilotOutlineGetRpc,
  PapilotAnnotationsListRpc,
  PapilotAnnotationsCreateRpc,
  PapilotAnnotationsUpdateRpc,
  PapilotAnnotationsDeleteRpc,
  PapilotAnnotationsRestoreRpc,
  PapilotAnnotationsRegroupRpc,
  PapilotAnnotationsBatchClearRpc,
  PapilotAnnotationsBatchUndoClearRpc,
  PapilotAnnotationsSetGroupInstructionsRpc,
  PapilotSynctexForwardRpc,
  PapilotSynctexInverseRpc,
  PapilotAnchorsCaptureRpc,
  PapilotAnchorsResolveRpc,
  PapilotSettingsGetRpc,
  PapilotSettingsUpdateRpc,
  PapilotQuickNotesGetRpc,
  PapilotQuickNotesSetRpc,
  PapilotLatexDetectRpc,
  PapilotLatexSetCompilerRpc,
  PapilotSystemRequirementsRpc,
).middleware(RpcScopeAuthorization);
