// @effect-diagnostics nodeBuiltinImport:off globalFetch:off -- Uses disposable temp directories, loopback HTTP/TCP servers, zlib, and SQLite fixtures, never a real Zotero profile or external network.
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeZlib from "node:zlib";
import { describe, expect, it } from "vite-plus/test";
import { QuickCitationChecks } from "./citation-check.ts";
import {
  asPinnedFetch,
  type DnsLookup,
  type FetchLike,
  type FileSystem,
  type PdfTextExtractor,
  type PinnedFetch,
  type PinnedRequestInit,
} from "./deps.ts";
import {
  identify,
  Library,
  matchPdf,
  publicAddress,
  publicUrl,
  type LibraryChangeEvent,
  type LibraryInput,
} from "./library.ts";
import { createAutoDeflateDecoder, createPinnedNodeFetch, nodeFileSystem } from "./node.ts";
import { PaperReferences, searchLibraryPdfs } from "./references.ts";
import { buildTestOutline, createFakeClock } from "./test-helpers.ts";
import type { PdfSnapshot } from "./types.ts";
import { ReferenceChecker } from "./verify.ts";
import { createNodeZoteroReader, findZotero, isZoteroBusyError, readZotero } from "./zotero.ts";

// Stand-in PDF: header followed by one text line per line and form feed between pages.
const pdf = (...pages: string[]) => Buffer.from(`%PDF-1.4\n${pages.join("\n\f\n")}`);

function createTestExtractor(): PdfTextExtractor & { runs: number } {
  const extractor = {
    runs: 0,
    async extract(file: string, key = "key"): Promise<PdfSnapshot> {
      extractor.runs++;
      const lines: PdfSnapshot["lines"] = [];
      NodeFS.readFileSync(file, "latin1")
        .split("\n")
        .slice(1)
        .reduce((page, text) => {
          if (text === "\f") return page + 1;
          if (text.trim()) {
            lines.push({
              id: `p${page + 1}-l${lines.filter((line) => line.page === page).length + 1}`,
              page,
              text,
              rect: [0, 0, 1, 1],
            });
          }
          return page;
        }, 0);
      if (!lines.length) throw new Error("This PDF has no selectable text to review.");
      return { key, lines };
    },
  };
  return extractor;
}

const temporary = (name: string) =>
  NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), `papilot-${name}-`));

// Names resolve to a public address except localtest.me, which resolves to loopback.
const lookup = async (host: string) => [
  { address: host === "localtest.me" ? "::1" : "93.184.215.14" },
];

const entry = (
  key: string,
  fields: Record<string, string>,
  check?: LibraryInput["check"],
): LibraryInput => ({
  id: `refs.bib#${key}`,
  key,
  type: "article",
  fields,
  check,
});

const verified = (doi: string): LibraryInput["check"] => ({
  status: "verified",
  via: "title",
  differences: [],
  unavailable: [],
  checked: 1,
  record: {
    source: "crossref",
    title: "x",
    authors: [],
    year: null,
    venue: null,
    doi,
    url: `https://doi.org/${doi}`,
  },
});

