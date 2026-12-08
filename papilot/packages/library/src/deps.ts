import type {
  Heading,
  LibraryPdf,
  LibrarySource,
  PdfSnapshot,
  ZoteroItem,
  ZoteroLocation,
} from "./types.ts";

export interface ResolvedAddress {
  readonly address: string;
  readonly family?: 4 | 6 | undefined;
}

export interface PinnedRequestInit extends RequestInit {
  readonly pinnedAddresses: ReadonlyArray<ResolvedAddress>;
}

/**
 * HTTP transport that honors `init.pinnedAddresses` without re-resolving DNS.
 * Branded so plain `globalThis.fetch` cannot be passed by accident.
 */
export type PinnedFetch = {
  (url: string, init: PinnedRequestInit): Promise<Response>;
  readonly pinnedTransport: true;
};

export type FetchLike = PinnedFetch;

export function asPinnedFetch(
  fn: (url: string, init: PinnedRequestInit) => Promise<Response>,
): PinnedFetch {
  return Object.assign(fn, { pinnedTransport: true as const });
}

export type DnsLookup = (host: string) => Promise<ReadonlyArray<ResolvedAddress>>;

export interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  yieldImmediate(): Promise<void>;
}

export interface FileStat {
  readonly size: number;
  readonly mtimeMs: number;
  readonly isFile: boolean;
}

export interface DirEntry {
  readonly name: string;
  readonly isDirectory: boolean;
}

export interface FileSystem {
  existsSync(filePath: string): boolean;
  statSync(filePath: string): FileStat;
  stat(filePath: string): Promise<FileStat>;
  realpathSync(filePath: string): string;
  readNoFollowSync(filePath: string): { readonly content: string; readonly stat: FileStat } | null;
  statNoFollowSync(filePath: string): FileStat | null;
  readFileSync(filePath: string, encoding: "utf8"): string;
  readFile(filePath: string, encoding: "utf8"): Promise<string>;
  readdirSync(dirPath: string): ReadonlyArray<DirEntry>;
  mkdirSync(dirPath: string, options?: { readonly recursive?: boolean }): void;
  writeFileSync(
    filePath: string,
    data: string | Uint8Array,
    options?: { readonly mode?: number },
  ): void;
  writeFile(filePath: string, data: string | Uint8Array): Promise<void>;
  renameSync(oldPath: string, newPath: string): void;
  rename(oldPath: string, newPath: string): Promise<void>;
  rmSync(
    filePath: string,
    options?: { readonly force?: boolean; readonly recursive?: boolean },
  ): void;
  rm(
    filePath: string,
    options?: { readonly force?: boolean; readonly recursive?: boolean },
  ): Promise<void>;
  readStream(filePath: string): AsyncIterable<Uint8Array>;
  writeStream(filePath: string, chunks: AsyncIterable<Uint8Array>): Promise<void>;
  homedir(): string;
  randomId(): string;
}

export interface Logger {
  debug(message: string, meta?: Readonly<Record<string, unknown>>): void;
  info(message: string, meta?: Readonly<Record<string, unknown>>): void;
  warn(message: string, meta?: Readonly<Record<string, unknown>>): void;
  error(message: string, meta?: Readonly<Record<string, unknown>>): void;
}

export interface PdfTextExtractor {
  extract(pdfPath: string, key?: string): Promise<PdfSnapshot>;
}

export interface ModelChoice {
  agent?: string | undefined;
  model?: string | null | undefined;
  effort?: string | null | undefined;
}

export interface AgentInvokeRequest {
  instructions: string;
  prompt: string;
  what: string;
  projectId?: string | undefined;
  signal?: AbortSignal | undefined;
  choice?: ModelChoice | undefined;
  onText?: ((text: string) => void) | undefined;
}

export interface AgentInvokeResult {
  reply: string;
  model: string | null;
}

export type AgentInvoker = (request: AgentInvokeRequest) => Promise<AgentInvokeResult>;

export interface JsonStore<T> {
  read(): T | null;
  write(value: T): void;
  remove?(): void;
}

export interface StoredPdfRecord {
  file?: string;
  remote?: string;
  md5?: string;
  source: LibrarySource;
  url?: string;
  pages: number | null;
  text: LibraryPdf["text"];
  added: number;
}

export interface MissRecord {
  at: number;
  landing: string | null;
  failed?: boolean;
  removed?: boolean;
}

export interface FileHashRecord {
  size: number;
  mtime: number;
  hash: string;
}

export interface LibraryStore {
  getPdf(hash: string): StoredPdfRecord | null;
  savePdf(hash: string, record: StoredPdfRecord): void;
  deletePdf(hash: string): void;
  allPdfs(): ReadonlyArray<{ readonly hash: string; readonly record: StoredPdfRecord }>;

  getLink(identity: string): string | null;
  setLink(identity: string, hash: string, replace: boolean): void;
  deleteLink(identity: string, hash: string): void;
  deleteLinksByHash(hash: string): void;
  hasLinkForHash(hash: string): boolean;
  getExactIdentitiesForHash(hash: string): ReadonlyArray<string>;

  isRejected(identity: string, hash: string): boolean;
  addRejected(identity: string, hash: string): void;
  deleteRejected(identity: string, hash: string): void;

  getMiss(identity: string): MissRecord | null;
  saveMiss(identity: string, miss: MissRecord): void;
  deleteMiss(identity: string): void;

  getFileHash(filePath: string): FileHashRecord | null;
  saveFileHash(filePath: string, record: FileHashRecord): void;

  getSetting(name: string): string | null;
  setSetting(name: string, value: string): void;
  deleteSetting(name: string): void;

  close(): void;
}

export interface ZoteroAccount {
  key: string;
  userID: number;
  username: string;
  savedAt: number;
}

export interface ZoteroFacts {
  title: string;
  year: number | null;
  doi: string | null;
  arxiv: string | null;
  citationKeys: string[];
}

export interface ZoteroStoredFile {
  parent: string;
  name: string;
  md5: string;
}

export interface ZoteroWebLibrary {
  prefix: string;
  name: string | null;
  version: number;
  items: Record<string, ZoteroFacts>;
  files: Record<string, ZoteroStoredFile>;
}

export interface ZoteroWebCache {
  userID: number;
  libraries: ZoteroWebLibrary[];
  synced: number;
}

export interface ZoteroAccountPersistence {
  account(): ZoteroAccount | null;
  cache(): ZoteroWebCache | null;
  save(account: ZoteroAccount): void;
  saveCache(cache: ZoteroWebCache): void;
  remove(): void;
}

export interface ZoteroReader {
  find(): ZoteroLocation | null;
  read(location: ZoteroLocation): ZoteroItem[];
}

export interface PaperProjectReader {
  resolveMainDocument(root: string): Promise<string> | string;
  resolveStateDir(root: string): Promise<string> | string;
  buildOutline(read: (file: string) => string | null, main: string): Heading[];
}
