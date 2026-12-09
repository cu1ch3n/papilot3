// @effect-diagnostics nodeBuiltinImport:off -- Probe tests inspect package files and write temporary PDF fixtures.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import {
  getServerRuntimeAssets,
  resetServerWorkerSubcommandsForTests,
} from "@t3tools/shared/serverWorkerSubcommands";
import { afterEach, describe, expect, it } from "vite-plus/test";
import {
  assertPdfProbeResult,
  parsePdfProbeArgs,
  runPdfProbe,
  type PdfProbeResult,
} from "../src/probe/pdfProbeWorker.ts";
import { spawnPdfProbe } from "../src/probe/spawnPdfProbe.ts";
import { registerPapilotEngineRuntimeAssets } from "../src/render/runtimeAssets.ts";

const tempDirs: string[] = [];

function createMinimalPdfBytes(text: string): Buffer {
  const escaped = text.replaceAll("\\", "\\\\").replaceAll("(", "\\(").replaceAll(")", "\\)");
  const content = `BT /F1 18 Tf 72 720 Td (${escaped}) Tj ET\n`;
  const objects = [
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
    "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
    "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n",
    "4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
    `5 0 obj\n<< /Length ${Buffer.byteLength(content, "utf8")} >>\nstream\n${content}endstream\nendobj\n`,
  ];
  let pdf = "%PDF-1.4\n";
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(pdf, "utf8"));
    pdf += obj;
  }
  const xrefOffset = Buffer.byteLength(pdf, "utf8");
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i < offsets.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(pdf, "utf8");
}

function sampleProbeSummary(
  overrides: Partial<Omit<PdfProbeResult, "ok">> = {},
): Omit<PdfProbeResult, "ok"> {
  return {
    pdfPath: "/tmp/sample.pdf",
    pageCount: 2,
    textLength: 120,
    page1TextPreview: "Hello Papilot Engine",
    page1LineCount: 3,
    page1WordCount: 10,
    pngBytes: 4096,
    pngWidth: 1224,
    pngHeight: 1584,
    pngSignatureValid: true,
    synctex: {
      skipped: false,
      available: true,
      forwardQuery: { file: "main.tex", line: 10 },
      forwardMatches: 2,
      inverseQuery: { page: 1, x: 100, y: 100 },
      inverseMatches: 1,
      inverseFirst: { input: "/tmp/main.tex", line: 10 },
    },
    timingsMs: {
      openPdf: 1,
      extractText: 2,
      renderPage1Png: 3,
      synctexOpen: 1,
      synctexForward: 0.2,
      synctexInverse: 0.2,
      total: 7.4,
    },
    memory: { peakRssKiB: 1024, peakRssMiB: 1, finalRssMiB: 1 },
    runtime: { nodeVersion: process.versions.node, execPath: process.execPath, pid: process.pid },
    ...overrides,
  };
}

