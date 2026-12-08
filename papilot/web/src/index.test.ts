import {
  loadExtensionTranslations,
  resetExtensionTranslationLoadersForTests,
} from "@t3tools/client-runtime/extension-translations";
import {
  getFeatureFlagDefinition,
  PULL_REQUESTS_AND_ISSUES_FLAG_ID,
  resetFeatureFlagsForTests,
  resolveFeatureFlagEnabled,
} from "@t3tools/client-runtime/feature-flags";
import { describe, expect, it } from "vite-plus/test";

import { registerPapilotWeb } from "./index.ts";

describe("@papilot/web registration", () => {
  it("registers the pull requests and issues flag with default off and loads Papilot translations", async () => {
    resetFeatureFlagsForTests();
    resetExtensionTranslationLoadersForTests();
    const unregister = registerPapilotWeb();
    try {
      const definition = getFeatureFlagDefinition(PULL_REQUESTS_AND_ISSUES_FLAG_ID);
      expect(definition).toMatchObject({
        id: PULL_REQUESTS_AND_ISSUES_FLAG_ID,
        defaultEnabled: false,
        settingsPlacement: "general",
      });
      expect(resolveFeatureFlagEnabled(PULL_REQUESTS_AND_ISSUES_FLAG_ID)).toBe(false);
      expect(
        resolveFeatureFlagEnabled(PULL_REQUESTS_AND_ISSUES_FLAG_ID, {
          [PULL_REQUESTS_AND_ISSUES_FLAG_ID]: true,
        }),
      ).toBe(true);

      const catalog = await loadExtensionTranslations("de");
      expect(catalog).toMatchObject({
        b3fd4516c8f9a360: "Show pull requests and issues",
      });
    } finally {
      unregister();
      resetFeatureFlagsForTests();
      resetExtensionTranslationLoadersForTests();
    }
  });
});
