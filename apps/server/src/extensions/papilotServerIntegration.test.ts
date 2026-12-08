// @effect-diagnostics nodeBuiltinImport:off -- Disposable LaTeX fixture path for production auth & lifecycle tests.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { cliAssets } from "../../../../scripts/lib/cli-assets.ts";
import {
  layerPapilotRpcHandlers,
  layerPapilotServices,
  PAPILOT_WS_METHODS,
  PapilotRpcGroup,
  PapilotSqlite,
  registerPapilotServer,
} from "@papilot/server";
import { registerPapilotServerRuntimeAssets } from "@papilot/server/assets";
import {
  AuthFilesystemReadScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSettingsWriteScope,
  CommandId,
  ProjectId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ServerExtensions from "@t3tools/shared/serverExtensions";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as RpcTest from "effect/rpc/RpcTest";
import * as Stream from "effect/Stream";
import { HttpServerResponse } from "effect/http";

import * as RpcAuthorization from "../auth/RpcAuthorization.ts";
import * as ServerConfig from "../config.ts";
import * as LegacyV1ThreadImporter from "../orchestration-v2/legacy/LegacyV1ThreadImporter.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";

const layerWorkspacePaths = Layer.succeed(WorkspacePaths.WorkspacePaths, {
  normalizeWorkspaceRoot: (workspaceRoot) => Effect.succeed(workspaceRoot.replace(/\/$/, "")),
  resolveRelativePathWithinRoot: ({ workspaceRoot, relativePath }) =>
    Effect.succeed({ absolutePath: `${workspaceRoot}/${relativePath}`, relativePath }),
});

const layerMetadata = Layer.merge(
  Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
    resolve: (workspaceRoot) =>
      Effect.succeed({
        canonicalKey: `github.com/t3tools/${workspaceRoot.split("/").at(-1)}`,
        locator: {
          source: "git-remote" as const,
          remoteName: "origin",
          remoteUrl: `git@github.com:t3tools/${workspaceRoot.split("/").at(-1)}.git`,
        },
        rootPath: workspaceRoot,
      }),
  }),
  Layer.succeed(ProjectFaviconResolver.ProjectFaviconResolver, {
    invalidate: () => Effect.void,
    resolvePath: (workspaceRoot) => Effect.succeed(`${workspaceRoot}/favicon.svg`),
  }),
);

const layerProjectServiceWithHooks = ProjectService.layer.pipe(
  Layer.provideMerge(ServerExtensions.layerProjectLifecycleHooks),
  Layer.provide(
    Layer.mergeAll(
      RuntimeLayer.layerEventSink,
      ProjectStore.layer,
      ProjectionStore.layer,
      IdAllocator.layer,
      ThreadCommandExecutor.layer,
    ).pipe(
      Layer.provideMerge(
        LegacyV1ThreadImporter.layer.pipe(Layer.provide(RuntimeLayer.layerEventSink)),
      ),
      Layer.provideMerge(ProjectEnrichmentService.layer),
      Layer.provideMerge(layerWorkspacePaths),
      Layer.provideMerge(layerMetadata),
      Layer.provideMerge(SqlitePersistence.layerMemory),
      Layer.provideMerge(ServerSettings.layerTest()),
      Layer.provideMerge(
        ServerConfig.layerTest(process.cwd(), { prefix: "papilot-project-hooks-" }),
      ),
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    ),
  ),
);

