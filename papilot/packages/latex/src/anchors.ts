import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";

import type { SourceAnchor } from "@papilot/contracts";
import { diffArrays } from "diff";

export type LineOp = [
  tag: "equal" | "insert" | "delete" | "replace",
  a0: number,
  a1: number,
  b0: number,
  b1: number,
];

export interface LineAnchor {
  line: string;
  at: number;
}

function toOpcodes<T>(parts: ReturnType<typeof diffArrays<T>>): LineOp[] {
  const result: LineOp[] = [];
  let i = 0;
  let j = 0;
  for (const part of parts) {
    const n = part.value.length;
    if (!part.added && !part.removed) {
      result.push(["equal", i, i + n, j, j + n]);
      i += n;
      j += n;
    } else {
      const previous = result.at(-1);
      const tag = part.added ? "insert" : "delete";
      const endI = i + (part.removed ? n : 0);
      const endJ = j + (part.added ? n : 0);
      if (previous && previous[0] !== "equal") {
        previous[0] = previous[1] < endI && previous[3] < endJ ? "replace" : tag;
        previous[2] = endI;
        previous[4] = endJ;
      } else {
        result.push([tag, i, endI, j, endJ]);
      }
      i = endI;
      j = endJ;
    }
  }
  return result;
}

export function opcodes<T>(a: T[], b: T[]): LineOp[] {
  return toOpcodes(diffArrays(a, b));
}

export function opcodesWithin<T>(a: T[], b: T[], timeout: number): LineOp[] | null {
  const parts = diffArrays(a, b, { timeout });
  return parts ? toOpcodes(parts) : null;
}

export function linesOf(text: string): string[] {
  return text
    .replace(/^\uFEFF/, "")
    .replace(/\r\n/g, "\n")
    .split("\n");
}

export function computeRevision(data: string | Buffer): string {
  return NodeCrypto.createHash("sha256").update(data).digest("hex");
}

export function followLines(
  ops: readonly LineOp[],
  [start, end]: readonly [number, number],
): [number, number] | null {
  const map = (at: number, right: boolean): number | null => {
    const places: number[] = [];
    for (const [kind, a, b, x, y] of ops) {
      if (at < a || at > b) continue;
      if (kind === "equal") places.push(x + at - a);
      else if (a < at && at < b) return null;
      else places.push(...(a === b ? [x, y] : [at === a ? x : y]));
    }
    return places.length ? (right ? Math.min(...places) : Math.max(...places)) : null;
  };
  const from = map(start - 1, false);
  const to = map(end, true);
  return from === null || to === null || to <= from ? null : [from + 1, to];
}

export function followAnchor(
  before: readonly string[],
  after: readonly string[],
  lines: readonly [number, number],
  ops: readonly LineOp[] | null,
): [number, number] | null {
  if (!ops) return null;
  const needle = before.slice(lines[0] - 1, lines[1]);
  if (!needle.length || !needle.some((line) => line.trim())) return null;
  let originalCount = 0;
  for (let at = 0; at <= before.length - needle.length; at++) {
    if (needle.every((line, index) => before[at + index] === line)) originalCount++;
  }
  let match: number | undefined;
  let count = 0;
  for (let at = 0; at <= after.length - needle.length; at++) {
    if (needle.every((line, index) => after[at + index] === line)) {
      match = at;
      count++;
    }
  }
  if (originalCount === 1 && count === 1 && match !== undefined) {
    return [match + 1, match + needle.length];
  }
  const followed = followLines(ops, lines);
  if (
    followed &&
    count !== originalCount &&
    needle.every((line, index) => after[followed[0] - 1 + index] === line)
  ) {
    return null;
  }
  return followed;
}

const letters = (text: string) =>
  text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "");

const stripLatex = (line: string) =>
  line.replace(/(^|[^\\])%.*$/, "$1").replace(/\\[a-zA-Z@]+\*?/g, " ");

const plainSource = (line: string) => letters(stripLatex(line));

// Scripts written without spaces count each character as a word.
const wordsOf = (text: string) =>
  text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/gu, " $& ")
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);

/** Whether most of the quote's words appear in the given source lines, LaTeX commands dropped. */
const quoteReadsIn = (
  source: readonly string[],
  [start, end]: readonly [number, number],
  wanted: readonly string[],
) => {
  const present = new Set(
    source.slice(start - 1, end).flatMap((line) => wordsOf(stripLatex(line))),
  );
  return wanted.filter((word) => present.has(word)).length * 2 > wanted.length;
};

/**
 * Whether the text a note quotes survived following its lines from `before` to `after`. False only
 * when the quote read in the original lines and no longer reads in the followed ones, so a quote
 * the source never spelled out (a macro's output, say) can't detach a note.
 */
