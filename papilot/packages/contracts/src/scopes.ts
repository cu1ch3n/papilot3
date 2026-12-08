import {
  AuthDiagnosticsReadScope,
  AuthFilesystemReadScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSettingsWriteScope,
  type AuthEnvironmentScope,
} from "@t3tools/contracts";

export const PAPILOT_WS_METHODS = {
  // Paper projects
  paperGet: "papilot.paper.get",
  paperList: "papilot.paper.list",
  paperConfigure: "papilot.paper.configure",
  paperDetect: "papilot.paper.detect",

  // Manuscript & compile
  manuscriptGet: "papilot.manuscript.get",
  manuscriptSubscribe: "papilot.manuscript.subscribe",
  manuscriptCompile: "papilot.manuscript.compile",
  manuscriptCancelCompile: "papilot.manuscript.cancelCompile",
  manuscriptProblems: "papilot.manuscript.problems",
  manuscriptLog: "papilot.manuscript.log",
  manuscriptDocuments: "papilot.manuscript.documents",
  manuscriptChooseDocument: "papilot.manuscript.chooseDocument",

  outlineGet: "papilot.outline.get",

  // Annotations, color groups & quick notes
  annotationsList: "papilot.annotations.list",
  annotationsCreate: "papilot.annotations.create",
  annotationsUpdate: "papilot.annotations.update",
  annotationsDelete: "papilot.annotations.delete",
  annotationsRestore: "papilot.annotations.restore",
  annotationsRegroup: "papilot.annotations.regroup",
  annotationsBatchClear: "papilot.annotations.batchClear",
  annotationsBatchUndoClear: "papilot.annotations.batchUndoClear",
  annotationsSetGroupInstructions: "papilot.annotations.setGroupInstructions",

  // SyncTeX & reading anchors
  synctexForward: "papilot.synctex.forward",
  synctexInverse: "papilot.synctex.inverse",
  anchorsCapture: "papilot.anchors.capture",
  anchorsResolve: "papilot.anchors.resolve",

  // Settings & LaTeX environment
  settingsGet: "papilot.settings.get",
  settingsUpdate: "papilot.settings.update",
  quickNotesGet: "papilot.quickNotes.get",
  quickNotesSet: "papilot.quickNotes.set",
  latexDetect: "papilot.latex.detect",
  latexSetCompiler: "papilot.latex.setCompiler",
  systemRequirements: "papilot.system.requirements",
} as const;

export type PapilotWsMethod = (typeof PAPILOT_WS_METHODS)[keyof typeof PAPILOT_WS_METHODS];

export const PAPILOT_RPC_SCOPES = {
  [PAPILOT_WS_METHODS.paperGet]: AuthOrchestrationReadScope,
  [PAPILOT_WS_METHODS.paperList]: AuthOrchestrationReadScope,
  [PAPILOT_WS_METHODS.paperConfigure]: AuthOrchestrationOperateScope,
  [PAPILOT_WS_METHODS.paperDetect]: AuthOrchestrationOperateScope,

  [PAPILOT_WS_METHODS.manuscriptGet]: AuthFilesystemReadScope,
  [PAPILOT_WS_METHODS.manuscriptSubscribe]: AuthFilesystemReadScope,
  [PAPILOT_WS_METHODS.manuscriptCompile]: AuthOrchestrationOperateScope,
  [PAPILOT_WS_METHODS.manuscriptCancelCompile]: AuthOrchestrationOperateScope,
  [PAPILOT_WS_METHODS.manuscriptProblems]: AuthOrchestrationReadScope,
  [PAPILOT_WS_METHODS.manuscriptLog]: AuthOrchestrationReadScope,
  [PAPILOT_WS_METHODS.manuscriptDocuments]: AuthFilesystemReadScope,
  [PAPILOT_WS_METHODS.manuscriptChooseDocument]: AuthOrchestrationOperateScope,

  [PAPILOT_WS_METHODS.outlineGet]: AuthFilesystemReadScope,

  [PAPILOT_WS_METHODS.annotationsList]: AuthOrchestrationReadScope,
  [PAPILOT_WS_METHODS.annotationsCreate]: AuthOrchestrationOperateScope,
  [PAPILOT_WS_METHODS.annotationsUpdate]: AuthOrchestrationOperateScope,
  [PAPILOT_WS_METHODS.annotationsDelete]: AuthOrchestrationOperateScope,
  [PAPILOT_WS_METHODS.annotationsRestore]: AuthOrchestrationOperateScope,
  [PAPILOT_WS_METHODS.annotationsRegroup]: AuthOrchestrationOperateScope,
  [PAPILOT_WS_METHODS.annotationsBatchClear]: AuthOrchestrationOperateScope,
  [PAPILOT_WS_METHODS.annotationsBatchUndoClear]: AuthOrchestrationOperateScope,
  [PAPILOT_WS_METHODS.annotationsSetGroupInstructions]: AuthOrchestrationOperateScope,

  [PAPILOT_WS_METHODS.synctexForward]: AuthFilesystemReadScope,
  [PAPILOT_WS_METHODS.synctexInverse]: AuthFilesystemReadScope,
  [PAPILOT_WS_METHODS.anchorsCapture]: AuthOrchestrationOperateScope,
  [PAPILOT_WS_METHODS.anchorsResolve]: AuthFilesystemReadScope,

  [PAPILOT_WS_METHODS.settingsGet]: AuthOrchestrationReadScope,
  [PAPILOT_WS_METHODS.settingsUpdate]: AuthSettingsWriteScope,
  [PAPILOT_WS_METHODS.quickNotesGet]: AuthOrchestrationReadScope,
  [PAPILOT_WS_METHODS.quickNotesSet]: AuthSettingsWriteScope,
  [PAPILOT_WS_METHODS.latexDetect]: AuthDiagnosticsReadScope,
  [PAPILOT_WS_METHODS.latexSetCompiler]: AuthSettingsWriteScope,
  [PAPILOT_WS_METHODS.systemRequirements]: AuthDiagnosticsReadScope,
} as const satisfies Readonly<Record<PapilotWsMethod, AuthEnvironmentScope>>;
