// @effect-diagnostics nodeBuiltinImport:off - Build bootstrap reads optional root env files before an Effect runtime exists.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

export interface T3CodePublicConfig {
  readonly clerkPublishableKey: string | undefined;
  readonly clerkJwtTemplate: string | undefined;
  readonly clerkCliOAuthClientId: string | undefined;
  readonly relayUrl: string | undefined;
  readonly mobileOtlpTracesUrl: string | undefined;
  readonly mobileOtlpTracesDataset: string | undefined;
  readonly mobileOtlpTracesToken: string | undefined;
  readonly relayClientOtlpTracesUrl: string | undefined;
  readonly relayClientOtlpTracesDataset: string | undefined;
  readonly relayClientOtlpTracesToken: string | undefined;
}

type Environment = Readonly<Record<string, string | undefined>>;

const REPO_ROOT = NodePath.resolve(NodeURL.fileURLToPath(import.meta.url), "../../..");

const DISABLED_TRACING_SENTINEL = "disabled";

function isDisabledTracingSentinel(value: string | undefined): boolean {
  return value?.trim().toLowerCase() === DISABLED_TRACING_SENTINEL;
}

export function loadRepoEnv({
  baseEnv = process.env,
  repoRoot = REPO_ROOT,
}: {
  readonly baseEnv?: Environment;
  readonly repoRoot?: string;
} = {}): Record<string, string | undefined> {
  const rootEnv = readEnvFile(NodePath.join(repoRoot, ".env"));
  const localEnv = readEnvFile(NodePath.join(repoRoot, ".env.local"));
  const { config, mobileTracingDisabled, relayClientTracingDisabled } = resolvePublicConfig(
    baseEnv,
    localEnv,
    rootEnv,
  );

  return {
    ...rootEnv,
    ...localEnv,
    ...baseEnv,
    ...(config.clerkPublishableKey
      ? {
          PAPILOT_CLERK_PUBLISHABLE_KEY: config.clerkPublishableKey,
          VITE_CLERK_PUBLISHABLE_KEY: config.clerkPublishableKey,
          EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY: config.clerkPublishableKey,
        }
      : {}),
    ...(config.clerkJwtTemplate
      ? {
          PAPILOT_CLERK_JWT_TEMPLATE: config.clerkJwtTemplate,
          VITE_CLERK_JWT_TEMPLATE: config.clerkJwtTemplate,
          EXPO_PUBLIC_CLERK_JWT_TEMPLATE: config.clerkJwtTemplate,
        }
      : {}),
    ...(config.clerkCliOAuthClientId
      ? {
          PAPILOT_CLERK_CLI_OAUTH_CLIENT_ID: config.clerkCliOAuthClientId,
          VITE_CLERK_CLI_OAUTH_CLIENT_ID: config.clerkCliOAuthClientId,
        }
      : {}),
    ...(config.relayUrl
      ? {
          PAPILOT_RELAY_URL: config.relayUrl,
          VITE_PAPILOT_RELAY_URL: config.relayUrl,
        }
      : {}),
    ...(mobileTracingDisabled
      ? {
          PAPILOT_MOBILE_OTLP_TRACES_URL: DISABLED_TRACING_SENTINEL,
          PAPILOT_MOBILE_OTLP_TRACES_DATASET: DISABLED_TRACING_SENTINEL,
          PAPILOT_MOBILE_OTLP_TRACES_TOKEN: DISABLED_TRACING_SENTINEL,
          EXPO_PUBLIC_OTLP_TRACES_URL: "",
          EXPO_PUBLIC_OTLP_TRACES_DATASET: "",
          EXPO_PUBLIC_OTLP_TRACES_TOKEN: "",
        }
      : {
          ...(config.mobileOtlpTracesUrl
            ? {
                PAPILOT_MOBILE_OTLP_TRACES_URL: config.mobileOtlpTracesUrl,
                EXPO_PUBLIC_OTLP_TRACES_URL: config.mobileOtlpTracesUrl,
              }
            : {}),
          ...(config.mobileOtlpTracesDataset
            ? {
                PAPILOT_MOBILE_OTLP_TRACES_DATASET: config.mobileOtlpTracesDataset,
                EXPO_PUBLIC_OTLP_TRACES_DATASET: config.mobileOtlpTracesDataset,
              }
            : {}),
          ...(config.mobileOtlpTracesToken
            ? {
                PAPILOT_MOBILE_OTLP_TRACES_TOKEN: config.mobileOtlpTracesToken,
                EXPO_PUBLIC_OTLP_TRACES_TOKEN: config.mobileOtlpTracesToken,
              }
            : {}),
        }),
    ...(relayClientTracingDisabled
      ? {
          PAPILOT_RELAY_CLIENT_OTLP_TRACES_URL: DISABLED_TRACING_SENTINEL,
          PAPILOT_RELAY_CLIENT_OTLP_TRACES_DATASET: DISABLED_TRACING_SENTINEL,
          PAPILOT_RELAY_CLIENT_OTLP_TRACES_TOKEN: DISABLED_TRACING_SENTINEL,
          VITE_RELAY_OTLP_TRACES_URL: "",
          VITE_RELAY_OTLP_TRACES_DATASET: "",
          VITE_RELAY_OTLP_TRACES_TOKEN: "",
        }
      : {
          ...(config.relayClientOtlpTracesUrl
            ? {
                PAPILOT_RELAY_CLIENT_OTLP_TRACES_URL: config.relayClientOtlpTracesUrl,
                VITE_RELAY_OTLP_TRACES_URL: config.relayClientOtlpTracesUrl,
              }
            : {}),
          ...(config.relayClientOtlpTracesDataset
            ? {
                PAPILOT_RELAY_CLIENT_OTLP_TRACES_DATASET: config.relayClientOtlpTracesDataset,
                VITE_RELAY_OTLP_TRACES_DATASET: config.relayClientOtlpTracesDataset,
              }
            : {}),
          ...(config.relayClientOtlpTracesToken
            ? {
                PAPILOT_RELAY_CLIENT_OTLP_TRACES_TOKEN: config.relayClientOtlpTracesToken,
                VITE_RELAY_OTLP_TRACES_TOKEN: config.relayClientOtlpTracesToken,
              }
            : {}),
        }),
  };
}

