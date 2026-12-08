// @effect-diagnostics nodeBuiltinImport:off -- Disposable LaTeX fixture path for RPC tests.
import * as NodePath from "node:path";

import { describe, expect, it } from "@effect/vitest";
import { PAPILOT_RPC_SCOPES, PAPILOT_WS_METHODS, PapilotRpcGroup } from "@papilot/contracts";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSettingsWriteScope,
  clientRpcRequiredScopes,
  RpcScopeAuthorization,
} from "@t3tools/contracts";
import * as ServerExtensions from "@t3tools/shared/serverExtensions";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as RpcTest from "effect/rpc/RpcTest";

import { layerPapilotRpcHandlers, registerPapilotServer } from "../index.ts";
import { createTestWorkspace, makePapilotTestLayer, writeDisposablePaper } from "../testHelpers.ts";

describe("PapilotRpcGroup & ServerExtension registration", () => {
  it.effect(
    "registers extension metadata, RPC scopes, and serves PapilotRpcGroup end-to-end",
    () => {
      ServerExtensions.resetServerExtensionsForTests();
      const unregister = registerPapilotServer();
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
        expect(ServerExtensions.getExtensionRpcScope(PAPILOT_WS_METHODS.manuscriptGet)).toBe(
          AuthOrchestrationReadScope,
        );
        expect(ServerExtensions.getExtensionRpcScope(PAPILOT_WS_METHODS.annotationsCreate)).toBe(
          AuthOrchestrationOperateScope,
        );
        expect(ServerExtensions.getExtensionRpcScope(PAPILOT_WS_METHODS.settingsUpdate)).toBe(
          AuthSettingsWriteScope,
        );
        expect(clientRpcRequiredScopes(PAPILOT_WS_METHODS.manuscriptCompile, {})).toEqual([
          AuthOrchestrationOperateScope,
        ]);
        expect(Object.keys(PAPILOT_RPC_SCOPES).length).toBe(Object.keys(PAPILOT_WS_METHODS).length);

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
            unregister();
            ServerExtensions.resetServerExtensionsForTests();
            workspace.cleanup();
          }),
        ),
      );
    },
  );
});
