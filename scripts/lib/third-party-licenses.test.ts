// @effect-diagnostics nodeBuiltinImport:off - Tests exercise the Node filesystem build boundary.

import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  generateThirdPartyLicenseManifest,
  isCopyleftLicenseExpression,
} from "./third-party-licenses.js";

const tempDirectories: string[] = [];

async function writeJson(path: string, value: unknown): Promise<void> {
  await NodeFSP.mkdir(NodePath.dirname(path), { recursive: true });
  await NodeFSP.writeFile(path, `${JSON.stringify(value)}\n`, "utf8");
}

async function createFixture(): Promise<{
  readonly appManifest: string;
  readonly configFile: string;
  readonly dependencyRoot: string;
  readonly root: string;
}> {
  const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3code-licenses-"));
  tempDirectories.push(root);
  const appManifest = NodePath.join(root, "package.json");
  const dependencyRoot = NodePath.join(root, "node_modules", "demo-dependency");
  const configFile = NodePath.join(root, "third-party-licenses.config.json");

  await writeJson(appManifest, {
    name: "fixture-app",
    dependencies: { "demo-dependency": "1.2.3" },
  });
  await writeJson(NodePath.join(dependencyRoot, "package.json"), {
    name: "demo-dependency",
    version: "1.2.3",
    license: "MIT",
    main: "index.js",
    repository: "example/demo-dependency",
  });
  await NodeFSP.writeFile(NodePath.join(dependencyRoot, "index.js"), "export {};\n", "utf8");
  await NodeFSP.writeFile(
    NodePath.join(dependencyRoot, "LICENSE"),
    "Demo MIT license text\n",
    "utf8",
  );
  await NodeFSP.writeFile(NodePath.join(root, "asset-notice.txt"), "Asset notice text\n", "utf8");
  await writeJson(configFile, {
    customNotices: [
      {
        name: "demo-asset",
        license: "CC-BY-4.0",
        noticeFile: "asset-notice.txt",
        bundles: ["assets", "web"],
      },
    ],
    packageOverrides: [],
  });
  return { appManifest, configFile, dependencyRoot, root };
}

afterEach(async () => {
  await Promise.all(
    tempDirectories
      .splice(0)
      .map((directory) => NodeFSP.rm(directory, { force: true, recursive: true })),
  );
});

