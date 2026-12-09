// @effect-diagnostics nodeBuiltinImport:off -- Uses node:crypto for deterministic SHA-256 entry cache keys.
import * as NodeCrypto from "node:crypto";
import type { Clock, DnsLookup, FetchLike, FileSystem, JsonStore, Logger } from "./deps.ts";
import { guardedFetch } from "./net.ts";
import { FileJsonStore, nodeClock, nodeDnsLookup, nodeFetch, noopLogger } from "./node.ts";
import type {
  CheckDifference,
  CheckRecord,
  ReferenceCheck,
  ReferenceChecks,
  References,
} from "./types.ts";

export interface CheckInput {
  id: string;
  type: string;
  fields: Record<string, string>;
}

export type Fetch = FetchLike;

interface Candidate {
  record: CheckRecord;
  families: string[];
  preprint: boolean;
  kind?: string;
}

type Lookup<T> = T | "unavailable";

const AGENT = "Papilot bibliography check (+https://github.com/PapilotAI/papilot)";

// Milliseconds between requests to a host (arXiv requests >=3 s; DBLP asks for restraint).
const PACE: Record<string, number> = {
  "doi.org": 200,
  "api.crossref.org": 250,
  "dblp.org": 1000,
  "export.arxiv.org": 3000,
};

const LETTERS: Record<string, string> = {
  ss: "ss",
  o: "o",
  O: "O",
  aa: "a",
  AA: "A",
  ae: "ae",
  AE: "AE",
  oe: "oe",
  OE: "OE",
  l: "l",
  L: "L",
  i: "i",
  j: "j",
};

const GREEK: Record<string, string> = Object.fromEntries(
  "alpha α beta β gamma γ delta δ epsilon ε varepsilon ε zeta ζ eta η theta θ vartheta θ iota ι kappa κ lambda λ mu μ nu ν xi ξ pi π rho ρ sigma σ tau τ upsilon υ phi φ varphi φ chi χ psi ψ omega ω Gamma Γ Delta Δ Theta Θ Lambda Λ Xi Ξ Pi Π Sigma Σ Phi Φ Psi Ψ Omega Ω"
    .split(" ")
    .flatMap((word, index, all) => (index % 2 ? [] : [[word, all[index + 1] ?? ""]])),
);

