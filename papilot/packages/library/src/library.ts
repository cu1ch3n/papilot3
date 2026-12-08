// @effect-diagnostics nodeBuiltinImport:off -- Uses node:crypto and node:path for SHA-256 hashing and path manipulation.
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";
import type {
  Clock,
  DnsLookup,
  FetchLike,
  FileSystem,
  LibraryStore,
  Logger,
  MissRecord,
  PdfTextExtractor,
  StoredPdfRecord,
  ZoteroAccount,
  ZoteroAccountPersistence,
  ZoteroReader,
  ZoteroWebCache,
} from "./deps.ts";
import { guardedFetch, publicAddress, publicUrl } from "./net.ts";
import {
  nodeClock,
  nodeDnsLookup,
  nodeFetch,
  nodeFileSystem,
  noopLogger,
  SqliteLibraryStore,
} from "./node.ts";
import {
  httpError,
  type LibraryEntry,
  type LibrarySource,
  type PdfSnapshot,
  type ReferenceCheck,
  type RemoteFile,
  type ZoteroItem,
  type ZoteroLocation,
  type ZoteroStatus,
} from "./types.ts";
import {
  arxivOf,
  bibAuthors,
  compact,
  doiOf,
  plain,
  titleScore,
  type CheckInput,
} from "./verify.ts";
import {
  AccountStore,
  API,
  API_HOST,
  checkKey,
  syncAccount,
  webCounts,
  webItems,
  type Get,
  type SyncProblem,
} from "./zotero-web.ts";
import { createNodeZoteroReader, isZoteroBusyError } from "./zotero.ts";

export type Fetch = FetchLike;
export type Lookup = DnsLookup;

export interface LibraryInput extends CheckInput {
  key: string;
  check?: ReferenceCheck | undefined;
}

interface Candidate {
  url: string;
  source: LibrarySource;
  trusted: boolean;
  page?: boolean;
}

interface Location {
  pdf_url?: string | null;
  landing_page_url?: string | null;
  source?: { type?: string } | null;
}

interface Work {
  title?: string | null;
  publication_year?: number | null;
  doi?: string | null;
  open_access?: { is_oa?: boolean; oa_url?: string | null } | null;
  best_oa_location?: Location | null;
  locations?: Location[];
}

type Outcome<T> = T | null | "unavailable";
type Known = ReturnType<typeof identify>;

const AGENT = "Papilot (https://papilot.ai)";
// arXiv asks for at most one request every three seconds.
const PACE: Record<string, number> = {
  "export.arxiv.org": 3000,
  "api.openalex.org": 200,
  [API_HOST]: 200,
};
const STALL = 30000;
const RETRY = 7 * 24 * 3600 * 1000;
const RETRY_FAILED = 120000;
const ARXIV_URL = /arxiv\.org\/(?:abs|pdf)\/(\d{4}\.\d{4,5}|[a-z-]+(?:\.[a-z]{2})?\/\d{7})/i;
const DOI_TEXT = /\b(10\.\d{4,9}\/[^\s"<>]+[^\s"<>.,;)\]])/gi;
const ARXIV_TEXT = /arXiv:\s*(\d{4}\.\d{4,5}|[a-z-]+(?:\.[a-z]{2})?\/\d{7})/gi;

const yearOf = (value: string | number | null | undefined) =>
  Number(/\b(\d{4})\b/.exec(String(value ?? ""))?.[1]) || null;

const titleId = (title: string, year: number | null, family: string | null) =>
  title.length >= 12
    ? `title:${title}|${year ?? ""}`
    : title && (family || year)
      ? `title:${title}|${year ?? ""}|${family ?? ""}`
      : null;

export function identify(input: LibraryInput): {
  ids: string[];
  doi: string | null;
  arxiv: string | null;
  title: string;
  year: number | null;
} {
  const record = input.check?.status === "verified" ? input.check.record : undefined;
  const doi = (doiOf(input.fields) ?? record?.doi ?? null)?.toLowerCase() ?? null;
  const arxiv =
    (arxivOf(input.fields) ?? ARXIV_URL.exec(record?.url ?? "")?.[1] ?? null)?.toLowerCase() ??
    null;
  const title = compact(input.fields.title ?? "");
  const year = yearOf(input.fields.year ?? input.fields.date);
  const family = bibAuthors(input.fields.author ?? input.fields.editor ?? "").families[0] || null;
  const ids = [doi && `doi:${doi}`, arxiv && `arxiv:${arxiv}`, titleId(title, year, family)].filter(
    (item): item is string => Boolean(item),
  );
  return { ids, doi, arxiv, title, year };
}

export function looksLike(snapshot: PdfSnapshot, title: string, doi: string | null): boolean {
  const text = snapshot.lines
    .filter((line) => line.page < 3)
    .map((line) => line.text)
    .join(" ");
  if (doi && text.toLowerCase().includes(doi)) return true;
  const wanted = compact(title);
  return wanted.length >= 6 && compact(text).includes(wanted);
}

export function matchPdf(snapshot: PdfSnapshot, inputs: LibraryInput[]): LibraryInput | null {
  const text = snapshot.lines
    .filter((line) => line.page < 2)
    .map((line) => line.text)
    .join(" ");
  const known = inputs.map((input) => ({ input, ...identify(input) }));
  for (const match of text.matchAll(DOI_TEXT)) {
    const doi = match[1];
    if (!doi) continue;
    const found = known.find((item) => item.doi === doi.toLowerCase());
    if (found) return found.input;
  }
  for (const match of text.matchAll(ARXIV_TEXT)) {
    const id = match[1];
    if (!id) continue;
    const found = known.find((item) => item.arxiv === id.toLowerCase());
    if (found) return found.input;
  }
  const firstTwoPages: PdfSnapshot = {
    ...snapshot,
    lines: snapshot.lines.filter((line) => line.page < 2),
  };
  const titled = known.filter((item) =>
    looksLike(firstTwoPages, item.input.fields.title ?? "", null),
  );
  return titled.length === 1 ? (titled[0]?.input ?? null) : null;
}

export { publicAddress, publicUrl };

const isPdf = (head: Uint8Array) => Buffer.from(head.subarray(0, 5)).toString("latin1") === "%PDF-";

