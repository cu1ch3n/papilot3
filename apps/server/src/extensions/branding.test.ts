import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { registerPapilotServer } from "@papilot/server";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resetAppBrandingForTests } from "@t3tools/shared/branding";
import { resetServerFeatureFlagsForTests } from "@t3tools/shared/serverFeatureFlags";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import { makeCli } from "../binCli.ts";
import { renderLoopbackAuthorizationCompleteHtml } from "../cloud/cliAuthHtml.ts";
import { hostedAppUrlConfig } from "../cloud/publicConfig.ts";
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
          [["t3"]],
        );
        const serializedHelp = JSON.stringify(helpDoc);
        assert.isTrue(serializedHelp.includes("Run Papilot"));
        assert.isFalse(serializedHelp.includes("T3 Code"));
        assert.isFalse(serializedHelp.includes("T3 Connect"));

        const hostedUrlExit = yield* Effect.exit(
          hostedAppUrlConfig.parse(ConfigProvider.fromEnv({ env: {} })),
        );
        assert.isTrue(Exit.isFailure(hostedUrlExit));

        const html = renderLoopbackAuthorizationCompleteHtml("latest");
        assert.isTrue(html.includes("Papilot Connect authorization complete"));
        assert.isTrue(html.includes(">Papilot<"));
        assert.isFalse(html.includes("T3 Code"));
        assert.isFalse(html.includes("T3 Connect"));
      } finally {
        unregister();
        resetAppBrandingForTests();
        resetServerFeatureFlagsForTests();
      }
    }),
  );
});
