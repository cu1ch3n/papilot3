// @effect-diagnostics nodeBuiltinImport:off -- Test verifies on-disk brand assets exist.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { getAppBranding, resetAppBrandingForTests } from "@t3tools/shared/branding";

import {
  PAPILOT_ATTRIBUTION_TEXT,
  PAPILOT_BRAND_ASSETS,
  PAPILOT_BRANDING,
  PAPILOT_RELEASES_URL,
  registerPapilotBranding,
} from "./index.ts";

const REPO_ROOT = NodePath.resolve(import.meta.dirname, "../../..");

describe("@papilot/branding", () => {
  afterEach(() => {
    resetAppBrandingForTests();
  });

  it("registers Papilot branding values and leaves no T3-hosted defaults", () => {
    const unregister = registerPapilotBranding();
    const branding = getAppBranding();

    expect(branding.baseName).toBe("Papilot");
    expect(branding.connectName).toBe("Papilot Connect");
    expect(branding.cliCommand).toBe("papilot");
    expect(branding.envPrefix).toBe("PAPILOT_");
    expect(branding.serviceName).toBe("papilot");
    expect(branding.urlScheme).toBe("papilot");
    expect(branding.devUrlScheme).toBe("papilot-dev");
    expect(branding.defaultHomeDirName).toBe(".papilot3");
    expect(branding.desktop.appId).toBe("ai.papilot.desktop");
    expect(branding.mobile.iosBundleIdentifier).toBe("ai.papilot.app");
    expect(branding.mobile.androidPackage).toBe("ai.papilot.app");
    expect(branding.urls.website).toBe(PAPILOT_RELEASES_URL);
    expect(branding.urls.desktopDownload).toBe(PAPILOT_RELEASES_URL);
    expect(branding.urls.mobileApp).toBeNull();
    expect(branding.urls.iosAppStore).toBeNull();
    expect(branding.urls.androidPlayStore).toBeNull();
    expect(branding.urls.privacyPolicy).toBeNull();
    expect(branding.urls.legal).toBeNull();
    expect(branding.urls.termsOfService).toBeNull();
    expect(branding.urls.securityPolicy).toBeNull();
    expect(branding.urls.modelManifest).toBeNull();
    expect(branding.urls.npmPackageName).toBeNull();
    expect(branding.urls.analyticsIngest).toBe("");
    expect(branding.urls.defaultHostedAppUrl).toBe("");
    expect(branding.urls.nightlyHostedAppUrl).toBe("");
    expect(branding.urls.hostedAppHost).toBe("");
    expect(branding.urls.relyingPartyHost).toBe("");
    expect(branding.mobile.appleTeamId).toBeNull();
    expect(branding.mobile.expoOwner).toBeNull();
    expect(branding.mobile.easProjectId).toBeNull();
    expect(branding.mobile.updatesUrl).toBeNull();
    expect(branding.mobile.defaultOtlpTracesUrl).toBeNull();
    expect(PAPILOT_ATTRIBUTION_TEXT).toContain("unofficial fork");
    expect(PAPILOT_ATTRIBUTION_TEXT).toContain("T3 Tools, Inc.");

    unregister();
    expect(getAppBranding().baseName).toBe("Papilot");
  });

  it("points to brand asset files that exist on disk", () => {
    const assetPaths = [
      ...Object.values(PAPILOT_BRAND_ASSETS.web),
      ...Object.values(PAPILOT_BRAND_ASSETS.desktop),
      PAPILOT_BRAND_ASSETS.mobile.appIcon,
      PAPILOT_BRAND_ASSETS.mobile.iosIcon,
      PAPILOT_BRAND_ASSETS.mobile.androidAdaptiveForeground,
      PAPILOT_BRAND_ASSETS.mobile.androidAdaptiveBackgroundImage,
      PAPILOT_BRAND_ASSETS.mobile.androidMonochromeIcon,
      PAPILOT_BRAND_ASSETS.mobile.androidNotificationIcon,
      PAPILOT_BRAND_ASSETS.mobile.widgetMarkSvg,
      PAPILOT_BRANDING.desktop.linuxMetainfoRelativePath,
      PAPILOT_BRANDING.desktop.dmgBackgroundRelativePath,
      PAPILOT_BRANDING.desktop.dmgBackground2xRelativePath,
    ];

    for (const relativePath of assetPaths) {
      expect(NodeFS.existsSync(NodePath.join(REPO_ROOT, relativePath)), relativePath).toBe(true);
    }
  });
});
