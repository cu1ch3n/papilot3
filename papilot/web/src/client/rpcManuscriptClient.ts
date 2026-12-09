import {
  PapilotRpcError,
  PapilotRpcGroup,
  type ManuscriptBuild,
  type ManuscriptStreamEvent,
  type PaperProjectDetectResult,
  type PaperProjectGetResult,
} from "@papilot/contracts";
import { EnvironmentSupervisor } from "@t3tools/client-runtime/connection";
import {
  currentSession,
  EnvironmentRpcUnavailableError,
  isAuthorizationFailure,
  isLostTransportCause,
} from "@t3tools/client-runtime/rpc";
import { resolveDeviceHubAccess } from "@t3tools/client-runtime/state/deviceHubAccess";
import {
  createEnvironmentCommand,
  createEnvironmentSubscriptionAtomFamily,
  runAtomCommand,
} from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentAuthorizationError,
  EnvironmentId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type * as RpcClient from "effect/rpc/RpcClient";
import type * as RpcClientError from "effect/rpc/RpcClientError";
import type * as RpcGroup from "effect/rpc/RpcGroup";
import { useComposerDraftStore } from "~/composerDraftStore";
import { connectionAtomRuntime } from "~/connection/runtime";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentThreadShells } from "~/state/threads";

import type {
  CreateAnnotationInput,
  ManuscriptAnnotation,
  ManuscriptBuildState,
  ManuscriptClient,
  OutlineItem,
  UpdateAnnotationInput,
} from "./manuscriptClient";
import type { PaperDetection } from "./paperThreadMode";
import {
  toIso,
  toManuscriptAnnotation,
  toProblems,
  toProgress,
  toServerKind,
} from "./serverMapping";

type PapilotClient = RpcClient.RpcClient<
  RpcGroup.Rpcs<typeof PapilotRpcGroup>,
  RpcClientError.RpcClientError
>;
type PapilotCallError =
  | PapilotRpcError
  | EnvironmentAuthorizationError
  | RpcClientError.RpcClientError;
type PapilotRun = (client: PapilotClient) => Effect.Effect<unknown, PapilotCallError>;

const unavailable = (message: string) => new PapilotRpcError({ code: "unavailable", message });

const withPapilotClient = (run: PapilotRun) =>
  Effect.scoped(
    Effect.gen(function* () {
      const session = yield* currentSession();
      if (session.makeExtensionClient === undefined) {
        return yield* unavailable("This connection cannot reach Papilot.");
      }
      return yield* run(yield* session.makeExtensionClient(PapilotRpcGroup));
    }),
  );

const papilotCommand = createEnvironmentCommand(connectionAtomRuntime, {
  label: "papilot:rpc",
  execute: withPapilotClient,
});

// The artifact route can't take bearer or DPoP headers from a plain fetch, so it gets the same
// short-lived media ticket the app's own media URLs use.
const pdfAccessCommand = createEnvironmentCommand(connectionAtomRuntime, {
  label: "papilot:pdf-access",
  execute: Effect.fn("papilot.pdfAccess")(function* (path: string) {
    const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
    const prepared = yield* SubscriptionRef.get(supervisor.prepared);
    if (Option.isNone(prepared)) return yield* unavailable("The environment is not connected.");
    const access = yield* resolveDeviceHubAccess({ prepared: prepared.value, hubBasePath: path });
    const url = new URL(access.httpBase);
    for (const [name, value] of Object.entries(access.query)) url.searchParams.set(name, value);
    return { url: url.toString(), credentials: access.credentials };
  }),
});

// `Stream.unwrap` runs its effect in the stream's scope, so the client lives as long as the stream.
const subscribeFamily = createEnvironmentSubscriptionAtomFamily(connectionAtomRuntime, {
  label: "papilot:manuscript-subscribe",
  subscribe: (input: { readonly projectId: ProjectId; readonly threadId?: ThreadId }) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const session = yield* currentSession();
        if (session.makeExtensionClient === undefined) return Stream.empty;
        const client = yield* session.makeExtensionClient(PapilotRpcGroup);
        return client["papilot.manuscript.subscribe"](input);
      }),
    ),
});

function causeMessage(cause: Cause.Cause<unknown>): string {
  const error = Cause.squash(cause);
  return error instanceof Error ? error.message : String(error);
}

interface ProjectState {
  build: ManuscriptBuildState;
  /** The newest build's key, PDF or not; problems belong to it. */
  latestKey: string | null;
  /** Why the last compile was refused while no build exists; an empty snapshot can't clear it. */
  refusal: string | null;
  annotations: ReadonlyArray<ManuscriptAnnotation>;
  readonly buildListeners: Set<(state: ManuscriptBuildState) => void>;
  readonly annotationListeners: Set<(annotations: ReadonlyArray<ManuscriptAnnotation>) => void>;
  stop: (() => void) | null;
}

