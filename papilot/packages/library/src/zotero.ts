// @effect-diagnostics nodeBuiltinImport:off -- Uses node:sqlite and node:fs to inspect Zotero SQLite databases safely (including consistent WAL snapshots).
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";
import type { FileSystem, ZoteroFacts, ZoteroReader } from "./deps.ts";
import { nodeFileSystem, nodePlatform, nodeProcessEnv } from "./node.ts";
import type { ZoteroItem, ZoteroLocation } from "./types.ts";

export function readPrefs(text: string): Record<string, string | boolean> {
  const prefs: Record<string, string | boolean> = {};
  for (const match of text.matchAll(/user_pref\("([^"]+)",\s*("(?:[^"\\]|\\.)*"|true|false)\);/g)) {
    const key = match[1];
    const value = match[2];
    if (!key || !value) continue;
    prefs[key] =
      value === "true" ? true : value === "false" ? false : (JSON.parse(value) as string);
  }
  return prefs;
}

function profileDirs(
  home: string,
  platform: NodeJS.Platform,
  env: Readonly<Record<string, string | undefined>>,
  fs: FileSystem,
): string[] {
  const roots =
    platform === "darwin"
      ? [NodePath.join(home, "Library", "Application Support", "Zotero", "Profiles")]
      : platform === "win32"
        ? [
            NodePath.join(
              env.APPDATA || NodePath.join(home, "AppData", "Roaming"),
              "Zotero",
              "Zotero",
              "Profiles",
            ),
          ]
        : [NodePath.join(home, ".zotero", "zotero")];
  return roots.flatMap((root) => {
    try {
      return fs
        .readdirSync(root)
        .filter((entry) => entry.isDirectory)
        .map((entry) => NodePath.join(root, entry.name));
    } catch {
      return [];
    }
  });
}

export function findZotero(
  home?: string,
  platform: NodeJS.Platform = nodePlatform(),
  env: Readonly<Record<string, string | undefined>> = nodeProcessEnv(),
  fs: FileSystem = nodeFileSystem(),
): ZoteroLocation | null {
  const resolvedHome = home ?? fs.homedir();
  let dataDir = NodePath.join(resolvedHome, "Zotero");
  let base: string | null = null;
  for (const dir of profileDirs(resolvedHome, platform, env, fs)) {
    let prefs: Record<string, string | boolean>;
    try {
      prefs = readPrefs(fs.readFileSync(NodePath.join(dir, "prefs.js"), "utf8"));
    } catch {
      continue;
    }
    if (
      prefs["extensions.zotero.useDataDir"] === true &&
      typeof prefs["extensions.zotero.dataDir"] === "string"
    ) {
      dataDir = prefs["extensions.zotero.dataDir"];
    }
    if (typeof prefs["extensions.zotero.baseAttachmentPath"] === "string") {
      base = prefs["extensions.zotero.baseAttachmentPath"];
    }
    break;
  }
  return fs.existsSync(NodePath.join(dataDir, "zotero.sqlite")) ? { dataDir, base } : null;
}

const SNAPSHOT_ATTEMPTS = 4;

export interface ZoteroBusyError extends Error {
  readonly code: "ZOTERO_BUSY";
}

export function zoteroBusyError(file: string): ZoteroBusyError {
  return Object.assign(new Error(`Zotero database is busy: ${NodePath.basename(file)}`), {
    name: "ZoteroBusyError",
    code: "ZOTERO_BUSY" as const,
  });
}

export function isZoteroBusyError(error: unknown): error is ZoteroBusyError {
  return Boolean(
    error && typeof error === "object" && (error as { code?: unknown }).code === "ZOTERO_BUSY",
  );
}

type FileStampResult =
  | { readonly state: "present"; readonly size: number; readonly mtimeMs: number }
  | { readonly state: "absent" };

function isEnoent(error: unknown): boolean {
  return Boolean(
    error && typeof error === "object" && (error as { code?: unknown }).code === "ENOENT",
  );
}

function isErrnoError(error: unknown): boolean {
  const code = error && typeof error === "object" ? (error as { code?: unknown }).code : undefined;
  return typeof code === "string" && /^E[A-Z0-9_]+$/.test(code);
}

function fileStamp(file: string, fs: FileSystem): FileStampResult {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile) {
      throw new Error(`Expected regular Zotero file: ${NodePath.basename(file)}`);
    }
    return { state: "present", size: stat.size, mtimeMs: stat.mtimeMs };
  } catch (error) {
    // Only ENOENT means the file is absent; surface I/O or permission errors so WAL rows are never silently dropped.
    if (isEnoent(error)) return { state: "absent" };
    throw error;
  }
}