describe("third-party license generation", () => {
  it("collects production packages and custom asset notices", async () => {
    const fixture = await createFixture();
    const manifest = await generateThirdPartyLicenseManifest({
      configFile: fixture.configFile,
      packageManifests: [{ bundle: "web", path: fixture.appManifest }],
    });

    expect(manifest).toEqual({
      schemaVersion: 1,
      entries: [
        {
          bundles: ["assets", "web"],
          kind: "custom",
          license: "CC-BY-4.0",
          name: "demo-asset",
          noticeText: "Asset notice text",
          sourceUrl: null,
          version: null,
        },
        {
          bundles: ["web"],
          kind: "package",
          license: "MIT",
          name: "demo-dependency",
          noticeText: "Demo MIT license text",
          sourceUrl: "https://github.com/example/demo-dependency",
          version: "1.2.3",
        },
      ],
    });
  });

  it("fails when a production package has no distributable notice text", async () => {
    const fixture = await createFixture();
    await NodeFSP.rm(NodePath.join(fixture.dependencyRoot, "LICENSE"));

    await expect(
      generateThirdPartyLicenseManifest({
        configFile: fixture.configFile,
        packageManifests: [{ bundle: "web", path: fixture.appManifest }],
      }),
    ).rejects.toThrow("does not include a license or notice file");
  });

  it("rejects disallowed packages in the emitted web module graph while allowing them on the server", async () => {
    const fixture = await createFixture();
    const serverOnlyRoot = NodePath.join(fixture.root, "node_modules", "server-only-pkg");
    const serverManifest = NodePath.join(fixture.root, "server-package.json");
    await writeJson(serverManifest, {
      name: "fixture-server",
      dependencies: { "server-only-pkg": "1.0.0" },
    });
    await writeJson(NodePath.join(serverOnlyRoot, "package.json"), {
      name: "server-only-pkg",
      version: "1.0.0",
      license: "MIT",
      main: "dist/index.js",
    });
    await NodeFSP.mkdir(NodePath.join(serverOnlyRoot, "dist"), { recursive: true });
    await NodeFSP.writeFile(NodePath.join(serverOnlyRoot, "dist/index.js"), "export {};\n", "utf8");
    await NodeFSP.writeFile(NodePath.join(serverOnlyRoot, "LICENSE"), "MIT notice\n", "utf8");

    const allowed = await generateThirdPartyLicenseManifest({
      configFile: fixture.configFile,
      bundleName: "web",
      bundledModuleIds: [NodePath.join(fixture.dependencyRoot, "index.js")],
      disallowedPackagesByBundle: { web: ["server-only-pkg"] },
      packageManifests: [
        { bundle: "web", path: fixture.appManifest },
        { bundle: "server", path: serverManifest },
      ],
    });
    expect(allowed.entries.find((entry) => entry.name === "server-only-pkg")?.bundles).toEqual([
      "server",
    ]);

    await expect(
      generateThirdPartyLicenseManifest({
        configFile: fixture.configFile,
        bundleName: "web",
        bundledModuleIds: [NodePath.join(serverOnlyRoot, "dist/index.js")],
        disallowedPackagesByBundle: { web: ["server-only-pkg"] },
        packageManifests: [
          { bundle: "web", path: fixture.appManifest },
          { bundle: "server", path: serverManifest },
        ],
      }),
    ).rejects.toThrow(/Disallowed third-party package.*server-only-pkg.*web/);
  });

  it("classifies SPDX copyleft expressions while permitting dual-licensed permissive OR options", () => {
    expect(isCopyleftLicenseExpression("AGPL-3.0-or-later")).toBe(true);
    expect(isCopyleftLicenseExpression("GPL-3.0-only")).toBe(true);
    expect(isCopyleftLicenseExpression("LGPL-2.1-or-later")).toBe(true);
    expect(isCopyleftLicenseExpression("MIT AND LGPL-3.0")).toBe(true);
    expect(isCopyleftLicenseExpression("(GPL-2.0-only OR LGPL-3.0-only)")).toBe(true);
    expect(isCopyleftLicenseExpression("(MIT OR GPL-3.0-or-later)")).toBe(false);
    expect(isCopyleftLicenseExpression("MIT AND BSD-3-Clause AND Apache-2.0")).toBe(false);
  });

  it("fails when any production dependency, bundled module, or custom WASM/asset is AGPL, GPL, or LGPL", async () => {
    for (const license of ["AGPL-3.0-or-later", "GPL-3.0-only", "LGPL-3.0-only"]) {
      const fixture = await createFixture();
      const copyleftRoot = NodePath.join(fixture.root, "node_modules", "copyleft-pkg");
      const serverManifest = NodePath.join(fixture.root, "server-package.json");
      await writeJson(serverManifest, {
        name: "fixture-server",
        dependencies: { "copyleft-pkg": "1.0.0" },
      });
      await writeJson(NodePath.join(copyleftRoot, "package.json"), {
        name: "copyleft-pkg",
        version: "1.0.0",
        license,
        main: "index.js",
      });
      await NodeFSP.writeFile(NodePath.join(copyleftRoot, "index.js"), "export {};\n", "utf8");
      await NodeFSP.writeFile(
        NodePath.join(copyleftRoot, "COPYING"),
        `${license} notice\n`,
        "utf8",
      );

      await expect(
        generateThirdPartyLicenseManifest({
          configFile: fixture.configFile,
          bundleName: "web",
          disallowCopyleftLicenses: true,
          packageManifests: [
            { bundle: "web", path: fixture.appManifest },
            { bundle: "server", path: serverManifest },
          ],
        }),
      ).rejects.toThrow(new RegExp(`Disallowed copyleft license.*copyleft-pkg.*${license}`, "s"));

      // Also rejects when introduced solely through bundledModuleIds.
      await expect(
        generateThirdPartyLicenseManifest({
          configFile: fixture.configFile,
          bundleName: "web",
          bundledModuleIds: [NodePath.join(copyleftRoot, "index.js")],
          disallowCopyleftLicenses: true,
          packageManifests: [{ bundle: "web", path: fixture.appManifest }],
        }),
      ).rejects.toThrow(/Disallowed copyleft license.*copyleft-pkg/s);
    }

    // Also rejects copyleft custom assets / WASM notices.
    const assetFixture = await createFixture();
    await writeJson(assetFixture.configFile, {
      customNotices: [
        {
          name: "fake-copyleft.wasm",
          license: "AGPL-3.0-or-later",
          noticeFile: "asset-notice.txt",
          bundles: ["server", "desktop"],
        },
      ],
      packageOverrides: [],
    });
    await expect(
      generateThirdPartyLicenseManifest({
        configFile: assetFixture.configFile,
        bundleName: "server",
        disallowCopyleftLicenses: true,
        packageManifests: [{ bundle: "server", path: assetFixture.appManifest }],
      }),
    ).rejects.toThrow(/Disallowed copyleft license.*fake-copyleft\.wasm.*AGPL-3\.0-or-later/s);
  });

  it("includes PDFium and SyncTeX/zlib notices and enforces zero copyleft in Papilot server notices", async () => {
    const repoRoot = NodePath.resolve(import.meta.dirname, "../..");
    const manifest = await generateThirdPartyLicenseManifest({
      configFile: NodePath.join(repoRoot, "third-party-licenses.config.json"),
      bundleName: "server",
      disallowCopyleftLicenses: true,
      packageManifests: [
        { bundle: "server", path: NodePath.join(repoRoot, "papilot/server/package.json") },
      ],
    });

    const pdfiumNotice = manifest.entries.find(
      (entry) => entry.name === "PDFium WebAssembly runtime (pdfium.wasm)",
    );
    expect(pdfiumNotice).toBeDefined();
    expect(pdfiumNotice?.bundles).toEqual(["desktop", "server"]);
    expect(pdfiumNotice?.noticeText).toContain("PDFium Authors");
    expect(pdfiumNotice?.noticeText).toContain("Apache License");

    const synctex = manifest.entries.find(
      (entry) => entry.name === "SyncTeX parser (synctex.wasm) and zlib",
    );
    expect(synctex).toBeDefined();
    expect(synctex?.bundles).toEqual(["desktop", "server"]);
    expect(synctex?.noticeText).toContain("jerome DOT laurens");
    expect(synctex?.noticeText).toContain("Jean-loup Gailly and Mark Adler");

    const engine = manifest.entries.find((entry) => entry.name === "@papilot/engine");
    expect(engine?.noticeText).toContain("Copyright (c) 2026 Cui Chen");
    expect(engine?.noticeText).toContain("Copyright (c) 2026 Papilot contributors");

    const embedPdfium = manifest.entries.find((entry) => entry.name === "@embedpdf/pdfium");
    expect(embedPdfium?.bundles).toEqual(["server"]);

    const crossSpawnEntry = manifest.entries.find((entry) => entry.name === "cross-spawn");
    expect(crossSpawnEntry?.bundles).toEqual(["server"]);

    expect(manifest.entries.find((entry) => entry.name === "mupdf")).toBeUndefined();
  });
});