const IDLE_STATE: ManuscriptBuildState = {
  status: "idle",
  buildKey: null,
  progress: null,
  problems: [],
  error: null,
  updatedAt: new Date(0).toISOString(),
};

/**
 * The manuscript client for one environment and thread, backed by the Papilot RPCs. A thread with
 * its own worktree builds that checkout; without a thread the project root is built. State per
 * project comes from `papilot.manuscript.subscribe`; problems are fetched whenever a build settles.
 */
export function createRpcManuscriptClient(
  environmentId: EnvironmentId,
  threadId: ThreadId | null = null,
): ManuscriptClient {
  const projects = new Map<string, ProjectState>();
  const checkout = threadId ? { threadId } : {};

  const call = async <A>(run: (client: PapilotClient) => Effect.Effect<A, PapilotCallError>) => {
    const result = await runAtomCommand(
      appAtomRegistry,
      papilotCommand,
      { environmentId, input: run as PapilotRun },
      { reportFailure: false },
    );
    if (AsyncResult.isSuccess(result)) return result.value as A;
    throw new Error(causeMessage(result.cause));
  };

  const stateFor = (projectId: string): ProjectState => {
    let state = projects.get(projectId);
    if (!state) {
      state = {
        build: IDLE_STATE,
        latestKey: null,
        refusal: null,
        annotations: [],
        buildListeners: new Set(),
        annotationListeners: new Set(),
        stop: null,
      };
      projects.set(projectId, state);
    }
    return state;
  };

  const publishBuild = (state: ProjectState, build: ManuscriptBuildState) => {
    state.build = build;
    for (const listener of state.buildListeners) listener(build);
  };
  const publishAnnotations = (
    state: ProjectState,
    annotations: ReadonlyArray<ManuscriptAnnotation>,
  ) => {
    state.annotations = annotations;
    for (const listener of state.annotationListeners) listener(annotations);
  };

  const refreshProblems = (projectId: string, state: ProjectState) => {
    void call((client) =>
      client["papilot.manuscript.problems"]({ projectId: projectId as ProjectId, ...checkout }),
    )
      .then((result) => {
        if (result.key !== undefined && result.key !== state.latestKey) return;
        publishBuild(state, { ...state.build, problems: toProblems(result.problems) });
      })
      .catch(() => undefined);
  };

  const applyBuild = (projectId: string, state: ProjectState, build: ManuscriptBuild) => {
    const latestKey = build.key ?? null;
    const sameBuild = latestKey === state.latestKey;
    state.latestKey = latestKey;
    if (latestKey !== null) state.refusal = null;
    const refusal = build.status === "idle" ? state.refusal : null;
    publishBuild(state, {
      status: refusal !== null ? "failed" : build.status,
      // A failed first build has a key but no PDF; only a build with a PDF can be opened.
      buildKey: build.pdfUrl !== undefined ? latestKey : null,
      progress: toProgress(build.progress),
      problems: sameBuild ? state.build.problems : [],
      error: refusal ?? build.error ?? null,
      updatedAt: toIso(build.builtAt),
    });
    if (build.status === "ready" || build.status === "failed") refreshProblems(projectId, state);
  };

  const applyEvent = (projectId: string, state: ProjectState, event: ManuscriptStreamEvent) => {
    switch (event.type) {
      case "snapshot":
        applyBuild(projectId, state, event.snapshot.build);
        publishAnnotations(state, event.snapshot.annotations.map(toManuscriptAnnotation));
        return;
      case "build_updated":
        applyBuild(projectId, state, event.build);
        return;
      case "build_progress":
        publishBuild(state, {
          ...state.build,
          status: "building",
          progress: toProgress(event.progress),
        });
        return;
      case "annotation_upserted": {
        const next = toManuscriptAnnotation(event.annotation);
        const rest = state.annotations.filter((annotation) => annotation.id !== next.id);
        publishAnnotations(state, event.annotation.deletedAt ? rest : [...rest, next]);
        return;
      }
      case "annotation_removed":
        publishAnnotations(
          state,
          state.annotations.filter((annotation) => annotation.id !== event.annotationId),
        );
        return;
      case "annotations_replaced":
        publishAnnotations(state, event.annotations.map(toManuscriptAnnotation));
        return;
      default:
        return;
    }
  };

  const ensureSubscribed = (projectId: string, state: ProjectState) => {
    if (state.stop) return;
    const atom = subscribeFamily({
      environmentId,
      input: { projectId: projectId as ProjectId, ...checkout },
    });
    state.stop = appAtomRegistry.subscribe(
      atom,
      (result) => {
        if (AsyncResult.isSuccess(result)) applyEvent(projectId, state, result.value);
      },
      { immediate: true },
    );
  };

  const releaseIfUnused = (state: ProjectState) => {
    if (state.buildListeners.size > 0 || state.annotationListeners.size > 0) return;
    state.stop?.();
    state.stop = null;
  };

  return {
    async loadPdfBytes(projectId, buildKey) {
      if (!projectId) throw new Error("No project is open.");
      const key = buildKey ?? stateFor(projectId).build.buildKey;
      if (!key) throw new Error("No PDF has been built yet.");
      const path = `/api/papilot/projects/${encodeURIComponent(projectId)}/builds/${encodeURIComponent(key)}/pdf`;
      const result = await runAtomCommand(
        appAtomRegistry,
        pdfAccessCommand,
        { environmentId, input: path },
        { reportFailure: false },
      );
      if (AsyncResult.isFailure(result)) throw new Error(causeMessage(result.cause));
      const { url, credentials } = result.value;
      const response = await fetch(url, { credentials: credentials ? "include" : "omit" });
      if (!response.ok) throw new Error(`The PDF request failed (${response.status}).`);
      return response.arrayBuffer();
    },
    getBuildState(projectId) {
      return projectId ? stateFor(projectId).build : IDLE_STATE;
    },
    subscribeBuildState(projectId, listener) {
      if (!projectId) return () => undefined;
      const state = stateFor(projectId);
      state.buildListeners.add(listener);
      ensureSubscribed(projectId, state);
      return () => {
        state.buildListeners.delete(listener);
        releaseIfUnused(state);
      };
    },
    async compile(projectId) {
      if (!projectId) return IDLE_STATE;
      const state = stateFor(projectId);
      try {
        const build = await call((client) =>
          client["papilot.manuscript.compile"]({ projectId: projectId as ProjectId, ...checkout }),
        );
        applyBuild(projectId, state, build);
      } catch (cause) {
        // Refused with no build on record (no LaTeX document, say): the refusal is all there is
        // to show. A refusal beside an existing build (a cancel) leaves that build in view.
        if (state.latestKey === null) {
          const error = cause instanceof Error ? cause.message : String(cause);
          state.refusal = error;
          publishBuild(state, { ...state.build, status: "failed", progress: null, error });
        }
      }
      return state.build;
    },
    listAnnotations(projectId) {
      return projectId ? stateFor(projectId).annotations : [];
    },
    subscribeAnnotations(projectId, listener) {
      if (!projectId) return () => undefined;
      const state = stateFor(projectId);
      state.annotationListeners.add(listener);
      ensureSubscribed(projectId, state);
      return () => {
        state.annotationListeners.delete(listener);
        releaseIfUnused(state);
      };
    },
    async createAnnotation(projectId, input: CreateAnnotationInput) {
      if (!projectId) throw new Error("No project is open.");
      const state = stateFor(projectId);
      // The server reads the source lines under the mark from this build's SyncTeX.
      const created = await call((client) =>
        client["papilot.annotations.create"]({
          projectId: projectId as ProjectId,
          key: state.build.buildKey ?? "",
          kind: toServerKind(input.kind),
          page: input.page,
          rect: input.rect,
          rects: input.rects,
          comment: input.comment,
          quote: input.quote,
          ...(input.group ? { group: input.group } : {}),
          ...(input.stamp ? { stamp: input.stamp } : {}),
        }),
      );
      const annotation = toManuscriptAnnotation(created);
      publishAnnotations(state, [
        ...state.annotations.filter((existing) => existing.id !== annotation.id),
        annotation,
      ]);
      return annotation;
    },
    async updateAnnotation(projectId, id, patch: UpdateAnnotationInput) {
      if (!projectId) return null;
      const updated = await call((client) =>
        client["papilot.annotations.update"]({
          projectId: projectId as ProjectId,
          annotationId: id,
          ...(patch.comment !== undefined ? { comment: patch.comment } : {}),
          ...(patch.group !== undefined ? { group: patch.group } : {}),
        }),
      ).catch(() => null);
      return updated ? toManuscriptAnnotation(updated) : null;
    },
    async deleteAnnotation(projectId, id) {
      if (!projectId) return false;
      return call((client) =>
        client["papilot.annotations.delete"]({
          projectId: projectId as ProjectId,
          annotationId: id,
        }),
      ).then(
        () => true,
        () => false,
      );
    },
    async restoreAnnotation(projectId, annotation) {
      if (!projectId) throw new Error("No project is open.");
      const restored = await call((client) =>
        client["papilot.annotations.restore"]({
          projectId: projectId as ProjectId,
          annotationId: annotation.id,
        }),
      );
      return toManuscriptAnnotation(restored);
    },
    async getOutline(projectId, buildKey): Promise<ReadonlyArray<OutlineItem>> {
      if (!projectId) return [];
      const outline = await call((client) =>
        client["papilot.outline.get"]({ projectId: projectId as ProjectId, ...checkout }),
      ).catch(() => null);
      // Headings carry source positions; SyncTeX places each on its PDF page.
      const placed = await Promise.all(
        (outline?.nodes ?? []).map(async (node) => {
          const forward = await call((client) =>
            client["papilot.synctex.forward"]({
              projectId: projectId as ProjectId,
              ...(buildKey ? { buildKey } : {}),
              file: node.file,
              line: node.line,
            }),
          ).catch(() => null);
          const page = forward?.place?.page ?? forward?.boxes[0]?.page;
          if (page === undefined) return null;
          return {
            id: node.id,
            title: node.title,
            page: forward?.place ? page + 1 : page,
            level: node.level,
          };
        }),
      );
      return placed.filter((item): item is OutlineItem => item !== null);
    },
  };
}

