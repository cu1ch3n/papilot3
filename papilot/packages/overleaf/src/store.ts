// @effect-diagnostics nodeBuiltinImport:off cryptoRandomUUID:off -- Default file-backed OverleafPersistence implementation with injected fs and clock.
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";
import { blobHash, TEMP_FILE_WRITE_FLAGS } from "./files.ts";
import {
  JournalError,
  LEGACY_EXCLUDED_PREFIX,
  nodeFileSystem,
  systemClock,
  type Account,
  type Base,
  type BaseEntry,
  type CookieDelta,
  type ExcludedEntities,
  type Link,
  type OverleafClock,
  type OverleafFileSystem,
  type OverleafPersistence,
  type PendingMove,
  type StoredAuthors,
  type StoredConflict,
  type SyncStateSnapshot,
} from "./types.ts";

export type { Account, Base, BaseEntry, Link, StoredAuthors, StoredConflict };

export interface OverleafStoreOptions {
  fs?: OverleafFileSystem | undefined;
  clock?: OverleafClock | undefined;
}

// Persists Overleaf sessions (0o600), links, content-addressed base snapshots,
// author attribution, conflicts, and backups outside the paper folder.
export class OverleafStore implements OverleafPersistence {
  readonly root: string;
  private readonly fs: OverleafFileSystem;
  private readonly clock: OverleafClock;
  readonly textHash = blobHash;

  constructor(root: string, options: OverleafStoreOptions = {}) {
    this.root = root;
    this.fs = options.fs ?? nodeFileSystem;
    this.clock = options.clock ?? systemClock;
  }

  private writeAtomic(file: string, content: string) {
    this.fs.mkdirSync(NodePath.dirname(file), { recursive: true, mode: 0o700 });
    const temporary = `${file}.${NodeCrypto.randomUUID().slice(0, 8)}.tmp`;
    let created = false;
    try {
      created = true;
      this.fs.writeFileSync(temporary, content, { mode: 0o600, fsync: true });
      this.fs.renameSync(temporary, file);
      created = false;
      this.fs.fsyncDirSync?.(NodePath.dirname(file));
    } finally {
      if (created) {
        try {
          this.fs.rmSync(temporary, { force: true });
        } catch {
          // Best-effort cleanup of partial temp file.
        }
      }
    }
  }

  private writeJson(file: string, value: unknown) {
    this.writeAtomic(file, JSON.stringify(value));
  }

  private readJson<T>(file: string): T | undefined {
    try {
      return JSON.parse(this.fs.readTextFileSync(file)) as T;
    } catch {
      return undefined;
    }
  }

  private get accountsFile() {
    return NodePath.join(this.root, "accounts.json");
  }

  accounts() {
    return this.readJson<Record<string, Account>>(this.accountsFile) || {};
  }

  account(origin: string) {
    return this.accounts()[origin];
  }

  saveAccount(account: Account) {
    this.writeJson(this.accountsFile, { ...this.accounts(), [account.origin]: account });
  }

  removeAccount(origin: string) {
    const accounts = this.accounts();
    delete accounts[origin];
    this.writeJson(this.accountsFile, accounts);
  }

  /** Merges changed cookies into the latest stored jar unless the account changed. */
  updateCookies(account: Account, delta?: CookieDelta) {
    const current = this.account(account.origin);
    if (current?.userId !== account.userId) return;
    const merged = delta ? { ...current.cookies } : { ...account.cookies };
    if (delta) {
      for (const name of delta.deleted) delete merged[name];
      Object.assign(merged, delta.set);
    }
    this.saveAccount({ ...current, cookies: merged });
    // Sync the merged jar back so this caller picks up rotations from other syncs.
    for (const key of Object.keys(account.cookies)) {
      if (!(key in merged)) delete account.cookies[key];
    }
    Object.assign(account.cookies, merged);
  }

  private dir(id: string) {
    if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error("Invalid link.");
    return NodePath.join(this.root, "links", id);
  }

  links(): Link[] {
    let ids: string[] = [];
    try {
      ids = this.fs.readdirSync(NodePath.join(this.root, "links"));
    } catch {
      return [];
    }
    return ids
      .filter((id) => /^[a-f0-9-]{36}$/.test(id))
      .map((id) => this.readJson<Link>(NodePath.join(this.dir(id), "link.json")))
      .filter((link): link is Link => Boolean(link));
  }

