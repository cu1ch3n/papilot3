import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeStream from "node:stream";

import { describe, expect, it, vi } from "vite-plus/test";

import {
  affectedTargets,
  auxiliaryDiagnostics,
  BuildCancelledError,
  buildDate,
  collectBuildDependencies,
  compileLatex,
  compilerDiagnostics,
  createBoundedTailBuffer,
  getTexDistributionRoots,
  includes,
  isProcessAlive,
  killProcessTree,
  latexmkArgs,
  readBoundedFile,
  safeJobName,
  safeMainArg,
  startProcessTreeTermination,
  validateCompileMainFile,
  validateLatexmkrcPath,
  warnings,
} from "./compiler.ts";
import { findLatexmkrc } from "./documents.ts";
import { whichExecutable } from "./installation.ts";
import { readPdfPageSizes } from "./pdfPages.ts";
import { progressReader, type RawBuildProgress } from "./progress.ts";
import {
  canonicalInside,
  loadSynctexWasmBytes,
  relativeInside,
  SYNCTEX_WASM_ASSET_NAME,
  SynctexIndex,
} from "./synctex.ts";

const hasLatexmk = Boolean(whichExecutable("latexmk") && whichExecutable("pdflatex"));

function minimalFdb(inputs: ReadonlyArray<string>): string {
  return [
    "# Fdb version 4",
    `["pdflatex"] 1 "./main.tex" "out/main.pdf" "main" 1 0`,
    ...inputs.map((entry) => `  "${entry}" 1700000000.25 10 abc ""`),
    "  (generated)",
    '  "out/main.pdf"',
    "  (rewritten before read)",
    "",
  ].join("\n");
}

