import {
  PULL_REQUESTS_AND_ISSUES_FLAG_ID,
  resolveFeatureFlagAcrossSettings,
  subscribeFeatureFlags,
} from "@t3tools/client-runtime/feature-flags";
import { useSyncExternalStore } from "react";

import { appAtomRegistry } from "../state/atom-registry";
import { environmentServerConfigsAtom } from "../state/server";

function readMobileServerSettings() {
  const configs = appAtomRegistry.get(environmentServerConfigsAtom);
  if (configs.size === 0) return [];
  return Array.from(configs.values(), (config) => config.settings);
}

function subscribeMobileFeatureFlags(listener: () => void): () => void {
  const unsubscribeRegistry = subscribeFeatureFlags(listener);
  let initial = true;
  const unsubscribeConfigs = appAtomRegistry.subscribe(
    environmentServerConfigsAtom,
    () => {
      if (initial) {
        initial = false;
        return;
      }
      listener();
    },
    { immediate: true },
  );
  return () => {
    unsubscribeRegistry();
    unsubscribeConfigs();
  };
}

export function isFeatureFlagEnabled(id: string): boolean {
  return resolveFeatureFlagAcrossSettings(id, readMobileServerSettings());
}

export function useFeatureFlag(id: string): boolean {
  return useSyncExternalStore(
    subscribeMobileFeatureFlags,
    () => isFeatureFlagEnabled(id),
    () => isFeatureFlagEnabled(id),
  );
}

export { PULL_REQUESTS_AND_ISSUES_FLAG_ID };
