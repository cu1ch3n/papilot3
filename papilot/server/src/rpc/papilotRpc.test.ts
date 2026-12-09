// @effect-diagnostics nodeBuiltinImport:off -- Disposable LaTeX fixture path for RPC tests.
import * as NodePath from "node:path";

import { describe, expect, it } from "@effect/vitest";
import {
  AnchorCaptureInput,
  AnchorResolveRequest,
  Annotation,
  AnnotationCreateInput,
  MAX_SYNCTEX_LINE,
  MAX_SYNCTEX_PAGE,
  PAPILOT_RPC_SCOPES,
  PAPILOT_WS_METHODS,
  PapilotRpcGroup,
  SynctexForwardInput,
} from "@papilot/contracts";
import { SYNCTEX_WASM_ASSET_NAME, SYNCTEX_WASM_LICENSE_ASSET_NAME } from "@papilot/latex/synctex";
import {
  AuthDiagnosticsReadScope,
  AuthFilesystemReadScope,
  AuthOrchestrationOperateScope,
  AuthSettingsWriteScope,
  clientRpcRequiredScopes,
  RpcScopeAuthorization,
} from "@t3tools/contracts";
import * as ServerExtensions from "@t3tools/shared/serverExtensions";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as RpcTest from "effect/rpc/RpcTest";
import * as Schema from "effect/Schema";

import { layerPapilotRpcHandlers, registerPapilotServer } from "../index.ts";
import { registerPapilotServerRuntimeAssets } from "../registerAssets.ts";
import { createTestWorkspace, makePapilotTestLayer, writeDisposablePaper } from "../testHelpers.ts";

