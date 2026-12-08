// @effect-diagnostics nodeBuiltinImport:off -- Browser cookie discovery reads local SQLite snapshots and OS keychains with injectable overrides.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import {
  defaultPlatform,
  systemClock,
  type Cookies,
  type OverleafBrowserProvider,
  type OverleafBrowserSession,
  type OverleafClock,
} from "./types.ts";

// Reads only cookies a browser would send to the target Overleaf origin.
// Safari is excluded because reading its protected folder can trigger unwanted OS prompts.

export type BrowserSession = OverleafBrowserSession;

export interface ChromiumBrowser {
  name: string;
  folder: Partial<Record<NodeJS.Platform, string>>;
  keychain: string;
  account: string;
  keyring: string;
}

export interface BrowserOptions {
  home?: string | undefined;
  platform?: NodeJS.Platform | undefined;
  /** Password a Chromium browser encrypts cookies with. */
  secret?: ((browser: ChromiumBrowser, signal?: AbortSignal) => Promise<string | null>) | undefined;
  signal?: AbortSignal | undefined;
  clock?: OverleafClock | undefined;
  tempDir?: string | undefined;
  pid?: number | undefined;
}

// Session cookie names: overleaf.com, Community/Server Pro, and legacy ShareLaTeX.
const SESSION = new Set(["overleaf_session2", "overleaf.sid", "sharelatex.sid"]);
const unreadable = () =>
  new Error(
    "Papilot could not read this browser’s sign-in. Allow access if your computer asks, then try again.",
  );

const CHROMIUM: ChromiumBrowser[] = [
  {
    name: "Chrome",
    folder: {
      darwin: "Library/Application Support/Google/Chrome",
      linux: ".config/google-chrome",
    },
    keychain: "Chrome Safe Storage",
    account: "Chrome",
    keyring: "chrome",
  },
  {
    name: "Edge",
    folder: {
      darwin: "Library/Application Support/Microsoft Edge",
      linux: ".config/microsoft-edge",
    },
    keychain: "Microsoft Edge Safe Storage",
    account: "Microsoft Edge",
    keyring: "chromium",
  },
  {
    name: "Brave",
    folder: {
      darwin: "Library/Application Support/BraveSoftware/Brave-Browser",
      linux: ".config/BraveSoftware/Brave-Browser",
    },
    keychain: "Brave Safe Storage",
    account: "Brave",
    keyring: "brave",
  },
  {
    name: "Arc",
    folder: { darwin: "Library/Application Support/Arc/User Data" },
    keychain: "Arc Safe Storage",
    account: "Arc",
    keyring: "arc",
  },
  {
    name: "Vivaldi",
    folder: {
      darwin: "Library/Application Support/Vivaldi",
      linux: ".config/vivaldi",
    },
    keychain: "Vivaldi Safe Storage",
    account: "Vivaldi",
    keyring: "vivaldi",
  },
  {
    name: "Chromium",
    folder: {
      darwin: "Library/Application Support/Chromium",
      linux: ".config/chromium",
    },
    keychain: "Chromium Safe Storage",
    account: "Chromium",
    keyring: "chromium",
  },
];

const FIREFOX: Partial<Record<NodeJS.Platform, string[]>> = {
  darwin: ["Library/Application Support/Firefox/Profiles"],
  linux: [
    ".mozilla/firefox",
    "snap/firefox/common/.mozilla/firefox",
    ".var/app/org.mozilla.firefox/.mozilla/firefox",
  ],
  win32: ["AppData/Roaming/Mozilla/Firefox/Profiles"],
};

interface Row {
  host: string;
  name: string;
  value: string;
  expires: number | null;
  secure: boolean;
}

interface Store {
  id: string;
  browser: string;
  profile?: string;
  /** Cookie names and expiry, read without a key. */
  names(): Promise<Row[]>;
  read(signal?: AbortSignal): Promise<Row[]>;
}

function domains(host: string) {
  const parts = host.toLowerCase().split(".");
  const list = [parts.join(".")];
  for (let at = 0; at < parts.length - 1; at++) list.push(`.${parts.slice(at).join(".")}`);
  return list;
}

const placeholders = (list: string[]) => list.map(() => "?").join(",");
const isFile = async (file: string) =>
  (await NodeFSP.lstat(file).catch(() => null))?.isFile() ?? false;

