// @effect-diagnostics nodeBuiltinImport:off -- Uses node:path for account/cache filenames.
import * as NodePath from "node:path";
import type {
  Clock,
  FileSystem,
  ZoteroAccount,
  ZoteroAccountPersistence,
  ZoteroFacts,
  ZoteroWebCache,
  ZoteroWebLibrary,
} from "./deps.ts";
import { nodeClock, nodeFileSystem } from "./node.ts";
import { httpError, type ZoteroItem } from "./types.ts";
import { itemFacts } from "./zotero.ts";

export const API = "https://api.zotero.org";
export const API_HOST = "api.zotero.org";

export type Account = ZoteroAccount;
export type WebLibrary = ZoteroWebLibrary;
export type WebCache = ZoteroWebCache;

export type Get = (
  url: string,
  key: string,
) => Promise<{ body: unknown; headers: Headers } | null | "unavailable">;

export type SyncProblem = "revoked" | "unreachable";

interface KeyInfo {
  userID?: number;
  username?: string;
  displayName?: string;
  access?: {
    user?: { library?: boolean };
    groups?: Record<string, { library?: boolean }>;
  };
}

interface ApiItem {
  data?: Record<string, unknown> & { key?: string; itemType?: string; deleted?: unknown };
}

const PAGE = 100;

const text = (value: unknown) => (typeof value === "string" && value ? value : undefined);

export class AccountStore implements ZoteroAccountPersistence {
  private readonly dir: string;
  private readonly fs: FileSystem;

  constructor(dir: string, fs: FileSystem = nodeFileSystem()) {
    this.dir = dir;
    this.fs = fs;
  }

  private get accountFile(): string {
    return NodePath.join(this.dir, "zotero-account.json");
  }

  private get cacheFile(): string {
    return NodePath.join(this.dir, "zotero-account-items.json");
  }

  private writeJson(file: string, value: unknown): void {
    const temporary = `${file}.${this.fs.randomId().slice(0, 8)}.tmp`;
    this.fs.writeFileSync(temporary, JSON.stringify(value), { mode: 0o600 });
    this.fs.renameSync(temporary, file);
  }

  private readJson<T>(file: string): T | null {
    try {
      return JSON.parse(this.fs.readFileSync(file, "utf8")) as T;
    } catch {
      return null;
    }
  }

  account(): Account | null {
    return this.readJson<Account>(this.accountFile);
  }

  cache(): WebCache | null {
    return this.readJson<WebCache>(this.cacheFile);
  }

  save(account: Account): void {
    this.fs.rmSync(this.cacheFile, { force: true });
    this.writeJson(this.accountFile, account);
  }

  saveCache(cache: WebCache): void {
    this.writeJson(this.cacheFile, cache);
  }

  remove(): void {
    this.fs.rmSync(this.accountFile, { force: true });
    this.fs.rmSync(this.cacheFile, { force: true });
  }
}

export async function checkKey(
  key: string,
  get: Get,
  clock: Clock = nodeClock(),
): Promise<Account> {
  const info = await get(`${API}/keys/current`, key);
  if (info === "unavailable") {
    throw httpError("Could not reach zotero.org. Try again.", 502);
  }
  const body = info?.body as KeyInfo | undefined;
  if (!body?.userID) {
    throw httpError("Zotero does not accept this key. Check it and try again.", 400);
  }
  const groups = Object.values(body.access?.groups ?? {}).some((group) => group.library);
  if (!body.access?.user?.library && !groups) {
    throw httpError("This key cannot read any library. Create one with library access.", 400);
  }
  return {
    key,
    userID: body.userID,
    username: body.username || body.displayName || String(body.userID),
    savedAt: clock.now(),
  };
}

function facts(data: Record<string, unknown>): ZoteroFacts {
  const title =
    text(data.title) ?? text(data.caseName) ?? text(data.nameOfAct) ?? text(data.subject);
  const doi = text(data.DOI);
  const date = text(data.date);
  const url = text(data.url);
  const extra = text(data.extra);
  const citationKey = text(data.citationKey);
  const archiveID = text(data.archiveID);
  const number = text(data.number) ?? text(data.reportNumber);
  return itemFacts({
    ...(title !== undefined ? { title } : {}),
    ...(doi !== undefined ? { DOI: doi } : {}),
    ...(date !== undefined ? { date } : {}),
    ...(url !== undefined ? { url } : {}),
    ...(extra !== undefined ? { extra } : {}),
    ...(citationKey !== undefined ? { citationKey } : {}),
    ...(archiveID !== undefined ? { archiveID } : {}),
    ...(number !== undefined ? { number } : {}),
  });
}

function apply(library: WebLibrary, item: ApiItem): void {
  const data = item.data;
  const key = text(data?.key);
  if (!data || !key) return;
  delete library.items[key];
  delete library.files[key];
  if (data.deleted) return;
  if (data.itemType === "attachment") {
    const parent = text(data.parentItem);
    const md5 = text(data.md5);
    if (
      parent &&
      data.contentType === "application/pdf" &&
      (data.linkMode === "imported_file" || data.linkMode === "imported_url") &&
      md5
    ) {
      library.files[key] = {
        parent,
        name: text(data.filename) ?? text(data.title) ?? key,
        md5,
      };
    }
    return;
  }
  if (data.itemType === "note" || data.itemType === "annotation") return;
  library.items[key] = facts(data);
}