export function plain(text: string): string {
  return text
    .replace(/<\/?(?:i|b|em|strong|sub|sup|scp|tt|span|mml:[a-z]+)\b[^>]*>/gi, "")
    .replace(/\\([A-Za-z]+)(?![A-Za-z])/g, (match, name: string) => GREEK[name] ?? match)
    .replace(/\\\\|\\[ ,;:!]/g, " ")
    .replace(
      /\\[`'^"~=.]\s*(?:\{\s*\\?([A-Za-z])\s*\}|\\?([A-Za-z]))/g,
      (_, braced: string | undefined, bare: string | undefined) => braced ?? bare ?? "",
    )
    .replace(
      /\\[uvHtcdbkr](?:\s*\{\s*\\?([A-Za-z])\s*\}|\s+\\?([A-Za-z]))/g,
      (_, braced: string | undefined, bare: string | undefined) => braced ?? bare ?? "",
    )
    .replace(
      /\\(ss|aa|AA|ae|AE|oe|OE|o|O|l|L|i|j)(?![A-Za-z])\s*/g,
      (_, ch: string) => LETTERS[ch] ?? "",
    )
    .replace(/\\([&%$#_{}])/g, "$1")
    .replace(/\\(LaTeX|TeX)(?![A-Za-z])/g, "$1")
    .replace(/\\[A-Za-z]+\*?\s*/g, "")
    .replace(/[{}$]/g, "")
    .replace(/~/g, " ")
    .replace(/-{2,3}/g, "-")
    .replace(/\s+/g, " ")
    .trim();
}

const fold = (text: string) =>
  text
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase();

export const compact = (text: string): string => fold(plain(text)).replace(/[^\p{L}\p{N}]+/gu, "");

function similarity(a: string, b: string): number {
  if (!a || !b) return 0;
  if (a === b) return 1;
  let previous = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      row[j] = Math.min(
        (previous[j] ?? 0) + 1,
        (row[j - 1] ?? 0) + 1,
        (previous[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
    previous = row;
  }
  return 1 - (previous[b.length] ?? 0) / Math.max(a.length, b.length);
}

export function titleScore(a: string, b: string): number {
  const x = compact(a);
  const y = compact(b);
  if (x && x === y) return 1;
  const main = (title: string) => compact(plain(title).split(/\s*(?:[:.?!]|\s[-–—])\s+/)[0] ?? "");
  const subtitle =
    (x.length >= 15 && main(b) === x && y !== x) || (y.length >= 15 && main(a) === y && x !== y)
      ? 0.9
      : 0;
  return Math.max(similarity(x.slice(0, 400), y.slice(0, 400)), subtitle);
}

function splitNames(value: string): string[] {
  const names: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < value.length; i++) {
    if (value[i] === "{") depth++;
    else if (value[i] === "}") depth--;
    else if (depth === 0 && /\s/.test(value[i] ?? "")) {
      const match = /^\s+and\s+/i.exec(value.slice(i));
      if (match) {
        names.push(value.slice(start, i));
        i += match[0].length - 1;
        start = i + 1;
      }
    }
  }
  names.push(value.slice(start));
  return names.map((name) => name.trim()).filter(Boolean);
}

function topLevel(name: string, separator: RegExp): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = "";
  for (const ch of name) {
    if (ch === "{") depth++;
    if (ch === "}") depth--;
    if (depth === 0 && separator.test(ch)) {
      parts.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  parts.push(current);
  return parts.map((part) => part.trim()).filter(Boolean);
}

export function bibAuthors(value: string): {
  names: string[];
  families: string[];
  others: boolean;
} {
  const names: string[] = [];
  const families: string[] = [];
  let others = false;
  for (const name of splitNames(value)) {
    if (name.toLowerCase() === "others") {
      others = true;
      continue;
    }
    let family: string;
    if (/^\{[^{}]*\}$/.test(name)) {
      family = name;
    } else {
      const commaParts = topLevel(name, /,/);
      if (commaParts.length > 1) {
        family = commaParts[0] ?? "";
      } else {
        const words = topLevel(name, /\s/);
        const von = words.findIndex(
          (word, index) => index > 0 && index < words.length - 1 && /^[a-z]/.test(word),
        );
        family = words.slice(von > 0 ? von : words.length - 1).join(" ");
      }
    }
    names.push(plain(comma(name)));
    families.push(compact(family));
  }
  return { names, families, others };
}

function comma(name: string): string {
  const parts = topLevel(name, /,/);
  return parts.length === 2 ? `${parts[1]} ${parts[0]}` : name;
}

const recordFamily = (name: string) =>
  compact(
    name
      .replace(/\s+\d{4}$/, "")
      .trim()
      .split(/\s+/)
      .at(-1) ?? "",
  );

const sameFamily = (a: string, b: string) =>
  a === b || (Math.min(a.length, b.length) >= 3 && (a.endsWith(b) || b.endsWith(a)));

export function doiOf(fields: Record<string, string>): string | null {
  const clean = (value: string) =>
    value
      .replace(/\\_/g, "_")
      .replace(/^\s*(?:https?:\/\/(?:dx\.)?doi\.org\/|doi:\s*)/i, "")
      .replace(/[\s.,;]+$/, "")
      .trim();
  if (fields.doi) {
    const doi = clean(fields.doi);
    if (/^10\.\d{4,9}\/\S+$/.test(doi)) return doi;
  }
  const inUrl = /doi\.org\/(10\.\d{4,9}\/[^\s}]+)/i.exec(fields.url ?? "");
  return inUrl?.[1] ? clean(inUrl[1]) : null;
}

const ARXIV = /(\d{4}\.\d{4,5}|[a-z-]+(?:\.[A-Z]{2})?\/\d{7})(?:v\d+)?/;

export function arxivOf(fields: Record<string, string>): string | null {
  const kind = (fields.archiveprefix ?? fields.eprinttype ?? "").toLowerCase();
  if (fields.eprint && (kind === "arxiv" || !kind)) {
    const match = new RegExp(`^\\s*(?:arxiv:)?${ARXIV.source}\\s*$`, "i").exec(fields.eprint);
    if (match?.[1]) return match[1];
  }
  if (fields.arxiv) {
    const match = ARXIV.exec(fields.arxiv);
    if (match?.[1]) return match[1];
  }
  const url = /arxiv\.org\/(?:abs|pdf)\/([^\s}?#]+)/i.exec(fields.url ?? "");
  if (url?.[1]) {
    const match = ARXIV.exec(url[1]);
    if (match?.[1]) return match[1];
  }
  for (const name of ["journal", "note", "howpublished", "booktitle", "publisher"]) {
    const match = new RegExp(`arXiv:\\s*${ARXIV.source}`, "i").exec(fields[name] ?? "");
    if (match?.[1]) return match[1];
  }
  const doi = /^10\.48550\/arxiv\.(.+)$/i.exec(doiOf(fields) ?? "");
  return doi?.[1] ? (ARXIV.exec(doi[1])?.[1] ?? null) : null;
}

const yearOf = (fields: Record<string, string>) => {
  const match = /\b(\d{4})\b/.exec(fields.year ?? fields.date ?? "");
  return match?.[1] ? Number(match[1]) : null;
};

interface Answer {
  status: number;
  type: string;
  body: string;
}

export class Http {
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly last = new Map<string, number>();
  private readonly down = new Map<string, number>();
  private readonly fetcher: FetchLike;
  private readonly pace: Record<string, number>;
  private readonly clock: Clock;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<unknown>;
  private readonly lookup: DnsLookup;

  constructor(
    fetcher: FetchLike = nodeFetch,
    pace: Record<string, number> = PACE,
    now?: () => number,
    sleep?: (ms: number) => Promise<unknown>,
    lookup: DnsLookup = nodeDnsLookup,
  ) {
    this.clock = nodeClock();
    this.fetcher = fetcher;
    this.pace = pace;
    this.now = now ?? (() => this.clock.now());
    this.sleep = sleep ?? ((ms) => this.clock.sleep(ms));
    this.lookup = lookup;
  }

  get(url: string, accept: string): Promise<Lookup<Answer>> {
    const host = new URL(url).hostname;
    const run = (this.queues.get(host) ?? Promise.resolve()).then(() =>
      this.request(host, url, accept),
    );
    this.queues.set(
      host,
      run.catch(() => {}),
    );
    return run;
  }

  private async paceHost(host: string): Promise<void> {
    const wait = (this.last.get(host) ?? 0) + (this.pace[host] ?? 500) - this.now();
    if (wait > 0) await this.sleep(wait);
    this.last.set(host, this.now());
  }

  private async request(host: string, url: string, accept: string): Promise<Lookup<Answer>> {
    if ((this.down.get(host) ?? 0) > this.now()) return "unavailable";
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const fetched = await guardedFetch({
          url,
          fetch: this.fetcher,
          lookup: this.lookup,
          clock: this.clock,
          headers: () => ({ Accept: accept, "User-Agent": AGENT }),
          signal: AbortSignal.timeout(15000),
          pace: (hopHost) => this.paceHost(hopHost),
        });
        if (!fetched.ok) {
          if (fetched.reason === "blocked") return "unavailable";
          if (attempt < 2) {
            await this.sleep(1000 * (attempt + 1));
            continue;
          }
          this.down.set(host, this.now() + 2 * 60000);
          return "unavailable";
        }
        const { response } = fetched;
        const type = response.headers.get("content-type") ?? "";
        const body = await response.text();
        if (
          response.status === 202 ||
          (accept.includes("json") && response.ok && !type.includes("json"))
        ) {
          this.down.set(host, this.now() + 10 * 60000);
          return "unavailable";
        }
        if (response.status === 429 || response.status >= 500) {
          const after = Number(response.headers.get("retry-after"));
          if (attempt < 2) {
            await this.sleep(
              Math.min(
                Number.isFinite(after) && after > 0 ? after * 1000 : 1500 * (attempt + 1),
                10000,
              ),
            );
            continue;
          }
          this.down.set(host, this.now() + 5 * 60000);
          return "unavailable";
        }
        return { status: response.status, type, body };
      } catch {
        if (attempt < 2) {
          await this.sleep(1000 * (attempt + 1));
          continue;
        }
        this.down.set(host, this.now() + 2 * 60000);
        return "unavailable";
      }
    }
    return "unavailable";
  }
}

const asRecord = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;

const first = (value: unknown): string | undefined => {
  const item = Array.isArray(value) ? value[0] : value;
  return typeof item === "string" ? item : undefined;
};

function dateYear(value: unknown): number | null {
  const record = asRecord(value);
  const parts = record?.["date-parts"];
  if (!Array.isArray(parts) || !Array.isArray(parts[0])) return null;
  const year = parts[0][0];
  return typeof year === "number" && Number.isInteger(year) ? year : null;
}

function cslCandidate(raw: unknown, source: CheckRecord["source"]): Candidate | null {
  const item = asRecord(raw);
  const title = first(item?.title);
  if (!item || !title) return null;
  const people = Array.isArray(item.author) ? item.author : [];
  const authors = people
    .map((entry) => {
      const person = asRecord(entry);
      if (!person) return "";
      if (typeof person.literal === "string") return person.literal;
      if (typeof person.name === "string") return person.name;
      return [person.given, person.family]
        .filter((part): part is string => typeof part === "string" && part.length > 0)
        .join(" ");
    })
    .filter(Boolean);
  const families = people
    .map((entry) => {
      const person = asRecord(entry);
      const rawName = person?.family ?? person?.literal ?? person?.name ?? "";
      return compact(typeof rawName === "string" ? rawName : "");
    })
    .filter(Boolean);
  const year = dateYear(
    item.issued ?? item.published ?? item["published-print"] ?? item["published-online"],
  );
  const doi = typeof item.DOI === "string" ? item.DOI : null;
  const venue =
    first(item["container-title"]) ||
    (typeof item.publisher === "string" ? item.publisher : null) ||
    null;
  const rawUrl = typeof item.URL === "string" ? item.URL : "";
  return {
    record: {
      source,
      title: plain(String(title)),
      authors,
      year,
      venue,
      doi,
      url: doi ? `https://doi.org/${doi}` : rawUrl,
    },
    families,
    preprint: item.type === "posted-content" || /arxiv/i.test(String(item.publisher ?? "")),
    ...(typeof item.type === "string" ? { kind: item.type } : {}),
  };
}

