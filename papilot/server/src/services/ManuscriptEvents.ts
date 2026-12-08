import type { ManuscriptStreamEvent } from "@papilot/contracts";
import type { ProjectId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

export const DEFAULT_SUBSCRIBER_BUFFER_SIZE = 256;

export interface ManuscriptEventsOptions {
  readonly maxBufferSize?: number;
}

export type ManuscriptEventPayload =
  | Omit<Extract<ManuscriptStreamEvent, { type: "paper_updated" }>, "sequence">
  | Omit<Extract<ManuscriptStreamEvent, { type: "build_updated" }>, "sequence">
  | Omit<Extract<ManuscriptStreamEvent, { type: "build_progress" }>, "sequence">
  | Omit<Extract<ManuscriptStreamEvent, { type: "problems_updated" }>, "sequence">
  | Omit<Extract<ManuscriptStreamEvent, { type: "outline_updated" }>, "sequence">
  | Omit<Extract<ManuscriptStreamEvent, { type: "annotation_upserted" }>, "sequence">
  | Omit<Extract<ManuscriptStreamEvent, { type: "annotation_removed" }>, "sequence">
  | Omit<Extract<ManuscriptStreamEvent, { type: "annotations_replaced" }>, "sequence">;

interface SubscriberChannel {
  readonly buffer: ManuscriptStreamEvent[];
  waiter: Deferred.Deferred<void> | null;
  closed: boolean;
}

function isTerminalBuildEvent(event: ManuscriptStreamEvent): boolean {
  return event.type === "build_updated" && event.build.status !== "building";
}

function enqueueBounded(
  buffer: ManuscriptStreamEvent[],
  event: ManuscriptStreamEvent,
  maxSize: number,
): void {
  if (buffer.length >= maxSize) {
    // 1. Always drop the oldest build_progress first.
    const oldestProgressIdx = buffer.findIndex((item) => item.type === "build_progress");
    if (oldestProgressIdx !== -1) {
      buffer.splice(oldestProgressIdx, 1);
    } else if (event.type === "build_progress") {
      // Never displace state or terminal events with progress updates.
      return;
    } else {
      // 2. For state/terminal events when buffer is full of state events, evict the oldest
      // non-terminal event first so terminal build_updated events are never dropped.
      const oldestNonTerminalIdx = buffer.findIndex((item) => !isTerminalBuildEvent(item));
      if (oldestNonTerminalIdx !== -1) {
        buffer.splice(oldestNonTerminalIdx, 1);
      } else {
        buffer.shift();
      }
    }
  }
  buffer.push(event);
}

export class ManuscriptEvents extends Context.Service<
  ManuscriptEvents,
  {
    readonly currentSequence: (projectId: ProjectId) => Effect.Effect<number>;
    readonly publish: (
      projectId: ProjectId,
      payload: ManuscriptEventPayload,
    ) => Effect.Effect<ManuscriptStreamEvent>;
    /**
     * Subscribes to the project's bounded event stream inside the caller's `Scope` immediately,
     * buffering events published after this call (dropping oldest progress on overflow, never
     * dropping terminal build events) until pulled.
     */
    readonly openSubscription: (
      projectId: ProjectId,
    ) => Effect.Effect<Stream.Stream<ManuscriptStreamEvent>, never, Scope.Scope>;
    readonly subscribe: (projectId: ProjectId) => Stream.Stream<ManuscriptStreamEvent>;
  }
>()("@papilot/server/services/ManuscriptEvents") {}

const makeManuscriptEventsWith = Effect.fn("ManuscriptEvents.make")(function* (
  options: ManuscriptEventsOptions = {},
) {
  const maxBufferSize = Math.max(2, options.maxBufferSize ?? DEFAULT_SUBSCRIBER_BUFFER_SIZE);
  const channels = new Map<ProjectId, Set<SubscriberChannel>>();
  const sequences = yield* Ref.make<ReadonlyMap<ProjectId, number>>(new Map());

  const currentSequence = Effect.fn("ManuscriptEvents.currentSequence")(function* (
    projectId: ProjectId,
  ) {
    const map = yield* Ref.get(sequences);
    return map.get(projectId) ?? 0;
  });

  const publish = Effect.fn("ManuscriptEvents.publish")(function* (
    projectId: ProjectId,
    payload: ManuscriptEventPayload,
  ) {
    const sequence = yield* Ref.modify(sequences, (map) => {
      const next = (map.get(projectId) ?? 0) + 1;
      const updated = new Map(map);
      updated.set(projectId, next);
      return [next, updated] as const;
    });
    const event = { ...payload, sequence } as ManuscriptStreamEvent;
    const projectChannels = channels.get(projectId);
    if (projectChannels) {
      for (const channel of projectChannels) {
        if (channel.closed) continue;
        enqueueBounded(channel.buffer, event, maxBufferSize);
        if (channel.waiter !== null) {
          const waiter = channel.waiter;
          channel.waiter = null;
          yield* Deferred.succeed(waiter, undefined).pipe(Effect.ignore);
        }
      }
    }
    return event;
  });

  const openSubscription = Effect.fn("ManuscriptEvents.openSubscription")(function* (
    projectId: ProjectId,
  ) {
    const channel: SubscriberChannel = {
      buffer: [],
      waiter: null,
      closed: false,
    };
    let projectChannels = channels.get(projectId);
    if (!projectChannels) {
      projectChannels = new Set();
      channels.set(projectId, projectChannels);
    }
    projectChannels.add(channel);

    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        channel.closed = true;
        const set = channels.get(projectId);
        set?.delete(channel);
        if (set && set.size === 0) {
          channels.delete(projectId);
        }
        if (channel.waiter !== null) {
          const waiter = channel.waiter;
          channel.waiter = null;
          yield* Deferred.succeed(waiter, undefined).pipe(Effect.ignore);
        }
      }),
    );

    const takeNext = Effect.fn("ManuscriptEvents.takeNext")(function* (): Effect.fn.Return<
      readonly [ManuscriptStreamEvent, undefined] | undefined
    > {
      while (true) {
        const next = channel.buffer.shift();
        if (next !== undefined) {
          return [next, undefined] as const;
        }
        if (channel.closed) {
          return undefined;
        }
        const waiter = yield* Deferred.make<void>();
        channel.waiter = waiter;
        if (channel.buffer.length > 0 || channel.closed) {
          channel.waiter = null;
          continue;
        }
        yield* Deferred.await(waiter);
      }
    });

    return Stream.unfold(undefined, () => takeNext());
  });

  const subscribe = (projectId: ProjectId): Stream.Stream<ManuscriptStreamEvent> =>
    Stream.unwrap(openSubscription(projectId));

  return ManuscriptEvents.of({
    currentSequence,
    publish,
    openSubscription,
    subscribe,
  });
});

export const makeLayer = (options: ManuscriptEventsOptions = {}) =>
  Layer.effect(ManuscriptEvents, makeManuscriptEventsWith(options));

export const layer = makeLayer();
