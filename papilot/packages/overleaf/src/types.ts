// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalTimers:off extendsNativeError:off -- Pure dependency-injected library defaults wrap Node primitives.
import * as NodeFS from "node:fs";
import type * as NodeHttp from "node:http";

export type Cookies = Record<string, string>;

export interface CookieDelta {
  set: Record<string, string>;
  deleted: string[];
}

export interface OverleafConflict {
  id: string;
  path: string;
  kind: "text" | "file";
  at: number;
  ours?: string;
  theirs?: string;
}

export interface OverleafPerson {
  id: string;
  name: string;
  you?: boolean;
  file?: string;
}

export interface OverleafCursor extends OverleafPerson {
  client: string;
  file: string;
  line: number;
  column: number;
}

export interface SourceAuthor {
  from: number;
  to: number;
  id: string;
  name: string;
  you?: boolean;
  at: number;
}

export type OverleafSyncState =
  | "connecting"
  | "syncing"
  | "synced"
  | "synced-with-skips"
  | "offline"
  | "paused"
  | "signed-out"
  | "no-access";

export type SkipReason =
  | "git-ignored"
  | "linked"
  | "local-output"
  | "local-collision"
  | "remote-deleted"
  | "unsafe"
  | "legacy"
  | "error";

export interface OverleafSkippedItem {
  path: string;
  reason: SkipReason;
}

export interface OverleafSkippedSummary {
  count: number;
  reasons: SkipReason[];
}

export interface OverleafSync {
  projectId: string;
  origin: string;
  overleafId: string;
  name: string;
  url: string;
  state: OverleafSyncState;
  message?: string;
  readOnly: boolean;
  tracking: boolean;
  pending: number;
  syncedAt: number | null;
  collaborators: OverleafPerson[];
  cursors: OverleafCursor[];
  conflicts: OverleafConflict[];
  skipped: string[];
  skippedDetails: OverleafSkippedItem[];
  skippedSummary?: OverleafSkippedSummary | undefined;
}

export interface OverleafAccount {
  origin: string;
  email: string;
}

export interface OverleafBrowserSession {
  id: string;
  browser: string;
  profile?: string;
}

export interface OverleafState {
  accounts: OverleafAccount[];
  syncs: OverleafSync[];
}

export interface OverleafProjectSummary {
  id: string;
  name: string;
  updatedAt: number | null;
  owner: string;
  access: string;
}

export interface OverleafComparison {
  name: string;
  same: number;
  overleaf: string[];
  local: string[];
  different: string[];
}

export interface ProjectLink {
  origin: string;
  overleafId?: string;
  invite?: string;
  token?: string;
  hash?: string;
}

export interface Account {
  origin: string;
  cookies: Cookies;
  userId: string;
  email: string;
  savedAt: number;
  /** True when the session belongs to a local browser that stays signed in on sign-out. */
  shared?: boolean;
}

export interface Link {
  id: string;
  projectId: string | null;
  origin: string;
  overleafId: string;
  name: string;
  createdAt: number;
  /** Whose version stays where both sides differ, until the first sync completes. */
  choice?: "overleaf" | "local";
  /** When true, `.bbl` files sync/upload normally (for Overleaf projects without biber). */
  uploadBbl?: boolean | undefined;
}

export interface BaseEntry {
  kind: "doc" | "file";
  hash: string;
  /** Path where this entity was last synced (present on ID-keyed entries). */
  path?: string | undefined;
}

/** Keyed by Overleaf entity ID (legacy path-keyed records without `path` are advisory-only on migration). */
export type Base = Record<string, BaseEntry>;

export type EntitySyncMode = "sync" | "skip-local-owned" | "skip-remote-only";

export interface ExcludedEntity {
  path: string;
  mode: Exclude<EntitySyncMode, "sync">;
  reason?: SkipReason | undefined;
  /** When true (e.g. after a remote rename of an excluded entity), only explicit user action can release it. */
  sticky?: boolean | undefined;
}

export type ExcludedEntities = Record<string, ExcludedEntity>;

/** Sentinel key prefix used when migrating legacy path-array excluded.json files to entity IDs. */
export const LEGACY_EXCLUDED_PREFIX = "legacy-path:";
/** Sentinel key prefix used when an ID exclusion loses its remote entity and converts to a path exclusion. */
export const PATH_EXCLUDED_PREFIX = "path:";

export interface PendingMove {
  id: string;
  from: string;
  to: string;
}

export interface SyncStateSnapshot {
  base: Base;
  excluded: ExcludedEntities;
  pendingMoves?: PendingMove[] | undefined;
}

export class JournalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "JournalError";
  }
}

export interface StoredAuthors {
  people: Record<string, string>;
  docs: Record<string, { hash: string; spans: [number, number, string, number][] }>;
}

