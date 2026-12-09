// @effect-diagnostics nodeBuiltinImport:off - reads native project configs from disk in test.
import "@papilot/branding/register";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it } from "@effect/vitest";

import { parseAppLink } from "./appLinks.ts";
import { notificationLinkFromBody } from "./notificationLinks.ts";

describe("parseAppLink", () => {
  it("maps apps/mobile paths across papilot-nitro, papilot, and https://app.papilot.ai", () => {
    expect(parseAppLink("papilot-nitro://threads/env%201/thread-1")).toEqual({
      kind: "thread",
      environmentId: "env 1",
      threadId: "thread-1",
    });
    expect(parseAppLink("papilot://threads/env-1/thread-2")).toEqual({
      kind: "thread",
      environmentId: "env-1",
      threadId: "thread-2",
    });
    expect(parseAppLink("papilot-dev://threads/env-1/thread-2")).toEqual({
      kind: "thread",
      environmentId: "env-1",
      threadId: "thread-2",
    });
    expect(parseAppLink("papilot-preview://threads/env-1/thread-2")).toEqual({
      kind: "thread",
      environmentId: "env-1",
      threadId: "thread-2",
    });
    expect(parseAppLink("https://app.papilot.ai/threads/env-1/thread-2")).toEqual({
      kind: "thread",
      environmentId: "env-1",
      threadId: "thread-2",
    });
    expect(
      parseAppLink("papilot-nitro-dev://pull-requests/env/proj/acme%2Fapp/42?host=github.com"),
    ).toEqual({
      kind: "pull-request",
      environmentId: "env",
      projectId: "proj",
      repository: "acme/app",
      number: 42,
      host: "github.com",
    });
    expect(parseAppLink("papilot-nitro://settings/environments/env")).toEqual({
      kind: "settings",
      screen: { name: "Environment", environmentId: "env" },
    });
    expect(parseAppLink("papilot-nitro://workflows")).toEqual({ kind: "workflows" });
    expect(parseAppLink("papilot-nitro://workflows/env/run")).toEqual({
      kind: "workflow-run",
      environmentId: "env",
      runId: "run",
    });
    expect(parseAppLink("papilot-nitro://threads/env/thread/device")).toEqual({
      kind: "thread-device",
      environmentId: "env",
      threadId: "thread",
    });
    expect(parseAppLink("papilot-nitro://settings/thread-rows")).toEqual({
      kind: "settings",
      screen: { name: "ThreadRows" },
    });
    expect(parseAppLink("papilot-nitro://settings/navigation")).toEqual({
      kind: "settings",
      screen: { name: "NavigationTabs" },
    });
    expect(parseAppLink("papilot-nitro://settings/diagnostics")).toEqual({
      kind: "settings",
      screen: { name: "Diagnostics" },
    });
  });

  it("parses workflow runs and all thread sub-routes", () => {
    expect(parseAppLink("https://app.papilot.ai/workflows/env-1/run-9")).toEqual({
      kind: "workflow-run",
      environmentId: "env-1",
      runId: "run-9",
    });
    expect(parseAppLink("papilot-nitro://threads/env-1/thread-1/files")).toEqual({
      kind: "thread-files",
      environmentId: "env-1",
      threadId: "thread-1",
    });
    expect(parseAppLink("papilot://threads/env-1/thread-1/files/src/app%20main.ts")).toEqual({
      kind: "thread-file",
      environmentId: "env-1",
      threadId: "thread-1",
      path: "src/app main.ts",
    });
    expect(
      parseAppLink("https://app.papilot.ai/threads/env-1/thread-1/browser?tabId=tab-2"),
    ).toEqual({
      kind: "thread-browser",
      environmentId: "env-1",
      threadId: "thread-1",
      tabId: "tab-2",
    });
    expect(parseAppLink("papilot-nitro://threads/env-1/thread-1/git")).toEqual({
      kind: "thread-git",
      environmentId: "env-1",
      threadId: "thread-1",
    });
    expect(parseAppLink("papilot-nitro://threads/env-1/thread-1/git/commit")).toEqual({
      kind: "thread-git-commit",
      environmentId: "env-1",
      threadId: "thread-1",
    });
    expect(parseAppLink("papilot-nitro://threads/env-1/thread-1/git/branches")).toEqual({
      kind: "thread-git-branches",
      environmentId: "env-1",
      threadId: "thread-1",
    });
    expect(
      parseAppLink(
        "papilot://threads/env-1/thread-1/apps/item-7?conversationThreadId=child-1&revision=r2&title=Linear",
      ),
    ).toEqual({
      kind: "thread-mcp-app",
      environmentId: "env-1",
      threadId: "thread-1",
      itemId: "item-7",
      conversationThreadId: "child-1",
      revision: "r2",
      title: "Linear",
    });
    expect(parseAppLink("papilot://threads/env-1/thread-1/devices")).toEqual({
      kind: "thread-device",
      environmentId: "env-1",
      threadId: "thread-1",
    });
  });

  it("parses settings routes including diagnostics, scheduled-tasks/new, and direct language", () => {
    expect(parseAppLink("papilot-nitro://settings/language")).toEqual({
      kind: "settings",
      screen: { name: "Language" },
    });
    expect(parseAppLink("https://app.papilot.ai/settings/diagnostics")).toEqual({
      kind: "settings",
      screen: { name: "Diagnostics" },
    });
    expect(parseAppLink("papilot://settings/scheduled-tasks/new")).toEqual({
      kind: "settings",
      screen: { name: "ScheduledTaskNew" },
    });
    expect(parseAppLink("papilot://settings/scheduled-tasks/new?environmentId=env-2")).toEqual({
      kind: "settings",
      screen: { name: "ScheduledTaskNew", environmentId: "env-2" },
    });
  });

  it("extracts prompt-prefill query params for /new and /threads/:env/:id", () => {
    expect(
      parseAppLink(
        "https://app.papilot.ai/new?prompt=Fix+the+bug&repo=cu1ch3n/papilot3&provider=codex&model=gpt-5",
      ),
    ).toEqual({
      kind: "new-chat",
      promptSearch: "prompt=Fix+the+bug&repo=cu1ch3n%2Fpapilot3&provider=codex&model=gpt-5",
    });
    expect(parseAppLink("papilot://threads/env-1/thread-1?prompt=Follow+up")).toEqual({
      kind: "thread",
      environmentId: "env-1",
      threadId: "thread-1",
      promptSearch: "prompt=Follow+up",
    });
  });

  it("fills Add Environment from a pairing link without connecting", () => {
    const pairingUrl = "https://box.example/#token=abc";
    expect(
      parseAppLink(
        `papilot-nitro://connections/new?pairingUrl=${encodeURIComponent(pairingUrl)}&autoConnect=1`,
      ),
    ).toEqual({ kind: "settings", screen: { name: "AddEnvironment", pairingUrl } });
  });

  it("ignores unknown hosts, upstream T3 hosts/schemes, launcher URLs, and invalid paths", () => {
    expect(parseAppLink("https://example.com/threads/env/thread")).toBeNull();
    expect(parseAppLink("https://app.t3.codes/threads/env/thread")).toBeNull();
    expect(parseAppLink("t3code://threads/env/thread")).toBeNull();
    expect(parseAppLink("t3nitro://threads/env/thread")).toBeNull();
    expect(parseAppLink("papilot://expo-development-client/?url=http://localhost:8081")).toBeNull();
    expect(parseAppLink("papilot-nitro://unknown/env/run")).toBeNull();
    expect(parseAppLink("papilot-nitro://workflows/env")).toBeNull();
    expect(parseAppLink("papilot-nitro://pull-requests/env/proj/repo/abc")).toBeNull();
  });

  it("parses the iOS Release APP_URL_SCHEME and matches branded iOS/Android native identities", () => {
    const nitroRoot = NodePath.resolve(import.meta.dirname, "../..");
    const pbxproj = NodeFS.readFileSync(
      NodePath.join(nitroRoot, "ios/ReactNitro.xcodeproj/project.pbxproj"),
      "utf8",
    );
    const schemes = [...pbxproj.matchAll(/APP_URL_SCHEME\s*=\s*"?([^";\s]+)"?;/g)].map(
      (match) => match[1]!,
    );
    const displayNames = [...pbxproj.matchAll(/APP_DISPLAY_NAME\s*=\s*"?([^";]+)"?;/g)].map(
      (match) => match[1]!.trim(),
    );
    const bundleIds = [...pbxproj.matchAll(/PRODUCT_BUNDLE_IDENTIFIER\s*=\s*"?([^";\s]+)"?;/g)].map(
      (match) => match[1]!,
    );

    expect(schemes.length).toBeGreaterThanOrEqual(6);
    const releaseScheme = schemes.find((scheme) => !scheme.endsWith("-dev"));
    expect(releaseScheme).toBe("papilot-nitro");
    for (const scheme of schemes) {
      expect(parseAppLink(`${scheme}://threads/env-1/thread-1`)).toEqual({
        kind: "thread",
        environmentId: "env-1",
        threadId: "thread-1",
      });
    }
    for (const name of displayNames) {
      expect(name).toMatch(/^Papilot\b/);
    }
    for (const bundleId of bundleIds) {
      expect(bundleId).toMatch(/^ai\.papilot\.mobile\.nitro(?:\.|$)/);
    }

    const gradle = NodeFS.readFileSync(
      NodePath.join(nitroRoot, "android/app/build.gradle.kts"),
      "utf8",
    );
    expect(gradle).toContain('namespace = "ai.papilot.mobile.nitro"');
    expect(gradle).toContain('applicationId = "ai.papilot.mobile.nitro"');
    expect(gradle).not.toContain("com.t3tools");

    for (const rel of [
      "ios/ReactNitro/ReactNitro.entitlements",
      "ios/ReactNitroWidgets/ReactNitroWidgets.entitlements",
      "ios/ReactNitroShare/ReactNitroShare.entitlements",
    ]) {
      const content = NodeFS.readFileSync(NodePath.join(nitroRoot, rel), "utf8");
      expect(content).toContain("group.ai.papilot.mobile.nitro");
      expect(content).not.toContain("com.t3tools");
    }
  });
});

describe("notificationLinkFromBody", () => {
  it("opens the relay's thread deep link, falling back to its ids", () => {
    expect(notificationLinkFromBody('{"deepLink":"/threads/e/t"}')).toEqual({
      kind: "thread",
      environmentId: "e",
      threadId: "t",
    });
    expect(
      notificationLinkFromBody('{"deepLink":"/settings","environmentId":"e","threadId":"t"}'),
    ).toEqual({ kind: "thread", environmentId: "e", threadId: "t" });
  });
});
