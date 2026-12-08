import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  DEFAULT_APP_BRANDING,
  getAppBranding,
  isCustomBrandingRegistered,
  registerAppBranding,
  resetAppBrandingForTests,
  subscribeAppBranding,
} from "./branding.ts";

describe("app branding registry", () => {
  afterEach(() => {
    resetAppBrandingForTests();
  });

  it("returns upstream T3 Code defaults when no branding extension is registered", () => {
    const branding = getAppBranding();
    expect(isCustomBrandingRegistered()).toBe(false);
    expect(branding).toBe(DEFAULT_APP_BRANDING);
    expect(branding.baseName).toBe("T3 Code");
    expect(branding.connectName).toBe("T3 Connect");
    expect(branding.urlScheme).toBe("t3code");
    expect(branding.devUrlScheme).toBe("t3code-dev");
    expect(branding.defaultHomeDirName).toBe(".t3");
    expect(branding.desktop.appId).toBe("com.t3tools.t3code");
    expect(branding.mobile.iosBundleIdentifier).toBe("com.t3tools.t3code");
    expect(branding.attribution).toBeUndefined();
  });

  it("merges partial overrides and restores defaults on unregister", () => {
    let notifications = 0;
    const unsubscribe = subscribeAppBranding(() => {
      notifications += 1;
    });

    const unregister = registerAppBranding({
      baseName: "Acme Studio",
      connectName: "Acme Connect",
      urls: {
        website: "https://acme.example",
      },
      desktop: {
        appId: "com.acme.studio",
      },
    });

    expect(isCustomBrandingRegistered()).toBe(true);
    expect(notifications).toBe(1);
    expect(getAppBranding().baseName).toBe("Acme Studio");
    expect(getAppBranding().connectName).toBe("Acme Connect");
    expect(getAppBranding().urls.website).toBe("https://acme.example");
    expect(getAppBranding().urls.desktopDownload).toBe(DEFAULT_APP_BRANDING.urls.desktopDownload);
    expect(getAppBranding().desktop.appId).toBe("com.acme.studio");
    expect(getAppBranding().desktop.executableName).toBe(
      DEFAULT_APP_BRANDING.desktop.executableName,
    );

    unregister();
    expect(isCustomBrandingRegistered()).toBe(false);
    expect(notifications).toBe(2);
    expect(getAppBranding()).toBe(DEFAULT_APP_BRANDING);
    unsubscribe();
  });
});
