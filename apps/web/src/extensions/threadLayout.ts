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

let registeredLayouts: ReadonlyArray<RegisteredThreadLayout> = [];
let registryVersion = 0;
const listeners = new Set<() => void>();

function emitChange(): void {
  registryVersion += 1;
  for (const listener of listeners) {
    listener();
  }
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
  for (const entry of registeredLayouts) {
    const layout = entry.resolver(context);
    if (layout !== null) {
      return layout;
    }
  }
  return null;
}

export function useThreadLayout(context: ThreadLayoutContext): ThreadLayoutRenderer | null {
  useSyncExternalStore(
    subscribeThreadLayouts,
    () => registryVersion,
    () => registryVersion,
  );
  return resolveThreadLayout(context);
}

export function resetThreadLayoutsForTests(): void {
  if (registeredLayouts.length === 0) return;
  registeredLayouts = [];
  emitChange();
}
