import { describe, expect, it } from "vite-plus/test";
import {
  countPdfFindOccurrences,
  countPdfFindOccurrencesInRuns,
  findPdfPageMatchSlices,
} from "./pdfFindLogic";

describe("pdfFindLogic", () => {
  it("counts multiple non-overlapping occurrences on a single page including wrapped hyphens and curly quotes", () => {
    const pageText =
      "A note has an address. Another NOTE appears here.\nLine-wrapped no-\nte and a curly \u2018note\u2019 too.";
    expect(countPdfFindOccurrences(pageText, "note")).toBe(4);
    expect(countPdfFindOccurrences(pageText, "'note'")).toBe(1);
    expect(countPdfFindOccurrences(pageText, "   ")).toBe(0);
  });

  it("distinguishes two hits inside a single text span with exact character offsets", () => {
    const runs = ["the proof uses the bound"];
    expect(findPdfPageMatchSlices(runs, "the")).toEqual([
      [{ run: 0, start: 0, end: 3 }],
      [{ run: 0, start: 15, end: 18 }],
    ]);
  });

  it("maps split-span occurrences to their exact character slices across runs", () => {
    const runs = ["First ", "no", "te", " and second ", "note", " end"];
    expect(findPdfPageMatchSlices(runs, "note")).toEqual([
      [
        { run: 1, start: 0, end: 2 },
        { run: 2, start: 0, end: 2 },
      ],
      [{ run: 4, start: 0, end: 4 }],
    ]);
  });

  it("matches ligature queries and ligature PDF runs symmetrically with exact offsets", () => {
    expect(countPdfFindOccurrences("The office chair is near the office.", "o\uFB03ce")).toBe(2);
    expect(countPdfFindOccurrences("The o\uFB03ce chair is near the o\uFB03ce.", "office")).toBe(2);
    expect(countPdfFindOccurrences("The o\uFB03ce chair", "o\uFB03ce")).toBe(1);

    expect(findPdfPageMatchSlices(["the office desk"], "o\uFB03ce")).toEqual([
      [{ run: 0, start: 4, end: 10 }],
    ]);
    expect(findPdfPageMatchSlices(["the o\uFB03ce desk"], "office")).toEqual([
      [{ run: 0, start: 4, end: 8 }],
    ]);
    expect(findPdfPageMatchSlices(["the o\uFB03ce desk"], "fi")).toEqual([
      [{ run: 0, start: 5, end: 6 }],
    ]);
    expect(findPdfPageMatchSlices(["cafe\u0301 menu"], "caf\u00e9")).toEqual([
      [{ run: 0, start: 0, end: 5 }],
    ]);
  });

  it("matches cross-run combining marks, decomposed Hangul, and half-width katakana with non-empty slices", () => {
    const crossRunAccent = ["cafe", "\u0301"];
    expect(countPdfFindOccurrences(crossRunAccent.join(""), "caf\u00e9")).toBe(1);
    expect(findPdfPageMatchSlices(crossRunAccent, "caf\u00e9")).toEqual([
      [
        { run: 0, start: 0, end: 4 },
        { run: 1, start: 0, end: 1 },
      ],
    ]);
    expect(countPdfFindOccurrencesInRuns(crossRunAccent, "caf\u00e9")).toBe(1);

    const hangulSingleRun = ["\u1100\u1161"];
    expect(countPdfFindOccurrences(hangulSingleRun.join(""), "\uAC00")).toBe(1);
    expect(findPdfPageMatchSlices(hangulSingleRun, "\uAC00")).toEqual([
      [{ run: 0, start: 0, end: 2 }],
    ]);
    expect(countPdfFindOccurrencesInRuns(hangulSingleRun, "\uAC00")).toBe(1);

    const hangulSplitRuns = ["\u1100", "\u1161"];
    expect(findPdfPageMatchSlices(hangulSplitRuns, "\uAC00")).toEqual([
      [
        { run: 0, start: 0, end: 1 },
        { run: 1, start: 0, end: 1 },
      ],
    ]);
    expect(countPdfFindOccurrencesInRuns(hangulSplitRuns, "\uAC00")).toBe(1);

    const halfWidthKana = ["\uFF76\uFF9E"];
    expect(countPdfFindOccurrences(halfWidthKana.join(""), "\u30AC")).toBe(1);
    expect(findPdfPageMatchSlices(halfWidthKana, "\u30AC")).toEqual([
      [{ run: 0, start: 0, end: 2 }],
    ]);
    expect(countPdfFindOccurrencesInRuns(halfWidthKana, "\u30AC")).toBe(1);
    expect(findPdfPageMatchSlices(["\uFF76", "\uFF9E"], "\uFF76\uFF9E")).toEqual([
      [
        { run: 0, start: 0, end: 1 },
        { run: 1, start: 0, end: 1 },
      ],
    ]);
  });

  it("satisfies count === non-empty slice sets across random Unicode runs and queries", () => {
    const tokens = [
      "the",
      "cafe\u0301",
      "caf\u00e9",
      "o\uFB03ce",
      "office",
      "\u1100\u1161",
      "\uAC00",
      "\uFF76\uFF9E",
      "\u30AC",
      "\u03C2",
      "\u03C3",
      "\u2018note\u2019",
      "no-\nte",
      " ",
      "\n",
      "bound",
    ];
    let seed = 0x517cc1b7;
    const nextRand = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 0x100000000;
    };
    const pick = <T>(list: readonly T[]): T => list[Math.floor(nextRand() * list.length)]!;

    for (let trial = 0; trial < 200; trial += 1) {
      const tokenCount = 3 + Math.floor(nextRand() * 8);
      const full = Array.from({ length: tokenCount }, () => pick(tokens)).join("");
      const codePoints = Array.from(full);
      const runs: string[] = [];
      let cursor = 0;
      while (cursor < codePoints.length) {
        const take = 1 + Math.floor(nextRand() * 4);
        runs.push(codePoints.slice(cursor, cursor + take).join(""));
        cursor += take;
      }
      const query = pick(tokens);
      const slices = findPdfPageMatchSlices(runs, query);
      const joinedCount = countPdfFindOccurrences(runs.join(""), query);
      expect(joinedCount).toBe(slices.length);
      expect(countPdfFindOccurrencesInRuns(runs, query)).toBe(slices.length);
      for (const occurrence of slices) {
        expect(occurrence.length).toBeGreaterThan(0);
        for (const slice of occurrence) {
          const runText = runs[slice.run];
          expect(runText).toBeDefined();
          expect(slice.start).toBeGreaterThanOrEqual(0);
          expect(slice.end).toBeGreaterThan(slice.start);
          expect(slice.end).toBeLessThanOrEqual(runText!.length);
        }
      }
    }
  });
});
