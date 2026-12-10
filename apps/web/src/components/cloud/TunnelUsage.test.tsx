import "@papilot/branding/register";
import { registerAppBranding } from "@t3tools/shared/branding";
import { initializeGT } from "gt-react/testing";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";

import { TunnelLimitAlert } from "./TunnelUsage";

initializeGT({ defaultLocale: "en" });

describe("TunnelLimitAlert branding", () => {
  it("hides subscription upgrade links under Papilot when subscriptionUrl is null", () => {
    const html = renderToStaticMarkup(
      <TunnelLimitAlert upgrade="pro" onLinkT3Chat={null} onManageTunnels={null} />,
    );

    expect(html).toContain("deregister an environment");
    expect(html).not.toContain("t3.chat");
    expect(html).not.toContain("Upgrade on T3 Chat");
  });

  it("links to the configured brand subscriptionUrl when provided", () => {
    const unregister = registerAppBranding({
      urls: {
        subscriptionUrl: "https://billing.quasar.example/plans",
      },
    });
    try {
      const html = renderToStaticMarkup(
        <TunnelLimitAlert upgrade="pro" onLinkT3Chat={null} onManageTunnels={null} />,
      );

      expect(html).toContain('href="https://billing.quasar.example/plans"');
      expect(html).not.toContain("t3.chat");
    } finally {
      unregister();
    }
  });
});