async function syncLibrary(
  target: { prefix: string; name: string | null },
  old: WebLibrary | undefined,
  key: string,
  get: Get,
): Promise<{ library: WebLibrary; failed: "refused" | "unavailable" | null }> {
  const since = old?.version ?? 0;
  const library: WebLibrary = {
    prefix: target.prefix,
    name: target.name,
    version: since,
    items: since ? { ...old?.items } : {},
    files: since ? { ...old?.files } : {},
  };
  let version: number | null = null;
  let complete = true;
  let start = 0;
  let failed: "refused" | "unavailable" | null = null;
  for (;;) {
    const page = await get(
      `${API}/${target.prefix}/items?since=${since}&includeTrashed=1&limit=${PAGE}&start=${start}`,
      key,
    );
    if (!page || page === "unavailable") {
      complete = false;
      failed = page ? "unavailable" : "refused";
      break;
    }
    const at = Number(page.headers.get("last-modified-version"));
    if (version === null) version = at;
    else if (at !== version) complete = false;
    const items = Array.isArray(page.body) ? (page.body as ApiItem[]) : [];
    for (const item of items) apply(library, item);
    start += items.length;
    const total = Number(page.headers.get("total-results"));
    if (!items.length || (Number.isFinite(total) && start >= total)) break;
  }
  if (complete && since) {
    const deleted = await get(`${API}/${target.prefix}/deleted?since=${since}`, key);
    if (!deleted || deleted === "unavailable") {
      complete = false;
      failed = deleted ? "unavailable" : "refused";
    } else {
      for (const removed of (deleted.body as { items?: string[] }).items ?? []) {
        delete library.items[removed];
        delete library.files[removed];
      }
    }
  }
  if (complete && version !== null && Number.isFinite(version)) library.version = version;
  return { library, failed };
}

export async function syncAccount(
  account: Account,
  previous: WebCache | null,
  get: Get,
  now = nodeClock().now(),
): Promise<{ cache: WebCache | null; problem: SyncProblem | null }> {
  const old = previous?.userID === account.userID ? previous : null;
  const keep = (problem: SyncProblem) => ({ cache: old, problem });
  const info = await get(`${API}/keys/current`, account.key);
  if (info === "unavailable") return keep("unreachable");
  const access = (info?.body as KeyInfo | undefined)?.access;
  if (!info || !access) return keep("revoked");
  const targets: { prefix: string; name: string | null }[] = access.user?.library
    ? [{ prefix: `users/${account.userID}`, name: null }]
    : [];
  if (Object.values(access.groups ?? {}).some((group) => group.library)) {
    for (let start = 0; ;) {
      const page = await get(
        `${API}/users/${account.userID}/groups?limit=${PAGE}&start=${start}`,
        account.key,
      );
      if (page === "unavailable") return keep("unreachable");
      const groups = Array.isArray(page?.body)
        ? (page.body as { id?: number; data?: { name?: string } }[])
        : [];
      for (const group of groups) {
        if (
          group.id &&
          (access.groups?.all?.library || access.groups?.[String(group.id)]?.library)
        ) {
          targets.push({
            prefix: `groups/${group.id}`,
            name: group.data?.name || String(group.id),
          });
        }
      }
      start += groups.length;
      const total = Number(page?.headers.get("total-results"));
      if (!groups.length || !Number.isFinite(total) || start >= total) break;
    }
  }
  const libraries: WebLibrary[] = [];
  let problem: SyncProblem | null = null;
  for (const target of targets) {
    const { library, failed } = await syncLibrary(
      target,
      old?.libraries.find((item) => item.prefix === target.prefix),
      account.key,
      get,
    );
    libraries.push(library);
    if (failed === "unavailable") problem = "unreachable";
  }
  return { cache: { userID: account.userID, libraries, synced: now }, problem };
}

export function webItems(cache: WebCache | null): ZoteroItem[] {
  const items: ZoteroItem[] = [];
  for (const library of cache?.libraries ?? []) {
    const files = new Map<string, { key: string; name: string; md5: string }[]>();
    for (const [key, file] of Object.entries(library.files)) {
      const bucket = files.get(file.parent);
      const entry = { key, name: file.name, md5: file.md5 };
      if (bucket) bucket.push(entry);
      else files.set(file.parent, [entry]);
    }
    for (const [key, item] of Object.entries(library.items)) {
      const stored = files.get(key);
      if (stored) {
        items.push({
          key: `${library.prefix}/${key}`,
          ...item,
          pdfs: [],
          remote: stored.map((file) => ({
            url: `${API}/${library.prefix}/items/${file.key}/file`,
            name: file.name,
            md5: file.md5,
          })),
        });
      }
    }
  }
  return items;
}

export function webCounts(
  cache: WebCache | null,
): { name: string | null; items: number; withPdf: number; citationKeys: number }[] {
  return (cache?.libraries ?? []).map((library) => {
    const parents = new Set(Object.values(library.files).map((file) => file.parent));
    const items = Object.entries(library.items);
    return {
      name: library.name,
      items: items.length,
      withPdf: items.filter(([key]) => parents.has(key)).length,
      citationKeys: items.filter(([, item]) => item.citationKeys.length).length,
    };
  });
}
