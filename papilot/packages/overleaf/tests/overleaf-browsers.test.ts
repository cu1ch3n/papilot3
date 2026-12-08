// @effect-diagnostics nodeBuiltinImport:off -- Tests fixture browser SQLite cookie stores on disk without touching real profiles.
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import { test } from "vite-plus/test";
import {
  browserCookies,
  browserSessions,
  createBrowserProvider,
  removeCookieCopies,
} from "../src/browsers.ts";
import { OverleafCoordinator } from "../src/coordinator.ts";
import { OverleafStore } from "../src/store.ts";
import { systemClock } from "../src/types.ts";
import { FakeOverleaf } from "./fixtures/overleaf-server.ts";

const OVERLEAF = "https://www.overleaf.com";
const DAY = 86_400;
const FIXED_NOW = 1_800_000_000_000;
const fixedClock = { ...systemClock, now: () => FIXED_NOW };
const later = (seconds = 30 * DAY) => Math.floor(FIXED_NOW / 1000) + seconds;
const home = () => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "papilot-browsers-"));

interface Cookie {
  host: string;
  name: string;
  value: string;
  expires?: number;
  secure?: boolean;
  path?: string;
}

function encrypt(
  value: string,
  host: string,
  password: string,
  iterations: number,
  version: number,
  prefix = "v10",
) {
  const cipher = NodeCrypto.createCipheriv(
    "aes-128-cbc",
    NodeCrypto.pbkdf2Sync(password, "saltysalt", iterations, 16, "sha1"),
    Buffer.alloc(16, " "),
  );
  const plain = Buffer.concat([
    version >= 24 ? NodeCrypto.createHash("sha256").update(host).digest() : Buffer.alloc(0),
    Buffer.from(value),
  ]);
  return Buffer.concat([Buffer.from(prefix), cipher.update(plain), cipher.final()]);
}

function chromium(
  file: string,
  cookies: Cookie[],
  options: { password: string; iterations: number; version: number; prefix?: string },
) {
  NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
  const db = new NodeSqlite.DatabaseSync(file);
  db.exec(`CREATE TABLE meta (key LONGVARCHAR PRIMARY KEY, value LONGVARCHAR);
    CREATE TABLE cookies (creation_utc INTEGER, host_key TEXT, top_frame_site_key TEXT, name TEXT, value TEXT, encrypted_value BLOB, path TEXT, expires_utc INTEGER, is_secure INTEGER, is_httponly INTEGER, samesite INTEGER);`);
  db.prepare("INSERT INTO meta VALUES (?, ?)").run("version", String(options.version));
  const insert = db.prepare("INSERT INTO cookies VALUES (0, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0)");
  for (const cookie of cookies) {
    const expires =
      cookie.expires === 0
        ? 0n
        : BigInt(cookie.expires ?? later()) * 1_000_000n + 11_644_473_600_000_000n;
    insert.run(
      cookie.host,
      "",
      cookie.name,
      "",
      encrypt(
        cookie.value,
        cookie.host,
        options.password,
        options.iterations,
        options.version,
        options.prefix,
      ),
      cookie.path || "/",
      expires,
      cookie.secure === false ? 0 : 1,
    );
  }
  db.close();
}

function firefox(file: string, cookies: (Cookie & { originAttributes?: string })[], schema = 17) {
  NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
  const db = new NodeSqlite.DatabaseSync(file);
  db.exec(`PRAGMA user_version = ${schema}; PRAGMA journal_mode = WAL;
    CREATE TABLE moz_cookies (id INTEGER PRIMARY KEY, originAttributes TEXT NOT NULL DEFAULT '', name TEXT, value TEXT, host TEXT, path TEXT, expiry INTEGER, isSecure INTEGER, isHttpOnly INTEGER);`);
  const insert = db.prepare(
    "INSERT INTO moz_cookies (originAttributes, name, value, host, path, expiry, isSecure, isHttpOnly) VALUES (?, ?, ?, ?, ?, ?, ?, 1)",
  );
  for (const cookie of cookies) {
    insert.run(
      cookie.originAttributes || "",
      cookie.name,
      cookie.value,
      cookie.host,
      cookie.path || "/",
      (cookie.expires ?? later()) * (schema >= 16 ? 1000 : 1),
      cookie.secure === false ? 0 : 1,
    );
  }
  return db;
}