interface PaperQueries {
  readonly detect: () => Promise<Exit.Exit<PaperProjectDetectResult, unknown>>;
  readonly saved: () => Promise<Exit.Exit<PaperProjectGetResult, unknown>>;
}

const isPapilotRpcError = Schema.is(PapilotRpcError);
const isNotConnectedError = Schema.is(EnvironmentRpcUnavailableError);

const failsWith = (cause: Cause.Cause<unknown>, test: (error: unknown) => boolean) =>
  cause.reasons.some((reason) => reason._tag === "Fail" && test(reason.error));

function settleFailure(cause: Cause.Cause<unknown>): false | null {
  // The connection isn't up or dropped the call; asking again may work.
  if (isLostTransportCause(cause) || failsWith(cause, isNotConnectedError)) {
    throw Cause.squash(cause);
  }
  if (failsWith(cause, (error) => isPapilotRpcError(error) && error.code === "unavailable")) {
    return false;
  }
  return null;
}

/**
 * Whether the checkout has a root LaTeX document now, by the server's discovery. Discovery needs
 * operate scope, so a read-only connection is told whether a paper was saved instead. Papilot being
 * unavailable here means "not a paper", a dropped connection rejects, and other failures give null.
 */
export async function decidePaper(queries: PaperQueries): Promise<boolean | null> {
  const found = await queries.detect();
  if (Exit.isSuccess(found)) return found.value.main !== null;
  if (!isAuthorizationFailure(found.cause)) return settleFailure(found.cause);
  const saved = await queries.saved();
  return Exit.isSuccess(saved) ? saved.value.paper !== null : settleFailure(saved.cause);
}

