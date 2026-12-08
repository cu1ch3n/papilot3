// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalTimers:off cryptoRandomUUID:off -- Default Node.js runtime adapters for the dependency-injected library.
import * as NodeCrypto from "node:crypto";
import * as NodeDns from "node:dns";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeStream from "node:stream";
import * as NodeStreamPromises from "node:stream/promises";
import * as NodeZlib from "node:zlib";
import {
  asPinnedFetch,
  type Clock,
  type DnsLookup,
  type FetchLike,
  type FileHashRecord,
  type FileSystem,
  type JsonStore,
  type LibraryStore,
  type Logger,
  type MissRecord,
  type PinnedFetch,
  type PinnedRequestInit,
  type ResolvedAddress,
  type StoredPdfRecord,
} from "./deps.ts";

export const noopLogger: Logger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
};

const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

function normalizeHeaders(headersInit: RequestInit["headers"]): Record<string, string> {
  const result: Record<string, string> = {};
  if (!headersInit) return result;
  if (headersInit instanceof Headers) {
    headersInit.forEach((value, key) => {
      result[key] = value;
    });
    return result;
  }
  if (Array.isArray(headersInit)) {
    for (const [key, value] of headersInit) result[key] = value;
    return result;
  }
  for (const [key, value] of Object.entries(headersInit)) {
    if (value !== undefined) result[key] = value;
  }
  return result;
}

function createPinnedLookup(pinned: ReadonlyArray<ResolvedAddress>) {
  const entries: NodeDns.LookupAddress[] = pinned.map((item) => ({
    address: item.address,
    family: item.family ?? (NodeNet.isIPv6(item.address) ? 6 : 4),
  }));
  return (
    _hostname: string,
    options: NodeDns.LookupOptions,
    callback: (
      err: NodeJS.ErrnoException | null,
      address: string | NodeDns.LookupAddress[],
      family?: number,
    ) => void,
  ) => {
    if (options.all) {
      callback(null, entries);
      return;
    }
    const preferred =
      options.family === 4 || options.family === 6
        ? (entries.find((item) => item.family === options.family) ?? entries[0])
        : entries[0];
    if (!preferred) {
      callback(
        Object.assign(new Error("No validated address available"), { code: "ENOTFOUND" }),
        "",
      );
      return;
    }
    callback(null, preferred.address, preferred.family);
  };
}

function isZlibHeader(buf: Buffer): boolean {
  if (buf.length < 2) return false;
  const cmf = buf[0]!;
  const flg = buf[1]!;
  return (cmf & 0x0f) === 8 && cmf >>> 4 <= 7 && ((cmf << 8) | flg) % 31 === 0;
}

function writeWithBackpressure(
  decoder: NodeZlib.Inflate | NodeZlib.InflateRaw,
  data: Buffer,
  callback: (error?: Error | null) => void,
): void {
  if (decoder.write(data)) {
    callback();
    return;
  }
  const cleanup = () => {
    decoder.off("drain", onDrain);
    decoder.off("close", onClose);
    decoder.off("error", onError);
  };
  const onDrain = () => {
    cleanup();
    callback();
  };
  const onClose = () => {
    cleanup();
    callback();
  };
  const onError = (error: Error) => {
    cleanup();
    callback(error);
  };
  decoder.once("drain", onDrain);
  decoder.once("close", onClose);
  decoder.once("error", onError);
}

// HTTP Content-Encoding: deflate may be zlib-wrapped (RFC 1950) or raw deflate (RFC 1951).
export function createAutoDeflateDecoder(options?: {
  readonly highWaterMark?: number;
}): NodeStream.Duplex {
  const highWaterMark = options?.highWaterMark ?? 16 * 1024;
  let inner: NodeZlib.Inflate | NodeZlib.InflateRaw | null = null;
  let pending: Buffer = Buffer.alloc(0);
  let innerEnded = false;

  const attach = (first: Buffer): NodeZlib.Inflate | NodeZlib.InflateRaw => {
    const decoder = isZlibHeader(first)
      ? NodeZlib.createInflate({ chunkSize: highWaterMark })
      : NodeZlib.createInflateRaw({ chunkSize: highWaterMark });
    decoder.on("data", (chunk: Buffer) => {
      if (!duplex.push(chunk)) {
        decoder.pause();
      }
    });
    decoder.on("end", () => {
      innerEnded = true;
      duplex.push(null);
    });
    decoder.on("error", (error: Error) => {
      duplex.destroy(error);
    });
    return decoder;
  };

  const duplex = new NodeStream.Duplex({
    readableHighWaterMark: highWaterMark,
    writableHighWaterMark: highWaterMark,
    read() {
      if (inner && !innerEnded) inner.resume();
    },
    write(chunk, _encoding, callback) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
      if (!inner) {
        pending = pending.length ? Buffer.concat([pending, buf]) : buf;
        if (pending.length < 2) {
          callback();
          return;
        }
        const initial = pending;
        pending = Buffer.alloc(0);
        inner = attach(initial);
        writeWithBackpressure(inner, initial, callback);
        return;
      }
      writeWithBackpressure(inner, buf, callback);
    },
    final(callback) {
      if (!inner) {
        if (pending.length === 0) {
          this.push(null);
          callback();
          return;
        }
        const initial = pending;
        pending = Buffer.alloc(0);
        inner = attach(initial);
        inner.end(initial);
        callback();
        return;
      }
      inner.end();
      callback();
    },
    destroy(error, callback) {
      inner?.destroy();
      callback(error);
    },
  });

  return duplex;
}