test("Chrome sessions are found without a key and decrypted only when chosen", async () => {
  const dir = home();
  const root = NodePath.join(dir, "Library/Application Support/Google/Chrome");
  try {
    NodeFS.mkdirSync(root, { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(root, "Local State"),
      JSON.stringify({
        profile: { info_cache: { Default: { name: "Personal" }, "Profile 1": { name: "Work" } } },
      }),
    );
    const options = { password: "keychain-secret", iterations: 1003, version: 24 };
    chromium(
      NodePath.join(root, "Default", "Cookies"),
      [{ host: ".example.com", name: "overleaf_session2", value: "elsewhere" }],
      options,
    );
    chromium(
      NodePath.join(root, "Profile 1", "Cookies"),
      [
        { host: ".overleaf.com", name: "overleaf_session2", value: "s%3Awork" },
        { host: "www.overleaf.com", name: "GCLB", value: "affinity", expires: 0 },
        { host: ".overleaf.com", name: "old", value: "expired", expires: later(-DAY) },
        { host: ".example.com", name: "tracker", value: "other-site" },
      ],
      options,
    );
    let asked = 0;
    const secret = async () => {
      asked++;
      return "keychain-secret";
    };
    NodeAssert.deepEqual(
      await browserSessions(OVERLEAF, { home: dir, platform: "darwin", secret, clock: fixedClock }),
      [{ id: "chrome:Profile 1", browser: "Chrome" }],
    );
    NodeAssert.equal(asked, 0, "finding sessions asks for no key, so no prompt appears");
    NodeAssert.deepEqual(
      await browserCookies(OVERLEAF, "chrome:Profile 1", {
        home: dir,
        platform: "darwin",
        secret,
        clock: fixedClock,
      }),
      { overleaf_session2: "s%3Awork", GCLB: "affinity" },
      "only live cookies of the Overleaf site",
    );
    NodeAssert.equal(asked, 1);
    await NodeAssert.rejects(
      browserCookies(OVERLEAF, "chrome:Profile 1", {
        home: dir,
        platform: "darwin",
        secret: async () => null,
        clock: fixedClock,
      }),
      /could not read this browser’s sign-in/,
      "a declined Keychain prompt",
    );
    await NodeAssert.rejects(
      browserCookies(OVERLEAF, "chrome:Profile 1", {
        home: dir,
        platform: "darwin",
        secret: async () => "wrong",
        clock: fixedClock,
      }),
      /could not read this browser’s sign-in/,
    );
    await NodeAssert.rejects(
      browserCookies(OVERLEAF, "chrome:../../etc", {
        home: dir,
        platform: "darwin",
        secret,
        clock: fixedClock,
      }),
      /no longer available/,
      "only found profiles are read",
    );
    chromium(
      NodePath.join(root, "Default", "Network", "Cookies"),
      [{ host: ".overleaf.com", name: "overleaf_session2", value: "s%3Apersonal" }],
      options,
    );
    NodeAssert.deepEqual(
      await browserSessions(OVERLEAF, { home: dir, platform: "darwin", secret, clock: fixedClock }),
      [
        { id: "chrome:Default", browser: "Chrome", profile: "Personal" },
        { id: "chrome:Profile 1", browser: "Chrome", profile: "Work" },
      ].sort((a, b) => a.id.localeCompare(b.id)),
    );
    NodeAssert.equal(
      (
        await browserCookies(OVERLEAF, "chrome:Default", {
          home: dir,
          platform: "darwin",
          secret,
          clock: fixedClock,
        })
      ).overleaf_session2,
      "s%3Apersonal",
      "the Network folder Chromium moved cookies to",
    );
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

test("Linux Chromium and self-hosted servers: a fixed key or the keyring, any session cookie name", async () => {
  const dir = home();
  const file = NodePath.join(dir, ".config/chromium/Default/Cookies");
  try {
    chromium(file, [{ host: "latex.example.edu", name: "overleaf.sid", value: "s%3Aself" }], {
      password: "peanuts",
      iterations: 1,
      version: 23,
    });
    const server = "https://latex.example.edu";
    NodeAssert.deepEqual(
      await browserSessions(server, {
        home: dir,
        platform: "linux",
        secret: async () => null,
        clock: fixedClock,
      }),
      [{ id: "chromium:Default", browser: "Chromium" }],
    );
    NodeAssert.deepEqual(
      await browserCookies(server, "chromium:Default", {
        home: dir,
        platform: "linux",
        secret: async () => null,
        clock: fixedClock,
      }),
      { "overleaf.sid": "s%3Aself" },
    );
    NodeFS.rmSync(file);
    chromium(file, [{ host: "latex.example.edu", name: "sharelatex.sid", value: "s%3Akeyring" }], {
      password: "from-keyring",
      iterations: 1,
      version: 24,
      prefix: "v11",
    });
    NodeAssert.deepEqual(
      await browserCookies(server, "chromium:Default", {
        home: dir,
        platform: "linux",
        secret: async () => "from-keyring",
        clock: fixedClock,
      }),
      { "sharelatex.sid": "s%3Akeyring" },
    );
    NodeAssert.deepEqual(
      await browserSessions(OVERLEAF, { home: dir, platform: "linux", clock: fixedClock }),
      [],
      "another server’s session is not offered",
    );
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

test("Firefox sessions are read from a running browser’s database, outside containers", async () => {
  const dir = home();
  const profiles = NodePath.join(dir, "Library/Application Support/Firefox/Profiles");
  const db = firefox(NodePath.join(profiles, "ab12cd34.default-release", "cookies.sqlite"), [
    { host: ".overleaf.com", name: "overleaf_session2", value: "s%3Afox" },
    {
      host: ".overleaf.com",
      name: "overleaf_session2",
      value: "s%3Acontainer",
      originAttributes: "^userContextId=2",
    },
  ]);
  try {
    firefox(NodePath.join(profiles, "ef56gh78.old", "cookies.sqlite"), [
      { host: ".overleaf.com", name: "overleaf_session2", value: "s%3Aold", expires: later(-DAY) },
    ]).close();
    NodeAssert.deepEqual(
      await browserSessions(OVERLEAF, { home: dir, platform: "darwin", clock: fixedClock }),
      [
        {
          id: "firefox:Library/Application Support/Firefox/Profiles/ab12cd34.default-release",
          browser: "Firefox",
        },
      ],
      "expired sessions are not offered",
    );
    NodeAssert.deepEqual(
      await browserCookies(
        OVERLEAF,
        "firefox:Library/Application Support/Firefox/Profiles/ab12cd34.default-release",
        { home: dir, platform: "darwin", clock: fixedClock },
      ),
      { overleaf_session2: "s%3Afox" },
    );
  } finally {
    db.close();
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

test("only cookies a browser would send are taken: live, at the site root, host before domain, Secure only over HTTPS", async () => {
  const dir = home();
  const file = NodePath.join(dir, ".config/google-chrome/Default/Cookies");
  try {
    chromium(
      file,
      [
        { host: ".example.edu", name: "overleaf.sid", value: "domain" },
        { host: "latex.example.edu", name: "overleaf.sid", value: "host", secure: false },
        { host: "latex.example.edu", name: "sso", value: "secret", secure: true },
        { host: "latex.example.edu", name: "deep", value: "path", path: "/project" },
      ],
      { password: "peanuts", iterations: 1, version: 24 },
    );
    const options = {
      home: dir,
      platform: "linux" as const,
      secret: async () => null,
      clock: fixedClock,
    };
    NodeAssert.deepEqual(
      await browserCookies("https://latex.example.edu", "chrome:Default", options),
      { "overleaf.sid": "host", sso: "secret" },
    );
    NodeAssert.deepEqual(
      await browserCookies("http://latex.example.edu", "chrome:Default", options),
      { "overleaf.sid": "host" },
      "a Secure cookie never goes over plain HTTP",
    );
    NodeFS.rmSync(file);
    chromium(
      file,
      [{ host: "latex.example.edu", name: "overleaf.sid", value: "secure-only", secure: true }],
      { password: "peanuts", iterations: 1, version: 24 },
    );
    NodeAssert.deepEqual(
      await browserSessions("http://latex.example.edu", options),
      [],
      "a session only HTTPS may carry is not offered for HTTP",
    );
    firefox(
      NodePath.join(dir, ".mozilla/firefox/xy.default/cookies.sqlite"),
      [{ host: ".overleaf.com", name: "overleaf_session2", value: "s%3Aseconds" }],
      15,
    ).close();
    NodeAssert.deepEqual(
      await browserCookies(OVERLEAF, "firefox:.mozilla/firefox/xy.default", options),
      { overleaf_session2: "s%3Aseconds" },
    );
    const copies = NodeFS.readdirSync(NodeOS.tmpdir()).filter((name) =>
      name.startsWith(`papilot-cookies-${process.pid}-`),
    );
    NodeAssert.deepEqual(copies, [], "copies of cookie databases are removed");
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

test("closing the sign-in cancels a Keychain prompt, and copies a stopped process left are removed", async () => {
  const dir = home();
  const root = NodePath.join(dir, "Library/Application Support/Google/Chrome");
  try {
    chromium(
      NodePath.join(root, "Default", "Cookies"),
      [{ host: ".overleaf.com", name: "overleaf_session2", value: "s%3Aa" }],
      { password: "keychain-secret", iterations: 1003, version: 24 },
    );
    const stop = new AbortController();
    let resolveAsked!: () => void;
    const asked = new Promise<void>((resolve) => {
      resolveAsked = resolve;
    });
    const secret = (_browser: unknown, signal?: AbortSignal) =>
      new Promise<string | null>((resolve) => {
        resolveAsked();
        signal?.addEventListener("abort", () => resolve(null));
      });
    const reading = browserCookies(OVERLEAF, "chrome:Default", {
      home: dir,
      platform: "darwin",
      secret,
      signal: stop.signal,
      clock: fixedClock,
    });
    await asked;
    stop.abort();
    await NodeAssert.rejects(reading, /could not read this browser’s sign-in/);
    const exited = NodeChildProcess.spawnSync(process.execPath, ["-e", ""]).pid!;
    const tmp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "papilot-copies-test-"));
    NodeFS.mkdirSync(NodePath.join(tmp, `papilot-cookies-${exited}-abc`));
    NodeFS.mkdirSync(NodePath.join(tmp, `papilot-cookies-${process.pid}-def`));
    await removeCookieCopies(tmp);
    NodeAssert.deepEqual(
      NodeFS.readdirSync(tmp),
      [`papilot-cookies-${process.pid}-def`],
      "only copies of running processes stay",
    );
    NodeFS.rmSync(tmp, { recursive: true, force: true });
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

test("signing in with a browser’s session keeps that browser signed in, and only a local caller may", async () => {
  const server = await new FakeOverleaf().start();
  const dir = home();
  const profile = "Library/Application Support/Firefox/Profiles/ab12cd34.default-release";
  let reads = 0;
  const baseProvider = createBrowserProvider(() => ({
    home: dir,
    platform: "darwin",
    clock: fixedClock,
  }));
  const coordinator = new OverleafCoordinator({
    persistence: new OverleafStore(NodePath.join(dir, "overleaf")),
    projects: {
      getPath: () => {
        throw new Error("Paper project not found.");
      },
      listIds: () => [],
    },
    repository: { isBusy: () => false, ignored: async () => new Set() },
    browsers: {
      sessions: (origin) => {
        reads++;
        return baseProvider.sessions(origin);
      },
      cookies: (origin, browserId, signal) => {
        reads++;
        return baseProvider.cookies(origin, browserId, signal);
      },
    },
  });
  try {
    const host = new URL(server.origin).hostname;
    firefox(NodePath.join(dir, profile, "cookies.sqlite"), [
      { host, name: "overleaf_session2", value: server.session, secure: false },
    ]).close();
    NodeAssert.deepEqual(
      await coordinator.browsers(server.origin, { local: false }),
      [],
      "a remote caller is not offered this computer’s browser sessions",
    );
    await NodeAssert.rejects(
      coordinator.signInWithBrowser(server.origin, `firefox:${profile}`, { local: false }),
      (error: Error & { statusCode?: number }) =>
        error.statusCode === 403 && /browser on the computer/.test(error.message),
      "a remote caller receives 403 on browser sign-in",
    );
    NodeAssert.equal(reads, 0, "remote callers never trigger cookie database reads");
    NodeAssert.deepEqual(await coordinator.browsers(server.origin, { local: true }), [
      { id: `firefox:${profile}`, browser: "Firefox" },
    ]);
    NodeAssert.deepEqual(
      await coordinator.signInWithBrowser(server.origin, `firefox:${profile}`, { local: true }),
      {
        origin: server.origin,
        email: "author@example.com",
      },
    );
    const session = server.session;
    await coordinator.signOut(server.origin);
    NodeAssert.equal(
      server.session,
      session,
      "signing out of Papilot leaves the browser signed in",
    );
    NodeAssert.deepEqual(coordinator.state().accounts, []);
  } finally {
    await coordinator.stop();
    await server.stop();
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});
