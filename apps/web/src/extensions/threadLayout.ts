import type { ProjectId } from "@t3tools/contracts";
import { useEffect, useSyncExternalStore, type ReactNode } from "react";
import type { ThreadRouteTarget } from "../threadRoutes";

export interface ThreadLayoutContext {
  readonly target: ThreadRouteTarget;
  readonly projectId: ProjectId | null;
  readonly threadTitle: string | null;
}

export interface ThreadLayoutProps {
  readonly chat: ReactNode;
  readonly target: ThreadRouteTarget;
  readonly projectId: ProjectId | null;
  readonly threadTitle: string | null;
  readonly chatInstanceKey: string;
}

export type ThreadLayoutRenderer = (props: ThreadLayoutProps) => ReactNode;

export type ThreadLayoutResolver = (context: ThreadLayoutContext) => ThreadLayoutRenderer | null;

/** Starts when a thread shows and stops (via the returned function) when another replaces it. */
export type ThreadLayoutWatcher = (
  target: ThreadRouteTarget,
  projectId: ProjectId | null,
) => () => void;

interface RegisteredThreadLayout {
  readonly id: string;
  readonly resolver: ThreadLayoutResolver;
  readonly watch: ThreadLayoutWatcher | null;
}

interface ThreadLayoutRegistrySnapshot {
  readonly version: number;
  readonly layouts: ReadonlyArray<RegisteredThreadLayout>;
}

let registeredLayouts: ReadonlyArray<RegisteredThreadLayout> = [];
let registrySnapshot: ThreadLayoutRegistrySnapshot = {
  version: 0,
  layouts: registeredLayouts,
};
const listeners = new Set<() => void>();

function emitChange(): void {
  registrySnapshot = {
    version: registrySnapshot.version + 1,
    layouts: registeredLayouts,
  };
  for (const listener of listeners) {
    listener();
  }
}

function getRegistrySnapshot(): ThreadLayoutRegistrySnapshot {
  return registrySnapshot;
}

function resolveThreadLayoutFromSnapshot(
  snapshot: ThreadLayoutRegistrySnapshot,
  context: ThreadLayoutContext,
): ThreadLayoutRenderer | null {
  for (const entry of snapshot.layouts) {
    const layout = entry.resolver(context);
    if (layout !== null) {
      return layout;
    }
  }
  return null;
}

export function registerThreadLayout(
  id: string,
  resolver: ThreadLayoutResolver,
  watch: ThreadLayoutWatcher | null = null,
): () => void {
  const entry: RegisteredThreadLayout = { id, resolver, watch };
  registeredLayouts = [...registeredLayouts.filter((item) => item.id !== id), entry];
  emitChange();
  return () => {
    const next = registeredLayouts.filter((item) => item !== entry);
    if (next.length === registeredLayouts.length) return;
    registeredLayouts = next;
    emitChange();
  };
}

export function notifyThreadLayoutsChanged(): void {
  emitChange();
}

export function subscribeThreadLayouts(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function resolveThreadLayout(context: ThreadLayoutContext): ThreadLayoutRenderer | null {
  return resolveThreadLayoutFromSnapshot(registrySnapshot, context);
}

export function useThreadLayout(context: ThreadLayoutContext): ThreadLayoutRenderer | null {
  const snapshot = useSyncExternalStore(
    subscribeThreadLayouts,
    getRegistrySnapshot,
    getRegistrySnapshot,
  );
  const { layouts } = snapshot;
  const { target, projectId } = context;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registered watchers hold subscriptions for the thread on screen until it changes
  useEffect(() => {
    const stops = layouts.flatMap((entry) => (entry.watch ? [entry.watch(target, projectId)] : []));
    return () => {
      for (const stop of stops) stop();
    };
  }, [layouts, target, projectId]);
  return resolveThreadLayoutFromSnapshot(snapshot, context);
}

export function resetThreadLayoutsForTests(): void {
  if (registeredLayouts.length === 0) return;
  registeredLayouts = [];
  emitChange();
}