describe("Papilot production RPC authorization & ProjectService lifecycle integration", () => {
  it.effect(
    "enforces real RpcAuthorization scopes consistently across outline.get, manuscript.get, manuscript.subscribe, annotations.create, and settings.update",
    () => {
      ServerExtensions.resetServerExtensionsForTests();
      const unregister = registerPapilotServer();
      const stateDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "papilot-real-auth-"));
      const paperDir = NodePath.join(stateDir, "paper");
      NodeFS.mkdirSync(paperDir, { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(paperDir, "main.tex"),
        "\\documentclass{article}\n\\begin{document}\n\\section{Intro}\nHello.\n\\end{document}\n",
      );

      const projectId = ProjectId.make("proj-real-auth");
      const hostLayer = Layer.succeed(
        ServerExtensions.ServerExtensionHost,
        ServerExtensions.ServerExtensionHost.of({
          stateDir,
          getProject: () =>
            Effect.succeedSome({
              projectId,
              workspaceRoot: paperDir,
              title: "Auth Paper",
            }),
          listProjects: Effect.succeed([
            { projectId, workspaceRoot: paperDir, title: "Auth Paper" },
          ]),
          authenticateHttpRequest: () =>
            Effect.fail(HttpServerResponse.text("Unused", { status: 500 })),
        }),
      );
      const baseDeps = Layer.mergeAll(
        hostLayer,
        ServerExtensions.layerProjectLifecycleHooks,
        PapilotSqlite.layerMemory,
      );
      const papilotHandlers = layerPapilotRpcHandlers.pipe(
        Layer.provide(layerPapilotServices),
        Layer.provide(baseDeps),
      );

      return Effect.gen(function* () {
        // Token with ONLY orchestration:read must be denied outline.get, manuscript.get, AND manuscript.subscribe.
        yield* Effect.gen(function* () {
          const orchOnlyClient = yield* RpcTest.makeClient(PapilotRpcGroup);

          const outlineErr = yield* orchOnlyClient[PAPILOT_WS_METHODS.outlineGet]({
            projectId,
          }).pipe(Effect.flip);
          expect(outlineErr).toMatchObject({
            _tag: "EnvironmentAuthorizationError",
            requiredPermission: AuthFilesystemReadScope,
          });

          const snapshotErr = yield* orchOnlyClient[PAPILOT_WS_METHODS.manuscriptGet]({
            projectId,
          }).pipe(Effect.flip);
          expect(snapshotErr).toMatchObject({
            _tag: "EnvironmentAuthorizationError",
            requiredPermission: AuthFilesystemReadScope,
          });

          const subscribeErr = yield* orchOnlyClient[PAPILOT_WS_METHODS.manuscriptSubscribe]({
            projectId,
          }).pipe(Stream.take(1), Stream.runCollect, Effect.flip);
          expect(subscribeErr).toMatchObject({
            _tag: "EnvironmentAuthorizationError",
            requiredPermission: AuthFilesystemReadScope,
          });
        }).pipe(
          Effect.scoped,
          Effect.provide(
            Layer.merge(papilotHandlers, RpcAuthorization.layer([AuthOrchestrationReadScope])),
          ),
        );

        // Token with filesystem:read + orchestration:read succeeds on outline/manuscript reads & subscribe,
        // but is denied write RPCs requiring orchestration:operate or settings:write.
        yield* Effect.gen(function* () {
          const readerClient = yield* RpcTest.makeClient(PapilotRpcGroup);

          const outline = yield* readerClient[PAPILOT_WS_METHODS.outlineGet]({ projectId });
          expect(outline.nodes.map((n) => n.title)).toEqual(["Intro"]);

          const snapshot = yield* readerClient[PAPILOT_WS_METHODS.manuscriptGet]({ projectId });
          expect(snapshot.outline?.nodes.map((n) => n.title)).toEqual(["Intro"]);

          const firstStreamItem = yield* readerClient[PAPILOT_WS_METHODS.manuscriptSubscribe]({
            projectId,
          }).pipe(Stream.take(1), Stream.runCollect);
          expect([...firstStreamItem][0]?.type).toBe("snapshot");

          const createDenied = yield* readerClient[PAPILOT_WS_METHODS.annotationsCreate]({
            projectId,
            key: "k1",
            kind: "text",
            page: 0,
            rect: [0.1, 0.1, 0.2, 0.2],
            comment: "Denied",
          }).pipe(Effect.flip);
          expect(createDenied).toMatchObject({
            _tag: "EnvironmentAuthorizationError",
            requiredPermission: AuthOrchestrationOperateScope,
          });

          const settingsDenied = yield* readerClient[PAPILOT_WS_METHODS.settingsUpdate]({
            indirectChanges: true,
          }).pipe(Effect.flip);
          expect(settingsDenied).toMatchObject({
            _tag: "EnvironmentAuthorizationError",
            requiredPermission: AuthSettingsWriteScope,
          });
        }).pipe(
          Effect.scoped,
          Effect.provide(
            Layer.merge(
              papilotHandlers,
              RpcAuthorization.layer([AuthOrchestrationReadScope, AuthFilesystemReadScope]),
            ),
          ),
        );
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            unregister();
            ServerExtensions.resetServerExtensionsForTests();
            NodeFS.rmSync(stateDir, { recursive: true, force: true });
          }),
        ),
      );
    },
  );

  it.effect(
    "re-runs ProjectLifecycleHooks.notifyProjectDeleted when ProjectService.delete is retried with the same commandId",
    () =>
      Effect.gen(function* () {
        const hooks = yield* ServerExtensions.ProjectLifecycleHooks;
        const projects = yield* ProjectService.ProjectService;
        const deletedIds: ProjectId[] = [];
        yield* hooks.register({
          onProjectDeleted: (id) =>
            Effect.sync(() => {
              deletedIds.push(id);
            }),
        });

        const projectId = ProjectId.make("project:papilot-delete-retry");
        yield* projects.create({
          commandId: CommandId.make("cmd:papilot-delete-retry:create"),
          projectId,
          title: "Retry Delete Paper",
          workspaceRoot: "/work/papilot-delete-retry",
        });

        const deleteInput = {
          commandId: CommandId.make("cmd:papilot-delete-retry:delete"),
          projectId,
        };
        yield* projects.delete(deleteInput);
        // Replaying the same delete commandId (e.g. retry after hook failure) must re-invoke onProjectDeleted.
        yield* projects.delete(deleteInput);

        expect(deletedIds).toEqual([projectId, projectId]);
      }).pipe(Effect.scoped, Effect.provide(layerProjectServiceWithHooks)),
  );

  it("registers, stages, and ships synctex.wasm.LICENSE in SEA cliAssets alongside .mjs and .wasm runtime assets", () => {
    ServerExtensions.resetServerExtensionsForTests();
    const unregisterAssets = registerPapilotServerRuntimeAssets();
    const stageDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "papilot-cli-assets-"));
    try {
      const registered = ServerExtensions.getServerRuntimeAssets();
      const licenseAsset = registered.find((asset) => asset.fileName === "synctex.wasm.LICENSE");
      expect(licenseAsset).toBeDefined();
      expect(NodeFS.existsSync(licenseAsset!.sourcePath)).toBe(true);

      const notice = NodeFS.readFileSync(licenseAsset!.sourcePath, "utf8");
      expect(notice).toContain("SyncTeX");
      expect(notice).toContain("zlib");

      // Mirror apps/server/vite.config.ts asset staging and verify SEA manifest selection.
      NodeFS.writeFileSync(NodePath.join(stageDir, "bin.mjs"), "export {};\n");
      for (const asset of registered) {
        NodeFS.copyFileSync(asset.sourcePath, NodePath.join(stageDir, asset.fileName));
      }
      NodeFS.writeFileSync(NodePath.join(stageDir, "ignored.txt"), "skip");

      const assets = cliAssets(stageDir);
      expect(Object.keys(assets).sort()).toEqual([
        "bin.mjs",
        "synctex.wasm",
        "synctex.wasm.LICENSE",
      ]);
      expect(assets["synctex.wasm.LICENSE"]).toBe(NodePath.join(stageDir, "synctex.wasm.LICENSE"));
    } finally {
      unregisterAssets();
      ServerExtensions.resetServerExtensionsForTests();
      NodeFS.rmSync(stageDir, { recursive: true, force: true });
    }
  });
});
