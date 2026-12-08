import { describe, expect, it, vi } from "vite-plus/test";

import {
  configureFeatureFlagStorage,
  getFeatureFlagDefinition,
  getRegisteredFeatureFlags,
  isFeatureFlagEnabled,
  PULL_REQUESTS_AND_ISSUES_FLAG_ID,
  registerFeatureFlag,
  resetFeatureFlag,
  resetFeatureFlagsForTests,
  setFeatureFlagEnabled,
  subscribeFeatureFlags,
} from "./featureFlags.ts";

describe("featureFlags registry", () => {
  it("defaults unregistered flags to enabled and respects registered defaults and overrides", () => {
    resetFeatureFlagsForTests();
    expect(isFeatureFlagEnabled(PULL_REQUESTS_AND_ISSUES_FLAG_ID)).toBe(true);

    const unregister = registerFeatureFlag({
      id: PULL_REQUESTS_AND_ISSUES_FLAG_ID,
      defaultEnabled: false,
      label: "Show pull requests and issues",
      settingsPlacement: "general",
    });

    expect(isFeatureFlagEnabled(PULL_REQUESTS_AND_ISSUES_FLAG_ID)).toBe(false);
    expect(getFeatureFlagDefinition(PULL_REQUESTS_AND_ISSUES_FLAG_ID)?.defaultEnabled).toBe(false);

    const listener = vi.fn();
    const unsubscribe = subscribeFeatureFlags(listener);

    setFeatureFlagEnabled(PULL_REQUESTS_AND_ISSUES_FLAG_ID, true);
    expect(isFeatureFlagEnabled(PULL_REQUESTS_AND_ISSUES_FLAG_ID)).toBe(true);
    expect(listener).toHaveBeenCalledTimes(1);

    resetFeatureFlag(PULL_REQUESTS_AND_ISSUES_FLAG_ID);
    expect(isFeatureFlagEnabled(PULL_REQUESTS_AND_ISSUES_FLAG_ID)).toBe(false);
    expect(listener).toHaveBeenCalledTimes(2);

    unsubscribe();
    unregister();
    expect(isFeatureFlagEnabled(PULL_REQUESTS_AND_ISSUES_FLAG_ID)).toBe(true);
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

  it("delegates persistence and external change notifications to a configured storage adapter", () => {
    resetFeatureFlagsForTests();
    const backing = new Map<string, boolean>();
    const external: { notify: (() => void) | null } = { notify: null };

    const detachStorage = configureFeatureFlagStorage({
      read: (id) => backing.get(id) ?? null,
      write: (id, value) => {
        if (value === null) backing.delete(id);
        else backing.set(id, value);
      },
      subscribe: (onChange) => {
        external.notify = onChange;
        return () => {
          external.notify = null;
        };
      },
    });

    const unregister = registerFeatureFlag({
      id: "persisted-flag",
      defaultEnabled: false,
      label: "Persisted flag",
      settingsPlacement: "general",
    });

    const listener = vi.fn();
    const unsubscribe = subscribeFeatureFlags(listener);

    expect(isFeatureFlagEnabled("persisted-flag")).toBe(false);
    setFeatureFlagEnabled("persisted-flag", true);
    expect(backing.get("persisted-flag")).toBe(true);
    expect(isFeatureFlagEnabled("persisted-flag")).toBe(true);

    backing.set("persisted-flag", false);
    external.notify?.();
    expect(isFeatureFlagEnabled("persisted-flag")).toBe(false);
    expect(listener.mock.calls.length).toBeGreaterThanOrEqual(2);

    resetFeatureFlag("persisted-flag");
    expect(backing.has("persisted-flag")).toBe(false);

    unsubscribe();
    unregister();
    detachStorage();
  });
});