async function folders(root: string) {
  const entries = await NodeFSP.readdir(root, { withFileTypes: true }).catch(() => []);
  return entries
    .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink())
    .map((entry) => entry.name);
}

const COPIES = "papilot-cookies-";

/** Removes cookie database copies left behind by stopped Papilot processes. */
export async function removeCookieCopies(
  directory = NodeOS.tmpdir(),
  options: { pid?: number; isProcessAlive?: (pid: number) => boolean } = {},
) {
  const currentPid = options.pid ?? process.pid;
  const isProcessAlive =
    options.isProcessAlive ??
    ((pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === "EPERM";
      }
    });
  for (const name of await NodeFSP.readdir(directory).catch(() => [] as string[])) {
    const pid = Number(/^papilot-cookies-(\d+)-/.exec(name)?.[1]);
    if (!pid || pid === currentPid) continue;
    if (!isProcessAlive(pid)) {
      await NodeFSP.rm(NodePath.join(directory, name), { recursive: true, force: true }).catch(
        () => undefined,
      );
    }
  }
}

// Copies the SQLite DB with its WAL/journal so a running browser's lock never blocks reads;
// retries once if the first copy lands mid-write.
async function snapshot<T>(
  file: string,
  query: (db: NodeSqlite.DatabaseSync) => T,
  options: { tempDir?: string | undefined; pid?: number | undefined } = {},
  again = true,
): Promise<T> {
  const tempDir = options.tempDir ?? NodeOS.tmpdir();
  const pid = options.pid ?? process.pid;
  const folder = await NodeFSP.mkdtemp(NodePath.join(tempDir, `${COPIES}${pid}-`));
  try {
    const copy = NodePath.join(folder, "cookies.db");
    await NodeFSP.copyFile(file, copy);
    for (const suffix of ["-wal", "-journal"]) {
      await NodeFSP.copyFile(file + suffix, copy + suffix).catch(() => undefined);
    }
    const db = new NodeSqlite.DatabaseSync(copy);
    try {
      return query(db);
    } finally {
      db.close();
    }
  } catch (error) {
    if (again) return snapshot(file, query, options, false);
    throw error;
  } finally {
    await NodeFSP.rm(folder, { recursive: true, force: true });
  }
}

// Chromium stores expiry as microseconds since 1601; 0 means session cookie.
const fromChromium = (value: number | bigint) =>
  Number(value) ? Number(value) / 1e6 - 11_644_473_600 : null;

async function chromiumStores(
  home: string,
  platform: NodeJS.Platform,
  host: string,
  options: BrowserOptions,
): Promise<Store[]> {
  const stores: Store[] = [];
  for (const browser of CHROMIUM) {
    const relative = browser.folder[platform];
    if (!relative) continue;
    const root = NodePath.join(home, relative);
    let names: Record<string, { name?: string }> = {};
    try {
      names =
        (
          JSON.parse(await NodeFSP.readFile(NodePath.join(root, "Local State"), "utf8")) as {
            profile?: { info_cache?: Record<string, { name?: string }> };
          }
        )?.profile?.info_cache || {};
    } catch {
      // Profiles keep their folder names when Local State is missing.
    }
    for (const folder of await folders(root)) {
      if (folder !== "Default" && !/^Profile \d+$/.test(folder)) continue;
      let file = "";
      for (const candidate of [
        NodePath.join(root, folder, "Network", "Cookies"),
        NodePath.join(root, folder, "Cookies"),
      ]) {
        if (await isFile(candidate)) {
          file = candidate;
          break;
        }
      }
      if (!file) continue;
      const query = () =>
        snapshot(
          file,
          (db) => {
            const version = Number(
              (
                db.prepare("SELECT value FROM meta WHERE key = 'version'").get() as
                  | { value?: string }
                  | undefined
              )?.value || 0,
            );
            const columns = new Set(
              (db.prepare("PRAGMA table_info(cookies)").all() as { name: string }[]).map(
                (column) => column.name,
              ),
            );
            const list = domains(host);
            const statement = db.prepare(
              `SELECT host_key AS host, name, value, encrypted_value AS encrypted, expires_utc AS expires, is_secure AS secure FROM cookies WHERE host_key IN (${placeholders(list)}) AND path = '/'${columns.has("top_frame_site_key") ? " AND top_frame_site_key = ''" : ""}`,
            );
            // Microseconds since 1601 exceed Number.MAX_SAFE_INTEGER.
            statement.setReadBigInts(true);
            const rows = statement.all(...list) as unknown as {
              host: string;
              name: string;
              value: string;
              encrypted: Uint8Array | null;
              expires: bigint;
              secure: bigint;
            }[];
            return { rows, version };
          },
          options,
        );
      const toRow = (
        item: { host: string; name: string; expires: bigint; secure: bigint },
        value: string,
      ): Row => ({
        host: item.host,
        name: item.name,
        value,
        expires: fromChromium(item.expires),
        secure: Boolean(item.secure),
      });
      stores.push({
        id: `${browser.name.toLowerCase()}:${folder}`,
        browser: browser.name,
        profile: names[folder]?.name || folder,
        names: async () => (await query()).rows.map((item) => toRow(item, "")),
        read: async (signal) => {
          const { rows, version } = await query();
          const sealed = rows
            .filter((item) => !item.value && item.encrypted?.length)
            .map((item) => Buffer.from(item.encrypted!).subarray(0, 3).toString("latin1"));
          const decrypt = sealed.length
            ? await chromiumKey(browser, platform, options, sealed.includes("v11"), signal)
            : null;
          return rows.map((item) =>
            toRow(
              item,
              item.value ||
                (decrypt && item.encrypted?.length
                  ? decrypt(item.encrypted, item.host, version)
                  : ""),
            ),
          );
        },
      });
    }
  }
  return stores;
}