export interface StoredConflict extends OverleafConflict {
  ours: string;
  theirs: string;
  before: string;
  after: string;
  backup?: string;
}

export interface OverleafPersistence {
  accounts(): Record<string, Account>;
  account(origin: string): Account | undefined;
  saveAccount(account: Account): void;
  removeAccount(origin: string): void;
  updateCookies(account: Account, delta?: CookieDelta): void;
  links(): Link[];
  link(id: string): Link | undefined;
  createLink(value: Omit<Link, "id" | "createdAt">): Link;
  saveLink(link: Link): void;
  removeLink(id: string): void;
  base(id: string): Base;
  baseText(id: string, hash: string): string | undefined;
  saveBase(
    id: string,
    base: Base,
    texts: Map<string, string>,
    authors?: { value: StoredAuthors; texts: Map<string, string> },
  ): void;
  textHash(data: Buffer | string): string;
  authors(id: string): StoredAuthors | undefined;
  conflicts(id: string): StoredConflict[];
  saveConflicts(id: string, conflicts: StoredConflict[]): void;
  excluded(id: string): ExcludedEntities;
  saveExcluded(id: string, excluded: ExcludedEntities): void;
  /** Reads the authoritative atomic sync state (base + excluded), migrating legacy files only if absent. */
  syncState(id: string): SyncStateSnapshot;
  /** Atomically persists base + excluded together (temp + fsync + rename + dir fsync). */
  saveSyncState(
    id: string,
    state: SyncStateSnapshot,
    texts: Map<string, string>,
    authors?: { value: StoredAuthors; texts: Map<string, string> },
  ): void;
  backup(id: string, data: Buffer): string;
  readBackup(id: string, name: string): Buffer | null;
  removeBackup(id: string, name: string): void;
}

export interface OverleafDirEntry {
  readonly name: string;
  isDirectory(): boolean;
  isFile(): boolean;
  isSymbolicLink(): boolean;
}

export interface OverleafStat {
  readonly size: number;
  readonly mtimeMs: number;
  readonly mode: number;
  readonly ino: number;
  readonly dev: number;
  isDirectory(): boolean;
  isFile(): boolean;
  isSymbolicLink(): boolean;
}

export interface OverleafFileSystem {
  readonly platform?: NodeJS.Platform;
  /** Optional explicit volume case-sensitivity override (primarily for deterministic cross-OS testing). */
  readonly caseInsensitive?: boolean | undefined;
  lstatSync(filePath: string): OverleafStat;
  statSync(filePath: string): OverleafStat;
  realpathSync(filePath: string): string;
  existsSync(filePath: string): boolean;
  readdirSync(dirPath: string): string[];
  readdirWithFileTypesSync(dirPath: string): OverleafDirEntry[];
  readFileSync(filePath: string): Buffer;
  readTextFileSync(filePath: string): string;
  writeFileSync(
    filePath: string,
    data: Buffer | string,
    options?: {
      mode?: number;
      flag?: number | string;
      fsync?: boolean;
      onStat?: (stat: OverleafStat) => void;
    },
  ): void;
  linkSync?(existingPath: string, newPath: string): void;
  fsyncDirSync?(dirPath: string): void;
  mkdirSync(dirPath: string, options?: { recursive?: boolean; mode?: number }): void;
  renameSync(fromPath: string, toPath: string): void;
  rmSync(filePath: string, options?: { recursive?: boolean; force?: boolean }): void;
  rmdirSync(dirPath: string): void;
}

export type OverleafTimerHandle = ReturnType<typeof setTimeout>;

export interface OverleafClock {
  now(): number;
  setTimeout(fn: () => void, ms: number): OverleafTimerHandle;
  clearTimeout(handle: OverleafTimerHandle | undefined): void;
  setInterval(fn: () => void, ms: number): OverleafTimerHandle;
  clearInterval(handle: OverleafTimerHandle | undefined): void;
}

export interface OverleafLogger {
  warn(message: string, ...details: unknown[]): void;
  debug?(message: string, ...details: unknown[]): void;
}

export interface OverleafHttpResponse {
  status: number;
  headers: NodeHttp.IncomingHttpHeaders;
  data: Buffer;
  location?: string | undefined;
}

export interface OverleafHttpTransportOptions {
  method: "GET" | "POST" | "DELETE";
  headers: Record<string, string>;
  payload?: Buffer | undefined;
  limit: number;
  timeoutMs: number;
  signal?: AbortSignal | undefined;
  agent?: NodeHttp.Agent | undefined;
  /** Invoked as soon as response headers arrive, before reading the body. */
  onHeaders?: ((headers: NodeHttp.IncomingHttpHeaders) => void) | undefined;
}

export interface OverleafHttpTransport {
  request(url: URL, options: OverleafHttpTransportOptions): Promise<OverleafHttpResponse>;
}

