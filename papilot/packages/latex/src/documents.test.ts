import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";

import {
  cleanRelativePath,
  detectEngine,
  detectMain,
  findLatexmkrc,
  hasUnicodeEngineHint,
  inspectPaper,
  isRootDocument,
  listRepositoryDocuments,
  withinDirectory,
} from "./documents.ts";

function makeTempDir(prefix: string): string {
  return NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
}

describe("@papilot/latex documents", () => {
  it("cleans relative paths and prevents directory traversal", () => {
    expect(cleanRelativePath("./chapters/intro.tex")).toBe("chapters/intro.tex");
    expect(cleanRelativePath("chapters\\intro.tex")).toBe("chapters/intro.tex");
    expect(() => cleanRelativePath("../secret.tex")).toThrow();
    expect(() => cleanRelativePath("/etc/passwd")).toThrow();
    expect(() => cleanRelativePath("a\0b.tex")).toThrow();

    expect(withinDirectory("chapters/intro.tex", ["chapters"])).toBe(true);
    expect(withinDirectory("other/intro.tex", ["chapters"])).toBe(false);
  });

  it("detects root documents including Beamer slides and skips commented preambles", () => {
    const dir = makeTempDir("papilot-roots-");
    try {
      NodeFS.writeFileSync(
        NodePath.join(dir, "article.tex"),
        "\\documentclass{article}\n\\begin{document}\nHi\n\\end{document}\n",
      );
      NodeFS.writeFileSync(
        NodePath.join(dir, "slides.tex"),
        "\\documentclass{beamer}\n\\begin{document}\n\\begin{frame}Hi\\end{frame}\n\\end{document}\n",
      );
      NodeFS.writeFileSync(
        NodePath.join(dir, "commented.tex"),
        "% \\documentclass{article}\n% \\begin{document}\n\\section{Sub}\n",
      );
      NodeFS.writeFileSync(NodePath.join(dir, "chapter.tex"), "\\section{Chapter}\nHello.\n");

      expect(isRootDocument(dir, "article.tex")).toBe(true);
      expect(isRootDocument(dir, "slides.tex")).toBe(true);
      expect(isRootDocument(dir, "commented.tex")).toBe(false);
      expect(isRootDocument(dir, "chapter.tex")).toBe(false);
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("detects preferred root document, latexmkrc @default_files, and unicode engines", () => {
    const dir = makeTempDir("papilot-detect-");
    try {
      NodeFS.mkdirSync(NodePath.join(dir, "chapters"), { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(dir, "chapters/ch1.tex"),
        "\\section{Chapter One}\nHello world.\n",
      );
      NodeFS.writeFileSync(
        NodePath.join(dir, "paper.tex"),
        "\\documentclass{article}\n\\usepackage{fontspec}\n\\begin{document}\n\\input{chapters/ch1}\n\\end{document}\n",
      );
      NodeFS.writeFileSync(
        NodePath.join(dir, "slides.tex"),
        "\\documentclass{beamer}\n\\begin{document}\n\\begin{frame}Slide\\end{frame}\n\\end{document}\n",
      );

      expect(detectMain(dir)).toBe("paper.tex");
      expect(detectEngine(dir, "paper.tex")).toBe("xelatex");
      expect(hasUnicodeEngineHint("\\documentclass{ctexart}")).toBe(true);
      expect(hasUnicodeEngineHint("\\usepackage{amsmath}")).toBe(false);

      const listed = listRepositoryDocuments(dir, "paper.tex");
      expect(listed.filter((file) => file.root).map((file) => file.path)).toEqual([
        "paper.tex",
        "slides.tex",
      ]);

      NodeFS.writeFileSync(NodePath.join(dir, ".latexmkrc"), "@default_files = ('slides.tex');\n");
      expect(findLatexmkrc(dir, "")).toBe(".latexmkrc");
      expect(detectMain(dir)).toBe("slides.tex");

      const inspected = inspectPaper(dir);
      expect(inspected.main).toBe("slides.tex");
      expect(inspected.engine).toBe("pdflatex");
      expect(inspected.latexmkrc).toBe(".latexmkrc");
      expect(inspected.candidates).toEqual(["slides.tex", "paper.tex"]);
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("returns null main for a non-TeX directory", () => {
    const dir = makeTempDir("papilot-nontex-");
    try {
      NodeFS.writeFileSync(NodePath.join(dir, "README.md"), "# Not a paper\n");
      const inspected = inspectPaper(dir);
      expect(inspected.main).toBeNull();
      expect(inspected.candidates).toEqual([]);
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });
});
