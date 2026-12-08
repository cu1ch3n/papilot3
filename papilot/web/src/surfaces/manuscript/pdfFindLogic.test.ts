import { describe, expect, it } from "vite-plus/test";
import { countPdfFindOccurrences, findPdfPageMatchSlices } from "./pdfFindLogic";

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
});
