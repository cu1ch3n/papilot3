import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import { makePgliteRelayDb } from "../persistence/pgliteTestDb.ts";
import * as ActivitySync from "./ActivitySync.ts";

describe("ActivitySync", () => {
  it.effect(
    "paginates incrementally, deduplicates identical re-pushes, propagates updates, and clears",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse("2026-12-12T00:00:00.000Z"));
        const { layer } = yield* makePgliteRelayDb;
        const sync = yield* Effect.service(ActivitySync.ActivitySync).pipe(
          Effect.provide(ActivitySync.layer.pipe(Layer.provide(layer))),
        );

        const initial = yield* sync.pull({ userId: "user-1", afterSeq: 0, limit: 10 });
        expect(initial).toEqual({ events: [], nextSeq: 0, hasMore: false, totalCount: 0 });

        // Push 3 events from Mac
        const firstPush = yield* sync.push({
          userId: "user-1",
          deviceLabel: "Mac-mini",
          events: [
            {
              key: "usage:1",
              at: 1700000001000,
              kind: "token_usage",
              projectId: "proj-1",
              projectName: "Paper A",
              agent: "codex",
              model: "gpt-5.4",
              data: { input: 100, output: 50, total: 150 },
            },
            {
              key: "usage:2",
              at: 1700000002000,
              kind: "token_usage",
              projectId: "proj-1",
              projectName: "Paper A",
              agent: "codex",
              model: "gpt-5.4",
              data: { input: 200, output: 80, total: 280 },
            },
            {
              key: "decision:1",
              at: 1700000003000,
              kind: "review_decision",
              projectId: "proj-1",
              projectName: "Paper A",
              data: { action: "accept", count: 1 },
            },
          ],
        });
        expect(firstPush.accepted).toBe(3);
        expect(firstPush.latestSeq).toBeGreaterThan(0);

        // Pull with limit=2 paginates cleanly across pages
        const page1 = yield* sync.pull({ userId: "user-1", afterSeq: 0, limit: 2 });
        expect(page1.events).toHaveLength(2);
        expect(page1.hasMore).toBe(true);
        expect(page1.totalCount).toBe(3);

        const page2 = yield* sync.pull({ userId: "user-1", afterSeq: page1.nextSeq, limit: 2 });
        expect(page2.events).toHaveLength(1);
        expect(page2.hasMore).toBe(false);
        expect(page2.totalCount).toBe(3);
        expect(page2.events[0]?.key).toBe("decision:1");

        // Re-pushing identical event does NOT bump seq (no redundant pulls!)
        const noopPush = yield* sync.push({
          userId: "user-1",
          deviceLabel: "Mac-mini",
          events: [
            {
              key: "decision:1",
              at: 1700000003000,
              kind: "review_decision",
              projectId: "proj-1",
              projectName: "Paper A",
              data: { action: "accept", count: 1 },
            },
          ],
        });
        expect(noopPush.latestSeq).toBe(page2.nextSeq);
        const afterNoop = yield* sync.pull({
          userId: "user-1",
          afterSeq: page2.nextSeq,
          limit: 10,
        });
        expect(afterNoop.events).toHaveLength(0);

        // Updating undoneAt DOES bump seq so other devices see the undo!
        yield* sync.push({
          userId: "user-1",
          deviceLabel: "Mac-mini",
          events: [
            {
              key: "decision:1",
              at: 1700000003000,
              kind: "review_decision",
              projectId: "proj-1",
              projectName: "Paper A",
              undoneAt: 1700000009000,
              data: { action: "accept", count: 1 },
            },
          ],
        });
        const afterUndo = yield* sync.pull({
          userId: "user-1",
          afterSeq: page2.nextSeq,
          limit: 10,
        });
        expect(afterUndo.events).toHaveLength(1);
        expect(afterUndo.events[0]?.undoneAt).toBe(1700000009000);

        // Clear deletes all events for this user without affecting other users
        yield* sync.push({
          userId: "user-2",
          events: [
            { key: "usage:other", at: 1700000001000, kind: "token_usage", data: { total: 10 } },
          ],
        });
        yield* sync.clear({ userId: "user-1" });
        const afterClear1 = yield* sync.pull({ userId: "user-1", afterSeq: 0, limit: 10 });
        const afterClear2 = yield* sync.pull({ userId: "user-2", afterSeq: 0, limit: 10 });
        expect(afterClear1.totalCount).toBe(0);
        expect(afterClear2.totalCount).toBe(1);
      }),
  );

  it.effect("rejects a single request batch exceeding MAX_ACTIVITY_SYNC_BATCH", () =>
    Effect.gen(function* () {
      const { layer } = yield* makePgliteRelayDb;
      const sync = yield* Effect.service(ActivitySync.ActivitySync).pipe(
        Effect.provide(ActivitySync.layer.pipe(Layer.provide(layer))),
      );
      const oversized = Array.from(
        { length: ActivitySync.MAX_ACTIVITY_SYNC_BATCH + 1 },
        (_, i) => ({
          key: `k:${i}`,
          at: 1700000000000 + i,
          kind: "token_usage",
          data: { total: 1 },
        }),
      );
      const err = yield* Effect.flip(sync.push({ userId: "user-1", events: oversized }));
      expect(err._tag).toBe("ActivitySyncBatchTooLarge");
    }),
  );
});
