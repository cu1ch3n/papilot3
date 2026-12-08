import {
  configureFeatureFlagStorage,
  getFeatureFlagDefinition,
  getRegisteredFeatureFlags,
  isFeatureFlagEnabled,
  PULL_REQUESTS_AND_ISSUES_FLAG_ID,
  readFeatureFlagOverride,
  registerFeatureFlag,
  resetFeatureFlag,
  resetFeatureFlagsForTests,
  setFeatureFlagEnabled,
  subscribeFeatureFlags,
  type FeatureFlagDefinition,
  type FeatureFlagSettingsPlacement,
} from "@t3tools/client-runtime/feature-flags";
import * as Schema from "effect/Schema";
import { useSyncExternalStore } from "react";

import {
  readLocalStorageValue,
  removeLocalStorageItem,
  subscribeLocalStorageKey,
  writeLocalStorageValue,
} from "../hooks/useLocalStorage";

export const EXTENSION_FEATURE_FLAGS_STORAGE_KEY = "t3code.extensionFeatureFlags";

const FeatureFlagOverridesSchema = Schema.Record(Schema.String, Schema.Boolean);
const EMPTY_FEATURE_FLAG_OVERRIDES: Readonly<Record<string, boolean>> = {};

function readStoredOverrides(): Readonly<Record<string, boolean>> {
  return readLocalStorageValue(
    EXTENSION_FEATURE_FLAGS_STORAGE_KEY,
    EMPTY_FEATURE_FLAG_OVERRIDES,
    FeatureFlagOverridesSchema,
  );
}

function installWebFeatureFlagStorage(): void {
  configureFeatureFlagStorage({
    read(id) {
      const value = readStoredOverrides()[id];
      return typeof value === "boolean" ? value : null;
    },
    write(id, value) {
      writeLocalStorageValue(
        EXTENSION_FEATURE_FLAGS_STORAGE_KEY,
        (current) => {
          if (value === null) {
            if (!(id in current)) return current;
            const next = { ...current };
            delete next[id];
            return next;
          }
          if (current[id] === value) return current;
          return { ...current, [id]: value };
        },
        EMPTY_FEATURE_FLAG_OVERRIDES,
        FeatureFlagOverridesSchema,
      );
    },
    subscribe(onChange) {
      if (typeof window === "undefined") return () => undefined;
      return subscribeLocalStorageKey(EXTENSION_FEATURE_FLAGS_STORAGE_KEY, onChange);
    },
  });
}

installWebFeatureFlagStorage();

export function clearStoredFeatureFlagsForTests(): void {
  removeLocalStorageItem(EXTENSION_FEATURE_FLAGS_STORAGE_KEY);
  resetFeatureFlagsForTests();
}

export function useFeatureFlag(id: string): boolean {
  return useSyncExternalStore(
    subscribeFeatureFlags,
    () => isFeatureFlagEnabled(id),
    () => isFeatureFlagEnabled(id),
  );
}

export function useRegisteredFeatureFlags(
  placement?: FeatureFlagSettingsPlacement,
): ReadonlyArray<FeatureFlagDefinition> {
  return useSyncExternalStore(
    subscribeFeatureFlags,
    () => getRegisteredFeatureFlags(placement),
    () => getRegisteredFeatureFlags(placement),
  );
}

export {
  getFeatureFlagDefinition,
  getRegisteredFeatureFlags,
  isFeatureFlagEnabled,
  PULL_REQUESTS_AND_ISSUES_FLAG_ID,
  readFeatureFlagOverride,
  registerFeatureFlag,
  resetFeatureFlag,
  resetFeatureFlagsForTests,
  setFeatureFlagEnabled,
  subscribeFeatureFlags,
  type FeatureFlagDefinition,
  type FeatureFlagSettingsPlacement,
};
