import { PAPILOT_WS_METHODS, PapilotRpcError, PapilotRpcGroup } from "@papilot/contracts";
import { checkSystemRequirements } from "@papilot/latex/installation";
import * as Effect from "effect/Effect";

import { ManuscriptService } from "../services/ManuscriptService.ts";

export const layerPapilotRpcHandlers = PapilotRpcGroup.toLayer(
  Effect.gen(function* () {
    const manuscripts = yield* ManuscriptService;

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

      [PAPILOT_WS_METHODS.synctexForward]: (input) => manuscripts.synctexForward(input),
      [PAPILOT_WS_METHODS.synctexInverse]: (input) => manuscripts.synctexInverse(input),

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