async function byDoi(http: Http, doi: string): Promise<Lookup<Candidate | null>> {
  const url = "https://doi.org/" + doi.split("/").map(encodeURIComponent).join("/");
  const answer = await http.get(url, "application/vnd.citationstyles.csl+json");
  if (answer === "unavailable") return answer;
  if (answer.status === 404) return null;
  if (answer.status !== 200) return "unavailable";
  try {
    return cslCandidate(JSON.parse(answer.body), "doi") ?? "unavailable";
  } catch {
    return "unavailable";
  }
}

async function searchCrossref(
  http: Http,
  title: string,
  names: string[],
): Promise<Lookup<Candidate[]>> {
  const query = new URLSearchParams({
    "query.bibliographic": [title, ...names.slice(0, 4)].join(" "),
    rows: "10",
    select: "DOI,title,author,issued,container-title,type,publisher",
  });
  const answer = await http.get(`https://api.crossref.org/works?${query}`, "application/json");
  if (answer === "unavailable" || answer.status !== 200) return "unavailable";
  try {
    const parsed = asRecord(JSON.parse(answer.body));
    const message = asRecord(parsed?.message);
    const items = Array.isArray(message?.items) ? message.items : [];
    return items
      .map((item) => cslCandidate(item, "crossref"))
      .filter((candidate): candidate is Candidate => candidate !== null);
  } catch {
    return "unavailable";
  }
}