async function sha256File(fs: FileSystem, file: string): Promise<string> {
  const hash = NodeCrypto.createHash("sha256");
  for await (const chunk of fs.readStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

type ZoteroIndex = {
  stamp: string;
  byKey: Map<string, ZoteroItem>;
  byDoi: Map<string, ZoteroItem>;
  byArxiv: Map<string, ZoteroItem>;
  byTitle: Map<string, ZoteroItem[]>;
};

type LocalZotero = {
  stamp: string;
  dataDir: string;
  items: ZoteroItem[];
  counts: { items: number; withPdf: number; citationKeys: number };
};

type Job = { id: string; run: () => Promise<void>; fail: () => void };
export type LibraryLane = "local" | "online" | "account";

export interface LibraryChangeEvent {
  readonly lane: LibraryLane;
  readonly jobId: string;
  readonly ok: boolean;
  readonly pending: number;
}

export interface LibraryOptions {
  pdfTextExtractor: PdfTextExtractor;
  fetch?: FetchLike | undefined;
  lookup?: DnsLookup | undefined;
  clock?: Clock | undefined;
  now?: (() => number) | undefined;
  sleep?: ((ms: number) => Promise<unknown>) | undefined;
  fs?: FileSystem | undefined;
  store?: LibraryStore | undefined;
  accounts?: ZoteroAccountPersistence | undefined;
  zotero?: ZoteroReader | undefined;
  findZotero?: (() => ZoteroLocation | null) | undefined;
  logger?: Logger | undefined;
  onChange?: ((event: LibraryChangeEvent) => void) | undefined;
}

const KNOWN_JOB_ERROR_NAMES: ReadonlySet<string> = new Set([
  "Error",
  "TypeError",
  "RangeError",
  "SyntaxError",
  "AbortError",
  "TimeoutError",
  "ZoteroBusyError",
]);

function safeJobErrorReason(error: unknown): string {
  return error instanceof Error && KNOWN_JOB_ERROR_NAMES.has(error.name) ? error.name : "job_error";
}

export class Library {
  readonly dir: string;
  private readonly pdfTextExtractor: PdfTextExtractor;
  private readonly fetcher: FetchLike;
  private readonly lookup: DnsLookup;
  private readonly clock: Clock;
  private readonly nowFn: () => number;
  private readonly sleepFn: (ms: number) => Promise<unknown>;
  private readonly fs: FileSystem;
  private readonly store: LibraryStore;
  private readonly accounts: ZoteroAccountPersistence;
  private readonly zoteroReader: ZoteroReader;
  private readonly logger: Logger;

  private readonly lanes: Record<
    LibraryLane,
    { queue: Job[]; active: string | null; pumping: boolean }
  > = {
    local: { queue: [], active: null, pumping: false },
    online: { queue: [], active: null, pumping: false },
    account: { queue: [], active: null, pumping: false },
  };
  private readonly queued = new Set<string>();
  private readonly idleWaiters: (() => void)[] = [];
  private readonly changeListeners = new Set<(event: LibraryChangeEvent) => void>();
  private readonly last = new Map<string, number>();
  private zotero?: ZoteroIndex;
  private local: LocalZotero | undefined;
  private localBusy = false;
  private readonly texts = new Map<string, Promise<PdfSnapshot | null>>();
  private readonly declined = new Map<string, number>();
  private accountValue?: ZoteroAccount | null;
  private cacheValue?: ZoteroWebCache | null;
  private webValue?: { stamp: string; items: ZoteroItem[]; md5s: Set<string> };
  private syncProblem: SyncProblem | null = null;
  private generation = 0;
  private readonly backoff = new Map<string, number>();
  private stopped = false;

  constructor(dir: string, options: LibraryOptions) {
    this.dir = dir;
    this.pdfTextExtractor = options.pdfTextExtractor;
    this.fetcher = options.fetch ?? nodeFetch;
    this.lookup = options.lookup ?? nodeDnsLookup;
    this.clock = options.clock ?? nodeClock();
    this.nowFn = options.now ?? (() => this.clock.now());
    this.sleepFn = options.sleep ?? ((ms) => this.clock.sleep(ms));
    this.fs = options.fs ?? nodeFileSystem();
    this.logger = options.logger ?? noopLogger;
    if (options.onChange) this.changeListeners.add(options.onChange);
    this.fs.mkdirSync(NodePath.join(dir, "files"), { recursive: true });
    this.fs.mkdirSync(NodePath.join(dir, "text"), { recursive: true });
    this.store = options.store ?? new SqliteLibraryStore(NodePath.join(dir, "library.sqlite"));
    this.accounts = options.accounts ?? new AccountStore(dir, this.fs);
    const defaultZotero = createNodeZoteroReader({ fs: this.fs });
    this.zoteroReader = options.zotero ?? {
      find: options.findZotero ?? defaultZotero.find,
      read: defaultZotero.read,
    };
  }

  onChange(listener: (event: LibraryChangeEvent) => void): () => void {
    this.changeListeners.add(listener);
    return () => {
      this.changeListeners.delete(listener);
    };
  }

  private emitChange(event: LibraryChangeEvent): void {
    for (const listener of Array.from(this.changeListeners)) {
      try {
        listener(event);
      } catch {
        // Listener errors must not stall background library jobs.
      }
    }
  }

  private get now(): number {
    return this.nowFn();
  }

  private stored(hash: string): StoredPdfRecord | null {
    return this.store.getPdf(hash);
  }

  private save(hash: string, value: StoredPdfRecord): void {
    this.store.savePdf(hash, value);
  }

  private own(hash: string): string {
    return NodePath.join(this.dir, "files", `${hash}.pdf`);
  }

  private fileOf(hash: string, pdf: StoredPdfRecord): string {
    return pdf.file ?? this.own(hash);
  }

  private rejected(ids: string[], hash: string): boolean {
    return ids.some((id) => this.store.isRejected(id, hash));
  }

  private link(ids: string[], hash: string, replace: boolean): void {
    for (const id of ids) {
      this.store.setLink(id, hash, replace);
      this.store.deleteMiss(id);
    }
  }

  private linkedHashes(ids: string[]): string[] {
    return ids.map((id) => this.store.getLink(id)).filter((hash): hash is string => Boolean(hash));
  }

  private linked(known: Pick<Known, "ids">) {
    const exact = known.ids.filter((id) => !id.startsWith("title:"));
    for (const id of known.ids) {
      const hash = this.store.getLink(id);
      if (!hash) continue;
      if (id.startsWith("title:") && exact.length) {
        const others = this.store.getExactIdentitiesForHash(hash);
        if (others.length && !others.some((other) => exact.includes(other))) continue;
      }
      const pdf = this.stored(hash);
      const target = pdf ? this.fileOf(hash, pdf) : null;
      if (pdf && target && this.fs.existsSync(target) && this.inAccount(pdf)) {
        return { hash, pdf, file: target };
      }
      this.forget(hash);
    }
    return null;
  }

  private forget(hash: string): void {
    const pdf = this.stored(hash);
    this.store.deleteLinksByHash(hash);
    this.store.deletePdf(hash);
    if (!pdf?.file) this.fs.rmSync(this.own(hash), { force: true });
    this.fs.rmSync(this.textFile(hash), { force: true });
    this.texts.delete(hash);
  }

  private dropIfUnlinked(hash: string): void {
    const pdf = this.stored(hash);
    if (pdf?.file || this.store.hasLinkForHash(hash)) return;
    this.forget(hash);
  }

  private miss(ids: string[]): MissRecord | null {
    for (const id of ids) {
      const record = this.store.getMiss(id);
      if (record) return record;
    }
    return null;
  }

  private missed(ids: string[], miss: MissRecord): void {
    for (const id of ids) this.store.saveMiss(id, miss);
  }

  private textFile(hash: string): string {
    return NodePath.join(this.dir, "text", `${hash}.json`);
  }

  file(hash: string): string | null {
    const pdf = /^[a-f0-9]{64}$/.test(hash) ? this.stored(hash) : null;
    if (!pdf) return null;
    const target = this.fileOf(hash, pdf);
    return this.fs.existsSync(target) ? target : null;
  }

  private isBusy(): boolean {
    return Object.values(this.lanes).some(
      (lane) => lane.pumping || lane.active !== null || lane.queue.length > 0,
    );
  }

  private notifyIdle(): void {
    if (this.isBusy()) return;
    const waiters = this.idleWaiters.splice(0);
    for (const waiter of waiters) waiter();
  }

  private enqueue(lane: LibraryLane, id: string, run: () => Promise<void>, fail: () => void): void {
    if (this.stopped || this.queued.has(id)) return;
    this.queued.add(id);
    this.lanes[lane].queue.push({ id, run, fail });
    if (!this.lanes[lane].pumping) void this.pump(lane);
  }

  private async pump(lane: LibraryLane): Promise<void> {
    const state = this.lanes[lane];
    if (state.pumping) return;
    state.pumping = true;
    try {
      while (!this.stopped && state.queue.length) {
        const job = state.queue.shift();
        if (!job) break;
        state.active = job.id;
        let ok = true;
        try {
          await job.run();
        } catch (error) {
          ok = false;
          this.logger.warn("Library background job failed", {
            lane,
            jobId: job.id,
            reason: safeJobErrorReason(error),
          });
          if (!this.stopped) job.fail();
        } finally {
          this.queued.delete(job.id);
          state.active = null;
        }
        if (!this.stopped) {
          this.emitChange({ lane, jobId: job.id, ok, pending: this.queued.size });
        }
      }
    } finally {
      state.pumping = false;
      state.active = null;
    }
    if (!this.stopped && state.queue.length) {
      void this.pump(lane);
      return;
    }
    this.notifyIdle();
  }

  async idle(): Promise<void> {
    while (this.isBusy()) {
      await new Promise<void>((resolve) => this.idleWaiters.push(resolve));
    }
  }

  stop(): void {
    this.stopped = true;
    for (const lane of Object.values(this.lanes)) lane.queue = [];
    this.store.close();
    this.notifyIdle();
  }

  private backingOff(url: string): boolean {
    try {
      return (this.backoff.get(new URL(url).hostname) ?? 0) > this.now;
    } catch {
      return false;
    }
  }

  private async pace(host: string): Promise<void> {
    const wait = (this.last.get(host) ?? 0) + (PACE[host] ?? 1000) - this.now;
    if (wait > 0) await this.sleepFn(wait);
    this.last.set(host, this.now);
  }

  private async request<T>(
    address: string,
    accept: string,
    read: (chunks: AsyncIterable<Uint8Array>, response: Response, url: string) => Promise<T | null>,
    zoteroKey?: string,
  ): Promise<Outcome<T>> {
    const controller = new AbortController();
    let timer: unknown;
    const watch = () => {
      if (timer !== undefined) this.clock.clearTimeout(timer);
      timer = this.clock.setTimeout(() => controller.abort(), STALL);
    };
    try {
      const result = await guardedFetch({
        url: address,
        fetch: this.fetcher,
        lookup: this.lookup,
        clock: this.clock,
        signal: controller.signal,
        isBackingOff: (nextUrl) => this.backingOff(nextUrl),
        pace: (host) => this.pace(host),
        onBeforeFetch: watch,
        // Restrict Zotero-API-Key strictly to api.zotero.org; never send on redirect hops.
        headers: ({ origin }) => ({
          "User-Agent": AGENT,
          Accept: accept,
          ...(zoteroKey && origin === API
            ? { "Zotero-API-Key": zoteroKey, "Zotero-API-Version": "3" }
            : {}),
        }),
        onResponse: ({ host, response }) => {
          const backoff = Number(
            response.headers.get("backoff") ?? response.headers.get("retry-after"),
          );
          if (backoff > 0) this.backoff.set(host, this.now + backoff * 1000);
        },
      });
      if (!result.ok) return result.reason === "unavailable" ? "unavailable" : null;
      const { response, url } = result;
      if (response.status === 429 || response.status >= 500) return "unavailable";
      if (!response.ok || !response.body) return null;
      const body = response.body as unknown as AsyncIterable<Uint8Array>;
      const chunks = async function* () {
        for await (const chunk of body) {
          watch();
          yield chunk;
        }
      };
      try {
        return await read(chunks(), response, url);
      } catch {
        return "unavailable";
      }
    } finally {
      if (timer !== undefined) this.clock.clearTimeout(timer);
      controller.abort();
    }
  }

  private async download(
    url: string,
    zoteroKey?: string,
  ): Promise<Outcome<{ hash: string; url: string }>> {
    const temporary = NodePath.join(this.dir, "files", `.${this.fs.randomId()}.tmp`);
    try {
      return await this.request(
        url,
        "application/pdf",
        async (chunks, _response, final) => {
          const hash = NodeCrypto.createHash("sha256");
          let head: Buffer = Buffer.alloc(0);
          let pdf: boolean | null = null;
          await this.fs.writeStream(
            temporary,
            (async function* () {
              for await (const chunk of chunks) {
                if (pdf === null) {
                  head = Buffer.concat([head, chunk]);
                  if (head.length < 5) continue;
                  pdf = isPdf(head);
                  if (!pdf) return;
                  hash.update(head);
                  yield head;
                  continue;
                }
                hash.update(chunk);
                yield chunk;
              }
            })(),
          );
          if (!pdf) return null;
          const digest = hash.digest("hex");
          await this.fs.rename(temporary, this.own(digest));
          return { hash: digest, url: final };
        },
        zoteroKey,
      );
    } finally {
      await this.fs.rm(temporary, { force: true });
    }
  }

  text(hash: string): Promise<PdfSnapshot | null> {
    let pending = this.texts.get(hash);
    if (pending) return pending;
    const pages = (snapshot: PdfSnapshot) =>
      snapshot.lines.reduce((most, line) => Math.max(most, line.page + 1), 0);
    pending = (async () => {
      let snapshot: PdfSnapshot | null = null;
      try {
        snapshot = JSON.parse(await this.fs.readFile(this.textFile(hash), "utf8")) as PdfSnapshot;
      } catch {
        // Not indexed yet.
      }
      const pdf = this.stored(hash);
      if (snapshot) {
        if (pdf?.text === "pending") {
          this.save(hash, { ...pdf, text: "ready", pages: pages(snapshot) });
        }
        return snapshot;
      }
      if (!pdf || pdf.text === "none") return null;
      try {
        snapshot = await this.pdfTextExtractor.extract(this.fileOf(hash, pdf), hash);
      } catch {
        // Scanned PDF with no extractable text.
      }
      const latest = this.stored(hash);
      if (latest) {
        this.save(hash, {
          ...latest,
          text: snapshot ? "ready" : "none",
          pages: snapshot ? pages(snapshot) : latest.pages,
        });
      }
      if (snapshot) {
        const temporary = `${this.textFile(hash)}.${this.fs.randomId()}.tmp`;
        await this.fs.writeFile(temporary, JSON.stringify(snapshot));
        await this.fs.rename(temporary, this.textFile(hash));
      }
      return snapshot;
    })();
    this.texts.set(hash, pending);
    pending.catch(() => this.texts.delete(hash));
    for (const key of [...this.texts.keys()].slice(0, -8)) this.texts.delete(key);
    return pending;
  }

  private localZotero(location = this.zoteroLocation()): LocalZotero | null {
    if (!location) {
      this.localBusy = false;
      return null;
    }
    const parts: string[] = [];
    for (const name of [
      "zotero.sqlite",
      "zotero.sqlite-wal",
      "better-bibtex.sqlite",
      "better-bibtex.sqlite-wal",
    ]) {
      try {
        const stat = this.fs.statSync(NodePath.join(location.dataDir, name));
        if (!stat.isFile) {
          this.localBusy = false;
          if (this.local?.dataDir === location.dataDir) this.local = undefined;
          return null;
        }
        parts.push(`${stat.size}:${stat.mtimeMs}`);
      } catch (error) {
        if (error && typeof error === "object" && (error as { code?: unknown }).code === "ENOENT") {
          parts.push("0:0");
          continue;
        }
        // Non-ENOENT stat failure (e.g. EIO/EACCES): never serve a stale cache as ready.
        this.localBusy = false;
        if (this.local?.dataDir === location.dataDir) this.local = undefined;
        return null;
      }
    }
    const stamp = `${parts.join("|")}|${location.dataDir}`;
    if (this.local?.stamp === stamp) {
      this.localBusy = false;
      return this.local;
    }
    let all: ZoteroItem[];
    try {
      all = this.zoteroReader.read(location);
    } catch (error) {
      if (isZoteroBusyError(error)) {
        this.localBusy = true;
        return null;
      }
      // Unreadable or I/O error: invalidate matching cache so callers see "unreadable", not stale "ready".
      this.localBusy = false;
      if (this.local?.dataDir === location.dataDir) this.local = undefined;
      return null;
    }
    this.localBusy = false;
    const items = all.filter((item) => item.pdfs.length);
    this.local = {
      stamp,
      dataDir: location.dataDir,
      items,
      counts: {
        items: all.length,
        withPdf: items.length,
        citationKeys: all.filter((item) => item.citationKeys.length).length,
      },
    };
    return this.local;
  }

  private webZotero() {
    const cache = this.account() ? this.cache() : null;
    if (!cache) return null;
    const stamp = `${cache.userID}:${cache.synced}`;
    if (this.webValue?.stamp !== stamp) {
      const items = webItems(cache);
      this.webValue = {
        stamp,
        items,
        md5s: new Set(items.flatMap((item) => item.remote?.map((file) => file.md5) ?? [])),
      };
    }
    return this.webValue;
  }

  private inAccount(pdf: StoredPdfRecord): boolean {
    if (!pdf.remote) return true;
    const web = this.webZotero();
    return !web || web.md5s.has(pdf.md5 ?? "");
  }

  private zoteroIndex(): ZoteroIndex | null {
    const local = this.localZotero();
    const web = this.webZotero();
    if (!local && !web) return null;
    const stamp = `${local?.stamp ?? ""}|${web?.stamp ?? ""}`;
    if (this.zotero?.stamp === stamp) return this.zotero;
    const index: ZoteroIndex = {
      stamp,
      byKey: new Map(),
      byDoi: new Map(),
      byArxiv: new Map(),
      byTitle: new Map(),
    };
    const add = <K>(map: Map<K, ZoteroItem>, key: K, item: ZoteroItem) => {
      if (!map.has(key)) map.set(key, item);
    };
    for (const item of [...(local?.items ?? []), ...(web?.items ?? [])]) {
      for (const key of item.citationKeys) add(index.byKey, key, item);
      if (item.doi) add(index.byDoi, item.doi, item);
      if (item.arxiv) add(index.byArxiv, item.arxiv, item);
      const title = compact(item.title);
      if (title.length >= 12) {
        const bucket = index.byTitle.get(title);
        if (bucket) bucket.push(item);
        else index.byTitle.set(title, [item]);
      }
    }
    this.zotero = index;
    return this.zotero;
  }

  private isDeclined(file: string, id: string): boolean {
    return (this.declined.get(`${file}|${id}`) ?? 0) > this.now;
  }

  private zoteroItem(index: ZoteroIndex, input: LibraryInput, known: Known) {
    const agrees = (item: ZoteroItem) =>
      (!known.doi || !item.doi || item.doi === known.doi) &&
      (!known.arxiv || !item.arxiv || item.arxiv === known.arxiv);
    const keyed = index.byKey.get(input.key);
    const item =
      (keyed && agrees(keyed) && titleScore(keyed.title, input.fields.title ?? "") >= 0.8
        ? keyed
        : undefined) ??
      (known.doi ? index.byDoi.get(known.doi) : undefined) ??
      (known.arxiv ? index.byArxiv.get(known.arxiv) : undefined) ??
      (index.byTitle.get(known.title) ?? []).find(
        (candidate) =>
          agrees(candidate) && (!known.year || !candidate.year || candidate.year === known.year),
      );
    if (!item) return null;
    const firstId = known.ids[0] ?? "";
    const main = <T>(list: T[], name: (value: T) => string): T | undefined =>
      list.find((value) => !/supp|appendix|slides|poster/i.test(name(value))) ?? list[0];
    const files = item.pdfs.filter((file) => !this.isDeclined(file, firstId));
    const chosenFile = main(files, (file) => NodePath.basename(file));
    if (chosenFile) return { item, file: chosenFile };
    const remote = (item.remote ?? []).filter((file) => !this.isDeclined(file.url, firstId));
    const chosenRemote = main(remote, (file) => file.name);
    return chosenRemote ? { item, remote: chosenRemote } : null;
  }

  private zoteroIds(item: ZoteroItem): string[] {
    return [
      item.doi && `doi:${item.doi}`,
      item.arxiv && `arxiv:${item.arxiv}`,
      titleId(compact(item.title), item.year, null),
    ].filter((id): id is string => Boolean(id));
  }

  private async fromAccount(remote: RemoteFile, item: ZoteroItem, known: Known): Promise<void> {
    const account = this.account();
    const generation = this.generation;
    if (!account || !this.useZotero()) return;
    const firstId = known.ids[0] ?? "";
    const decline = (until: number) => {
      this.declined.set(`${remote.url}|${firstId}`, until);
    };
    const got = await this.download(remote.url, account.key);
    if (got === "unavailable") {
      decline(this.now + RETRY_FAILED);
      return;
    }
    if (got && (this.generation !== generation || !this.useZotero())) {
      this.dropIfUnlinked(got.hash);
      return;
    }
    if (!got) {
      decline(Infinity);
      return;
    }
    const { hash } = got;
    if (this.rejected(known.ids, hash)) {
      this.dropIfUnlinked(hash);
      decline(Infinity);
      return;
    }
    if (!this.stored(hash)) {
      this.save(hash, {
        source: "zotero",
        remote: remote.url,
        md5: remote.md5,
        pages: null,
        text: "pending",
        added: this.now,
      });
    }
    this.link(this.zoteroIds(item), hash, false);
    if (!this.claim(known, hash)) return;
    await this.text(hash);
  }

  private async fromZotero(file: string): Promise<string> {
    const stat = await this.fs.stat(file);
    const row = this.store.getFileHash(file);
    const hash =
      row && row.size === stat.size && row.mtime === stat.mtimeMs
        ? row.hash
        : await sha256File(this.fs, file);
    this.store.saveFileHash(file, { size: stat.size, mtime: stat.mtimeMs, hash });
    const stored = this.stored(hash);
    if (!stored || (stored.source === "zotero" && stored.file !== file)) {
      this.save(hash, {
        file,
        source: "zotero",
        pages: stored?.pages ?? null,
        text: stored?.text ?? "pending",
        added: stored?.added ?? this.now,
      });
    }
    return hash;
  }

  private openalex<T>(route: string): Promise<Outcome<T>> {
    return this.request<T>(
      `https://api.openalex.org/${route}`,
      "application/json",
      async (chunks) => {
        const parts: Buffer[] = [];
        for await (const chunk of chunks) parts.push(Buffer.from(chunk));
        return JSON.parse(Buffer.concat(parts).toString("utf8")) as T;
      },
    );
  }

  private async work(input: LibraryInput, known: Known): Promise<Outcome<Work>> {
    const fields = "select=title,publication_year,doi,open_access,best_oa_location,locations";
    if (known.doi) {
      return known.doi.startsWith("10.48550/")
        ? null
        : this.openalex<Work>(`works/doi:${encodeURIComponent(known.doi)}?${fields}`);
    }
    if (known.arxiv || !known.title) return null;
    const found = await this.openalex<{ results?: Work[] }>(
      `works?search=${encodeURIComponent(plain(input.fields.title ?? ""))}&per_page=5&${fields}`,
    );
    if (!found || found === "unavailable") return found;
    return (
      found.results?.find(
        (work) =>
          titleScore(work.title ?? "", input.fields.title ?? "") >= 0.9 &&
          (!known.year ||
            !work.publication_year ||
            Math.abs(work.publication_year - known.year) <= 1),
      ) ?? null
    );
  }

  private async candidates(input: LibraryInput, known: Known) {
    const found: Candidate[] = [];
    if (known.arxiv) {
      found.push({
        url: `https://export.arxiv.org/pdf/${known.arxiv}`,
        source: "arxiv",
        trusted: true,
      });
    }
    const looked = await this.work(input, known);
    const work = looked === "unavailable" ? null : looked;
    if (work) {
      const locations = [work.best_oa_location, ...(work.locations ?? [])]
        .filter((item): item is Location => Boolean(item))
        .sort(
          (a, b) =>
            Number(b.source?.type === "repository") - Number(a.source?.type === "repository"),
        );
      for (const location of locations) {
        const url = location.pdf_url;
        if (!url) continue;
        const id = ARXIV_URL.exec(url)?.[1];
        if (id) {
          if (!found.some((item) => item.source === "arxiv")) {
            found.push({
              url: `https://export.arxiv.org/pdf/${id}`,
              source: "arxiv",
              trusted: false,
            });
          }
        } else if (!found.some((item) => item.url === url)) {
          found.push({ url, source: "open-access", trusted: false });
        }
      }
      if (work.open_access?.is_oa) {
        for (const url of [
          ...locations.map((item) => item.landing_page_url),
          work.open_access.oa_url,
        ]) {
          if (url && !found.some((item) => item.url === url)) {
            found.push({ url, source: "open-access", trusted: false, page: true });
          }
        }
      }
    }
    const doi =
      known.doi ?? work?.doi?.replace(/^https?:\/\/doi\.org\//i, "").toLowerCase() ?? null;
    return {
      found,
      unavailable: looked === "unavailable",
      landing: doi
        ? `https://doi.org/${doi}`
        : known.arxiv
          ? `https://arxiv.org/abs/${known.arxiv}`
          : null,
    };
  }

  private pdfOnPage(url: string): Promise<Outcome<string>> {
    return this.request<string>(url, "text/html", async (chunks, response, final) => {
      if (!(response.headers.get("content-type") ?? "").includes("html")) return null;
      const decoder = new TextDecoder();
      let html = "";
      for await (const chunk of chunks) {
        html += decoder.decode(chunk, { stream: true });
        if (/<\/head>/i.test(html)) break;
      }
      for (const [tag] of html.matchAll(/<meta\b[^>]*>/gi)) {
        if (!/name=["']citation_pdf_url["']/i.test(tag)) continue;
        const content = /content=["']([^"']+)["']/i.exec(tag)?.[1];
        try {
          if (content) return new URL(content.replace(/&amp;/g, "&"), final).href;
        } catch {
          return null;
        }
      }
      return null;
    });
  }

  private async adopt(
    hash: string,
    source: LibrarySource,
    url: string,
    accepts: (snapshot: PdfSnapshot | null) => boolean,
  ) {
    const stored = this.stored(hash);
    if (!stored) this.save(hash, { source, url, pages: null, text: "pending", added: this.now });
    const snapshot = await this.text(hash);
    if (!accepts(snapshot)) {
      if (stored?.file) this.fs.rmSync(this.own(hash), { force: true });
      else this.dropIfUnlinked(hash);
      return { snapshot, kept: false };
    }
    const latest = this.stored(hash);
    if (latest?.source === "zotero") {
      this.save(hash, {
        source,
        url,
        pages: latest.pages,
        text: latest.text,
        added: latest.added,
      });
    }
    return { snapshot, kept: true };
  }

  private claim(known: Known, hash: string): boolean {
    this.link(known.ids, hash, false);
    if (this.linked(known)?.hash === hash) return true;
    this.dropIfUnlinked(hash);
    return false;
  }

  private async find(input: LibraryInput, known: Known): Promise<void> {
    const { found, landing, unavailable } = await this.candidates(input, known);
    let failed = unavailable;
    for (const candidate of found) {
      if (this.stopped) return;
      const url = candidate.page ? await this.pdfOnPage(candidate.url) : candidate.url;
      if (url === "unavailable") {
        if (this.backingOff(candidate.url)) failed = true;
        continue;
      }
      const got = url ? await this.download(url) : null;
      if (got === "unavailable") {
        if (candidate.source === "arxiv" || (url && this.backingOff(url))) failed = true;
        continue;
      }
      if (!got) continue;
      const { hash } = got;
      if (this.rejected(known.ids, hash)) {
        this.dropIfUnlinked(hash);
        continue;
      }
      const { kept } = await this.adopt(
        hash,
        candidate.source,
        got.url,
        (snapshot) =>
          candidate.trusted ||
          Boolean(snapshot && looksLike(snapshot, input.fields.title ?? "", known.doi)),
      );
      if (!kept || !this.file(hash)) continue;
      this.claim(known, hash);
      return;
    }
    this.missed(known.ids, { at: this.now, landing, ...(failed ? { failed: true } : {}) });
  }

  status(
    inputs: LibraryInput[],
    options: { online: boolean; zotero: boolean; retry?: boolean; poll?: boolean },
  ): { entries: Record<string, LibraryEntry>; pending: number } {
    const entries: Record<string, LibraryEntry> = {};
    if (options.zotero && !options.poll) this.syncZotero();
    const index = options.zotero ? this.zoteroIndex() : null;
    const firstSync = options.zotero && this.queued.has(this.syncId()) && !this.cache();
    let pending = 0;
    for (const input of inputs) {
      const known = identify(input);
      const firstId = known.ids[0] ?? input.id;
      const queue = `find:${firstId}`;
      if (!options.zotero) {
        for (const hash of this.linkedHashes(known.ids)) {
          const pdf = this.stored(hash);
          if (pdf?.source !== "zotero") continue;
          this.store.deleteLinksByHash(hash);
          if (!pdf.file) this.forget(hash);
        }
      }
      const found = this.linked(known);
      if (found) {
        const { pdf } = found;
        if (pdf.text === "pending") {
          pending++;
          this.enqueue(
            "local",
            `text:${found.hash}`,
            async () => {
              await this.text(found.hash);
            },
            () => {
              const latest = this.stored(found.hash);
              if (latest) this.save(found.hash, { ...latest, text: "none" });
            },
          );
        }
        entries[input.id] = {
          pdf: {
            hash: found.hash,
            source: pdf.source,
            pages: pdf.pages,
            text: pdf.text,
            ...(pdf.url ? { url: pdf.url } : {}),
          },
          find: null,
          landing: null,
        };
        continue;
      }
      const match = index && known.ids.length ? this.zoteroItem(index, input, known) : null;
      if (match) {
        pending++;
        entries[input.id] = { pdf: null, find: "waiting", landing: null };
        if ("remote" in match && match.remote) {
          const remoteFile = match.remote;
          this.enqueue(
            "account",
            `zotero:${firstId}`,
            () => this.fromAccount(remoteFile, match.item, known),
            () => {
              this.declined.set(`${remoteFile.url}|${firstId}`, this.now + RETRY_FAILED);
            },
          );
          continue;
        }
        const localFile = match.file;
        if (localFile) {
          const decline = () => {
            this.declined.set(`${localFile}|${firstId}`, Infinity);
          };
          this.enqueue(
            "local",
            `zotero:${firstId}`,
            async () => {
              if (!this.useZotero()) return;
              const hash = await this.fromZotero(localFile);
              if (this.rejected(known.ids, hash)) {
                decline();
                return;
              }
              this.link([...new Set([...known.ids, ...this.zoteroIds(match.item)])], hash, false);
              await this.text(hash);
            },
            decline,
          );
        }
        continue;
      }
      if ((firstSync || (options.zotero && this.localBusy)) && known.ids.length) {
        pending++;
        entries[input.id] = { pdf: null, find: "waiting", landing: null };
        continue;
      }
      const landing = known.doi
        ? `https://doi.org/${known.doi}`
        : known.arxiv
          ? `https://arxiv.org/abs/${known.arxiv}`
          : null;
      if (!options.online) {
        entries[input.id] = { pdf: null, find: "off", landing };
        continue;
      }
      if (!known.doi && !known.arxiv && !input.check) {
        pending++;
        entries[input.id] = { pdf: null, find: "waiting", landing: null };
        continue;
      }
      if (!known.ids.length) {
        entries[input.id] = { pdf: null, find: "unidentified", landing: null };
        continue;
      }
      const missed = options.retry ? null : this.miss(known.ids);
      if (
        missed &&
        (missed.failed
          ? options.poll || this.now - missed.at < RETRY_FAILED
          : this.now - missed.at < RETRY)
      ) {
        entries[input.id] = {
          pdf: null,
          find: missed.failed
            ? "unreachable"
            : missed.removed
              ? "removed"
              : known.doi || known.arxiv || missed.landing
                ? "paywalled"
                : "unidentified",
          landing: missed.landing,
        };
        continue;
      }
      pending++;
      this.enqueue(
        "online",
        queue,
        () => this.find(input, known),
        () => this.missed(known.ids, { at: this.now, landing, failed: true }),
      );
      entries[input.id] = {
        pdf: null,
        find: this.lanes.online.active === queue ? "searching" : "waiting",
        landing,
      };
    }
    return { entries, pending };
  }

  private keep(hash: string, bytes: Uint8Array): void {
    const file = this.own(hash);
    if (!this.fs.existsSync(file)) {
      const temporary = NodePath.join(this.dir, "files", `.${this.fs.randomId()}.tmp`);
      this.fs.writeFileSync(temporary, bytes);
      this.fs.renameSync(temporary, file);
    }
    const stored = this.stored(hash);
    if (!stored || stored.source === "zotero") {
      this.save(hash, {
        source: "author",
        pages: stored?.pages ?? null,
        text: stored?.text ?? "pending",
        added: this.now,
      });
    }
  }

  async add(
    bytes: Uint8Array,
    inputs: LibraryInput[],
    target?: string,
  ): Promise<{ entry: string | null; hash?: string }> {
    if (!isPdf(bytes)) throw httpError("This file is not a PDF.", 400);
    const hash = NodeCrypto.createHash("sha256").update(bytes).digest("hex");
    let input = target ? inputs.find((item) => item.id === target) : undefined;
    if (target && !input) {
      throw httpError("This entry is no longer in the bibliography. Refresh the library.", 404);
    }
    if (input && !identify(input).ids.length) {
      throw httpError(
        "Add a DOI, arXiv identifier, author or year to this entry to keep a PDF for it.",
        400,
      );
    }
    this.keep(hash, bytes);
    if (!input) {
      const snapshot = await this.text(hash);
      input =
        (snapshot &&
          matchPdf(
            snapshot,
            inputs.filter((item) => !this.rejected(identify(item).ids, hash)),
          )) ||
        undefined;
      if (!input) {
        this.dropIfUnlinked(hash);
        return { entry: null };
      }
      this.keep(hash, bytes);
    }
    const known = identify(input);
    const replaced = this.linkedHashes(known.ids).filter((other) => other !== hash);
    for (const id of known.ids) this.store.deleteRejected(id, hash);
    this.link(known.ids, hash, true);
    for (const other of new Set(replaced)) this.dropIfUnlinked(other);
    this.enqueue(
      "local",
      `text:${hash}`,
      async () => {
        await this.text(hash);
      },
      () => {},
    );
    return { entry: input.id, hash };
  }

  async addFrom(url: string, input: LibraryInput): Promise<{ hash: string; pages: number | null }> {
    const known = identify(input);
    const refuse = (message: string) => httpError(message, 400);
    if (!known.ids.length) {
      throw refuse(
        "This entry has no DOI, arXiv identifier, author or year to keep a PDF for. Tell the author.",
      );
    }
    if (this.linked(known)) throw refuse(`${input.key} already has a PDF in the library.`);
    const got = await this.download(url);
    if (got === "unavailable") {
      throw refuse("Could not reach that address. Try again later or find another copy.");
    }
    if (!got) {
      throw refuse(
        "That address gave no PDF: it may need a browser or a sign-in, or not be a public web address. Find a direct link to an openly available PDF.",
      );
    }
    const { hash } = got;
    if (this.rejected(known.ids, hash)) {
      this.dropIfUnlinked(hash);
      throw refuse("The author took this PDF away from this work as not being it.");
    }
    const { snapshot, kept } = await this.adopt(hash, "agent", got.url, (extracted) =>
      Boolean(
        extracted &&
        looksLike(
          { ...extracted, lines: extracted.lines.filter((line) => line.page === 0) },
          input.fields.title ?? "",
          known.doi,
        ),
      ),
    );
    if (!kept) {
      throw refuse(
        snapshot
          ? "The first page of this PDF shows neither the work's full title nor its DOI, so it was not kept. Find a copy of this work itself."
          : "This PDF has no selectable text, so Papilot cannot check that it is the work. Tell the author, who can add it in Library.",
      );
    }
    if (!this.claim(known, hash)) throw refuse(`${input.key} already has a PDF in the library.`);
    return { hash, pages: this.stored(hash)?.pages ?? null };
  }

  remove(input: LibraryInput): void {
    const known = identify(input);
    const found = this.linked(known);
    if (!found) return;
    const firstId = known.ids[0] ?? "";
    if (found.pdf.source === "zotero") {
      this.declined.set(`${found.pdf.file ?? found.pdf.remote}|${firstId}`, Infinity);
    }
    for (const id of known.ids) {
      this.store.addRejected(id, found.hash);
      this.store.deleteLink(id, found.hash);
    }
    this.missed(known.ids, {
      at: this.now,
      landing: known.doi
        ? `https://doi.org/${known.doi}`
        : known.arxiv
          ? `https://arxiv.org/abs/${known.arxiv}`
          : null,
      removed: true,
    });
    this.dropIfUnlinked(found.hash);
  }

  private account(): ZoteroAccount | null {
    if (this.accountValue === undefined) this.accountValue = this.accounts.account();
    return this.accountValue;
  }

  private cache(): ZoteroWebCache | null {
    if (this.cacheValue === undefined) this.cacheValue = this.accounts.cache();
    return this.cacheValue;
  }

  private readonly zoteroGet: Get = (url, key) =>
    this.request(
      url,
      "application/json",
      async (chunks, response) => {
        const parts: Buffer[] = [];
        for await (const chunk of chunks) parts.push(Buffer.from(chunk));
        return {
          body: JSON.parse(Buffer.concat(parts).toString("utf8")) as unknown,
          headers: response.headers,
        };
      },
      key,
    );

  private syncId(): string {
    return `zotero-sync:${this.generation}`;
  }

  syncZotero(): void {
    const account = this.account();
    const generation = this.generation;
    if (!account) return;
    this.enqueue(
      "account",
      this.syncId(),
      async () => {
        const { cache, problem } = await syncAccount(
          account,
          this.cache(),
          this.zoteroGet,
          this.now,
        );
        if (this.generation !== generation) return;
        this.syncProblem = problem;
        if (cache) {
          this.accounts.saveCache(cache);
          this.cacheValue = cache;
        }
      },
      () => {
        this.syncProblem = "unreachable";
      },
    );
  }

  async connectZotero(key: string): Promise<void> {
    const trimmed = key.trim();
    if (!/^[A-Za-z0-9]+$/.test(trimmed)) {
      throw httpError("Zotero does not accept this key. Check it and try again.", 400);
    }
    const account = await checkKey(trimmed, this.zoteroGet, this.clock);
    this.disconnectZotero();
    this.accounts.save(account);
    this.accountValue = account;
    this.syncZotero();
  }

  disconnectZotero(): void {
    this.generation++;
    this.accounts.remove();
    this.accountValue = null;
    this.cacheValue = null;
    this.syncProblem = null;
    for (const { hash, record } of this.store.allPdfs()) {
      if (record.source === "zotero" && !record.file) this.forget(hash);
    }
    for (const key of this.declined.keys()) {
      if (key.startsWith(API)) this.declined.delete(key);
    }
  }

  zoteroStatus(sync = false): ZoteroStatus {
    if (sync) this.syncZotero();
    const location = this.zoteroLocation();
    const local = location ? this.localZotero(location) : null;
    const chosen = this.zoteroDir();
    const account = this.account();
    const cache = this.cache();
    return {
      local: {
        chosen,
        ...(!location
          ? { state: "missing" as const }
          : this.localBusy
            ? { state: "busy" as const, dataDir: location.dataDir }
            : local?.dataDir === location.dataDir
              ? { state: "ready" as const, dataDir: local.dataDir, ...local.counts }
              : { state: "unreadable" as const, dataDir: location.dataDir }),
      },
      account: account
        ? {
            username: account.username,
            libraries: webCounts(cache),
            syncing: this.queued.has(this.syncId()),
            synced: cache?.synced ?? null,
            problem: this.syncProblem,
          }
        : null,
      use: this.useZotero(),
    };
  }

  private zoteroDir(): string | null {
    return this.store.getSetting("zoteroDir");
  }

  private zoteroLocation(): ZoteroLocation | null {
    const found = this.zoteroReader.find();
    const chosen = this.zoteroDir();
    if (!chosen) return found;
    return this.fs.existsSync(NodePath.join(chosen, "zotero.sqlite"))
      ? { dataDir: chosen, base: found?.base ?? null }
      : null;
  }

  setZoteroDir(dir: string | null): void {
    if (dir === null) {
      this.store.deleteSetting("zoteroDir");
      return;
    }
    const folder = NodePath.resolve(dir.trim().replace(/^~(?=$|[\\/])/, this.fs.homedir()));
    if (!this.fs.existsSync(NodePath.join(folder, "zotero.sqlite"))) {
      throw httpError(
        "This folder has no zotero.sqlite. Choose Zotero's data directory, the folder with zotero.sqlite and storage.",
        400,
      );
    }
    this.store.setSetting("zoteroDir", folder);
  }

  useZotero(): boolean {
    return this.store.getSetting("zotero") !== "off";
  }

  setUseZotero(use: boolean): void {
    this.store.setSetting("zotero", use ? "on" : "off");
    if (use) return;
    for (const { hash, record } of this.store.allPdfs()) {
      if (record.source !== "zotero") continue;
      this.store.deleteLinksByHash(hash);
      if (!record.file) this.forget(hash);
    }
  }

  pdfOf(input: LibraryInput): { hash: string; pdf: StoredPdfRecord; file: string } | null {
    return this.linked(identify(input));
  }
}
