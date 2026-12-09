// @effect-diagnostics nodeBuiltinImport:off -- Uses node:path for safe path containment inside a paper folder.
import * as NodePath from "node:path";
import { bibliographyReport, citingSentences, uncitedSentences } from "./bib.ts";
import { CitationSuggestions, sentenceIds } from "./citation-support.ts";
import { CitationChecks, citingReport, recordCitation, type CitationRecord } from "./citations.ts";
import type { Clock, FileSystem, PaperProjectReader } from "./deps.ts";
import type { Library, LibraryInput } from "./library.ts";
import { nodeClock, nodeFileSystem } from "./node.ts";
import {
  httpError,
  type CitationSuggestion,
  type CitingSentence,
  type LibraryReport,
  type PdfSnapshot,
  type ProseSentence,
  type Rect,
} from "./types.ts";
import { Confirmations, entryInputs, type ReferenceChecker } from "./verify.ts";

export interface LibraryReportOptions {
  online: boolean;
  zotero: boolean;
  retry?: boolean;
  poll?: boolean;
}

export interface PaperReferencesOptions {
  projectReader: PaperProjectReader;
  checker: ReferenceChecker;
  library: Library;
  fs?: FileSystem | undefined;
  clock?: Clock | undefined;
  confirmationsFor?: ((stateDir: string) => Confirmations) | undefined;
  citationChecksFor?: ((stateDir: string) => CitationChecks) | undefined;
  citationSuggestionsFor?: ((stateDir: string) => CitationSuggestions) | undefined;
}

interface ParsedPaper {
  result: ReturnType<typeof bibliographyReport>;
  inputs: ReturnType<typeof entryInputs>;
  sentences: ReturnType<typeof citingSentences>;
  uncited: ProseSentence[];
}

export class PaperReferences {
  private readonly projectReader: PaperProjectReader;
  private readonly checker: ReferenceChecker;
  private readonly library: Library;
  private readonly fs: FileSystem;
  private readonly clock: Clock;
  private readonly confirmationsFor: (stateDir: string) => Confirmations;
  private readonly citationChecksFor: (stateDir: string) => CitationChecks;
  private readonly citationSuggestionsFor: (stateDir: string) => CitationSuggestions;
  private readonly reports = new Map<
    string,
    { base: string; main: string; seen: Map<string, string>; value: Promise<ParsedPaper> }
  >();

  constructor(options: PaperReferencesOptions) {
    this.projectReader = options.projectReader;
    this.checker = options.checker;
    this.library = options.library;
    this.fs = options.fs ?? nodeFileSystem();
    this.clock = options.clock ?? nodeClock();
    this.confirmationsFor =
      options.confirmationsFor ??
      ((stateDir) =>
        new Confirmations(NodePath.join(stateDir, "references-confirmed.json"), {
          fs: this.fs,
          clock: this.clock,
        }));
    this.citationChecksFor =
      options.citationChecksFor ??
      ((stateDir) =>
        new CitationChecks(NodePath.join(stateDir, "citation-checks.json"), { fs: this.fs }));
    this.citationSuggestionsFor =
      options.citationSuggestionsFor ??
      ((stateDir) =>
        new CitationSuggestions(NodePath.join(stateDir, "citation-suggestions.json"), {
          fs: this.fs,
        }));
  }

  async confirmations(root: string): Promise<Confirmations> {
    return this.confirmationsFor(await this.projectReader.resolveStateDir(root));
  }

  async citationSuggestions(root: string): Promise<CitationSuggestions> {
    return this.citationSuggestionsFor(await this.projectReader.resolveStateDir(root));
  }

  async currentSuggestions(
    root: string,
    uncited: ProseSentence[],
    pdfOf: (key: string) => string | null,
  ): Promise<CitationSuggestion[]> {
    const stored = (await this.citationSuggestions(root)).all();
    return sentenceIds(uncited).flatMap(({ id, ...sentence }) => {
      const record = stored[id];
      return record?.suggestion &&
        !record.dismissed &&
        pdfOf(record.suggestion.key) === record.suggestion.pdf
        ? [{ id, ...sentence, ...record.suggestion }]
        : [];
    });
  }

  async citationChecks(root: string): Promise<CitationChecks> {
    return this.citationChecksFor(await this.projectReader.resolveStateDir(root));
  }

  private isContained(base: string, target: string): boolean {
    return target === base || target.startsWith(base + NodePath.sep);
  }

  private resolveContained(base: string, target: string): string | null {
    if (!this.isContained(base, target)) return null;
    try {
      const real = this.fs.realpathSync(target);
      return this.isContained(base, real) ? real : null;
    } catch {
      return null;
    }
  }

