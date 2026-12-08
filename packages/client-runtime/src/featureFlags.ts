import type { Msg } from "gt-i18n";

export const PULL_REQUESTS_AND_ISSUES_FLAG_ID = "pull-requests-and-issues";

export type FeatureFlagSettingsPlacement = "general" | "labs";

export interface FeatureFlagDefinition {
  readonly id: string;
  readonly defaultEnabled: boolean;
  readonly label: string | Msg;
  readonly description?: string | Msg;
  readonly settingsPlacement: FeatureFlagSettingsPlacement;
  readonly searchTerms?: ReadonlyArray<string>;
}

export interface FeatureFlagStorageAdapter {
  readonly read: (id: string) => boolean | null;
  readonly write: (id: string, value: boolean | null) => void;
  readonly subscribe?: (onChange: () => void) => () => void;
}

const registeredFlags = new Map<string, FeatureFlagDefinition>();
const memoryOverrides = new Map<string, boolean>();
const listeners = new Set<() => void>();

let storageAdapter: FeatureFlagStorageAdapter | null = null;
let unsubscribeStorage: (() => void) | null = null;

// Cached snapshots per placement so React useSyncExternalStore receives stable references.
let allFlagsSnapshot: ReadonlyArray<FeatureFlagDefinition> = [];
const placementFlagsSnapshots = new Map<
  FeatureFlagSettingsPlacement,
  ReadonlyArray<FeatureFlagDefinition>
>();

function rebuildSnapshots(): void {
  const all = Array.from(registeredFlags.values());
  allFlagsSnapshot = all;
  placementFlagsSnapshots.clear();
  for (const placement of ["general", "labs"] as const) {
    placementFlagsSnapshots.set(
      placement,
      all.filter((flag) => flag.settingsPlacement === placement),
    );
  }
}

function emitChange(): void {
  for (const listener of listeners) {
    listener();
  }
}

export function registerFeatureFlag(definition: FeatureFlagDefinition): () => void {
  registeredFlags.set(definition.id, definition);
  rebuildSnapshots();
  emitChange();
  return () => {
    if (registeredFlags.get(definition.id) === definition) {
      registeredFlags.delete(definition.id);
      rebuildSnapshots();
      emitChange();
    }
  };
}

export function getFeatureFlagDefinition(id: string): FeatureFlagDefinition | undefined {
  return registeredFlags.get(id);
}

export function getRegisteredFeatureFlags(
  placement?: FeatureFlagSettingsPlacement,
): ReadonlyArray<FeatureFlagDefinition> {
  if (placement === undefined) return allFlagsSnapshot;
  return placementFlagsSnapshots.get(placement) ?? [];
}

export function readFeatureFlagOverride(id: string): boolean | null {
  if (storageAdapter !== null) {
    return storageAdapter.read(id);
  }
  return memoryOverrides.get(id) ?? null;
}

/** Unregistered flags default to enabled so upstream behavior stays unchanged without extensions. */
export function isFeatureFlagEnabled(id: string): boolean {
  const definition = registeredFlags.get(id);
  if (definition === undefined) return true;
  const override = readFeatureFlagOverride(id);
  return override ?? definition.defaultEnabled;
}

export function setFeatureFlagEnabled(id: string, enabled: boolean): void {
  if (storageAdapter !== null) {
    storageAdapter.write(id, enabled);
  } else {
    memoryOverrides.set(id, enabled);
  }
  emitChange();
}

export function resetFeatureFlag(id: string): void {
  if (storageAdapter !== null) {
    storageAdapter.write(id, null);
  } else {
    memoryOverrides.delete(id);
  }
  emitChange();
}

export function subscribeFeatureFlags(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function configureFeatureFlagStorage(adapter: FeatureFlagStorageAdapter | null): () => void {
  unsubscribeStorage?.();
  unsubscribeStorage = null;
  storageAdapter = adapter;
  if (adapter?.subscribe) {
    unsubscribeStorage = adapter.subscribe(emitChange);
  }
  emitChange();
  return () => {
    if (storageAdapter === adapter) {
      unsubscribeStorage?.();
      unsubscribeStorage = null;
      storageAdapter = null;
      emitChange();
    }
  };
}

export function resetFeatureFlagsForTests(): void {
  registeredFlags.clear();
  memoryOverrides.clear();
  rebuildSnapshots();
  emitChange();
}
