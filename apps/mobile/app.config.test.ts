import { afterEach, expect, it, vi } from "vite-plus/test";

import appleAppSiteAssociation from "../web/public/.well-known/apple-app-site-association.json";
import assetLinks from "../web/public/.well-known/assetlinks.json";

// Keep config parsing independent of local env files and build credentials.
vi.mock("../../scripts/lib/public-config.ts", () => ({
  loadRepoEnv: () => ({ APP_VARIANT: process.env.APP_VARIANT }),
}));

afterEach(() => {
  vi.unstubAllEnvs();
});

async function loadConfig(variant: string | undefined) {
  vi.resetModules();
  vi.stubEnv("APP_VARIANT", variant);
  const config = (await import("./app.config.ts")).default;
  const { getAppBranding } = await import("@t3tools/shared/branding");
  return { config, branding: getAppBranding() };
}

it.each(["prod"])("rejects APP_VARIANT=%j before selecting production IDs", async (value) => {
  await expect(loadConfig(value)).rejects.toThrow(
    "APP_VARIANT must be development, preview, or production.",
  );
});

it.each([undefined, "production"])(
  "keeps the iOS and Android identifiers for APP_VARIANT=%j",
  async (value) => {
    const { config, branding } = await loadConfig(value);
    expect(config.name).toBe(branding.mobile.name);
    expect(config.slug).toBe(branding.mobile.slug);
    expect(config.scheme).toBe(branding.mobile.scheme);
    expect(config.ios?.bundleIdentifier).toBe(branding.mobile.iosBundleIdentifier);
    expect(config.android?.package).toBe(branding.mobile.androidPackage);
    if (branding.urls.hostedAppHost) {
      const host = branding.urls.hostedAppHost;
      expect(config.ios?.associatedDomains).toContain(`applinks:${host}`);
      expect(appleAppSiteAssociation.applinks.details[0]?.appIDs).toContain(
        `${config.ios?.appleTeamId}.${branding.mobile.iosBundleIdentifier}`,
      );
      expect(config.android?.intentFilters?.[0]?.data).toEqual([
        { scheme: "https", host, pathPrefix: "/threads/" },
      ]);
      expect(assetLinks.map((link) => link.target.package_name)).toContain(
        branding.mobile.androidPackage,
      );
    } else {
      expect(config.ios?.associatedDomains).toBeUndefined();
      expect(config.android?.intentFilters).toBeUndefined();
    }
  },
);

it("produces Papilot production metadata, icons, and zero T3-hosted defaults", async () => {
  const { config } = await loadConfig("production");

  expect(config.name).toBe("Papilot");
  expect(config.slug).toBe("papilot");
  expect(config.scheme).toBe("papilot");
  expect(config.icon).toContain("papilot/branding/assets/mobile/ios-1024.png");
  expect(config.ios?.icon).toContain("papilot/branding/assets/mobile/app-icon.icon");
  expect(config.ios?.bundleIdentifier).toBe("ai.papilot.app");
  expect(config.ios?.appleTeamId).toBeUndefined();
  expect(config.ios?.associatedDomains).toBeUndefined();
  expect(config.ios?.infoPlist?.NSLocalNetworkUsageDescription).toContain("Papilot");
  expect(config.ios?.infoPlist?.NSLocalNetworkUsageDescription).not.toContain("T3 Code");
  expect(config.android?.package).toBe("ai.papilot.app");
  expect(config.android?.intentFilters).toBeUndefined();
  expect(config.android?.adaptiveIcon?.foregroundImage).toContain(
    "papilot/branding/assets/mobile/android-icon-foreground.png",
  );
  expect(config.updates?.enabled).toBe(false);
  expect(config.updates?.url).toBeUndefined();
  expect(config.owner).toBeUndefined();
  expect(config.extra?.eas?.projectId).toBeUndefined();
  expect(config.extra?.observability?.tracesUrl).toBeNull();

  const serialized = JSON.stringify(config);
  expect(serialized).not.toContain("T3 Code");
  expect(serialized).not.toContain("t3.codes");
  expect(serialized).not.toContain("pingdotgg");
  expect(serialized).not.toContain("ARK85ZXQ4Z");
  expect(serialized).not.toContain("axiom.co");
  expect(serialized).toContain("papilot/branding/assets/mobile/widget-mark.svg");
});

it.each([
  ["development", "Papilot Dev", "papilot-dev", "ai.papilot.app.dev"],
  ["preview", "Papilot Preview", "papilot-preview", "ai.papilot.app.preview"],
])("configures variant %s with Papilot identifiers", async (variant, name, scheme, bundleId) => {
  const { config } = await loadConfig(variant);

  expect(config.name).toBe(name);
  expect(config.scheme).toBe(scheme);
  expect(config.ios?.bundleIdentifier).toBe(bundleId);
  expect(config.android?.package).toBe(bundleId);
});