afterEach(() => {
  resetServerWorkerSubcommandsForTests();
  for (const dir of tempDirs.splice(0)) {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

describe("engine license and runtime assets", () => {
  it("preserves the original Papilot 0.15 copyright above Papilot contributors in LICENSE", () => {
    const license = NodeFS.readFileSync(
      NodePath.resolve(import.meta.dirname, "../LICENSE"),
      "utf8",
    );
    const originalIndex = license.indexOf("Copyright (c) 2026 Cui Chen");
    const contributorsIndex = license.indexOf("Copyright (c) 2026 Papilot contributors");
    expect(originalIndex).toBeGreaterThan(-1);
    expect(contributorsIndex).toBeGreaterThan(originalIndex);
  });

  it("registers pdfium.wasm and synctex.wasm as staged assets", () => {
    const unregister = registerPapilotEngineRuntimeAssets();
    try {
      const assets = getServerRuntimeAssets();
      expect(assets.map((asset) => asset.fileName)).toEqual(["pdfium.wasm", "synctex.wasm"]);
      for (const asset of assets) {
        expect(NodeFS.existsSync(asset.sourcePath)).toBe(true);
      }
    } finally {
      unregister();
    }
  });
});

describe("PDF probe assertions", () => {
  it("rejects invalid PNG signatures, missing SyncTeX sidecars, and zero SyncTeX matches", () => {
    expect(() =>
      assertPdfProbeResult(sampleProbeSummary({ pngSignatureValid: false }), {}),
    ).toThrow(/invalid PNG output/);

    expect(() =>
      assertPdfProbeResult(
        sampleProbeSummary({
          synctex: {
            skipped: false,
            available: false,
            forwardMatches: 0,
            inverseMatches: 0,
          },
        }),
        {},
      ),
    ).toThrow(/missing SyncTeX sidecar/);

    expect(() =>
      assertPdfProbeResult(
        sampleProbeSummary({
          synctex: {
            skipped: false,
            available: true,
            forwardMatches: 0,
            inverseMatches: 1,
          },
        }),
        {},
      ),
    ).toThrow(/forward lookup returned 0 matches/);

    expect(() =>
      assertPdfProbeResult(
        sampleProbeSummary({
          synctex: {
            skipped: false,
            available: true,
            forwardMatches: 2,
            inverseMatches: 0,
          },
        }),
        {},
      ),
    ).toThrow(/inverse lookup returned 0 matches/);
  });

  it("enforces fixture-specific expectations and CLI argument parsing", () => {
    const parsed = parsePdfProbeArgs([
      "--pdf",
      "/tmp/doc.pdf",
      "--min-pages",
      "3",
      "--min-text",
      "500",
      "--expect-text",
      "Theorem",
      "--min-inverse",
      "1",
      "--min-forward",
      "2",
      "--expect-inverse-file",
      "main.tex",
    ]);
    expect(parsed.minPages).toBe(3);
    expect(parsed.minTextLength).toBe(500);
    expect(parsed.expectText).toBe("Theorem");
    expect(parsed.minInverseMatches).toBe(1);
    expect(parsed.minForwardMatches).toBe(2);
    expect(parsed.expectInverseFile).toBe("main.tex");

    expect(() =>
      assertPdfProbeResult(sampleProbeSummary(), {
        minPages: 5,
        expectText: "Missing phrase",
        expectInverseFile: "other.tex",
      }),
    ).toThrow(/pageCount 2 < expected minimum 5.*Missing phrase.*other\.tex/);
  });

  it("fails on a real PDF when the SyncTeX sidecar is absent unless skipSynctex is set", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "papilot-probe-test-"));
    tempDirs.push(dir);
    const pdfPath = NodePath.join(dir, "sample.pdf");
    NodeFS.writeFileSync(pdfPath, createMinimalPdfBytes("Papilot Probe Fixture"));

    expect(() => runPdfProbe({ pdfPath })).toThrow(/missing SyncTeX sidecar/);

    const okResult = runPdfProbe({
      pdfPath,
      skipSynctex: true,
      minPages: 1,
      expectText: "Papilot Probe Fixture",
    });
    expect(okResult.ok).toBe(true);
    expect(okResult.pageCount).toBe(1);
    expect(okResult.pngSignatureValid).toBe(true);
    expect(okResult.pngBytes).toBeGreaterThan(0);

    expect(() =>
      runPdfProbe({
        pdfPath,
        skipSynctex: true,
        expectText: "Phrase Not In Pdf",
      }),
    ).toThrow(/Phrase Not In Pdf/);
  });

  it("runs the probe through the unpackaged server entry by default", async () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "papilot-probe-test-"));
    tempDirs.push(dir);
    const pdfPath = NodePath.join(dir, "sample.pdf");
    NodeFS.writeFileSync(pdfPath, createMinimalPdfBytes("Unpackaged Probe"));
    // Stand in for `node apps/server/src/bin.ts`, the plain-Node dev server.
    const serverEntry = NodePath.resolve(import.meta.dirname, "../../../../apps/server/src/bin.ts");
    const runningScript = process.argv.splice(1, 1, serverEntry);
    try {
      const { args, result } = await spawnPdfProbe({
        pdfPath,
        isExecutable: false,
        skipSynctex: true,
        expectText: "Unpackaged Probe",
      });
      expect(args[0]).toBe(serverEntry);
      expect(result.ok).toBe(true);
      expect(result.pageCount).toBe(1);
    } finally {
      process.argv.splice(1, 1, ...runningScript);
    }
  });

  it("kills a worker that overruns its time budget, even one that ignores SIGTERM", async () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "papilot-probe-test-"));
    tempDirs.push(dir);
    const entryPath = NodePath.join(dir, "hang.mjs");
    NodeFS.writeFileSync(
      entryPath,
      "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);\n",
    );

    await expect(
      spawnPdfProbe({
        executablePath: process.execPath,
        entryPath,
        isExecutable: false,
        pdfPath: NodePath.join(dir, "missing.pdf"),
        timeoutMs: 300,
      }),
    ).rejects.toThrow(/exceeded its 300 ms budget and was killed/);
  });
});