  // Node lacks openat2: realpathSync + O_NOFOLLOW/O_NONBLOCK (or lstat+dev/ino fallback) + single-fd
  // fstat/read closes leaf swaps and FIFO blocks; intermediate-dir swaps still need local write access.
  private reader(base: string, seen: Map<string, string>) {
    return (file: string) => {
      const target = NodePath.resolve(base, file);
      if (!this.isContained(base, target)) return null;
      const real = this.resolveContained(base, target);
      if (!real) {
        seen.set(target, "");
        return null;
      }
      const opened = this.fs.readNoFollowSync(real);
      if (!opened) {
        seen.set(target, "");
        return null;
      }
      seen.set(target, `${real}:${opened.stat.size}:${opened.stat.mtimeMs}`);
      return opened.content;
    };
  }

  private stamp(base: string, target: string): string {
    const real = this.resolveContained(base, target);
    if (!real) return "";
    const stat = this.fs.statNoFollowSync(real);
    return stat?.isFile ? `${real}:${stat.size}:${stat.mtimeMs}` : "";
  }

  private async report(root: string): Promise<ParsedPaper> {
    const main = await this.projectReader.resolveMainDocument(root);
    const base = this.fs.realpathSync(root);
    const kept = this.reports.get(root);
    if (
      kept &&
      kept.base === base &&
      kept.main === main &&
      [...kept.seen].every(([target, value]) => this.stamp(base, target) === value)
    ) {
      return kept.value;
    }
    const seen = new Map<string, string>();
    const value = Promise.resolve().then(() => this.parse(base, main, seen));
    this.reports.set(root, { base, main, seen, value });
    value.catch(() => {
      if (this.reports.get(root)?.value === value) this.reports.delete(root);
    });
    return value;
  }

  private parse(base: string, main: string, seen: Map<string, string>): ParsedPaper {
    const read = this.reader(base, seen);
    const doc = { read, main, outline: this.projectReader.buildOutline(read, main) };
    const result = bibliographyReport(doc);
    return {
      result,
      inputs: entryInputs(result.entries),
      sentences: citingSentences(doc),
      uncited: uncitedSentences(doc),
    };
  }

  async confirmEntry(root: string, id: string, on: boolean): Promise<void> {
    const { inputs } = await this.report(root);
    const input = inputs.find((item) => item.id === id);
    if (!input) {
      throw httpError("This entry is no longer in the bibliography. Refresh the panel.", 404);
    }
    (await this.confirmations(root)).set(input, on, this.clock.now());
  }

  async libraryInputs(root: string, online: boolean, retry = false) {
    const { result, inputs, sentences, uncited } = await this.report(root);
    const looked = this.checker.lookup(inputs, online, retry);
    const keys = new Map(result.entries.map((entry) => [entry.id, entry.key]));
    const entries: LibraryInput[] = inputs.map((input) => ({
      ...input,
      key: keys.get(input.id) ?? "",
      ...(looked.checks[input.id] ? { check: looked.checks[input.id] } : {}),
    }));
    return { result, inputs, looked, sentences, uncited, entries };
  }

  async citations(
    root: string,
    store: Library = this.library,
  ): Promise<{ sentences: CitingSentence[]; entries: LibraryInput[]; uncited: ProseSentence[] }> {
    const { sentences, entries, uncited } = await this.libraryInputs(root, false);
    const pdfOf = (key: string) => {
      const input = entries.find((entry) => entry.key === key);
      return (input && store.pdfOf(input)?.hash) ?? null;
    };
    return {
      sentences: citingReport(sentences, (await this.citationChecks(root)).all(), pdfOf),
      entries,
      uncited,
    };
  }

  async forgetFinding(
    root: string,
    id: string,
    key: string,
    store: Library = this.library,
  ): Promise<string | null> {
    const sentence = (await this.citations(root, store)).sentences.find((item) => item.id === id);
    if (!sentence) {
      throw httpError("This sentence is no longer in the paper. Refresh the library.", 404);
    }
    const checks = await this.citationChecks(root);
    const pdf = checks.get(sentence.sentence, key)?.pdf;
    checks.remove(sentence.sentence, key);
    return pdf ?? null;
  }

  async recordFinding(
    root: string,
    record: CitationRecord,
    store: Library = this.library,
    task?: string,
  ) {
    const { sentences, entries } = await this.citations(root, store);
    return recordCitation(
      sentences,
      entries,
      store,
      await this.citationChecks(root),
      record,
      this.clock.now(),
      undefined,
      task,
    );
  }

  async libraryReport(
    root: string,
    options: LibraryReportOptions,
    store: Library = this.library,
  ): Promise<LibraryReport> {
    const { result, inputs, looked, entries, sentences, uncited } = await this.libraryInputs(
      root,
      options.online,
      options.retry,
    );
    const found = store.status(entries, options);
    const pdfOf = (key: string) => {
      const entry = result.entries.find((item) => item.key === key);
      return (entry && found.entries[entry.id]?.pdf?.hash) ?? null;
    };
    return {
      ...result,
      ...looked,
      confirmed: (await this.confirmations(root)).of(inputs),
      library: found,
      citations: citingReport(sentences, (await this.citationChecks(root)).all(), pdfOf),
      suggestions: await this.currentSuggestions(root, uncited, pdfOf),
      uncited: uncited.length,
    };
  }
}

