// @effect-diagnostics nodeBuiltinImport:off cryptoRandomUUID:off -- Default file-backed OverleafPersistence implementation with injected fs and clock.
import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";
import { blobHash } from "./files.ts";
import {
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

  syncState(id: string): SyncStateSnapshot {
    const dir = this.dir(id);
    const journal = this.readJson<{ version?: number; base?: Base; excluded?: unknown }>(
      NodePath.join(dir, "sync-state.json"),
    );
    // Authoritative journal: if a valid sync-state.json exists, ignore legacy files entirely.
    if (
      journal &&
      typeof journal === "object" &&
      journal.base &&
      typeof journal.base === "object"
    ) {
      return {
        base: journal.base,
        excluded: this.parseExcluded(journal.excluded),
      };
    }
    const legacyBase = this.readJson<Base>(NodePath.join(dir, "base.json")) ?? {};
    const legacyExcluded = this.parseExcluded(
      this.readJson<unknown>(NodePath.join(dir, "excluded.json")),
    );
    return { base: legacyBase, excluded: legacyExcluded };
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
      if (text !== undefined && !this.fs.existsSync(target)) {
        this.writeAtomic(target, text);
      }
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
    // Single atomic commit point for base + excluded (temp + file fsync + rename + dir fsync).
    this.writeJson(NodePath.join(dir, "sync-state.json"), {
      version: 1,
      base: state.base,
      excluded: state.excluded,
    });
    // Migrate standalone legacy files once by renaming to *.migrated (never deleting).
    let migratedAny = false;
    for (const legacyFile of ["base.json", "excluded.json"]) {
      const full = NodePath.join(dir, legacyFile);
      if (this.fs.existsSync(full)) {
        try {
          this.fs.renameSync(full, `${full}.migrated`);
          migratedAny = true;
        } catch {
          // Non-fatal migration rename.
        }
      }
    }
    if (migratedAny) this.fs.fsyncDirSync?.(dir);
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
    const existingExcluded = this.excluded(id);
    this.saveSyncState(id, { base, excluded: existingExcluded }, texts, authors);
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
    const existingBase = this.base(id);
    this.writeJson(NodePath.join(this.dir(id), "sync-state.json"), {
      version: 1,
      base: existingBase,
      excluded,
    });
    const legacyExcluded = NodePath.join(this.dir(id), "excluded.json");
    if (this.fs.existsSync(legacyExcluded)) {
      try {
        this.fs.rmSync(legacyExcluded, { force: true });
      } catch {
        // Non-fatal cleanup.
      }
    }
  }

  /** Stores a copy of a local file replaced by Overleaf's version. */
  backup(id: string, data: Buffer) {
    const name = NodeCrypto.randomUUID();
    const folder = NodePath.join(this.dir(id), "backups");
    this.fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
    this.fs.writeFileSync(NodePath.join(folder, name), data, { mode: 0o600 });
    return name;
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