async function searchDblp(http: Http, title: string): Promise<Lookup<Candidate[]>> {
  const query = new URLSearchParams({ q: title, format: "json", h: "5" });
  const answer = await http.get(`https://dblp.org/search/publ/api?${query}`, "application/json");
  if (answer === "unavailable" || answer.status !== 200) return "unavailable";
  try {
    const parsed = asRecord(JSON.parse(answer.body));
    const result = asRecord(parsed?.result);
    const hitsObj = asRecord(result?.hits);
    const hits = Array.isArray(hitsObj?.hit) ? hitsObj.hit : [];
    return hits.flatMap((rawHit): Candidate[] => {
      const hit = asRecord(rawHit);
      const info = asRecord(hit?.info) ?? {};
      const authorsObj = asRecord(info.authors);
      const people = authorsObj?.author;
      const list = (Array.isArray(people) ? people : people ? [people] : []).map((entry) => {
        const obj = asRecord(entry);
        const text = obj?.text ?? entry;
        return String(text).replace(/\s+\d{4}$/, "");
      });
      if (!info.title) return [];
      const rawUrl =
        typeof info.url === "string" ? info.url : typeof info.ee === "string" ? info.ee : "";
      return [
        {
          record: {
            source: "dblp",
            title: String(info.title).replace(/\.$/, ""),
            authors: list,
            year: Number(info.year) || null,
            venue: first(info.venue) ?? null,
            doi: typeof info.doi === "string" ? info.doi : null,
            url: rawUrl,
          },
          families: list.map(recordFamily),
          preprint: /corr/i.test(String(info.venue ?? "")),
        },
      ];
    });
  } catch {
    return "unavailable";
  }
}

