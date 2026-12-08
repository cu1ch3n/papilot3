// @effect-diagnostics nodeBuiltinImport:off - Tests exercise the Node filesystem build boundary.

import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  auditShippedLicenses,
  classifySpdxLicenseExpression,
  generateThirdPartyLicenseManifest,
  isCopyleftLicenseExpression,
  readCopyleftAllowlist,
} from "./third-party-licenses.js";
import { isRuntimeExternalCliDependency } from "./cli-external-packages.js";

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

  it("fails closed on malformed SPDX expressions and unknown or missing licenses", async () => {
    for (const malformed of [
      "GPL-3.0-only OR",
      "MIT) AND GPL-3.0-only",
      "((MIT)",
      "MIT OR",
      "OR MIT",
      "MIT BSD-3-Clause",
      "MIT WITH",
      "",
      "UNKNOWN-CUSTOM-LICENSE",
      "SEE LICENSE IN README.md",
    ]) {
      expect(classifySpdxLicenseExpression(malformed).status, malformed).toBe("invalid");
      expect(isCopyleftLicenseExpression(malformed), malformed).toBe(true);
    }

    const fixture = await createFixture();
    await writeJson(NodePath.join(fixture.dependencyRoot, "package.json"), {
      name: "demo-dependency",
      version: "1.2.3",
      license: "GPL-3.0-only OR",
      main: "index.js",
    });

    await expect(
      generateThirdPartyLicenseManifest({
        configFile: fixture.configFile,
        bundleName: "web",
        disallowCopyleftLicenses: true,
        packageManifests: [{ bundle: "web", path: fixture.appManifest }],
      }),
    ).rejects.toThrow(/Invalid or unrecognized third-party license/s);
  });

  it("rejects packages declaring a permissive license while shipping exclusively copyleft notice text", async () => {
    const fixture = await createFixture();
    await NodeFSP.writeFile(
      NodePath.join(fixture.dependencyRoot, "LICENSE"),
      "GNU GENERAL PUBLIC LICENSE\nVersion 3, 29 June 2007\nCopyright (C) 2007 Free Software Foundation, Inc.\n",
      "utf8",
    );

    await expect(
      generateThirdPartyLicenseManifest({
        configFile: fixture.configFile,
        bundleName: "web",
        disallowCopyleftLicenses: true,
        packageManifests: [{ bundle: "web", path: fixture.appManifest }],
      }),
    ).rejects.toThrow(/undeclared copyleft text in notice/s);
  });

  it("rejects unresolved non-sibling optional dependencies whose licenses cannot be verified", async () => {
    const fixture = await createFixture();
    await writeJson(fixture.appManifest, {
      name: "fixture-app",
      dependencies: { "demo-dependency": "1.2.3" },
      optionalDependencies: { "uninstalled-mystery-optional": "1.0.0" },
    });

    await expect(
      generateThirdPartyLicenseManifest({
        configFile: fixture.configFile,
        bundleName: "server",
        disallowCopyleftLicenses: true,
        packageManifests: [{ bundle: "server", path: fixture.appManifest }],
      }),
    ).rejects.toThrow(/Unresolved dependency license check failed.*uninstalled-mystery-optional/s);
  });

  it("enforces the exact 4-entry copyleft allowlist and rejects any 5th copyleft component", async () => {
    const repoRoot = NodePath.resolve(import.meta.dirname, "../..");
    const allowlist = await readCopyleftAllowlist(
      NodePath.join(repoRoot, "third-party-copyleft-allowlist.json"),
    );
    expect(allowlist.entries.map((entry) => entry.id)).toEqual([
      "heic-to",
      "@breezystack/lamejs",
      "libatomic",
      "libffmpeg",
    ]);
    for (const entry of allowlist.entries) {
      expect(entry.version.length).toBeGreaterThan(0);
      expect(entry.license.length).toBeGreaterThan(0);
      expect(entry.reason.length).toBeGreaterThan(0);
      expect(entry.reason.toLowerCase()).not.toContain("pending");
    }

    // Any 5th copyleft component (not in the 4-entry allowlist) MUST fail.
    const fixture = await createFixture();
    const extraCopyleftRoot = NodePath.join(fixture.root, "node_modules", "fifth-copyleft-pkg");
    await writeJson(fixture.appManifest, {
      name: "fixture-app",
      dependencies: { "demo-dependency": "1.2.3", "fifth-copyleft-pkg": "1.0.0" },
    });
    await writeJson(NodePath.join(extraCopyleftRoot, "package.json"), {
      name: "fifth-copyleft-pkg",
      version: "1.0.0",
      license: "LGPL-2.1-only",
      main: "index.js",
    });
    await NodeFSP.writeFile(NodePath.join(extraCopyleftRoot, "index.js"), "export {};\n", "utf8");
    await NodeFSP.writeFile(
      NodePath.join(extraCopyleftRoot, "LICENSE"),
      "GNU LESSER GENERAL PUBLIC LICENSE Version 2.1\n",
      "utf8",
    );

    await expect(
      generateThirdPartyLicenseManifest({
        configFile: fixture.configFile,
        copyleftAllowlistFile: NodePath.join(repoRoot, "third-party-copyleft-allowlist.json"),
        bundleName: "web",
        disallowCopyleftLicenses: true,
        packageManifests: [{ bundle: "web", path: fixture.appManifest }],
      }),
    ).rejects.toThrow(/Disallowed copyleft license.*fifth-copyleft-pkg/s);
  });

  it("ships libatomic, libffmpeg, and full PDFium embedded library notices (including libpng) with exact versioned LGPL source links", async () => {
    const repoRoot = NodePath.resolve(import.meta.dirname, "../..");
    const webDistDir = NodePath.join(repoRoot, "apps/web/dist");
    const hasWebDist = await NodeFSP.access(NodePath.join(webDistDir, "third-party-licenses.json"))
      .then(() => true)
      .catch(() => false);

    const audited = await auditShippedLicenses({
      repoRoot,
      ...(hasWebDist ? { webDistDir } : {}),
    });

    // pdfium.wasm.LICENSE must inventory libpng and other embedded PDFium libraries.
    const pdfiumEntry = audited.manifest.entries.find(
      (entry) => entry.name === "PDFium WebAssembly runtime (pdfium.wasm)",
    );
    expect(pdfiumEntry?.noticeText).toContain("libpng");
    expect(pdfiumEntry?.noticeText).toContain("FreeType");
    expect(pdfiumEntry?.noticeText).toContain("HarfBuzz");
    expect(pdfiumEntry?.noticeText).toContain("OpenJPEG");

    // Approved native copyleft components must have shipped notices.
    const libatomic = audited.manifest.entries.find(
      (entry) => entry.kind === "custom" && entry.name === "libatomic",
    );
    expect(libatomic?.license).toBe("GPL-3.0-or-later WITH GCC-exception-3.1");
    expect(libatomic?.noticeText).toContain("GCC RUNTIME LIBRARY EXCEPTION");

    const libffmpeg = audited.manifest.entries.find(
      (entry) => entry.kind === "custom" && entry.name === "libffmpeg",
    );
    expect(libffmpeg?.license).toBe("LGPL-2.1-or-later");
    expect(libffmpeg?.noticeText).toContain("GNU LESSER GENERAL PUBLIC LICENSE");

    // LGPL packages must link to exact versioned source URLs, not bare repo homepages.
    const heicTo = audited.manifest.entries.find((entry) => entry.name === "heic-to");
    expect(heicTo?.version).toBe("1.5.2");
    expect(heicTo?.sourceUrl).toContain("1.5.2");
    expect(heicTo?.sourceUrl).not.toBe("https://github.com/hoppergee/heic-to");
    expect(heicTo?.noticeText).toContain("GNU LESSER GENERAL PUBLIC LICENSE");

    const lamejs = audited.manifest.entries.find((entry) => entry.name === "@breezystack/lamejs");
    expect(lamejs?.version).toBe("1.2.7");
    expect(lamejs?.sourceUrl).toContain("1.2.7");
    expect(lamejs?.sourceUrl).not.toBe("https://github.com/shijinyu/lamejs#readme");
    expect(lamejs?.noticeText).toContain("GNU LESSER GENERAL PUBLIC LICENSE");
    expect(isRuntimeExternalCliDependency("@breezystack/lamejs")).toBe(true);
  });
});
