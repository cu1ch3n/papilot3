import {
  isServerFeatureFlagEnabled,
  PULL_REQUESTS_AND_ISSUES_FLAG_ID,
  registerServerFeatureFlag,
  resetServerFeatureFlagsForTests,
} from "@t3tools/shared/serverFeatureFlags";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerSettings from "../serverSettings.ts";

/**
 * Runs a scoped background worker while `flagId` is enabled in server settings.
 * Toggling the flag on forks a child scope and starts the worker; toggling it off closes the child
 * scope so all fibers and subscriptions stop cleanly without restarting the server.
 */
export const runWhileServerFeatureFlagEnabled = Effect.fn("ServerFeatureFlags.runWhileEnabled")(
  function* <E, R>(
    flagId: string,
    start: Effect.Effect<void, E, R | Scope.Scope>,
  ): Effect.fn.Return<void, never, ServerSettings.ServerSettingsService | Scope.Scope | R> {
    const settings = yield* ServerSettings.ServerSettingsService;
    const outer = yield* Scope.Scope;
    const services = yield* Effect.context<R>();
    const lock = yield* Semaphore.make(1);
    let childScope: Scope.Closeable | undefined;

    const sync = Effect.fn("ServerFeatureFlags.sync")(
      function* (overrides: Readonly<Record<string, boolean>>) {
        const enabled = isServerFeatureFlagEnabled(flagId, overrides);
        if (enabled === (childScope !== undefined)) return;
        if (!enabled) {
          const closing = childScope;
          childScope = undefined;
          if (closing !== undefined) {
            yield* Scope.close(closing, Exit.void);
          }
          return;
        }
        const opened = yield* Scope.fork(outer);
        const started = yield* start.pipe(
          Effect.provideService(Scope.Scope, opened),
          Effect.provideContext(services),
          Effect.exit,
        );
        if (Exit.isSuccess(started)) {
          childScope = opened;
        } else {
          yield* Scope.close(opened, Exit.void);
          if (!Cause.hasInterruptsOnly(started.cause)) {
            yield* Effect.logWarning("Extension-gated server worker failed to start", {
              flagId,
              cause: Cause.pretty(started.cause),
            });
          }
        }
      },
      Effect.uninterruptible,
      lock.withPermits(1),
    );

    const changes = yield* settings.subscribeChanges;
    const initial = yield* settings.getSettings.pipe(
      Effect.map((current) => current.extensionFeatureFlags),
      Effect.orElseSucceed(() => ({})),
    );
    yield* sync(initial);
    yield* changes.pipe(
      Stream.map((current) => current.extensionFeatureFlags),
      Stream.runForEach(sync),
      Effect.forkScoped,
    );
  },
);

export {
  isServerFeatureFlagEnabled,
  PULL_REQUESTS_AND_ISSUES_FLAG_ID,
  registerServerFeatureFlag,
  resetServerFeatureFlagsForTests,
};
