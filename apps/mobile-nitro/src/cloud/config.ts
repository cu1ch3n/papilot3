import "@papilot/branding/register";
import { getAppBranding, type AppBranding } from "@t3tools/shared/branding";

declare const __PAPILOT_NITRO_CLERK_PUBLISHABLE_KEY__: string | undefined;
declare const __PAPILOT_NITRO_CLERK_JWT_TEMPLATE__: string | undefined;
declare const __PAPILOT_NITRO_RELAY_URL__: string | undefined;

export interface NitroCloudConfig {
  readonly clerkPublishableKey: string;
  readonly clerkRelayJwtTemplate: string;
  readonly relayUrl: string;
}

export function resolveNitroCloudConfig(options?: {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly branding?: AppBranding;
}): NitroCloudConfig {
  const branding = options?.branding ?? getAppBranding();
  const env = options?.env;
  const envKey = env !== undefined ? env.PAPILOT_CLERK_PUBLISHABLE_KEY : undefined;
  const buildKey =
    env === undefined && typeof __PAPILOT_NITRO_CLERK_PUBLISHABLE_KEY__ === "string"
      ? __PAPILOT_NITRO_CLERK_PUBLISHABLE_KEY__
      : undefined;
  const clerkPublishableKey = (
    envKey !== undefined ? envKey : (buildKey ?? branding.urls.clerkPublishableKey ?? "")
  ).trim();
  if (!clerkPublishableKey) {
    throw new Error(
      `Missing ${branding.envPrefix}CLERK_PUBLISHABLE_KEY for ${branding.baseName} Nitro build. Set ${branding.envPrefix}CLERK_PUBLISHABLE_KEY in the build environment or configure branding.urls.clerkPublishableKey.`,
    );
  }

  const clerkRelayJwtTemplate = (
    env?.PAPILOT_CLERK_JWT_TEMPLATE ??
    (env === undefined && typeof __PAPILOT_NITRO_CLERK_JWT_TEMPLATE__ === "string"
      ? __PAPILOT_NITRO_CLERK_JWT_TEMPLATE__
      : undefined) ??
    branding.urls.clerkRelayJwtTemplate
  ).trim();

  const relayUrl = (
    env?.PAPILOT_RELAY_URL ??
    (env === undefined && typeof __PAPILOT_NITRO_RELAY_URL__ === "string"
      ? __PAPILOT_NITRO_RELAY_URL__
      : undefined) ??
    branding.urls.relayUrl
  ).trim();

  return {
    clerkPublishableKey,
    clerkRelayJwtTemplate,
    relayUrl,
  };
}

const resolved = resolveNitroCloudConfig();

export const CLERK_PUBLISHABLE_KEY = resolved.clerkPublishableKey;
export const CLERK_RELAY_JWT_TEMPLATE = resolved.clerkRelayJwtTemplate;
export const RELAY_URL = resolved.relayUrl;
