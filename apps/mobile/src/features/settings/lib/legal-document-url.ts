import { getAppBranding } from "@t3tools/shared/branding";

function resolveMarketingSiteOverride(override: string | undefined): URL | null {
  const trimmed = override?.trim();
  if (!trimmed) return null;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      return null;
    }
    url.search = "";
    url.hash = "";
    url.pathname = `${url.pathname.replace(/\/+$/, "")}/`;
    return url;
  } catch {
    return null;
  }
}

function getAllowedLegalDocumentUrls(): ReadonlyArray<string> {
  const override = resolveMarketingSiteOverride(process.env.EXPO_PUBLIC_MARKETING_SITE_URL);
  if (override !== null) {
    return [
      new URL("legal", override).toString(),
      new URL("privacy-policy", override).toString(),
      new URL("terms-of-service", override).toString(),
      new URL("security-policy", override).toString(),
    ];
  }
  const { urls } = getAppBranding();
  return [urls.legal, urls.privacyPolicy, urls.termsOfService, urls.securityPolicy].filter(
    (value): value is string => value !== null,
  );
}

export function getLegalUrl(): string | null {
  const override = resolveMarketingSiteOverride(process.env.EXPO_PUBLIC_MARKETING_SITE_URL);
  if (override !== null) {
    return new URL("legal", override).toString();
  }
  return getAppBranding().urls.legal;
}

export const LEGAL_URL: string | null = getLegalUrl();

function webDocumentIdentity(value: string): string | null {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;

    const pathname = url.pathname.replace(/\/+$/, "") || "/";
    return `${url.origin}${pathname}`;
  } catch {
    return null;
  }
}

export function isLegalDocumentUrl(value: string): boolean {
  const identity = webDocumentIdentity(value);
  if (identity === null) return false;
  return getAllowedLegalDocumentUrls().some((allowed) => webDocumentIdentity(allowed) === identity);
}
