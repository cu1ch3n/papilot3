import {
  getRegisteredFeatureFlags,
  PULL_REQUESTS_AND_ISSUES_FLAG_ID,
  resetFeatureFlagsForTests,
  resolveFeatureFlagAcrossSettings,
  resolveFeatureFlagEnabled,
  resolveFeatureFlagOverride,
  subscribeFeatureFlags as subscribeFeatureFlagRegistry,
  type FeatureFlagDefinition,
  type FeatureFlagSettingsPlacement,
} from "@t3tools/client-runtime/feature-flags";
import type { ServerSettings } from "@t3tools/contracts";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import { Atom } from "effect/reactivity";
import { useSyncExternalStore } from "react";

import { pendingScopedWritesAtom } from "../components/settings/scopedSettings";
import { appAtomRegistry, subscribeAtomChanges } from "../rpc/atomRegistry";
import { environmentServerConfigsAtom } from "../state/server";

const EMPTY_SETTINGS_LIST: ReadonlyArray<ServerSettings> = [];

/**
 * Effective server settings across connected environments, including in-flight optimistic writes.
 * Server settings are the single source of truth; T3's persisted ServerConfig cache provides
 * first-paint values and live WebSocket updates always overwrite it.
 */
const effectiveServerSettingsListAtom = Atom.make((get): ReadonlyArray<ServerSettings> => {
  const configs = get(environmentServerConfigsAtom);
  const pendingWrites = get(pendingScopedWritesAtom);
  if (configs.size === 0) return EMPTY_SETTINGS_LIST;
  const list: Array<ServerSettings> = [];
  for (const [environmentId, config] of configs) {
    const settings =
      pendingWrites.length === 0
        ? config.settings
        : pendingWrites.reduce(
            (current, write) =>
              write.environmentId === environmentId &&
              (write.settledOver === undefined || write.settledOver === config.settings)
                ? applyServerSettingsPatch(current, write.patch)
                : current,
            config.settings,
          );
    list.push(settings);
  }
  return list;
}).pipe(Atom.withLabel("web-extension-feature-flags-settings"));

export function subscribeFeatureFlags(listener: () => void): () => void {
  const unsubscribeRegistry = subscribeFeatureFlagRegistry(listener);
  const unsubscribeSettings = subscribeAtomChanges(effectiveServerSettingsListAtom, listener);
  return () => {
    unsubscribeRegistry();
    unsubscribeSettings();
  };
}

export function isFeatureFlagEnabled(id: string): boolean {
  return resolveFeatureFlagAcrossSettings(id, appAtomRegistry.get(effectiveServerSettingsListAtom));
}

export function useFeatureFlag(id: string): boolean {
  return useSyncExternalStore(
    subscribeFeatureFlags,
    () => isFeatureFlagEnabled(id),
    () => isFeatureFlagEnabled(id),
  );
}

function hiddenSettingIdsSnapshot(): string {
  return getRegisteredFeatureFlags()
    .filter((flag) => flag.settingIds !== undefined && !isFeatureFlagEnabled(flag.id))
    .flatMap((flag) => flag.settingIds ?? [])
    .join("\n");
}

/** Setting ids owned by a registered flag that is off; their rows and search results hide. */
export function useFeatureFlagHiddenSettingIds(): ReadonlySet<string> {
  const snapshot = useSyncExternalStore(
    subscribeFeatureFlags,
    hiddenSettingIdsSnapshot,
    hiddenSettingIdsSnapshot,
  );
  return new Set(snapshot === "" ? [] : snapshot.split("\n"));
}

export function useRegisteredFeatureFlags(
  placement?: FeatureFlagSettingsPlacement,
): ReadonlyArray<FeatureFlagDefinition> {
  return useSyncExternalStore(
    subscribeFeatureFlagRegistry,
    () => getRegisteredFeatureFlags(placement),
    () => getRegisteredFeatureFlags(placement),
  );
}

export {
  PULL_REQUESTS_AND_ISSUES_FLAG_ID,
  resetFeatureFlagsForTests,
  resolveFeatureFlagAcrossSettings,
  resolveFeatureFlagEnabled,
  resolveFeatureFlagOverride,
  type FeatureFlagDefinition,
  type FeatureFlagSettingsPlacement,
};

export function extensionFeatureFlagSearchId(flagId: string): string {
  return `extension-feature-flag-${flagId}`;
}
