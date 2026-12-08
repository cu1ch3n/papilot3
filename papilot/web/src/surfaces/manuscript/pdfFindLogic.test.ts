import { describe, expect, it } from "vite-plus/test";
import { countPdfFindOccurrences, findPdfPageMatchRunGroups } from "./pdfFindLogic";

describe("pdfFindLogic", () => {
  it("counts multiple non-overlapping occurrences on a single page including wrapped hyphens and curly quotes", () => {
    const pageText =
      "A note has an address. Another NOTE appears here.\nLine-wrapped no-\nte and a curly \u2018note\u2019 too.";
    expect(countPdfFindOccurrences(pageText, "note")).toBe(4);
    expect(countPdfFindOccurrences(pageText, "'note'")).toBe(1);
    expect(countPdfFindOccurrences(pageText, "   ")).toBe(0);
  });

  it("maps every occurrence to its exact run indices across split spans", () => {
    const runs = ["First ", "no", "te", " and second ", "note", " end"];
    expect(findPdfPageMatchRunGroups(runs, "note")).toEqual([[1, 2], [4]]);
  });
});