const decode = (text: string) =>
  text
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(Number(dec)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");

function atomCandidates(xml: string): Candidate[] {
  return [...xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)].flatMap((match): Candidate[] => {
    const entry = match[1] ?? "";
    const tag = (name: string) =>
      decode(new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`).exec(entry)?.[1] ?? "")
        .replace(/\s+/g, " ")
        .trim();
    const id = ARXIV.exec(tag("id"))?.[1];
    const title = tag("title");
    if (!id || !title) return [];
    const authors = [...entry.matchAll(/<author>\s*<name>([\s\S]*?)<\/name>/g)].map((author) =>
      decode(author[1] ?? "").trim(),
    );
    return [
      {
        record: {
          source: "arxiv",
          title,
          authors,
          year: Number(/^(\d{4})/.exec(tag("published"))?.[1]) || null,
          venue: tag("arxiv:journal_ref") || "arXiv",
          doi: tag("arxiv:doi") || null,
          url: `https://arxiv.org/abs/${id}`,
        },
        families: authors.map(recordFamily),
        preprint: true,
      },
    ];
  });
}

async function byArxiv(http: Http, id: string): Promise<Lookup<Candidate | null>> {
  const answer = await http.get(
    `https://export.arxiv.org/api/query?id_list=${encodeURIComponent(id)}`,
    "application/atom+xml",
  );
  if (answer === "unavailable" || answer.status !== 200) return "unavailable";
  return atomCandidates(answer.body)[0] ?? null;
}