const sameStamp = (a: FileStampResult, b: FileStampResult) =>
  a.state === "present" && b.state === "present" && a.size === b.size && a.mtimeMs === b.mtimeMs;

// Open immutable so reading never contends with a running Zotero process's locks.
const openImmutable = (file: string) =>
  new NodeSqlite.DatabaseSync(new URL(`${NodeURL.pathToFileURL(file).href}?immutable=1`), {
    readOnly: true,
  });

// Copy (db, -wal) without -shm when WAL is non-empty so SQLite replays a consistent snapshot lock-free.
function withZoteroDatabase<T>(
  file: string,
  fs: FileSystem,
  run: (db: NodeSqlite.DatabaseSync) => T,
): T {
  const walFile = `${file}-wal`;
  const wal = fileStamp(walFile, fs);
  if (wal.state === "absent" || wal.size === 0) {
    const db = openImmutable(file);
    try {
      return run(db);
    } finally {
      db.close();
    }
  }

  const tempDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "papilot-zotero-snap-"));
  const tempMain = NodePath.join(tempDir, NodePath.basename(file));
  const tempWal = `${tempMain}-wal`;
  try {
    let copied = false;
    for (let attempt = 0; attempt < SNAPSHOT_ATTEMPTS; attempt++) {
      const beforeMain = fileStamp(file, fs);
      const beforeWal = fileStamp(walFile, fs);
      if (beforeMain.state === "absent") break;
      if (beforeWal.state === "absent" || beforeWal.size === 0) {
        const db = openImmutable(file);
        try {
          return run(db);
        } finally {
          db.close();
        }
      }
      NodeFS.rmSync(tempMain, { force: true });
      NodeFS.rmSync(tempWal, { force: true });
      NodeFS.rmSync(`${tempMain}-shm`, { force: true });
      NodeFS.copyFileSync(file, tempMain);
      try {
        NodeFS.copyFileSync(walFile, tempWal);
      } catch (error) {
        // Retry only when the writer checkpointed and removed the WAL mid-copy; surface other I/O errors.
        if (isEnoent(error)) continue;
        throw error;
      }
      const afterMain = fileStamp(file, fs);
      const afterWal = fileStamp(walFile, fs);
      if (sameStamp(beforeMain, afterMain) && sameStamp(beforeWal, afterWal)) {
        copied = true;
        break;
      }
    }
    if (!copied) {
      throw zoteroBusyError(file);
    }
    const db = new NodeSqlite.DatabaseSync(tempMain);
    try {
      return run(db);
    } finally {
      db.close();
    }
  } finally {
    NodeFS.rmSync(tempDir, { recursive: true, force: true });
  }
}

export const cleanDoi = (value: string): string =>
  value
    .trim()
    .replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, "")
    .replace(/^doi:\s*/i, "")
    .toLowerCase();