function decodeBodyStream(res: NodeHttp.IncomingMessage, headers: Headers): NodeStream.Readable {
  const rawEncoding = headers.get("content-encoding");
  if (!rawEncoding) return res;
  const encodings = rawEncoding
    .split(",")
    .map((part) => part.trim().toLowerCase())
    .filter((part) => part.length > 0 && part !== "identity");
  if (!encodings.length) return res;
  const decoders: NodeStream.Duplex[] = [];
  for (const encoding of encodings.reverse()) {
    if (encoding === "gzip" || encoding === "x-gzip") {
      decoders.push(NodeZlib.createGunzip());
    } else if (encoding === "deflate") {
      decoders.push(createAutoDeflateDecoder());
    } else if (encoding === "br") {
      decoders.push(NodeZlib.createBrotliDecompress());
    } else if (encoding === "zstd" && typeof NodeZlib.createZstdDecompress === "function") {
      decoders.push(NodeZlib.createZstdDecompress());
    } else {
      // Leave unrecognized encodings untouched rather than corrupting the stream.
      return res;
    }
  }
  headers.delete("content-encoding");
  headers.delete("content-length");
  const last = decoders[decoders.length - 1];
  if (!last) return res;
  NodeStream.pipeline([res, ...decoders], (error) => {
    if (error && !last.destroyed) last.destroy(error);
  });
  return last;
}

/**
 * Node HTTP(S) transport that binds each TCP socket directly to `init.pinnedAddresses`
 * with `agent: false` (no shared keep-alive pool reuse across pin sets) while preserving
 * Host headers, TLS SNI/certificate verification, and content-encoding decompression.
 */
export function createPinnedNodeFetch(): PinnedFetch {
  return asPinnedFetch((urlString: string, init: PinnedRequestInit): Promise<Response> => {
    const pinned = init?.pinnedAddresses;
    if (!pinned?.length) {
      return Promise.reject(new TypeError("Pinned addresses are required for pinned transport."));
    }
    return new Promise<Response>((resolve, reject) => {
      let parsed: URL;
      try {
        parsed = new URL(urlString);
      } catch (error) {
        reject(error);
        return;
      }
      const isHttps = parsed.protocol === "https:";
      if (!isHttps && parsed.protocol !== "http:") {
        reject(new TypeError(`Unsupported protocol: ${parsed.protocol}`));
        return;
      }
      const rawHost = parsed.hostname.replace(/^\[|\]$/g, "");
      const headers = normalizeHeaders(init.headers);
      if (!Object.keys(headers).some((key) => key.toLowerCase() === "host")) {
        headers.Host = parsed.host;
      }
      if (!Object.keys(headers).some((key) => key.toLowerCase() === "accept-encoding")) {
        headers["Accept-Encoding"] = "gzip, deflate, br";
      }
      const lookup = createPinnedLookup(pinned);
      const requestOptions: NodeHttp.RequestOptions = {
        protocol: parsed.protocol,
        hostname: rawHost,
        port: parsed.port || undefined,
        path: `${parsed.pathname}${parsed.search}`,
        method: init.method ?? "GET",
        headers,
        lookup,
        // Disable shared keep-alive pooling so same-origin requests with different pins never share a socket.
        agent: false,
        ...(init.signal ? { signal: init.signal } : {}),
      };

      let settled = false;
      const onResponse = (res: NodeHttp.IncomingMessage) => {
        if (settled) return;
        settled = true;
        try {
          const responseHeaders = new Headers();
          for (let i = 0; i + 1 < res.rawHeaders.length; i += 2) {
            const name = res.rawHeaders[i];
            const value = res.rawHeaders[i + 1];
            if (name !== undefined && value !== undefined) responseHeaders.append(name, value);
          }
          const status = res.statusCode ?? 500;
          const isNullBody =
            NULL_BODY_STATUSES.has(status) || (init.method ?? "GET").toUpperCase() === "HEAD";
          const readable = isNullBody ? null : decodeBodyStream(res, responseHeaders);
          const body = readable
            ? (NodeStream.Readable.toWeb(readable) as ReadableStream<Uint8Array>)
            : null;
          if (body === null) res.resume();
          const response = new Response(body, {
            status,
            statusText: res.statusMessage ?? "",
            headers: responseHeaders,
          });
          resolve(response);
        } catch (error) {
          res.destroy();
          reject(error);
        }
      };

      const req = isHttps
        ? NodeHttps.request(
            {
              ...requestOptions,
              ...(NodeNet.isIP(rawHost) ? {} : { servername: rawHost }),
            },
            onResponse,
          )
        : NodeHttp.request(requestOptions, onResponse);

      req.on("error", (error) => {
        if (settled) return;
        settled = true;
        reject(error);
      });

      req.end();
    });
  });
}