function resolvePublicConfig(...sources: readonly Environment[]): {
  readonly config: T3CodePublicConfig;
  readonly mobileTracingDisabled: boolean;
  readonly relayClientTracingDisabled: boolean;
} {
  const mobileUrl = firstNonEmptyOrDisabled(
    sources,
    "PAPILOT_MOBILE_OTLP_TRACES_URL",
    "EXPO_PUBLIC_OTLP_TRACES_URL",
  );
  const mobileDataset = firstNonEmptyOrDisabled(
    sources,
    "PAPILOT_MOBILE_OTLP_TRACES_DATASET",
    "EXPO_PUBLIC_OTLP_TRACES_DATASET",
  );
  const mobileToken = firstNonEmptyOrDisabled(
    sources,
    "PAPILOT_MOBILE_OTLP_TRACES_TOKEN",
    "EXPO_PUBLIC_OTLP_TRACES_TOKEN",
  );
  const mobileTracingDisabled =
    mobileUrl.disabled || mobileDataset.disabled || mobileToken.disabled;

  const relayClientUrl = firstNonEmptyOrDisabled(
    sources,
    "PAPILOT_RELAY_CLIENT_OTLP_TRACES_URL",
    "VITE_RELAY_OTLP_TRACES_URL",
  );
  const relayClientDataset = firstNonEmptyOrDisabled(
    sources,
    "PAPILOT_RELAY_CLIENT_OTLP_TRACES_DATASET",
    "VITE_RELAY_OTLP_TRACES_DATASET",
  );
  const relayClientToken = firstNonEmptyOrDisabled(
    sources,
    "PAPILOT_RELAY_CLIENT_OTLP_TRACES_TOKEN",
    "VITE_RELAY_OTLP_TRACES_TOKEN",
  );
  const relayClientTracingDisabled =
    relayClientUrl.disabled || relayClientDataset.disabled || relayClientToken.disabled;

  return {
    mobileTracingDisabled,
    relayClientTracingDisabled,
    config: {
      clerkPublishableKey: firstNonEmpty(
        sources,
        "PAPILOT_CLERK_PUBLISHABLE_KEY",
        "VITE_CLERK_PUBLISHABLE_KEY",
        "EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY",
      ),
      clerkJwtTemplate: firstNonEmpty(
        sources,
        "PAPILOT_CLERK_JWT_TEMPLATE",
        "VITE_CLERK_JWT_TEMPLATE",
        "EXPO_PUBLIC_CLERK_JWT_TEMPLATE",
      ),
      clerkCliOAuthClientId: firstNonEmpty(
        sources,
        "PAPILOT_CLERK_CLI_OAUTH_CLIENT_ID",
        "VITE_CLERK_CLI_OAUTH_CLIENT_ID",
      ),
      relayUrl: firstNonEmpty(sources, "PAPILOT_RELAY_URL", "VITE_PAPILOT_RELAY_URL"),
      mobileOtlpTracesUrl: mobileTracingDisabled ? undefined : mobileUrl.value,
      mobileOtlpTracesDataset: mobileTracingDisabled ? undefined : mobileDataset.value,
      mobileOtlpTracesToken: mobileTracingDisabled ? undefined : mobileToken.value,
      relayClientOtlpTracesUrl: relayClientTracingDisabled ? undefined : relayClientUrl.value,
      relayClientOtlpTracesDataset: relayClientTracingDisabled
        ? undefined
        : relayClientDataset.value,
      relayClientOtlpTracesToken: relayClientTracingDisabled ? undefined : relayClientToken.value,
    },
  };
}

function firstNonEmptyOrDisabled(
  sources: readonly Environment[],
  ...names: readonly string[]
): { readonly disabled: boolean; readonly value: string | undefined } {
  for (const source of sources) {
    for (const name of names) {
      const value = source[name]?.trim();
      if (isDisabledTracingSentinel(value)) {
        return { disabled: true, value: undefined };
      }
      if (value) {
        return { disabled: false, value };
      }
    }
  }
  return { disabled: false, value: undefined };
}

function firstNonEmpty(sources: readonly Environment[], ...names: readonly string[]) {
  for (const source of sources) {
    for (const name of names) {
      const value = source[name]?.trim();
      if (value) {
        return value;
      }
    }
  }
  return undefined;
}

function readEnvFile(path: string): Record<string, string | undefined> {
  return NodeFS.existsSync(path) ? NodeUtil.parseEnv(NodeFS.readFileSync(path, "utf8")) : {};
}
