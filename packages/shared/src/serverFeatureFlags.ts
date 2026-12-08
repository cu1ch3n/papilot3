export const PULL_REQUESTS_AND_ISSUES_FLAG_ID = "pull-requests-and-issues";

export interface ServerFeatureFlagDefinition {
  readonly id: string;
  readonly defaultEnabled: boolean;
}

const registeredFlags = new Map<string, ServerFeatureFlagDefinition>();

export function registerServerFeatureFlag(definition: ServerFeatureFlagDefinition): () => void {
  registeredFlags.set(definition.id, definition);
  return () => {
    if (registeredFlags.get(definition.id) === definition) {
      registeredFlags.delete(definition.id);
    }
  };
}

/** Unregistered flags default to enabled so upstream behavior stays unchanged without extensions. */
export function isServerFeatureFlagEnabled(
  id: string,
  overrides?: Readonly<Record<string, boolean>>,
): boolean {
  const definition = registeredFlags.get(id);
  if (definition === undefined) return true;
  if (overrides !== undefined && Object.hasOwn(overrides, id)) {
    return overrides[id]!;
  }
  return definition.defaultEnabled;
}

export function resetServerFeatureFlagsForTests(): void {
  registeredFlags.clear();
}