describe("PapilotRpcGroup & ServerExtension registration", () => {
  it.effect(
    "registers extension metadata, consistent RPC scopes, SEA WASM assets, and serves PapilotRpcGroup end-to-end",
    () => {
      ServerExtensions.resetServerExtensionsForTests();
      const unregister = registerPapilotServer();
      const unregisterAssets = registerPapilotServerRuntimeAssets();
      const workspace = createTestWorkspace("papilot-rpc-");
      const paperDir = writeDisposablePaper(NodePath.join(workspace.stateDir, "paper"));
      const project = workspace.addProject("proj-rpc", paperDir, "RPC Paper");

      const authLayer = Layer.succeed(
        RpcScopeAuthorization,
        RpcScopeAuthorization.of((effect) => effect),
      );
      const handlersLayer = Layer.mergeAll(
        layerPapilotRpcHandlers.pipe(Layer.provide(makePapilotTestLayer(workspace))),
        authLayer,
      );

      return Effect.gen(function* () {
        expect(ServerExtensions.getExtensionCapabilities()).toMatchObject({
          papilot: true,
          "papilot.manuscript": true,
        });
        const assetNames = ServerExtensions.getServerRuntimeAssets().map((a) => a.fileName);
        expect(assetNames).toContain(SYNCTEX_WASM_ASSET_NAME);
        expect(assetNames).toContain(SYNCTEX_WASM_LICENSE_ASSET_NAME);
        // Item 5: manuscript.get, manuscript.subscribe, and outline.get require identical filesystem:read scope.
        expect(ServerExtensions.getExtensionRpcScope(PAPILOT_WS_METHODS.manuscriptGet)).toBe(
          AuthFilesystemReadScope,
        );
        expect(ServerExtensions.getExtensionRpcScope(PAPILOT_WS_METHODS.manuscriptSubscribe)).toBe(
          AuthFilesystemReadScope,
        );
        expect(ServerExtensions.getExtensionRpcScope(PAPILOT_WS_METHODS.outlineGet)).toBe(
          AuthFilesystemReadScope,
        );
        expect(ServerExtensions.getExtensionRpcScope(PAPILOT_WS_METHODS.annotationsCreate)).toBe(
          AuthOrchestrationOperateScope,
        );
        expect(ServerExtensions.getExtensionRpcScope(PAPILOT_WS_METHODS.settingsUpdate)).toBe(
          AuthSettingsWriteScope,
        );
        expect(ServerExtensions.getExtensionRpcScope(PAPILOT_WS_METHODS.systemRequirements)).toBe(
          AuthDiagnosticsReadScope,
        );
        expect(clientRpcRequiredScopes(PAPILOT_WS_METHODS.manuscriptCompile, {})).toEqual([
          AuthOrchestrationOperateScope,
        ]);
        expect(Object.keys(PAPILOT_RPC_SCOPES).length).toBe(Object.keys(PAPILOT_WS_METHODS).length);

        // Item 3: Schema rejects unsafe/unbounded/non-positive SyncTeX line numbers.
        const decodeForward = Schema.decodeUnknownEffect(SynctexForwardInput);
        expect(
          Result.isFailure(
            yield* decodeForward({
              projectId: project.projectId,
              file: "main.tex",
              line: Number.MAX_SAFE_INTEGER + 2,
            }).pipe(Effect.result),
          ),
        ).toBe(true);
        expect(
          Result.isFailure(
            yield* decodeForward({
              projectId: project.projectId,
              file: "main.tex",
              line: MAX_SYNCTEX_LINE + 1,
            }).pipe(Effect.result),
          ),
        ).toBe(true);
        expect(
          Result.isFailure(
            yield* decodeForward({
              projectId: project.projectId,
              file: "main.tex",
              line: 0,
            }).pipe(Effect.result),
          ),
        ).toBe(true);

        // Item D: Anchor capture, anchor spans, near page, and annotations accept valid base fixtures
        // and reject ONLY when a numeric line/page field is out of bounds.
        const decodeCapture = Schema.decodeUnknownEffect(AnchorCaptureInput);
        const validCapture = {
          projectId: project.projectId,
          page: 0,
          rect: [0.1, 0.1, 0.2, 0.2] as const,
          quote: "pelicans",
        };
        expect(Result.isSuccess(yield* decodeCapture(validCapture).pipe(Effect.result))).toBe(true);
        expect(
          Result.isFailure(yield* decodeCapture({ ...validCapture, page: -1 }).pipe(Effect.result)),
        ).toBe(true);
        expect(
          Result.isFailure(
            yield* decodeCapture({ ...validCapture, page: 1.5 }).pipe(Effect.result),
          ),
        ).toBe(true);
        expect(
          Result.isFailure(
            yield* decodeCapture({ ...validCapture, page: MAX_SYNCTEX_PAGE + 1 }).pipe(
              Effect.result,
            ),
          ),
        ).toBe(true);

        const decodeResolveReq = Schema.decodeUnknownEffect(AnchorResolveRequest);
        const validResolveReq = {
          id: "a1",
          near: 0,
          source: { file: "main.tex", revision: "r", lines: [1, 2] as const, quote: "pelicans" },
        };
        expect(Result.isSuccess(yield* decodeResolveReq(validResolveReq).pipe(Effect.result))).toBe(
          true,
        );
        expect(
          Result.isFailure(
            yield* decodeResolveReq({ ...validResolveReq, near: -1 }).pipe(Effect.result),
          ),
        ).toBe(true);
        expect(
          Result.isFailure(
            yield* decodeResolveReq({
              ...validResolveReq,
              source: { ...validResolveReq.source, lines: [1, MAX_SYNCTEX_LINE + 1] },
            }).pipe(Effect.result),
          ),
        ).toBe(true);

        const decodeAnnCreate = Schema.decodeUnknownEffect(AnnotationCreateInput);
        const validAnnCreate = {
          projectId: project.projectId,
          key: "k1",
          kind: "text" as const,
          page: 0,
          rect: [0.1, 0.1, 0.2, 0.2] as const,
          comment: "valid comment",
          quote: "pelicans",
          source: { file: "main.tex", lines: [1, 2] as const },
        };
        expect(Result.isSuccess(yield* decodeAnnCreate(validAnnCreate).pipe(Effect.result))).toBe(
          true,
        );
        expect(
          Result.isFailure(
            yield* decodeAnnCreate({ ...validAnnCreate, page: MAX_SYNCTEX_PAGE + 1 }).pipe(
              Effect.result,
            ),
          ),
        ).toBe(true);
        expect(
          Result.isFailure(
            yield* decodeAnnCreate({
              ...validAnnCreate,
              source: { file: "main.tex", lines: [0, 2] },
            }).pipe(Effect.result),
          ),
        ).toBe(true);

        const decodeAnn = Schema.decodeUnknownEffect(Annotation);
        const validAnn = {
          id: "ann-1",
          projectId: project.projectId,
          key: "k1",
          kind: "text" as const,
          page: 0,
          rect: [0.1, 0.1, 0.2, 0.2] as const,
          comment: "valid comment",
          quote: "pelicans",
          source: { file: "main.tex", lines: [1, 2] as const },
          createdAt: 1,
          updatedAt: 1,
        };
        expect(Result.isSuccess(yield* decodeAnn(validAnn).pipe(Effect.result))).toBe(true);
        expect(
          Result.isFailure(
            yield* decodeAnn({ ...validAnn, page: MAX_SYNCTEX_PAGE + 1 }).pipe(Effect.result),
          ),
        ).toBe(true);
        expect(
          Result.isFailure(
            yield* decodeAnn({
              ...validAnn,
              source: { file: "main.tex", lines: [0, 2] },
            }).pipe(Effect.result),
          ),
        ).toBe(true);

        const client = yield* RpcTest.makeClient(PapilotRpcGroup);

        const detected = yield* client[PAPILOT_WS_METHODS.paperDetect]({
          projectId: project.projectId,
        });
        expect(detected.main).toBe("main.tex");
        expect(detected.paper?.main).toBe("main.tex");

        const outline = yield* client[PAPILOT_WS_METHODS.outlineGet]({
          projectId: project.projectId,
        });
        expect(outline.nodes.map((node) => node.title)).toEqual(["Introduction"]);

        const created = yield* client[PAPILOT_WS_METHODS.annotationsCreate]({
          projectId: project.projectId,
          key: "build-rpc",
          kind: "text",
          page: 0,
          rect: [0.1, 0.2, 0.4, 0.25],
          comment: "Check phrasing",
          quote: "pelicans",
        });
        expect(created.comment).toBe("Check phrasing");

        const snapshot = yield* client[PAPILOT_WS_METHODS.manuscriptGet]({
          projectId: project.projectId,
        });
        expect(snapshot.annotations).toHaveLength(1);
        expect(snapshot.paper?.main).toBe("main.tex");
      }).pipe(
        Effect.scoped,
        Effect.provide(handlersLayer),
        Effect.ensuring(
          Effect.sync(() => {
            unregisterAssets();
            unregister();
            ServerExtensions.resetServerExtensionsForTests();
            workspace.cleanup();
          }),
        ),
      );
    },
  );
});
