// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalFetch:off globalTimers:off cryptoRandomUUID:off -- Default Node.js runtime adapters for the dependency-injected library.
import * as NodeCrypto from "node:crypto";
import * as NodeDns from "node:dns";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeStream from "node:stream";
import * as NodeStreamPromises from "node:stream/promises";
import type {
  Clock,
  DnsLookup,
  FetchLike,
  FileHashRecord,
  FileSystem,
  JsonStore,
  LibraryStore,
  Logger,
  MissRecord,
  StoredPdfRecord,
} from "./deps.ts";

export const noopLogger: Logger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
};

export const nodeFetch: FetchLike = (url, init) => fetch(url, init);

export const nodeDnsLookup: DnsLookup = (host) =>
  NodeDns.promises.lookup(host, { all: true, verbatim: true });

export function nodeClock(): Clock {
  return {
    now: () => Date.now(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    yieldImmediate: () => new Promise((resolve) => setImmediate(resolve)),
  };
}

export function nodeFileSystem(): FileSystem {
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
