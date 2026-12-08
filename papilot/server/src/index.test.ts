import {
  isServerFeatureFlagEnabled,
  PULL_REQUESTS_AND_ISSUES_FLAG_ID,
  resetServerFeatureFlagsForTests,
  setServerFeatureFlagEnabled,
} from "@t3tools/shared/serverFeatureFlags";
import { describe, expect, it } from "vite-plus/test";

import { registerPapilotServer } from "./index.ts";

describe("@papilot/server registration", () => {
  it("registers the server pull requests and issues flag with default off", () => {
    resetServerFeatureFlagsForTests();
    expect(isServerFeatureFlagEnabled(PULL_REQUESTS_AND_ISSUES_FLAG_ID)).toBe(true);

    const unregister = registerPapilotServer();
    try {
      expect(isServerFeatureFlagEnabled(PULL_REQUESTS_AND_ISSUES_FLAG_ID)).toBe(false);
      setServerFeatureFlagEnabled(PULL_REQUESTS_AND_ISSUES_FLAG_ID, true);
      expect(isServerFeatureFlagEnabled(PULL_REQUESTS_AND_ISSUES_FLAG_ID)).toBe(true);
    } finally {
      unregister();
      resetServerFeatureFlagsForTests();
    }
  });
});
