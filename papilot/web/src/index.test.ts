import {
  getFeatureFlagDefinition,
  isFeatureFlagEnabled,
  PULL_REQUESTS_AND_ISSUES_FLAG_ID,
  resetFeatureFlagsForTests,
  setFeatureFlagEnabled,
} from "@t3tools/client-runtime/feature-flags";
import { describe, expect, it } from "vite-plus/test";

import { registerPapilotWeb } from "./index.ts";

describe("@papilot/web registration", () => {
  it("registers the pull requests and issues flag with default off", () => {
    resetFeatureFlagsForTests();
    const unregister = registerPapilotWeb();
    try {
      const definition = getFeatureFlagDefinition(PULL_REQUESTS_AND_ISSUES_FLAG_ID);
      expect(definition).toMatchObject({
        id: PULL_REQUESTS_AND_ISSUES_FLAG_ID,
        defaultEnabled: false,
        settingsPlacement: "general",
      });
      expect(isFeatureFlagEnabled(PULL_REQUESTS_AND_ISSUES_FLAG_ID)).toBe(false);

      setFeatureFlagEnabled(PULL_REQUESTS_AND_ISSUES_FLAG_ID, true);
      expect(isFeatureFlagEnabled(PULL_REQUESTS_AND_ISSUES_FLAG_ID)).toBe(true);
    } finally {
      unregister();
      resetFeatureFlagsForTests();
    }
  });
});
