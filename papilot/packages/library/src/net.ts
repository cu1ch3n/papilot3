// @effect-diagnostics nodeBuiltinImport:off -- Uses node:net for IPv4/IPv6 validation in the SSRF guard.
import * as NodeNet from "node:net";
import type { Clock, DnsLookup, PinnedFetch, ResolvedAddress } from "./deps.ts";

export const MAX_REDIRECTS = 20;

interface CidrV4 {
  readonly network: number;
  readonly mask: number;
}

interface CidrV6 {
  readonly network: bigint;
  readonly mask: bigint;
}

function parseIpv4(address: string): number | null {
  if (!NodeNet.isIPv4(address)) return null;
  const parts = address.split(".").map(Number);
  if (parts.length !== 4) return null;
  const [a = 0, b = 0, c = 0, d = 0] = parts;
  return (((a << 24) >>> 0) | (b << 16) | (c << 8) | d) >>> 0;
}

function cidrV4(cidr: string): CidrV4 {
  const [ip = "", bitsRaw = "32"] = cidr.split("/");
  const bits = Number(bitsRaw);
  const parsed = parseIpv4(ip) ?? 0;
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return { network: (parsed & mask) >>> 0, mask };
}

function parseIpv6(address: string): bigint | null {
  // Zone-indexed addresses (%eth0, %lo0) are always non-global link/interface scope.
  if (address.includes("%")) return null;
  if (!NodeNet.isIPv6(address)) return null;
  let normalized = address.toLowerCase();
  const lastColon = normalized.lastIndexOf(":");
  if (normalized.includes(".") && lastColon >= 0) {
    const v4 = parseIpv4(normalized.slice(lastColon + 1));
    if (v4 === null) return null;
    const hi = ((v4 >>> 16) & 0xffff).toString(16);
    const lo = (v4 & 0xffff).toString(16);
    normalized = `${normalized.slice(0, lastColon)}:${hi}:${lo}`;
  }
  const halves = normalized.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":").filter(Boolean) : [];
  const right = halves[1] ? halves[1].split(":").filter(Boolean) : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const groups = [...left, ...Array.from({ length: missing }, () => "0"), ...right];
  if (groups.length !== 8) return null;
  let value = 0n;
  for (const group of groups) {
    const word = Number.parseInt(group, 16);
    if (!Number.isInteger(word) || word < 0 || word > 0xffff) return null;
    value = (value << 16n) | BigInt(word);
  }
  return value;
}

function cidrV6(cidr: string): CidrV6 {
  const [ip = "", bitsRaw = "128"] = cidr.split("/");
  const bits = Number(bitsRaw);
  const parsed = parseIpv6(ip) ?? 0n;
  const mask = bits === 0 ? 0n : ((1n << 128n) - 1n) ^ ((1n << BigInt(128 - bits)) - 1n);
  return { network: parsed & mask, mask };
}

// IANA IPv4 Special-Purpose Address Registry non-global ranges (RFC 6890 / RFC 8190).
const GLOBAL_EXCEPTIONS_V4: ReadonlyArray<CidrV4> = [
  "192.0.0.9/32", // Port Control Protocol Anycast (RFC 7723)
  "192.0.0.10/32", // Traversal Using Relays around NAT Anycast (RFC 8155)
].map(cidrV4);

const NON_GLOBAL_V4: ReadonlyArray<CidrV4> = [
  "0.0.0.0/8", // "This host on this network"
  "10.0.0.0/8", // Private-Use (RFC 1918)
  "100.64.0.0/10", // Shared Address Space / CGNAT (RFC 6598)
  "127.0.0.0/8", // Loopback
  "169.254.0.0/16", // Link-Local / Cloud Metadata
  "172.16.0.0/12", // Private-Use (RFC 1918)
  "192.0.0.0/24", // IETF Protocol Assignments (exceptions above)
  "192.0.2.0/24", // Documentation (TEST-NET-1)
  "192.88.99.0/24", // Deprecated 6to4 Relay Anycast
  "192.168.0.0/16", // Private-Use (RFC 1918)
  "198.18.0.0/15", // Benchmarking (RFC 2544)
  "198.51.100.0/24", // Documentation (TEST-NET-2)
  "203.0.113.0/24", // Documentation (TEST-NET-3)
  "224.0.0.0/4", // Multicast
  "240.0.0.0/4", // Reserved for Future Use + Broadcast (255.255.255.255/32)
].map(cidrV4);

// IANA IPv6 Special-Purpose & non-global ranges (RFC 4291 / RFC 6890 / RFC 8190 / RFC 9637 / RFC 9665).
const GLOBAL_UNICAST_V6 = cidrV6("2000::/3");
const GLOBAL_EXCEPTIONS_V6: ReadonlyArray<CidrV6> = [
  "2001:1::1/128", // Port Control Protocol Anycast (RFC 7723)
  "2001:1::2/128", // Traversal Using Relays around NAT Anycast (RFC 8155)
  "2001:1::3/128", // DNS-SD Service Registration Protocol Anycast (RFC 9665)
  "2001:3::/32", // AMT (RFC 7450)
  "2001:4:112::/48", // AS112-v6 (RFC 7535)
  "2001:20::/28", // ORCHIDv2 (RFC 7343)
  "2001:30::/28", // Drone Remote ID Protocol Entity Tags (RFC 9374)
].map(cidrV6);

const NON_GLOBAL_V6: ReadonlyArray<CidrV6> = [
  "::/128", // Unspecified
  "::1/128", // Loopback
  "::/96", // Deprecated IPv4-compatible
  "::ffff:0:0/96", // IPv4-mapped
  "::ffff:0:0:0/96", // IPv4-translated
  "64:ff9b::/96", // IPv4/IPv6 Translation (RFC 6052)
  "64:ff9b:1::/48", // Local-Use IPv4/IPv6 Translation (RFC 8215)
  "100::/64", // Discard-Only (RFC 6666)
  "2001::/23", // IETF Protocol Assignments (covers Teredo, Benchmarking, ORCHID, reserved; exceptions above)
  "2001:db8::/32", // Documentation (RFC 3849)
  "2002::/16", // 6to4 (embeds IPv4)
  "3fff::/20", // Documentation (RFC 9637)
  "5f00::/16", // Segment Routing (SRv6)
  "fc00::/7", // Unique-Local (ULA)
  "fe80::/10", // Link-Local Unicast
  "fec0::/10", // Deprecated Site-Local
  "ff00::/8", // Multicast
].map(cidrV6);

/** Whether an IP address is globally routable on the public internet. */
export function publicAddress(address: string): boolean {
  const host = address
    .trim()
    .replace(/^\[|\]$/g, "")
    .toLowerCase();
  const v4 = parseIpv4(host);
  if (v4 !== null) {
    if (GLOBAL_EXCEPTIONS_V4.some((range) => (v4 & range.mask) >>> 0 === range.network)) {
      return true;
    }
    return !NON_GLOBAL_V4.some((range) => (v4 & range.mask) >>> 0 === range.network);
  }
  const v6 = parseIpv6(host);
  if (v6 !== null) {
    if (GLOBAL_EXCEPTIONS_V6.some((range) => (v6 & range.mask) === range.network)) {
      return true;
    }
    if ((v6 & GLOBAL_UNICAST_V6.mask) !== GLOBAL_UNICAST_V6.network) return false;
    return !NON_GLOBAL_V6.some((range) => (v6 & range.mask) === range.network);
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
