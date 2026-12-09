// @effect-diagnostics nodeBuiltinImport:off cryptoRandomUUID:off extendsNativeError:off -- Standalone Overleaf HTTP client with injectable transport and typed protocol errors.
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";
import { HttpsProxyAgent } from "https-proxy-agent";
import { parse, type DefaultTreeAdapterMap } from "parse5";
import { getProxyForUrl } from "proxy-from-env";
import {
  systemClock,
  type CookieDelta,
  type Cookies,
  type OverleafClock,
  type OverleafHttpResponse,
  type OverleafHttpTransport,
  type ProjectLink,
} from "./types.ts";

export type { CookieDelta, Cookies, OverleafHttpResponse as Response };

export const OVERLEAF = "https://www.overleaf.com";
export const FILE_LIMIT = 50 * 1024 * 1024;
const PAGE_LIMIT = 8 * 1024 * 1024;

export class SignInError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SignInError";
  }
}

export class AccessError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AccessError";
  }
}

export class ConnectionError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ConnectionError";
  }
}

/** Thrown when a synchronous send-time authorization check rejects a remote mutation. */
export class MutationAbortedError extends Error {
  constructor() {
    super("Remote mutation aborted by send-time authorization check.");
    this.name = "MutationAbortedError";
  }
}

/** An entity that is no longer on Overleaf, unlike a project Papilot cannot open. */
export class NotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NotFoundError";
  }
}

/** A server's origin from user input: Overleaf's own site or a self-hosted one. */
export function serverOrigin(value: unknown) {
  if (value === undefined || value === null || value === "") return OVERLEAF;
  if (typeof value !== "string" || value.length > 2000) {
    throw new Error("Enter the address of the Overleaf server.");
  }
  let url: URL;
  try {
    url = new URL(
      /^[a-z][a-z\d+.-]*:\/\//i.test(value.trim()) ? value.trim() : `https://${value.trim()}`,
    );
  } catch {
    throw new Error("Enter the address of the Overleaf server.");
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw new Error("Enter the address of the Overleaf server.");
  }
  if (url.hostname === "overleaf.com" || url.hostname === "www.overleaf.com") return OVERLEAF;
  return url.origin;
}

export const sameSite = (origin: string, other: string) => {
  const a = new URL(origin);
  const b = new URL(other);
  if (
    a.protocol !== b.protocol &&
    !(a.protocol === "https:" && b.protocol === "wss:") &&
    !(a.protocol === "http:" && b.protocol === "ws:")
  ) {
    return false;
  }
  const host = a.hostname.replace(/^www\./, "");
  return b.hostname === a.hostname || b.hostname === host || b.hostname.endsWith(`.${host}`);
};

const PROJECT_ID = /^[a-f0-9]{24}$/i;

/** Parses a pasted Overleaf project URL, invitation link, token link, or bare ID. */
export function projectLink(value: unknown): ProjectLink {
  if (typeof value !== "string" || !value.trim() || value.length > 4000) {
    throw new Error("Paste the link of an Overleaf project.");
  }
  const text = value.trim();
  if (PROJECT_ID.test(text)) return { origin: OVERLEAF, overleafId: text.toLowerCase() };
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    throw new Error("Paste the link of an Overleaf project.");
  }
  const origin = serverOrigin(url.origin);
  const segments = url.pathname.split("/").filter(Boolean);
  if (segments[0]?.toLowerCase() === "project" && PROJECT_ID.test(segments[1] || "")) {
    const overleafId = segments[1]!.toLowerCase();
    if (segments[2] === "share") {
      if (!url.hash.slice(1)) {
        throw new Error(
          "This Overleaf sharing link is incomplete. Copy the full link, including the part after #.",
        );
      }
      return { origin, overleafId, invite: url.hash.slice(1) };
    }
    return { origin, overleafId };
  }
  if (segments[0] === "read" && /^[a-z]+$/.test(segments[1] || "") && segments.length === 2) {
    return { origin, token: `/read/${segments[1]}`, ...(url.hash ? { hash: url.hash } : {}) };
  }
  if (segments.length === 1 && /^\d+[a-z]+$/.test(segments[0]!)) {
    return { origin, token: `/${segments[0]}`, ...(url.hash ? { hash: url.hash } : {}) };
  }
  throw new Error(
    "Paste the link of an Overleaf project, such as one from its Share menu or the address bar.",
  );
}

export const cookieHeader = (cookies: Cookies) =>
  Object.entries(cookies)
    .map(([name, value]) => `${name}=${value}`)
    .join("; ");

