import type { ManuscriptStreamEvent } from "@papilot/contracts";
import type { ProjectId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

export type ManuscriptEventPayload =
  | Omit<Extract<ManuscriptStreamEvent, { type: "paper_updated" }>, "sequence">
  | Omit<Extract<ManuscriptStreamEvent, { type: "build_updated" }>, "sequence">
  | Omit<Extract<ManuscriptStreamEvent, { type: "build_progress" }>, "sequence">
  | Omit<Extract<ManuscriptStreamEvent, { type: "problems_updated" }>, "sequence">
  | Omit<Extract<ManuscriptStreamEvent, { type: "outline_updated" }>, "sequence">
  | Omit<Extract<ManuscriptStreamEvent, { type: "annotation_upserted" }>, "sequence">
  | Omit<Extract<ManuscriptStreamEvent, { type: "annotation_removed" }>, "sequence">
  | Omit<Extract<ManuscriptStreamEvent, { type: "annotations_replaced" }>, "sequence">;

interface Envelope {
  readonly projectId: ProjectId;
  readonly event: ManuscriptStreamEvent;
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
     * Subscribes to the project's PubSub stream inside the caller's `Scope` immediately,
     * buffering any events published after this call until the returned stream is pulled.
     */
    readonly openSubscription: (
      projectId: ProjectId,
    ) => Effect.Effect<Stream.Stream<ManuscriptStreamEvent>, never, Scope.Scope>;
    readonly subscribe: (projectId: ProjectId) => Stream.Stream<ManuscriptStreamEvent>;
  }
>()("@papilot/server/services/ManuscriptEvents") {}

const makeManuscriptEvents = Effect.gen(function* () {
  const pubsub = yield* PubSub.unbounded<Envelope>();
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
    yield* PubSub.publish(pubsub, { projectId, event });
    return event;
  });

  const openSubscription = Effect.fn("ManuscriptEvents.openSubscription")(function* (
    projectId: ProjectId,
  ) {
    const subscription = yield* PubSub.subscribe(pubsub);
    return Stream.fromSubscription(subscription).pipe(
      Stream.filter((envelope) => envelope.projectId === projectId),
      Stream.map((envelope) => envelope.event),
    );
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

export const layer = Layer.effect(ManuscriptEvents, makeManuscriptEvents);
