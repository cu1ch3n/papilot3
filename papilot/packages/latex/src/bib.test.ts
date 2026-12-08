import { describe, expect, it } from "vite-plus/test";

import {
  citations,
  citingSentences,
  documentFiles,
  entryChanges,
  parseBib,
  uncitedSentences,
} from "./bib.ts";
import { buildOutline } from "./outline.ts";

describe("@papilot/latex bib", () => {
  it("parses BibTeX entries, expands @string macros and month names, and flags malformed entries", () => {
    const bib = [
      '@string{icml = "ICML"}',
      "@article{knuth84,",
      "  author = {Donald E. Knuth},",
      "  title = {Literate Programming},",
      '  journal = icml # " Workshop",',
      "  month = may,",
      "  year = 1984,",
      "}",
      "@inproceedings{broken,",
      "  title = {Missing brace",
      "}",
    ].join("\n");

    const entries = parseBib(bib, "refs.bib");
    expect(entries).toHaveLength(2);
    expect(entries[0]?.key).toBe("knuth84");
    expect(entries[0]?.fields.find((f) => f.name === "journal")?.resolved).toBe("ICML Workshop");
    expect(entries[0]?.fields.find((f) => f.name === "month")?.resolved).toBe("May");
    expect(entries[1]?.key).toBe("broken");
    expect(entries[1]?.error).toBeDefined();
  });

  it("tracks added, removed, renamed, and modified bibliography entries", () => {
    const before = [
      "@article{a,",
      "  title = {Same Paper},",
      "  year = {2020},",
      "}",
      "@article{old,",
      "  title = {Removed Work},",
      "  year = {2019},",
      "}",
    ].join("\n");
    const after = [
      "@article{a-renamed,",
      "  title = {Same Paper},",
      "  year = {2021},",
      "}",
      "@article{fresh,",
      "  title = {Brand New},",
      "  year = {2025},",
      "}",
    ].join("\n");

    const changes = entryChanges(before, after);
    expect(changes.map((c) => [c.status, c.key, c.oldKey ?? null])).toEqual([
      ["modified", "a-renamed", "a"],
      ["added", "fresh", null],
      ["removed", "old", null],
    ]);
  });

  it("extracts citations, citing sentences, and uncited prose sentences across \\input files", () => {
    const files: Record<string, string> = {
      "main.tex": [
        "\\documentclass{article}",
        "\\begin{document}",
        "\\section{Introduction}",
        "\\citet{knuth84} introduced literate programming.",
        "This independent claim has enough words to require a supporting citation.",
        "% \\cite{ignored_comment}",
        "\\input{body}",
        "\\bibliography{refs}",
        "\\end{document}",
      ].join("\n"),
      "body.tex": "Earlier results agree with the theory \\citep[see][p.~3]{knuth84,lamport94}.\n",
    };
    const read = (file: string) => files[file] ?? null;
    const walked = documentFiles(read, "main.tex");
    expect(walked).toEqual({ files: ["main.tex", "body.tex"], bibs: ["refs.bib"] });

    expect(citations(files["main.tex"]!, "main.tex")).toEqual([
      { key: "knuth84", file: "main.tex", line: 4 },
    ]);

    const outline = buildOutline(read, "main.tex");
    const doc = { read, main: "main.tex", outline: outline.nodes };

    const cited = citingSentences(doc);
    expect(cited).toHaveLength(2);
    expect(cited[0]?.keys).toEqual(["knuth84"]);
    expect(cited[0]?.section).toBe("1 Introduction");
    expect(cited[1]?.keys).toEqual(["knuth84", "lamport94"]);

    const uncited = uncitedSentences(doc);
    expect(uncited).toHaveLength(1);
    expect(uncited[0]?.sentence).toContain("independent claim");
  });
});