/** Cookies from a Cookie header the author pasted, or from the sign-in window. */
export function parseCookies(header: string): Cookies {
  const cookies: Cookies = {};
  for (const part of header.split(/;\s*/)) {
    const at = part.indexOf("=");
    if (at > 0) {
      const name = part.slice(0, at).trim();
      const value = part.slice(at + 1).trim();
      if (/^[!#$%&'*+\-.^_`|~\w]+$/.test(name) && !/[\s;,]/.test(value)) {
        cookies[name] = value;
      }
    }
  }
  return cookies;
}

function cookieDelta(
  cookies: Cookies,
  headers: string[] | undefined,
  now: number,
): CookieDelta | null {
  const working: Cookies = { ...cookies };
  for (const line of headers || []) {
    const [pair = "", ...attributes] = line.split(";");
    const at = pair.indexOf("=");
    if (at <= 0) continue;
    const name = pair.slice(0, at).trim();
    const value = pair.slice(at + 1).trim();
    const expired = attributes.some((attribute) => {
      const [key = "", raw = ""] = attribute.split("=");
      const lower = key.trim().toLowerCase();
      return (
        (lower === "max-age" && Number(raw) <= 0) || (lower === "expires" && Date.parse(raw) < now)
      );
    });
    if (expired) {
      delete working[name];
    } else {
      working[name] = value;
    }
  }
  const set: Record<string, string> = {};
  const deleted: string[] = [];
  for (const [name, value] of Object.entries(working)) {
    if (cookies[name] !== value) set[name] = value;
  }
  for (const name of Object.keys(cookies)) {
    if (!(name in working)) deleted.push(name);
  }
  return Object.keys(set).length || deleted.length ? { set, deleted } : null;
}

/** The ol-* values Overleaf puts in a page's meta tags. */
export function pageMeta(html: string) {
  const values: Record<string, unknown> = {};
  const nodes: DefaultTreeAdapterMap["node"][] = [parse(html)];
  while (nodes.length) {
    const node = nodes.pop()!;
    if ("tagName" in node && node.tagName === "meta") {
      const attr = (name: string) => node.attrs.find((item) => item.name === name)?.value;
      const name = attr("name");
      if (name?.startsWith("ol-")) {
        const content = attr("content");
        const type = attr("data-type");
        try {
          values[name.slice(3)] =
            type === "json"
              ? JSON.parse(content ?? "null")
              : type === "boolean"
                ? content !== undefined
                : content;
        } catch {
          // Leave unreadable meta JSON out.
        }
      }
    }
    if ("childNodes" in node) nodes.push(...node.childNodes);
  }
  return values;
}

export { getProxyForUrl };

export const nodeHttpTransport: OverleafHttpTransport = {
  request(url, options) {
    return new Promise<OverleafHttpResponse>((resolve, reject) => {
      const request = (url.protocol === "https:" ? NodeHttps : NodeHttp).request(
        url,
        {
          method: options.method,
          headers: options.headers,
          ...(options.agent ? { agent: options.agent } : {}),
          ...(options.signal ? { signal: options.signal } : {}),
        },
        (response) => {
          try {
            options.onHeaders?.(response.headers);
          } catch (error) {
            reject(error);
            response.destroy();
            return;
          }
          const chunks: Buffer[] = [];
          let size = 0;
          response.on("data", (chunk: Buffer) => {
            if ((size += chunk.length) > options.limit) {
              reject(new Error("Overleaf sent more data than expected."));
              response.destroy();
              return;
            }
            chunks.push(chunk);
          });
          response.on("end", () =>
            resolve({
              status: response.statusCode ?? 0,
              headers: response.headers,
              data: Buffer.concat(chunks),
              location: response.headers.location,
            }),
          );
          response.on("error", reject);
          response.on("aborted", () =>
            reject(new ConnectionError("Could not reach Overleaf. Papilot keeps trying.")),
          );
        },
      );
      request.on("error", reject);
      // Treat a request silent for timeoutMs as a dead connection.
      request.setTimeout(options.timeoutMs, () =>
        request.destroy(new ConnectionError("Overleaf stopped responding. Papilot reconnects.")),
      );
      request.end(options.payload);
    });
  },
};

export interface OverleafHttpOptions {
  transport?: OverleafHttpTransport | undefined;
  clock?: OverleafClock | undefined;
  proxyForUrl?: ((url: string) => string) | undefined;
}

type Body =
  | string
  | Buffer
  | { json: unknown }
  | { form: Record<string, string>; file?: { field: string; name: string; data: Buffer } };

export class OverleafHttp {
  readonly origin: string;
  readonly cookies: Cookies;
  private readonly saved: (delta?: CookieDelta) => void;
  private readonly signal: AbortSignal | undefined;
  private readonly transport: OverleafHttpTransport;
  private readonly clock: OverleafClock;
  private readonly proxyForUrl: (url: string) => string;
  private csrf: string | null = null;

  constructor(
    origin: string,
    cookies: Cookies,
    saved: (delta?: CookieDelta) => void = () => {},
    signal?: AbortSignal,
    options: OverleafHttpOptions = {},
  ) {
    this.origin = origin;
    this.cookies = cookies;
    this.saved = saved;
    this.signal = signal;
    this.transport = options.transport ?? nodeHttpTransport;
    this.clock = options.clock ?? systemClock;
    this.proxyForUrl = options.proxyForUrl ?? ((url) => getProxyForUrl(url));
  }

  /** The agent for a request: the host's HTTPS proxy, if it has one. */
  agent(url: URL) {
    const proxy =
      url.protocol === "https:" || url.protocol === "wss:"
        ? this.proxyForUrl(url.href.replace(/^wss:/, "https:"))
        : "";
    return proxy && /^https?:\/\//i.test(proxy) ? new HttpsProxyAgent(proxy) : undefined;
  }

  absorb(headers: string[] | undefined) {
    const delta = cookieDelta(this.cookies, headers, this.clock.now());
    if (!delta) return;
    this.saved(delta);
    // Mutate the live jar only after persistence succeeds so a failed save retries next time.
    for (const name of delta.deleted) delete this.cookies[name];
    Object.assign(this.cookies, delta.set);
  }

  async request(
    path: string,
    options: {
      method?: "GET" | "POST" | "DELETE" | undefined;
      body?: Body | undefined;
      accept?: string | undefined;
      limit?: number | undefined;
      headers?: Record<string, string> | undefined;
      signal?: AbortSignal | undefined;
      authorize?: (() => boolean) | undefined;
    } = {},
  ): Promise<OverleafHttpResponse> {
    const url = new URL(path, this.origin);
    if (!sameSite(this.origin, url.href)) {
      throw new Error("Overleaf requests stay on the Overleaf server.");
    }
    const headers: Record<string, string> = {
      "User-Agent": "Papilot",
      Accept: options.accept ?? "application/json",
      ...options.headers,
    };
    const cookie = cookieHeader(this.cookies);
    if (cookie) headers.Cookie = cookie;
    let payload: Buffer | undefined;
    const body = options.body;
    if (typeof body === "string" || Buffer.isBuffer(body)) {
      payload = Buffer.from(body);
    } else if (body && "json" in body) {
      payload = Buffer.from(JSON.stringify(body.json));
      headers["Content-Type"] = "application/json";
    } else if (body && "form" in body) {
      const boundary = `----Papilot${NodeCrypto.randomUUID().replace(/-/g, "")}`;
      const parts: Buffer[] = [];
      for (const [name, value] of Object.entries(body.form)) {
        parts.push(
          Buffer.from(
            `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
          ),
        );
      }
      if (body.file) {
        parts.push(
          Buffer.from(
            `--${boundary}\r\nContent-Disposition: form-data; name="${body.file.field}"; filename="${encodeURIComponent(body.file.name)}"\r\nContent-Type: application/octet-stream\r\n\r\n`,
          ),
          body.file.data,
          Buffer.from("\r\n"),
        );
      }
      parts.push(Buffer.from(`--${boundary}--\r\n`));
      payload = Buffer.concat(parts);
      headers["Content-Type"] = `multipart/form-data; boundary=${boundary}`;
    }
    if (payload) headers["Content-Length"] = String(payload.length);
    const limit = options.limit ?? PAGE_LIMIT;
    const agent = this.agent(url);
    const signal = options.signal ?? this.signal;
    if (signal?.aborted) throw new ConnectionError("The connection to Overleaf closed.");
    if (options.authorize && !options.authorize()) throw new MutationAbortedError();
    try {
      let absorbed = false;
      const response = await this.transport.request(url, {
        method: options.method ?? "GET",
        headers,
        payload,
        limit,
        timeoutMs: 60_000,
        signal,
        agent,
        onHeaders: (responseHeaders) => {
          absorbed = true;
          this.absorb(responseHeaders["set-cookie"]);
        },
      });
      if (!absorbed) this.absorb(response.headers["set-cookie"]);
      return response;
    } catch (error) {
      if (error instanceof ConnectionError) throw error;
      if (error instanceof Error && error.name === "AbortError") {
        throw new ConnectionError("The connection to Overleaf closed.");
      }
      throw error instanceof Error && error.message === "Overleaf sent more data than expected."
        ? error
        : new ConnectionError("Could not reach Overleaf. Papilot keeps trying.", { cause: error });
    } finally {
      agent?.destroy();
    }
  }

  private checked(response: OverleafHttpResponse, entity = false) {
    if (response.status >= 300 && response.status < 400) {
      const target = new URL(response.location || "/", this.origin);
      if (/\/login\/?$/.test(target.pathname)) throw new SignInError("Sign in to Overleaf again.");
      if (/\/restricted\/?$/.test(target.pathname)) {
        throw new AccessError("This Overleaf account cannot open the project.");
      }
      throw new ConnectionError("Overleaf answered unexpectedly. Papilot keeps trying.");
    }
    if (response.status === 401) throw new SignInError("Sign in to Overleaf again.");
    if (response.status === 404 && entity) {
      throw new NotFoundError("This file is no longer on Overleaf.");
    }
    if (response.status === 403 || response.status === 404) {
      throw new AccessError("This Overleaf account cannot open the project.");
    }
    if (response.status === 429) {
      throw new ConnectionError("Overleaf asked Papilot to slow down. It tries again shortly.");
    }
    // Single-file 500s stay file-scoped; gateway 5xx errors trigger reconnect.
    if (entity && response.status === 500) {
      throw Object.assign(new Error("Overleaf refused the change."), { statusCode: 500 });
    }
    if (response.status >= 500 || response.status === 0) {
      throw new ConnectionError("Could not reach Overleaf. Papilot keeps trying.");
    }
    return response;
  }

  async page(path: string) {
    const response = this.checked(await this.request(path, { accept: "text/html" }));
    if (response.status !== 200) {
      throw new AccessError("This Overleaf account cannot open the project.");
    }
    const meta = pageMeta(response.data.toString("utf8"));
    if (typeof meta.csrfToken === "string") this.csrf = meta.csrfToken;
    return meta;
  }

  /** The signed-in account, from the project list page. */
  async account() {
    const meta = await this.page("/project");
    const userId =
      typeof meta.user_id === "string"
        ? meta.user_id
        : (meta.user as { id?: string } | undefined)?.id;
    if (!userId) throw new SignInError("Sign in to Overleaf again.");
    return {
      userId,
      email:
        typeof meta.usersEmail === "string"
          ? meta.usersEmail
          : (meta.user as { email?: string } | undefined)?.email || "",
    };
  }

  private async token() {
    if (!this.csrf) await this.page("/project");
    return this.csrf!;
  }

  async json<T>(
    path: string,
    options: {
      method?: "GET" | "POST" | "DELETE" | undefined;
      body?: Body | undefined;
      limit?: number | undefined;
      entity?: boolean | undefined;
      authorize?: (() => boolean) | undefined;
    } = {},
  ): Promise<T> {
    const send = async () => {
      const headers =
        options.method && options.method !== "GET"
          ? { "X-Csrf-Token": await this.token(), "X-Requested-With": "XMLHttpRequest" }
          : undefined;
      // Synchronously authorize after token acquisition on every send attempt (including CSRF retries).
      if (options.authorize && !options.authorize()) throw new MutationAbortedError();
      return this.request(path, {
        ...options,
        headers,
      });
    };
    let response = await send();
    // Retry once on an expired CSRF token.
    if (
      response.status === 403 &&
      options.method &&
      options.method !== "GET" &&
      /csrf/i.test(response.data.toString("utf8"))
    ) {
      this.csrf = null;
      response = await send();
    }
    if (response.status === 422 || response.status === 400) {
      let detail = "";
      try {
        detail = String(
          (JSON.parse(response.data.toString("utf8")) as { error?: string; message?: string })
            .error || "",
        );
      } catch {
        // Non-JSON error body falls back to generic message.
      }
      throw Object.assign(
        new Error(
          detail === "duplicate_file_name"
            ? "A file with this name already exists on Overleaf."
            : detail === "project_has_too_many_files"
              ? "The Overleaf project has too many files."
              : detail === "invalid_filename"
                ? "Overleaf does not accept this file name."
                : "Overleaf refused the change.",
        ),
        { code: detail || "refused", statusCode: 422 },
      );
    }
    this.checked(response, options.entity);
    if (response.status >= 400) {
      throw Object.assign(new Error("Overleaf refused the change."), {
        statusCode: response.status,
      });
    }
    const text = response.data.toString("utf8");
    try {
      return (text ? JSON.parse(text) : {}) as T;
    } catch {
      throw Object.assign(new Error("Overleaf refused the change."), { statusCode: 502 });
    }
  }

  async download(path: string) {
    const response = this.checked(
      await this.request(path, { accept: "*/*", limit: FILE_LIMIT }),
      true,
    );
    if (response.status !== 200) throw new NotFoundError("This file is no longer on Overleaf.");
    return response.data;
  }
}
