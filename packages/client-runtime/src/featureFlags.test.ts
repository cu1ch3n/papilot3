import { describe, expect, it, vi } from "vite-plus/test";

import {
  getFeatureFlagDefinition,
  getFeatureFlagRegistryRevision,
  getRegisteredFeatureFlags,
  PULL_REQUESTS_AND_ISSUES_FLAG_ID,
  registerFeatureFlag,
  resetFeatureFlagsForTests,
  resolveFeatureFlagAcrossSettings,
  resolveFeatureFlagEnabled,
  resolveFeatureFlagOverride,
  subscribeFeatureFlags,
} from "./featureFlags.ts";

describe("featureFlags registry", () => {
  it("defaults unregistered flags to enabled and resolves registered flags from server overrides", () => {
    resetFeatureFlagsForTests();
    expect(resolveFeatureFlagEnabled(PULL_REQUESTS_AND_ISSUES_FLAG_ID)).toBe(true);
    expect(
      resolveFeatureFlagEnabled(PULL_REQUESTS_AND_ISSUES_FLAG_ID, {
        [PULL_REQUESTS_AND_ISSUES_FLAG_ID]: false,
      }),
    ).toBe(true);

    const listener = vi.fn();
    const unsubscribe = subscribeFeatureFlags(listener);
    const initialRevision = getFeatureFlagRegistryRevision();

    const unregister = registerFeatureFlag({
      id: PULL_REQUESTS_AND_ISSUES_FLAG_ID,
      defaultEnabled: false,
      label: "Show pull requests and issues",
      settingsPlacement: "general",
    });

    expect(listener).toHaveBeenCalledTimes(1);
    expect(getFeatureFlagRegistryRevision()).toBeGreaterThan(initialRevision);
    expect(resolveFeatureFlagEnabled(PULL_REQUESTS_AND_ISSUES_FLAG_ID)).toBe(false);
    expect(resolveFeatureFlagOverride(PULL_REQUESTS_AND_ISSUES_FLAG_ID, {})).toBeNull();
    expect(getFeatureFlagDefinition(PULL_REQUESTS_AND_ISSUES_FLAG_ID)?.defaultEnabled).toBe(false);

    expect(
      resolveFeatureFlagEnabled(PULL_REQUESTS_AND_ISSUES_FLAG_ID, {
        [PULL_REQUESTS_AND_ISSUES_FLAG_ID]: true,
      }),
    ).toBe(true);
    expect(
      resolveFeatureFlagOverride(PULL_REQUESTS_AND_ISSUES_FLAG_ID, {
        [PULL_REQUESTS_AND_ISSUES_FLAG_ID]: true,
      }),
    ).toBe(true);

    expect(
      resolveFeatureFlagEnabled(PULL_REQUESTS_AND_ISSUES_FLAG_ID, {
        [PULL_REQUESTS_AND_ISSUES_FLAG_ID]: false,
      }),
    ).toBe(false);

    unregister();
    expect(listener).toHaveBeenCalledTimes(2);
    expect(resolveFeatureFlagEnabled(PULL_REQUESTS_AND_ISSUES_FLAG_ID)).toBe(true);
    unsubscribe();
  });

  it("filters registered flags by settings placement with stable snapshot references", () => {
    resetFeatureFlagsForTests();
    const unregisterGeneral = registerFeatureFlag({
      id: "flag-general",
      defaultEnabled: false,
      label: "General flag",
      settingsPlacement: "general",
    });
    const unregisterLabs = registerFeatureFlag({
      id: "flag-labs",
      defaultEnabled: true,
      label: "Labs flag",
      settingsPlacement: "labs",
    });

    const generalFirst = getRegisteredFeatureFlags("general");
    const generalSecond = getRegisteredFeatureFlags("general");
    expect(generalFirst).toBe(generalSecond);
    expect(generalFirst.map((flag) => flag.id)).toEqual(["flag-general"]);
    expect(getRegisteredFeatureFlags("labs").map((flag) => flag.id)).toEqual(["flag-labs"]);
    expect(getRegisteredFeatureFlags().map((flag) => flag.id)).toEqual([
      "flag-general",
      "flag-labs",
    ]);

    unregisterGeneral();
    unregisterLabs();
  });

  it("resolves flags across multiple connected environments' server settings", () => {
    resetFeatureFlagsForTests();
    expect(resolveFeatureFlagAcrossSettings(PULL_REQUESTS_AND_ISSUES_FLAG_ID, [])).toBe(true);

    const unregister = registerFeatureFlag({
      id: PULL_REQUESTS_AND_ISSUES_FLAG_ID,
      defaultEnabled: false,
      label: "Show pull requests and issues",
      settingsPlacement: "general",
    });

    try {
      expect(resolveFeatureFlagAcrossSettings(PULL_REQUESTS_AND_ISSUES_FLAG_ID, [])).toBe(false);
      expect(
        resolveFeatureFlagAcrossSettings(PULL_REQUESTS_AND_ISSUES_FLAG_ID, [
          { extensionFeatureFlags: {} },
          { extensionFeatureFlags: { [PULL_REQUESTS_AND_ISSUES_FLAG_ID]: false } },
        ]),
      ).toBe(false);
      expect(
        resolveFeatureFlagAcrossSettings(PULL_REQUESTS_AND_ISSUES_FLAG_ID, [
          { extensionFeatureFlags: {} },
          { extensionFeatureFlags: { [PULL_REQUESTS_AND_ISSUES_FLAG_ID]: true } },
        ]),
      ).toBe(true);
    } finally {
      unregister();
    }
  });
});
