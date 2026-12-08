import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "vite-plus/test";

import {
  affectedTargets,
  auxiliaryDiagnostics,
  BuildCancelledError,
  buildDate,
  collectBuildDependencies,
  compileLatex,
  compilerDiagnostics,
  createBoundedTailBuffer,
  includes,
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

  it("retains workspace recorder dependencies that were deleted before TeX exited while excluding outDir and external files", () => {
    const temp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "papilot-fls-deleted-"));
    const workspace = NodePath.join(temp, "workspace");
    const outDir = NodePath.join(temp, "out");
    const outside = NodePath.join(temp, "outside");
    NodeFS.mkdirSync(workspace, { recursive: true });
    NodeFS.mkdirSync(outDir, { recursive: true });
    NodeFS.mkdirSync(outside, { recursive: true });
    try {
      NodeFS.writeFileSync(NodePath.join(workspace, "main.tex"), "\\documentclass{article}\n");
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
          `INPUT ${NodePath.join(outside, "deleted-external.png")}`,
        ].join("\n") + "\n",
      );
      const deps = collectBuildDependencies({
        flsPath,
        fdbPath: NodePath.join(outDir, "main.fdb_latexmk"),
        cwd: workspace,
        workspaceRoot: workspace,
        outDir,
      });
      expect(deps).toEqual([
        "..dir/..chart.png",
        "..fig.png",
        "dangling-link.png",
        "figures/deleted-plot.png",
        "main.tex",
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

  it("preserves in-workspace symlink leaf names in collectBuildDependencies so symlink retargets invalidate cache", () => {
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

      const deps = collectBuildDependencies({
        flsPath: NodePath.join(outDir, "main.fls"),
        fdbPath: NodePath.join(outDir, "main.fdb_latexmk"),
        cwd: temp,
        workspaceRoot: temp,
        outDir,
      });
      expect(deps).toContain("linked-fig.png");
      expect(deps).toContain("target1.png");
    } finally {
      NodeFS.rmSync(temp, { recursive: true, force: true });
    }
  });

  it("retains dependencies and workspace containment across mixed-case paths on case-insensitive filesystems", () => {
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
      const deps = collectBuildDependencies({
        flsPath: NodePath.join(outDir, "main.fls"),
        fdbPath: NodePath.join(outDir, "main.fdb_latexmk"),
        cwd: paperDir,
        workspaceRoot: paperDir,
        outDir,
      });
      expect(deps).toContain("a.png");
    } finally {
      NodeFS.rmSync(temp, { recursive: true, force: true });
    }
  });

  // oxlint-disable-next-line t3code/no-global-process-runtime -- POSIX process-group SIGKILL escalation test.
  it.skipIf(process.platform === "win32")(
    "keeps SIGKILL process-group escalation running after parent exits when a descendant traps SIGTERM and closes stdio",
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

  it("tracks ancestor directory symlinks in collectBuildDependencies and deduplicates repeated recorder paths", () => {
    const temp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "papilot-dir-symlink-"));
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

      const deps = collectBuildDependencies({
        flsPath: NodePath.join(outDir, "main.fls"),
        fdbPath: NodePath.join(outDir, "main.fdb_latexmk"),
        cwd: temp,
        workspaceRoot: temp,
        outDir,
      });
      expect(deps).toContain("figs/fig.png");
      expect(deps).toContain("figs-v1/fig.png");
    } finally {
      NodeFS.rmSync(temp, { recursive: true, force: true });
    }
  });

  it("waits for Windows taskkill exit and PID death before settling termination", async () => {
    const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
    let pidAlive = true;
    let settled = false;
    let probeCount = 0;
    let onProbe: (() => void) | null = null;

    const term = startProcessTreeTermination(9999, 250, {
      platform: "win32",
      spawn: () => ({
        unref() {},
        once(event, listener) {
          const list = listeners.get(event) ?? [];
          list.push(listener);
          listeners.set(event, list);
        },
        on(event, listener) {
          const list = listeners.get(event) ?? [];
          list.push(listener);
          listeners.set(event, list);
        },
      }),
      kill: (_pid, sig) => {
        if (sig === 0) {
          probeCount += 1;
          onProbe?.();
          onProbe = null;
          if (!pidAlive) {
            const err = new Error("ESRCH") as NodeJS.ErrnoException;
            err.code = "ESRCH";
            throw err;
          }
          return true;
        }
        return true;
      },
    });
    void term.settled.then(() => {
      settled = true;
    });

    await Promise.resolve();
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(probeCount).toBe(0);

    // Emit taskkill exit while target PID is still alive: settled must wait until PID is gone.
    const firstProbe = new Promise<void>((resolve) => {
      onProbe = resolve;
    });
    for (const fn of listeners.get("close") ?? []) fn(0);
    await firstProbe;
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(probeCount).toBeGreaterThanOrEqual(1);

    pidAlive = false;
    await term.settled;
    expect(settled).toBe(true);
  });

  it("skips POSIX SIGKILL escalation when leader start time changes (PGID reuse guard)", async () => {
    const signals: Array<{ readonly pid: number; readonly sig: unknown }> = [];
    let currentStartTime = "Mon Dec 9 01:00:00 2026";

    const term = startProcessTreeTermination(4242, 40, {
      platform: "linux",
      leaderStartTime: currentStartTime,
      readProcessStartTime: () => currentStartTime,
      kill: (pid, sig) => {
        signals.push({ pid, sig });
        return true;
      },
    });

    // Simulate PID/PGID reuse by a replacement group leader before graceMs elapses.
    currentStartTime = "Mon Dec 9 01:00:05 2026";
    await term.settled;

    expect(signals.some((entry) => entry.sig === "SIGKILL")).toBe(false);
    expect(signals.some((entry) => entry.pid === -4242 && entry.sig === "SIGTERM")).toBe(true);
  });
});
