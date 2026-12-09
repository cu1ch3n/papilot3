import { PAPILOT_WS_METHODS, PapilotRpcError, PapilotRpcGroup } from "@papilot/contracts";
import { checkSystemRequirements } from "@papilot/latex/installation";
import * as Effect from "effect/Effect";

import { AnnotationService } from "../services/AnnotationService.ts";
import { ManuscriptService } from "../services/ManuscriptService.ts";
import { PapilotSettingsService } from "../services/PapilotSettingsService.ts";

export const layerPapilotRpcHandlers = PapilotRpcGroup.toLayer(
  Effect.gen(function* () {
    const manuscripts = yield* ManuscriptService;
    const annotations = yield* AnnotationService;
    const settings = yield* PapilotSettingsService;

    return {
      [PAPILOT_WS_METHODS.paperGet]: (input) =>
        manuscripts.getPaper(input.projectId).pipe(Effect.map((paper) => ({ paper }))),
      [PAPILOT_WS_METHODS.paperList]: () =>
        manuscripts.listPapers().pipe(Effect.map((papers) => ({ papers }))),
      [PAPILOT_WS_METHODS.paperConfigure]: (input) => manuscripts.configurePaper(input),
      [PAPILOT_WS_METHODS.paperDetect]: (input) => manuscripts.detectPaper(input.projectId),

      [PAPILOT_WS_METHODS.manuscriptGet]: (input) => manuscripts.getSnapshot(input),
      [PAPILOT_WS_METHODS.manuscriptSubscribe]: (input) => manuscripts.subscribe(input),
      [PAPILOT_WS_METHODS.manuscriptCompile]: (input) => manuscripts.compile(input),
      [PAPILOT_WS_METHODS.manuscriptCancelCompile]: (input) =>
        manuscripts.cancelCompile(input.projectId),
      [PAPILOT_WS_METHODS.manuscriptProblems]: (input) => manuscripts.getProblems(input),
      [PAPILOT_WS_METHODS.manuscriptLog]: (input) => manuscripts.getLog(input),
      [PAPILOT_WS_METHODS.manuscriptDocuments]: (input) =>
        manuscripts.listDocuments(input.projectId),
      [PAPILOT_WS_METHODS.manuscriptChooseDocument]: (input) => manuscripts.chooseDocument(input),

      [PAPILOT_WS_METHODS.outlineGet]: (input) => manuscripts.getOutline(input),

      [PAPILOT_WS_METHODS.annotationsList]: (input) => annotations.list(input),
      [PAPILOT_WS_METHODS.annotationsCreate]: (input) => manuscripts.createAnnotation(input),
      [PAPILOT_WS_METHODS.annotationsUpdate]: (input) => annotations.update(input),
      [PAPILOT_WS_METHODS.annotationsDelete]: (input) => annotations.delete(input),
      [PAPILOT_WS_METHODS.annotationsRestore]: (input) => annotations.restore(input),
      [PAPILOT_WS_METHODS.annotationsRegroup]: (input) => annotations.regroup(input),
      [PAPILOT_WS_METHODS.annotationsBatchClear]: (input) => annotations.batchClear(input),
      [PAPILOT_WS_METHODS.annotationsBatchUndoClear]: (input) => annotations.batchUndoClear(input),
      [PAPILOT_WS_METHODS.annotationsSetGroupInstructions]: (input) =>
        annotations.setGroupInstructions(input),

      [PAPILOT_WS_METHODS.synctexForward]: (input) => manuscripts.synctexForward(input),
      [PAPILOT_WS_METHODS.synctexInverse]: (input) => manuscripts.synctexInverse(input),
      [PAPILOT_WS_METHODS.anchorsCapture]: (input) => manuscripts.captureAnchor(input),
      [PAPILOT_WS_METHODS.anchorsResolve]: (input) => manuscripts.resolveAnchors(input),

      [PAPILOT_WS_METHODS.settingsGet]: () => settings.getSettings(),
      [PAPILOT_WS_METHODS.settingsUpdate]: (input) => settings.updateSettings(input),
      [PAPILOT_WS_METHODS.quickNotesGet]: () =>
        settings.getQuickNotes().pipe(Effect.map((quickNotes) => ({ quickNotes }))),
      [PAPILOT_WS_METHODS.quickNotesSet]: (input) =>
        settings.setQuickNotes(input.quickNotes).pipe(Effect.map((quickNotes) => ({ quickNotes }))),

      [PAPILOT_WS_METHODS.systemRequirements]: () =>
        Effect.tryPromise({
          try: () => checkSystemRequirements(),
          catch: (error) =>
            new PapilotRpcError({
              code: "internal_error",
              message: error instanceof Error ? error.message : String(error),
            }),
        }),
    };
  }),
);
