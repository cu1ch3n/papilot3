// @effect-diagnostics nodeBuiltinImport:off -- Resolves the server entry file the PDF probe worker re-invokes.
import * as NodeURL from "node:url";

import { registerPapilotBranding } from "@papilot/branding";
import { PAPILOT_RPC_SCOPES, PapilotRpcGroup } from "@papilot/contracts";
import { registerPdfProbeEntry } from "@papilot/engine/probe/spawn";
import { registerClientGuardedRpcScopes } from "@t3tools/contracts";
import * as ServerExtensions from "@t3tools/shared/serverExtensions";
import {
  PULL_REQUESTS_AND_ISSUES_FLAG_ID,
  registerServerFeatureFlag,
} from "@t3tools/shared/serverFeatureFlags";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { layerManuscriptRoutes } from "./http/manuscriptRoutes.ts";
import * as PapilotSqlite from "./persistence/PapilotSqlite.ts";
import { layerPapilotRpcHandlers } from "./rpc/papilotRpc.ts";
import * as AnnotationService from "./services/AnnotationService.ts";
import * as ManuscriptEvents from "./services/ManuscriptEvents.ts";
import * as ManuscriptService from "./services/ManuscriptService.ts";
import * as PapilotSettingsService from "./services/PapilotSettingsService.ts";

export { PAPILOT_RPC_SCOPES, PAPILOT_WS_METHODS, PapilotRpcGroup } from "@papilot/contracts";
export { handleManuscriptArtifactRequest, layerManuscriptRoutes } from "./http/manuscriptRoutes.ts";
export * as PapilotMigrations from "./persistence/PapilotMigrations.ts";
export * as PapilotSqlite from "./persistence/PapilotSqlite.ts";
export { layerPapilotRpcHandlers } from "./rpc/papilotRpc.ts";
export * as AnnotationService from "./services/AnnotationService.ts";
export * as ManuscriptEvents from "./services/ManuscriptEvents.ts";
export * as ManuscriptService from "./services/ManuscriptService.ts";
export * as PapilotSettingsService from "./services/PapilotSettingsService.ts";

export const PAPILOT_SERVER_PULL_REQUESTS_AND_ISSUES_FLAG = {
  id: PULL_REQUESTS_AND_ISSUES_FLAG_ID,
  defaultEnabled: false,
} as const;

export const layerPapilotProjectHooks = Layer.effectDiscard(
  Effect.gen(function* () {
    const hooks = yield* ServerExtensions.ProjectLifecycleHooks;
    const manuscripts = yield* ManuscriptService.ManuscriptService;
    yield* manuscripts.reconcileOrphanedProjects().pipe(
      Effect.asVoid,
      Effect.catchCause((cause) =>
        Effect.logWarning("Papilot failed to reconcile orphaned project state at startup", {
          cause,
        }),
      ),
    );
    yield* hooks.register({
      onProjectCreated: (project) =>
        manuscripts.ensurePaperForProject(project).pipe(
          Effect.asVoid,
          Effect.catchCause((cause) =>
            Effect.logWarning("Papilot failed to detect paper for newly registered project", {
              projectId: project.projectId,
              cause,
            }),
          ),
        ),
      onProjectDeleted: (projectId) =>
        manuscripts.deletePaperForProject(projectId).pipe(
          Effect.tapError((cause) =>
            Effect.logWarning("Papilot failed to clean up deleted project state", {
              projectId,
              cause,
            }),
          ),
          Effect.mapError(
            (cause) =>
              new ServerExtensions.ServerExtensionHostError({
                message: `Papilot failed to clean up deleted project '${projectId}': ${cause.message}`,
                cause,
              }),
          ),
        ),
    });
  }),
);

const layerBaseServices = Layer.mergeAll(
  AnnotationService.layer,
  PapilotSettingsService.layer,
).pipe(Layer.provideMerge(ManuscriptEvents.layer));

export const layerPapilotServices = ManuscriptService.layer.pipe(
  Layer.provideMerge(layerBaseServices),
);

export const layerPapilotRuntime = Layer.provideMerge(
  layerPapilotProjectHooks,
  layerPapilotServices,
).pipe(Layer.provide(PapilotSqlite.layerFromHost));

// In the bundle this module is a chunk next to bin.mjs; development and tests use the source.
const SERVER_ENTRY_PATH = NodeURL.fileURLToPath(
  new URL(
    import.meta.url.endsWith(".ts") ? "../../../apps/server/src/bin.ts" : "./bin.mjs",
    import.meta.url,
  ),
);

export function registerPapilotServer(): () => void {
  const unregisterBranding = registerPapilotBranding();
  const unregisterProbeEntry = registerPdfProbeEntry(SERVER_ENTRY_PATH);
  const unregisterFlag = registerServerFeatureFlag(PAPILOT_SERVER_PULL_REQUESTS_AND_ISSUES_FLAG);
  const unregisterScopes = registerClientGuardedRpcScopes(PAPILOT_RPC_SCOPES);
  const unregisterExtension = ServerExtensions.registerServerExtension({
    id: "papilot",
    runtimeLayer: layerPapilotRuntime,
    rpcGroup: PapilotRpcGroup,
    rpcHandlersLayer: layerPapilotRpcHandlers,
    rpcScopes: PAPILOT_RPC_SCOPES,
    httpRoutesLayer: layerManuscriptRoutes,
    capabilities: {
      papilot: true,
      "papilot.manuscript": true,
    },
  });
  return () => {
    unregisterExtension();
    unregisterScopes();
    unregisterFlag();
    unregisterBranding();
    unregisterProbeEntry();
  };
}

registerPapilotServer();
