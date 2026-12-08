// @effect-diagnostics nodeBuiltinImport:off -- Uses node:crypto for deterministic SHA-256 sentence and finding keys.
import * as NodeCrypto from "node:crypto";
import type { FileSystem, JsonStore } from "./deps.ts";
import type { LibraryInput } from "./library.ts";
import { FileJsonStore, nodeClock } from "./node.ts";
import {
  httpError,
  type CitationEvidence,
  type CitationFinding,
  type CitationVerdict,
  type CitingSentence,
  type PdfSnapshot,
} from "./types.ts";

export const VERDICTS: CitationVerdict[] = ["supported", "partial", "unsupported", "unclear"];

export type SentenceInput = Omit<CitingSentence, "id" | "findings">;
export type StoredFinding = Omit<CitationFinding, "stale">;

export interface StoredCitationChecks {
  version: number;
  findings: Record<string, StoredFinding>;
}

export interface LibraryPdfReader {
  pdfOf(input: LibraryInput): { hash: string } | null;
  text(hash: string): Promise<PdfSnapshot | null>;
}

const digest = (text: string) => NodeCrypto.createHash("sha256").update(text).digest("hex");
const sentenceKey = (sentence: string) => digest(sentence.replace(/\s+/g, " ").trim()).slice(0, 16);
const findingKey = (sentence: string, key: string) => `${sentenceKey(sentence)}|${key}`;

export class CitationChecks {
  private readonly store: JsonStore<StoredCitationChecks>;

  constructor(
    persistence: JsonStore<StoredCitationChecks> | string,
    options: { readonly fs?: FileSystem } = {},
  ) {
    this.store =
      typeof persistence === "string"
        ? new FileJsonStore<StoredCitationChecks>(persistence, options.fs ? { fs: options.fs } : {})
        : persistence;
  }

  private read(): Record<string, StoredFinding> {
    const data = this.store.read();
    return data?.version === 1 && data.findings && typeof data.findings === "object"
      ? { ...data.findings }
      : {};
  }

  private write(findings: Record<string, StoredFinding>): void {
    this.store.write({ version: 1, findings });
  }

  all(): Record<string, StoredFinding> {
    return this.read();
  }

  set(sentence: string, key: string, finding: StoredFinding): void {
    this.write({ ...this.read(), [findingKey(sentence, key)]: finding });
  }

  get(sentence: string, key: string): StoredFinding | undefined {
    return this.read()[findingKey(sentence, key)];
  }

  removeTask(task: string): void {
    const findings = this.read();
    for (const [key, finding] of Object.entries(findings)) {
      if (finding.task === task) delete findings[key];
    }
    this.write(findings);
  }

  remove(sentence: string, key: string): void {
    const findings = this.read();
    delete findings[findingKey(sentence, key)];
    this.write(findings);
  }
}

export function citingReport(
  sentences: SentenceInput[],
  findings: Record<string, StoredFinding>,
  pdfOf: (key: string) => string | null,
): CitingSentence[] {
  const seen = new Map<string, number>();
  return sentences.map((sentence) => {
    const base = digest(`${sentence.file}\n${sentence.sentence}`).slice(0, 10);
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    const found: Record<string, CitationFinding> = {};
    for (const key of sentence.keys) {
      const finding = findings[findingKey(sentence.sentence, key)];
      if (finding) found[key] = finding.pdf === pdfOf(key) ? finding : { ...finding, stale: true };
    }
    return { ...sentence, id: n > 1 ? `${base}-${n}` : base, findings: found };
  });
}

export interface CitationRecord {
  id: string;
  key: string;
  verdict: string;
  evidence: { start: string; end: string }[];
  note: string;
}

const refuse = (message: string) => httpError(message, 400);

export async function recordCitation(
  sentences: CitingSentence[],
  inputs: LibraryInput[],
  library: LibraryPdfReader,
  checks: CitationChecks,
  record: CitationRecord,
  now = nodeClock().now(),
  by?: string,
  task?: string,
): Promise<StoredFinding> {
  const sentence = sentences.find((item) => item.id === record.id);
  if (!sentence) {
    throw refuse(
      `No citing sentence has the ID ${record.id}; the paper may have changed. Use citations_list.`,
    );
  }
  if (!sentence.keys.includes(record.key)) {
    throw refuse(`This sentence cites ${sentence.keys.join(", ")}, not ${record.key}.`);
  }
  if (!VERDICTS.includes(record.verdict as CitationVerdict)) {
    throw refuse(`The verdict is one of ${VERDICTS.join(", ")}.`);
  }
  const verdict = record.verdict as CitationVerdict;
  const input = inputs.find((item) => item.key === record.key);
  const found = input ? library.pdfOf(input) : null;
  if (!found) {
    throw refuse(
      `The library has no PDF of ${record.key}, so it cannot be checked. Tell the author.`,
    );
  }
  const snapshot = await library.text(found.hash);
  if (!snapshot) {
    throw refuse(
      `The PDF of ${record.key} has no selectable text, so it cannot be checked. Tell the author.`,
    );
  }
  if ((verdict === "supported" || verdict === "partial") && !record.evidence.length) {
    throw refuse("Give the lines of the work that support the sentence as evidence.");
  }
  const index = new Map(snapshot.lines.map((line, at) => [line.id, at]));
  const evidence: CitationEvidence[] = record.evidence.map(({ start, end }) => {
    const from = index.get(start);
    const to = index.get(end);
    if (from === undefined || to === undefined) {
      throw refuse(
        `The PDF of ${record.key} has no line ${from === undefined ? start : end}. Use anchors from library_search or library_read.`,
      );
    }
    const lines = snapshot.lines.slice(Math.min(from, to), Math.max(from, to) + 1);
    const firstLine = lines[0];
    if (!firstLine) {
      throw refuse(
        `The PDF of ${record.key} has no line ${start}. Use anchors from library_search or library_read.`,
      );
    }
    return {
      quote: lines
        .map((line) => line.text)
        .join(" ")
        .replace(/\s+/g, " ")
        .trim(),
      page: firstLine.page + 1,
      marks: lines.map((line) => ({ page: line.page + 1, rect: line.rect })),
    };
  });
  const finding: StoredFinding = {
    verdict,
    note: record.note.trim(),
    evidence,
    pdf: found.hash,
    checkedAt: now,
    ...(by ? { by } : {}),
    ...(task ? { task } : {}),
  };
  checks.set(sentence.sentence, record.key, finding);
  return finding;
}
