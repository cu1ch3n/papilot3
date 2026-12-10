import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  applyBrandProductNames,
  applyBrandToTranslationCatalog,
  DEFAULT_APP_BRANDING,
  filterBrandedTranslationCatalog,
  formatCliInvocation,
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
    expect(branding.cliCommand).toBe("t3");
    expect(branding.envPrefix).toBe("T3CODE_");
    expect(branding.serviceName).toBe("t3code");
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

  it("rewrites product names, T3 home, CLI commands, and env prefix while preserving exclusions", () => {
    registerAppBranding({
      baseName: "Papilot",
      connectName: "Papilot Connect",
      accountName: "Papilot Account",
      planName: "Papilot plan",
      cliCommand: "papilot",
      envPrefix: "PAPILOT_",
      serviceName: "papilot",
      urls: { npmPackageName: null },
    });

    expect(formatCliInvocation("triage", { preferNpx: true })).toBe("papilot triage");
    expect(formatCliInvocation("browser setup", { preferNpx: true, sudo: true })).toBe(
      "sudo papilot browser setup",
    );

    expect(applyBrandProductNames("This T3 home is unavailable")).toBe(
      "This Papilot home is unavailable",
    );
    expect(applyBrandProductNames("Dieses T3-Home ist nicht verfügbar")).toBe(
      "Dieses Papilot-Home ist nicht verfügbar",
    );
    expect(applyBrandProductNames("此 T3 主目录不可用")).toBe("此 Papilot 主目录不可用");
    expect(
      applyBrandProductNames(
        "Stop it with `t3 service uninstall`, try `t3 serve` or `t3 app`, use `npx t3@latest`, or set T3CODE_HOME.",
      ),
    ).toBe(
      "Stop it with `papilot service uninstall`, try `papilot serve` or `papilot app`, use `papilot`, or set PAPILOT_HOME.",
    );
    expect(applyBrandProductNames("Could not install t3")).toBe("Could not install papilot");
    expect(applyBrandProductNames("Reconnected on t3@1.2.3.")).toBe(
      "Reconnected on papilot@1.2.3.",
    );

    // The project file follows the CLI name, as the brand build renames it; its upstream schema URL does not.
    expect(applyBrandProductNames("Import from t3.json")).toBe("Import from papilot.json");
    expect(applyBrandProductNames("Usa o t3.json do repositório")).toBe(
      "Usa o papilot.json do repositório",
    );
    expect(applyBrandProductNames("https://t3.codes/schema/t3.json")).toBe(
      "https://t3.codes/schema/t3.json",
    );

    // The plan follows the brand; the plan service's hostname, attribution, and internal identifiers stay intact.
    const attribution =
      "Papilot is an unofficial fork based on the T3 Code source code. It is not affiliated with T3 Tools, Inc.";
    expect(applyBrandProductNames(attribution)).toBe(attribution);
    expect(applyBrandProductNames("Link T3 Chat on t3.chat")).toBe("Link Papilot plan on t3.chat");
    expect(applyBrandProductNames("Run hermes mcp login t3code.")).toBe(
      "Run hermes mcp login t3code.",
    );
    expect(
      applyBrandProductNames(
        'Read "/Users/alice/.t3/userdata/t3-triage-abc/triage-playbook.md" or check /.well-known/t3/environment via `t3 triage`.',
      ),
    ).toBe(
      'Read "/Users/alice/.t3/userdata/t3-triage-abc/triage-playbook.md" or check /.well-known/t3/environment via `papilot triage`.',
    );

    const catalog = {
      a: "Save",
      b: "Could not install t3",
      c: "This T3 home is unavailable",
      d: "Open t3.chat",
    };
    const filtered = filterBrandedTranslationCatalog(catalog);
    expect(Object.keys(filtered)).toEqual(["b", "c"]);
    expect(applyBrandToTranslationCatalog(filtered)).toEqual({
      b: "Could not install papilot",
      c: "This Papilot home is unavailable",
    });
  });
});