const runOf = (
  shell: {
    readonly latestRun?: { readonly runId: string; readonly completedAt?: unknown } | null;
  } | null,
) => (shell?.latestRun?.completedAt ? shell.latestRun.runId : null);

export const serverPaperDetection: PaperDetection = {
  detect: async (target, projectId) => {
    const drafts = useComposerDraftStore.getState();
    const environmentId =
      target.kind === "server"
        ? target.threadRef.environmentId
        : (drafts.getDraftSession(target.draftId)?.environmentId ??
          drafts.getPromotedDraftRedirect(target.draftId)?.environmentId);
    if (environmentId === undefined) throw new Error("This draft has no environment yet.");
    const call = async <A>(run: (client: PapilotClient) => Effect.Effect<A, PapilotCallError>) => {
      const result = await runAtomCommand(
        appAtomRegistry,
        papilotCommand,
        { environmentId, input: run },
        { reportFailure: false },
      );
      return AsyncResult.isSuccess(result)
        ? Exit.succeed(result.value as A)
        : Exit.failCause(result.cause);
    };
    return decidePaper({
      detect: () => call((client) => client["papilot.paper.detect"]({ projectId })),
      saved: () => call((client) => client["papilot.paper.get"]({ projectId })),
    });
  },
  watchRuns: (target, onFinished) => {
    if (target.kind !== "server") return () => undefined;
    const shellAtom = environmentThreadShells.quietThreadShellAtom(target.threadRef);
    let finished = runOf(appAtomRegistry.get(shellAtom));
    return appAtomRegistry.subscribe(shellAtom, (shell) => {
      const run = runOf(shell);
      if (run === null || run === finished) return;
      finished = run;
      onFinished();
    });
  },
};

const clientsByCheckout = new Map<string, ManuscriptClient>();

export function getRpcManuscriptClient(
  environmentId: EnvironmentId,
  threadId: ThreadId | null,
): ManuscriptClient {
  const key = `${environmentId}\u0000${threadId ?? ""}`;
  let client = clientsByCheckout.get(key);
  if (!client) {
    client = createRpcManuscriptClient(environmentId, threadId);
    clientsByCheckout.set(key, client);
  }
  return client;
}