describe("@papilot/latex compiler", () => {
  it("builds latexmk arguments with -no-shell-escape, -recorder, and unambiguous ./ main arg", () => {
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
      "./.latexmkrc",
      "-xelatex",
      "-outdir=build",
      "-jobname=paper",
      "-recorder",
      "-synctex=1",
      "-interaction=nonstopmode",
      "-no-shell-escape",
      "-halt-on-error",
      "-file-line-error",
      "./paper.tex",
    ]);

    // Leading-dash filenames cannot inject CLI flags.
    expect(safeMainArg("-shell-escape.tex")).toBe("./-shell-escape.tex");
    expect(safeJobName("-shell-escape.tex")).toBe("doc_shell-escape");
    expect(
      latexmkArgs({
        engine: "pdflatex",
        jobName: safeJobName("-shell-escape.tex"),
        outDir: "build",
        mainFile: "-shell-escape.tex",
      }).at(-1),
    ).toBe("./-shell-escape.tex");

    // Shell-escape is enabled only when explicitly requested.
    expect(
      latexmkArgs({
        engine: "pdflatex",
        jobName: "paper",
        outDir: "build",
        allowShellEscape: true,
        mainFile: "paper.tex",
      }),
    ).toContain("-shell-escape");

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

    // Item G: Unterminated lines in progressReader stay bounded in memory while still recognizing split page tokens.
    const hugeUpdates: RawBuildProgress[] = [];
    const boundedFeed = progressReader((progress) => hugeUpdates.push(progress), null, 256);
    boundedFeed(Buffer.from("Run number 1 of rule 'pdflatex'\n"));
    boundedFeed(Buffer.from("x".repeat(100_000) + "[1]" + "y".repeat(100_000) + "["));
    expect(boundedFeed.bufferedLength()).toBeLessThanOrEqual(256);
    boundedFeed(Buffer.from("2]" + "z".repeat(100_000)));
    expect(boundedFeed.bufferedLength()).toBeLessThanOrEqual(256);
    expect(hugeUpdates.at(-1)?.pages).toBe(2);
    boundedFeed(Buffer.from("\nOutput written on main.pdf (5 pages, 1024 bytes).\n"));
    expect(boundedFeed.bufferedLength()).toBe(0);
    expect(hugeUpdates.at(-1)?.total).toBe(5);
  });

  it("marks missing, dangling, and escaping workspace recorder paths as unresolvable while skipping outDir and external system files", async () => {
    const temp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "papilot-fls-deleted-"));
    const workspace = NodePath.join(temp, "workspace");
    const outDir = NodePath.join(temp, "out");
    const outside = NodePath.join(temp, "outside");
    NodeFS.mkdirSync(workspace, { recursive: true });
    NodeFS.mkdirSync(outDir, { recursive: true });
    NodeFS.mkdirSync(outside, { recursive: true });
    try {
      NodeFS.writeFileSync(NodePath.join(workspace, "main.tex"), "\\documentclass{article}\n");
      const externalSystemFile = NodePath.join(outside, "article.cls");
      NodeFS.writeFileSync(externalSystemFile, "\\ProvidesClass{article}\n");
      // Dangling symlink whose in-workspace target was deleted after TeX consumed it.
      NodeFS.symlinkSync(
        NodePath.join(workspace, "deleted-target.png"),
        NodePath.join(workspace, "dangling-link.png"),
      );
      const flsPath = NodePath.join(outDir, "main.fls");
      NodeFS.writeFileSync(
        flsPath,
        [
          `PWD ${workspace}`,
          "INPUT ./main.tex",
          "INPUT ./figures/deleted-plot.png",
          "INPUT ./..fig.png",
          "INPUT ./..dir/..chart.png",
          "INPUT ./dangling-link.png",
          "INPUT ../outside/deleted-external.png",
          `INPUT ${NodePath.join(outDir, "deleted.aux")}`,
          `INPUT ${externalSystemFile}`,
        ].join("\n") + "\n",
      );
      const collected = await collectBuildDependencies({
        flsPath,
        fdbPath: NodePath.join(outDir, "main.fdb_latexmk"),
        cwd: workspace,
        workspaceRoot: workspace,
        outDir,
        exemptRoots: [outside],
      });
      expect(collected.dependencies).toEqual(["main.tex"]);
      expect(collected.cacheable).toBe(false);
      expect(collected.unresolvable).toEqual([
        "../outside/deleted-external.png",
        "./..dir/..chart.png",
        "./..fig.png",
        "./dangling-link.png",
        "./figures/deleted-plot.png",
      ]);
    } finally {
      NodeFS.rmSync(temp, { recursive: true, force: true });
    }
  });

  it("refuses absolute or symlink-escaping latexmkrc and non-.tex root files, and blocks symlink escapes in relativeInside", () => {
    const temp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "papilot-sec-"));
    const workspace = NodePath.join(temp, "workspace");
    const outside = NodePath.join(temp, "outside");
    NodeFS.mkdirSync(workspace, { recursive: true });
    NodeFS.mkdirSync(outside, { recursive: true });

    try {
      const outsideRc = NodePath.join(outside, "evil.latexmkrc");
      const outsideSecret = NodePath.join(outside, "secret.tex");
      NodeFS.writeFileSync(outsideRc, "$pdf_mode = 1;\n");
      NodeFS.writeFileSync(outsideSecret, "\\section{Secret}\n");

      NodeFS.writeFileSync(NodePath.join(workspace, "main.tex"), "\\documentclass{article}\n");
      NodeFS.writeFileSync(NodePath.join(workspace, "notes.txt"), "not tex\n");
      NodeFS.writeFileSync(NodePath.join(workspace, ".latexmkrc"), "$pdf_mode = 1;\n");
      NodeFS.symlinkSync(outsideRc, NodePath.join(workspace, "escape.rc"));
      NodeFS.symlinkSync(outsideSecret, NodePath.join(workspace, "evil.tex"));

      // Canonical confinement blocks symlink escapes in relativeInside & canonicalInside.
      expect(relativeInside(workspace, NodePath.join(workspace, "evil.tex"))).toBeNull();
      expect(canonicalInside(workspace, NodePath.join(workspace, "evil.tex"))).toBeNull();
      expect(relativeInside(workspace, NodePath.join(workspace, "main.tex"))).toBe("main.tex");

      // latexmkrc refuses absolute paths and symlink escapes, accepts regular inside-workspace rc.
      expect(() => validateLatexmkrcPath(workspace, workspace, outsideRc)).toThrow();
      expect(() => validateLatexmkrcPath(workspace, workspace, "escape.rc")).toThrow();
      expect(validateLatexmkrcPath(workspace, workspace, ".latexmkrc").arg).toBe("./.latexmkrc");

      // Auto-detection ignores symlinked .latexmkrc pointing outside workspace.
      NodeFS.rmSync(NodePath.join(workspace, ".latexmkrc"));
      NodeFS.symlinkSync(outsideRc, NodePath.join(workspace, ".latexmkrc"));
      expect(findLatexmkrc(workspace, "")).toBeNull();

      // Main file validation requires a regular .tex file inside the workspace.
      expect(() => validateCompileMainFile(workspace, workspace, "notes.txt")).toThrow();
      expect(() => validateCompileMainFile(workspace, workspace, "evil.tex")).toThrow();
      expect(() =>
        validateCompileMainFile(workspace, workspace, NodePath.join(workspace, "main.tex")),
      ).toThrow();
      expect(validateCompileMainFile(workspace, workspace, "main.tex").arg).toBe("./main.tex");
    } finally {
      NodeFS.rmSync(temp, { recursive: true, force: true });
    }
  });

  it("uses taskkill /T /F on Windows and kills real parent+child process trees", async () => {
    const spawned: Array<{ readonly command: string; readonly args: ReadonlyArray<string> }> = [];
    killProcessTree(4242, "SIGTERM", {
      platform: "win32",
      spawn: (command, args) => {
        spawned.push({ command, args });
        return { unref() {}, on() {} };
      },
      kill: () => {},
    });
    expect(spawned).toEqual([{ command: "taskkill", args: ["/PID", "4242", "/T", "/F"] }]);

    const posixKills: Array<{ readonly pid: number; readonly sig: unknown }> = [];
    killProcessTree(4242, "SIGTERM", {
      platform: "linux",
      kill: (pid, sig) => {
        posixKills.push({ pid, sig });
      },
    });
    expect(posixKills).toEqual([{ pid: -4242, sig: "SIGTERM" }]);

    // Real process-tree test (runs on both POSIX and Windows CI): grandchild holds stdout open until killed.
    const parentScript = [
      'const cp = require("node:child_process");',
      'const child = cp.spawn(process.execPath, ["-e", "process.stdout.write(\'READY\\\\n\'); setInterval(() => {}, 60000);"], { stdio: ["ignore", "inherit", "ignore"] });',
      "setInterval(() => {}, 60000);",
    ].join(" ");
    const parent = NodeChildProcess.spawn(process.execPath, ["-e", parentScript], {
      // oxlint-disable-next-line t3code/no-global-process-runtime -- Cross-platform process-tree cancellation test.
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    });

    await new Promise<void>((resolve, reject) => {
      let buf = "";
      parent.stdout.on("data", (chunk: Buffer) => {
        buf += chunk.toString("utf8");
        if (buf.includes("READY")) resolve();
      });
      parent.once("error", reject);
      parent.once("exit", () => reject(new Error("Parent exited before grandchild became ready.")));
    });

    const exited = new Promise<void>((resolve) => parent.once("exit", () => resolve()));
    const pipeClosed = new Promise<void>((resolve) => parent.stdout.once("close", () => resolve()));
    killProcessTree(parent.pid!, "SIGTERM");
    await Promise.all([exited, pipeClosed]);
  });

  it("loads synctex.wasm via node:sea getRawAsset in SEA builds and bounds transcript/log buffering", async () => {
    const fakeWasm = new Uint8Array([0x00, 0x61, 0x73, 0x6d]);
    const requestedKeys: string[] = [];
    const fromSea = loadSynctexWasmBytes({
      isSea: () => true,
      getRawAsset: (key) => {
        requestedKeys.push(key);
        return fakeWasm.buffer;
      },
      readFileSync: () => {
        throw new Error("Should not read sibling file from disk in SEA mode");
      },
    });
    expect(requestedKeys).toEqual([SYNCTEX_WASM_ASSET_NAME]);
    expect([...fromSea]).toEqual([0x00, 0x61, 0x73, 0x6d]);

    const tail = createBoundedTailBuffer(16);
    tail.push(Buffer.from("0123456789"));
    tail.push(Buffer.from("ABCDEFGHIJ"));
    expect(tail.isTruncated()).toBe(true);
    expect(tail.byteLength()).toBe(16);
    expect(tail.toString("utf8")).toBe("[output truncated to last 16 bytes]\n456789ABCDEFGHIJ");

    const temp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "papilot-bounded-"));
    try {
      const logPath = NodePath.join(temp, "big.log");
      NodeFS.writeFileSync(logPath, "A".repeat(100) + "TAIL1234", "latin1");
      const bounded = await readBoundedFile(logPath, 16);
      expect(bounded.truncated).toBe(true);
      expect(bounded.buffer.byteLength).toBe(16);
      expect(bounded.buffer.toString("latin1")).toBe("AAAAAAAATAIL1234");
    } finally {
      NodeFS.rmSync(temp, { recursive: true, force: true });
    }
  });

  it.skipIf(!hasLatexmk)(
    "compiles a disposable LaTeX fixture (including a leading-dash filename) with latexmk, reads PDF page sizes, records .fls dependencies, and queries SyncTeX",
    async () => {
      const temp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "papilot-compile-"));
      try {
        const mainPath = NodePath.join(temp, "-paper.tex");
        NodeFS.writeFileSync(
          NodePath.join(temp, "macros.tex"),
          "\\newcommand{\\greeting}{Hello from Papilot compilation test.}\n",
        );
        NodeFS.writeFileSync(
          mainPath,
          [
            "\\documentclass{article}",
            "\\input{macros}",
            "\\begin{document}",
            "\\section{Introduction}",
            "\\greeting",
            "\\end{document}",
            "",
          ].join("\n"),
        );
        const outDir = NodePath.join(temp, "out");
        const result = await compileLatex({
          cwd: temp,
          workspaceRoot: temp,
          mainFile: "-paper.tex",
          outDir,
          engine: "pdflatex",
        });

        expect(NodeFS.existsSync(result.pdfPath)).toBe(true);
        expect(result.jobName).toBe("doc_paper");
        expect(result.synctexPath).not.toBeNull();
        expect(result.errors).toEqual([]);
        expect(result.dependencies).toContain("-paper.tex");
        expect(result.dependencies).toContain("macros.tex");

        const sizes = readPdfPageSizes(result.pdfPath);
        expect(sizes).toHaveLength(1);
        expect(sizes[0]![0]).toBeGreaterThan(500);
        expect(sizes[0]![1]).toBeGreaterThan(700);

        const synctex = new SynctexIndex(result.pdfPath, { root: temp, cwd: temp });
        try {
          const boxes = synctex.view(mainPath, 5);
          expect(boxes.length).toBeGreaterThan(0);
          const first = boxes[0]!;
          expect(first[0]).toBe(1);

          const hits = synctex.edit(1, first[3] + 10, first[4] - 4);
          expect(hits.length).toBeGreaterThan(0);
          expect(hits[0]?.line).toBe(5);
        } finally {
          synctex.close();
        }
      } finally {
        NodeFS.rmSync(temp, { recursive: true, force: true });
      }
    },
  );

  it("records raw symlink paths alongside OS realpaths in collectBuildDependencies so retargets invalidate cache", async () => {
    const temp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "papilot-symlink-leaf-"));
    try {
      const outDir = NodePath.join(temp, "out");
      NodeFS.mkdirSync(outDir, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(temp, "main.tex"), "\\documentclass{article}\n");
      NodeFS.writeFileSync(NodePath.join(temp, "target1.png"), "IMG-1");
      NodeFS.symlinkSync(NodePath.join(temp, "target1.png"), NodePath.join(temp, "linked-fig.png"));
      NodeFS.writeFileSync(
        NodePath.join(outDir, "main.fls"),
        [`PWD ${temp}`, "INPUT ./main.tex", "INPUT ./linked-fig.png", ""].join("\n"),
      );
      NodeFS.writeFileSync(
        NodePath.join(outDir, "main.fdb_latexmk"),
        minimalFdb(["./main.tex", "./linked-fig.png"]),
      );

      const collected = await collectBuildDependencies({
        flsPath: NodePath.join(outDir, "main.fls"),
        fdbPath: NodePath.join(outDir, "main.fdb_latexmk"),
        cwd: temp,
        workspaceRoot: temp,
        outDir,
      });
      expect(collected.cacheable).toBe(true);
      expect(collected.dependencies).toEqual(["main.tex", "target1.png"]);
      expect(collected.recordedInputs).toContainEqual({
        rawPath: "./linked-fig.png",
        realPath: NodeFS.realpathSync(NodePath.join(temp, "target1.png")),
        relative: "target1.png",
      });
    } finally {
      NodeFS.rmSync(temp, { recursive: true, force: true });
    }
  });

  it("retains dependencies and workspace containment across mixed-case paths on case-insensitive filesystems", async () => {
    const temp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "papilot-case-path-"));
    try {
      const paperDir = NodePath.join(temp, "Paper");
      const outDir = NodePath.join(temp, "out");
      NodeFS.mkdirSync(paperDir, { recursive: true });
      NodeFS.mkdirSync(outDir, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(paperDir, "main.tex"), "\\documentclass{article}\n");
      NodeFS.writeFileSync(NodePath.join(paperDir, "a.png"), "PNG-BYTES");

      const lowerPaperDir = NodePath.join(temp, "paper");
      const isCaseInsensitiveFs = NodeFS.existsSync(NodePath.join(lowerPaperDir, "a.png"));
      if (!isCaseInsensitiveFs) {
        return;
      }

      const mixedCasePng = NodePath.join(lowerPaperDir, "a.png");
      expect(canonicalInside(paperDir, mixedCasePng)?.relative).toBe("a.png");
      expect(relativeInside(paperDir, mixedCasePng)).toBe("a.png");

      NodeFS.writeFileSync(
        NodePath.join(outDir, "main.fls"),
        [`PWD ${paperDir}`, "INPUT ./main.tex", `INPUT ${mixedCasePng}`, ""].join("\n"),
      );
      NodeFS.writeFileSync(
        NodePath.join(outDir, "main.fdb_latexmk"),
        minimalFdb(["./main.tex", mixedCasePng]),
      );
      const collected = await collectBuildDependencies({
        flsPath: NodePath.join(outDir, "main.fls"),
        fdbPath: NodePath.join(outDir, "main.fdb_latexmk"),
        cwd: paperDir,
        workspaceRoot: paperDir,
        outDir,
      });
      expect(collected.cacheable).toBe(true);
      expect(collected.dependencies).toContain("a.png");
    } finally {
      NodeFS.rmSync(temp, { recursive: true, force: true });
    }
  });

  it.skipIf(!whichExecutable("latexmk"))(
    "resolves symlink/.. inputs through OS realpath matching TeX in a real latexmk compile",
    async () => {
      const temp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "papilot-symlink-dotdot-"));
      const outDir = NodePath.join(temp, "out");
      try {
        NodeFS.mkdirSync(NodePath.join(temp, "b", "deep"), { recursive: true });
        NodeFS.writeFileSync(NodePath.join(temp, "x.tex"), "From root X.\n");
        NodeFS.writeFileSync(NodePath.join(temp, "b", "x.tex"), "From B X.\n");
        NodeFS.symlinkSync(NodePath.join(temp, "b", "deep"), NodePath.join(temp, "alias"));
        NodeFS.writeFileSync(
          NodePath.join(temp, "main.tex"),
          [
            "\\documentclass{article}",
            "\\begin{document}",
            "\\input{alias/../x}",
            "\\end{document}",
            "",
          ].join("\n"),
        );

        const result = await compileLatex({
          cwd: temp,
          workspaceRoot: temp,
          mainFile: "main.tex",
          outDir,
          engine: "pdflatex",
          compiler: "latexmk",
        });

        expect(result.dependencies).toContain("b/x.tex");
        expect(result.dependencies).not.toContain("x.tex");
        expect(result.unresolvableDependencies).toEqual([]);
        expect(
          result.recordedInputs?.some(
            (entry) => entry.rawPath.includes("alias/../x") && entry.relative === "b/x.tex",
          ),
        ).toBe(true);
      } finally {
        NodeFS.rmSync(temp, { recursive: true, force: true });
      }
    },
  );

  it("fails closed on in-workspace symlinks pointing to existing external files", async () => {
    const temp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "papilot-ext-link-"));
    const workspace = NodePath.join(temp, "workspace");
    const outDir = NodePath.join(temp, "out");
    const outside = NodePath.join(temp, "outside");
    NodeFS.mkdirSync(workspace, { recursive: true });
    NodeFS.mkdirSync(outDir, { recursive: true });
    NodeFS.mkdirSync(outside, { recursive: true });
    try {
      const externalFile = NodePath.join(outside, "external.png");
      NodeFS.writeFileSync(externalFile, "OUTSIDE-PNG-BYTES");
      NodeFS.writeFileSync(NodePath.join(workspace, "main.tex"), "\\documentclass{article}\n");
      NodeFS.symlinkSync(externalFile, NodePath.join(workspace, "ext.png"));

      NodeFS.writeFileSync(
        NodePath.join(outDir, "main.fls"),
        [`PWD ${workspace}`, "INPUT ./main.tex", "INPUT ./ext.png", ""].join("\n"),
      );

      const collected = await collectBuildDependencies({
        flsPath: NodePath.join(outDir, "main.fls"),
        fdbPath: NodePath.join(outDir, "main.fdb_latexmk"),
        cwd: workspace,
        workspaceRoot: workspace,
        outDir,
      });

      expect(collected.cacheable).toBe(false);
      expect(collected.unresolvable).toContain("./ext.png");
    } finally {
      NodeFS.rmSync(temp, { recursive: true, force: true });
    }
  });

  it("uses zero synchronous filesystem APIs in collectBuildDependencies", async () => {
    const temp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "papilot-nosync-collect-"));
    try {
      const outDir = NodePath.join(temp, "out");
      const figsV1 = NodePath.join(temp, "figs-v1");
      NodeFS.mkdirSync(outDir, { recursive: true });
      NodeFS.mkdirSync(figsV1, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(temp, "main.tex"), "\\documentclass{article}\n");
      NodeFS.writeFileSync(NodePath.join(figsV1, "fig.png"), "IMG-V1");
      NodeFS.symlinkSync(figsV1, NodePath.join(temp, "figs"));

      const repeatedLines = Array.from({ length: 1_000 }, () => "INPUT ./figs/fig.png");
      NodeFS.writeFileSync(
        NodePath.join(outDir, "main.fls"),
        [`PWD ${temp}`, "INPUT ./main.tex", ...repeatedLines, ""].join("\n"),
      );
      NodeFS.writeFileSync(
        NodePath.join(outDir, "main.fdb_latexmk"),
        minimalFdb(["./main.tex", "./figs/fig.png"]),
      );

      const cjsFs = NodeModule.createRequire(import.meta.url)("node:fs") as typeof NodeFS;
      const syncCalls: string[] = [];
      const syncStubs = [
        vi.spyOn(cjsFs, "statSync").mockImplementation(() => {
          syncCalls.push("statSync");
          throw new Error("statSync forbidden in collectBuildDependencies");
        }),
        vi.spyOn(cjsFs, "lstatSync").mockImplementation(() => {
          syncCalls.push("lstatSync");
          throw new Error("lstatSync forbidden in collectBuildDependencies");
        }),
        vi.spyOn(cjsFs, "realpathSync").mockImplementation(() => {
          syncCalls.push("realpathSync");
          throw new Error("realpathSync forbidden in collectBuildDependencies");
        }),
        vi.spyOn(cjsFs, "readdirSync").mockImplementation(() => {
          syncCalls.push("readdirSync");
          throw new Error("readdirSync forbidden in collectBuildDependencies");
        }),
        vi.spyOn(cjsFs, "readFileSync").mockImplementation(() => {
          syncCalls.push("readFileSync");
          throw new Error("readFileSync forbidden in collectBuildDependencies");
        }),
        vi.spyOn(cjsFs, "existsSync").mockImplementation(() => {
          syncCalls.push("existsSync");
          throw new Error("existsSync forbidden in collectBuildDependencies");
        }),
      ];
      NodeModule.syncBuiltinESMExports();

      let collected: Awaited<ReturnType<typeof collectBuildDependencies>>;
      try {
        collected = await collectBuildDependencies({
          flsPath: NodePath.join(outDir, "main.fls"),
          fdbPath: NodePath.join(outDir, "main.fdb_latexmk"),
          cwd: temp,
          workspaceRoot: temp,
          outDir,
        });
      } finally {
        for (const spy of syncStubs) spy.mockRestore();
        NodeModule.syncBuiltinESMExports();
      }

      expect(syncCalls).toEqual([]);
      expect(collected.cacheable).toBe(true);
      expect(collected.dependencies).toEqual(["figs-v1/fig.png", "main.tex"]);
      expect(collected.recordedInputs).toContainEqual({
        rawPath: "./figs/fig.png",
        realPath: NodeFS.realpathSync(NodePath.join(figsV1, "fig.png")),
        relative: "figs-v1/fig.png",
      });
    } finally {
      NodeFS.rmSync(temp, { recursive: true, force: true });
    }
  });

  // oxlint-disable-next-line t3code/no-global-process-runtime -- POSIX process-group SIGKILL escalation test.
  it.skipIf(process.platform === "win32")(
    "escalates POSIX cancellation to SIGKILL for an un-reaped leader and its group",
    async () => {
      const temp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "papilot-kill-tree-"));
      const prevPath = process.env.PATH;
      let descendantPid: number | null = null;
      try {
        const binDir = NodePath.join(temp, "bin");
        const paperDir = NodePath.join(temp, "paper");
        const outDir = NodePath.join(temp, "out");
        NodeFS.mkdirSync(binDir, { recursive: true });
        NodeFS.mkdirSync(paperDir, { recursive: true });
        NodeFS.mkdirSync(outDir, { recursive: true });
        NodeFS.writeFileSync(NodePath.join(paperDir, "main.tex"), "\\documentclass{article}\n");

        const pidFile = NodePath.join(temp, "descendant.pid");
        const shimPath = NodePath.join(binDir, "latexmk");
        NodeFS.writeFileSync(
          shimPath,
          [
            `#!${process.execPath}`,
            'const cp = require("node:child_process");',
            'const fs = require("node:fs");',
            `const pidFile = ${JSON.stringify(pidFile)};`,
            'const descScript = "process.on(\\"SIGTERM\\", () => {}); require(\\"node:fs\\").writeFileSync(" + JSON.stringify(pidFile) + ", String(process.pid)); setInterval(() => {}, 10000);";',
            'const child = cp.spawn(process.execPath, ["-e", descScript], { stdio: "ignore" });',
            "child.unref();",
            'process.on("SIGTERM", () => {});',
            "const timer = setInterval(() => {",
            "  if (fs.existsSync(pidFile)) {",
            "    clearInterval(timer);",
            "    process.stdout.write(\"Run number 1 of rule 'pdflatex'\\n[1]\\n\");",
            "  }",
            "}, 10);",
            "setInterval(() => {}, 10000);",
            "",
          ].join("\n"),
          { mode: 0o755 },
        );

        process.env.PATH = `${binDir}${NodePath.delimiter}${prevPath ?? ""}`;
        const controller = new AbortController();

        await expect(
          compileLatex({
            cwd: paperDir,
            workspaceRoot: paperDir,
            mainFile: "main.tex",
            outDir,
            engine: "pdflatex",
            compiler: "latexmk",
            signal: controller.signal,
            killGraceMs: 120,
            onProgress: (progress) => {
              if (progress.pages >= 1 && !controller.signal.aborted) {
                controller.abort();
              }
            },
          }),
        ).rejects.toBeInstanceOf(BuildCancelledError);

        descendantPid = Number(NodeFS.readFileSync(pidFile, "utf8").trim());
        expect(Number.isInteger(descendantPid) && descendantPid > 0).toBe(true);

        let stillAlive = false;
        try {
          process.kill(descendantPid, 0);
          stillAlive = true;
        } catch (error) {
          expect((error as NodeJS.ErrnoException).code).toBe("ESRCH");
        }
        expect(stillAlive).toBe(false);
      } finally {
        process.env.PATH = prevPath;
        if (descendantPid !== null && descendantPid > 0) {
          try {
            process.kill(descendantPid, "SIGKILL");
          } catch {
            // Already dead.
          }
        }
        NodeFS.rmSync(temp, { recursive: true, force: true });
      }
    },
  );

  it("never sends any POSIX signal after reap outside cancellation or once the group exits cleanly", async () => {
    vi.useFakeTimers();
    try {
      let groupAlive = true;
      const signalsAfterStart: Array<{ readonly pid: number; readonly sig: unknown }> = [];
      const term = startProcessTreeTermination(4242, 100, {
        platform: "linux",
        kill: (pid, sig) => {
          if (sig === 0) {
            if (!groupAlive) {
              const err = new Error("ESRCH") as NodeJS.ErrnoException;
              err.code = "ESRCH";
              throw err;
            }
            return true;
          }
          signalsAfterStart.push({ pid, sig });
          return true;
        },
      });
      expect(signalsAfterStart).toEqual([{ pid: -4242, sig: "SIGTERM" }]);

      // Leader and group exit cleanly on SIGTERM before graceMs: zero SIGKILL may be sent.
      groupAlive = false;
      term.markReaped();
      const result = await term.settled;
      expect(result).toEqual({ status: "terminated" });

      await vi.advanceTimersByTimeAsync(500);
      expect(signalsAfterStart).toEqual([{ pid: -4242, sig: "SIGTERM" }]);

      // Starting termination for an already-reaped leader (outside cancellation) sends ZERO signals.
      const alreadyReapedSignals: Array<{ readonly pid: number; readonly sig: unknown }> = [];
      const alreadyReapedTerm = startProcessTreeTermination(4243, 100, {
        platform: "darwin",
        isAlreadyReaped: () => true,
        kill: (pid, sig) => {
          alreadyReapedSignals.push({ pid, sig });
          return true;
        },
      });
      expect(await alreadyReapedTerm.settled).toEqual({ status: "terminated" });
      await vi.advanceTimersByTimeAsync(500);
      expect(alreadyReapedSignals).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  // oxlint-disable-next-line t3code/no-global-process-runtime -- POSIX descendant-survival cancellation test.
  it.skipIf(process.platform === "win32")(
    "kills a SIGTERM-ignoring POSIX descendant during active cancellation even after the leader exits on SIGTERM",
    async () => {
      const temp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "papilot-kill-desc-"));
      const prevPath = process.env.PATH;
      let descendantPid: number | null = null;
      try {
        const binDir = NodePath.join(temp, "bin");
        const paperDir = NodePath.join(temp, "paper");
        const outDir = NodePath.join(temp, "out");
        NodeFS.mkdirSync(binDir, { recursive: true });
        NodeFS.mkdirSync(paperDir, { recursive: true });
        NodeFS.mkdirSync(outDir, { recursive: true });
        NodeFS.writeFileSync(NodePath.join(paperDir, "main.tex"), "\\documentclass{article}\n");

        const pidFile = NodePath.join(temp, "descendant.pid");
        const shimPath = NodePath.join(binDir, "latexmk");
        NodeFS.writeFileSync(
          shimPath,
          [
            `#!${process.execPath}`,
            'const cp = require("node:child_process");',
            'const fs = require("node:fs");',
            `const pidFile = ${JSON.stringify(pidFile)};`,
            'const descScript = "process.on(\\"SIGTERM\\", () => {}); require(\\"node:fs\\").writeFileSync(" + JSON.stringify(pidFile) + ", String(process.pid)); setInterval(() => {}, 10000);";',
            'const child = cp.spawn(process.execPath, ["-e", descScript], { stdio: "ignore" });',
            "child.unref();",
            'process.on("SIGTERM", () => { process.exit(0); });',
            "const timer = setInterval(() => {",
            "  if (fs.existsSync(pidFile)) {",
            "    clearInterval(timer);",
            "    process.stdout.write(\"Run number 1 of rule 'pdflatex'\\n[1]\\n\");",
            "  }",
            "}, 10);",
            "setInterval(() => {}, 10000);",
            "",
          ].join("\n"),
          { mode: 0o755 },
        );

        process.env.PATH = `${binDir}${NodePath.delimiter}${prevPath ?? ""}`;
        const controller = new AbortController();

        await expect(
          compileLatex({
            cwd: paperDir,
            workspaceRoot: paperDir,
            mainFile: "main.tex",
            outDir,
            engine: "pdflatex",
            compiler: "latexmk",
            signal: controller.signal,
            killGraceMs: 120,
            onProgress: (progress) => {
              if (progress.pages >= 1 && !controller.signal.aborted) {
                controller.abort();
              }
            },
          }),
        ).rejects.toBeInstanceOf(BuildCancelledError);

        descendantPid = Number(NodeFS.readFileSync(pidFile, "utf8").trim());
        expect(Number.isInteger(descendantPid) && descendantPid > 0).toBe(true);

        let stillAlive = false;
        try {
          process.kill(descendantPid, 0);
          stillAlive = true;
        } catch (error) {
          expect((error as NodeJS.ErrnoException).code).toBe("ESRCH");
        }
        expect(stillAlive).toBe(false);
      } finally {
        process.env.PATH = prevPath;
        if (descendantPid !== null && descendantPid > 0) {
          try {
            process.kill(descendantPid, "SIGKILL");
          } catch {
            // Already dead.
          }
        }
        NodeFS.rmSync(temp, { recursive: true, force: true });
      }
    },
  );

  it("tracks non-distribution absolute external inputs while exempting TEXMFDIST roots", async () => {
    const temp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "papilot-ext-abs-"));
    const workspace = NodePath.join(temp, "workspace");
    const outDir = NodePath.join(temp, "out");
    const sharedDir = NodePath.join(temp, "shared");
    const distDir = NodePath.join(temp, "texmf-dist");
    NodeFS.mkdirSync(workspace, { recursive: true });
    NodeFS.mkdirSync(outDir, { recursive: true });
    NodeFS.mkdirSync(sharedDir, { recursive: true });
    NodeFS.mkdirSync(distDir, { recursive: true });
    try {
      NodeFS.writeFileSync(NodePath.join(workspace, "main.tex"), "\\documentclass{article}\n");
      const sharedTex = NodePath.join(sharedDir, "shared.tex");
      const distCls = NodePath.join(distDir, "article.cls");
      NodeFS.writeFileSync(sharedTex, "Shared v1.\n");
      NodeFS.writeFileSync(distCls, "\\ProvidesClass{article}\n");

      const flsPath = NodePath.join(outDir, "main.fls");
      NodeFS.writeFileSync(
        flsPath,
        [`PWD ${workspace}`, "INPUT ./main.tex", `INPUT ${sharedTex}`, `INPUT ${distCls}`, ""].join(
          "\n",
        ),
      );
      NodeFS.writeFileSync(
        NodePath.join(outDir, "main.fdb_latexmk"),
        minimalFdb(["./main.tex", sharedTex, distCls]),
      );

      const collected = await collectBuildDependencies({
        flsPath,
        fdbPath: NodePath.join(outDir, "main.fdb_latexmk"),
        cwd: workspace,
        workspaceRoot: workspace,
        outDir,
        exemptRoots: [distDir],
      });

      const realSharedTex = NodeFS.realpathSync(sharedTex);
      expect(collected.cacheable).toBe(true);
      expect(collected.dependencies).toContain(realSharedTex);
      expect(collected.dependencies).not.toContain(NodeFS.realpathSync(distCls));
      expect(collected.recordedInputs.some((entry) => entry.realPath === realSharedTex)).toBe(true);
    } finally {
      NodeFS.rmSync(temp, { recursive: true, force: true });
    }
  });

  it("marks missing recorder files as not cacheable and treats Windows drive-relative paths as unresolvable", async () => {
    const temp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "papilot-rec-drive-"));
    const workspace = NodePath.join(temp, "workspace");
    const outDir = NodePath.join(temp, "out");
    const outside = NodePath.join(temp, "outside");
    NodeFS.mkdirSync(workspace, { recursive: true });
    NodeFS.mkdirSync(outDir, { recursive: true });
    NodeFS.mkdirSync(outside, { recursive: true });
    try {
      NodeFS.writeFileSync(NodePath.join(workspace, "main.tex"), "\\documentclass{article}\n");
      const outsideLocal = NodePath.join(outside, "local.sty");
      NodeFS.writeFileSync(outsideLocal, "% sty\n");

      // 1. Missing both .fls and .fdb_latexmk MUST yield cacheable: false.
      const missingRec = await collectBuildDependencies({
        flsPath: NodePath.join(outDir, "missing.fls"),
        fdbPath: NodePath.join(outDir, "missing.fdb_latexmk"),
        cwd: workspace,
        workspaceRoot: workspace,
        outDir,
        exemptRoots: [],
      });
      expect(missingRec.cacheable).toBe(false);

      // 2. Drive-relative path `C:local.sty` MUST be classified as unresolvable (not cacheable)
      // even if realpath resolves it to an existing file outside workspace.
      const flsPath = NodePath.join(outDir, "main.fls");
      NodeFS.writeFileSync(
        flsPath,
        [`PWD ${workspace}`, "INPUT ./main.tex", "INPUT C:local.sty", ""].join("\n"),
      );
      const cjsFs = NodeModule.createRequire(import.meta.url)("node:fs") as typeof NodeFS;
      const origRealpath = cjsFs.promises.realpath.bind(cjsFs.promises);
      const realpathSpy = vi.spyOn(cjsFs.promises, "realpath").mockImplementation((async (
        p: NodeFS.PathLike,
        ...rest: unknown[]
      ) => {
        if (String(p).includes("C:local.sty")) {
          return origRealpath(outsideLocal);
        }
        return (origRealpath as (...args: unknown[]) => Promise<string>)(p, ...rest);
      }) as typeof cjsFs.promises.realpath);
      NodeModule.syncBuiltinESMExports();
      let driveRel: Awaited<ReturnType<typeof collectBuildDependencies>>;
      try {
        driveRel = await collectBuildDependencies({
          flsPath,
          fdbPath: NodePath.join(outDir, "main.fdb_latexmk"),
          cwd: workspace,
          workspaceRoot: workspace,
          outDir,
          exemptRoots: [],
        });
      } finally {
        realpathSpy.mockRestore();
        NodeModule.syncBuiltinESMExports();
      }
      expect(driveRel.cacheable).toBe(false);
      expect(driveRel.unresolvable).toContain("C:local.sty");
    } finally {
      NodeFS.rmSync(temp, { recursive: true, force: true });
    }
  });

  it("races failed Windows termination against child close so compileLatex settles instead of hanging", async () => {
    const temp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "papilot-win-race-"));
    const paperDir = NodePath.join(temp, "paper");
    const outDir = NodePath.join(temp, "out");
    NodeFS.mkdirSync(paperDir, { recursive: true });
    NodeFS.mkdirSync(outDir, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(paperDir, "main.tex"), "\\documentclass{article}\n");

    const cjsCp = NodeModule.createRequire(import.meta.url)(
      "node:child_process",
    ) as typeof NodeChildProcess;
    const fakeChild = Object.assign(new NodeEvents.EventEmitter(), {
      pid: 55555,
      stdout: new NodeStream.PassThrough(),
      stderr: new NodeStream.PassThrough(),
      kill: () => true,
      unref: () => {},
    });
    const fakeHungKiller = Object.assign(new NodeEvents.EventEmitter(), {
      kill: () => true,
      unref: () => {},
    });

    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"],
    });
    const platformSpy = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
    const spawnSpy = vi.spyOn(cjsCp, "spawn").mockImplementation(((cmd: string) => {
      if (cmd === "taskkill") return fakeHungKiller;
      return fakeChild;
    }) as typeof cjsCp.spawn);
    NodeModule.syncBuiltinESMExports();

    try {
      const controller = new AbortController();
      const compilePromise = compileLatex({
        cwd: paperDir,
        workspaceRoot: paperDir,
        mainFile: "main.tex",
        outDir,
        engine: "pdflatex",
        compiler: "latexmk",
        signal: controller.signal,
        killGraceMs: 60,
      });

      // Let async mkdir + stat finish so spawn is invoked before aborting.
      await vi.waitFor(() => {
        expect(spawnSpy).toHaveBeenCalledTimes(1);
      });

      let settledError: unknown = null;
      const tracked = compilePromise.catch((err) => {
        settledError = err;
      });

      controller.abort();
      // Advance past the single 60ms deadline; fakeChild NEVER emits "close".
      await vi.advanceTimersByTimeAsync(100);
      await Promise.resolve();
      await Promise.resolve();

      expect(settledError).toBeInstanceOf(Error);
      expect((settledError as Error).message).toMatch(/may still be running/i);
      await tracked;
    } finally {
      spawnSpy.mockRestore();
      killSpy.mockRestore();
      platformSpy.mockRestore();
      NodeModule.syncBuiltinESMExports();
      vi.useRealTimers();
      NodeFS.rmSync(temp, { recursive: true, force: true });
    }
  });

  it("enforces a single overall Windows deadline, bounds hung taskkill, never settles before taskkill exits, and reports failure when PID remains alive", async () => {
    vi.useFakeTimers();
    try {
      // Case 1: Hung taskkill that never exits while PID stays alive -> kills helper, reports failure at single deadline, no leader-only fallback kill.
      const fallbackKills: Array<{ readonly pid: number; readonly sig: unknown }> = [];
      let helperKilled = false;
      let hungSettled = false;

      const hungTerm = startProcessTreeTermination(8888, 100, {
        platform: "win32",
        taskkillTimeoutMs: 60,
        spawn: () => ({
          unref() {},
          kill() {
            helperKilled = true;
            return true;
          },
          once() {},
          on() {},
        }),
        kill: (pid, sig) => {
          if (sig !== 0) {
            fallbackKills.push({ pid, sig });
          }
          return true;
        },
      });
      const hungPromise = hungTerm.settled.then((res) => {
        hungSettled = true;
        return res;
      });

      // markReaped before taskkill finishes must NOT settle early.
      hungTerm.markReaped();
      await vi.advanceTimersByTimeAsync(59);
      expect(helperKilled).toBe(false);
      expect(hungSettled).toBe(false);

      // Helper timeout kills hung taskkill at 60ms, but overall deadline is 100ms.
      await vi.advanceTimersByTimeAsync(1);
      expect(helperKilled).toBe(true);
      expect(hungSettled).toBe(false);

      // Single overall deadline fires at 100ms total and reports failure because PID is still alive.
      await vi.advanceTimersByTimeAsync(40);
      const hungResult = await hungPromise;
      expect(hungResult.status).toBe("failed");
      if (hungResult.status === "failed") {
        expect(hungResult.message).toMatch(/may still be running/i);
      }
      expect(fallbackKills).toEqual([]);

      // Case 2: Single overall deadline starts at termination start, NOT after killer close event.
      const closeListeners: Array<(...args: unknown[]) => void> = [];
      let delayedSettled = false;
      const delayedTerm = startProcessTreeTermination(8889, 100, {
        platform: "win32",
        spawn: () => ({
          unref() {},
          kill() {
            return true;
          },
          once(event, listener) {
            if (event === "close") closeListeners.push(listener);
          },
          on(event, listener) {
            if (event === "close") closeListeners.push(listener);
          },
        }),
        kill: () => true,
      });
      const delayedPromise = delayedTerm.settled.then((res) => {
        delayedSettled = true;
        return res;
      });

      await vi.advanceTimersByTimeAsync(70);
      for (const fn of closeListeners) fn(0);
      await vi.advanceTimersByTimeAsync(29);
      expect(delayedSettled).toBe(false);

      // Only 30ms remain from the original 100ms deadline (total 100ms, NOT 170ms).
      await vi.advanceTimersByTimeAsync(1);
      const delayedResult = await delayedPromise;
      expect(delayedResult.status).toBe("failed");
      if (delayedResult.status === "failed") {
        expect(delayedResult.message).toMatch(/may still be running/i);
      }

      // Case 3: markReaped before taskkill exits must wait for taskkill, then settle terminated once PID is gone.
      const okCloseListeners: Array<(...args: unknown[]) => void> = [];
      let okPidAlive = false;
      let okSettled = false;
      const okTerm = startProcessTreeTermination(8890, 200, {
        platform: "win32",
        spawn: () => ({
          unref() {},
          once(event, listener) {
            if (event === "close") okCloseListeners.push(listener);
          },
          on(event, listener) {
            if (event === "close") okCloseListeners.push(listener);
          },
        }),
        kill: (_pid, sig) => {
          if (sig === 0 && !okPidAlive) {
            const err = new Error("ESRCH") as NodeJS.ErrnoException;
            err.code = "ESRCH";
            throw err;
          }
          return true;
        },
      });
      const okPromise = okTerm.settled.then((res) => {
        okSettled = true;
        return res;
      });

      // Even though PID is already gone, markReaped MUST NOT settle before taskkill finishes.
      okTerm.markReaped();
      await vi.advanceTimersByTimeAsync(20);
      expect(okSettled).toBe(false);

      // Once taskkill closes and PID is confirmed gone, settle terminated immediately.
      for (const fn of okCloseListeners) fn(0);
      expect(await okPromise).toEqual({ status: "terminated" });
      okPidAlive = true;
      expect(okPidAlive).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("parses real latexmk .fdb_latexmk output with fractional timestamps and spaces, and requires both recorders cleanly", async () => {
    const temp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "papilot-real-fdb-"));
    const workspace = NodePath.join(temp, "workspace");
    const outDir = NodePath.join(workspace, "out");
    const fakeTexRoot = NodePath.join(temp, "texlive");
    NodeFS.mkdirSync(NodePath.join(workspace, "sub dir"), { recursive: true });
    NodeFS.mkdirSync(outDir, { recursive: true });
    try {
      NodeFS.writeFileSync(NodePath.join(workspace, "main.tex"), "\\documentclass{article}\n");
      NodeFS.writeFileSync(NodePath.join(workspace, "refs.bib"), "@article{a, title={Alpha}}\n");
      NodeFS.writeFileSync(NodePath.join(workspace, "sub dir", "extra.tex"), "Extra\n");

      const fixturePath = NodePath.join(
        import.meta.dirname,
        "__fixtures__",
        "real-bibtex.fdb_latexmk",
      );
      const rawFixture = NodeFS.readFileSync(fixturePath, "utf8");
      const rewrittenFdb = rawFixture.replaceAll("/usr/local/texlive/2026", fakeTexRoot);
      for (const match of rewrittenFdb.matchAll(/^\s*"([^"]+)"\s+-?\d/gm)) {
        const p = match[1]!;
        if (p.startsWith(fakeTexRoot)) {
          NodeFS.mkdirSync(NodePath.dirname(p), { recursive: true });
          NodeFS.writeFileSync(p, "dist\n");
        }
      }

      const flsPath = NodePath.join(outDir, "main.fls");
      const fdbPath = NodePath.join(outDir, "main.fdb_latexmk");
      // Intentionally omit refs.bib and sub dir/extra.tex from .fls to prove .fdb_latexmk supplies them.
      NodeFS.writeFileSync(flsPath, [`PWD ${workspace}`, "INPUT ./main.tex", ""].join("\n"));
      NodeFS.writeFileSync(fdbPath, rewrittenFdb);

      const collected = await collectBuildDependencies({
        flsPath,
        fdbPath,
        cwd: workspace,
        workspaceRoot: workspace,
        outDir,
        exemptRoots: [fakeTexRoot],
      });
      expect(collected.cacheable).toBe(true);
      expect(collected.dependencies).toEqual(["main.tex", "refs.bib", "sub dir/extra.tex"]);

      // Missing .fdb_latexmk alone MUST mark cacheable: false.
      const noFdb = await collectBuildDependencies({
        flsPath,
        fdbPath: NodePath.join(outDir, "absent.fdb_latexmk"),
        cwd: workspace,
        workspaceRoot: workspace,
        outDir,
        exemptRoots: [fakeTexRoot],
      });
      expect(noFdb.cacheable).toBe(false);

      // Missing .fls alone MUST mark cacheable: false.
      const noFls = await collectBuildDependencies({
        flsPath: NodePath.join(outDir, "absent.fls"),
        fdbPath,
        cwd: workspace,
        workspaceRoot: workspace,
        outDir,
        exemptRoots: [fakeTexRoot],
      });
      expect(noFls.cacheable).toBe(false);

      // Malformed line in .fdb_latexmk MUST mark cacheable: false.
      const corruptFdbPath = NodePath.join(outDir, "corrupt.fdb_latexmk");
      NodeFS.writeFileSync(corruptFdbPath, `${rewrittenFdb}\n  UNPARSEABLE GARBAGE LINE\n`);
      const corruptFdb = await collectBuildDependencies({
        flsPath,
        fdbPath: corruptFdbPath,
        cwd: workspace,
        workspaceRoot: workspace,
        outDir,
        exemptRoots: [fakeTexRoot],
      });
      expect(corruptFdb.cacheable).toBe(false);
    } finally {
      NodeFS.rmSync(temp, { recursive: true, force: true });
    }
  });

  it("validates .fls and .fdb_latexmk independently so empty .fls or truncated .fdb_latexmk never yields cacheable: true", async () => {
    const temp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "papilot-strict-rec-"));
    const workspace = NodePath.join(temp, "workspace");
    const outDir = NodePath.join(workspace, "out");
    NodeFS.mkdirSync(outDir, { recursive: true });
    try {
      NodeFS.writeFileSync(NodePath.join(workspace, "main.tex"), "\\documentclass{article}\n");
      const validFlsPath = NodePath.join(outDir, "valid.fls");
      const validFdbPath = NodePath.join(outDir, "valid.fdb_latexmk");
      NodeFS.writeFileSync(validFlsPath, [`PWD ${workspace}`, "INPUT ./main.tex", ""].join("\n"));
      NodeFS.writeFileSync(validFdbPath, minimalFdb(["./main.tex"]));

      // 1. Empty .fls paired with valid .fdb_latexmk MUST fail closed.
      const emptyFlsPath = NodePath.join(outDir, "empty.fls");
      NodeFS.writeFileSync(emptyFlsPath, "");
      const emptyFls = await collectBuildDependencies({
        flsPath: emptyFlsPath,
        fdbPath: validFdbPath,
        cwd: workspace,
        workspaceRoot: workspace,
        outDir,
        exemptRoots: [],
      });
      expect(emptyFls.cacheable).toBe(false);

      // 2. .fls missing PWD or missing INPUT MUST fail closed.
      const noPwdFlsPath = NodePath.join(outDir, "nopwd.fls");
      NodeFS.writeFileSync(noPwdFlsPath, "INPUT ./main.tex\n");
      const noPwdFls = await collectBuildDependencies({
        flsPath: noPwdFlsPath,
        fdbPath: validFdbPath,
        cwd: workspace,
        workspaceRoot: workspace,
        outDir,
        exemptRoots: [],
      });
      expect(noPwdFls.cacheable).toBe(false);

      const noInputFlsPath = NodePath.join(outDir, "noinput.fls");
      NodeFS.writeFileSync(noInputFlsPath, `PWD ${workspace}\nOUTPUT out/main.aux\n`);
      const noInputFls = await collectBuildDependencies({
        flsPath: noInputFlsPath,
        fdbPath: validFdbPath,
        cwd: workspace,
        workspaceRoot: workspace,
        outDir,
        exemptRoots: [],
      });
      expect(noInputFls.cacheable).toBe(false);

      // 3. Valid .fls paired with a truncated .fdb_latexmk containing only `["bibtex out/main"]` MUST fail closed.
      const bareRuleFdbPath = NodePath.join(outDir, "bare-rule.fdb_latexmk");
      NodeFS.writeFileSync(bareRuleFdbPath, '["bibtex out/main"]\n');
      const bareRule = await collectBuildDependencies({
        flsPath: validFlsPath,
        fdbPath: bareRuleFdbPath,
        cwd: workspace,
        workspaceRoot: workspace,
        outDir,
        exemptRoots: [],
      });
      expect(bareRule.cacheable).toBe(false);

      // 4. .fdb_latexmk with version header and rule fields but zero source lines MUST fail closed.
      const emptyRuleFdbPath = NodePath.join(outDir, "empty-rule.fdb_latexmk");
      NodeFS.writeFileSync(
        emptyRuleFdbPath,
        '# Fdb version 4\n["bibtex out/main"] 0 "out/main.aux" "out/main.bbl" "out/main" 0 0\n  (generated)\n  "out/main.bbl"\n',
      );
      const emptyRule = await collectBuildDependencies({
        flsPath: validFlsPath,
        fdbPath: emptyRuleFdbPath,
        cwd: workspace,
        workspaceRoot: workspace,
        outDir,
        exemptRoots: [],
      });
      expect(emptyRule.cacheable).toBe(false);
    } finally {
      NodeFS.rmSync(temp, { recursive: true, force: true });
    }
  });

  it("rejects truncated FDB prefixes and headerless FDB files using real latexmk BibTeX fixture output", async () => {
    const temp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "papilot-trunc-fdb-"));
    const workspace = NodePath.join(temp, "workspace");
    const outDir = NodePath.join(workspace, "out");
    const fakeTexRoot = NodePath.join(temp, "texlive");
    NodeFS.mkdirSync(NodePath.join(workspace, "sub dir"), { recursive: true });
    NodeFS.mkdirSync(outDir, { recursive: true });
    try {
      NodeFS.writeFileSync(NodePath.join(workspace, "main.tex"), "\\documentclass{article}\n");
      NodeFS.writeFileSync(NodePath.join(workspace, "refs.bib"), "@article{a, title={Alpha}}\n");
      NodeFS.writeFileSync(NodePath.join(workspace, "sub dir", "extra.tex"), "Extra\n");

      const fixturePath = NodePath.join(
        import.meta.dirname,
        "__fixtures__",
        "real-bibtex.fdb_latexmk",
      );
      const completeFdb = NodeFS.readFileSync(fixturePath, "utf8").replaceAll(
        "/usr/local/texlive/2026",
        fakeTexRoot,
      );
      for (const match of completeFdb.matchAll(/^\s*"([^"]+)"\s+-?\d/gm)) {
        const p = match[1]!;
        if (p.startsWith(fakeTexRoot)) {
          NodeFS.mkdirSync(NodePath.dirname(p), { recursive: true });
          NodeFS.writeFileSync(p, "dist\n");
        }
      }

      const flsPath = NodePath.join(outDir, "main.fls");
      NodeFS.writeFileSync(flsPath, [`PWD ${workspace}`, "INPUT ./main.tex", ""].join("\n"));

      const collectWithFdb = (name: string, content: string) => {
        const fdbPath = NodePath.join(outDir, name);
        NodeFS.writeFileSync(fdbPath, content);
        return collectBuildDependencies({
          flsPath,
          fdbPath,
          cwd: workspace,
          workspaceRoot: workspace,
          outDir,
          exemptRoots: [fakeTexRoot],
        });
      };

      // Control: full real fixture is cacheable.
      expect((await collectWithFdb("full.fdb_latexmk", completeFdb)).cacheable).toBe(true);

      // 1. Exact 3-line prefix truncation (version + bibtex rule header + first bib line only).
      const lines = completeFdb.split("\n");
      const firstThreeLines = `${lines.slice(0, 3).join("\n")}\n`;
      expect((await collectWithFdb("prefix3.fdb_latexmk", firstThreeLines)).cacheable).toBe(false);

      // 2. Truncated after `(generated)` before `(rewritten before read)` (including inside the final pdflatex rule).
      const beforeRewritten = `${lines.slice(0, lines.indexOf("  (rewritten before read)")).join("\n")}\n`;
      expect((await collectWithFdb("no-rewritten.fdb_latexmk", beforeRewritten)).cacheable).toBe(
        false,
      );
      const pdflatexIdx = lines.findIndex((l) => l.startsWith('["pdflatex"]'));
      const truncatedPdflatexSources = `${lines.slice(0, pdflatexIdx + 2).join("\n")}\n`;
      expect(
        (await collectWithFdb("trunc-pdflatex.fdb_latexmk", truncatedPdflatexSources)).cacheable,
      ).toBe(false);
      const lastRewrittenIdx = lines.lastIndexOf("  (rewritten before read)");
      const truncatedPdflatexBeforeRewritten = `${lines.slice(0, lastRewrittenIdx).join("\n")}\n`;
      expect(
        (await collectWithFdb("trunc-pdflatex-gen.fdb_latexmk", truncatedPdflatexBeforeRewritten))
          .cacheable,
      ).toBe(false);

      // 3. Truncated between bibtex rule and pdflatex rule (missing primary TeX rule).
      const bibtexOnly = `${lines.slice(0, pdflatexIdx).join("\n")}\n`;
      expect((await collectWithFdb("bibtex-only.fdb_latexmk", bibtexOnly)).cacheable).toBe(false);

      // 4. Truncated mid-line (no trailing newline).
      expect(
        (await collectWithFdb("no-eof-nl.fdb_latexmk", completeFdb.replace(/\n+$/, ""))).cacheable,
      ).toBe(false);

      // 5. Complete FDB with ONLY the `# Fdb version 4` header line removed MUST fail closed.
      const headerlessFdb = lines.slice(1).join("\n");
      expect((await collectWithFdb("headerless.fdb_latexmk", headerlessFdb)).cacheable).toBe(false);

      // 6. Earlier rule missing its `(rewritten before read)` end marker while final rule is complete
      // MUST fail closed (kills removing between-rule completeness validation).
      const firstRewrittenIdx = lines.indexOf("  (rewritten before read)");
      const missingEarlierEndMarker = [
        ...lines.slice(0, firstRewrittenIdx),
        ...lines.slice(firstRewrittenIdx + 1),
      ].join("\n");
      expect(
        (await collectWithFdb("missing-earlier-end.fdb_latexmk", missingEarlierEndMarker))
          .cacheable,
      ).toBe(false);
    } finally {
      NodeFS.rmSync(temp, { recursive: true, force: true });
    }
  });

  it("rejects FDB truncated before a referenced producer rule using a real LuaLaTeX + makeindex fixture", async () => {
    const temp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "papilot-lualatex-makeindex-"));
    const workspace = NodePath.join(temp, "workspace");
    const outDir = NodePath.join(workspace, "out");
    const fakeTexRoot = NodePath.join(temp, "texlive");
    NodeFS.mkdirSync(outDir, { recursive: true });
    try {
      NodeFS.writeFileSync(
        NodePath.join(workspace, "main.tex"),
        "\\documentclass{article}\n\\usepackage{makeidx}\n\\makeindex\n\\begin{document}\nHello\\index{alpha}.\n\\printindex\n\\end{document}\n",
      );
      NodeFS.writeFileSync(NodePath.join(workspace, "layout.ist"), 'delim_0 ", "\n');
      NodeFS.writeFileSync(NodePath.join(outDir, "main.aux"), "\\relax\n");
      NodeFS.writeFileSync(NodePath.join(outDir, "main.idx"), "\\indexentry{alpha}{1}\n");
      NodeFS.writeFileSync(
        NodePath.join(outDir, "main.ind"),
        "\\begin{theindex}\n\\item alpha, 1\n\\end{theindex}\n",
      );

      const fixturePath = NodePath.join(
        import.meta.dirname,
        "__fixtures__",
        "real-lualatex-makeindex.fdb_latexmk",
      );
      const completeFdb = NodeFS.readFileSync(fixturePath, "utf8").replaceAll(
        "/usr/local/texlive/2026",
        fakeTexRoot,
      );
      for (const match of completeFdb.matchAll(/^\s*"([^"]+)"\s+-?\d/gm)) {
        const p = match[1]!;
        if (p.startsWith(fakeTexRoot)) {
          NodeFS.mkdirSync(NodePath.dirname(p), { recursive: true });
          NodeFS.writeFileSync(p, "dist\n");
        }
      }

      const flsPath = NodePath.join(outDir, "main.fls");
      NodeFS.writeFileSync(flsPath, [`PWD ${workspace}`, "INPUT ./main.tex", ""].join("\n"));

      const fullFdbPath = NodePath.join(outDir, "main.fdb_latexmk");
      NodeFS.writeFileSync(fullFdbPath, completeFdb);
      const fullCollected = await collectBuildDependencies({
        flsPath,
        fdbPath: fullFdbPath,
        cwd: workspace,
        workspaceRoot: workspace,
        outDir,
        exemptRoots: [fakeTexRoot],
      });
      expect(fullCollected.cacheable).toBe(true);
      expect(fullCollected.dependencies).toEqual(["layout.ist", "main.tex"]);

      // Truncate immediately before the `["makeindex out/main.idx"]` rule while keeping original FLS:
      // the retained `["lualatex"]` rule is syntactically complete, but references producer
      // `"makeindex out/main.idx"` for `"out/main.ind"`, which is now missing.
      const makeindexOffset = completeFdb.indexOf('["makeindex out/main.idx"]');
      expect(makeindexOffset).toBeGreaterThan(0);
      const truncatedFdbPath = NodePath.join(outDir, "truncated.fdb_latexmk");
      NodeFS.writeFileSync(truncatedFdbPath, completeFdb.slice(0, makeindexOffset));
      const truncatedCollected = await collectBuildDependencies({
        flsPath,
        fdbPath: truncatedFdbPath,
        cwd: workspace,
        workspaceRoot: workspace,
        outDir,
        exemptRoots: [fakeTexRoot],
      });
      expect(truncatedCollected.cacheable).toBe(false);
    } finally {
      NodeFS.rmSync(temp, { recursive: true, force: true });
    }
  });

  it("preserves Windows UNC paths verbatim in .fdb_latexmk without stripping leading backslashes", async () => {
    const temp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "papilot-unc-fdb-"));
    const workspace = NodePath.join(temp, "workspace");
    const outDir = NodePath.join(workspace, "out");
    NodeFS.mkdirSync(outDir, { recursive: true });
    try {
      NodeFS.writeFileSync(NodePath.join(workspace, "main.tex"), "\\documentclass{article}\n");
      const flsPath = NodePath.join(outDir, "main.fls");
      NodeFS.writeFileSync(flsPath, [`PWD ${workspace}`, "INPUT ./main.tex", ""].join("\n"));
      const fdbFixturePath = NodePath.join(
        import.meta.dirname,
        "__fixtures__",
        "win-unc.fdb_latexmk",
      );
      const expectedUnc = "\\\\fileserver\\papers\\refs.bib";

      const cjsFs = NodeModule.createRequire(import.meta.url)("node:fs") as typeof NodeFS;
      const origRealpath = cjsFs.promises.realpath.bind(cjsFs.promises);
      const origStat = cjsFs.promises.stat.bind(cjsFs.promises);
      const realpathSpy = vi.spyOn(cjsFs.promises, "realpath").mockImplementation((async (
        p: NodeFS.PathLike,
        ...rest: unknown[]
      ) => {
        if (String(p) === expectedUnc) return expectedUnc;
        return (origRealpath as (...args: unknown[]) => Promise<string>)(p, ...rest);
      }) as typeof cjsFs.promises.realpath);
      const statSpy = vi.spyOn(cjsFs.promises, "stat").mockImplementation((async (
        p: NodeFS.PathLike,
        ...rest: unknown[]
      ) => {
        if (String(p) === expectedUnc) {
          return origStat(NodePath.join(workspace, "main.tex"));
        }
        return (origStat as (...args: unknown[]) => Promise<NodeFS.Stats>)(p, ...rest);
      }) as typeof cjsFs.promises.stat);
      NodeModule.syncBuiltinESMExports();

      let collected: Awaited<ReturnType<typeof collectBuildDependencies>>;
      try {
        collected = await collectBuildDependencies({
          flsPath,
          fdbPath: fdbFixturePath,
          cwd: workspace,
          workspaceRoot: workspace,
          outDir,
          exemptRoots: [],
        });
      } finally {
        realpathSpy.mockRestore();
        statSpy.mockRestore();
        NodeModule.syncBuiltinESMExports();
      }

      expect(collected.cacheable).toBe(true);
      const uncEntry = collected.recordedInputs.find((entry) => entry.rawPath === expectedUnc);
      expect(uncEntry).toBeDefined();
      expect(NodePath.win32.resolve(uncEntry!.rawPath)).toBe(expectedUnc);
      expect(NodePath.win32.parse(uncEntry!.rawPath).root).toBe("\\\\fileserver\\papers\\");
    } finally {
      NodeFS.rmSync(temp, { recursive: true, force: true });
    }
  });

  it("tracks TEXMFHOME symlinks that point into TEXMFDIST instead of exempting them", async () => {
    const temp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "papilot-texmf-link-"));
    const workspace = NodePath.join(temp, "workspace");
    const outDir = NodePath.join(temp, "out");
    const distDir = NodePath.join(temp, "texmf-dist");
    const texmfHome = NodePath.join(temp, "texmf-home");
    NodeFS.mkdirSync(workspace, { recursive: true });
    NodeFS.mkdirSync(outDir, { recursive: true });
    NodeFS.mkdirSync(distDir, { recursive: true });
    NodeFS.mkdirSync(NodePath.join(texmfHome, "tex", "latex"), { recursive: true });
    try {
      NodeFS.writeFileSync(NodePath.join(workspace, "main.tex"), "\\documentclass{article}\n");
      const distPkg = NodePath.join(distDir, "distpkg.sty");
      NodeFS.writeFileSync(distPkg, "\\ProvidesPackage{distpkg}\n");
      const homeLink = NodePath.join(texmfHome, "tex", "latex", "alias.sty");
      NodeFS.symlinkSync(distPkg, homeLink);

      const flsPath = NodePath.join(outDir, "main.fls");
      const fdbPath = NodePath.join(outDir, "main.fdb_latexmk");
      NodeFS.writeFileSync(
        flsPath,
        [`PWD ${workspace}`, "INPUT ./main.tex", `INPUT ${distPkg}`, `INPUT ${homeLink}`, ""].join(
          "\n",
        ),
      );
      NodeFS.writeFileSync(fdbPath, minimalFdb(["./main.tex", distPkg, homeLink]));

      const collected = await collectBuildDependencies({
        flsPath,
        fdbPath,
        cwd: workspace,
        workspaceRoot: workspace,
        outDir,
        exemptRoots: [distDir],
      });
      expect(collected.cacheable).toBe(true);
      expect(collected.recordedInputs.some((entry) => entry.rawPath === homeLink)).toBe(true);
      expect(collected.recordedInputs.some((entry) => entry.rawPath === distPkg)).toBe(false);
    } finally {
      NodeFS.rmSync(temp, { recursive: true, force: true });
    }
  });

  // oxlint-disable-next-line t3code/no-global-process-runtime -- POSIX shell script fixture for pipe-holding descendant.
  it.skipIf(process.platform === "win32")(
    "kills a SIGTERM-ignoring pipe-holding descendant via process-group SIGKILL on timeout even after the leader exits",
    async () => {
      const temp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "papilot-pipe-hang-"));
      const binDir = NodePath.join(temp, "bin");
      const outDir = NodePath.join(temp, "out");
      const childPidFile = NodePath.join(temp, "sleeper.pid");
      NodeFS.mkdirSync(binDir, { recursive: true });
      NodeFS.mkdirSync(outDir, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(temp, "main.tex"), "\\documentclass{article}\n");
      const fakeLatexmk = NodePath.join(binDir, "latexmk");
      NodeFS.writeFileSync(
        fakeLatexmk,
        `#!/bin/sh\n/bin/sh -c 'trap "" TERM; exec /bin/sleep 15' &\necho $! > "${childPidFile}"\nexit 0\n`,
        { mode: 0o755 },
      );

      try {
        await expect(
          compileLatex({
            cwd: temp,
            workspaceRoot: temp,
            mainFile: "main.tex",
            outDir,
            engine: "pdflatex",
            compiler: "latexmk",
            timeoutMs: 1_200,
            killGraceMs: 150,
            env: {
              ...process.env,
              PATH: `${binDir}${NodePath.delimiter}${process.env.PATH ?? ""}`,
            },
          }),
        ).rejects.toThrow(/timed out/i);
        expect(NodeFS.existsSync(childPidFile)).toBe(true);
        const childPid = Number(NodeFS.readFileSync(childPidFile, "utf8").trim());
        expect(Number.isInteger(childPid) && childPid > 1).toBe(true);
        // Process-group SIGKILL must have eliminated the descendant with no manual teardown kill.
        expect(isProcessAlive(childPid)).toBe(false);
      } finally {
        NodeFS.rmSync(temp, { recursive: true, force: true });
      }
    },
  );

  // oxlint-disable-next-line t3code/no-global-process-runtime -- POSIX shell script fixture for kpsewhich SIGKILL and upgrade detection.
  it.skipIf(process.platform === "win32")(
    "enforces process-group SIGKILL on kpsewhich, never memoizes empty/failed/partial lookups for the same binary, and detects TeX upgrades",
    async () => {
      const temp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "papilot-kpse-"));
      const binDir = NodePath.join(temp, "bin");
      const distV1 = NodePath.join(temp, "dist-v1");
      const sysDistV1 = NodePath.join(temp, "sysdist-v1");
      const distV2 = NodePath.join(temp, "dist-v2");
      const shimPidFile = NodePath.join(temp, "shim.pid");
      const childPidFile = NodePath.join(temp, "sleep.pid");
      const modeFile = NodePath.join(temp, "mode.txt");
      NodeFS.mkdirSync(binDir, { recursive: true });
      NodeFS.mkdirSync(distV1, { recursive: true });
      NodeFS.mkdirSync(sysDistV1, { recursive: true });
      NodeFS.mkdirSync(distV2, { recursive: true });
      const shimPath = NodePath.join(binDir, "kpsewhich");
      const env = { ...process.env, PATH: binDir };

      try {
        // 1. Hanging shim ignoring SIGTERM with a real /bin/sleep child MUST be killed via process-group SIGKILL.
        NodeFS.writeFileSync(
          shimPath,
          [
            "#!/bin/sh",
            `if [ "$1" = "-var-value=TEXMFDIST" ]; then`,
            `  echo $$ > "${shimPidFile}"`,
            "  trap '' TERM",
            "  /bin/sleep 30 &",
            "  child=$!",
            `  echo $child > "${childPidFile}"`,
            "  wait $child",
            "fi",
            "exit 1",
            "",
          ].join("\n"),
          { mode: 0o755 },
        );
        const failedRoots = await getTexDistributionRoots(env, { timeoutMs: 800 });
        expect(failedRoots).toEqual([]);
        expect(NodeFS.existsSync(shimPidFile)).toBe(true);
        expect(NodeFS.existsSync(childPidFile)).toBe(true);
        const shimPid = Number(NodeFS.readFileSync(shimPidFile, "utf8").trim());
        const sleepPid = Number(NodeFS.readFileSync(childPidFile, "utf8").trim());
        await vi.waitFor(() => {
          expect(isProcessAlive(shimPid)).toBe(false);
          expect(isProcessAlive(sleepPid)).toBe(false);
        });

        // 2. Keep ONE unchanged executable (same inode & mtime) driven by a sentinel file to verify
        // empty and partial-failure lookups are never memoized, while full success IS cached.
        const sentinelTmp = NodePath.join(binDir, "kpsewhich.sentinel");
        NodeFS.writeFileSync(
          sentinelTmp,
          [
            "#!/bin/sh",
            `mode=$(/bin/cat "${modeFile}")`,
            'if [ "$mode" = "empty" ]; then exit 0; fi',
            'if [ "$mode" = "partial" ]; then',
            `  if [ "$1" = "-var-value=TEXMFDIST" ]; then echo "${distV1}"; exit 0; fi`,
            "  exit 1",
            "fi",
            'if [ "$mode" = "both" ]; then',
            `  if [ "$1" = "-var-value=TEXMFDIST" ]; then echo "${distV1}"; exit 0; fi`,
            `  if [ "$1" = "-var-value=TEXMFSYSDIST" ]; then echo "${sysDistV1}"; exit 0; fi`,
            "fi",
            "exit 1",
            "",
          ].join("\n"),
          { mode: 0o755 },
        );
        NodeFS.renameSync(sentinelTmp, shimPath);
        const statBefore = NodeFS.statSync(shimPath, { bigint: true });

        NodeFS.writeFileSync(modeFile, "empty");
        expect(await getTexDistributionRoots(env, { timeoutMs: 1_000 })).toEqual([]);

        NodeFS.writeFileSync(modeFile, "partial");
        const partialRoots = await getTexDistributionRoots(env, { timeoutMs: 1_000 });
        expect(partialRoots).toEqual([NodeFS.realpathSync(distV1)]);

        NodeFS.writeFileSync(modeFile, "both");
        const bothRoots = await getTexDistributionRoots(env, { timeoutMs: 1_000 });
        const statAfter = NodeFS.statSync(shimPath, { bigint: true });
        expect(statAfter.ino).toBe(statBefore.ino);
        expect(statAfter.mtimeNs).toBe(statBefore.mtimeNs);
        expect(bothRoots).toEqual([NodeFS.realpathSync(distV1), NodeFS.realpathSync(sysDistV1)]);

        // Full success IS cached for the same binary identity even if sentinel flips to fail.
        NodeFS.writeFileSync(modeFile, "fail");
        expect(await getTexDistributionRoots(env, { timeoutMs: 1_000 })).toEqual(bothRoots);

        // 3. Upgrading kpsewhich behind the same PATH (new inode/mtime) busts cache and resolves the new root.
        const v2Tmp = NodePath.join(binDir, "kpsewhich.v2");
        NodeFS.writeFileSync(v2Tmp, `#!/bin/sh\necho "${distV2}"\n`, { mode: 0o755 });
        NodeFS.renameSync(v2Tmp, shimPath);
        const rootsV2 = await getTexDistributionRoots(env, { timeoutMs: 1_000 });
        expect(rootsV2).toEqual([NodeFS.realpathSync(distV2)]);
      } finally {
        for (const pidFile of [shimPidFile, childPidFile]) {
          if (NodeFS.existsSync(pidFile)) {
            const pid = Number(NodeFS.readFileSync(pidFile, "utf8").trim());
            if (Number.isInteger(pid) && pid > 1) {
              try {
                process.kill(pid, "SIGKILL");
              } catch {}
            }
          }
        }
        NodeFS.rmSync(temp, { recursive: true, force: true });
      }
    },
  );

  // oxlint-disable-next-line t3code/no-global-process-runtime -- POSIX shell script fixture for kpsewhich partial root resolution.
  it.skipIf(process.platform === "win32")(
    "does not memoize partial distribution roots when a reported directory does not exist yet",
    async () => {
      const temp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "papilot-kpse-pending-dir-"));
      const binDir = NodePath.join(temp, "bin");
      const distExisting = NodePath.join(temp, "texmf-dist");
      const sysDistPending = NodePath.join(temp, "texmf-sysdist-pending");
      const modeFile = NodePath.join(temp, "mode.txt");
      NodeFS.mkdirSync(binDir, { recursive: true });
      NodeFS.mkdirSync(distExisting, { recursive: true });
      const shimPath = NodePath.join(binDir, "kpsewhich");
      NodeFS.writeFileSync(
        shimPath,
        [
          "#!/bin/sh",
          `mode=$(/bin/cat "${modeFile}")`,
          'if [ "$mode" = "fail" ]; then exit 1; fi',
          `if [ "$1" = "-var-value=TEXMFDIST" ]; then echo "${distExisting}"; exit 0; fi`,
          `if [ "$1" = "-var-value=TEXMFSYSDIST" ]; then echo "${sysDistPending}"; exit 0; fi`,
          "exit 1",
          "",
        ].join("\n"),
        { mode: 0o755 },
      );
      const env = { ...process.env, PATH: binDir };

      try {
        NodeFS.writeFileSync(modeFile, "ok");
        // First lookup: TEXMFSYSDIST directory does not exist yet -> returns only existing root, MUST NOT cache.
        const beforeCreate = await getTexDistributionRoots(env, { timeoutMs: 1_000 });
        expect(beforeCreate).toEqual([NodeFS.realpathSync(distExisting)]);

        // Create TEXMFSYSDIST later in the same process -> same binary/env must now return BOTH roots.
        NodeFS.mkdirSync(sysDistPending, { recursive: true });
        const afterCreate = await getTexDistributionRoots(env, { timeoutMs: 1_000 });
        expect(afterCreate).toEqual([
          NodeFS.realpathSync(distExisting),
          NodeFS.realpathSync(sysDistPending),
        ]);

        // Once every reported directory resolved, the complete result IS memoized.
        NodeFS.writeFileSync(modeFile, "fail");
        expect(await getTexDistributionRoots(env, { timeoutMs: 1_000 })).toEqual(afterCreate);
      } finally {
        NodeFS.rmSync(temp, { recursive: true, force: true });
      }
    },
  );

  it("skips POSIX SIGKILL and reports a possible leftover process when the wall-clock bound elapsed before escalation", async () => {
    vi.useFakeTimers();
    try {
      let clockMs = 1_000;
      const signals: Array<{ readonly pid: number; readonly sig: unknown }> = [];
      const term = startProcessTreeTermination(42420, 100, {
        platform: "darwin",
        now: () => clockMs,
        kill: (pid, sig) => {
          signals.push({ pid, sig });
          return true;
        },
      });
      expect(signals).toEqual([{ pid: -42420, sig: "SIGTERM" }]);

      // Simulate an event-loop stall or system sleep exceeding the 2.5 s wall-clock bound.
      clockMs = 3_600;
      await vi.advanceTimersByTimeAsync(400);
      const outcome = await term.settled;

      expect(outcome.status).toBe("failed");
      if (outcome.status === "failed") {
        expect(outcome.message).toMatch(/may still be running/i);
      }
      expect(signals.filter((s) => s.sig === "SIGKILL")).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });
});
