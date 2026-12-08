import "@papilot/branding/register";
import { getAppBranding } from "@t3tools/shared/branding";

interface BuildOptions {
  readonly transform?: { readonly define?: Readonly<Record<string, string>> };
}

/**
 * Dev mode outputs ESM for HMR, which leaves `import.meta.env` in the bundle, and Hermes cannot
 * parse it. Release builds strip it on their own. Also validates and injects Papilot cloud config
 * at build time so missing Clerk configuration fails loudly instead of falling back to upstream.
 */
export default function stripImportMetaEnv(context: { readonly mode: string }) {
  return {
    name: "papilot-nitro-build-config",
    options(options: BuildOptions) {
      const branding = getAppBranding();
      const envKey = process.env.PAPILOT_CLERK_PUBLISHABLE_KEY;
      const clerkPublishableKey = (
        envKey !== undefined ? envKey : (branding.urls.clerkPublishableKey ?? "")
      ).trim();
      if (!clerkPublishableKey) {
        throw new Error(
          `Missing ${branding.envPrefix}CLERK_PUBLISHABLE_KEY for ${branding.baseName} Nitro build.`,
        );
      }
      const clerkJwtTemplate = (
        process.env.PAPILOT_CLERK_JWT_TEMPLATE ?? branding.urls.clerkRelayJwtTemplate
      ).trim();
      const relayUrl = (process.env.PAPILOT_RELAY_URL ?? branding.urls.relayUrl).trim();

      return {
        ...options,
        transform: {
          ...options.transform,
          define: {
            ...options.transform?.define,
            ...(context.mode === "development" ? { "import.meta.env": "undefined" } : {}),
            __PAPILOT_NITRO_CLERK_PUBLISHABLE_KEY__: JSON.stringify(clerkPublishableKey),
            __PAPILOT_NITRO_CLERK_JWT_TEMPLATE__: JSON.stringify(clerkJwtTemplate),
            __PAPILOT_NITRO_RELAY_URL__: JSON.stringify(relayUrl),
          },
        },
      };
    },
  };
}
