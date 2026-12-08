// @effect-diagnostics nodeBuiltinImport:off -- Uses node:net for IPv4/IPv6 validation in the SSRF guard.
import * as NodeNet from "node:net";
import type { Clock, DnsLookup, PinnedFetch, ResolvedAddress } from "./deps.ts";

export const MAX_REDIRECTS = 20;

function normalizeIp(address: string): string {
  const trimmed = address
    .trim()
    .replace(/^\[|\]$/g, "")
    .toLowerCase();
  if (NodeNet.isIPv6(trimmed)) {
    try {
      return new URL(`http://[${trimmed}]/`).hostname.slice(1, -1).toLowerCase();
    } catch {
      return trimmed;
    }
  }
  return trimmed;
}

/** Whether an IP address is on the public internet: not loopback, local network, or reserved. */
export function publicAddress(address: string): boolean {
  const host = normalizeIp(address);
  if (NodeNet.isIPv4(host)) {
    const [a = 0, b = 0] = host.split(".").map(Number);
    return !(
      a === 0 ||
      a === 10 ||
      a === 127 ||
      a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168)
    );
  }
  // Reject IPv6 loopback, link/site-local, IPv4-mapped/embedded, and NAT64 prefixes.
  if (NodeNet.isIPv6(host)) {
    return !(
      host.startsWith("::") ||
      /^f[cd]/.test(host) ||
      /^fe[89ab]/.test(host) ||
      host.startsWith("64:ff9b:")
    );
  }
  return false;
}

/** Whether a URL targets a public http(s) host, before DNS resolution. */
export function publicUrl(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return false;
  const host = url.hostname
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "")
    .toLowerCase();
  if (NodeNet.isIP(host)) return publicAddress(host);
  return host.includes(".") && !/\.(?:localhost|local|internal|home|lan)$/.test(host);
}

export type GuardedFetchResult =
  | { readonly ok: true; readonly response: Response; readonly url: string }
  | { readonly ok: false; readonly reason: "blocked" | "unavailable" };

export interface GuardedFetchOptions {
  readonly url: string;
  readonly fetch: PinnedFetch;
  readonly lookup: DnsLookup;
  readonly clock: Clock;
  readonly headers: (context: {
    readonly url: string;
    readonly host: string;
    readonly origin: string;
  }) => Record<string, string>;
  readonly signal: AbortSignal;
  readonly maxRedirects?: number | undefined;
  readonly isBackingOff?: ((url: string) => boolean) | undefined;
  readonly pace?: ((host: string) => Promise<void>) | undefined;
  readonly onBeforeFetch?: (() => void) | undefined;
  readonly onResponse?:
    | ((context: { readonly host: string; readonly response: Response }) => void)
    | undefined;
}

/**
 * Fetch an http(s) URL while enforcing public-address validation and DNS pinning
 * on the initial request and every redirect hop.
 */
export async function guardedFetch(options: GuardedFetchOptions): Promise<GuardedFetchResult> {
  const maxRedirects = options.maxRedirects ?? MAX_REDIRECTS;
  let url = options.url;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    if (!publicUrl(url)) return { ok: false, reason: "blocked" };
    const parsed = new URL(url);
    const host = parsed.hostname;
    const origin = parsed.origin;
    if (options.isBackingOff?.(url)) return { ok: false, reason: "unavailable" };

    const rawHost = host.replace(/^\[|\]$/g, "");
    let pinnedAddresses: ResolvedAddress[];
    const ipKind = NodeNet.isIP(rawHost);
    if (ipKind) {
      if (!publicAddress(rawHost)) return { ok: false, reason: "blocked" };
      pinnedAddresses = [{ address: rawHost, family: ipKind === 6 ? 6 : 4 }];
    } else {
      let addresses: ReadonlyArray<ResolvedAddress>;
      try {
        addresses = await options.lookup(host);
      } catch {
        return { ok: false, reason: "unavailable" };
      }
      if (!addresses.length || !addresses.every((item) => publicAddress(item.address))) {
        return { ok: false, reason: "blocked" };
      }
      pinnedAddresses = addresses.map((item) => ({
        address: item.address,
        family: item.family ?? (NodeNet.isIPv6(item.address) ? 6 : 4),
      }));
    }

    if (options.pace) await options.pace(host);
    options.onBeforeFetch?.();

    let response: Response;
    try {
      response = await options.fetch(url, {
        headers: options.headers({ url, host, origin }),
        redirect: "manual",
        signal: options.signal,
        pinnedAddresses,
      });
    } catch {
      return { ok: false, reason: "unavailable" };
    }

    options.onResponse?.({ host, response });

    const location =
      response.status >= 300 && response.status < 400 ? response.headers.get("location") : null;
    if (location) {
      await response.body?.cancel().catch(() => {});
      try {
        url = new URL(location, url).href;
      } catch {
        return { ok: false, reason: "blocked" };
      }
      continue;
    }

    return { ok: true, response, url };
  }
  return { ok: false, reason: "blocked" };
}