export function quoteSurvives(
  before: readonly string[],
  beforeLines: readonly [number, number],
  after: readonly string[],
  afterLines: readonly [number, number],
  quote: string | undefined,
): boolean {
  const wanted = wordsOf(quote ?? "");
  if (wanted.length === 0 || !quoteReadsIn(before, beforeLines, wanted)) return true;
  return quoteReadsIn(after, afterLines, wanted);
}

export function anchor(
  chars: ReadonlyArray<{ text: string }>,
  index: number,
  end: boolean,
): LineAnchor | null {
  const line = letters(chars.map((c) => c.text).join(""));
  if (!line) return null;
  const at = end
    ? letters(
        chars
          .slice(0, index + 1)
          .map((c) => c.text)
          .join(""),
      ).length - 1
    : letters(
        chars
          .slice(0, index)
          .map((c) => c.text)
          .join(""),
      ).length;
  return { line, at: Math.min(Math.max(at, 0), line.length - 1) };
}

export function settleLines(
  source: readonly string[],
  [start, end]: readonly [number, number],
  first: LineAnchor | null,
  last: LineAnchor | null,
): [number, number] {
  const low = Math.max(1, start - 4);
  const high = Math.min(source.length, end + 4);
  let text = "";
  const owner: number[] = [];
  for (let number = low; number <= high; number++) {
    const raw = source[number - 1] ?? "";
    const plain = plainSource(raw);
    text += plain;
    owner.push(...Array<number>(plain.length).fill(number));
  }
  const distance = (line: number) => Math.max(0, start - line, line - end);
  const locate = (mark: LineAnchor | null): number | null => {
    if (!mark) return null;
    for (const reach of [Infinity, 24, 10]) {
      const from = Math.max(0, mark.at - reach);
      const needle = mark.line.slice(from, mark.at + reach + 1);
      if (!needle) continue;
      let best: number | null = null;
      for (let index = text.indexOf(needle); index >= 0; index = text.indexOf(needle, index + 1)) {
        const line = owner[index + mark.at - from];
        if (line !== undefined && (best === null || distance(line) < distance(best))) best = line;
      }
      if (best !== null) return best;
    }
    return null;
  };
  const from = locate(first) ?? start;
  const to = locate(last) ?? end;
  return from <= to ? [from, to] : [start, end];
}

/**
 * Every run of source lines holding `quote`, text the author marked on the PDF, compared by letters
 * and digits with LaTeX comments and commands dropped. Empty when the quote is too short to be
 * unambiguous or is not in the source.
 */
export function quoteSpans(source: readonly string[], quote: string): Array<[number, number]> {
  const needle = letters(quote);
  if (needle.length < 12) return [];
  let text = "";
  const owner: number[] = [];
  source.forEach((raw, index) => {
    const plain = plainSource(raw);
    text += plain;
    for (let at = 0; at < plain.length; at++) owner.push(index + 1);
  });
  const spans: Array<[number, number]> = [];
  for (let at = text.indexOf(needle); at >= 0; at = text.indexOf(needle, at + 1)) {
    spans.push([owner[at]!, owner[at + needle.length - 1]!]);
  }
  return spans;
}

/** The lines holding `quote` nearest `near`, or null when it isn't in the source. */
export function findQuoteLines(
  source: readonly string[],
  quote: string,
  near: readonly [number, number],
): [number, number] | null {
  const distance = (line: number) => Math.max(0, near[0] - line, line - near[1]);
  let best: [number, number] | null = null;
  for (const span of quoteSpans(source, quote)) {
    if (best === null || distance(span[0]) < distance(best[0])) best = span;
  }
  return best;
}

export function sourceExcerpt(
  file: string,
  [start, end]: readonly [number, number],
  limit = 20,
): string | undefined {
  if (!NodeFS.existsSync(file)) return undefined;
  const lines = NodeFS.readFileSync(file, "utf8")
    .split("\n")
    .slice(start - 1, end)
    .map((line) => line.trimEnd());
  return (lines.length > limit ? [...lines.slice(0, limit), "…"] : lines).join("\n");
}

export function sourceExcerptFromText(
  text: string,
  [start, end]: readonly [number, number],
  limit = 20,
): string {
  const lines = linesOf(text)
    .slice(start - 1, end)
    .map((line) => line.trimEnd());
  return (lines.length > limit ? [...lines.slice(0, limit), "…"] : lines).join("\n");
}

export function isSourceAnchor(value: unknown): value is SourceAnchor {
  const source = value as Partial<SourceAnchor> | null;
  return Boolean(
    source &&
    typeof source.file === "string" &&
    source.file.length > 0 &&
    source.file.length <= 1024 &&
    !source.file.includes("\0") &&
    typeof source.revision === "string" &&
    /^[a-f0-9]{64}$/.test(source.revision) &&
    Array.isArray(source.lines) &&
    source.lines.length === 2 &&
    source.lines.every((line) => Number.isSafeInteger(line) && line > 0) &&
    source.lines[1] >= source.lines[0] &&
    (source.quote === undefined ||
      (typeof source.quote === "string" && source.quote.length <= 20_000)),
  );
}