function createDisposableZotero(home: string) {
  const data = NodePath.join(home, "ZoteroData");
  const base = NodePath.join(home, "Papers");
  NodeFS.mkdirSync(NodePath.join(data, "storage", "ATT00001"), { recursive: true });
  NodeFS.mkdirSync(base, { recursive: true });
  const profile = NodePath.join(
    home,
    "Library",
    "Application Support",
    "Zotero",
    "Profiles",
    "abc.default",
  );
  NodeFS.mkdirSync(profile, { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(profile, "prefs.js"),
    `user_pref("extensions.zotero.dataDir", ${JSON.stringify(data)});\nuser_pref("extensions.zotero.useDataDir", true);\nuser_pref("extensions.zotero.baseAttachmentPath", ${JSON.stringify(base)});\n`,
  );
  NodeFS.writeFileSync(
    NodePath.join(data, "storage", "ATT00001", "Zhao 2019.pdf"),
    pdf("A Mechanical Formalization of Higher-Ranked Polymorphic Type Inference", "Jinxu Zhao"),
  );
  NodeFS.writeFileSync(
    NodePath.join(base, "gradual.pdf"),
    pdf("Gradual Typing for All, Again", "arXiv:2203.01835v2"),
  );
  const db = new NodeSqlite.DatabaseSync(NodePath.join(data, "zotero.sqlite"));
  db.exec(`CREATE TABLE itemTypes(itemTypeID INTEGER PRIMARY KEY, typeName TEXT);
    CREATE TABLE items(itemID INTEGER PRIMARY KEY, itemTypeID INT, libraryID INT, key TEXT);
    CREATE TABLE fields(fieldID INTEGER PRIMARY KEY, fieldName TEXT);
    CREATE TABLE itemDataValues(valueID INTEGER PRIMARY KEY, value);
    CREATE TABLE itemData(itemID INT, fieldID INT, valueID INT);
    CREATE TABLE baseFieldMappings(itemTypeID INT, baseFieldID INT, fieldID INT);
    CREATE TABLE itemAttachments(itemID INTEGER PRIMARY KEY, parentItemID INT, linkMode INT, contentType TEXT, path TEXT);
    CREATE TABLE deletedItems(itemID INTEGER PRIMARY KEY);
    INSERT INTO itemTypes VALUES (1, 'journalArticle'), (2, 'attachment'), (3, 'case'), (4, 'preprint');
    INSERT INTO fields VALUES (1, 'title'), (2, 'DOI'), (3, 'date'), (4, 'extra'), (5, 'citationKey'), (6, 'caseName'), (7, 'archiveID');
    INSERT INTO baseFieldMappings VALUES (3, 1, 6);
    INSERT INTO items VALUES (1, 1, 1, 'AAAA1111'), (2, 2, 1, 'ATT00001'), (3, 3, 1, 'BBBB2222'), (4, 4, 1, 'CCCC3333'), (5, 2, 1, 'ATT00002'), (6, 1, 1, 'DDDD4444');
    INSERT INTO itemDataValues VALUES (1, 'A Mechanical Formalization of Higher-Ranked Polymorphic Type Inference'), (2, '10.1145/3341716'), (3, '2019-08-00 2019'),
      (4, 'Roe v. Wade'), (5, 'roe1973'), (6, 'Gradual Typing for All, Again'), (7, 'arXiv:2203.01835'), (8, 'Deleted work'), (9, 'Citation Key: gradual2022');
    INSERT INTO itemData VALUES (1, 1, 1), (1, 2, 2), (1, 3, 3), (3, 6, 4), (3, 5, 5), (4, 1, 6), (4, 7, 7), (4, 4, 9), (6, 1, 8);
    INSERT INTO itemAttachments VALUES (2, 1, 1, 'application/pdf', 'storage:Zhao 2019.pdf'), (5, 4, 2, 'application/pdf', 'attachments:gradual.pdf');
    INSERT INTO deletedItems VALUES (6);`);
  db.close();
  const bbt = new NodeSqlite.DatabaseSync(NodePath.join(data, "better-bibtex.sqlite"));
  bbt.exec(`CREATE TABLE citationkey(itemID NOT NULL PRIMARY KEY, itemKey NOT NULL, libraryID NOT NULL, citationKey NOT NULL, pinned);
    INSERT INTO citationkey VALUES (1, 'AAAA1111', 1, 'zhaoMechanical2019', 0);`);
  bbt.close();
  return { data, base };
}

function zoteroApi(key: string) {
  const asked: { url: string; key: string | undefined }[] = [];
  const reply = (
    body: BodyInit | null,
    type: string,
    status = 200,
    headers: Record<string, string> = {},
  ) => new Response(body, { status, headers: { "content-type": type, ...headers } });
  const libraries: Record<
    string,
    { version: number; deleted: string[]; items: Record<string, unknown>[] }
  > = {
    "users/7": {
      version: 10,
      deleted: [],
      items: [
        {
          key: "ITEM0001",
          version: 3,
          itemType: "journalArticle",
          title: "Linear types can change the world!",
          DOI: "10.1000/open",
          citationKey: "wadler90",
          date: "1990",
        },
        {
          key: "ATT00001",
          version: 3,
          itemType: "attachment",
          parentItem: "ITEM0001",
          linkMode: "imported_file",
          contentType: "application/pdf",
          filename: "Wadler 1990.pdf",
          md5: "a1",
        },
        {
          key: "ITEM0002",
          version: 4,
          itemType: "preprint",
          title: "Gradual Typing for All, Again",
          archiveID: "arXiv:2203.01835",
          extra: "Citation Key: gradual2022",
        },
        {
          key: "ATT00002",
          version: 4,
          itemType: "attachment",
          parentItem: "ITEM0002",
          linkMode: "imported_url",
          contentType: "application/pdf",
          filename: "gradual.pdf",
          md5: "b2",
        },
        {
          key: "ATT00003",
          version: 4,
          itemType: "attachment",
          parentItem: "ITEM0002",
          linkMode: "linked_file",
          contentType: "application/pdf",
          path: "/Users/someone/gradual.pdf",
        },
        {
          key: "ITEM0003",
          version: 5,
          itemType: "journalArticle",
          title: "A work in the trash",
          deleted: 1,
        },
        { key: "NOTE0001", version: 5, itemType: "note", note: "<p>Read later</p>" },
      ],
    },
    "groups/9": {
      version: 5,
      deleted: [],
      items: [
        {
          key: "GROUP001",
          version: 2,
          itemType: "book",
          title: "Types and Programming Languages",
        },
      ],
    },
  };
  const state = { revoked: false, backoff: "", failAt: null as number | null, edition: 1 };
  const fakeFetch: FetchLike = asPinnedFetch(async (url, init) => {
    const sent = (init?.headers as Record<string, string> | undefined)?.["Zotero-API-Key"];
    asked.push({ url, key: sent });
    const address = new URL(url);
    if (address.host === "api.zotero.org") {
      if (sent !== key || state.revoked) return reply("Forbidden", "text/plain", 403);
      const extra = state.backoff ? { backoff: state.backoff } : undefined;
      if (address.pathname === "/keys/current") {
        return reply(
          JSON.stringify({
            userID: 7,
            username: "researcher",
            access: { user: { library: true, files: true }, groups: { all: { library: true } } },
          }),
          "application/json",
          200,
          extra,
        );
      }
      if (address.pathname === "/users/7/groups") {
        return reply(JSON.stringify([{ id: 9, data: { name: "Lab" } }]), "application/json", 200, {
          "total-results": "1",
        });
      }
      const listed = /^\/(users\/7|groups\/9)\/(items|deleted)$/.exec(address.pathname);
      if (listed?.[1] && listed[2]) {
        const lib = libraries[listed[1]];
        if (!lib) return reply("Not found", "text/plain", 404);
        const since = Number(address.searchParams.get("since"));
        if (listed[2] === "deleted") {
          return reply(JSON.stringify({ items: lib.deleted }), "application/json");
        }
        const changed = lib.items.filter((item) => (item.version as number) > since);
        const start = Number(address.searchParams.get("start"));
        if (listed[1] === "users/7" && start === state.failAt) {
          return reply("Service unavailable", "text/plain", 503);
        }
        return reply(
          JSON.stringify(changed.slice(start, start + 2).map((data) => ({ key: data.key, data }))),
          "application/json",
          200,
          {
            "total-results": String(changed.length),
            "last-modified-version": String(lib.version),
          },
        );
      }
      if (address.pathname === "/users/7/items/ATT00001/file") {
        return reply(null, "text/plain", 302, {
          location: `https://files.storage-example.com/wadler?edition=${state.edition}`,
        });
      }
      return reply("Not found", "text/plain", 404);
    }
    if (url.startsWith("https://files.storage-example.com/wadler?edition=")) {
      return reply(
        pdf(
          "Linear types can change the world!",
          "Philip Wadler",
          `Edition ${address.searchParams.get("edition")}`,
        ),
        "application/pdf",
      );
    }
    if (url === "https://export.arxiv.org/pdf/2203.01835") {
      return reply(pdf("Gradual Typing for All, Again"), "application/pdf");
    }
    return reply("Not found", "text/plain", 404);
  });
  return { asked, libraries, state, fetch: fakeFetch };
}

describe("Library, Zotero, SSRF guard, and citations", () => {
  it("reads disposable Zotero SQLite databases with keys, identifiers, and PDFs without writing", () => {
    const home = temporary("zotero");
    const empty = temporary("empty");
    try {
      const { data, base } = createDisposableZotero(home);
      const location = findZotero(home, "darwin", {});
      expect(location).toEqual({ dataDir: data, base });
      const before = NodeFS.readFileSync(NodePath.join(data, "zotero.sqlite"));
      const items = readZotero(location!);
      expect(
        items.map((item) => [
          item.key,
          item.citationKeys,
          item.doi,
          item.arxiv,
          item.title,
          item.year,
          item.pdfs.map((file) => NodePath.relative(home, file).split(NodePath.sep).join("/")),
        ]),
      ).toEqual([
        [
          "AAAA1111",
          ["zhaoMechanical2019"],
          "10.1145/3341716",
          null,
          "A Mechanical Formalization of Higher-Ranked Polymorphic Type Inference",
          2019,
          ["ZoteroData/storage/ATT00001/Zhao 2019.pdf"],
        ],
        ["BBBB2222", ["roe1973"], null, null, "Roe v. Wade", null, []],
        [
          "CCCC3333",
          ["gradual2022"],
          null,
          "2203.01835",
          "Gradual Typing for All, Again",
          null,
          ["Papers/gradual.pdf"],
        ],
      ]);
      expect(NodeFS.readFileSync(NodePath.join(data, "zotero.sqlite")).equals(before)).toBe(true);
      expect(findZotero(empty, "darwin", {})).toBeNull();
    } finally {
      NodeFS.rmSync(home, { recursive: true, force: true });
      NodeFS.rmSync(empty, { recursive: true, force: true });
    }
  });

  it("identifies an entry by DOI, arXiv identifier, verified record, and title with year", () => {
    expect(
      identify(entry("a", { doi: "https://doi.org/10.1145/ABC", title: "Some Long Enough Title" }))
        .ids,
    ).toEqual(["doi:10.1145/abc", "title:somelongenoughtitle|"]);
    expect(
      identify(entry("b", { eprint: "2203.01835v2", archiveprefix: "arXiv", title: "Short" })).ids,
    ).toEqual(["arxiv:2203.01835"]);
    expect(
      identify(
        entry("c", { title: "Found by its record online", year: "2020" }, verified("10.1/x")),
      ).ids,
    ).toEqual(["doi:10.1/x", "title:foundbyitsrecordonline|2020"]);
    expect(
      identify(
        entry(
          "d",
          { title: "Found by its record online" },
          { ...verified("10.1/x")!, status: "mismatch" },
        ),
      ).ids,
    ).toEqual(["title:foundbyitsrecordonline|"]);
    expect(
      identify(
        entry("e", { title: "Deep Sets", author: "Zaheer, Manzil and others", year: "2017" }),
      ).ids,
    ).toEqual(["title:deepsets|2017|zaheer"]);
  });

  it("enforces the SSRF guard so only public web addresses are fetched", () => {
    for (const url of ["https://arxiv.org/pdf/1", "http://link.springer.com/x.pdf"]) {
      expect(publicUrl(url), url).toBe(true);
    }
    for (const url of [
      "http://127.0.0.1:7274/api/state",
      "http://localhost/x",
      "http://192.168.1.2/x",
      "http://10.0.0.1/x",
      "http://169.254.169.254/latest",
      "http://[::1]/x",
      "file:///etc/passwd",
      "data:application/pdf;base64,JVBERi0=",
      "http://printer.local/x",
      "https://exa mple.org/a.pdf",
      "http://localhost./x",
      "http://printer.local./x",
      "http://[::7f00:1]/x",
      "http://[64:ff9b::7f00:1]/x",
    ]) {
      expect(publicUrl(url), url).toBe(false);
    }
  });

  it("takes PDFs from local Zotero by key, DOI, or arXiv identifier and reads their text once", async () => {
    const home = temporary("library-zotero");
    const dir = temporary("library");
    const { data, base } = createDisposableZotero(home);
    const location = { dataDir: data, base };
    const extractor = createTestExtractor();
    const library = new Library(dir, {
      pdfTextExtractor: extractor,
      lookup,
      clock: createFakeClock(),
      findZotero: () => location,
      fetch: asPinnedFetch(async () => {
        throw new Error("offline");
      }),
    });
    try {
      const inputs = [
        entry("zhaoMechanical2019", {
          title: "A mechanical formalization of higher-ranked polymorphic type inference",
        }),
        entry("gradual", { title: "Gradual typing for all, again", eprint: "2203.01835" }),
        entry("roe1973", { title: "Something else entirely, by someone else" }),
      ];
      let status = library.status(inputs, { online: false, zotero: true });
      expect(status.entries["refs.bib#zhaoMechanical2019"]?.find).toBe("waiting");
      await library.idle();
      status = library.status(inputs, { online: false, zotero: true });
      expect(status.pending).toBe(0);
      expect(status.entries["refs.bib#zhaoMechanical2019"]?.pdf?.source).toBe("zotero");
      expect(status.entries["refs.bib#zhaoMechanical2019"]?.pdf?.text).toBe("ready");
      expect(status.entries["refs.bib#gradual"]?.pdf?.source).toBe("zotero");
      expect(status.entries["refs.bib#roe1973"]).toEqual({
        pdf: null,
        find: "off",
        landing: null,
      });

      const gradualHash = status.entries["refs.bib#gradual"]!.pdf!.hash;
      expect(library.file(gradualHash)).toBe(NodePath.join(location.base, "gradual.pdf"));
      expect(NodeFS.readdirSync(NodePath.join(dir, "files"))).toEqual([]);
      const runs = extractor.runs;
      expect((await library.text(gradualHash))?.lines[0]?.text).toBe(
        "Gradual Typing for All, Again",
      );
      expect(extractor.runs).toBe(runs);

      const other = library.status(
        [entry("zhao19", { doi: "10.1145/3341716", title: "Mechanical formalization" })],
        { online: false, zotero: true },
      );
      expect(other.entries["refs.bib#zhao19"]?.pdf?.hash).toBe(
        status.entries["refs.bib#zhaoMechanical2019"]?.pdf?.hash,
      );

      library.remove(inputs[1]!);
      library.status(inputs, { online: false, zotero: true });
      await library.idle();
      status = library.status(inputs, { online: false, zotero: true });
      expect(status.entries["refs.bib#gradual"]?.pdf).toBeNull();
      expect(status.pending).toBe(0);
      expect(NodeFS.existsSync(NodePath.join(location.base, "gradual.pdf"))).toBe(true);

      expect(
        library.status(inputs, { online: false, zotero: false }).entries[
          "refs.bib#zhaoMechanical2019"
        ]?.pdf,
      ).toBeNull();
      library.status(inputs, { online: false, zotero: true });
      await library.idle();
      expect(
        library.status(inputs, { online: false, zotero: true }).entries[
          "refs.bib#zhaoMechanical2019"
        ]?.pdf?.source,
      ).toBe("zotero");

      NodeFS.rmSync(NodePath.join(location.dataDir, "storage", "ATT00001", "Zhao 2019.pdf"));
      library.status(inputs, { online: false, zotero: true });
      await library.idle();
      status = library.status(inputs, { online: false, zotero: true });
      expect(status.entries["refs.bib#zhaoMechanical2019"]?.find).toBe("off");
      expect(status.pending).toBe(0);
    } finally {
      library.stop();
      NodeFS.rmSync(home, { recursive: true, force: true });
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports local Zotero status, unreadable databases, and chosen dataDir overrides", () => {
    const home = temporary("library-zotero-report");
    const dir = temporary("library");
    const { data, base } = createDisposableZotero(home);
    let location: { dataDir: string; base: string | null } | null = { dataDir: data, base };
    const library = new Library(dir, {
      pdfTextExtractor: createTestExtractor(),
      clock: createFakeClock(),
      findZotero: () => location,
    });
    try {
      expect(library.zoteroStatus()).toEqual({
        local: {
          chosen: null,
          state: "ready",
          dataDir: data,
          items: 3,
          withPdf: 2,
          citationKeys: 3,
        },
        account: null,
        use: true,
      });
      const broken = NodePath.join(home, "Broken");
      NodeFS.mkdirSync(broken);
      NodeFS.writeFileSync(NodePath.join(broken, "zotero.sqlite"), "not a database");
      location = { dataDir: broken, base: null };
      expect(library.zoteroStatus().local).toEqual({
        chosen: null,
        state: "unreadable",
        dataDir: broken,
      });
      location = null;
      expect(library.zoteroStatus().local).toEqual({ chosen: null, state: "missing" });
      expect(() => library.setZoteroDir(home)).toThrow(/This folder has no zotero.sqlite/);
      library.setZoteroDir(data);
      expect(library.zoteroStatus().local).toEqual({
        chosen: data,
        state: "ready",
        dataDir: data,
        items: 3,
        withPdf: 2,
        citationKeys: 3,
      });
      NodeFS.renameSync(data, `${data}-moved`);
      expect(library.zoteroStatus().local).toEqual({ chosen: data, state: "missing" });
      library.setZoteroDir(null);
      expect(library.zoteroStatus().local).toEqual({ chosen: null, state: "missing" });
    } finally {
      library.stop();
      NodeFS.rmSync(home, { recursive: true, force: true });
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("syncs Zotero web account PDFs and restricts the API key strictly to api.zotero.org", async () => {
    const dir = temporary("library-account");
    const api = zoteroApi("GOODKEY123");
    const baseFs = nodeFileSystem();
    const writeModes = new Map<string, number | undefined>();
    const trackedFs: FileSystem = {
      ...baseFs,
      writeFileSync(filePath, data, options) {
        writeModes.set(NodePath.basename(filePath), options?.mode);
        baseFs.writeFileSync(filePath, data, options);
      },
    };
    const library = new Library(dir, {
      pdfTextExtractor: createTestExtractor(),
      lookup,
      fetch: api.fetch,
      findZotero: () => null,
      clock: createFakeClock(),
      fs: trackedFs,
    });
    const inputs = [
      entry("wadler90", { title: "Linear types can change the world!" }),
      entry("gradual", { title: "Gradual typing for all, again", eprint: "2203.01835" }),
    ];
    const pdfOf = (key: string, options = { online: true, zotero: true }) =>
      library.status(inputs, { ...options, poll: true }).entries[`refs.bib#${key}`]?.pdf;
    try {
      await expect(library.connectZotero("WRONGKEY1")).rejects.toThrow(
        /Zotero does not accept this key/,
      );
      await library.connectZotero(" GOODKEY123\n");
      const accountWrite = [...writeModes.entries()].find(([name]) =>
        name.startsWith("zotero-account.json."),
      );
      expect(accountWrite?.[1]).toBe(0o600);
      expect(library.zoteroStatus().account?.syncing).toBe(true);
      expect(
        Object.values(library.status(inputs, { online: true, zotero: true }).entries).map(
          (item) => item.find,
        ),
      ).toEqual(["waiting", "waiting"]);
      await library.idle();
      expect(api.asked.some((item) => item.url.includes("arxiv"))).toBe(false);
      const synced = library.zoteroStatus().account!;
      expect({ ...synced, synced: typeof synced.synced }).toEqual({
        username: "researcher",
        syncing: false,
        synced: "number",
        problem: null,
        libraries: [
          { name: null, items: 2, withPdf: 2, citationKeys: 2 },
          { name: "Lab", items: 1, withPdf: 0, citationKeys: 0 },
        ],
      });

      library.status(inputs, { online: false, zotero: true });
      library.setUseZotero(false);
      await library.idle();
      expect(library.pdfOf(inputs[0]!)).toBeNull();
      expect(NodeFS.readdirSync(NodePath.join(dir, "files"))).toEqual([]);
      library.setUseZotero(true);

      library.status(inputs, { online: true, zotero: true });
      await library.idle();
      library.status(inputs, { online: true, zotero: true, poll: true });
      await library.idle();
      expect(pdfOf("wadler90")?.source).toBe("zotero");
      expect(pdfOf("gradual")?.source).toBe("arxiv");
      for (const { url, key } of api.asked) {
        expect(key && new URL(url).host, url).toBe(key ? "api.zotero.org" : undefined);
      }
      expect(
        api.asked.some(
          (item) => item.url.startsWith("https://files.storage-example.com/") && !item.key,
        ),
      ).toBe(true);

      const { hash } = pdfOf("wadler90")!;
      library.setUseZotero(false);
      expect(library.useZotero()).toBe(false);
      expect(library.pdfOf(inputs[0]!)).toBeNull();
      expect(library.file(hash)).toBeNull();
      library.setUseZotero(true);
      library.status(inputs, { online: true, zotero: true });
      await library.idle();
      expect(pdfOf("wadler90")?.hash).toBe(hash);

      const own = api.libraries["users/7"]!;
      Object.assign(
        own.items.find((item) => item.key === "ATT00001")!,
        { version: 11, md5: "a2" },
      );
      own.version = 11;
      api.state.edition = 2;
      library.syncZotero();
      await library.idle();
      expect(pdfOf("wadler90")).toBeNull();
      await library.idle();
      const replaced = pdfOf("wadler90")!;
      expect(replaced.hash).not.toBe(hash);
      expect(library.file(hash)).toBeNull();

      own.version = 12;
      own.deleted = ["ITEM0002"];
      own.items.push({
        key: "ITEM0004",
        version: 12,
        itemType: "conferencePaper",
        title: "Bidirectional typing",
        DOI: "10.1145/3450952",
      });
      library.syncZotero();
      await library.idle();
      expect(api.asked.some((item) => item.url.includes("/users/7/items?since=11&"))).toBe(true);
      expect(api.asked.some((item) => item.url.endsWith("/users/7/deleted?since=11"))).toBe(true);
      expect(library.zoteroStatus().account?.libraries[0]).toEqual({
        name: null,
        items: 2,
        withPdf: 1,
        citationKeys: 1,
      });

      library.disconnectZotero();
      expect(library.zoteroStatus().account).toBeNull();
      expect(library.file(replaced.hash)).toBeNull();
      expect(NodeFS.readdirSync(dir).filter((name) => name.startsWith("zotero-"))).toEqual([]);
    } finally {
      library.stop();
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports revoked Zotero keys and respects Zotero backoff headers", async () => {
    const dir = temporary("library-account-revoked");
    const api = zoteroApi("GOODKEY123");
    const clock = createFakeClock(1_000_000);
    const library = new Library(dir, {
      pdfTextExtractor: createTestExtractor(),
      lookup,
      fetch: api.fetch,
      findZotero: () => null,
      clock,
    });
    const zoteroAsked = () =>
      api.asked.filter((item) => item.url.startsWith("https://api.zotero.org/")).length;
    try {
      api.state.backoff = "5";
      await library.connectZotero("GOODKEY123");
      await library.idle();
      expect(zoteroAsked()).toBe(1);
      expect({ ...library.zoteroStatus().account!, synced: null }).toEqual({
        username: "researcher",
        libraries: [],
        syncing: false,
        synced: null,
        problem: "unreachable",
      });
      expect(
        library.status([entry("wadler90", { title: "Linear types can change the world!" })], {
          online: false,
          zotero: true,
          poll: true,
        }).entries["refs.bib#wadler90"]?.find,
      ).toBe("off");
      clock.advance(6000);
      api.state.backoff = "";
      library.syncZotero();
      await library.idle();
      expect(library.zoteroStatus().account?.problem).toBeNull();
      api.state.revoked = true;
      library.syncZotero();
      await library.idle();
      const account = library.zoteroStatus().account!;
      expect(account.problem).toBe("revoked");
      expect(account.libraries).toHaveLength(2);
    } finally {
      library.stop();
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("restarts an unfinished first sync and isolates reconnect generations", async () => {
    const dir = temporary("library-account-partial");
    const api = zoteroApi("GOODKEY123");
    const library = new Library(dir, {
      pdfTextExtractor: createTestExtractor(),
      lookup,
      fetch: api.fetch,
      findZotero: () => null,
      clock: createFakeClock(),
    });
    try {
      api.state.failAt = 2;
      await library.connectZotero("GOODKEY123");
      await library.idle();
      expect(library.zoteroStatus().account?.problem).toBe("unreachable");
      const own = api.libraries["users/7"]!;
      own.items = own.items.filter((item) => item.key !== "ITEM0001" && item.key !== "ATT00001");
      own.version = 11;
      own.deleted = ["ITEM0001", "ATT00001"];
      api.state.failAt = null;
      library.syncZotero();
      await library.idle();
      expect(library.zoteroStatus().account?.libraries[0]).toEqual({
        name: null,
        items: 1,
        withPdf: 1,
        citationKeys: 1,
      });
      await library.connectZotero("GOODKEY123");
      await library.connectZotero("GOODKEY123");
      await library.idle();
      const account = library.zoteroStatus().account!;
      expect(account.syncing).toBe(false);
      expect(typeof account.synced).toBe("number");
      expect(account.libraries).toHaveLength(2);
    } finally {
      library.stop();
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps a downloaded copy with identical bytes to a Zotero file after Zotero is disabled", async () => {
    const home = temporary("library-twin");
    const dir = temporary("library");
    const { data, base } = createDisposableZotero(home);
    const location = { dataDir: data, base };
    let downloads = 0;
    const fakeFetch: FetchLike = asPinnedFetch(async () => {
      downloads++;
      return new Response(NodeFS.readFileSync(NodePath.join(base, "gradual.pdf")), {
        headers: { "content-type": "application/pdf" },
      });
    });
    const library = new Library(dir, {
      pdfTextExtractor: createTestExtractor(),
      lookup,
      fetch: fakeFetch,
      findZotero: () => location,
      clock: createFakeClock(),
    });
    try {
      const inputs = [
        entry("gradual", { title: "Gradual typing for all, again", eprint: "2203.01835" }),
      ];
      library.status(inputs, { online: true, zotero: true });
      await library.idle();
      expect(
        library.status(inputs, { online: true, zotero: true }).entries["refs.bib#gradual"]?.pdf
          ?.source,
      ).toBe("zotero");
      library.status(inputs, { online: true, zotero: false });
      await library.idle();
      for (let poll = 0; poll < 3; poll++) {
        const status = library.status(inputs, { online: true, zotero: false, poll: true });
        await library.idle();
        expect(status.entries["refs.bib#gradual"]?.pdf?.source).toBe("arxiv");
        expect(status.pending).toBe(0);
      }
      expect(downloads).toBe(1);
      expect(NodeFS.existsSync(NodePath.join(base, "gradual.pdf"))).toBe(true);
    } finally {
      library.stop();
      NodeFS.rmSync(home, { recursive: true, force: true });
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("downloads missing PDFs from arXiv and verified OpenAlex open-access locations", async () => {
    const dir = temporary("library-online");
    const asked: string[] = [];
    const reply = (body: BodyInit, type: string, status = 200) =>
      new Response(body, { status, headers: { "content-type": type } });
    const fakeFetch: FetchLike = asPinnedFetch(async (url) => {
      asked.push(url);
      if (url === "https://export.arxiv.org/pdf/2203.01835") {
        return reply(pdf("Gradual Typing for All, Again"), "application/pdf");
      }
      if (url.startsWith("https://api.openalex.org/works/doi:10.1000%2Fopen")) {
        return reply(
          JSON.stringify({
            best_oa_location: {
              pdf_url: "https://publisher.example/a.pdf",
              source: { type: "journal" },
            },
            locations: [
              { pdf_url: "https://repository.example/wrong.pdf", source: { type: "repository" } },
              { pdf_url: "https://mirror.example/right.pdf", source: { type: "repository" } },
            ],
          }),
          "application/json",
        );
      }
      if (url.startsWith("https://api.openalex.org/works/doi:10.1000%2Fclosed")) {
        return reply(
          JSON.stringify({
            best_oa_location: null,
            locations: [
              { pdf_url: "https://publisher.example/closed.pdf", source: { type: "journal" } },
            ],
          }),
          "application/json",
        );
      }
      if (url.startsWith("https://api.openalex.org/works/doi:10.1000%2Flanding")) {
        return reply(
          JSON.stringify({
            open_access: { is_oa: true, oa_url: "https://publisher.example/chapter" },
            best_oa_location: {
              pdf_url: null,
              landing_page_url: "https://publisher.example/chapter",
              source: { type: "book series" },
            },
            locations: [],
          }),
          "application/json",
        );
      }
      if (url === "https://publisher.example/chapter") {
        return reply(
          '<html><head><meta content="/content/pdf/chapter.pdf" name="citation_pdf_url"/></head></html>',
          "text/html; charset=utf-8",
        );
      }
      if (url === "https://publisher.example/content/pdf/chapter.pdf") {
        return reply(pdf("Lecture Notes", "Let arguments go first"), "application/pdf");
      }
      if (
        url.startsWith(
          "https://api.openalex.org/works?search=Programming%20with%20first-class%20environments",
        )
      ) {
        return reply(
          JSON.stringify({
            results: [
              {
                title: "Programming with environments",
                publication_year: 2024,
                doi: "https://doi.org/10.1000/other",
                open_access: { is_oa: true },
                locations: [
                  {
                    pdf_url: "https://repository.example/other.pdf",
                    source: { type: "repository" },
                  },
                ],
              },
              {
                title: "Programming with First-Class Environments",
                publication_year: 2024,
                doi: "https://doi.org/10.1000/titled",
                open_access: { is_oa: true },
                locations: [
                  {
                    pdf_url: "https://repository.example/titled.pdf",
                    source: { type: "repository" },
                  },
                ],
              },
            ],
          }),
          "application/json",
        );
      }
      if (url === "https://repository.example/titled.pdf") {
        return reply(
          pdf("Programming with first-class environments", "A thesis"),
          "application/pdf",
        );
      }
      if (url === "https://repository.example/wrong.pdf") {
        return reply(pdf("A completely different paper about compilers"), "application/pdf");
      }
      if (url === "https://mirror.example/right.pdf") {
        return reply(
          pdf("Linear types can change", "the world!", "Philip Wadler"),
          "application/pdf",
        );
      }
      return reply("<html>Are you a robot?</html>", "text/html", 403);
    });
    const library = new Library(dir, {
      pdfTextExtractor: createTestExtractor(),
      lookup,
      fetch: fakeFetch,
      findZotero: () => null,
      clock: createFakeClock(),
    });
    try {
      const inputs = [
        entry("gradual", { title: "Gradual typing for all, again", eprint: "2203.01835" }),
        entry("wadler", { title: "Linear types can change the world!", doi: "10.1000/open" }),
        entry("closed", { title: "A work behind a paywall somewhere", doi: "10.1000/closed" }),
        entry("unchecked", { title: "An entry without identifiers" }),
        entry(
          "unknown",
          { title: "An entry no source knows of" },
          { status: "unverified", via: "title", differences: [], unavailable: [], checked: 1 },
        ),
        entry("chapter", { title: "Let arguments go first", doi: "10.1000/landing" }),
        entry(
          "titled",
          { title: "Programming with first-class environments", year: "2024" },
          { status: "unverified", via: "title", differences: [], unavailable: [], checked: 1 },
        ),
      ];
      let status = library.status(inputs, { online: true, zotero: false });
      expect(Object.values(status.entries).map((item) => item.find)).toEqual([
        "searching",
        "waiting",
        "waiting",
        "waiting",
        "waiting",
        "waiting",
        "waiting",
      ]);
      await library.idle();
      status = library.status(inputs, { online: true, zotero: false });
      expect(status.entries["refs.bib#gradual"]?.pdf?.source).toBe("arxiv");
      expect(status.entries["refs.bib#wadler"]?.pdf?.source).toBe("open-access");
      expect(status.entries["refs.bib#wadler"]?.pdf?.url).toBe("https://mirror.example/right.pdf");
      expect(status.entries["refs.bib#closed"]).toEqual({
        pdf: null,
        find: "paywalled",
        landing: "https://doi.org/10.1000/closed",
      });
      expect(status.entries["refs.bib#unknown"]).toEqual({
        pdf: null,
        find: "unidentified",
        landing: null,
      });
      expect(status.entries["refs.bib#chapter"]?.pdf?.url).toBe(
        "https://publisher.example/content/pdf/chapter.pdf",
      );
      expect(status.entries["refs.bib#titled"]?.pdf?.url).toBe(
        "https://repository.example/titled.pdf",
      );
      expect(asked).not.toContain("https://repository.example/other.pdf");
      expect(status.pending).toBe(1);
      expect(NodeFS.readdirSync(NodePath.join(dir, "files"))).toHaveLength(4);

      library.remove(inputs[0]!);
      expect(
        library.status(inputs, { online: true, zotero: false }).entries["refs.bib#gradual"]?.find,
      ).toBe("removed");
      library.status([inputs[0]!], { online: true, zotero: false, retry: true });
      await library.idle();
      expect(
        library.status([inputs[0]!], { online: true, zotero: false }).entries["refs.bib#gradual"]
          ?.pdf,
      ).toBeNull();
      expect(NodeFS.readdirSync(NodePath.join(dir, "files"))).toHaveLength(3);
      const count = asked.length;
      library.status(inputs, { online: true, zotero: false });
      await library.idle();
      expect(asked.length).toBe(count);
      library.status(inputs, { online: true, zotero: false, retry: true });
      await library.idle();
      expect(asked.length).toBeGreaterThan(count);
    } finally {
      library.stop();
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("adds author PDFs to a target entry or auto-matches from first pages", async () => {
    const dir = temporary("library-add");
    const library = new Library(dir, {
      pdfTextExtractor: createTestExtractor(),
      findZotero: () => null,
      clock: createFakeClock(),
    });
    try {
      const inputs = [
        entry("wadler", { title: "Linear types can change the world!", doi: "10.1000/open" }),
        entry("other", { title: "Same title, different work", doi: "10.1000/a" }),
        entry("again", { title: "Same title, different work", doi: "10.1000/b" }),
      ];
      await expect(library.add(Buffer.from("<html>"), inputs)).rejects.toThrow(/not a PDF/);
      expect(await library.add(pdf("Some unrelated notes"), inputs)).toEqual({ entry: null });
      expect(NodeFS.readdirSync(NodePath.join(dir, "files"))).toEqual([]);
      const named = await library.add(pdf("Proceedings 1990", "doi:10.1000/open."), inputs);
      expect(named.entry).toBe("refs.bib#wadler");
      const dropped = await library.add(pdf("My scan of the paper"), inputs, "refs.bib#other");
      expect(dropped.entry).toBe("refs.bib#other");
      await library.idle();
      const status = library.status(inputs, { online: false, zotero: false });
      expect(status.entries["refs.bib#wadler"]?.pdf?.source).toBe("author");
      expect(status.entries["refs.bib#other"]?.pdf?.hash).toBe(dropped.hash);
      expect(status.entries["refs.bib#again"]?.pdf).toBeNull();
      expect(matchPdf((await library.text(dropped.hash!))!, inputs)).toBeNull();

      const files = NodeFS.readdirSync(NodePath.join(dir, "files")).sort();
      await expect(library.add(pdf("x"), inputs, "refs.bib#gone")).rejects.toThrow(
        /no longer in the bibliography/,
      );
      expect(NodeFS.readdirSync(NodePath.join(dir, "files")).sort()).toEqual(files);

      const replaced = await library.add(
        pdf("A better scan of the paper"),
        inputs,
        "refs.bib#other",
      );
      expect(library.file(dropped.hash!)).toBeNull();
      expect(library.file(replaced.hash!)).not.toBeNull();

      const scan = pdf("Yet another scan");
      const [auto, onEntry] = await Promise.all([
        library.add(scan, inputs),
        library.add(scan, inputs, "refs.bib#other"),
      ]);
      expect(auto.entry).toBeNull();
      await library.idle();
      expect(
        library.status(inputs, { online: false, zotero: false }).entries["refs.bib#other"]?.pdf
          ?.hash,
      ).toBe(onEntry.hash);
      expect(library.file(onEntry.hash!)).not.toBeNull();

      library.remove(inputs[0]!);
      expect(await library.add(pdf("Proceedings 1990", "doi:10.1000/open."), inputs)).toEqual({
        entry: null,
      });

      const book = entry("goodfellow", {
        title: "Deep Learning",
        author: "Goodfellow, Ian and Bengio, Yoshua",
        year: "2016",
      });
      const nature = entry("lecun", {
        title: "Deep learning",
        author: "LeCun, Yann",
        year: "2015",
        doi: "10.1038/nature14539",
      });
      const sets = entry("deepsets", {
        title: "Deep Sets",
        author: "Zaheer, Manzil",
        year: "2017",
      });
      await library.add(pdf("Deep Learning", "Ian Goodfellow"), [book, nature, sets], book.id);
      expect(
        (await library.add(pdf("Deep Sets", "Manzil Zaheer"), [book, nature, sets], sets.id)).entry,
      ).toBe(sets.id);
      const shelf = library.status([book, nature, sets], { online: false, zotero: false });
      expect(shelf.entries[book.id]?.pdf).not.toBeNull();
      expect(shelf.entries[nature.id]?.pdf).toBeNull();
      expect(shelf.entries[sets.id]?.pdf).not.toBeNull();
    } finally {
      library.stop();
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("retries unreachable sources after cooldown and never fetches private/malformed URLs", async () => {
    const dir = temporary("library-failures");
    const asked: string[] = [];
    const clock = createFakeClock(1_000_000);
    let offline = true;
    const reply = (body: BodyInit, type: string, status = 200) =>
      new Response(body, { status, headers: { "content-type": type } });
    const fakeFetch: FetchLike = asPinnedFetch(async (url) => {
      asked.push(url);
      if (offline) throw new TypeError("fetch failed");
      if (url.startsWith("https://api.openalex.org/works/doi:10.1000%2Fbusy")) {
        return reply("", "text/plain", 503);
      }
      if (url.startsWith("https://api.openalex.org/works/doi:10.1000%2Flater")) {
        return reply(
          JSON.stringify({
            best_oa_location: {
              pdf_url: "https://repository.example/later.pdf",
              source: { type: "repository" },
            },
            locations: [],
          }),
          "application/json",
        );
      }
      if (url === "https://repository.example/later.pdf") {
        return new Response("Come back later", { status: 503, headers: { "retry-after": "30" } });
      }
      if (url.startsWith("https://api.openalex.org/works/doi:10.1000%2Fodd")) {
        return reply(
          JSON.stringify({
            open_access: { is_oa: true },
            best_oa_location: { landing_page_url: "https://publisher.example/odd" },
            locations: [
              { pdf_url: "https://exa mple.org/a.pdf" },
              { pdf_url: "http://127.0.0.1:7274/api/state" },
            ],
          }),
          "application/json",
        );
      }
      if (url === "https://publisher.example/odd") {
        return reply(
          '<html><head><meta name="citation_pdf_url" content="http://192.168.1.2/paper.pdf"></head>',
          "text/html",
        );
      }
      if (url === "https://export.arxiv.org/pdf/2203.01835") {
        return reply(pdf("Gradual Typing for All, Again"), "application/pdf");
      }
      return reply("missing", "text/plain", 404);
    });
    const library = new Library(dir, {
      pdfTextExtractor: createTestExtractor(),
      lookup,
      fetch: fakeFetch,
      findZotero: () => null,
      clock,
    });
    try {
      const inputs = [
        entry("gradual", { title: "Gradual typing for all, again", eprint: "2203.01835" }),
        entry("busy", { title: "A work on a busy server", doi: "10.1000/busy" }),
        entry("odd", { title: "A work with odd links", doi: "10.1000/odd" }),
        entry("later", {
          title: "A work whose repository asks to come back later",
          doi: "10.1000/later",
        }),
      ];
      library.status(inputs, { online: true, zotero: false });
      await library.idle();
      let status = library.status(inputs, { online: true, zotero: false });
      expect(Object.values(status.entries).map((item) => item.find)).toEqual([
        "unreachable",
        "unreachable",
        "unreachable",
        "unreachable",
      ]);
      expect(status.pending).toBe(0);
      offline = false;
      clock.advance(121000);
      const count = asked.length;
      expect(library.status(inputs, { online: true, zotero: false, poll: true }).pending).toBe(0);
      await library.idle();
      expect(asked.length).toBe(count);

      library.status(inputs, { online: true, zotero: false });
      await library.idle();
      status = library.status(inputs, { online: true, zotero: false });
      expect(status.entries["refs.bib#gradual"]?.pdf?.source).toBe("arxiv");
      expect(status.entries["refs.bib#busy"]?.find).toBe("unreachable");
      expect(status.entries["refs.bib#odd"]?.find).toBe("paywalled");
      expect(status.entries["refs.bib#later"]?.find).toBe("unreachable");
      expect(status.pending).toBe(0);
      expect(asked.some((url) => /127\.0\.0\.1|192\.168|exa mple/.test(url))).toBe(false);
    } finally {
      library.stop();
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("marks a download unreachable when saving to disk fails", async () => {
    const dir = temporary("library-readonly");
    const baseFs = nodeFileSystem();
    const failingFs: FileSystem = {
      ...baseFs,
      writeStream: async () => {
        throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
      },
    };
    const library = new Library(dir, {
      pdfTextExtractor: createTestExtractor(),
      lookup,
      fetch: asPinnedFetch(
        async () =>
          new Response(pdf("Gradual Typing for All, Again"), {
            headers: { "content-type": "application/pdf" },
          }),
      ),
      findZotero: () => null,
      clock: createFakeClock(),
      fs: failingFs,
    });
    try {
      const inputs = [
        entry("gradual", { title: "Gradual typing for all, again", eprint: "2203.01835" }),
      ];
      library.status(inputs, { online: true, zotero: false });
      await library.idle();
      expect(
        library.status(inputs, { online: true, zotero: false }).entries["refs.bib#gradual"]?.find,
      ).toBe("unreachable");
    } finally {
      library.stop();
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("verifies agent-supplied PDF URLs with SSRF checks and first-page title/DOI matching", async () => {
    const dir = temporary("library-agent");
    const asked: string[] = [];
    const reply = (body: BodyInit, type: string, status = 200) =>
      new Response(body, { status, headers: { "content-type": type } });
    const fakeFetch: FetchLike = asPinnedFetch(async (url) => {
      asked.push(url);
      if (url === "https://people.example/girard.pdf") {
        return reply(pdf("Linear Logic", "Jean-Yves Girard"), "application/pdf");
      }
      if (url === "https://people.example/wrong.pdf") {
        return reply(pdf("Proofs and Types"), "application/pdf");
      }
      if (url === "https://people.example/later.pdf") {
        return reply(
          pdf("Twenty years of resource-aware proofs", "As Linear Logic by Girard showed"),
          "application/pdf",
        );
      }
      if (url === "https://people.example/page") {
        return reply("<html><body>Download</body></html>", "text/html");
      }
      return reply("missing", "text/plain", 404);
    });
    const library = new Library(dir, {
      pdfTextExtractor: createTestExtractor(),
      lookup,
      fetch: fakeFetch,
      findZotero: () => null,
      clock: createFakeClock(),
    });
    const girard = entry("girard", {
      title: "Linear logic",
      author: "Girard, Jean-Yves",
      year: "1987",
    });
    try {
      await expect(library.addFrom("https://people.example/wrong.pdf", girard)).rejects.toThrow(
        /shows neither the work's full title nor its DOI/,
      );
      await expect(library.addFrom("https://people.example/later.pdf", girard)).rejects.toThrow(
        /shows neither the work's full title nor its DOI/,
      );
      await expect(library.addFrom("https://people.example/page", girard)).rejects.toThrow(
        /gave no PDF/,
      );
      await expect(library.addFrom("http://10.0.0.5/girard.pdf", girard)).rejects.toThrow(
        /gave no PDF/,
      );
      await expect(library.addFrom("http://localtest.me:7274/api/state", girard)).rejects.toThrow(
        /gave no PDF/,
      );
      expect(asked.some((url) => /10\.0\.0\.5|localtest/.test(url))).toBe(false);
      expect(NodeFS.readdirSync(NodePath.join(dir, "files"))).toEqual([]);
      expect((await library.addFrom("https://people.example/girard.pdf", girard)).pages).toBe(2);
      const pdfOf = () =>
        library.status([girard], { online: false, zotero: false }).entries["refs.bib#girard"]?.pdf;
      expect({ source: pdfOf()?.source, url: pdfOf()?.url }).toEqual({
        source: "agent",
        url: "https://people.example/girard.pdf",
      });
      await expect(library.addFrom("https://people.example/girard.pdf", girard)).rejects.toThrow(
        /girard already has a PDF/,
      );
      library.remove(girard);
      await expect(library.addFrom("https://people.example/girard.pdf", girard)).rejects.toThrow(
        /took this PDF away/,
      );
      expect(pdfOf()).toBeNull();
    } finally {
      library.stop();
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not relabel another work's Zotero PDF or keep a racing finder download", async () => {
    const home = temporary("library-agent-zotero");
    const dir = temporary("library-agent-race");
    const { data, base } = createDisposableZotero(home);
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let notifyArxivStarted = () => {};
    const arxivStarted = new Promise<void>((resolve) => {
      notifyArxivStarted = resolve;
    });
    const reply = (body: BodyInit) =>
      new Response(body, { headers: { "content-type": "application/pdf" } });
    const fakeFetch: FetchLike = asPinnedFetch(async (url) => {
      if (url === "https://people.example/zhao.pdf") {
        return reply(
          NodeFS.readFileSync(NodePath.join(data, "storage", "ATT00001", "Zhao 2019.pdf")),
        );
      }
      if (url === "https://people.example/gradual.pdf") {
        return reply(pdf("Gradual Typing for All, Again", "Author version"));
      }
      if (url === "https://export.arxiv.org/pdf/2203.01835") {
        notifyArxivStarted();
        await gate;
        return reply(pdf("Gradual Typing for All, Again", "arXiv version"));
      }
      return new Response("missing", { status: 404 });
    });
    const library = new Library(dir, {
      pdfTextExtractor: createTestExtractor(),
      lookup,
      fetch: fakeFetch,
      findZotero: () => ({ dataDir: data, base }),
      clock: createFakeClock(),
    });
    const zhao = entry("zhaoMechanical2019", {
      title: "A mechanical formalization of higher-ranked polymorphic type inference",
    });
    const girard = entry("girard", {
      title: "Linear logic",
      author: "Girard, Jean-Yves",
      year: "1987",
    });
    const gradual = entry("gradualAgain", {
      title: "Gradual typing for all, again",
      eprint: "2203.01835",
    });
    const sourceOf = (input: LibraryInput) =>
      library.status([input], { online: false, zotero: true, poll: true }).entries[input.id]?.pdf
        ?.source;
    try {
      library.status([zhao], { online: false, zotero: true });
      await library.idle();
      expect(sourceOf(zhao)).toBe("zotero");
      await expect(library.addFrom("https://people.example/zhao.pdf", girard)).rejects.toThrow(
        /shows neither/,
      );
      expect(sourceOf(zhao)).toBe("zotero");
      expect(NodeFS.readdirSync(NodePath.join(dir, "files"))).toEqual([]);

      library.status([gradual], { online: true, zotero: false });
      await arxivStarted;
      await library.addFrom("https://people.example/gradual.pdf", gradual);
      release();
      await library.idle();
      expect(sourceOf(gradual)).toBe("agent");
      expect(NodeFS.readdirSync(NodePath.join(dir, "files"))).toHaveLength(1);
    } finally {
      release();
      library.stop();
      NodeFS.rmSync(home, { recursive: true, force: true });
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("records citation findings with PDF evidence and marks them stale when PDF or sentence changes", async () => {
    const root = temporary("citation-paper");
    const dir = temporary("citation-library");
    const stateDir = NodePath.join(root, ".papilot-state");
    const clock = createFakeClock();
    const main = (claim: string) =>
      `\\documentclass{article}\n\\begin{document}\n\\section{Introduction}\n${claim}~\\cite{wadler}.\n\\bibliography{refs}\n\\end{document}\n`;
    NodeFS.writeFileSync(
      NodePath.join(root, "main.tex"),
      main("Linear values can be updated in place"),
    );
    NodeFS.writeFileSync(
      NodePath.join(root, "refs.bib"),
      "@article{wadler, title = {Linear types can change the world!}, author = {Wadler, Philip}, year = 1990}\n",
    );
    const library = new Library(dir, {
      pdfTextExtractor: createTestExtractor(),
      findZotero: () => null,
      clock,
    });
    const references = new PaperReferences({
      projectReader: {
        resolveMainDocument: () => "main.tex",
        resolveStateDir: () => stateDir,
        buildOutline: buildTestOutline,
      },
      checker: new ReferenceChecker(null, { clock }),
      library,
      clock,
    });
    const report = () => references.libraryReport(root, { online: false, zotero: false });
    try {
      const inputs = (await report()).entries.map((item) => ({
        id: item.id,
        key: item.key,
        type: item.type,
        fields: Object.fromEntries(item.fields.map((field) => [field.name, field.value])),
      }));
      await library.add(
        pdf(
          "Linear types can change the world!",
          "A linear value is used exactly once,",
          "so it can be updated in place.",
        ),
        inputs,
      );
      const [cited] = (await report()).citations;
      expect({
        keys: cited?.keys,
        section: cited?.section,
        sentence: cited?.sentence,
      }).toEqual({
        keys: ["wadler"],
        section: "1 Introduction",
        sentence: "Linear values can be updated in place [wadler].",
      });
      const finding = await references.recordFinding(root, {
        id: cited!.id,
        key: "wadler",
        verdict: "supported",
        evidence: [{ start: "p3-l1", end: "p2-l1" }],
        note: "Stated directly.",
      });
      expect(
        finding.evidence.map((item) => ({
          quote: item.quote,
          page: item.page,
          pages: item.marks.map((mark) => mark.page),
        })),
      ).toEqual([
        {
          quote: "A linear value is used exactly once, so it can be updated in place.",
          page: 2,
          pages: [2, 3],
        },
      ]);
      expect((await report()).citations[0]?.findings.wadler?.verdict).toBe("supported");
      await expect(
        references.recordFinding(root, {
          id: "gone",
          key: "wadler",
          verdict: "supported",
          evidence: [],
          note: "",
        }),
      ).rejects.toThrow(/No citing sentence has the ID gone/);
      await expect(
        references.recordFinding(root, {
          id: cited!.id,
          key: "girard",
          verdict: "supported",
          evidence: [],
          note: "",
        }),
      ).rejects.toThrow(/This sentence cites wadler, not girard/);
      await expect(
        references.recordFinding(root, {
          id: cited!.id,
          key: "wadler",
          verdict: "maybe",
          evidence: [],
          note: "",
        }),
      ).rejects.toThrow(/The verdict is one of/);
      await expect(
        references.recordFinding(root, {
          id: cited!.id,
          key: "wadler",
          verdict: "supported",
          evidence: [],
          note: "",
        }),
      ).rejects.toThrow(/Give the lines/);
      await expect(
        references.recordFinding(root, {
          id: cited!.id,
          key: "wadler",
          verdict: "partial",
          evidence: [{ start: "p9-l1", end: "p9-l2" }],
          note: "",
        }),
      ).rejects.toThrow(/has no line p9-l1/);

      await library.add(
        pdf("Linear types can change the world!", "Revised edition"),
        inputs,
        inputs[0]!.id,
      );
      expect((await report()).citations[0]?.findings.wadler?.stale).toBe(true);
      NodeFS.writeFileSync(NodePath.join(root, "main.tex"), main("Linear values are never copied"));
      expect((await report()).citations[0]?.findings).toEqual({});
    } finally {
      library.stop();
      NodeFS.rmSync(root, { recursive: true, force: true });
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("suggests library works for uncited sentences, remembers dismissals, and searches library PDFs", async () => {
    const root = temporary("sources-paper");
    const dir = temporary("sources-library");
    const stateDir = NodePath.join(root, ".papilot-state");
    const clock = createFakeClock();
    NodeFS.writeFileSync(
      NodePath.join(root, "main.tex"),
      [
        "\\documentclass{article}\\begin{document}\\section{Introduction}",
        "Linear values can be updated in place \\cite{wadler}.",
        "A linear value is used exactly once, which is why it can be updated destructively.",
        "Our dataset was collected from three hospitals in the spring.",
        "\\bibliography{refs}\\end{document}",
        "",
      ].join("\n"),
    );
    NodeFS.writeFileSync(
      NodePath.join(root, "refs.bib"),
      "@article{wadler, title = {Linear types can change the world!}, doi = {10.1000/open}, year = 1990}\n",
    );
    const library = new Library(dir, {
      pdfTextExtractor: createTestExtractor(),
      findZotero: () => null,
      clock,
    });
    const references = new PaperReferences({
      projectReader: {
        resolveMainDocument: () => "main.tex",
        resolveStateDir: () => stateDir,
        buildOutline: buildTestOutline,
      },
      checker: new ReferenceChecker(null, { clock }),
      library,
      clock,
    });
    const asked: { what: string }[] = [];
    const quick = new QuickCitationChecks(
      () => library,
      async ({ prompt, what }) => {
        asked.push({ what });
        const results = prompt
          .split("## Item ")
          .slice(1)
          .map((block) => {
            const id = block.split("\n")[0] ?? "";
            const anchor = /<(?:[^:>]+:)?(p\d+-l\d+)>/.exec(block)?.[1] ?? "p1-l1";
            return /^Work \[/m.test(block)
              ? {
                  id,
                  key: "wadler",
                  verdict: "supported",
                  note: "Stated.",
                  evidence: [{ start: anchor, end: anchor }],
                }
              : {
                  id,
                  verdict: "supported",
                  note: "Stated.",
                  evidence: [{ start: anchor, end: anchor }],
                };
          });
        return { reply: JSON.stringify({ results }), model: "DeepSeek V4.1 Flash UltraFast" };
      },
      { clock },
    );
    try {
      const { entries } = await references.libraryInputs(root, false);
      await library.add(
        pdf(
          "Linear types can change the world!",
          "A linear value is used exactly once, so it can be updated in place.",
        ),
        entries,
      );
      await library.idle();
      const before = await references.libraryReport(root, { online: false, zotero: false });
      expect(before.uncited).toBe(2);

      const source = {
        task: "check-0000000000000002",
        citations: () => references.citations(root),
        checks: () => references.citationChecks(root),
        suggestions: () => references.citationSuggestions(root),
      };
      quick.start("check-2", source);
      await quick.idle("check-2");
      expect(asked.map((item) => item.what)).toEqual([
        "check citations",
        "find sources for uncited sentences",
      ]);
      const report = await references.libraryReport(root, { online: false, zotero: false });
      const [suggestion] = report.suggestions;
      expect([suggestion?.key, suggestion?.verdict, suggestion?.task, suggestion?.line]).toEqual([
        "wadler",
        "supported",
        "check-0000000000000002",
        3,
      ]);
      expect(suggestion?.evidence[0]?.quote).toMatch(/used exactly once/);

      (await references.citationSuggestions(root)).dismiss(suggestion!.id);
      expect(
        (await references.libraryReport(root, { online: false, zotero: false })).suggestions,
      ).toEqual([]);

      quick.start("check-2", source);
      await quick.idle("check-2");
      expect(asked.slice(2).map((item) => item.what)).toEqual(["check citations"]);

      const found = await searchLibraryPdfs(entries, library, "updated in place");
      expect(found.matches.map((match) => [match.key, match.page, match.text])).toEqual([
        ["wadler", 2, "A linear value is used exactly once, so it can be updated in place."],
      ]);
      expect(await searchLibraryPdfs(entries, library, "   ")).toEqual({
        matches: [],
        nextCursor: null,
      });
      await expect(searchLibraryPdfs(entries, library, "linear", "-1:0")).rejects.toThrow(
        /Search again/,
      );
    } finally {
      library.stop();
      NodeFS.rmSync(root, { recursive: true, force: true });
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("pins validated DNS addresses on initial PDF requests and redirects to defeat DNS rebinding", async () => {
    const dir = temporary("library-rebind");
    const lookupCounts = new Map<string, number>();
    // Simulate a DNS-rebinding resolver that returns a public IP once and a private IP on any second lookup.
    const hostileLookup: DnsLookup = async (host) => {
      const seenCount = (lookupCounts.get(host) ?? 0) + 1;
      lookupCounts.set(host, seenCount);
      if (host === "evil-redirect.example") {
        return [{ address: "127.0.0.1", family: 4 }];
      }
      if (host === "cdn.example") {
        return [{ address: seenCount === 1 ? "93.184.216.34" : "10.0.0.1", family: 4 }];
      }
      return [{ address: seenCount === 1 ? "93.184.215.14" : "127.0.0.1", family: 4 }];
    };
    const seenCalls: { url: string; init: PinnedRequestInit }[] = [];
    const fakeFetch: FetchLike = asPinnedFetch(async (url, init) => {
      seenCalls.push({ url, init });
      if (url === "https://rebind.example/start.pdf") {
        return new Response(null, {
          status: 302,
          headers: { location: "https://cdn.example/final.pdf" },
        });
      }
      if (url === "https://cdn.example/final.pdf") {
        return new Response(pdf("Pinned Download Title", "10.1000/pinned"), {
          headers: { "content-type": "application/pdf" },
        });
      }
      if (url === "https://rebind.example/to-private.pdf") {
        return new Response(null, {
          status: 302,
          headers: { location: "https://evil-redirect.example/secret.pdf" },
        });
      }
      return new Response("Not found", { status: 404 });
    });
    const library = new Library(dir, {
      pdfTextExtractor: createTestExtractor(),
      fetch: fakeFetch,
      lookup: hostileLookup,
      findZotero: () => null,
      clock: createFakeClock(),
    });
    try {
      const work = entry("pinned", { title: "Pinned Download Title", doi: "10.1000/pinned" });
      const added = await library.addFrom("https://rebind.example/start.pdf", work);
      expect(added.hash).toMatch(/^[a-f0-9]{64}$/);
      expect(lookupCounts.get("rebind.example")).toBe(1);
      expect(lookupCounts.get("cdn.example")).toBe(1);
      expect(seenCalls[0]?.url).toBe("https://rebind.example/start.pdf");
      expect(seenCalls[0]?.init.redirect).toBe("manual");
      expect(seenCalls[0]?.init.pinnedAddresses).toEqual([{ address: "93.184.215.14", family: 4 }]);
      expect(seenCalls[1]?.url).toBe("https://cdn.example/final.pdf");
      expect(seenCalls[1]?.init.redirect).toBe("manual");
      expect(seenCalls[1]?.init.pinnedAddresses).toEqual([{ address: "93.184.216.34", family: 4 }]);

      // Redirect to a host resolving to loopback is rejected before fetch is ever invoked on it.
      const second = entry("blocked", { title: "Other Work", doi: "10.1000/other" });
      await expect(
        library.addFrom("https://rebind.example/to-private.pdf", second),
      ).rejects.toThrow(/gave no PDF/);
      expect(seenCalls.some((call) => call.url.includes("evil-redirect.example"))).toBe(false);
    } finally {
      library.stop();
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("binds createPinnedNodeFetch TCP sockets directly to pinnedAddresses without re-resolving DNS", async () => {
    let receivedHostHeader: string | undefined;
    const server = NodeHttp.createServer((req, res) => {
      receivedHostHeader = req.headers.host;
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("pinned-ok");
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    try {
      const address = server.address();
      if (!address || typeof address === "string") {
        throw new Error("Expected TCP address");
      }
      const pinnedFetch = createPinnedNodeFetch();
      // .invalid is guaranteed unresolvable by OS DNS; success proves socket used pinnedAddresses.
      const response = await pinnedFetch(`http://rebind-proof.invalid:${address.port}/ok`, {
        redirect: "manual",
        pinnedAddresses: [{ address: "127.0.0.1", family: 4 }],
      });
      expect(response.status).toBe(200);
      expect(await response.text()).toBe("pinned-ok");
      expect(receivedHostHeader).toBe(`rebind-proof.invalid:${address.port}`);
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
  });

  it("uses process.env by default on Windows so redirected %APPDATA% is honored", () => {
    const home = temporary("win-home");
    const redirected = temporary("win-appdata");
    const data = NodePath.join(home, "CustomZotero");
    const previousAppData = process.env.APPDATA;
    try {
      NodeFS.mkdirSync(data, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(data, "zotero.sqlite"), "");
      const profile = NodePath.join(redirected, "Zotero", "Zotero", "Profiles", "win.default");
      NodeFS.mkdirSync(profile, { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(profile, "prefs.js"),
        `user_pref("extensions.zotero.dataDir", ${JSON.stringify(data)});\nuser_pref("extensions.zotero.useDataDir", true);\n`,
      );

      // Explicit env override still works.
      expect(findZotero(home, "win32", { APPDATA: redirected })).toEqual({
        dataDir: data,
        base: null,
      });
      expect(findZotero(home, "win32", {})).toBeNull();

      // Default Node adapter supplies process.env when caller omits env.
      process.env.APPDATA = redirected;
      const reader = createNodeZoteroReader({ home, platform: "win32" });
      expect(reader.find()).toEqual({ dataDir: data, base: null });
    } finally {
      if (previousAppData === undefined) {
        delete process.env.APPDATA;
      } else {
        process.env.APPDATA = previousAppData;
      }
      NodeFS.rmSync(home, { recursive: true, force: true });
      NodeFS.rmSync(redirected, { recursive: true, force: true });
    }
  });

  it("invalidates Zotero cache and reads consistent snapshots when a live writer commits to WAL", async () => {
    const home = temporary("zotero-wal");
    const dir = temporary("library-wal");
    const { data, base } = createDisposableZotero(home);
    const zoteroDbPath = NodePath.join(data, "zotero.sqlite");
    const bbtDbPath = NodePath.join(data, "better-bibtex.sqlite");
    const liveZotero = new NodeSqlite.DatabaseSync(zoteroDbPath);
    const liveBbt = new NodeSqlite.DatabaseSync(bbtDbPath);
    liveZotero.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;");
    liveBbt.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;");

    const library = new Library(dir, {
      pdfTextExtractor: createTestExtractor(),
      lookup,
      clock: createFakeClock(),
      findZotero: () => ({ dataDir: data, base }),
    });
    try {
      const initial = library.zoteroStatus().local;
      expect(initial).toMatchObject({ state: "ready", items: 3, withPdf: 2, citationKeys: 3 });

      // Live writer adds a new item, PDF attachment, and Better BibTeX key purely in WAL (no checkpoint).
      NodeFS.mkdirSync(NodePath.join(data, "storage", "ATT00099"), { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(data, "storage", "ATT00099", "WAL 2026.pdf"),
        pdf("Live WAL Paper", "10.1000/wal-live"),
      );
      liveZotero.exec(`
        INSERT INTO items VALUES (10, 1, 1, 'EEEE5555'), (11, 2, 1, 'ATT00099');
        INSERT INTO itemDataValues VALUES (20, 'Live WAL Paper'), (21, '10.1000/wal-live'), (22, '2026');
        INSERT INTO itemData VALUES (10, 1, 20), (10, 2, 21), (10, 3, 22);
        INSERT INTO itemAttachments VALUES (11, 10, 1, 'application/pdf', 'storage:WAL 2026.pdf');
      `);
      liveBbt.exec(`INSERT INTO citationkey VALUES (10, 'EEEE5555', 1, 'walLive2026', 0);`);

      expect(NodeFS.statSync(`${zoteroDbPath}-wal`).size).toBeGreaterThan(0);
      expect(NodeFS.statSync(`${bbtDbPath}-wal`).size).toBeGreaterThan(0);

      // Cache must invalidate on -wal changes and observe the uncommitted-to-main-db WAL rows.
      const updated = library.zoteroStatus().local;
      expect(updated).toMatchObject({ state: "ready", items: 4, withPdf: 3, citationKeys: 4 });

      const walWork = entry("walLive2026", { title: "Live WAL Paper" });
      library.status([walWork], { online: false, zotero: true });
      await library.idle();
      const matched = library.status([walWork], { online: false, zotero: true });
      expect(matched.entries["refs.bib#walLive2026"]?.pdf?.source).toBe("zotero");
      expect(matched.entries["refs.bib#walLive2026"]?.pdf?.text).toBe("ready");

      // Live writer remains unblocked and can still commit after reads.
      liveZotero.exec(`INSERT INTO itemDataValues VALUES (23, 'Follow-up write');`);
    } finally {
      library.stop();
      liveZotero.close();
      liveBbt.close();
      NodeFS.rmSync(home, { recursive: true, force: true });
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("notifies change subscribers per completed background job across concurrent lanes", async () => {
    const home = temporary("library-notify-zotero");
    const dir = temporary("library-notify");
    const { data, base } = createDisposableZotero(home);

    let releaseLocal!: () => void;
    let notifyLocalStarted!: () => void;
    const localStarted = new Promise<void>((resolve) => {
      notifyLocalStarted = resolve;
    });
    const baseExtractor = createTestExtractor();
    const gatedExtractor: PdfTextExtractor = {
      async extract(file, key) {
        if (file.endsWith("Zhao 2019.pdf")) {
          notifyLocalStarted();
          await new Promise<void>((resolve) => {
            releaseLocal = resolve;
          });
        }
        return baseExtractor.extract(file, key);
      },
    };

    let releaseOnline!: () => void;
    let notifyOnlineStarted!: () => void;
    const onlineStarted = new Promise<void>((resolve) => {
      notifyOnlineStarted = resolve;
    });
    const gatedFetch: FetchLike = asPinnedFetch(async (url) => {
      if (url === "https://export.arxiv.org/pdf/1706.03762") {
        notifyOnlineStarted();
        await new Promise<void>((resolve) => {
          releaseOnline = resolve;
        });
        return new Response(pdf("Attention Is All You Need"), {
          headers: { "content-type": "application/pdf" },
        });
      }
      return new Response("Not found", { status: 404 });
    });

    const constructorEvents: LibraryChangeEvent[] = [];
    const subscribedEvents: LibraryChangeEvent[] = [];
    let notifyFirstSubscribed!: () => void;
    const firstSubscribed = new Promise<void>((resolve) => {
      notifyFirstSubscribed = resolve;
    });

    const library = new Library(dir, {
      pdfTextExtractor: gatedExtractor,
      fetch: gatedFetch,
      lookup,
      clock: createFakeClock(),
      findZotero: () => ({ dataDir: data, base }),
      onChange: (event) => constructorEvents.push(event),
    });
    const unsubscribe = library.onChange((event) => {
      subscribedEvents.push(event);
      notifyFirstSubscribed();
    });

    try {
      const inputs = [
        entry("zhaoMechanical2019", {
          title: "A mechanical formalization of higher-ranked polymorphic type inference",
        }),
        entry("attention", {
          title: "Attention Is All You Need",
          eprint: "1706.03762",
          archiveprefix: "arXiv",
        }),
      ];
      const status = library.status(inputs, { online: true, zotero: true });
      expect(status.pending).toBe(2);
      await Promise.all([localStarted, onlineStarted]);

      // Complete the online lane job while the local lane job is still running.
      releaseOnline();
      await firstSubscribed;
      expect(subscribedEvents).toEqual([
        { lane: "online", jobId: "find:arxiv:1706.03762", ok: true, pending: 1 },
      ]);

      unsubscribe();
      releaseLocal();
      await library.idle();

      expect(subscribedEvents).toHaveLength(1);
      expect(constructorEvents).toEqual([
        { lane: "online", jobId: "find:arxiv:1706.03762", ok: true, pending: 1 },
        {
          lane: "local",
          jobId: "zotero:title:amechanicalformalizationofhigherrankedpolymorphictypeinference|",
          ok: true,
          pending: 0,
        },
      ]);
    } finally {
      library.stop();
      NodeFS.rmSync(home, { recursive: true, force: true });
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not reuse keep-alive sockets across same-origin requests with different pin sets and rejects plain fetch at the type level", async () => {
    let connections = 0;
    const serverV4 = NodeHttp.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain", connection: "keep-alive" });
      res.end("from-v4");
    });
    serverV4.on("connection", () => {
      connections++;
    });
    await new Promise<void>((resolve) => {
      serverV4.listen(0, "127.0.0.1", resolve);
    });
    const addr = serverV4.address();
    if (!addr || typeof addr === "string") throw new Error("Expected TCP address");

    let serverV6: NodeHttp.Server | null = null;
    try {
      const candidateV6 = NodeHttp.createServer((_req, res) => {
        res.writeHead(200, { "content-type": "text/plain", connection: "keep-alive" });
        res.end("from-v6");
      });
      await new Promise<void>((resolve, reject) => {
        candidateV6.once("error", reject);
        candidateV6.listen(addr.port, "::1", () => {
          candidateV6.off("error", reject);
          resolve();
        });
      });
      serverV6 = candidateV6;
    } catch {
      serverV6 = null;
    }

    try {
      const pinnedFetch = createPinnedNodeFetch();
      const originUrl = `http://same-origin.invalid:${addr.port}/ping`;

      // Type-level check: plain globalThis.fetch must not be assignable to PinnedFetch.
      const checkPinnedType = (transport: PinnedFetch) => transport;
      // @ts-expect-error -- plain fetch ignores pinnedAddresses and must not satisfy PinnedFetch.
      const _rejected = () => checkPinnedType(globalThis.fetch);
      expect(typeof _rejected).toBe("function");

      const first = await pinnedFetch(originUrl, {
        redirect: "manual",
        pinnedAddresses: [{ address: "127.0.0.1", family: 4 }],
      });
      expect(await first.text()).toBe("from-v4");
      expect(connections).toBe(1);

      const second = await pinnedFetch(originUrl, {
        redirect: "manual",
        pinnedAddresses: [{ address: "127.0.0.1", family: 4 }],
      });
      expect(await second.text()).toBe("from-v4");
      // Each pinned request uses agent: false, opening a fresh socket instead of reusing keep-alive.
      expect(connections).toBe(2);

      // Same origin with a different pin set (::1) must never reuse the 127.0.0.1 socket.
      if (serverV6) {
        const third = await pinnedFetch(originUrl, {
          redirect: "manual",
          pinnedAddresses: [{ address: "::1", family: 6 }],
        });
        expect(await third.text()).toBe("from-v6");
        expect(connections).toBe(2);
      } else {
        await expect(
          pinnedFetch(originUrl, {
            redirect: "manual",
            pinnedAddresses: [{ address: "::1", family: 6 }],
          }),
        ).rejects.toThrow();
        expect(connections).toBe(2);
      }
    } finally {
      await new Promise<void>((resolve) => {
        serverV4.close(() => resolve());
      });
      if (serverV6) {
        await new Promise<void>((resolve) => {
          serverV6.close(() => resolve());
        });
      }
    }
  });

  it("rejects the promise instead of crashing when response metadata fails Web Response conversion", async () => {
    const server = NodeNet.createServer((socket) => {
      socket.once("data", () => {
        // Node's HTTP parser accepts status 999, while Web Fetch's new Response() throws RangeError.
        socket.end("HTTP/1.1 999 InvalidStatus\r\nContent-Length: 0\r\n\r\n");
      });
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Expected TCP address");
      const pinnedFetch = createPinnedNodeFetch();
      await expect(
        pinnedFetch(`http://bad-status.invalid:${address.port}/`, {
          redirect: "manual",
          pinnedAddresses: [{ address: "127.0.0.1", family: 4 }],
        }),
      ).rejects.toThrow(RangeError);
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
  });

  it("decompresses gzip, zlib-wrapped deflate, raw deflate, and brotli response bodies in createPinnedNodeFetch", async () => {
    const payload = JSON.stringify({ title: "Compressed Paper", year: 2026 });
    let seenAcceptEncoding: string | undefined;
    const server = NodeHttp.createServer((req, res) => {
      seenAcceptEncoding = req.headers["accept-encoding"];
      if (req.url === "/gzip") {
        res.writeHead(200, { "content-type": "application/json", "content-encoding": "gzip" });
        res.end(NodeZlib.gzipSync(payload));
        return;
      }
      if (req.url === "/deflate") {
        res.writeHead(200, { "content-type": "application/json", "content-encoding": "deflate" });
        res.end(NodeZlib.deflateSync(payload));
        return;
      }
      if (req.url === "/deflate-raw") {
        res.writeHead(200, { "content-type": "application/json", "content-encoding": "deflate" });
        res.end(NodeZlib.deflateRawSync(payload));
        return;
      }
      if (req.url === "/deflate-raw-chunked") {
        res.writeHead(200, { "content-type": "application/json", "content-encoding": "deflate" });
        const raw = NodeZlib.deflateRawSync(payload);
        // Send 1 byte first to exercise the 2-byte zlib-header sniffer across chunk boundaries.
        res.write(raw.subarray(0, 1));
        res.end(raw.subarray(1));
        return;
      }
      if (req.url === "/br") {
        res.writeHead(200, { "content-type": "application/json", "content-encoding": "br" });
        res.end(NodeZlib.brotliCompressSync(payload));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Expected TCP address");
      const pinnedFetch = createPinnedNodeFetch();
      for (const route of ["gzip", "deflate", "deflate-raw", "deflate-raw-chunked", "br"]) {
        const response = await pinnedFetch(`http://compressed.invalid:${address.port}/${route}`, {
          redirect: "manual",
          pinnedAddresses: [{ address: "127.0.0.1", family: 4 }],
        });
        expect(response.status).toBe(200);
        expect(response.headers.get("content-encoding")).toBeNull();
        expect(await response.text()).toBe(payload);
      }
      expect(seenAcceptEncoding).toContain("gzip");
      expect(seenAcceptEncoding).toContain("br");
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }
  });

  it("enforces backpressure in createAutoDeflateDecoder when the consumer is held at the first full buffer", async () => {
    const totalBytes = 2 * 1024 * 1024;
    const compressed = NodeZlib.deflateRawSync(Buffer.alloc(totalBytes, 0x41));
    expect(compressed.length).toBeLessThan(8 * 1024);

    const highWaterMark = 16 * 1024;
    const decoder = createAutoDeflateDecoder({ highWaterMark });
    const firstReadable = new Promise<void>((resolve, reject) => {
      decoder.once("readable", resolve);
      decoder.once("error", reject);
    });

    // Helper: drain an unpaused control inflater on the same payload so zlib's threadpool has ample turns to run.
    const drainControl = () =>
      new Promise<void>((resolve, reject) => {
        const control = NodeZlib.createInflateRaw({ chunkSize: highWaterMark });
        control.on("error", reject);
        control.on("end", resolve);
        control.resume();
        control.end(compressed);
      });

    decoder.end(compressed);
    await firstReadable;
    // Hold the consumer completely without reading while two full 2 MiB control inflations complete.
    await drainControl();
    await drainControl();

    // Inner inflater must be paused with buffered output capped at highWaterMark + 1 chunk.
    expect(decoder.readableEnded).toBe(false);
    expect(decoder.readableLength).toBeGreaterThan(0);
    expect(decoder.readableLength).toBeLessThanOrEqual(highWaterMark * 2);

    // Release the consumer and verify the entire 2 MiB payload arrives intact.
    let received = 0;
    let allMatch = true;
    for await (const chunk of decoder) {
      const buf = chunk as Buffer;
      received += buf.length;
      if (allMatch && buf.some((byte) => byte !== 0x41)) allMatch = false;
    }
    expect(received).toBe(totalBytes);
    expect(allMatch).toBe(true);
  });

  it("rejects all IANA non-global IPv4 and IPv6 ranges including 2001::/23 reserved space while allowing IANA global exceptions", () => {
    for (const valid of [
      "93.184.215.14",
      "1.1.1.1",
      "151.101.1.69",
      // IANA globally reachable exceptions inside 192.0.0.0/24
      "192.0.0.9",
      "192.0.0.10",
      // Standard global unicast IPv6
      "2606:2800:220:1:248:1893:25c8:1946",
      "2001:4860:4860::8888",
      "2606:4700:4700::1111",
      // First address after 2001::/23
      "2001:200::1",
      // IANA globally reachable exceptions inside 2001::/23
      "2001:1::1",
      "2001:1::2",
      "2001:1::3",
      "2001:3::1",
      "2001:4:112::1",
      "2001:20::1",
      "2001:30::1",
    ]) {
      expect(publicAddress(valid), valid).toBe(true);
    }
    for (const blocked of [
      // IPv4 non-global ranges & 192.0.0.0/24 boundaries
      "0.0.0.0",
      "10.0.0.1",
      "100.64.0.1",
      "127.0.0.1",
      "169.254.169.254",
      "172.16.0.1",
      "192.0.0.1",
      "192.0.0.8",
      "192.0.0.11",
      "192.0.2.1",
      "192.88.99.1",
      "192.168.1.1",
      "198.18.0.1",
      "198.51.100.7",
      "203.0.113.5",
      "224.0.0.1",
      "240.0.0.1",
      "255.255.255.255",
      // IPv6 non-global ranges & 2001::/23 reserved boundaries
      "::",
      "::1",
      "::7f00:1",
      "::ffff:127.0.0.1",
      "::ffff:93.184.215.14",
      "::ffff:0:93.184.215.14",
      "64:ff9b::93.184.215.14",
      "64:ff9b:1::1",
      "100::1",
      "2001::1",
      "2001:1::",
      "2001:1::4",
      "2001:2::1",
      "2001:4:113::1",
      "2001:10::1",
      "2001:40::1",
      "2001:1ff::1",
      "2001:1ff:ffff:ffff:ffff:ffff:ffff:ffff",
      "2001:db8::1",
      "2002:7f00:1::1",
      "3fff::1",
      "5f00::1",
      "fc00::1",
      "fd12:3456::1",
      "fe80::1",
      "fe80::1%lo0",
      "febf::1",
      "fec0::1",
      "feff::1",
      "ff00::1",
      "ff02::1",
      "ff0e::1",
    ]) {
      expect(publicAddress(blocked), blocked).toBe(false);
    }
    expect(publicUrl("http://[ff02::1]/x")).toBe(false);
    expect(publicUrl("http://[fec0::1]/x")).toBe(false);
    expect(publicUrl("http://[2001:1ff::1]/x")).toBe(false);
    expect(publicUrl("http://[2001:db8::1]/x")).toBe(false);
    expect(publicUrl("https://[2606:2800:220:1:248:1893:25c8:1946]/paper.pdf")).toBe(true);
  });

  it("surfaces a retryable busy state instead of silently falling back to stale data when Zotero WAL keeps changing", () => {
    const home = temporary("zotero-busy");
    const dir = temporary("library-busy");
    const { data, base } = createDisposableZotero(home);
    const zoteroDbPath = NodePath.join(data, "zotero.sqlite");
    const liveZotero = new NodeSqlite.DatabaseSync(zoteroDbPath);
    liveZotero.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;");
    liveZotero.exec(`INSERT INTO itemDataValues VALUES (99, 'Committed in WAL');`);

    const baseFs = nodeFileSystem();
    let churnWal = true;
    let tick = 1;
    // Simulate a writer mutating the WAL on every snapshot attempt so before/after stamps never match.
    const churningFs: FileSystem = {
      ...baseFs,
      statSync(filePath) {
        const stat = baseFs.statSync(filePath);
        if (churnWal && filePath.endsWith("zotero.sqlite-wal")) {
          return { ...stat, mtimeMs: stat.mtimeMs + tick++ };
        }
        return stat;
      },
    };
    const location = { dataDir: data, base };
    const library = new Library(dir, {
      pdfTextExtractor: createTestExtractor(),
      lookup,
      clock: createFakeClock(),
      fs: churningFs,
      zotero: {
        find: () => location,
        read: (loc) => readZotero(loc, churningFs),
      },
    });
    try {
      let caught: unknown;
      try {
        readZotero(location, churningFs);
      } catch (error) {
        caught = error;
      }
      expect(isZoteroBusyError(caught)).toBe(true);

      // Library surfaces "busy" and keeps entries waiting instead of returning stale immutable data.
      expect(library.zoteroStatus().local).toEqual({
        chosen: null,
        state: "busy",
        dataDir: data,
      });
      const work = entry("zhaoMechanical2019", {
        title: "A mechanical formalization of higher-ranked polymorphic type inference",
      });
      const busyStatus = library.status([work], { online: false, zotero: true });
      expect(busyStatus.pending).toBe(1);
      expect(busyStatus.entries[work.id]?.find).toBe("waiting");

      // Once WAL commits settle, the next call retries and succeeds cleanly.
      churnWal = false;
      expect(library.zoteroStatus().local).toMatchObject({
        chosen: null,
        state: "ready",
        dataDir: data,
        items: 3,
      });
    } finally {
      library.stop();
      liveZotero.close();
      NodeFS.rmSync(home, { recursive: true, force: true });
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not treat non-ENOENT WAL stat errors as absent and never serves stale cache as ready on EIO", () => {
    const home = temporary("zotero-eio");
    const dir = temporary("library-eio");
    const { data, base } = createDisposableZotero(home);
    const zoteroDbPath = NodePath.join(data, "zotero.sqlite");
    const liveZotero = new NodeSqlite.DatabaseSync(zoteroDbPath);
    liveZotero.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;");

    const baseFs = nodeFileSystem();
    let failMode: "none" | "stamp" | "reader" = "none";
    const stampFs: FileSystem = {
      ...baseFs,
      statSync(filePath) {
        if (failMode === "stamp" && filePath.endsWith("zotero.sqlite-wal")) {
          throw Object.assign(new Error("EIO: i/o error on WAL"), { code: "EIO" });
        }
        return baseFs.statSync(filePath);
      },
    };
    const readerFs: FileSystem = {
      ...baseFs,
      statSync(filePath) {
        if (failMode !== "none" && filePath.endsWith("zotero.sqlite-wal")) {
          throw Object.assign(new Error("EIO: i/o error on WAL"), { code: "EIO" });
        }
        return baseFs.statSync(filePath);
      },
    };

    const location = { dataDir: data, base };
    const library = new Library(dir, {
      pdfTextExtractor: createTestExtractor(),
      lookup,
      clock: createFakeClock(),
      fs: stampFs,
      zotero: {
        find: () => location,
        read: (loc) => readZotero(loc, readerFs),
      },
    });
    try {
      // Populate initial cache while healthy.
      expect(library.zoteroStatus().local).toMatchObject({ state: "ready", items: 3 });

      // Commit a new item strictly in WAL (uncheckpointed).
      liveZotero.exec(`
        INSERT INTO items VALUES (20, 1, 1, 'FFFF6666');
        INSERT INTO itemDataValues VALUES (30, 'Committed In WAL Under EIO');
        INSERT INTO itemData VALUES (20, 1, 30);
      `);
      expect(NodeFS.statSync(`${zoteroDbPath}-wal`).size).toBeGreaterThan(0);

      // 1. Direct readZotero must throw EIO rather than treating WAL as absent and losing the committed row.
      failMode = "reader";
      expect(() => readZotero(location, readerFs)).toThrow(/EIO/);

      // 2. When reader hits EIO, Library must report "unreadable" instead of serving its prior 3-item cache as ready.
      expect(library.zoteroStatus().local).toEqual({
        chosen: null,
        state: "unreadable",
        dataDir: data,
      });

      // Re-populate cache while healthy, then fail statSync directly in localZotero's stamp check.
      failMode = "none";
      expect(library.zoteroStatus().local).toMatchObject({ state: "ready", items: 4 });
      failMode = "stamp";
      expect(library.zoteroStatus().local).toEqual({
        chosen: null,
        state: "unreadable",
        dataDir: data,
      });

      // Recovery once I/O error clears.
      failMode = "none";
      expect(library.zoteroStatus().local).toMatchObject({ state: "ready", items: 4 });
    } finally {
      library.stop();
      liveZotero.close();
      NodeFS.rmSync(home, { recursive: true, force: true });
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps reading Zotero with legacy pre-v6 Better BibTeX schemas, but surfaces BBT WAL snapshot errors", () => {
    const home = temporary("zotero-bbt-errors");
    const dir = temporary("library-bbt-errors");
    const { data, base } = createDisposableZotero(home);
    const location = { dataDir: data, base };
    const bbtPath = NodePath.join(data, "better-bibtex.sqlite");
    const bbtWalPath = `${bbtPath}-wal`;
    const library = new Library(dir, {
      pdfTextExtractor: createTestExtractor(),
      lookup,
      clock: createFakeClock(),
      findZotero: () => location,
    });
    try {
      // 1. Healthy BBT database populates cache with BBT citation key.
      expect(library.zoteroStatus().local).toMatchObject({
        state: "ready",
        items: 3,
        citationKeys: 3,
      });

      // 2. Directory at better-bibtex.sqlite-wal breaks snapshot: must throw & report "unreadable", not silently drop BBT keys.
      NodeFS.mkdirSync(bbtWalPath);
      expect(() => readZotero(location)).toThrow(/Expected regular Zotero file/);
      expect(library.zoteroStatus().local).toEqual({
        chosen: null,
        state: "unreadable",
        dataDir: data,
      });

      // Removing the bogus directory restores healthy state with BBT keys intact.
      NodeFS.rmdirSync(bbtWalPath);
      expect(library.zoteroStatus().local).toMatchObject({
        state: "ready",
        items: 3,
        citationKeys: 3,
      });

      // 3. Pre-v6 Better BibTeX DB lacking the citationkey table stays usable without throwing.
      NodeFS.rmSync(bbtPath);
      const legacyNoTable = new NodeSqlite.DatabaseSync(bbtPath);
      legacyNoTable.exec("CREATE TABLE keys(itemKey TEXT);");
      legacyNoTable.close();
      const itemsNoTable = readZotero(location);
      expect(itemsNoTable).toHaveLength(3);
      expect(itemsNoTable.find((item) => item.key === "AAAA1111")?.citationKeys).toEqual([]);
      expect(library.zoteroStatus().local).toMatchObject({
        state: "ready",
        items: 3,
        citationKeys: 2,
      });

      // 4. Legacy Better BibTeX DB with an older citationkey table missing expected columns also stays usable.
      NodeFS.rmSync(bbtPath);
      const legacyMissingCol = new NodeSqlite.DatabaseSync(bbtPath);
      legacyMissingCol.exec("CREATE TABLE citationkey(oldKey TEXT);");
      legacyMissingCol.close();
      expect(readZotero(location)).toHaveLength(3);

      // 5. EACCES on better-bibtex.sqlite stat must throw instead of silently dropping BBT keys.
      const baseFs = nodeFileSystem();
      const eaccesFs: FileSystem = {
        ...baseFs,
        existsSync(filePath) {
          if (filePath.endsWith("better-bibtex.sqlite")) return false;
          return baseFs.existsSync(filePath);
        },
        statSync(filePath) {
          if (filePath.endsWith("better-bibtex.sqlite")) {
            throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
          }
          return baseFs.statSync(filePath);
        },
      };
      expect(() => readZotero(location, eaccesFs)).toThrow(/EACCES/);
    } finally {
      library.stop();
      NodeFS.rmSync(home, { recursive: true, force: true });
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps a single pump per lane when an onChange subscriber re-entrantly enqueues work", async () => {
    const dir = temporary("library-reentrant");
    let inFlight = 0;
    let maxInFlight = 0;
    const fetched: string[] = [];
    const fakeFetch: FetchLike = asPinnedFetch(async (url) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      fetched.push(url);
      try {
        await Promise.resolve();
        if (url === "https://export.arxiv.org/pdf/1706.03762") {
          return new Response(pdf("Attention Is All You Need"), {
            headers: { "content-type": "application/pdf" },
          });
        }
        if (url === "https://export.arxiv.org/pdf/2203.01835") {
          return new Response(pdf("Gradual Typing for All, Again"), {
            headers: { "content-type": "application/pdf" },
          });
        }
        if (url === "https://export.arxiv.org/pdf/2104.04692") {
          return new Response(pdf("Third Reentrant Work"), {
            headers: { "content-type": "application/pdf" },
          });
        }
        return new Response("Not found", { status: 404 });
      } finally {
        inFlight--;
      }
    });

    const first = entry("first", { title: "Attention Is All You Need", eprint: "1706.03762" });
    const second = entry("second", {
      title: "Gradual Typing for All, Again",
      eprint: "2203.01835",
    });
    const third = entry("third", { title: "Third Reentrant Work", eprint: "2104.04692" });

    const library = new Library(dir, {
      pdfTextExtractor: createTestExtractor(),
      fetch: fakeFetch,
      lookup,
      findZotero: () => null,
      clock: createFakeClock(),
    });
    const completed: LibraryChangeEvent[] = [];
    let enqueuedThird = false;
    library.onChange((event) => {
      completed.push(event);
      if (!enqueuedThird && event.lane === "online") {
        enqueuedThird = true;
        // Re-entrantly enqueue onto the same online lane while the first pump is still active.
        library.status([third], { online: true, zotero: false });
      }
    });

    try {
      library.status([first, second], { online: true, zotero: false });
      await library.idle();

      expect(maxInFlight).toBe(1);
      expect(completed.map((event) => event.jobId)).toEqual([
        "find:arxiv:1706.03762",
        "find:arxiv:2203.01835",
        "find:arxiv:2104.04692",
      ]);
      expect(completed.at(-1)?.pending).toBe(0);
      expect(fetched).toHaveLength(3);
    } finally {
      library.stop();
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });
});