const DOI = /\b(10\.\d{4,9}\/[^\s"<>]+)/i;
const ARXIV =
  /(?:arxiv\.org\/(?:abs|pdf)\/|arxiv:\s*|10\.48550\/arxiv\.)(\d{4}\.\d{4,5}|[a-z-]+(?:\.[a-z]{2})?\/\d{7})/i;

export const arxivIn = (...values: (string | undefined | null)[]): string | null => {
  for (const value of values) {
    const match = ARXIV.exec(value || "");
    if (match?.[1]) return match[1].toLowerCase();
  }
  return null;
};

export function itemFacts(
  fields: Partial<
    Record<
      "title" | "DOI" | "date" | "url" | "extra" | "citationKey" | "archiveID" | "number",
      string
    >
  >,
): ZoteroFacts {
  const { title = "", DOI: doi, date, url, extra = "", citationKey, archiveID, number } = fields;
  const doiValue = doi || /^DOI:\s*(\S+)/im.exec(extra)?.[1];
  const doiMatch = doiValue ? DOI.exec(doiValue) : null;
  const cleaned = doiMatch?.[1] ? cleanDoi(doiMatch[1]) : null;
  const pinned = /^Citation Key:\s*(\S+)/im.exec(extra)?.[1];
  return {
    title,
    year: Number(/\b(\d{4})\b/.exec(date || "")?.[1]) || null,
    doi: cleaned,
    arxiv: arxivIn(
      archiveID,
      url,
      extra,
      cleaned,
      number && /arxiv/i.test(archiveID || "") ? `arXiv:${number}` : null,
    ),
    citationKeys: [citationKey, pinned].filter((key): key is string => Boolean(key)),
  };
}

export function readZotero(
  location: ZoteroLocation,
  fs: FileSystem = nodeFileSystem(),
): ZoteroItem[] {
  return withZoteroDatabase(NodePath.join(location.dataDir, "zotero.sqlite"), fs, (db) => {
    const items = new Map<
      number,
      ZoteroItem & { libraryID: number; fields: Record<string, string> }
    >();
    const regular = db
      .prepare(
        `SELECT i.itemID AS id, i.key AS key, i.libraryID AS libraryID FROM items i
      JOIN itemTypes t ON t.itemTypeID = i.itemTypeID
      WHERE t.typeName NOT IN ('attachment', 'note', 'annotation') AND i.itemID NOT IN (SELECT itemID FROM deletedItems)`,
      )
      .all() as { id: number; key: string; libraryID: number }[];
    for (const row of regular) {
      items.set(row.id, {
        key: row.key,
        libraryID: row.libraryID,
        citationKeys: [],
        doi: null,
        arxiv: null,
        title: "",
        year: null,
        pdfs: [],
        fields: {},
      });
    }
    const fields = db
      .prepare(
        `SELECT d.itemID AS id, COALESCE(b.fieldName, f.fieldName) AS name, v.value AS value FROM itemData d
      JOIN fields f ON f.fieldID = d.fieldID
      JOIN itemDataValues v ON v.valueID = d.valueID
      JOIN items i ON i.itemID = d.itemID
      LEFT JOIN baseFieldMappings m ON m.fieldID = d.fieldID AND m.itemTypeID = i.itemTypeID
      LEFT JOIN fields b ON b.fieldID = m.baseFieldID
      WHERE COALESCE(b.fieldName, f.fieldName) IN ('title', 'DOI', 'date', 'url', 'extra', 'citationKey', 'archiveID', 'number')`,
      )
      .all() as { id: number; name: string; value: string }[];
    for (const row of fields) {
      const item = items.get(row.id);
      if (item) item.fields[row.name] = String(row.value);
    }
    for (const item of items.values()) Object.assign(item, itemFacts(item.fields));
    const attachments = db
      .prepare(
        `SELECT a.parentItemID AS parent, a.linkMode AS mode, a.path AS file, i.key AS key FROM itemAttachments a
      JOIN items i ON i.itemID = a.itemID
      WHERE a.contentType = 'application/pdf' AND a.parentItemID IS NOT NULL AND a.path IS NOT NULL
        AND a.itemID NOT IN (SELECT itemID FROM deletedItems)`,
      )
      .all() as { parent: number; mode: number; file: string; key: string }[];
    for (const row of attachments) {
      const item = items.get(row.parent);
      if (!item) continue;
      const file =
        row.mode === 0 || row.mode === 1
          ? NodePath.join(location.dataDir, "storage", row.key, row.file.replace(/^storage:/, ""))
          : row.mode === 2
            ? row.file.startsWith("attachments:")
              ? location.base
                ? NodePath.join(location.base, row.file.slice("attachments:".length))
                : ""
              : row.file
            : "";
      if (file && fs.existsSync(file)) item.pdfs.push(file);
    }
    const betterBibtex = NodePath.join(location.dataDir, "better-bibtex.sqlite");
    if (fs.existsSync(betterBibtex)) {
      const keys = new Map(
        [...items.values()].map((item) => [`${item.libraryID}/${item.key}`, item]),
      );
      try {
        withZoteroDatabase(betterBibtex, fs, (bbt) => {
          for (const row of bbt
            .prepare("SELECT libraryID, itemKey, citationKey FROM citationkey")
            .all() as { libraryID: number; itemKey: string; citationKey: string }[]) {
            keys.get(`${row.libraryID}/${row.itemKey}`)?.citationKeys.push(row.citationKey);
          }
        });
      } catch (error) {
        if (isZoteroBusyError(error) || isErrnoError(error)) throw error;
        // Better BibTeX schemas older than v6 store keys differently.
      }
    }
    return [...items.values()].map(({ libraryID: _library, fields: _fields, ...item }) => ({
      ...item,
      citationKeys: [...new Set(item.citationKeys)],
    }));
  });
}

export function createNodeZoteroReader(options?: {
  readonly home?: string;
  readonly platform?: NodeJS.Platform;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly fs?: FileSystem;
}): ZoteroReader {
  const fs = options?.fs ?? nodeFileSystem();
  return {
    find: () => findZotero(options?.home, options?.platform, options?.env, fs),
    read: (location) => readZotero(location, fs),
  };
}
