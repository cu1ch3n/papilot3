import {
  AuthDiagnosticsReadScope,
  AuthFilesystemReadScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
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

  synctexForward: "papilot.synctex.forward",
  synctexInverse: "papilot.synctex.inverse",

  // LaTeX environment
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

  [PAPILOT_WS_METHODS.synctexForward]: AuthFilesystemReadScope,
  [PAPILOT_WS_METHODS.synctexInverse]: AuthFilesystemReadScope,

  [PAPILOT_WS_METHODS.systemRequirements]: AuthDiagnosticsReadScope,
} as const satisfies Readonly<Record<PapilotWsMethod, AuthEnvironmentScope>>;
