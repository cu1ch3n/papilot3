// @effect-diagnostics nodeBuiltinImport:off -- Uses temp paper fixture directory to test PaperReferences.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { Library } from "./library.ts";
import { nodeFileSystem } from "./node.ts";
import { PaperReferences } from "./references.ts";
import { buildTestOutline, createFakeClock } from "./test-helpers.ts";
import { ReferenceChecker } from "./verify.ts";

function createPaperFixture() {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "papilot-references-"));
  NodeFS.mkdirSync(NodePath.join(root, "sections"));
  NodeFS.writeFileSync(
    NodePath.join(root, "main.tex"),
    String.raw`\documentclass{article}
\begin{document}
\section{Intro}
\input{sections/body}
\bibliography{refs}
\end{document}
`,
  );
  NodeFS.writeFileSync(
    NodePath.join(root, "sections/body.tex"),
    String.raw`See \cite{knuth} and \citep{knuth,ghost}.
`,
  );
  NodeFS.writeFileSync(
    NodePath.join(root, "refs.bib"),
    `@book{knuth,
  author = {Donald E. Knuth},
  title = {The {\\TeX}book},
  year = 1984
}
@misc{unused, title = {Never cited}}
@misc{unused, title = {Twice}}
`,
  );
  return root;
}

describe("PaperReferences", () => {
  it("reports the bibliography on disk and keeps confirmations in the project state directory", async () => {
    const root = createPaperFixture();
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "papilot-references-library-"));
    const stateDir = NodePath.join(root, ".papilot-state");
    const clock = createFakeClock();
    const library = new Library(dir, {
      pdfTextExtractor: {
        extract: async () => {
          throw new Error("unused");
        },
      },
      findZotero: () => null,
      clock,
    });
    const checker = new ReferenceChecker(null, { clock });
    const references = new PaperReferences({
      projectReader: {
        resolveMainDocument: () => "main.tex",
        resolveStateDir: () => stateDir,
        buildOutline: buildTestOutline,
      },
      checker,
      library,
      clock,
    });
    const bibliography = () => references.libraryReport(root, { online: false, zotero: false });
    try {
      const report = await bibliography();
      expect(report.bibs).toEqual(["refs.bib"]);
      expect(report.entries.map((entry) => [entry.id, entry.cited.length])).toEqual([
        ["refs.bib#knuth", 2],
        ["refs.bib#unused", 0],
        ["refs.bib#unused#2", 0],
      ]);
      expect(report.entries[0]?.cited[0]).toEqual({
        file: "sections/body.tex",
        line: 1,
        section: "1 Intro",
      });
      expect(report.missing.map((cite) => cite.key)).toEqual(["ghost"]);
      expect(report.duplicates).toEqual([["refs.bib#unused", "refs.bib#unused#2"]]);
      expect(report.pending).toBe(0);
      expect(report.confirmed).toEqual({});
      expect(report.library.entries["refs.bib#knuth"]).toEqual({
        pdf: null,
        find: "off",
        landing: null,
      });

      await references.confirmEntry(root, "refs.bib#knuth", true);
      expect((await bibliography()).confirmed["refs.bib#knuth"]).toBeGreaterThan(0);
      const file = NodePath.join(stateDir, "references-confirmed.json");
      expect(NodeFS.existsSync(file)).toBe(true);

      // Editing the entry's looked-up fields invalidates the confirmation.
      const refsPath = NodePath.join(root, "refs.bib");
      NodeFS.writeFileSync(
        refsPath,
        NodeFS.readFileSync(refsPath, "utf8").replace("year = 1984", "year = 1986"),
      );
      expect((await bibliography()).confirmed).toEqual({});
      await expect(references.confirmEntry(root, "refs.bib#nothing", true)).rejects.toThrow(
        /no longer in the bibliography/,
      );
    } finally {
      library.stop();
      NodeFS.rmSync(root, { recursive: true, force: true });
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses symlinked .tex and .bib files that resolve outside the paper root", async () => {
    const root = createPaperFixture();
    const outside = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "papilot-outside-"));
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "papilot-references-symlink-"));
    const stateDir = NodePath.join(root, ".papilot-state");
    const clock = createFakeClock();
    const library = new Library(dir, {
      pdfTextExtractor: {
        extract: async () => {
          throw new Error("unused");
        },
      },
      findZotero: () => null,
      clock,
    });
    const checker = new ReferenceChecker(null, { clock });
    const references = new PaperReferences({
      projectReader: {
        resolveMainDocument: () => "main.tex",
        resolveStateDir: () => stateDir,
        buildOutline: buildTestOutline,
      },
      checker,
      library,
      clock,
    });
    try {
      NodeFS.writeFileSync(
        NodePath.join(outside, "secret.tex"),
        String.raw`Leaked \cite{leakedFromOutside}.`,
      );
      NodeFS.writeFileSync(
        NodePath.join(outside, "secret.bib"),
        `@misc{leakedBib, title = {External Secret}}\n`,
      );
      NodeFS.symlinkSync(
        NodePath.join(outside, "secret.tex"),
        NodePath.join(root, "sections", "escape.tex"),
      );
      NodeFS.symlinkSync(outside, NodePath.join(root, "linked-dir"));
      NodeFS.symlinkSync(NodePath.join(outside, "secret.bib"), NodePath.join(root, "escape.bib"));
      NodeFS.writeFileSync(
        NodePath.join(root, "main.tex"),
        String.raw`\documentclass{article}
\begin{document}
\section{Intro}
\input{sections/body}
\input{sections/escape}
\input{linked-dir/secret}
\bibliography{refs,escape}
\end{document}
`,
      );

      const first = await references.libraryReport(root, { online: false, zotero: false });
      expect(first.entries.map((entry) => entry.key)).not.toContain("leakedBib");
      expect(first.missing.map((cite) => cite.key)).not.toContain("leakedFromOutside");
      expect(first.absent).toContain("escape.bib");
      expect(first.missing.map((cite) => cite.key)).toContain("ghost");

      // Replacing an existing valid file with an escaping symlink must invalidate the cache and refuse it.
      const bodyPath = NodePath.join(root, "sections", "body.tex");
      NodeFS.rmSync(bodyPath);
      NodeFS.symlinkSync(NodePath.join(outside, "secret.tex"), bodyPath);
      const second = await references.libraryReport(root, { online: false, zotero: false });
      expect(second.missing.map((cite) => cite.key)).toEqual([]);
      expect(second.entries.find((entry) => entry.key === "knuth")?.cited).toEqual([]);
    } finally {
      library.stop();
      NodeFS.rmSync(root, { recursive: true, force: true });
      NodeFS.rmSync(outside, { recursive: true, force: true });
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("opens resolved files with O_NOFOLLOW on a single fd so a leaf symlink swap after realpathSync is rejected", async () => {
    const root = createPaperFixture();
    const outside = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "papilot-outside-race-"));
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "papilot-references-race-"));
    const stateDir = NodePath.join(root, ".papilot-state");
    const clock = createFakeClock();
    const baseFs = nodeFileSystem();
    const secretFile = NodePath.join(outside, "secret.tex");
    NodeFS.writeFileSync(secretFile, String.raw`Swapped \cite{leakedByRace}.`);

    const bodyPath = NodeFS.realpathSync(NodePath.join(root, "sections", "body.tex"));
    let swapped = false;
    // Simulate an attacker replacing the leaf file with an external symlink immediately after realpathSync.
    const racingFs = {
      ...baseFs,
      realpathSync(filePath: string) {
        const resolved = baseFs.realpathSync(filePath);
        if (!swapped && resolved === bodyPath) {
          swapped = true;
          NodeFS.rmSync(bodyPath);
          NodeFS.symlinkSync(secretFile, bodyPath);
        }
        return resolved;
      },
    };

    const library = new Library(dir, {
      pdfTextExtractor: {
        extract: async () => {
          throw new Error("unused");
        },
      },
      findZotero: () => null,
      clock,
    });
    const checker = new ReferenceChecker(null, { clock });
    const references = new PaperReferences({
      projectReader: {
        resolveMainDocument: () => "main.tex",
        resolveStateDir: () => stateDir,
        buildOutline: buildTestOutline,
      },
      checker,
      library,
      clock,
      fs: racingFs,
    });
    try {
      const report = await references.libraryReport(root, { online: false, zotero: false });
      expect(swapped).toBe(true);
      expect(baseFs.readNoFollowSync(bodyPath)).toBeNull();
      expect(report.missing.map((cite) => cite.key)).not.toContain("leakedByRace");
    } finally {
      library.stop();
      NodeFS.rmSync(root, { recursive: true, force: true });
      NodeFS.rmSync(outside, { recursive: true, force: true });
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });
});
