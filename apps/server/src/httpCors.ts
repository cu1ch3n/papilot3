import { ORCHESTRATION_PROTOCOL_HEADER } from "@t3tools/contracts";
import { getAppBranding } from "@t3tools/shared/branding";

export const browserApiCorsAllowedMethods = ["GET", "POST", "OPTIONS"] as const;
export const browserApiCorsAllowedHeaders = [
  "authorization",
  "b3",
  "traceparent",
  "content-type",
  "content-encoding",
  "dpop",
  "if-none-match",
  "if-modified-since",
  ORCHESTRATION_PROTOCOL_HEADER,
] as const;
export const browserApiCorsExposedHeaders = ["etag"] as const;

export function getDesktopRendererOrigins(): readonly [string, string] {
  const branding = getAppBranding();
  return [`${branding.urlScheme}://app`, `${branding.devUrlScheme}://app`] as const;
}

/** MCP refuses every browser Origin with 403, so the browser CORS layer must not answer for it. */
export const MCP_HTTP_PATH = "/mcp";
