import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  ProjectId,
  ProviderInstanceId,
  SourceControlProviderKind,
  ThreadId,
  type OrchestrationProjectShell,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadShell,
  type PullRequestActivity,
  type PullRequestDetail,
  type PullRequestSummary,
  type ThreadPullRequestLink,
  type ThreadPullRequestWatch,
} from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as ServerConfig from "../config.ts";
import * as GitManager from "../git/GitManager.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as PullRequestSyncReactor from "../orchestration-v2/PullRequestSyncReactor.ts";
import * as PullRequestWatchReactor from "../orchestration-v2/PullRequestWatchReactor.ts";
import * as ThreadPullRequestService from "../orchestration-v2/ThreadPullRequestService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  isServerFeatureFlagEnabled,
  PULL_REQUESTS_AND_ISSUES_FLAG_ID,
  registerServerFeatureFlag,
  resetServerFeatureFlagsForTests,
  runWhileServerFeatureFlagEnabled,
} from "./featureFlags.ts";

const NOW_ISO = "2026-08-28T12:00:00.000Z";
const NOW = DateTime.makeUnsafe(NOW_ISO);
const PROJECT_ID = ProjectId.make("flag-test-project");
const THREAD_ID = ThreadId.make("flag-test-thread");
const testCrypto = SecureRandom.make((size) => new Uint8Array(size).fill(1));

const makeServerSettingsLayer = (baseDir?: string) =>
  ServerSettings.layer.pipe(
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(NodeCrypto.layer),
    Layer.provide(ManagedPolicy.layerTest()),
    Layer.provideMerge(Layer.fresh(SqlitePersistence.layerMemory)),
    Layer.provideMerge(
      Layer.fresh(
        ServerConfig.layerTest(process.cwd(), baseDir ?? { prefix: "papilot-feature-flag-test-" }),
      ),
    ),
  );

function makeThreadShell(): OrchestrationV2ThreadShell {
  return {
    id: THREAD_ID,
    projectId: PROJECT_ID,
    title: "PR flag test thread",
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5",
    },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: "feat/server-flag",
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: THREAD_ID, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    activeRunId: null,
    latestRunId: null,
    status: "idle",
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    createdAt: NOW,
    updatedAt: NOW,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
}

function makeWatch(): ThreadPullRequestWatch {
  return {
    startedAt: "2026-08-28T11:55:00.000Z",
    headSha: "abc123",
    failedChecks: [],
    passed: false,
    passedChecks: [],
    remarksThrough: "2026-08-28T11:55:00.000Z",
    remarkIds: [],
    conflicting: false,
    rebaseRequired: false,
    mergeQueueRemovalId: null,
    wakes: 0,
    awaitingBaseline: "all",
  };
}

function makeLinkedPr(): ThreadPullRequestLink {
  return {
    host: "github.com",
    repository: "acme/project",
    number: 42,
    url: "https://github.com/acme/project/pull/42",
    source: "manual",
    linkedAt: "2026-08-28T11:50:00.000Z",
    snapshot: null,
    stack: null,
    watch: makeWatch(),
  };
}

function makeSummary(): PullRequestSummary {
  return {
    provider: SourceControlProviderKind.make("github"),
    projectId: PROJECT_ID,
    repository: "acme/project",
    number: 42,
    title: "Flagged PR",
    url: "https://github.com/acme/project/pull/42",
    state: "open",
    isDraft: false,
    headBranch: "feat/server-flag",
    baseBranch: "main",
    updatedAt: NOW_ISO,
    author: { login: "alice", name: "Alice", avatarUrl: null },
    reviewDecision: null,
    checksState: "pending",
    mergeability: "mergeable",
    rebaseRequired: false,
    additions: 1,
    deletions: 0,
    changedFiles: 1,
    mergedAt: null,
    closedAt: null,
  };
}

