import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopConfig from "./DesktopConfig.ts";

const defaultInput = {
  dirname: "/repo/apps/desktop/dist-electron",
  homeDirectory: "/Users/alice",
  platform: "darwin",
  processArch: "arm64",
  appVersion: "0.0.22",
  appPath: "/Applications/Papilot.app/Contents/Resources/app.asar",
  isPackaged: false,
  resourcesPath: "/Applications/Papilot.app/Contents/Resources",
  runningUnderArm64Translation: false,
} satisfies DesktopEnvironment.MakeDesktopEnvironmentInput;

const layerEnvironment = (
  overrides: Partial<DesktopEnvironment.MakeDesktopEnvironmentInput> = {},
  env: Record<string, string | undefined> = {},
) =>
  DesktopEnvironment.layer({
    ...defaultInput,
    ...overrides,
  }).pipe(
    Layer.provide(
      Layer.mergeAll(NodeServices.layer, NodePath.layerPosix, DesktopConfig.layerTest(env)),
    ),
  );

const makeEnvironment = (
  overrides: Partial<DesktopEnvironment.MakeDesktopEnvironmentInput> = {},
  env: Record<string, string | undefined> = {},
) => DesktopEnvironment.DesktopEnvironment.pipe(Effect.provide(layerEnvironment(overrides, env)));

describe("DesktopEnvironment", () => {
  it.effect("uses the packaged Windows server sidecar as the backend root", () =>
    Effect.gen(function* () {
      const environment = yield* makeEnvironment({
        platform: "win32",
        isPackaged: true,
        appPath: "/install/resources/app.asar",
        resourcesPath: "/install/resources",
      });

      assert.equal(environment.appRoot, "/install/resources/app.asar");
      assert.equal(environment.serverRoot, "/install/resources/server.asar");
      assert.equal(
        environment.backendEntryPath,
        "/install/resources/server.asar/apps/server/dist/bin.mjs",
      );
      assert.equal(
        environment.clientAssetsDir,
        "/install/resources/server.asar/apps/server/dist/client",
      );
    }),
  );

  it.effect("keeps implicit development state separate from production state", () =>
    Effect.gen(function* () {
      const development = yield* makeEnvironment(
        {},
        { VITE_DEV_SERVER_URL: "http://localhost:5173" },
      );
      const production = yield* makeEnvironment();

      assert.equal(development.stateDir, "/Users/alice/.papilot3/dev");
      assert.equal(production.stateDir, "/Users/alice/.papilot3/userdata");
    }),
  );

  it.effect("reads app name, appId, desktop entry, and data dir from registered branding", () =>
    Effect.gen(function* () {
      const { registerPapilotBranding } = yield* Effect.promise(() => import("@papilot/branding"));
      const { resetAppBrandingForTests } = yield* Effect.promise(
        () => import("@t3tools/shared/branding"),
      );
      const { getDesktopScheme } = yield* Effect.promise(
        () => import("../electron/ElectronProtocol.ts"),
      );
      const { getCliShimMarker, launcherPath, renderCliShim } = yield* Effect.promise(
        () => import("./DesktopCliShim.ts"),
      );
      const unregister = registerPapilotBranding();
      try {
        const production = yield* makeEnvironment();
        const development = yield* makeEnvironment(
          {},
          { VITE_DEV_SERVER_URL: "http://localhost:5173" },
        );

        assert.equal(production.branding.baseName, "Papilot");
        assert.equal(production.displayName, "Papilot (Beta)");
        assert.equal(production.appUserModelId, "ai.papilot.desktop");
        assert.equal(production.linuxDesktopEntryName, "ai.papilot.desktop.desktop");
        assert.equal(production.baseDir, "/Users/alice/.papilot3");
        assert.equal(production.stateDir, "/Users/alice/.papilot3/userdata");
        assert.equal(getDesktopScheme(false), "papilot");
        assert.equal(launcherPath(production), "/Users/alice/.papilot3/bin/papilot");
        const windowsProduction = yield* makeEnvironment({ platform: "win32" });
        assert.equal(launcherPath(windowsProduction), "/Users/alice/.papilot3/bin/papilot.cmd");
        assert.equal(
          getCliShimMarker(),
          "Written by Papilot: runs the desktop app's bundled papilot CLI.",
        );
        const shim = renderCliShim({
          target: {
            kind: "direct",
            executable: "/Applications/Papilot.app/Contents/MacOS/Papilot",
            entry:
              "/Applications/Papilot.app/Contents/Resources/server.asar/apps/server/dist/bin.mjs",
          },
          shimPath: "/Users/alice/.papilot3/bin/papilot",
          t3Home: "/Users/alice/.papilot3",
        });
        assert.isTrue(
          shim.includes("Written by Papilot: runs the desktop app's bundled papilot CLI."),
        );
        assert.isTrue(shim.includes("Papilot has moved or been removed."));
        assert.isFalse(shim.includes("Papilot"));

        assert.equal(development.appUserModelId, "ai.papilot.desktop.dev");
        assert.equal(development.linuxDesktopEntryName, "ai.papilot.desktop.Development.desktop");
        assert.equal(development.stateDir, "/Users/alice/.papilot3/dev");
        assert.equal(getDesktopScheme(true), "papilot-dev");
      } finally {
        unregister();
        resetAppBrandingForTests();
      }
    }),
  );
});