async function searchArxiv(http: Http, title: string): Promise<Lookup<Candidate[]>> {
  const words = fold(title)
    .replace(/[^\p{L}\p{N}\s-]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  const answer = await http.get(
    `https://export.arxiv.org/api/query?search_query=${encodeURIComponent(`ti:"${words}"`)}&max_results=5`,
    "application/atom+xml",
  );
  if (answer === "unavailable" || answer.status !== 200) return "unavailable";
  return atomCandidates(answer.body);
}

interface Entry {
  type: string;
  title: string;
  authors: ReturnType<typeof bibAuthors>;
  year: number | null;
  doi: string | null;
}

function readEntry(type: string, fields: Record<string, string>): Entry {
  return {
    type: type.toLowerCase(),
    title: plain(fields.title ?? ""),
    authors: bibAuthors(fields.author ?? fields.editor ?? ""),
    year: yearOf(fields),
    doi: doiOf(fields),
  };
}

const yearAgrees = (entry: Entry, candidate: Candidate) =>
  entry.year === null ||
  candidate.record.year === null ||
  entry.year === candidate.record.year ||
  (candidate.preprint &&
    entry.year > candidate.record.year &&
    entry.year - candidate.record.year <= 2);

function authorsAgree(entry: Entry, candidate: Candidate) {
  const bib = entry.authors.families;
  const record = candidate.families;
  if (!bib.length || !record.length) return { first: true, all: true, order: true };
  const found = bib.filter((family) =>
    record.some((candidateFamily) => sameFamily(family, candidateFamily)),
  );
  const counted = entry.authors.others ? bib.length <= record.length : bib.length === record.length;
  const firstBib = bib[0] ?? "";
  const firstRec = record[0] ?? "";
  return {
    first: sameFamily(firstBib, firstRec),
    all: found.length === bib.length && counted,
    order: bib.every((family, index) => {
      const candidateFamily = record[index];
      return candidateFamily !== undefined && sameFamily(family, candidateFamily);
    }),
  };
}

function differences(entry: Entry, candidate: Candidate): CheckDifference[] {
  const result: CheckDifference[] = [];
  const title = titleScore(entry.title, candidate.record.title);
  if (entry.title && title < 1) {
    result.push({
      field: "title",
      bib: entry.title,
      record: candidate.record.title,
      ...(title >= 0.9 ? { minor: true } : {}),
    });
  }
  const authors = authorsAgree(entry, candidate);
  if (!authors.all || !authors.first || !authors.order) {
    result.push({
      field: "author",
      bib: [...entry.authors.names, ...(entry.authors.others ? ["others"] : [])].join("; "),
      record: candidate.record.authors.join("; "),
      ...(authors.all && authors.first ? { minor: true } : {}),
    });
  }
  if (
    entry.year !== null &&
    candidate.record.year !== null &&
    entry.year !== candidate.record.year
  ) {
    result.push({
      field: "year",
      bib: String(entry.year),
      record: String(candidate.record.year),
      ...(yearAgrees(entry, candidate) ? { minor: true } : {}),
    });
  }
  if (
    entry.doi &&
    candidate.record.doi &&
    entry.doi.toLowerCase() !== candidate.record.doi.toLowerCase() &&
    candidate.record.source !== "arxiv"
  ) {
    result.push({ field: "doi", bib: entry.doi, record: candidate.record.doi });
  }
  return result;
}

function judge(entry: Entry, candidate: Candidate) {
  const found = differences(entry, candidate);
  return {
    status: found.some((diff) => !diff.minor) ? ("mismatch" as const) : ("verified" as const),
    record: candidate.record,
    differences: found,
  };
}

const BOOKS = new Set([
  "book",
  "booklet",
  "manual",
  "collection",
  "mvbook",
  "proceedings",
  "reference",
]);

const isBookReview = (entry: Entry, candidate: Candidate) =>
  BOOKS.has(entry.type) &&
  (candidate.kind === "journal-article" || candidate.kind === "book-review");

function fit(entry: Entry, candidate: Candidate) {
  const title = titleScore(entry.title, candidate.record.title);
  const authors = authorsAgree(entry, candidate);
  const year = yearAgrees(entry, candidate);
  return {
    title,
    agrees: title >= 0.9 && authors.first && year,
    value: title * 3 + (authors.first ? 1 : 0) + (authors.all ? 0.5 : 0) + (year ? 0.5 : 0),
  };
}

export async function checkEntry(
  input: CheckInput,
  http: Http,
  now?: () => number,
): Promise<ReferenceCheck> {
  const clockNow = now ?? (() => nodeClock().now());
  const entry = readEntry(input.type, input.fields);
  const arxiv = arxivOf(input.fields);
  const unavailable = new Set<string>();
  const result = (
    check: Omit<ReferenceCheck, "unavailable" | "checked" | "differences"> & {
      differences?: CheckDifference[];
    },
  ): ReferenceCheck => ({
    differences: [],
    ...check,
    unavailable: [...unavailable],
    checked: Math.floor(clockNow() / 1000),
  });
  if (!entry.doi && !arxiv && !compact(entry.title)) {
    return result({ status: "skipped", via: null, reason: "nothing-to-check" });
  }
  let doiLost = false;
  let arxivLost = false;
  let answered = false;
  const settle = (candidate: Candidate, via: ReferenceCheck["via"], agrees = true) => {
    let found = judge(entry, candidate).differences;
    if (doiLost && entry.doi) {
      found = [
        { field: "doi", bib: entry.doi, record: candidate.record.doi ?? "" },
        ...found.filter((diff) => diff.field !== "doi"),
      ];
    }
    if (arxivLost && arxiv) {
      found = [
        {
          field: "arxiv",
          bib: arxiv,
          record:
            candidate.record.source === "arxiv"
              ? (ARXIV.exec(candidate.record.url)?.[1] ?? "")
              : "",
        },
        ...found,
      ];
    }
    return result({
      status: !agrees || found.some((diff) => !diff.minor) ? "mismatch" : "verified",
      via,
      record: candidate.record,
      differences: found,
    });
  };
  if (entry.doi && !/^10\.48550\//.test(entry.doi)) {
    const found = await byDoi(http, entry.doi);
    if (found === "unavailable") unavailable.add("doi.org");
    else if (found) return settle(found, "doi");
    else {
      answered = true;
      doiLost = true;
    }
  }
  if (arxiv) {
    const found = await byArxiv(http, arxiv);
    if (found === "unavailable") unavailable.add("arXiv");
    else if (found) return settle(found, "arxiv");
    else {
      answered = true;
      arxivLost = true;
    }
  }
  const reason = doiLost ? "doi-not-found" : arxivLost ? "arxiv-not-found" : "no-match";
  if (compact(entry.title)) {
    let best: { candidate: Candidate; fit: ReturnType<typeof fit> } | null = null;
    const searches: [string, () => Promise<Lookup<Candidate[]>>][] = [
      ["Crossref", () => searchCrossref(http, entry.title, entry.authors.names)],
      ["DBLP", () => searchDblp(http, entry.title)],
      ["arXiv", () => searchArxiv(http, entry.title)],
    ];
    for (const [name, search] of searches) {
      const found = await search();
      if (found === "unavailable") {
        unavailable.add(name);
        continue;
      }
      answered = true;
      for (const candidate of found) {
        if (isBookReview(entry, candidate)) continue;
        const score = fit(entry, candidate);
        if (
          score.title >= 0.6 &&
          (!best ||
            (score.agrees === best.fit.agrees ? score.value > best.fit.value : score.agrees))
        ) {
          best = { candidate, fit: score };
        }
      }
      if (best?.fit.agrees) break;
    }
    if (best && (best.fit.agrees || best.fit.title >= 0.95)) {
      return settle(best.candidate, "title", best.fit.agrees);
    }
    if (best) {
      return result({
        status: "unverified",
        via: "title",
        reason,
        record: best.candidate.record,
        differences: judge(entry, best.candidate).differences,
      });
    }
  }
  return result({
    status: answered ? "unverified" : "failed",
    via: entry.doi ? "doi" : arxiv ? "arxiv" : "title",
    reason,
  });
}

export function checkInputs(references?: References): CheckInput[] {
  return (references?.entries ?? [])
    .filter((entry) => entry.status !== "removed" && !entry.error)
    .map((entry) => ({
      id: entry.id,
      type: entry.type,
      fields: Object.fromEntries(
        entry.fields
          .filter((field) => field.new !== null)
          .map((field) => [field.name, field.resolved ?? field.new ?? ""]),
      ),
    }));
}

export function entryInputs(
  entries: ReadonlyArray<{
    id: string;
    type: string;
    fields: ReadonlyArray<{ name: string; value: string; resolved?: string }>;
    error?: string;
  }>,
): CheckInput[] {
  return entries
    .filter((entry) => !entry.error)
    .map((entry) => ({
      id: entry.id,
      type: entry.type,
      fields: Object.fromEntries(
        entry.fields.map((field) => [field.name, field.resolved ?? field.value]),
      ),
    }));
}

const VERSION = 2;
const LOOKED_UP = [
  "title",
  "author",
  "editor",
  "year",
  "date",
  "doi",
  "eprint",
  "archiveprefix",
  "eprinttype",
  "arxiv",
  "url",
  "journal",
  "note",
  "howpublished",
  "booktitle",
  "publisher",
];

export const keyOf = (input: CheckInput): string =>
  NodeCrypto.createHash("sha256")
    .update(
      JSON.stringify([
        VERSION,
        input.type.toLowerCase(),
        LOOKED_UP.map((name) => input.fields[name] ?? ""),
      ]),
    )
    .digest("hex")
    .slice(0, 32);

const KEEP: Record<ReferenceCheck["status"], number> = {
  verified: 30 * 86400,
  mismatch: 30 * 86400,
  skipped: 30 * 86400,
  unverified: 86400,
  failed: 120,
};

export interface StoredReferenceChecks {
  version: number;
  checks: Record<string, ReferenceCheck>;
}

export interface ReferenceCheckChangeEvent {
  readonly id: string;
  readonly key: string;
  readonly check: ReferenceCheck;
  readonly pending: number;
}

export interface ReferenceCheckerOptions {
  fetch?: FetchLike | undefined;
  lookup?: DnsLookup | undefined;
  pace?: Record<string, number> | undefined;
  clock?: Clock | undefined;
  now?: (() => number) | undefined;
  sleep?: ((ms: number) => Promise<unknown>) | undefined;
  concurrency?: number | undefined;
  fs?: FileSystem | undefined;
  logger?: Logger | undefined;
  onChange?: ((event: ReferenceCheckChangeEvent) => void) | undefined;
}

export class ReferenceChecker {
  private readonly store: JsonStore<StoredReferenceChecks> | null;
  private saved: Record<string, ReferenceCheck> | null = null;
  private readonly failed = new Map<string, ReferenceCheck>();
  private readonly running = new Map<string, Promise<void>>();
  private readonly waiting: (() => void)[] = [];
  private readonly listeners = new Set<(event: ReferenceCheckChangeEvent) => void>();
  private active = 0;
  private readonly now: () => number;
  private readonly concurrency: number;
  private readonly http: Http;
  private readonly logger: Logger;

  constructor(
    persistence: JsonStore<StoredReferenceChecks> | string | null,
    options: ReferenceCheckerOptions = {},
  ) {
    const clock = options.clock ?? nodeClock();
    this.store =
      typeof persistence === "string"
        ? new FileJsonStore<StoredReferenceChecks>(
            persistence,
            options.fs ? { fs: options.fs } : {},
          )
        : persistence;
    this.now = options.now ?? (() => clock.now());
    const sleep = options.sleep ?? ((ms: number) => clock.sleep(ms));
    this.concurrency = options.concurrency ?? 3;
    this.http = new Http(options.fetch, options.pace, this.now, sleep, options.lookup);
    this.logger = options.logger ?? noopLogger;
    if (options.onChange) this.listeners.add(options.onChange);
  }

  onChange(listener: (event: ReferenceCheckChangeEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emitChange(event: ReferenceCheckChangeEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Isolate listener failures from background check workers.
      }
    }
  }

  private results(): Record<string, ReferenceCheck> {
    if (!this.saved) {
      const data = this.store?.read() ?? null;
      this.saved =
        data?.version === VERSION && data.checks && typeof data.checks === "object"
          ? { ...data.checks }
          : {};
    }
    return this.saved;
  }

  private save(): void {
    if (!this.store) return;
    const kept = Object.entries(this.results())
      .sort((a, b) => b[1].checked - a[1].checked)
      .slice(0, 3000);
    this.saved = Object.fromEntries(kept);
    try {
      this.store.write({ version: VERSION, checks: this.saved });
    } catch {
      this.logger.warn("Failed to persist reference check cache", {
        reason: "persistence_error",
      });
    }
  }

  private fresh(check: ReferenceCheck): boolean {
    return this.now() / 1000 - check.checked < KEEP[check.status];
  }

  lookup(inputs: CheckInput[], start = false, retry = false): ReferenceChecks {
    const checks: Record<string, ReferenceCheck> = {};
    let pending = 0;
    for (const input of inputs) {
      const key = keyOf(input);
      const known = this.failed.get(key) ?? this.results()[key];
      const redo = retry && known && (known.status === "failed" || known.status === "unverified");
      if (this.running.has(key)) {
        pending++;
        continue;
      }
      if (known && this.fresh(known) && !redo) {
        checks[input.id] = known;
        continue;
      }
      if (!start) {
        if (known) checks[input.id] = known;
        continue;
      }
      pending++;
      this.run(key, input);
    }
    return { checks, pending };
  }

  private run(key: string, input: CheckInput): void {
    const task = (async () => {
      while (this.active >= this.concurrency) {
        await new Promise<void>((resolve) => this.waiting.push(resolve));
      }
      this.active++;
      let check: ReferenceCheck = {
        status: "failed",
        via: null,
        differences: [],
        unavailable: [],
        checked: Math.floor(this.now() / 1000),
      };
      try {
        check = await checkEntry(input, this.http, this.now);
        if (check.status === "failed") {
          this.failed.set(key, check);
        } else {
          this.failed.delete(key);
          this.results()[key] = check;
          this.save();
        }
      } catch {
        check = {
          status: "failed",
          via: null,
          differences: [],
          unavailable: [],
          checked: Math.floor(this.now() / 1000),
        };
        this.failed.set(key, check);
      } finally {
        this.active--;
        this.running.delete(key);
        this.emitChange({
          id: input.id,
          key,
          check,
          pending: this.running.size,
        });
        if (this.active < this.concurrency) {
          this.waiting.shift()?.();
        }
      }
    })();
    this.running.set(key, task);
  }

  async idle(): Promise<void> {
    while (this.running.size) await Promise.all(this.running.values());
  }
}

export interface StoredConfirmations {
  version: number;
  confirmed: Record<string, number>;
}

export class Confirmations {
  private readonly store: JsonStore<StoredConfirmations>;
  private readonly clock: Clock;

  constructor(
    persistence: JsonStore<StoredConfirmations> | string,
    options: { readonly fs?: FileSystem; readonly clock?: Clock } = {},
  ) {
    this.store =
      typeof persistence === "string"
        ? new FileJsonStore<StoredConfirmations>(persistence, options.fs ? { fs: options.fs } : {})
        : persistence;
    this.clock = options.clock ?? nodeClock();
  }

  private read(): Record<string, number> {
    const data = this.store.read();
    return data?.version === 1 && data.confirmed && typeof data.confirmed === "object"
      ? { ...data.confirmed }
      : {};
  }

  of(inputs: CheckInput[]): Record<string, number> {
    const saved = this.read();
    const result: Record<string, number> = {};
    for (const input of inputs) {
      const at = saved[keyOf(input)];
      if (typeof at === "number") result[input.id] = at;
    }
    return result;
  }

  set(input: CheckInput, on: boolean, now = this.clock.now()): void {
    const saved = this.read();
    const key = keyOf(input);
    if (on) saved[key] = Math.floor(now / 1000);
    else delete saved[key];
    this.store.write({ version: 1, confirmed: saved });
  }
}
