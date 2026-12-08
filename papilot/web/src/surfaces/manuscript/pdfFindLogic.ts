function foldPdfFindCharacters(text: string): string {
  return text
    .toLowerCase()
    .replace(/ς/g, "σ")
    .replace(/[\u2018-\u201b]/g, "'")
    .replace(/[\u201c-\u201f]/g, '"');
}

export function normalizePdfFindNeedle(query: string): string {
  return foldPdfFindCharacters(query).replace(/\s+/g, " ").trim();
}

function buildNormalizedRunsText(runs: readonly string[]): {
  readonly text: string;
  readonly owner: readonly number[];
} {
  const chars = runs.flatMap((run, index) =>
    Array.from(foldPdfFindCharacters(run), (char) => ({ char, run: index })),
  );
  let text = "";
  let last = "";
  const owner: number[] = [];
  for (let index = 0; index < chars.length; index += 1) {
    const entry = chars[index]!;
    const { char, run } = entry;
    if (/\s/.test(char)) {
      if (!text.endsWith(" ")) {
        text += " ";
        last = " ";
        owner.push(run);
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
        owner.push(run);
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
 * Returns the run indices owned by each non-overlapping occurrence on a PDF page,
 * preserving document order so match `k` maps directly to `groups[k]`.
 */
export function findPdfPageMatchRunGroups(
  runs: readonly string[],
  query: string,
): ReadonlyArray<ReadonlyArray<number>> {
  const needle = normalizePdfFindNeedle(query);
  if (needle.length === 0) return [];
  const { text, owner } = buildNormalizedRunsText(runs);
  const groups: Array<ReadonlyArray<number>> = [];
  for (
    let match = text.indexOf(needle);
    match !== -1;
    match = text.indexOf(needle, match + needle.length)
  ) {
    const runSet = new Set<number>();
    for (let index = match; index < match + needle.length; index += 1) {
      const runIndex = owner[index];
      if (runIndex !== undefined) runSet.add(runIndex);
    }
    groups.push(Array.from(runSet));
  }
  return groups;
}
