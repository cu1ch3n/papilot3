// @effect-diagnostics nodeBuiltinImport:off globalConsole:off -- Standalone CI helper script that packs desktop dist outputs into app.asar for identity scanning.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  renderGnomeCaptureFeedback,
  renderGnomeCaptureService,
  renderGnomeExtensionMetadata,
} from "../../packages/shared/src/branding.ts";
import { PAPILOT_BRANDING } from "../branding/src/index.ts";

interface AsarHeaderNode {
  files?: Record<string, AsarHeaderNode>;
  size?: number;
  offset?: string;
}

function writeAsarArchive(stageDir: string, outPath: string): number {
  const chunks: Array<Buffer> = [];
  let offset = 0;
  let fileCount = 0;

  const buildNode = (dir: string): AsarHeaderNode => {
    const files: Record<string, AsarHeaderNode> = {};
    const entries = NodeFS.readdirSync(dir, { withFileTypes: true }).toSorted((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
      const fullPath = NodePath.join(dir, entry.name);
      if (entry.isDirectory()) {
        files[entry.name] = buildNode(fullPath);
      } else if (entry.isFile()) {
        const data = NodeFS.readFileSync(fullPath);
        files[entry.name] = { size: data.byteLength, offset: String(offset) };
        chunks.push(data);
        offset += data.byteLength;
        fileCount += 1;
      }
    }
    return { files };
  };

  const headerJson = Buffer.from(JSON.stringify(buildNode(stageDir)), "utf8");
  const pad = (4 - (headerJson.byteLength % 4)) % 4;
  const headerPickleSize = 8 + headerJson.byteLength + pad;
  const header = Buffer.alloc(8 + headerPickleSize);
  header.writeUInt32LE(4, 0);
  header.writeUInt32LE(headerPickleSize, 4);
  header.writeUInt32LE(4 + headerJson.byteLength + pad, 8);
  header.writeUInt32LE(headerJson.byteLength, 12);
  headerJson.copy(header, 16);

  NodeFS.mkdirSync(NodePath.dirname(outPath), { recursive: true });
  NodeFS.writeFileSync(outPath, Buffer.concat([header, ...chunks]));
  return fileCount;
}

export async function packDesktopAsarForVerification(options: {
  readonly cwd?: string;
  readonly outPath: string;
}): Promise<{ readonly outPath: string; readonly fileCount: number }> {
  const cwd = options.cwd ?? process.cwd();
  const distElectronDir = NodePath.join(cwd, "apps/desktop/dist-electron");
  const webDistDir = NodePath.join(cwd, "apps/web/dist");
  const gnomeSourceDir = NodePath.join(cwd, "apps/desktop/gnome-extension");
  const desktopPkgPath = NodePath.join(cwd, "apps/desktop/package.json");

  for (const requiredDir of [distElectronDir, webDistDir, gnomeSourceDir]) {
    if (!NodeFS.existsSync(requiredDir)) {
      throw new Error(`Required desktop build output is missing: ${requiredDir}`);
    }
  }

  const stageDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "papilot-ci-asar-"));
  try {
    const desktopPkg = JSON.parse(NodeFS.readFileSync(desktopPkgPath, "utf8")) as Record<
      string,
      unknown
    >;
    const stagedPkg = {
      name: desktopPkg.name,
      version: desktopPkg.version,
      private: true,
      type: desktopPkg.type,
      main: desktopPkg.main,
      productName: PAPILOT_BRANDING.desktop.productName,
    };
    NodeFS.writeFileSync(
      NodePath.join(stageDir, "package.json"),
      `${JSON.stringify(stagedPkg, null, 2)}\n`,
      "utf8",
    );

    NodeFS.cpSync(distElectronDir, NodePath.join(stageDir, "dist-electron"), { recursive: true });
    NodeFS.cpSync(webDistDir, NodePath.join(stageDir, "client"), { recursive: true });

    const stagedGnomeDir = NodePath.join(stageDir, "gnome-extension");
    NodeFS.mkdirSync(stagedGnomeDir, { recursive: true });
    for (const entry of NodeFS.readdirSync(gnomeSourceDir)) {
      const src = NodePath.join(gnomeSourceDir, entry);
      const dst = NodePath.join(stagedGnomeDir, entry);
      if (!NodeFS.statSync(src).isFile()) continue;
      if (entry === "captureService.js") {
        NodeFS.writeFileSync(
          dst,
          renderGnomeCaptureService(NodeFS.readFileSync(src, "utf8"), PAPILOT_BRANDING),
          "utf8",
        );
      } else if (entry === "captureFeedback.js") {
        NodeFS.writeFileSync(
          dst,
          renderGnomeCaptureFeedback(NodeFS.readFileSync(src, "utf8"), PAPILOT_BRANDING),
          "utf8",
        );
      } else if (entry === "metadata.json") {
        NodeFS.writeFileSync(
          dst,
          renderGnomeExtensionMetadata(NodeFS.readFileSync(src, "utf8"), PAPILOT_BRANDING),
          "utf8",
        );
      } else {
        NodeFS.copyFileSync(src, dst);
      }
    }

    const resolvedOut = NodePath.resolve(cwd, options.outPath);
    const fileCount = writeAsarArchive(stageDir, resolvedOut);
    return { outPath: resolvedOut, fileCount };
  } finally {
    NodeFS.rmSync(stageDir, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const outIdx = args.indexOf("--out");
  const outPath =
    outIdx >= 0 && args[outIdx + 1]
      ? args[outIdx + 1]!
      : NodePath.join(NodeOS.tmpdir(), "papilot-desktop-app.asar");
  const result = await packDesktopAsarForVerification({ outPath });
  console.log(`Packed desktop ASAR (${result.fileCount} files): ${result.outPath}`);
}
