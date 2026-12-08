import {
  isFeatureFlagEnabled,
  PULL_REQUESTS_AND_ISSUES_FLAG_ID,
  subscribeFeatureFlags,
} from "@t3tools/client-runtime/feature-flags";
import { useSyncExternalStore } from "react";

export function useFeatureFlag(id: string): boolean {
  return useSyncExternalStore(
    subscribeFeatureFlags,
    () => isFeatureFlagEnabled(id),
    () => isFeatureFlagEnabled(id),
  );
}

export { isFeatureFlagEnabled, PULL_REQUESTS_AND_ISSUES_FLAG_ID };
