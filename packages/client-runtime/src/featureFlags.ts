import type { Msg } from "gt-i18n";

export const PULL_REQUESTS_AND_ISSUES_FLAG_ID = "pull-requests-and-issues";

export type FeatureFlagSettingsPlacement = "general" | "labs";

export type FeatureFlagOverrides = Readonly<Record<string, boolean>>;

export interface FeatureFlagDefinition {
  readonly id: string;
  readonly defaultEnabled: boolean;
  readonly label: string | Msg;
  readonly description?: string | Msg;
  readonly settingsPlacement: FeatureFlagSettingsPlacement;
  readonly searchTerms?: ReadonlyArray<string>;
  /** Settings search ids whose rows and search results exist only while this flag is on. */
  readonly settingIds?: ReadonlyArray<string>;
}

const registeredFlags = new Map<string, FeatureFlagDefinition>();
const listeners = new Set<() => void>();

// Cached snapshots per placement so React useSyncExternalStore receives stable references.
let registryRevision = 0;
let allFlagsSnapshot: ReadonlyArray<FeatureFlagDefinition> = [];
const placementFlagsSnapshots = new Map<
  FeatureFlagSettingsPlacement,
  ReadonlyArray<FeatureFlagDefinition>
>();

function rebuildSnapshots(): void {
  registryRevision += 1;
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

export function getFeatureFlagRegistryRevision(): number {
  return registryRevision;
}

export function resolveFeatureFlagOverride(
  id: string,
  overrides?: FeatureFlagOverrides | null,
): boolean | null {
  if (overrides == null || !Object.hasOwn(overrides, id)) return null;
  const value = overrides[id];
  return typeof value === "boolean" ? value : null;
}

/** Unregistered flags default to enabled so upstream behavior stays unchanged without extensions. */
export function resolveFeatureFlagEnabled(
  id: string,
  overrides?: FeatureFlagOverrides | null,
): boolean {
  const definition = registeredFlags.get(id);
  if (definition === undefined) return true;
  const override = resolveFeatureFlagOverride(id, overrides);
  return override ?? definition.defaultEnabled;
}

/**
 * Resolves a flag across zero or more connected servers' settings.
 * Unregistered flags always default to enabled; with no loaded servers, registered flags use their
 * default; with one or more servers, a flag is enabled if any connected server enables it.
 */
export function resolveFeatureFlagAcrossSettings(
  id: string,
  settingsList: ReadonlyArray<{ readonly extensionFeatureFlags?: FeatureFlagOverrides }>,
): boolean {
  const definition = registeredFlags.get(id);
  if (definition === undefined) return true;
  if (settingsList.length === 0) return definition.defaultEnabled;
  return settingsList.some((settings) =>
    resolveFeatureFlagEnabled(id, settings.extensionFeatureFlags),
  );
}

export function subscribeFeatureFlags(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function resetFeatureFlagsForTests(): void {
  registeredFlags.clear();
  rebuildSnapshots();
  emitChange();
}