const normalizeSearchText = (value: string) =>
  value.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();

const SEARCH_BUDGET = 60000;

export interface PdfSearchMatch {
  start: string;
  end: string;
  page: number;
  text: string;
}

export function searchPdfSnapshot(
  snapshot: PdfSnapshot,
  query: string,
  cursor = 0,
  page?: number,
): { key: string; matches: PdfSearchMatch[]; nextCursor: number | null } {
  const wanted = normalizeSearchText(query);
  if (!wanted) throw httpError("Provide search text.", 400);
  const matches: PdfSearchMatch[] = [];
  let index = cursor;
  let size = 0;
  for (; index < snapshot.lines.length; index++) {
    const line = snapshot.lines[index];
    if (!line) continue;
    if (page && line.page + 1 !== page) continue;
    const firstNormalized = normalizeSearchText(line.text);
    let haystack = firstNormalized;
    let end = index;
    while (
      haystack.length < wanted.length + firstNormalized.length &&
      snapshot.lines[end + 1]?.page === line.page
    ) {
      const nextLine = snapshot.lines[++end];
      if (nextLine) haystack += ` ${normalizeSearchText(nextLine.text)}`;
    }
    const at = haystack.indexOf(wanted);
    if (at < 0 || at >= firstNormalized.length) continue;
    let last = index;
    let length = firstNormalized.length;
    while (length < at + wanted.length && last < end) {
      const nextLine = snapshot.lines[++last];
      if (nextLine) length += 1 + normalizeSearchText(nextLine.text).length;
    }
    const endLine = snapshot.lines[last];
    if (!endLine) continue;
    const match: PdfSearchMatch = {
      start: line.id,
      end: endLine.id,
      page: line.page + 1,
      text: haystack.slice(Math.max(0, at - 100), at + Math.min(wanted.length, 800) + 100),
    };
    const count = JSON.stringify(match).length;
    if (matches.length && size + count > SEARCH_BUDGET) break;
    matches.push(match);
    size += count;
    if (matches.length >= 20) {
      index++;
      break;
    }
  }
  return {
    key: snapshot.key,
    matches,
    nextCursor: index < snapshot.lines.length ? index : null,
  };
}

export interface LibrarySearchMatch {
  entry: string;
  key: string;
  hash: string;
  page: number;
  text: string;
  marks: { page: number; rect: Rect }[];
}

export async function searchLibraryPdfs(
  entries: LibraryInput[],
  library: Pick<Library, "pdfOf" | "text">,
  query: string,
  cursor?: string,
): Promise<{ matches: LibrarySearchMatch[]; nextCursor: string | null }> {
  const trimmed = query.trim();
  if (!trimmed.normalize("NFKC").replace(/\s+/g, "")) return { matches: [], nextCursor: null };
  const works = entries.flatMap((input) => {
    const found = library.pdfOf(input);
    return found ? [{ input, hash: found.hash }] : [];
  });
  let [work = 0, line = 0] = cursor ? cursor.split(":").map(Number) : [0, 0];
  if (!Number.isSafeInteger(work) || !Number.isSafeInteger(line) || work < 0 || line < 0) {
    throw httpError("Search again.", 400);
  }
  const matches: LibrarySearchMatch[] = [];
  let size = 0;
  for (; work < works.length; work++, line = 0) {
    const currentWork = works[work];
    if (!currentWork) continue;
    const snapshot = await library.text(currentWork.hash);
    if (!snapshot) continue;
    const index = new Map(snapshot.lines.map((item, at) => [item.id, at]));
    const found = searchPdfSnapshot(snapshot, trimmed, line);
    for (const match of found.matches) {
      const from = index.get(match.start);
      const to = index.get(match.end);
      if (from === undefined || to === undefined) continue;
      const fromLine = snapshot.lines[from];
      if (!fromLine) continue;
      const around = snapshot.lines
        .slice(Math.max(0, from - 1), to + 2)
        .filter((item) => item.page === fromLine.page)
        .map((item) => item.text)
        .join(" ")
        .replace(/\s+/g, " ")
        .trim();
      const item: LibrarySearchMatch = {
        entry: currentWork.input.id,
        key: currentWork.input.key,
        hash: currentWork.hash,
        page: match.page,
        text: around,
        marks: snapshot.lines
          .slice(from, to + 1)
          .map((lineItem) => ({ page: lineItem.page + 1, rect: lineItem.rect })),
      };
      if (matches.length && size > SEARCH_BUDGET) return { matches, nextCursor: `${work}:${from}` };
      matches.push(item);
      size += JSON.stringify(item).length;
    }
    if (found.nextCursor !== null) return { matches, nextCursor: `${work}:${found.nextCursor}` };
  }
  return { matches, nextCursor: null };
}