  link(id: string) {
    return this.readJson<Link>(NodePath.join(this.dir(id), "link.json"));
  }

  createLink(value: Omit<Link, "id" | "createdAt">): Link {
    const link: Link = { ...value, id: NodeCrypto.randomUUID(), createdAt: this.clock.now() };
    this.writeJson(NodePath.join(this.dir(link.id), "link.json"), link);
    return link;
  }

  saveLink(link: Link) {
    this.writeJson(NodePath.join(this.dir(link.id), "link.json"), link);
  }

  removeLink(id: string) {
    this.fs.rmSync(this.dir(id), { recursive: true, force: true });
  }

  private parseExcluded(raw: unknown): ExcludedEntities {
    if (Array.isArray(raw)) {
      const migrated: ExcludedEntities = {};
      for (const item of raw) {
        if (typeof item === "string" && item) {
          migrated[`${LEGACY_EXCLUDED_PREFIX}${item.toLowerCase()}`] = {
            path: item,
            mode: "skip-remote-only",
            reason: "legacy",
          };
        }
      }
      return migrated;
    }
    if (!raw || typeof raw !== "object") return {};
    return raw as ExcludedEntities;
  }

  private readJsonStrict<T>(file: string): { exists: true; value: T } | { exists: false } {
    let raw: string;
    try {
      raw = this.fs.readTextFileSync(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { exists: false };
      throw new JournalError(
        `Could not read sync journal (${NodePath.basename(file)}): ${(error as Error).message}`,
      );
    }
    try {
      return { exists: true, value: JSON.parse(raw) as T };
    } catch (error) {
      throw new JournalError(
        `Sync journal (${NodePath.basename(file)}) is unreadable or corrupt: ${(error as Error).message}`,
      );
    }
  }

  private parsePendingMoves(raw: unknown): PendingMove[] | undefined {
    if (!Array.isArray(raw)) return undefined;
    const valid = raw.filter(
      (item): item is PendingMove =>
        Boolean(item) &&
        typeof item === "object" &&
        typeof (item as PendingMove).id === "string" &&
        typeof (item as PendingMove).from === "string" &&
        typeof (item as PendingMove).to === "string",
    );
    return valid.length ? valid : undefined;
  }

  syncState(id: string): SyncStateSnapshot {
    const dir = this.dir(id);
    const journalResult = this.readJsonStrict<{
      version?: number;
      base?: Base;
      excluded?: unknown;
      pendingMoves?: unknown;
    }>(NodePath.join(dir, "sync-state.json"));
    // Authoritative journal: enter legacy migration ONLY on a confirmed ENOENT.
    if (journalResult.exists) {
      const journal = journalResult.value;
      if (
        !journal ||
        typeof journal !== "object" ||
        !journal.base ||
        typeof journal.base !== "object"
      ) {
        throw new JournalError("Sync journal (sync-state.json) failed validation.");
      }
      const pendingMoves = this.parsePendingMoves(journal.pendingMoves);
      return {
        base: journal.base,
        excluded: this.parseExcluded(journal.excluded),
        ...(pendingMoves ? { pendingMoves } : {}),
      };
    }
    const legacyBase = this.readJsonStrict<Base>(NodePath.join(dir, "base.json"));
    if (legacyBase.exists && (!legacyBase.value || typeof legacyBase.value !== "object")) {
      throw new JournalError("Legacy base.json failed validation.");
    }
    const legacyExcluded = this.readJsonStrict<unknown>(NodePath.join(dir, "excluded.json"));
    return {
      base: legacyBase.exists ? legacyBase.value : {},
      excluded: legacyExcluded.exists ? this.parseExcluded(legacyExcluded.value) : {},
    };
  }

  private migrateLegacyFiles(dir: string) {
    let migratedAny = false;
    for (const legacyFile of ["base.json", "excluded.json"]) {
      const full = NodePath.join(dir, legacyFile);
      if (!this.fs.existsSync(full)) continue;
      try {
        this.fs.renameSync(full, `${full}.migrated`);
        migratedAny = true;
      } catch {
        // Non-fatal migration rename.
      }
    }
    if (migratedAny) this.fs.fsyncDirSync?.(dir);
  }

  saveSyncState(
    id: string,
    state: SyncStateSnapshot,
    texts: Map<string, string>,
    authors?: { value: StoredAuthors; texts: Map<string, string> },
  ) {
    const dir = this.dir(id);
    const objects = NodePath.join(dir, "objects");
    this.fs.mkdirSync(objects, { recursive: true, mode: 0o700 });
    const wanted = new Set<string>();
    const keep = (hash: string, text: string | undefined) => {
      wanted.add(hash);
      const target = NodePath.join(objects, hash);
      if (text !== undefined && !this.fs.existsSync(target)) this.writeAtomic(target, text);
    };
    for (const [key, entry] of Object.entries(state.base)) {
      if (entry.kind === "doc") {
        keep(entry.hash, texts.get(key) ?? (entry.path ? texts.get(entry.path) : undefined));
      }
    }
    if (authors) {
      for (const [hash, text] of authors.texts) keep(hash, text);
      this.writeJson(NodePath.join(dir, "authors.json"), authors.value);
    } else {
      for (const entry of Object.values(this.authors(id)?.docs ?? {})) wanted.add(entry.hash);
    }
    this.writeJson(NodePath.join(dir, "sync-state.json"), {
      version: 1,
      base: state.base,
      excluded: state.excluded,
      ...(state.pendingMoves?.length ? { pendingMoves: state.pendingMoves } : {}),
    });
    this.migrateLegacyFiles(dir);
    for (const name of this.fs.readdirSync(objects)) {
      if (!wanted.has(name)) this.fs.rmSync(NodePath.join(objects, name), { force: true });
    }
  }

  base(id: string): Base {
    return this.syncState(id).base;
  }

  baseText(id: string, hash: string) {
    try {
      return this.fs.readTextFileSync(NodePath.join(this.dir(id), "objects", hash));
    } catch {
      return undefined;
    }
  }

  saveBase(
    id: string,
    base: Base,
    texts: Map<string, string>,
    authors?: { value: StoredAuthors; texts: Map<string, string> },
  ) {
    const existing = this.syncState(id);
    this.saveSyncState(id, { ...existing, base }, texts, authors);
  }

  authors(id: string) {
    return this.readJson<StoredAuthors>(NodePath.join(this.dir(id), "authors.json"));
  }

  conflicts(id: string) {
    return this.readJson<StoredConflict[]>(NodePath.join(this.dir(id), "conflicts.json")) || [];
  }

  saveConflicts(id: string, conflicts: StoredConflict[]) {
    this.writeJson(NodePath.join(this.dir(id), "conflicts.json"), conflicts);
  }

  excluded(id: string): ExcludedEntities {
    return this.syncState(id).excluded;
  }

  saveExcluded(id: string, excluded: ExcludedEntities) {
    const existing = this.syncState(id);
    this.saveSyncState(id, { ...existing, excluded }, new Map());
  }

  /** Stores a copy of a local file replaced by Overleaf's version using exclusive create + collision retry. */
  backup(id: string, data: Buffer) {
    const folder = NodePath.join(this.dir(id), "backups");
    this.fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
    for (let attempt = 0; attempt < 32; attempt++) {
      const name = NodeCrypto.randomUUID();
      try {
        this.fs.writeFileSync(NodePath.join(folder, name), data, {
          mode: 0o600,
          flag: TEMP_FILE_WRITE_FLAGS,
          fsync: true,
        });
        this.fs.fsyncDirSync?.(folder);
        return name;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
        throw error;
      }
    }
    throw new Error("Could not allocate a unique backup file.");
  }

  readBackup(id: string, name: string) {
    if (!/^[a-f0-9-]{36}$/.test(name)) return null;
    try {
      return this.fs.readFileSync(NodePath.join(this.dir(id), "backups", name));
    } catch {
      return null;
    }
  }

  removeBackup(id: string, name: string) {
    if (/^[a-f0-9-]{36}$/.test(name)) {
      this.fs.rmSync(NodePath.join(this.dir(id), "backups", name), { force: true });
    }
  }
}

export { OverleafStore as FileOverleafStore };
