const COMBINING_MARK_RE = /\p{M}/u;
const HANGUL_VT_RE = /[\u1160-\u11FF\uD7B0-\uD7FF]/;
const KANA_VOICED_RE = /[\uFF9E\uFF9F]/;

function foldPdfFindCharacters(text: string): string {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/ς/g, "σ")
    .replace(/[\u2018-\u201b]/g, "'")
    .replace(/[\u201c-\u201f]/g, '"');
}

function extendsNfkcCluster(prevCluster: string, nextCodePoint: string): boolean {
  const code = nextCodePoint.charCodeAt(0);
  if (code < 0x80) return false;
  if (
    COMBINING_MARK_RE.test(nextCodePoint) ||
    HANGUL_VT_RE.test(nextCodePoint) ||
    KANA_VOICED_RE.test(nextCodePoint)
  ) {
    return true;
  }
  return (
    (prevCluster + nextCodePoint).normalize("NFKC") !==
    prevCluster.normalize("NFKC") + nextCodePoint.normalize("NFKC")
  );
}

export function normalizePdfFindNeedle(query: string): string {
  return foldPdfFindCharacters(query).replace(/\s+/g, " ").trim();
}

export interface PdfFindRunSlice {
  readonly run: number;
  readonly start: number;
  readonly end: number;
}

interface RawCodePoint {
  readonly cp: string;
  readonly run: number;
  readonly start: number;
  readonly end: number;
}

interface IndexedChar {
  readonly char: string;
  readonly slices: readonly PdfFindRunSlice[];
}

function mergeSlices(points: readonly RawCodePoint[]): readonly PdfFindRunSlice[] {
  const merged: Array<{ run: number; start: number; end: number }> = [];
  for (const point of points) {
    const last = merged[merged.length - 1];
    if (last && last.run === point.run && last.end === point.start) {
      last.end = point.end;
    } else {
      merged.push({ run: point.run, start: point.start, end: point.end });
    }
  }
  return merged;
}

function buildNormalizedRunsText(runs: readonly string[]): {
  readonly text: string;
  readonly owner: readonly IndexedChar[];
} {
  const rawPoints: RawCodePoint[] = [];
  for (let runIndex = 0; runIndex < runs.length; runIndex += 1) {
    const raw = runs[runIndex] ?? "";
    let offset = 0;
    for (const cp of raw) {
      const start = offset;
      const end = offset + cp.length;
      offset = end;
      rawPoints.push({ cp, run: runIndex, start, end });
    }
  }

  const chars: IndexedChar[] = [];
  for (let i = 0; i < rawPoints.length;) {
    const first = rawPoints[i]!;
    let cluster = first.cp;
    const clusterPoints: RawCodePoint[] = [first];
    i += 1;
    while (i < rawPoints.length && extendsNfkcCluster(cluster, rawPoints[i]!.cp)) {
      const next = rawPoints[i]!;
      cluster += next.cp;
      clusterPoints.push(next);
      i += 1;
    }
    const slices = mergeSlices(clusterPoints);
    const folded = foldPdfFindCharacters(cluster);
    for (const foldedChar of folded) {
      chars.push({ char: foldedChar, slices });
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
      for (const slice of entry.slices) {
        const existing = byRun.get(slice.run);
        if (!existing) {
          byRun.set(slice.run, { start: slice.start, end: slice.end });
        } else {
          existing.start = Math.min(existing.start, slice.start);
          existing.end = Math.max(existing.end, slice.end);
        }
      }
    }
    const result = Array.from(byRun.entries()).map(([run, span]) => ({
      run,
      start: span.start,
      end: span.end,
    }));
    if (result.length > 0) {
      occurrences.push(result);
    }
  }
  return occurrences;
}

/** Count every non-overlapping occurrence of `query` using the exact same normalized-run matcher. */
export function countPdfFindOccurrences(pageText: string, query: string): number {
  return findPdfPageMatchSlices([pageText], query).length;
}

/** Count every non-overlapping occurrence of `query` across PDF text runs. */
export function countPdfFindOccurrencesInRuns(runs: readonly string[], query: string): number {
  return findPdfPageMatchSlices(runs, query).length;
}