function makeDetail(): PullRequestDetail {
  return {
    provider: SourceControlProviderKind.make("github"),
    capabilities: {
      diff: true,
      comment: true,
      actions: [],
      mergeMethods: [],
      search: false,
      checksAlwaysReport: true,
      review: { inlineComment: false, reply: false, resolve: false, verdicts: [] },
      reviewers: { request: false, listCandidates: false },
    },
    viewerPermissions: {
      actions: [],
      comment: true,
      resolve: true,
      verdicts: [],
      requestReviewers: false,
    },
    projectId: PROJECT_ID,
    projectTitle: "Flagged project",
    workspaceRoot: "/workspace/flagged",
    repository: "acme/project",
    number: 42,
    title: "Flagged PR",
    body: "",
    url: "https://github.com/acme/project/pull/42",
    author: { login: "alice", name: "Alice", avatarUrl: null },
    state: "open",
    isDraft: false,
    mergeability: "mergeable",
    additions: 1,
    deletions: 0,
    changedFiles: 1,
    headBranch: "feat/server-flag",
    headSha: "abc123",
    baseBranch: "main",
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO,
    mergedAt: null,
    closedAt: null,
    reviewers: [],
    labels: [],
    checks: [],
    mergeCapabilities: { merge: true, squash: true, rebase: true },
  };
}

function makeActivity(): PullRequestActivity {
  return {
    comments: [],
    commentCount: 0,
    commentsTruncated: false,
    reviewThreads: [],
    commits: [],
  };
}

