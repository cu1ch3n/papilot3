import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { registerPapilotServer } from "@papilot/server";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resetAppBrandingForTests } from "@t3tools/shared/branding";
import { resetServerFeatureFlagsForTests } from "@t3tools/shared/serverFeatureFlags";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { vi } from "vite-plus/test";

import { resolveLinuxProcessName } from "../bin.ts";
import { makeCli } from "../binCli.ts";
import { printCliVersion } from "../cliVersion.ts";
import {
  getBootServiceLaunchdLabel,
  getBootServiceUnitFile,
  renderBootServiceUnit,
} from "../cloud/bootService.ts";
import { SERVICE_LAUNCHER_CONTEXT_ENV, SERVICE_UNIT_ENV } from "../cloud/serviceProtocol.ts";
import { renderLoopbackAuthorizationCompleteHtml } from "../cloud/cliAuthHtml.ts";
import { hostedAppUrlConfig } from "../cloud/publicConfig.ts";
import { getDesktopRendererOrigins } from "../httpCors.ts";
import { resolveBaseDir } from "../os-jank.ts";

it.layer(NodeServices.layer)("server branding seam", (it) => {
  it.effect("resolves ~/.papilot3, brands CLI help, and leaves hosted app URL unset", () =>
    Effect.gen(function* () {
      const unregister = registerPapilotServer();
      try {
        const baseDir = yield* resolveBaseDir(undefined).pipe(
          Effect.provideService(HostProcess.HomeDirectory, "/Users/alice"),
        );
        assert.equal(baseDir, "/Users/alice/.papilot3");

        const cli = makeCli({ cloudEnabled: false });
        const buildHelpDoc = Reflect.get(cli, "buildHelpDoc");
        assert.equal(typeof buildHelpDoc, "function");
        const helpDoc = Reflect.apply(
          buildHelpDoc as (path: ReadonlyArray<string>) => unknown,
          cli,
          [["papilot"]],
        );
        const serializedHelp = JSON.stringify(helpDoc);
        assert.isTrue(serializedHelp.includes("Run Papilot"));
        assert.isTrue(serializedHelp.includes("papilot up"));
        assert.isFalse(serializedHelp.includes("T3 Code"));
        assert.isFalse(serializedHelp.includes("T3 Connect"));
        assert.isFalse(serializedHelp.includes("T3 home"));
        assert.isFalse(serializedHelp.includes("npx t3"));
        assert.isFalse(serializedHelp.includes("npx papilot"));

        const subcommands = Reflect.get(cli, "subcommands") as ReadonlyArray<{
          readonly commands: ReadonlyArray<{ readonly name: string }>;
        }>;
        const upCommand = subcommands
          .flatMap((group) => group.commands)
          .find((candidate) => candidate.name === "up");
        assert.isDefined(upCommand);
        const upHelpDoc = Reflect.apply(
          Reflect.get(upCommand, "buildHelpDoc") as (path: ReadonlyArray<string>) => unknown,
          upCommand,
          [["papilot", "up"]],
        );
        const serializedUpHelp = JSON.stringify(upHelpDoc);
        assert.isTrue(serializedUpHelp.includes("Papilot Connect"));
        assert.isTrue(serializedUpHelp.includes("Papilot account"));
        assert.isFalse(serializedUpHelp.includes("T3 Connect"));
        assert.isFalse(serializedUpHelp.includes("T3 account"));

        assert.equal(getBootServiceUnitFile(), "papilot.service");
        assert.equal(getBootServiceLaunchdLabel(), "ai.papilot.desktop.service");
        const unit = renderBootServiceUnit({
          program: ["/Users/alice/.papilot3/runtime/versions/1.0.0/papilot", "__service-launcher"],
          baseDir: "/Users/alice/.papilot3",
          logPath: "/Users/alice/.papilot3/logs/boot-service.log",
          unitPath: "/Users/alice/.config/systemd/user/papilot.service",
        });
        assert.isTrue(unit.includes("Description=Papilot server"));
        assert.isTrue(unit.includes("Environment=PAPILOT_BOOT_SERVICE_UNIT=papilot.service"));
        assert.isFalse(unit.includes(["T3", "BOOT_SERVICE_UNIT"].join("_")));
        assert.isFalse(unit.includes("T3 Code"));
        assert.equal(SERVICE_UNIT_ENV, "PAPILOT_BOOT_SERVICE_UNIT");
        assert.equal(SERVICE_LAUNCHER_CONTEXT_ENV, "PAPILOT_SERVICE_LAUNCHER_CONTEXT");
        assert.deepStrictEqual(getDesktopRendererOrigins(), ["papilot://app", "papilot-dev://app"]);
        assert.equal(resolveLinuxProcessName(), "papilot");

        const hostedUrlExit = yield* Effect.exit(
          hostedAppUrlConfig.parse(ConfigProvider.fromEnv({ env: {} })),
        );
        assert.isTrue(Exit.isFailure(hostedUrlExit));

        const html = renderLoopbackAuthorizationCompleteHtml("latest");
        assert.isTrue(html.includes("Papilot Connect authorization complete"));
        assert.isTrue(html.includes(">Papilot<"));
        assert.isFalse(html.includes("T3 Code"));
        assert.isFalse(html.includes("T3 Connect"));

        const written: Array<string> = [];
        const writeSpy = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
          written.push(String(chunk));
          return true;
        });
        try {
          printCliVersion();
        } finally {
          writeSpy.mockRestore();
        }
        assert.isTrue(written.join("").includes("papilot"));
        assert.isFalse(written.join("").includes("t3 v"));
      } finally {
        unregister();
        resetAppBrandingForTests();
        resetServerFeatureFlagsForTests();
      }
    }),
  );
});
