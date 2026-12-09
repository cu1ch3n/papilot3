import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";

import { makeCloudCliOAuthConfig, resolveRelayClientTracingConfig } from "./publicConfig.ts";

const provideEnv = (env: Readonly<Record<string, string>>) =>
  Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env })));

it.effect("derives direct Clerk OAuth endpoints from statically injected public config", () =>
  Effect.gen(function* () {
    const config = yield* makeCloudCliOAuthConfig({
      clerkPublishableKeyFallback: "pk_test_Y2xlcmsuZXhhbXBsZS50ZXN0JA==",
      clerkCliOAuthClientIdFallback: "oauth_client_embedded",
    }).pipe(provideEnv({}));

    assert.deepEqual(config, {
      tokenEndpoint: "https://clerk.example.test/oauth/token",
      deviceAuthorizationEndpoint: "https://clerk.example.test/oauth/device_authorization",
      clientId: "oauth_client_embedded",
      loopbackPort: 34338,
      redirectUri: "http://127.0.0.1:34338/callback",
      scopes: ["openid", "profile", "email", "offline_access"],
    });
  }),
);

it("disables relay client tracing over compiled-in prod fallbacks when set to 'disabled'", () => {
  const compiledProdFallback = {
    tracesUrl: "https://axiom.example.test/v1/traces",
    tracesDataset: "t3-code-relay-traces-prod",
    tracesToken: "prod-compiled-token",
  } as const;

  // Baseline: compiled-in fallback is used when env vars are unset.
  assert.deepEqual(
    resolveRelayClientTracingConfig({ PAPILOT_TELEMETRY_ENABLED: "true" }, compiledProdFallback),
    compiledProdFallback,
  );

  // Explicit "disabled" sentinel in runtime env MUST override compiled-in prod credentials
  // even when only dataset or token carries "disabled" and URL falls back to compiled-in prod URL.
  assert.strictEqual(
    resolveRelayClientTracingConfig(
      {
        PAPILOT_TELEMETRY_ENABLED: "true",
        PAPILOT_RELAY_CLIENT_OTLP_TRACES_URL: "disabled",
        PAPILOT_RELAY_CLIENT_OTLP_TRACES_DATASET: "disabled",
        PAPILOT_RELAY_CLIENT_OTLP_TRACES_TOKEN: "disabled",
      },
      compiledProdFallback,
    ),
    null,
  );
  assert.strictEqual(
    resolveRelayClientTracingConfig(
      {
        PAPILOT_TELEMETRY_ENABLED: "true",
        PAPILOT_RELAY_CLIENT_OTLP_TRACES_TOKEN: "disabled",
      },
      compiledProdFallback,
    ),
    null,
  );
  assert.strictEqual(
    resolveRelayClientTracingConfig(
      {
        PAPILOT_TELEMETRY_ENABLED: "true",
        PAPILOT_RELAY_CLIENT_OTLP_TRACES_DATASET: "disabled",
      },
      compiledProdFallback,
    ),
    null,
  );

  // Explicit "disabled" sentinel compiled into fallback MUST also disable export.
  assert.strictEqual(
    resolveRelayClientTracingConfig(
      { PAPILOT_TELEMETRY_ENABLED: "true" },
      { tracesUrl: "disabled", tracesDataset: "disabled", tracesToken: "disabled" },
    ),
    null,
  );
});
