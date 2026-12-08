import type { LibraryInput } from "./library.ts";
import type {
  CitationSuggestion,
  CitingSentence,
  EvidenceMark,
  PdfSnapshot,
  Rect,
} from "./types.ts";

const RUN = 5;
const plainWords = (sentence: string) =>
  sentence
    .replace(/\[[^\]]*\]/g, " ")
    .split(/\s+/)
    .filter(Boolean);
const usable = (word: string) => !/[$\\{}^_~]/.test(word);
const normalize = (value: string) =>
  value.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();

export interface PdfText {
  pages: { text: string; starts: number[]; lines: number[] }[];
}

export function pdfText(snapshot: PdfSnapshot): PdfText {
  const pages: ({ text: string; starts: number[]; lines: number[] } | undefined)[] = [];
  snapshot.lines.forEach((line, index) => {
    const page = (pages[line.page] ??= { text: "", starts: [], lines: [] });
    const text = normalize(line.text);
    if (page.text) page.text += " ";
    page.starts.push(page.text.length);
    page.lines.push(index);
    page.text += text;
  });
  return { pages: pages.map((page) => page ?? { text: "", starts: [], lines: [] }) };
}

function occurrences(text: PdfText, run: string) {
  const found: { page: number; from: number; to: number }[] = [];
  text.pages.forEach((page, number) => {
    for (let at = page.text.indexOf(run); at >= 0; at = page.text.indexOf(run, at + 1)) {
      const line = (offset: number) => {
        let low = 0;
        let high = page.starts.length - 1;
        while (low < high) {
          const mid = (low + high + 1) >> 1;
          if ((page.starts[mid] ?? 0) <= offset) low = mid;
          else high = mid - 1;
        }
        return page.lines[low] ?? 0;
      };
      found.push({ page: number, from: line(at), to: line(at + run.length - 1) });
    }
  });
  return found;
}

export function locateSentence(
  snapshot: PdfSnapshot,
  sentence: string,
  text = pdfText(snapshot),
): { page: number; rects: Rect[] } | null {
  const words = plainWords(sentence);
  const runs =
    words.length <= RUN
      ? [0]
      : Array.from({ length: Math.ceil((words.length - RUN + 1) / 2) }, (_, index) => index * 2);
  const find = (order: number[]) => {
    let fallback: { page: number; from: number; to: number } | null = null;
    for (const from of order) {
      const run = words.slice(from, from + RUN);
      if (
        run.length < Math.min(RUN, words.length) ||
        !run.every(usable) ||
        run.join(" ").length < 16
      ) {
        continue;
      }
      const matches = occurrences(text, normalize(run.join(" ")));
      if (matches.length === 1) return matches[0] ?? null;
      if (matches.length > 1) fallback ??= matches[0] ?? null;
    }
    return fallback;
  };
  const first = find(runs);
  if (!first) return null;
  const last = find([...runs].reverse()) ?? first;
  const end =
    last.page === first.page && last.from >= first.from && last.to - first.from <= 12
      ? Math.max(last.to, first.to)
      : first.to;
  const found = snapshot.lines.slice(first.from, end + 1);
  const firstLine = found[0];
  if (!firstLine) return null;
  return { page: firstLine.page, rects: found.map((line) => line.rect) };
}

const titleOf = (input: LibraryInput) =>
  (input.fields.title ?? "")
    .replace(/[{}\\]/g, "")
    .replace(/\s+/g, " ")
    .trim();

export function suggestionMarks(
  snapshot: PdfSnapshot,
  suggestions: CitationSuggestion[],
  entries: LibraryInput[],
  text = pdfText(snapshot),
): EvidenceMark[] {
  return suggestions.flatMap((suggestion) => {
    const input = entries.find((entry) => entry.key === suggestion.key);
    const place = input ? locateSentence(snapshot, suggestion.sentence, text) : null;
    return input && place
      ? [
          {
            id: `suggest:${suggestion.id}`,
            page: place.page,
            rects: place.rects,
            sentence: suggestion.sentence,
            file: suggestion.file,
            line: suggestion.line,
            findings: [],
            suggestion: { ...suggestion, entry: input.id, title: titleOf(input) },
          },
        ]
      : [];
  });
}

export function evidenceMarks(
  snapshot: PdfSnapshot,
  sentences: CitingSentence[],
  entries: LibraryInput[],
  pdfOf: (input: LibraryInput) => string | null,
  text = pdfText(snapshot),
): EvidenceMark[] {
  return sentences.flatMap((sentence) => {
    const findings = sentence.keys.flatMap((key) => {
      const finding = sentence.findings[key];
      const input = entries.find((entry) => entry.key === key);
      const hash = input ? pdfOf(input) : null;
      return finding && !finding.stale && input && hash
        ? [{ ...finding, key, entry: input.id, title: titleOf(input), hash }]
        : [];
    });
    if (!findings.length) return [];
    const place = locateSentence(snapshot, sentence.sentence, text);
    return place
      ? [
          {
            id: sentence.id,
            page: place.page,
            rects: place.rects,
            sentence: sentence.sentence,
            file: sentence.file,
            line: sentence.line,
            findings,
          },
        ]
      : [];
  });
}
