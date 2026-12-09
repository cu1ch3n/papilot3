import { describe, expect, it } from "vite-plus/test";

import {
  buildOutline,
  deepestNode,
  plainTitle,
  resolveSections,
  selectedRanges,
  stripComments,
} from "./outline.ts";

describe("@papilot/latex outline", () => {
  it("strips unescaped comments while keeping escaped percent signs", () => {
    expect(stripComments("50\\% done % trailing comment\nline 2")).toBe("50\\% done \nline 2");
  });

  it("converts LaTeX formatting in titles to plain text", () => {
    expect(plainTitle("\\textbf{Fast} \\emph{LaTeX}~Title")).toBe("Fast LaTeX Title");
  });

  it("builds outline across \\input files, appendices, labels, and ignores comments", () => {
    const files: Record<string, string> = {
      "main.tex": [
        "\\documentclass{article}",
        "\\begin{document}",
        "\\section{Introduction}\\label{sec:intro}",
        "\\input{sections/methods}",
        "% \\section{Commented heading}",
        "\\appendix",
        "\\section{Proofs}",
        "Proof details.",
        "\\end{document}",
      ].join("\n"),
      "sections/methods.tex": [
        "\\section{Methods}\\label{sec:methods}",
        "Overview.",
        "\\subsection{Model}",
        "Details.",
      ].join("\n"),
    };

    const outline = buildOutline((file) => files[file] ?? null, "main.tex");
    expect(outline.document).toBe("main.tex");
    expect(outline.nodes.map((node) => [node.kind, node.number, node.title])).toEqual([
      ["section", "1", "Introduction"],
      ["section", "2", "Methods"],
      ["subsection", "2.1", "Model"],
      ["section", "A", "Proofs"],
    ]);

    const deepest = deepestNode(outline.nodes, "sections/methods.tex", 4, 4);
    expect(deepest?.title).toBe("Model");

    const resolvedIds = resolveSections(outline.nodes, ["sec:methods", "Proofs"]);
    expect(resolvedIds).toHaveLength(2);

    const [ranges, selected] = selectedRanges(outline.nodes, resolveSections(outline.nodes, ["2"]));
    expect(selected.map((s) => s.title)).toEqual(["Methods"]);
    expect(ranges["sections/methods.tex"]).toEqual([[1, 4]]);
  });
});
