const COMBINING_MARK_RE = /\p{M}/u;

function foldPdfFindCharacters(text: string): string {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/ς/g, "σ")
    .replace(/[\u2018-\u201b]/g, "'")
    .replace(/[\u201c-\u201f]/g, '"');
}

export function normalizePdfFindNeedle(query: string): string {
  return foldPdfFindCharacters(query).replace(/\s+/g, " ").trim();
}

export interface PdfFindRunSlice {
  readonly run: number;
  readonly start: number;
  readonly end: number;
}

interface IndexedChar {
  readonly char: string;
  readonly run: number;
  readonly start: number;
  readonly end: number;
}

function buildNormalizedRunsText(runs: readonly string[]): {
  readonly text: string;
  readonly owner: readonly IndexedChar[];
} {
  const chars: IndexedChar[] = [];
  for (let runIndex = 0; runIndex < runs.length; runIndex += 1) {
    const raw = runs[runIndex] ?? "";
    const codePoints = Array.from(raw);
    let offset = 0;
    for (let i = 0; i < codePoints.length;) {
      const start = offset;
      let cluster = codePoints[i]!;
      offset += cluster.length;
      i += 1;
      while (i < codePoints.length && COMBINING_MARK_RE.test(codePoints[i]!)) {
        const mark = codePoints[i]!;
        cluster += mark;
        offset += mark.length;
        i += 1;
      }
      const end = offset;
      const folded = foldPdfFindCharacters(cluster);
      for (const foldedChar of folded) {
        chars.push({ char: foldedChar, run: runIndex, start, end });
      }
    }
  }

  let text = "";
  let last = "";
  const owner: IndexedChar[] = [];
  for (let index = 0; index < chars.length; index += 1) {
    const entry = chars[index]!;
    const { char } = entry;
    if (/\s/.test(char)) {
      if (!text.endsWith(" ")) {
        text += " ";
        last = " ";
        owner.push(entry);
      }
    } else if (
      char === "-" &&
      chars[index + 1]?.char === "\n" &&
      /\p{L}/u.test(last) &&
      /\p{L}/u.test(chars[index + 2]?.char ?? "")
    ) {
      index += 1;
    } else {
      text += char;
      last = char;
      for (let unit = 0; unit < char.length; unit += 1) {
        owner.push(entry);
      }
    }
  }
  return { text, owner };
}

/** Count every non-overlapping occurrence of `query` in a PDF page's extracted text. */
export function countPdfFindOccurrences(pageText: string, query: string): number {
  const needle = normalizePdfFindNeedle(query);
  if (needle.length === 0) return 0;
  const haystack = foldPdfFindCharacters(pageText)
    .replace(/(\p{L})-\n(?=\p{L})/gu, "$1")
    .replace(/\s+/g, " ");
  let count = 0;
  for (
    let match = haystack.indexOf(needle);
    match !== -1;
    match = haystack.indexOf(needle, match + needle.length)
  ) {
    count += 1;
  }
  return count;
}

/**
 * Returns exact UTF-16 character slices per run for each non-overlapping occurrence
 * on a PDF page, preserving document order so multiple hits inside one text span
 * produce distinct slices.
 */
export function findPdfPageMatchSlices(
  runs: readonly string[],
  query: string,
): ReadonlyArray<ReadonlyArray<PdfFindRunSlice>> {
  const needle = normalizePdfFindNeedle(query);
  if (needle.length === 0) return [];
  const { text, owner } = buildNormalizedRunsText(runs);
  const occurrences: Array<ReadonlyArray<PdfFindRunSlice>> = [];
  for (
    let match = text.indexOf(needle);
    match !== -1;
    match = text.indexOf(needle, match + needle.length)
  ) {
    const byRun = new Map<number, { start: number; end: number }>();
    for (let index = match; index < match + needle.length; index += 1) {
      const entry = owner[index];
      if (!entry) continue;
      const existing = byRun.get(entry.run);
      if (!existing) {
        byRun.set(entry.run, { start: entry.start, end: entry.end });
      } else {
        existing.start = Math.min(existing.start, entry.start);
        existing.end = Math.max(existing.end, entry.end);
      }
    }
    occurrences.push(
      Array.from(byRun.entries()).map(([run, span]) => ({
        run,
        start: span.start,
        end: span.end,
      })),
    );
  }
  return occurrences;
}
