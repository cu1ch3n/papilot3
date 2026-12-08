import { describe, expect, it } from "@effect/vitest";
import {
  PAPILOT_BRANDING,
  PAPILOT_CLERK_PUBLISHABLE_KEY,
  PAPILOT_CLERK_RELAY_JWT_TEMPLATE,
  PAPILOT_RELAY_URL,
} from "@papilot/branding";
import { DEFAULT_APP_BRANDING } from "@t3tools/shared/branding";

import {
  CLERK_PUBLISHABLE_KEY,
  CLERK_RELAY_JWT_TEMPLATE,
  RELAY_URL,
  resolveNitroCloudConfig,
} from "./config.ts";

describe("mobile-nitro cloud config", () => {
  it("uses Papilot Clerk key, JWT template, and relay URL", () => {
    expect(CLERK_PUBLISHABLE_KEY).toBe(PAPILOT_CLERK_PUBLISHABLE_KEY);
    expect(CLERK_RELAY_JWT_TEMPLATE).toBe(PAPILOT_CLERK_RELAY_JWT_TEMPLATE);
    expect(RELAY_URL).toBe(PAPILOT_RELAY_URL);
    expect(CLERK_PUBLISHABLE_KEY).not.toContain("Y2xlcmsudDMuY29kZXMk");
    expect(CLERK_RELAY_JWT_TEMPLATE).not.toBe("t3-relay");
    expect(RELAY_URL).not.toContain("t3.codes");
  });

  it("throws a clear error when Clerk publishable key is missing", () => {
    expect(() =>
      resolveNitroCloudConfig({
        env: {},
        branding: {
          ...DEFAULT_APP_BRANDING,
          baseName: "Papilot",
          envPrefix: "PAPILOT_",
          urls: { ...DEFAULT_APP_BRANDING.urls, clerkPublishableKey: null },
        },
      }),
    ).toThrow(/Missing PAPILOT_CLERK_PUBLISHABLE_KEY/);

    expect(() =>
      resolveNitroCloudConfig({
        env: { PAPILOT_CLERK_PUBLISHABLE_KEY: "   " },
        branding: {
          ...DEFAULT_APP_BRANDING,
          ...PAPILOT_BRANDING,
          urls: { ...DEFAULT_APP_BRANDING.urls, ...PAPILOT_BRANDING.urls },
          desktop: { ...DEFAULT_APP_BRANDING.desktop, ...PAPILOT_BRANDING.desktop },
          mobile: { ...DEFAULT_APP_BRANDING.mobile, ...PAPILOT_BRANDING.mobile },
          managedPolicy: {
            ...DEFAULT_APP_BRANDING.managedPolicy,
            ...PAPILOT_BRANDING.managedPolicy,
          },
        },
      }),
    ).toThrow(/Missing PAPILOT_CLERK_PUBLISHABLE_KEY/);
  });
});
