export const PULL_REQUESTS_AND_ISSUES_FLAG_ID = "pull-requests-and-issues";

export interface ServerFeatureFlagDefinition {
  readonly id: string;
  readonly defaultEnabled: boolean;
}

const registeredFlags = new Map<string, ServerFeatureFlagDefinition>();
const overrides = new Map<string, boolean>();

export function registerServerFeatureFlag(definition: ServerFeatureFlagDefinition): () => void {
  registeredFlags.set(definition.id, definition);
  return () => {
    if (registeredFlags.get(definition.id) === definition) {
      registeredFlags.delete(definition.id);
    }
  };
}

export function getRegisteredServerFeatureFlags(): ReadonlyArray<ServerFeatureFlagDefinition> {
  return Array.from(registeredFlags.values());
}

/** Unregistered flags default to enabled so upstream behavior stays unchanged without extensions. */
export function isServerFeatureFlagEnabled(id: string): boolean {
  const definition = registeredFlags.get(id);
  if (definition === undefined) return true;
  return overrides.get(id) ?? definition.defaultEnabled;
}

export function setServerFeatureFlagEnabled(id: string, enabled: boolean): void {
  overrides.set(id, enabled);
}

export function resetServerFeatureFlagsForTests(): void {
  registeredFlags.clear();
  overrides.clear();
}
