import {
  EnvironmentAuthorizationError,
  ProjectId,
  RpcScopeAuthorization,
} from "@t3tools/contracts";
import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as Schema from "effect/Schema";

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
  PapilotSynctexForwardRpc,
  PapilotSynctexInverseRpc,
  PapilotSystemRequirementsRpc,
).middleware(RpcScopeAuthorization);