export interface OverleafWebSocket {
  readonly readyState: number;
  readonly OPEN: number;
  on(event: "message", listener: (data: Buffer | ArrayBuffer | Buffer[] | string) => void): this;
  on(event: "error", listener: (error: Error) => void): this;
  on(event: "close", listener: () => void): this;
  once(
    event: "upgrade",
    listener: (response: { headers: NodeHttp.IncomingHttpHeaders }) => void,
  ): this;
  once(event: "open", listener: () => void): this;
  once(
    event: "unexpected-response",
    listener: (request: unknown, response: { statusCode?: number }) => void,
  ): this;
  once(event: "close", listener: () => void): this;
  removeAllListeners(event?: string): this;
  send(data: string): void;
  terminate(): void;
}

export interface OverleafWebSocketOptions {
  headers: Record<string, string>;
  agent?: NodeHttp.Agent | undefined;
  perMessageDeflate: boolean;
}

export type OverleafWebSocketFactory = (
  url: URL,
  options: OverleafWebSocketOptions,
) => OverleafWebSocket;

export interface OverleafRepositoryProbe {
  /** Whether VCS is in the middle of a merge, rebase, cherry-pick, or revert. */
  isBusy(root: string): boolean;
  /** Which of these new files VCS ignores so they stay local. */
  ignored(root: string, files: string[]): Promise<Set<string>>;
}

export interface OverleafProjectLookup {
  getPath(projectId: string): string;
  listIds(): string[];
}

export interface OverleafBrowserProvider {
  sessions(origin: string): Promise<OverleafBrowserSession[]>;
  cookies(origin: string, browserId: string, signal?: AbortSignal): Promise<Cookies>;
  cleanupCopies?(): Promise<void>;
}

export const defaultPlatform = (): NodeJS.Platform =>
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Default Node runtime fallback when no platform is injected.
  process.platform;

export const nodeFileSystem: OverleafFileSystem = {
  get platform() {
    return defaultPlatform();
  },
  lstatSync: (filePath) => NodeFS.lstatSync(filePath),
  statSync: (filePath) => NodeFS.statSync(filePath),
  realpathSync: (filePath) => NodeFS.realpathSync(filePath),
  existsSync: (filePath) => NodeFS.existsSync(filePath),
  readdirSync: (dirPath) => NodeFS.readdirSync(dirPath),
  readdirWithFileTypesSync: (dirPath) => NodeFS.readdirSync(dirPath, { withFileTypes: true }),
  readFileSync: (filePath) => NodeFS.readFileSync(filePath),
  readTextFileSync: (filePath) => NodeFS.readFileSync(filePath, "utf8"),
  writeFileSync: (filePath, data, options) => {
    if (typeof options?.flag === "number" || options?.fsync) {
      const flag =
        typeof options?.flag === "number"
          ? options.flag
          : NodeFS.constants.O_WRONLY | NodeFS.constants.O_CREAT | NodeFS.constants.O_TRUNC;
      const fd = NodeFS.openSync(filePath, flag, options?.mode ?? 0o644);
      try {
        NodeFS.writeFileSync(fd, data);
        if (options?.fsync) NodeFS.fsyncSync(fd);
        options?.onStat?.(NodeFS.fstatSync(fd));
      } finally {
        NodeFS.closeSync(fd);
      }
      return;
    }
    NodeFS.writeFileSync(filePath, data, {
      ...(options?.mode !== undefined ? { mode: options.mode } : {}),
      ...(options?.flag !== undefined ? { flag: options.flag } : {}),
    });
    if (options?.onStat) options.onStat(NodeFS.lstatSync(filePath));
  },
  linkSync: (existingPath, newPath) => NodeFS.linkSync(existingPath, newPath),
  fsyncDirSync: (dirPath) => {
    let fd: number | undefined;
    try {
      fd = NodeFS.openSync(dirPath, NodeFS.constants.O_RDONLY);
      NodeFS.fsyncSync(fd);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EINVAL" && code !== "EBADF" && code !== "EPERM" && code !== "EISDIR") {
        throw error;
      }
    } finally {
      if (fd !== undefined) {
        try {
          NodeFS.closeSync(fd);
        } catch {
          // Best-effort close.
        }
      }
    }
  },
  mkdirSync: (dirPath, options) => {
    NodeFS.mkdirSync(dirPath, options);
  },
  renameSync: (fromPath, toPath) => NodeFS.renameSync(fromPath, toPath),
  rmSync: (filePath, options) => NodeFS.rmSync(filePath, options),
  rmdirSync: (dirPath) => NodeFS.rmdirSync(dirPath),
};

export const systemClock: OverleafClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => {
    clearTimeout(handle);
  },
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: (handle) => {
    clearInterval(handle);
  },
};

export const noopLogger: OverleafLogger = {
  warn: () => {},
  debug: () => {},
};
