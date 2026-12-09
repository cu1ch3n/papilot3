import * as NodeChildProcess from "node:child_process";
import * as NodeEvents from "node:events";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeStream from "node:stream";

import { describe, expect, it } from "vite-plus/test";

import {
  BuildCancelledError,
  buildDate,
  compileLatex,
  compilerDiagnostics,
  createBoundedTailBuffer,
  killProcessTree,
  latexmkArgs,
  readBoundedFile,
  safeJobName,
  safeMainArg,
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

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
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
      "-pdfxe",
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

    expect(
      latexmkArgs({ engine: "lualatex", jobName: "paper", outDir: "build", mainFile: "paper.tex" }),
    ).toEqual(expect.arrayContaining(["-pdflua", "-f"]));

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
    "compiles a disposable LaTeX fixture (including a leading-dash filename) with latexmk, reads PDF page sizes, and queries SyncTeX",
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

  // oxlint-disable-next-line t3code/no-global-process-runtime -- POSIX-only real process fixture.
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
            timeoutMs: 1_200,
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

  // oxlint-disable-next-line t3code/no-global-process-runtime -- POSIX-only real process fixture.
  it.skipIf(process.platform === "win32")(
    "cancel kills latexmk's whole process tree and settles with BuildCancelledError",
    async () => {
      const temp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "papilot-cancel-tree-"));
      const binDir = NodePath.join(temp, "bin");
      const pidFile = NodePath.join(temp, "pids");
      NodeFS.mkdirSync(binDir, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(temp, "main.tex"), "\\documentclass{article}\n");
      // Stands in for latexmk running an engine: a child that would outlive a leader-only kill.
      NodeFS.writeFileSync(
        NodePath.join(binDir, "latexmk"),
        `#!/bin/sh\n/bin/sleep 30 &\necho "$$ $!" > "${pidFile}"\necho "Run number 1 of rule 'pdflatex'"\nwait\n`,
        { mode: 0o755 },
      );
      const controller = new AbortController();
      try {
        const compiling = compileLatex({
          cwd: temp,
          workspaceRoot: temp,
          mainFile: "main.tex",
          outDir: NodePath.join(temp, "out"),
          engine: "pdflatex",
          signal: controller.signal,
          onProgress: (progress) => {
            if (progress.pass >= 1) controller.abort();
          },
          env: { ...process.env, PATH: `${binDir}${NodePath.delimiter}${process.env.PATH ?? ""}` },
        });
        await expect(compiling).rejects.toBeInstanceOf(BuildCancelledError);
        const pids = NodeFS.readFileSync(pidFile, "utf8").trim().split(" ").map(Number);
        expect(pids).toHaveLength(2);
        for (const pid of pids) expect(isProcessAlive(pid)).toBe(false);
      } finally {
        NodeFS.rmSync(temp, { recursive: true, force: true });
      }
    },
  );

  it("on Windows awaits taskkill /PID <pid> /T /F and rejects when it fails", async () => {
    const calls: Array<ReadonlyArray<string>> = [];
    const fakeSpawn = (exitCode: number | null, spawnError?: Error) =>
      ((command: string, args: ReadonlyArray<string>) => {
        calls.push([command, ...args]);
        const child = new NodeEvents.EventEmitter() as NodeEvents.EventEmitter & {
          stderr: NodeStream.PassThrough;
        };
        child.stderr = new NodeStream.PassThrough();
        queueMicrotask(() => {
          if (spawnError) {
            child.emit("error", spawnError);
            return;
          }
          if (exitCode !== 0) child.stderr.write("ERROR: The process was not found.");
          child.emit("close", exitCode);
        });
        return child;
      }) as unknown as typeof NodeChildProcess.spawn;

    await expect(killProcessTree(4242, "win32", fakeSpawn(0))).resolves.toBeUndefined();
    expect(calls.at(-1)).toEqual(["taskkill", "/PID", "4242", "/T", "/F"]);
    await expect(killProcessTree(4242, "win32", fakeSpawn(128))).rejects.toThrow(
      /code 128: ERROR: The process was not found/,
    );
    await expect(
      killProcessTree(4242, "win32", fakeSpawn(null, new Error("spawn taskkill ENOENT"))),
    ).rejects.toThrow(/taskkill failed: spawn taskkill ENOENT/);
  });
});
