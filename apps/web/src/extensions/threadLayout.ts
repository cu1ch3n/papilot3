import type { ProjectId } from "@t3tools/contracts";
import { useSyncExternalStore, type ReactNode } from "react";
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

interface RegisteredThreadLayout {
  readonly id: string;
  readonly resolver: ThreadLayoutResolver;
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

export function registerThreadLayout(id: string, resolver: ThreadLayoutResolver): () => void {
  const entry: RegisteredThreadLayout = { id, resolver };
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
  return resolveThreadLayoutFromSnapshot(snapshot, context);
}

export function resetThreadLayoutsForTests(): void {
  if (registeredLayouts.length === 0) return;
  registeredLayouts = [];
  emitChange();
}