export const nodeFetch: FetchLike = createPinnedNodeFetch();

export const nodeDnsLookup: DnsLookup = (host) =>
  NodeDns.promises.lookup(host, { all: true, verbatim: true }).then((results) =>
    results.map((item) => ({
      address: item.address,
      family: item.family === 6 ? 6 : 4,
    })),
  );

export function nodePlatform(): NodeJS.Platform {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Default Node adapter supplies host platform when caller does not inject one.
  return NodeOS.platform();
}

export function nodeProcessEnv(): Readonly<Record<string, string | undefined>> {
  return process.env;
}

export function nodeClock(): Clock {
  return {
    now: () => Date.now(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    yieldImmediate: () => new Promise((resolve) => setImmediate(resolve)),
  };
}

export interface NodeFileSystemOptions {
  readonly noFollowStrategy?: "auto" | "lstat-fallback" | undefined;
  readonly onAfterLstat?: ((filePath: string) => void) | undefined;
}

function openRegularNoFollow(
  filePath: string,
  options?: NodeFileSystemOptions,
): { readonly fd: number; readonly stat: { size: number; mtimeMs: number } } | null {
  const strategy = options?.noFollowStrategy ?? "auto";
  const hasNoFollow =
    strategy !== "lstat-fallback" &&
    typeof NodeFS.constants.O_NOFOLLOW === "number" &&
    NodeFS.constants.O_NOFOLLOW !== 0;
  const nonBlock =
    typeof NodeFS.constants.O_NONBLOCK === "number" ? NodeFS.constants.O_NONBLOCK : 0;
  let fd: number | undefined;
  try {
    if (hasNoFollow) {
      // O_NONBLOCK prevents blocking indefinitely on a FIFO before fstat rejects non-regular files.
      fd = NodeFS.openSync(
        filePath,
        NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW | nonBlock,
      );
      const stat = NodeFS.fstatSync(fd);
      if (!stat.isFile()) {
        NodeFS.closeSync(fd);
        return null;
      }
      return { fd, stat: { size: stat.size, mtimeMs: stat.mtimeMs } };
    }
    // Fallback when O_NOFOLLOW is unsupported: lstat -> open(O_NONBLOCK) -> fstat verifying dev/ino.
    const lstat = NodeFS.lstatSync(filePath, { bigint: true });
    if (!lstat.isFile() || lstat.isSymbolicLink()) return null;
    options?.onAfterLstat?.(filePath);
    fd = NodeFS.openSync(filePath, NodeFS.constants.O_RDONLY | nonBlock);
    const fstat = NodeFS.fstatSync(fd, { bigint: true });
    if (!fstat.isFile() || fstat.dev !== lstat.dev || fstat.ino !== lstat.ino) {
      NodeFS.closeSync(fd);
      return null;
    }
    return {
      fd,
      stat: { size: Number(fstat.size), mtimeMs: Number(fstat.mtimeNs) / 1e6 },
    };
  } catch {
    if (fd !== undefined) {
      try {
        NodeFS.closeSync(fd);
      } catch {
        // Ignore cleanup errors.
      }
    }
    return null;
  }
}

export function nodeFileSystem(options?: NodeFileSystemOptions): FileSystem {
  return {
    existsSync: (filePath) => NodeFS.existsSync(filePath),
    statSync: (filePath) => {
      const stat = NodeFS.statSync(filePath);
      return { size: stat.size, mtimeMs: stat.mtimeMs, isFile: stat.isFile() };
    },
    stat: async (filePath) => {
      const stat = await NodeFS.promises.stat(filePath);
      return { size: stat.size, mtimeMs: stat.mtimeMs, isFile: stat.isFile() };
    },
    realpathSync: (filePath) => NodeFS.realpathSync(filePath),
    readNoFollowSync: (filePath) => {
      const opened = openRegularNoFollow(filePath, options);
      if (!opened) return null;
      try {
        return {
          content: NodeFS.readFileSync(opened.fd, "utf8"),
          stat: { size: opened.stat.size, mtimeMs: opened.stat.mtimeMs, isFile: true },
        };
      } catch {
        return null;
      } finally {
        NodeFS.closeSync(opened.fd);
      }
    },
    statNoFollowSync: (filePath) => {
      const opened = openRegularNoFollow(filePath, options);
      if (!opened) return null;
      NodeFS.closeSync(opened.fd);
      return { size: opened.stat.size, mtimeMs: opened.stat.mtimeMs, isFile: true };
    },
    readFileSync: (filePath, encoding) => NodeFS.readFileSync(filePath, encoding),
    readFile: (filePath, encoding) => NodeFS.promises.readFile(filePath, encoding),
    readdirSync: (dirPath) =>
      NodeFS.readdirSync(dirPath, { withFileTypes: true }).map((entry) => ({
        name: entry.name,
        isDirectory: entry.isDirectory(),
      })),
    mkdirSync: (dirPath, options) => {
      NodeFS.mkdirSync(dirPath, options);
    },
    writeFileSync: (filePath, data, options) => {
      NodeFS.writeFileSync(filePath, data, options);
    },
    writeFile: (filePath, data) => NodeFS.promises.writeFile(filePath, data),
    renameSync: (oldPath, newPath) => {
      NodeFS.renameSync(oldPath, newPath);
    },
    rename: (oldPath, newPath) => NodeFS.promises.rename(oldPath, newPath),
    rmSync: (filePath, options) => {
      NodeFS.rmSync(filePath, options);
    },
    rm: (filePath, options) => NodeFS.promises.rm(filePath, options),
    readStream: (filePath) => NodeFS.createReadStream(filePath) as AsyncIterable<Uint8Array>,
    writeStream: async (filePath, chunks) => {
      await NodeStreamPromises.pipeline(
        NodeStream.Readable.from(chunks),
        NodeFS.createWriteStream(filePath),
      );
    },
    homedir: () => NodeOS.homedir(),
    randomId: () => NodeCrypto.randomUUID(),
  };
}

export class FileJsonStore<T> implements JsonStore<T> {
  private readonly file: string;
  private readonly fs: FileSystem;
  private readonly mode: number | undefined;

  constructor(file: string, options: { readonly fs?: FileSystem; readonly mode?: number } = {}) {
    this.file = file;
    this.fs = options.fs ?? nodeFileSystem();
    this.mode = options.mode;
  }

  read(): T | null {
    try {
      return JSON.parse(this.fs.readFileSync(this.file, "utf8")) as T;
    } catch {
      return null;
    }
  }

  write(value: T): void {
    this.fs.mkdirSync(NodePath.dirname(this.file), { recursive: true });
    const temporary = `${this.file}.${this.fs.randomId().slice(0, 8)}.tmp`;
    this.fs.writeFileSync(
      temporary,
      JSON.stringify(value),
      this.mode !== undefined ? { mode: this.mode } : undefined,
    );
    this.fs.renameSync(temporary, this.file);
  }

  remove(): void {
    this.fs.rmSync(this.file, { force: true });
  }
}

export class SqliteLibraryStore implements LibraryStore {
  private readonly db: NodeSqlite.DatabaseSync;

  constructor(dbPath: string) {
    this.db = new NodeSqlite.DatabaseSync(dbPath);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS pdfs(hash TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS links(identity TEXT PRIMARY KEY, hash TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS rejected(identity TEXT NOT NULL, hash TEXT NOT NULL, PRIMARY KEY(identity, hash));
      CREATE TABLE IF NOT EXISTS misses(identity TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS files(path TEXT PRIMARY KEY, size INTEGER NOT NULL, mtime REAL NOT NULL, hash TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS settings(name TEXT PRIMARY KEY, value TEXT NOT NULL);`);
  }

  getPdf(hash: string): StoredPdfRecord | null {
    const row = this.db.prepare("SELECT data FROM pdfs WHERE hash = ?").get(hash) as
      | { data: string }
      | undefined;
    return row ? (JSON.parse(row.data) as StoredPdfRecord) : null;
  }

  savePdf(hash: string, record: StoredPdfRecord): void {
    this.db
      .prepare("INSERT OR REPLACE INTO pdfs(hash, data) VALUES (?, ?)")
      .run(hash, JSON.stringify(record));
  }

  deletePdf(hash: string): void {
    this.db.prepare("DELETE FROM pdfs WHERE hash = ?").run(hash);
  }

  allPdfs(): ReadonlyArray<{ readonly hash: string; readonly record: StoredPdfRecord }> {
    const rows = this.db.prepare("SELECT hash, data FROM pdfs").all() as {
      hash: string;
      data: string;
    }[];
    return rows.map((row) => ({ hash: row.hash, record: JSON.parse(row.data) as StoredPdfRecord }));
  }

  getLink(identity: string): string | null {
    const row = this.db.prepare("SELECT hash FROM links WHERE identity = ?").get(identity) as
      | { hash: string }
      | undefined;
    return row?.hash ?? null;
  }

  setLink(identity: string, hash: string, replace: boolean): void {
    this.db
      .prepare(
        `INSERT INTO links(identity, hash) VALUES (?, ?) ON CONFLICT(identity) DO ${replace ? "UPDATE SET hash = excluded.hash" : "NOTHING"}`,
      )
      .run(identity, hash);
  }

  deleteLink(identity: string, hash: string): void {
    this.db.prepare("DELETE FROM links WHERE identity = ? AND hash = ?").run(identity, hash);
  }

  deleteLinksByHash(hash: string): void {
    this.db.prepare("DELETE FROM links WHERE hash = ?").run(hash);
  }

  hasLinkForHash(hash: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM links WHERE hash = ?").get(hash));
  }

  getExactIdentitiesForHash(hash: string): ReadonlyArray<string> {
    const rows = this.db
      .prepare("SELECT identity FROM links WHERE hash = ? AND identity NOT LIKE 'title:%'")
      .all(hash) as { identity: string }[];
    return rows.map((row) => row.identity);
  }

  isRejected(identity: string, hash: string): boolean {
    return Boolean(
      this.db.prepare("SELECT 1 FROM rejected WHERE identity = ? AND hash = ?").get(identity, hash),
    );
  }

  addRejected(identity: string, hash: string): void {
    this.db
      .prepare("INSERT OR IGNORE INTO rejected(identity, hash) VALUES (?, ?)")
      .run(identity, hash);
  }

  deleteRejected(identity: string, hash: string): void {
    this.db.prepare("DELETE FROM rejected WHERE identity = ? AND hash = ?").run(identity, hash);
  }

  getMiss(identity: string): MissRecord | null {
    const row = this.db.prepare("SELECT data FROM misses WHERE identity = ?").get(identity) as
      | { data: string }
      | undefined;
    return row ? (JSON.parse(row.data) as MissRecord) : null;
  }

  saveMiss(identity: string, miss: MissRecord): void {
    this.db
      .prepare("INSERT OR REPLACE INTO misses(identity, data) VALUES (?, ?)")
      .run(identity, JSON.stringify(miss));
  }

  deleteMiss(identity: string): void {
    this.db.prepare("DELETE FROM misses WHERE identity = ?").run(identity);
  }

  getFileHash(filePath: string): FileHashRecord | null {
    const row = this.db
      .prepare("SELECT size, mtime, hash FROM files WHERE path = ?")
      .get(filePath) as FileHashRecord | undefined;
    return row ?? null;
  }

  saveFileHash(filePath: string, record: FileHashRecord): void {
    this.db
      .prepare("INSERT OR REPLACE INTO files(path, size, mtime, hash) VALUES (?, ?, ?, ?)")
      .run(filePath, record.size, record.mtime, record.hash);
  }

  getSetting(name: string): string | null {
    const row = this.db.prepare("SELECT value FROM settings WHERE name = ?").get(name) as
      | { value: string }
      | undefined;
    return row?.value ?? null;
  }

  setSetting(name: string, value: string): void {
    this.db.prepare("INSERT OR REPLACE INTO settings(name, value) VALUES (?, ?)").run(name, value);
  }

  deleteSetting(name: string): void {
    this.db.prepare("DELETE FROM settings WHERE name = ?").run(name);
  }

  close(): void {
    this.db.close();
  }
}