// Decrypts Chromium v10/v11 AES-128-CBC values; schema >= 24 prefixes SHA-256(host).
async function chromiumKey(
  browser: ChromiumBrowser,
  platform: NodeJS.Platform,
  options: BrowserOptions,
  keyring: boolean,
  signal?: AbortSignal,
) {
  // Linux uses fixed "peanuts" for v10 and keyring (or empty password) for v11.
  const secret =
    platform === "darwin" || keyring
      ? await (options.secret || systemSecret(platform))(browser, signal)
      : null;
  if (signal?.aborted) throw unreadable();
  const derive = (password: string) =>
    NodeCrypto.pbkdf2Sync(password, "saltysalt", platform === "darwin" ? 1003 : 1, 16, "sha1");
  const keys: Record<string, Buffer[]> =
    platform === "darwin"
      ? { v10: secret ? [derive(secret)] : [] }
      : { v10: [derive("peanuts")], v11: [...(secret ? [derive(secret)] : []), derive("")] };
  if (platform === "darwin" && !secret) throw unreadable();
  return (encrypted: Uint8Array, host: string, version: number) => {
    const data = Buffer.from(encrypted);
    for (const candidate of keys[data.subarray(0, 3).toString("latin1")] || []) {
      try {
        const decipher = NodeCrypto.createDecipheriv(
          "aes-128-cbc",
          candidate,
          Buffer.alloc(16, " "),
        );
        let plain = Buffer.concat([decipher.update(data.subarray(3)), decipher.final()]);
        if (version >= 24) {
          if (
            plain.length < 32 ||
            !plain.subarray(0, 32).equals(NodeCrypto.createHash("sha256").update(host).digest())
          ) {
            continue;
          }
          plain = plain.subarray(32);
        }
        return plain.toString("latin1");
      } catch {
        // Try next candidate key.
      }
    }
    return "";
  };
}

const systemSecret =
  (platform: NodeJS.Platform) =>
  (browser: ChromiumBrowser, signal?: AbortSignal): Promise<string | null> => {
    const [command, args] =
      platform === "darwin"
        ? [
            "security",
            ["find-generic-password", "-w", "-s", browser.keychain, "-a", browser.account],
          ]
        : ["secret-tool", ["lookup", "application", browser.keyring]];
    return new Promise((resolve) =>
      NodeChildProcess.execFile(command, args, { signal }, (error, stdout) =>
        resolve(error ? null : stdout.replace(/\n$/, "") || null),
      ),
    );
  };

