import type { AuthEnvironmentScope, ProjectId, ThreadId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type { HttpServerRequest, HttpServerResponse } from "effect/http";
import type * as RpcGroup from "effect/rpc/RpcGroup";

export class ServerExtensionHostError extends Schema.TaggedError<ServerExtensionHostError>()(
  "ServerExtensionHostError",
  {
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export interface ServerExtensionProject {
  readonly projectId: ProjectId;
  readonly workspaceRoot: string;
  readonly title: string;
}

export interface ServerExtensionThreadWorkspace {
  readonly projectId: ProjectId;
  /** The thread's own worktree, or null when it works in the project root. */
  readonly worktreePath: string | null;
}

export interface ProjectLifecycleListener {
  readonly onProjectCreated?: (project: ServerExtensionProject) => Effect.Effect<void>;
  readonly onProjectDeleted?: (
    projectId: ProjectId,
  ) => Effect.Effect<void, ServerExtensionHostError>;
}

export class ProjectLifecycleHooks extends Context.Service<
  ProjectLifecycleHooks,
  {
    readonly register: (
      listener: ProjectLifecycleListener,
    ) => Effect.Effect<void, never, Scope.Scope>;
    readonly notifyProjectCreated: (project: ServerExtensionProject) => Effect.Effect<void>;
    readonly notifyProjectDeleted: (
      projectId: ProjectId,
    ) => Effect.Effect<void, ServerExtensionHostError>;
  }
>()("@t3tools/shared/serverExtensions/ProjectLifecycleHooks") {}

const makeProjectLifecycleHooks = Effect.gen(function* () {
  const listeners = yield* Ref.make<ReadonlyArray<ProjectLifecycleListener>>([]);

  const register = Effect.fn("ProjectLifecycleHooks.register")(function* (
    listener: ProjectLifecycleListener,
  ) {
    yield* Ref.update(listeners, (current) => [...current, listener]);
    yield* Effect.addFinalizer(() =>
      Ref.update(listeners, (current) => current.filter((entry) => entry !== listener)),
    );
  });

  const notifyProjectCreated = Effect.fn("ProjectLifecycleHooks.notifyProjectCreated")(function* (
    project: ServerExtensionProject,
  ) {
    const current = yield* Ref.get(listeners);
    yield* Effect.forEach(
      current,
      (listener) =>
        listener.onProjectCreated === undefined
          ? Effect.void
          : listener.onProjectCreated(project).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("Server extension onProjectCreated hook failed", {
                  projectId: project.projectId,
                  cause,
                }),
              ),
            ),
      { discard: true },
    );
  });

  const notifyProjectDeleted = Effect.fn("ProjectLifecycleHooks.notifyProjectDeleted")(function* (
    projectId: ProjectId,
  ) {
    const current = yield* Ref.get(listeners);
    let firstFailure: ServerExtensionHostError | null = null;
    for (const listener of current) {
      if (listener.onProjectDeleted === undefined) continue;
      const failure = yield* listener.onProjectDeleted(projectId).pipe(
        Effect.as<ServerExtensionHostError | null>(null),
        Effect.catchCause((cause) =>
          Effect.logWarning("Server extension onProjectDeleted hook failed", {
            projectId,
            cause,
          }).pipe(
            Effect.as(
              Option.getOrElse(
                Cause.findErrorOption(cause),
                () =>
                  new ServerExtensionHostError({
                    message: `Server extension onProjectDeleted hook failed for project '${projectId}'.`,
                    cause: Cause.squash(cause),
                  }),
              ),
            ),
          ),
        ),
      );
      if (failure !== null && firstFailure === null) {
        firstFailure = failure;
      }
    }
    if (firstFailure !== null) {
      return yield* firstFailure;
    }
  });

  return ProjectLifecycleHooks.of({
    register,
    notifyProjectCreated,
    notifyProjectDeleted,
  });
});

export const layerProjectLifecycleHooks = Layer.effect(
  ProjectLifecycleHooks,
  makeProjectLifecycleHooks,
);

export interface AuthenticatedHttpPrincipal {
  readonly sessionId: string;
  readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
}

export class ServerExtensionHost extends Context.Service<
  ServerExtensionHost,
  {
    readonly stateDir: string;
    readonly getProject: (
      projectId: ProjectId,
    ) => Effect.Effect<Option.Option<ServerExtensionProject>>;
    readonly listProjects: Effect.Effect<
      ReadonlyArray<ServerExtensionProject>,
      ServerExtensionHostError
    >;
    readonly getThreadWorkspace: (
      threadId: ThreadId,
    ) => Effect.Effect<Option.Option<ServerExtensionThreadWorkspace>>;
    readonly authenticateHttpRequest: (
      requiredScope: AuthEnvironmentScope,
    ) => Effect.Effect<
      AuthenticatedHttpPrincipal,
      HttpServerResponse.HttpServerResponse,
      HttpServerRequest.HttpServerRequest
    >;
  }
>()("@t3tools/shared/serverExtensions/ServerExtensionHost") {}

export interface ServerExtension {
  readonly id: string;
  readonly runtimeLayer?: Layer.Layer<any, any, any>;
  readonly rpcGroup?: RpcGroup.Any;
  readonly rpcHandlersLayer?: Layer.Layer<any, any, any>;
  readonly rpcScopes?: Readonly<Record<string, AuthEnvironmentScope>>;
  readonly httpRoutesLayer?: Layer.Layer<never, any, any>;
  readonly capabilities?: Readonly<Record<string, boolean>>;
}

export interface ServerRuntimeAsset {
  readonly fileName: string;
  readonly sourcePath: string;
}

const registeredExtensions = new Map<string, ServerExtension>();
const registeredRuntimeAssets = new Map<string, ServerRuntimeAsset>();

export function registerServerRuntimeAsset(asset: ServerRuntimeAsset): () => void {
  registeredRuntimeAssets.set(asset.fileName, asset);
  return () => {
    if (registeredRuntimeAssets.get(asset.fileName) === asset) {
      registeredRuntimeAssets.delete(asset.fileName);
    }
  };
}

export function getServerRuntimeAssets(): ReadonlyArray<ServerRuntimeAsset> {
  return Array.from(registeredRuntimeAssets.values());
}

export function registerServerExtension(extension: ServerExtension): () => void {
  registeredExtensions.set(extension.id, extension);
  return () => {
    if (registeredExtensions.get(extension.id) === extension) {
      registeredExtensions.delete(extension.id);
    }
  };
}

export function getServerExtensions(): ReadonlyArray<ServerExtension> {
  return Array.from(registeredExtensions.values());
}

export function getExtensionRpcScope(method: string): AuthEnvironmentScope | undefined {
  for (const extension of registeredExtensions.values()) {
    if (extension.rpcScopes !== undefined && Object.hasOwn(extension.rpcScopes, method)) {
      return extension.rpcScopes[method];
    }
  }
  return undefined;
}

export function getExtensionCapabilities(): Readonly<Record<string, boolean>> {
  const merged: Record<string, boolean> = {};
  for (const extension of registeredExtensions.values()) {
    if (extension.capabilities !== undefined) {
      Object.assign(merged, extension.capabilities);
    }
  }
  return merged;
}

export function resetServerExtensionsForTests(): void {
  registeredExtensions.clear();
  registeredRuntimeAssets.clear();
}
