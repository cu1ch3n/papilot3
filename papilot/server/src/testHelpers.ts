// @effect-diagnostics nodeBuiltinImport:off -- Disposable temp fixtures for server tests.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  AuthOrchestrationReadScope,
  type AuthEnvironmentScope,
  type ProjectId,
  type ThreadId,
} from "@t3tools/contracts";
import * as ServerExtensions from "@t3tools/shared/serverExtensions";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { HttpServerResponse } from "effect/http";

import {
  AnnotationService,
  layerPapilotProjectHooks,
  layerPapilotServices,
  ManuscriptEvents,
  ManuscriptService,
  PapilotSettingsService,
  PapilotSqlite,
} from "./index.ts";
import type { ManuscriptServiceOptions } from "./services/ManuscriptService.ts";

export interface TestWorkspace {
  readonly stateDir: string;
  readonly projects: Map<ProjectId, ServerExtensions.ServerExtensionProject>;
  readonly threads: Map<ThreadId, ServerExtensions.ServerExtensionThreadWorkspace>;
  readonly authScopes: { current: ReadonlyArray<AuthEnvironmentScope> | null };
  readonly listProjectsError: { current: Error | null };
  readonly addProject: (
    id: string,
    workspaceRoot: string,
    title?: string,
  ) => ServerExtensions.ServerExtensionProject;
  readonly cleanup: () => void;
}

export function createTestWorkspace(prefix = "papilot-server-test-"): TestWorkspace {
  const stateDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
  const projects = new Map<ProjectId, ServerExtensions.ServerExtensionProject>();
  const threads = new Map<ThreadId, ServerExtensions.ServerExtensionThreadWorkspace>();
  const authScopes: { current: ReadonlyArray<AuthEnvironmentScope> | null } = {
    current: [AuthOrchestrationReadScope],
  };
  const listProjectsError: { current: Error | null } = { current: null };

  return {
    stateDir,
    projects,
    threads,
    authScopes,
    listProjectsError,
    addProject(id: string, workspaceRoot: string, title = id) {
      const project: ServerExtensions.ServerExtensionProject = {
        projectId: id as ProjectId,
        workspaceRoot,
        title,
      };
      projects.set(project.projectId, project);
      return project;
    },
    cleanup() {
      NodeFS.rmSync(stateDir, { recursive: true, force: true });
    },
  };
}

export function makeTestHostLayer(workspace: TestWorkspace) {
  return Layer.succeed(
    ServerExtensions.ServerExtensionHost,
    ServerExtensions.ServerExtensionHost.of({
      stateDir: workspace.stateDir,
      getProject: Effect.fn("TestHost.getProject")((projectId) =>
        Effect.succeed(Option.fromUndefinedOr(workspace.projects.get(projectId))),
      ),
      listProjects: Effect.suspend(() =>
        workspace.listProjectsError.current !== null
          ? Effect.fail(
              new ServerExtensions.ServerExtensionHostError({
                message: workspace.listProjectsError.current.message,
                cause: workspace.listProjectsError.current,
              }),
            )
          : Effect.succeed([...workspace.projects.values()]),
      ),
      getThreadWorkspace: Effect.fn("TestHost.getThreadWorkspace")((threadId) =>
        Effect.succeed(Option.fromUndefinedOr(workspace.threads.get(threadId))),
      ),
      authenticateHttpRequest: Effect.fn("TestHost.authenticateHttpRequest")(
        function* (requiredScope) {
          const scopes = workspace.authScopes.current;
          if (scopes === null) {
            return yield* Effect.fail(HttpServerResponse.text("Unauthorized", { status: 401 }));
          }
          if (!scopes.includes(requiredScope)) {
            return yield* Effect.fail(HttpServerResponse.text("Forbidden", { status: 403 }));
          }
          return {
            sessionId: "test-session",
            scopes,
          };
        },
      ),
    }),
  );
}

export function makePapilotTestLayer(
  workspace: TestWorkspace,
  manuscriptOptions?: ManuscriptServiceOptions,
) {
  const hostLayer = makeTestHostLayer(workspace);
  const hooksLayer = ServerExtensions.layerProjectLifecycleHooks;
  const sqliteLayer = PapilotSqlite.layerMemory;
  const baseDeps = Layer.mergeAll(hostLayer, hooksLayer, sqliteLayer);
  const servicesLayer = manuscriptOptions
    ? ManuscriptService.makeLayer(manuscriptOptions).pipe(
        Layer.provideMerge(
          Layer.mergeAll(AnnotationService.layer, PapilotSettingsService.layer).pipe(
            Layer.provideMerge(ManuscriptEvents.layer),
          ),
        ),
      )
    : layerPapilotServices;
  return Layer.provideMerge(layerPapilotProjectHooks, servicesLayer).pipe(
    Layer.provideMerge(baseDeps),
  );
}

export function writeDisposablePaper(
  root: string,
  files: Record<string, string> = {
    "main.tex": [
      "\\documentclass{article}",
      "\\begin{document}",
      "\\section{Introduction}",
      "\\input{sections/intro}",
      "\\end{document}",
      "",
    ].join("\n"),
    "sections/intro.tex": [
      "Opening words.",
      "",
      "A unique paragraph about pelicans.",
      "",
      "Closing words.",
      "",
    ].join("\n"),
  },
): string {
  for (const [relative, content] of Object.entries(files)) {
    const target = NodePath.join(root, relative);
    NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
    NodeFS.writeFileSync(target, content, "utf8");
  }
  return root;
}