async function firefoxStores(
  home: string,
  platform: NodeJS.Platform,
  host: string,
  options: BrowserOptions,
): Promise<Store[]> {
  const stores: Store[] = [];
  for (const relative of FIREFOX[platform] || []) {
    const root = NodePath.join(home, relative);
    for (const folder of await folders(root)) {
      const file = NodePath.join(root, folder, "cookies.sqlite");
      if (!(await isFile(file))) continue;
      const read = () =>
        snapshot(
          file,
          (db) => {
            const list = domains(host);
            const statement = db.prepare(
              `SELECT host, name, value, expiry, isSecure AS secure FROM moz_cookies WHERE host IN (${placeholders(list)}) AND path = '/' AND originAttributes = ''`,
            );
            statement.setReadBigInts(true);
            const rows = statement.all(...list) as unknown as {
              host: string;
              name: string;
              value: string;
              expiry: bigint;
              secure: bigint;
            }[];
            // Firefox schema >= 16 stores expiry in milliseconds instead of seconds.
            return rows.map((row) => {
              const expiry = Number(row.expiry);
              return {
                host: row.host,
                name: row.name,
                value: row.value,
                secure: Boolean(row.secure),
                expires: expiry ? (expiry > 1e11 ? expiry / 1000 : expiry) : null,
              };
            });
          },
          options,
        );
      stores.push({
        id: `firefox:${relative}/${folder}`,
        browser: "Firefox",
        profile: folder.replace(/^[^.]*\./, ""),
        names: read,
        read,
      });
    }
  }
  return stores;
}

async function listStores(origin: string, options: BrowserOptions) {
  const home = options.home || NodeOS.homedir();
  const platform = options.platform || defaultPlatform();
  const host = new URL(origin).hostname;
  return (
    await Promise.all([
      chromiumStores(home, platform, host, options),
      firefoxStores(home, platform, host, options),
    ])
  ).flat();
}

const usable = (origin: string, now: number) => (row: Row) =>
  (row.expires === null || row.expires * 1000 > now) &&
  (!row.secure || new URL(origin).protocol === "https:");

/** Browsers and profiles holding an Overleaf session; decrypts nothing so no OS prompt appears. */
export async function browserSessions(
  origin: string,
  options: BrowserOptions = {},
): Promise<BrowserSession[]> {
  const now = (options.clock ?? systemClock).now();
  const found: BrowserSession[] = [];
  for (const store of await listStores(origin, options)) {
    const rows = await store.names().catch(() => []);
    if (rows.some((row) => SESSION.has(row.name) && usable(origin, now)(row))) {
      found.push({
        id: store.id,
        browser: store.browser,
        ...(store.profile ? { profile: store.profile } : {}),
      });
    }
  }
  return found.map((session) =>
    found.filter((other) => other.browser === session.browser).length > 1
      ? session
      : { id: session.id, browser: session.browser },
  );
}

/** Reads cookies for a browser session previously listed by `browserSessions`. */
export async function browserCookies(
  origin: string,
  id: string,
  options: BrowserOptions = {},
): Promise<Cookies> {
  const now = (options.clock ?? systemClock).now();
  const store = (await listStores(origin, options)).find((item) => item.id === id);
  if (!store) throw new Error("This browser’s sign-in is no longer available. Sign in again.");
  const cookies: Cookies = {};
  // Host cookies override domain cookies of the same name.
  const rows = (await store.read(options.signal))
    .filter(usable(origin, now))
    .sort((a, b) => Number(!a.host.startsWith(".")) - Number(!b.host.startsWith(".")));
  for (const row of rows) {
    if (
      /^[!#$%&'*+\-.^_`|~\w]+$/.test(row.name) &&
      /^[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]+$/.test(row.value)
    ) {
      cookies[row.name] = row.value;
    }
  }
  if (!Object.keys(cookies).some((name) => SESSION.has(name))) throw unreadable();
  return cookies;
}

/** Wraps browser discovery functions into the injectable `OverleafBrowserProvider` interface. */
export function createBrowserProvider(
  getOptions: () => BrowserOptions = () => ({}),
): OverleafBrowserProvider {
  return {
    sessions: (origin) => browserSessions(origin, getOptions()),
    cookies: (origin, browserId, signal) =>
      browserCookies(origin, browserId, { ...getOptions(), signal }),
    cleanupCopies: () => removeCookieCopies(getOptions().tempDir),
  };
}
