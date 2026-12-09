import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { countProblems } from "@papilot/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  collectProblems,
  parseLatexLog,
  parseSynctexView,
  scrubLog,
  sortProblems,
} from "./problems.ts";
import { unwrapLog } from "./texLog.ts";

describe("@papilot/latex problems", () => {
  it("parses warnings, overfull boxes, citations, references, and ignores font/underfull noise", () => {
    const log = [
      "(./main.tex (./a.tex",
      "Overfull \\hbox (3.2pt too wide) in paragraph at lines 4--5",
      "\\OT1/cmr/m/n/10 an aside (which never closes",
      " []",
      "",
      "Underfull \\hbox (badness 10000) in paragraph at lines 7--7",
      "[]\\OT1/cmr/m/n/10 text)",
      "",
      "Package natbib Warning: Citation `smith (2020)' on page 2 undefined on input line",
      "(natbib)                9.",
      "",
      "LaTeX Warning: Reference `a' on page 2 undefined on input line 12.",
      ") (fig. 2) (./b.tex",
      "Overfull \\hbox (0.4pt too wide) in paragraph at lines 3--3",
      "[]",
      "",
      "LaTeX Font Warning: Font shape `OT1/cmr/bx/sc' undefined",
      "(Font)              using `OT1/cmr/bx/n' instead on input line 2.",
      "",
      "Package hyperref Warning: Token not allowed in a PDF string (Unicode):",
      "(hyperref)                removing `math shift' on input line 6.",
      "",
      "LaTeX Warning: There were undefined references.",
      "))",
    ].join("\n");

    const known = new Set(["./main.tex", "./a.tex", "./b.tex"]);
    const problems = parseLatexLog(log, (name) => known.has(name));
    expect(
      problems.map((p) => [
        p.kind,
        p.key ?? p.amount ?? null,
        p.input ?? null,
        p.line ?? null,
        p.end ?? null,
      ]),
    ).toEqual([
      ["overfull", 3.2, "./a.tex", 4, 5],
      ["citation", "smith (2020)", "./a.tex", 9, null],
      ["reference", "a", "./a.tex", 12, null],
      ["other", null, "./b.tex", 6, null],
    ]);
  });

  it("reports missing-file errors and counts severities cleanly", () => {
    const log = [
      "(./main.tex (./chapters/fig.tex",
      "",
      "./chapters/fig.tex:2: LaTeX Error: File `figures/missing-plot' not found.",
      "",
      "See the LaTeX manual or LaTeX Companion for explanation.",
      "l.2 \\includegraphics{figures/missing-plot}",
      "",
      "./chapters/fig.tex:2:  ==> Fatal error occurred, no output PDF file produced!",
    ].join("\n");

    const problems = parseLatexLog(log, (name) =>
      ["./main.tex", "./chapters/fig.tex"].includes(name),
    );
    expect(problems).toHaveLength(1);
    expect(problems[0]?.kind).toBe("missing-file");
    expect(problems[0]?.key).toBe("figures/missing-plot");
    expect(problems[0]?.line).toBe(2);
    expect(countProblems(problems)).toEqual({ errors: 1, warnings: 0, minor: 0 });
  });

  it("deduplicates repeated remarks and skips cleveref duplicate labels", () => {
    const log = [
      "(./main.tex",
      ...[1, 2, 3].map(
        (n) =>
          `pdfTeX warning (ext4): destination with the same identifier (name{equation.${n}}) has been already used, duplicate ignored`,
      ),
      "",
      "LaTeX Warning: Label `s:one' multiply defined.",
      "",
      "LaTeX Warning: Label `s:one@cref' multiply defined.",
      ")",
    ].join("\n");

    const problems = parseLatexLog(log, (name) => name === "./main.tex");
    expect(problems.map((p) => [p.kind, p.key ?? null, p.count ?? 1])).toEqual([
      ["other", null, 3],
      ["label", "s:one", 1],
    ]);
  });

  it("unwraps 79-byte TeX log lines, collects problems, scrubs paths, and sorts", () => {
    const wrapped = "A".repeat(79) + "\nB";
    expect(unwrapLog(wrapped)).toEqual(["A".repeat(79) + "B"]);

    const collected = collectProblems(
      "(./main.tex\n./main.tex:12: Undefined control sequence.\n)\n",
      { cwd: process.cwd(), root: process.cwd(), sourceDir: "" },
    );
    expect(collected).toHaveLength(1);
    expect(collected[0]?.severity).toBe("error");
    expect(collected[0]?.line).toBe(12);

    expect(
      scrubLog(
        "Error in /Users/alice/.papilot3/cache/builds/0123456789abcdef0123456789abcdef/src/main.tex",
        "/Users/alice/.papilot3/cache/builds/0123456789abcdef0123456789abcdef/src",
      ),
    ).toBe("Error in …/main.tex");

    const boxes = parseSynctexView(
      "SyncTeX result begin\nOutput:main.pdf\nPage:2\nx:100.5\ny:200.25\nh:72\nv:210\nW:300\nH:12\nSyncTeX result end\n",
    );
    expect(boxes).toEqual([{ page: 1, x: 100.5, y: 200.25, h: 72, v: 210, W: 300, H: 12 }]);

    const sorted = sortProblems([
      { kind: "overfull", severity: "minor", message: "minor", page: 0 },
      { kind: "error", severity: "error", message: "err", page: 2 },
      { kind: "reference", severity: "warning", message: "warn", page: 1 },
    ]);
    expect(sorted.map((p) => p.severity)).toEqual(["error", "warning", "minor"]);
  });

  it("does not double-prefix nested root paths like paper/main.tex when root is workspaceRoot", () => {
    const temp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "papilot-nested-prob-"));
    const paperDir = NodePath.join(temp, "paper");
    NodeFS.mkdirSync(paperDir, { recursive: true });
    try {
      NodeFS.writeFileSync(NodePath.join(paperDir, "main.tex"), "\\documentclass{article}\n");
      const log = "(./main.tex\n./main.tex:7: Undefined control sequence.\n)\n";
      const fromWorkspaceRoot = collectProblems(log, {
        cwd: paperDir,
        root: temp,
        sourceDir: "paper",
      });
      expect(fromWorkspaceRoot).toHaveLength(1);
      expect(fromWorkspaceRoot[0]?.file).toBe("paper/main.tex");

      // Legacy calling convention (root === cwd with sourceDir prefix) also produces single prefix.
      const fromDocRoot = collectProblems(log, {
        cwd: paperDir,
        root: paperDir,
        sourceDir: "paper",
      });
      expect(fromDocRoot).toHaveLength(1);
      expect(fromDocRoot[0]?.file).toBe("paper/main.tex");
    } finally {
      NodeFS.rmSync(temp, { recursive: true, force: true });
    }
  });
});