describe("server extension feature flags", () => {
  it.layer(NodeServices.layer)(
    "persists extensionFeatureFlags round-trip via ServerSettings",
    (it) => {
      it.effect("saves overrides to settings.json, reloads them, and clears on null", () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "papilot-flag-persist-" });

          const firstRun = Effect.gen(function* () {
            const settings = yield* ServerSettings.ServerSettingsService;
            const initial = yield* settings.getSettings;
            assert.deepStrictEqual(initial.extensionFeatureFlags, {});

            const updated = yield* settings.updateSettings({
              extensionFeatureFlags: { [PULL_REQUESTS_AND_ISSUES_FLAG_ID]: true },
            });
            assert.deepStrictEqual(updated.extensionFeatureFlags, {
              [PULL_REQUESTS_AND_ISSUES_FLAG_ID]: true,
            });
          }).pipe(Effect.provide(makeServerSettingsLayer(tempDir)));
          yield* firstRun;

          const secondRun = Effect.gen(function* () {
            const settings = yield* ServerSettings.ServerSettingsService;
            const reloaded = yield* settings.getSettings;
            assert.deepStrictEqual(reloaded.extensionFeatureFlags, {
              [PULL_REQUESTS_AND_ISSUES_FLAG_ID]: true,
            });

            const cleared = yield* settings.updateSettings({
              extensionFeatureFlags: { [PULL_REQUESTS_AND_ISSUES_FLAG_ID]: null },
            });
            assert.deepStrictEqual(cleared.extensionFeatureFlags, {});
          }).pipe(Effect.provide(makeServerSettingsLayer(tempDir)));
          yield* secondRun;

          const thirdRun = Effect.gen(function* () {
            const settings = yield* ServerSettings.ServerSettingsService;
            const afterClear = yield* settings.getSettings;
            assert.deepStrictEqual(afterClear.extensionFeatureFlags, {});
          }).pipe(Effect.provide(makeServerSettingsLayer(tempDir)));
          yield* thirdRun;
        }),
      );
    },
  );

  it.layer(NodeServices.layer)("keeps unregistered flags enabled without extensions", (it) => {
    it.effect("starts worker immediately when no extension registered the flag", () =>
      Effect.gen(function* () {
        resetServerFeatureFlagsForTests();
        const starts = yield* Ref.make(0);
        const stops = yield* Ref.make(0);

        yield* Effect.scoped(
          Effect.gen(function* () {
            const settings = yield* ServerSettings.ServerSettingsService;
            yield* runWhileServerFeatureFlagEnabled(
              PULL_REQUESTS_AND_ISSUES_FLAG_ID,
              Effect.acquireRelease(
                Ref.update(starts, (n) => n + 1),
                () => Ref.update(stops, (n) => n + 1),
              ),
            );
            assert.strictEqual(yield* Ref.get(starts), 1);
            assert.strictEqual(yield* Ref.get(stops), 0);

            // Unregistered flags ignore overrides so upstream stays unchanged when no extension loads.
            yield* settings.updateSettings({
              extensionFeatureFlags: { [PULL_REQUESTS_AND_ISSUES_FLAG_ID]: false },
            });
            yield* Effect.yieldNow;
            assert.strictEqual(
              isServerFeatureFlagEnabled(PULL_REQUESTS_AND_ISSUES_FLAG_ID, {
                [PULL_REQUESTS_AND_ISSUES_FLAG_ID]: false,
              }),
              true,
            );
            assert.strictEqual(yield* Ref.get(stops), 0);
          }).pipe(Effect.provide(makeServerSettingsLayer())),
        );

        assert.strictEqual(yield* Ref.get(stops), 1);
      }),
    );
  });

  it.layer(NodeServices.layer)(
    "keeps PR reactors and ThreadPullRequestService idle while off, runs them when toggled on, and stops them cleanly when toggled off",
    (it) => {
      it.effect("dynamically starts and stops all three PR workers via ServerSettings", () =>
        Effect.gen(function* () {
          resetServerFeatureFlagsForTests();
          const unregister = registerServerFeatureFlag({
            id: PULL_REQUESTS_AND_ISSUES_FLAG_ID,
            defaultEnabled: false,
          });

          try {
            const project: OrchestrationProjectShell = {
              id: PROJECT_ID,
              title: "Flagged project",
              workspaceRoot: "/workspace/flagged",
              defaultModelSelection: null,
              scripts: [],
              createdAt: "2026-08-01T00:00:00.000Z",
              updatedAt: NOW_ISO,
            };
            const thread = makeThreadShell();
            const link = makeLinkedPr();

            const summaryCalls = yield* Ref.make(0);
            const watchDetailCalls = yield* Ref.make(0);
            const branchLookups = yield* Ref.make(0);
            const firstSyncDone = yield* Deferred.make<void>();
            const firstWatchDone = yield* Deferred.make<void>();
            const firstBranchLookupDone = yield* Deferred.make<void>();
            const domainEvents = yield* Queue.unbounded<OrchestrationV2DomainEvent>();

            const dependencies = Layer.mergeAll(
              makeServerSettingsLayer(),
              Layer.mock(PullRequestService.PullRequestService)({
                withSharedProjectReads: (effect) => effect,
                batchesReads: () => Effect.succeed(true),
                summary: () =>
                  Ref.update(summaryCalls, (n) => n + 1).pipe(
                    Effect.andThen(Deferred.succeed(firstSyncDone, undefined)),
                    Effect.as(makeSummary()),
                  ),
                stack: () => Effect.succeed(null),
                detail: () =>
                  Ref.update(watchDetailCalls, (n) => n + 1).pipe(
                    Effect.andThen(Deferred.succeed(firstWatchDone, undefined)),
                    Effect.as(makeDetail()),
                  ),
                activity: () => Effect.succeed(makeActivity()),
                watchFingerprint: () => Effect.succeed(null),
                changes: () => Stream.empty,
                invalidate: () => Effect.void,
                subscribeStateChanges: Effect.succeed(Stream.empty),
                notifyLinkedThreadsChanged: Effect.void,
              }),
              Layer.mock(GitManager.GitManager)({
                subscribePullRequestStateChanges: Effect.succeed(Stream.empty),
                branchPullRequest: () =>
                  Ref.update(branchLookups, (n) => n + 1).pipe(
                    Effect.andThen(Deferred.succeed(firstBranchLookupDone, undefined)),
                    Effect.as(null),
                  ),
              }),
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getThreadsWithPullRequests: () =>
                  Effect.succeed([
                    {
                      id: THREAD_ID,
                      projectId: PROJECT_ID,
                      lineage: {
                        parentThreadId: null,
                        relationshipToParent: null,
                        rootThreadId: THREAD_ID,
                      },
                      settledOverride: null,
                      settledAt: null,
                      pullRequests: [link],
                    },
                  ]),
              }),
              Layer.mock(ProjectStore.ProjectStoreV2)({
                listShells: () => Effect.succeed([project]),
                getShell: () => Effect.succeedSome(project),
              }),
              Layer.mock(Orchestrator.OrchestratorV2)({
                streamDomainEvents: Stream.fromQueue(domainEvents),
                getPullRequestSnapshot: () =>
                  Effect.succeed({
                    schemaVersion: 2,
                    snapshotSequence: 1,
                    threads: [thread],
                    archivedThreads: [],
                  }),
                dispatch: () => Effect.succeed({ sequence: 1, storedEvents: [] }),
              }),
              Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({
                resolve: () =>
                  Effect.succeed({
                    canonicalKey: "github.com/acme/project",
                    locator: {
                      source: "git-remote" as const,
                      remoteName: "origin",
                      remoteUrl: "git@github.com:acme/project.git",
                    },
                    provider: SourceControlProviderKind.make("github"),
                    owner: "acme",
                    name: "project",
                  }),
              }),
              Layer.mock(BackgroundPolicy.BackgroundPolicy)({
                shouldRunScopeWork: () => Effect.succeed(true),
                shouldRunOpportunisticWork: Effect.succeed(true),
              }),
              Layer.succeed(SecureRandom.SecureRandom, testCrypto),
            );

            yield* Effect.scoped(
              Effect.gen(function* () {
                const settings = yield* ServerSettings.ServerSettingsService;
                const syncReactor = yield* PullRequestSyncReactor.make;
                const watchReactor = yield* PullRequestWatchReactor.make;

                // Mirror apps/server/src/server.ts: all three PR workers gated on the same flag.
                yield* runWhileServerFeatureFlagEnabled(
                  PULL_REQUESTS_AND_ISSUES_FLAG_ID,
                  syncReactor.start(),
                );
                yield* runWhileServerFeatureFlagEnabled(
                  PULL_REQUESTS_AND_ISSUES_FLAG_ID,
                  watchReactor.start(),
                );
                yield* runWhileServerFeatureFlagEnabled(
                  PULL_REQUESTS_AND_ISSUES_FLAG_ID,
                  ThreadPullRequestService.make.pipe(Effect.flatMap((service) => service.start())),
                );

                // Flag defaults to off: advancing the clock produces zero PR host activity.
                yield* TestClock.adjust("5 minutes");
                assert.strictEqual(yield* Ref.get(summaryCalls), 0);
                assert.strictEqual(yield* Ref.get(watchDetailCalls), 0);
                assert.strictEqual(yield* Ref.get(branchLookups), 0);

                // Enable at runtime via ServerSettings (no restart).
                yield* settings.updateSettings({
                  extensionFeatureFlags: { [PULL_REQUESTS_AND_ISSUES_FLAG_ID]: true },
                });

                yield* Deferred.await(firstSyncDone);
                yield* Deferred.await(firstWatchDone);
                yield* Deferred.await(firstBranchLookupDone);

                assert.isAbove(yield* Ref.get(summaryCalls), 0);
                assert.isAbove(yield* Ref.get(watchDetailCalls), 0);
                assert.isAbove(yield* Ref.get(branchLookups), 0);

                // Disable again (reset to default): workers stop cleanly and stay idle on later ticks.
                yield* settings.updateSettings({
                  extensionFeatureFlags: { [PULL_REQUESTS_AND_ISSUES_FLAG_ID]: null },
                });
                yield* TestClock.adjust("1 second");
                const summaryAfterStop = yield* Ref.get(summaryCalls);
                const watchAfterStop = yield* Ref.get(watchDetailCalls);
                const branchAfterStop = yield* Ref.get(branchLookups);

                yield* TestClock.adjust("5 minutes");
                assert.strictEqual(yield* Ref.get(summaryCalls), summaryAfterStop);
                assert.strictEqual(yield* Ref.get(watchDetailCalls), watchAfterStop);
                assert.strictEqual(yield* Ref.get(branchLookups), branchAfterStop);

                // Re-enable: the same reactor instances start again after a stop.
                yield* settings.updateSettings({
                  extensionFeatureFlags: { [PULL_REQUESTS_AND_ISSUES_FLAG_ID]: true },
                });
                yield* TestClock.adjust("5 minutes");
                assert.isAbove(yield* Ref.get(summaryCalls), summaryAfterStop);
                assert.isAbove(yield* Ref.get(watchDetailCalls), watchAfterStop);
                assert.isAbove(yield* Ref.get(branchLookups), branchAfterStop);
              }).pipe(Effect.provide(dependencies)),
            );
          } finally {
            unregister();
            resetServerFeatureFlagsForTests();
          }
        }),
      );
    },
  );
});
