import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  PULL_REQUESTS_AND_ISSUES_FLAG_ID,
  getFeatureFlagDefinition,
  resetFeatureFlagsForTests,
  resolveFeatureFlagAcrossSettings,
  resolveFeatureFlagEnabled,
} from "@t3tools/client-runtime/feature-flags";
import {
  getAppBranding,
  isCustomBrandingRegistered,
  resetAppBrandingForTests,
} from "@t3tools/shared/branding";

import { PAPILOT_MOBILE_PULL_REQUESTS_AND_ISSUES_FLAG, registerPapilotMobile } from "./index.ts";

describe("@papilot/mobile", () => {
  afterEach(() => {
    resetFeatureFlagsForTests();
    resetAppBrandingForTests();
  });

  it("registers Papilot branding and disables pull-requests-and-issues by default", () => {
    const unregister = registerPapilotMobile();

    expect(getAppBranding().baseName).toBe("Papilot");
    expect(getAppBranding().mobile.iosBundleIdentifier).toBe("ai.papilot.app");
    expect(getFeatureFlagDefinition(PULL_REQUESTS_AND_ISSUES_FLAG_ID)).toEqual(
      PAPILOT_MOBILE_PULL_REQUESTS_AND_ISSUES_FLAG,
    );
    expect(resolveFeatureFlagEnabled(PULL_REQUESTS_AND_ISSUES_FLAG_ID)).toBe(false);
    expect(resolveFeatureFlagAcrossSettings(PULL_REQUESTS_AND_ISSUES_FLAG_ID, [])).toBe(false);
    expect(
      resolveFeatureFlagAcrossSettings(PULL_REQUESTS_AND_ISSUES_FLAG_ID, [
        { extensionFeatureFlags: { [PULL_REQUESTS_AND_ISSUES_FLAG_ID]: true } },
      ]),
    ).toBe(true);

    unregister();
    expect(isCustomBrandingRegistered()).toBe(false);
    expect(resolveFeatureFlagEnabled(PULL_REQUESTS_AND_ISSUES_FLAG_ID)).toBe(true);
  });
});
