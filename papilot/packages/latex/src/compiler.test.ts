import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";

import {
  affectedTargets,
  auxiliaryDiagnostics,
  buildDate,
  compileLatex,
  compilerDiagnostics,
  includes,
  latexmkArgs,
  warnings,
} from "./compiler.ts";
import { whichExecutable } from "./installation.ts";
import { readPdfPageSizes } from "./pdfPages.ts";
import { progressReader, type RawBuildProgress } from "./progress.ts";
import { SynctexIndex } from "./synctex.ts";

const hasLatexmk = Boolean(whichExecutable("latexmk") && whichExecutable("pdflatex"));

describe("@papilot/latex compiler", () => {
  it("builds latexmk arguments, parses diagnostics/warnings, tracks progress, and resolves affected targets", () => {
    expect(
      latexmkArgs({
        engine: "xelatex",
        jobName: "paper",
        outDir: "build",
        haltOnError: true,
        latexmkrc: ".latexmkrc",
        mainFile: "paper.tex",
      }),
    ).toEqual([
      "-norc",
      "-r",
      ".latexmkrc",
      "-xelatex",
      "-outdir=build",
      "-jobname=paper",
      "-synctex=1",
      "-interaction=nonstopmode",
      "-halt-on-error",
      "-file-line-error",
      "paper.tex",
    ]);

    const fixedDate = new Date("2026-05-01T00:00:00Z");
    expect(buildDate(fixedDate, {})).toHaveProperty("FORCE_SOURCE_DATE", "1");
    expect(buildDate(fixedDate, { SOURCE_DATE_EPOCH: "1700000000" })).toEqual({
      SOURCE_DATE_EPOCH: "1700000000",
    });

    expect(includes("\\include{ch1}\n% \\include{ch2}\n\\include{ch3}")).toEqual(["ch1", "ch3"]);
    expect(
      affectedTargets(
        {
          "ch1.tex": "\\input{shared}",
          "ch2.tex": "Standalone",
          "shared.tex": "Shared text",
        },
        ["shared.tex"],
        ["ch1", "ch2"],
      ),
    ).toEqual(["ch1"]);

    expect(auxiliaryDiagnostics(["build/main.aux:12: Extra }"])).toBe(true);
    expect(auxiliaryDiagnostics(["main.tex:12: Undefined control sequence"])).toBe(false);

    expect(
      compilerDiagnostics(
        "./main.tex:9: Undefined control sequence.\nl.9 \\badcmd\n",
        "ERROR - Bib entry missing\n",
      ),
    ).toEqual([
      "main.tex:9: Undefined control sequence.  [l.9 \\badcmd]",
      "ERROR - Bib entry missing",
    ]);

    expect(
      warnings(
        "LaTeX Warning: Reference `sec:x' on page 1 undefined\nLaTeX Warning: Citation `k1' on page 1 undefined",
      ),
    ).toEqual(["Undefined citation: k1", "Undefined reference: sec:x"]);

    const updates: RawBuildProgress[] = [];
    const feed = progressReader((progress) => updates.push(progress), null);
    feed(Buffer.from("Run number 1 of rule 'pdflatex'\n[1] [2]\n"));
    feed(Buffer.from("Run number 1 of rule 'bibtex'\n"));
    feed(Buffer.from("Run number 2 of rule 'pdflatex'\n[1] [2]\n"));
    expect(updates.map((u) => [u.step, u.pass, u.pages, u.total])).toEqual([
      ["tex", 0, 0, null],
      ["tex", 1, 2, null],
      ["bibliography", 1, 2, null],
      ["tex", 2, 2, null],
    ]);
  });

  it.skipIf(!hasLatexmk)(
    "compiles a disposable LaTeX fixture with latexmk, reads PDF page sizes, and queries SyncTeX",
    async () => {
      const temp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "papilot-compile-"));
      try {
        const mainPath = NodePath.join(temp, "main.tex");
        NodeFS.writeFileSync(
          mainPath,
          [
            "\\documentclass{article}",
            "\\begin{document}",
            "\\section{Introduction}",
            "Hello from Papilot compilation test.",
            "\\end{document}",
            "",
          ].join("\n"),
        );
        const outDir = NodePath.join(temp, "out");
        const result = await compileLatex({
          cwd: temp,
          mainFile: "main.tex",
          outDir,
          engine: "pdflatex",
        });

        expect(NodeFS.existsSync(result.pdfPath)).toBe(true);
        expect(result.synctexPath).not.toBeNull();
        expect(result.errors).toEqual([]);

        const sizes = readPdfPageSizes(result.pdfPath);
        expect(sizes).toHaveLength(1);
        expect(sizes[0]![0]).toBeGreaterThan(500);
        expect(sizes[0]![1]).toBeGreaterThan(700);

        const synctex = new SynctexIndex(result.pdfPath, { root: temp, cwd: temp });
        try {
          const boxes = synctex.view(mainPath, 4);
          expect(boxes.length).toBeGreaterThan(0);
          const first = boxes[0]!;
          expect(first[0]).toBe(1);

          const hits = synctex.edit(1, first[3] + 10, first[4] - 4);
          expect(hits.length).toBeGreaterThan(0);
          expect(hits[0]?.line).toBe(4);
        } finally {
          synctex.close();
        }
      } finally {
        NodeFS.rmSync(temp, { recursive: true, force: true });
      }
    },
  );
});
