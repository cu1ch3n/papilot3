// @effect-diagnostics nodeBuiltinImport:off - Tests exercise the Node filesystem build boundary.

import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  auditMobileNativeModulesOnly,
  auditShippedArtifactDir,
  auditShippedLicenses,
  classifySpdxLicenseExpression,
  createMobileBundleLicenseGuard,
  expoStringToUuid,
  generateThirdPartyLicenseManifest,
  isCopyleftLicenseExpression,
  isPinnedLgplSourceUrl,
  parseNodeModulesSourceMapPath,
  readCopyleftAllowlist,
  resolveExpoAutolinkingEntry,
  verifyMobileBundleAuditManifest,
  writeMobileBundleAuditManifest,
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
    expect(lamejs?.sourceUrl).toMatch(/\/tree\/[0-9a-f]{40}\//);
    expect(lamejs?.sourceUrl).not.toContain("registry.npmjs.org");
    expect(lamejs?.sourceUrl).not.toBe("https://github.com/shijinyu/lamejs#readme");
    expect(lamejs?.noticeText).toContain("GNU LESSER GENERAL PUBLIC LICENSE");
    expect(isRuntimeExternalCliDependency("@breezystack/lamejs")).toBe(true);
  });

  it("classifies MPL/EPL/CDDL/EUPL as copyleft, validates SPDX WITH exceptions, and enforces allowlist bundles (HIGH 6)", async () => {
    for (const weakCopyleft of [
      "MPL-2.0",
      "MPL-1.1",
      "EPL-2.0",
      "CDDL-1.0",
      "EUPL-1.2",
      "CPL-1.0",
    ]) {
      expect(classifySpdxLicenseExpression(weakCopyleft).status, weakCopyleft).toBe("copyleft");
      expect(isCopyleftLicenseExpression(weakCopyleft), weakCopyleft).toBe(true);
    }
    // Dual-licensed MPL OR Apache-2.0 stays permissive via the Apache-2.0 branch.
    expect(classifySpdxLicenseExpression("(MPL-2.0 OR Apache-2.0)").status).toBe("permissive");

    // WITH exceptions must be validated against the official SPDX exception list.
    expect(classifySpdxLicenseExpression("MIT WITH nonexistent-exception").status).toBe("invalid");
    expect(isCopyleftLicenseExpression("MIT WITH nonexistent-exception")).toBe(true);
    expect(classifySpdxLicenseExpression("Apache-2.0 WITH LLVM-exception").status).toBe(
      "permissive",
    );
    expect(classifySpdxLicenseExpression("GPL-3.0-or-later WITH GCC-exception-3.1").status).toBe(
      "copyleft",
    );

    // Allowlist matcher must enforce declared bundles: heic-to is allowlisted ONLY for ["web"].
    const repoRoot = NodePath.resolve(import.meta.dirname, "../..");
    const fixture = await createFixture();
    const heicRoot = NodePath.join(fixture.root, "node_modules", "heic-to");
    const serverManifest = NodePath.join(fixture.root, "server-package.json");
    await writeJson(serverManifest, {
      name: "fixture-server",
      dependencies: { "heic-to": "1.5.2" },
    });
    await writeJson(NodePath.join(heicRoot, "package.json"), {
      name: "heic-to",
      version: "1.5.2",
      license: "LGPL-3.0",
      main: "index.js",
    });
    await NodeFSP.writeFile(NodePath.join(heicRoot, "index.js"), "export {};\n", "utf8");
    await NodeFSP.writeFile(
      NodePath.join(heicRoot, "LICENSE"),
      "GNU LESSER GENERAL PUBLIC LICENSE Version 3\n",
      "utf8",
    );
    await expect(
      generateThirdPartyLicenseManifest({
        configFile: fixture.configFile,
        copyleftAllowlistFile: NodePath.join(repoRoot, "third-party-copyleft-allowlist.json"),
        bundleName: "server",
        disallowCopyleftLicenses: true,
        packageManifests: [{ bundle: "server", path: serverManifest }],
      }),
    ).rejects.toThrow(/Disallowed copyleft license.*heic-to/s);
  });

  it("rejects an unlisted copyleft WASM planted in web, server, SEA, CLI archive, and desktop artifact paths (HIGH 1)", async () => {
    const repoRoot = NodePath.resolve(import.meta.dirname, "../..");

    const realHeicRoot = await NodeFSP.realpath(
      NodePath.join(repoRoot, "apps/web/node_modules/heic-to"),
    );
    const realHeicLicense = await NodeFSP.readFile(NodePath.join(realHeicRoot, "LICENSE"), "utf8");

    const makeValidWebDir = async (dir: string) => {
      await NodeFSP.mkdir(NodePath.join(dir, "assets"), { recursive: true });
      await writeJson(NodePath.join(dir, "third-party-licenses.json"), {
        schemaVersion: 1,
        entries: [
          {
            bundles: ["web"],
            kind: "package",
            license: "LGPL-3.0",
            name: "heic-to",
            noticeText: realHeicLicense,
            sourceUrl: "https://registry.npmjs.org/heic-to/-/heic-to-1.5.2.tgz",
            version: "1.5.2",
          },
        ],
      });
      await NodeFSP.copyFile(
        NodePath.join(realHeicRoot, "dist/csp/heic-to.js"),
        NodePath.join(dir, "assets/heic-to-1.5.2.js"),
      );
    };

    const plantUnlistedCopyleftWasm = async (dir: string) => {
      await NodeFSP.mkdir(dir, { recursive: true });
      await NodeFSP.writeFile(
        NodePath.join(dir, "unlisted.wasm"),
        Uint8Array.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]),
      );
      await NodeFSP.writeFile(
        NodePath.join(dir, "unlisted.wasm.LICENSE"),
        "SPDX-License-Identifier: GPL-3.0-only\nGNU GENERAL PUBLIC LICENSE Version 3\n",
        "utf8",
      );
    };

    const makeValidServerWasm = async (dir: string) => {
      await NodeFSP.mkdir(dir, { recursive: true });
      for (const wasm of ["pdfium.wasm", "synctex.wasm"]) {
        await NodeFSP.writeFile(
          NodePath.join(dir, wasm),
          Uint8Array.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]),
        );
        await NodeFSP.writeFile(
          NodePath.join(dir, `${wasm}.LICENSE`),
          "SPDX-License-Identifier: MIT\nMIT License\n",
          "utf8",
        );
      }
    };

    const makeValidNodeModules = async (nmDir: string) => {
      const pkgDir = NodePath.join(nmDir, "mit-runtime-dep");
      await writeJson(NodePath.join(pkgDir, "package.json"), {
        name: "mit-runtime-dep",
        version: "1.0.0",
        license: "MIT",
      });
    };

    const makeValidBundleDir = async (
      root: string,
      bundle: "web" | "server" | "sea" | "cli-archive" | "desktop",
    ) => {
      if (bundle === "web") {
        await makeValidWebDir(root);
      } else if (bundle === "server") {
        await makeValidServerWasm(root);
        await NodeFSP.writeFile(NodePath.join(root, "bin.mjs"), "export {};\n", "utf8");
      } else if (bundle === "sea") {
        await makeValidServerWasm(root);
        await NodeFSP.writeFile(NodePath.join(root, "binMain.mjs"), "export {};\n", "utf8");
      } else if (bundle === "cli-archive") {
        await makeValidWebDir(NodePath.join(root, "client"));
        await makeValidNodeModules(NodePath.join(root, "node_modules"));
        await NodeFSP.writeFile(NodePath.join(root, "t3"), "#!/bin/sh\n", "utf8");
      } else if (bundle === "desktop") {
        await makeValidWebDir(NodePath.join(root, "apps/web/dist"));
        await makeValidServerWasm(NodePath.join(root, "apps/server/dist"));
        await NodeFSP.writeFile(
          NodePath.join(root, "apps/server/dist/bin.mjs"),
          "export {};\n",
          "utf8",
        );
        await makeValidNodeModules(NodePath.join(root, "node_modules"));
      }
    };

    for (const bundle of ["web", "server", "sea", "cli-archive", "desktop"] as const) {
      const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), `t3-audit-${bundle}-`));
      tempDirectories.push(root);
      await makeValidBundleDir(root, bundle);
      // Baseline passes before planting the unlisted copyleft WASM.
      await expect(
        auditShippedArtifactDir({ artifactDir: root, bundle, repoRoot }),
      ).resolves.toBeDefined();

      const plantTarget =
        bundle === "web"
          ? NodePath.join(root, "assets")
          : bundle === "desktop"
            ? NodePath.join(root, "apps/server/dist")
            : root;
      await plantUnlistedCopyleftWasm(plantTarget);
      await expect(
        auditShippedArtifactDir({ artifactDir: root, bundle, repoRoot }),
        `bundle=${bundle} must fail on unlisted copyleft WASM`,
      ).rejects.toThrow(/copyleft|Unlisted WASM|no matching notice/i);
    }

    // Reject empty directories in ALL modes (never pass an empty staging dir).
    for (const bundle of ["web", "server", "sea", "cli-archive", "desktop", "mobile"] as const) {
      const emptyDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), `t3-empty-${bundle}-`));
      tempDirectories.push(emptyDir);
      await expect(
        auditShippedArtifactDir({ artifactDir: emptyDir, bundle, repoRoot }),
        `empty dir must fail for bundle=${bundle}`,
      ).rejects.toThrow(/empty|missing/i);
    }

    // Reject an embedded client/ dir missing third-party-licenses.json (never silently skip).
    const missingManifestServer = await NodeFSP.mkdtemp(
      NodePath.join(NodeOS.tmpdir(), "t3-missing-web-manifest-"),
    );
    tempDirectories.push(missingManifestServer);
    await makeValidBundleDir(missingManifestServer, "server");
    await NodeFSP.mkdir(NodePath.join(missingManifestServer, "client"), { recursive: true });
    await NodeFSP.writeFile(
      NodePath.join(missingManifestServer, "client/index.html"),
      "<html></html>",
      "utf8",
    );
    await expect(
      auditShippedArtifactDir({
        artifactDir: missingManifestServer,
        bundle: "server",
        repoRoot,
      }),
    ).rejects.toThrow(/missing third-party-licenses\.json/i);

    // Reject nested node_modules copyleft child inside an MIT parent in all 4 non-web modes.
    for (const bundle of ["server", "sea", "cli-archive", "desktop"] as const) {
      const nestedRoot = await NodeFSP.mkdtemp(
        NodePath.join(NodeOS.tmpdir(), `t3-nested-mpl-${bundle}-`),
      );
      tempDirectories.push(nestedRoot);
      await makeValidBundleDir(nestedRoot, bundle);
      const nestedChildDir = NodePath.join(
        nestedRoot,
        "node_modules",
        "mit-parent",
        "node_modules",
        "mpl-only-child",
      );
      await writeJson(NodePath.join(nestedRoot, "node_modules/mit-parent/package.json"), {
        name: "mit-parent",
        version: "1.0.0",
        license: "MIT",
      });
      await writeJson(NodePath.join(nestedChildDir, "package.json"), {
        name: "mpl-only-child",
        version: "2.0.0",
        license: "MPL-2.0",
      });
      await expect(
        auditShippedArtifactDir({ artifactDir: nestedRoot, bundle, repoRoot }),
        `nested MPL child must fail for bundle=${bundle}`,
      ).rejects.toThrow(/Disallowed copyleft.*mpl-only-child/i);
    }

    // Reject allowlisted copyleft packages with missing/null version in both staged node_modules
    // and manifest generation.
    const nullVerRoot = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-null-ver-"));
    tempDirectories.push(nullVerRoot);
    await makeValidBundleDir(nullVerRoot, "cli-archive");
    await writeJson(NodePath.join(nullVerRoot, "node_modules/@breezystack/lamejs/package.json"), {
      name: "@breezystack/lamejs",
      license: "LGPL-3.0",
      module: "dist/lamejs.js",
    });
    await NodeFSP.mkdir(NodePath.join(nullVerRoot, "node_modules/@breezystack/lamejs/dist"), {
      recursive: true,
    });
    await NodeFSP.writeFile(
      NodePath.join(nullVerRoot, "node_modules/@breezystack/lamejs/dist/lamejs.js"),
      "// line\n".repeat(1200),
      "utf8",
    );
    await expect(
      auditShippedArtifactDir({ artifactDir: nullVerRoot, bundle: "cli-archive", repoRoot }),
    ).rejects.toThrow(/Disallowed copyleft.*@breezystack\/lamejs/i);

    const nullManifestDir = await NodeFSP.mkdtemp(
      NodePath.join(NodeOS.tmpdir(), "t3-null-manifest-"),
    );
    tempDirectories.push(nullManifestDir);
    await makeValidWebDir(nullManifestDir);
    await writeJson(NodePath.join(nullManifestDir, "third-party-licenses.json"), {
      schemaVersion: 1,
      entries: [
        {
          bundles: ["web"],
          kind: "package",
          license: "LGPL-3.0",
          name: "heic-to",
          noticeText: "GNU LESSER GENERAL PUBLIC LICENSE Version 3",
          sourceUrl: "https://registry.npmjs.org/heic-to/-/heic-to-1.5.2.tgz",
          version: null,
        },
      ],
    });
    await expect(
      auditShippedArtifactDir({ artifactDir: nullManifestDir, bundle: "web", repoRoot }),
    ).rejects.toThrow(/Disallowed copyleft.*heic-to/is);

    // Reject unmanifested directories (missing package.json) under node_modules/ and @scope/ (HIGH 4).
    const unmanifestedRoot = await NodeFSP.mkdtemp(
      NodePath.join(NodeOS.tmpdir(), "t3-unmanifested-nm-"),
    );
    tempDirectories.push(unmanifestedRoot);
    await makeValidBundleDir(unmanifestedRoot, "cli-archive");
    const unmanifestedPkgDir = NodePath.join(unmanifestedRoot, "node_modules/rogue-no-pkgjson");
    await NodeFSP.mkdir(unmanifestedPkgDir, { recursive: true });
    await NodeFSP.writeFile(
      NodePath.join(unmanifestedPkgDir, "index.js"),
      "module.exports = {};\n",
      "utf8",
    );
    await NodeFSP.writeFile(
      NodePath.join(unmanifestedPkgDir, "LICENSE"),
      "Mozilla Public License Version 2.0\n",
      "utf8",
    );
    await expect(
      auditShippedArtifactDir({ artifactDir: unmanifestedRoot, bundle: "cli-archive", repoRoot }),
    ).rejects.toThrow(/missing package\.json/i);

    await NodeFSP.rm(unmanifestedPkgDir, { recursive: true, force: true });
    const unmanifestedScopedDir = NodePath.join(unmanifestedRoot, "node_modules/@rogue/no-pkgjson");
    await NodeFSP.mkdir(unmanifestedScopedDir, { recursive: true });
    await NodeFSP.writeFile(
      NodePath.join(unmanifestedScopedDir, "index.js"),
      "module.exports = {};\n",
      "utf8",
    );
    await expect(
      auditShippedArtifactDir({ artifactDir: unmanifestedRoot, bundle: "cli-archive", repoRoot }),
    ).rejects.toThrow(/missing package\.json/i);
  });

  it("audits shipped Expo mobile exports without allowlisting build-time lightningcss and guards Metro bundling (HIGH 1, HIGH 2 & HIGH 5)", async () => {
    const repoRoot = NodePath.resolve(import.meta.dirname, "../..");

    // Allowlist must stay strictly at the 4 approved entries (no lightningcss entry).
    const allowlist = await readCopyleftAllowlist(
      NodePath.join(repoRoot, "third-party-copyleft-allowlist.json"),
    );
    expect(allowlist.entries.map((e) => e.id).sort()).toEqual([
      "@breezystack/lamejs",
      "heic-to",
      "libatomic",
      "libffmpeg",
    ]);

    const mobileFixture = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-mobile-audit-"));
    tempDirectories.push(mobileFixture);
    const mobileProj = NodePath.join(mobileFixture, "mobile-proj");
    const exportDir = NodePath.join(mobileFixture, "dist");
    await writeJson(NodePath.join(mobileProj, "package.json"), {
      name: "fixture-mobile",
      dependencies: {
        "mit-runtime-ui": "1.0.0",
        // Build-time CSS compiler present in node_modules but NOT bundled into shipped JS.
        lightningcss: "1.33.0",
      },
    });
    await writeJson(NodePath.join(mobileProj, "node_modules/mit-runtime-ui/package.json"), {
      name: "mit-runtime-ui",
      version: "1.0.0",
      license: "MIT",
    });
    await NodeFSP.writeFile(
      NodePath.join(mobileProj, "node_modules/mit-runtime-ui/index.js"),
      "export const ui = 1;\n",
      "utf8",
    );
    await writeJson(NodePath.join(mobileProj, "node_modules/lightningcss/package.json"), {
      name: "lightningcss",
      version: "1.33.0",
      license: "MPL-2.0",
    });
    await NodeFSP.writeFile(
      NodePath.join(mobileProj, "node_modules/lightningcss/index.js"),
      "export const css = 1;\n",
      "utf8",
    );

    const jsDir = NodePath.join(exportDir, "_expo/static/js/ios");
    await NodeFSP.mkdir(jsDir, { recursive: true });
    await NodeFSP.writeFile(NodePath.join(jsDir, "entry-abc.hbc"), "hermes-bytecode", "utf8");

    // Export missing source maps must fail closed.
    await expect(
      auditShippedArtifactDir({
        artifactDir: exportDir,
        bundle: "mobile",
        repoRoot,
        mobileProjectDir: mobileProj,
      }),
    ).rejects.toThrow(/missing bundle source maps/i);

    // Export whose source map only bundles permissive runtime packages PASSES even with lightningcss installed.
    await writeJson(NodePath.join(jsDir, "entry-abc.hbc.map"), {
      version: 3,
      sources: [NodePath.join(mobileProj, "node_modules/mit-runtime-ui/index.js")],
      names: [],
      mappings: "AAAA",
    });
    await expect(
      auditShippedArtifactDir({
        artifactDir: exportDir,
        bundle: "mobile",
        repoRoot,
        mobileProjectDir: mobileProj,
      }),
    ).resolves.toBeDefined();

    // If lightningcss (or any copyleft package) enters the shipped bundle source map, audit MUST FAIL.
    await writeJson(NodePath.join(jsDir, "entry-abc.hbc.map"), {
      version: 3,
      sources: [
        NodePath.join(mobileProj, "node_modules/mit-runtime-ui/index.js"),
        NodePath.join(mobileProj, "node_modules/lightningcss/index.js"),
      ],
      names: [],
      mappings: "AAAA",
    });
    await expect(
      auditShippedArtifactDir({
        artifactDir: exportDir,
        bundle: "mobile",
        repoRoot,
        mobileProjectDir: mobileProj,
      }),
    ).rejects.toThrow(/Disallowed copyleft.*lightningcss/i);

    // Metro per-module guard allows permissive runtime modules and rejects bundled copyleft modules
    // on EVERY call (never caches failed packages after throwing once).
    const guard = await createMobileBundleLicenseGuard({ repoRoot });
    expect(() =>
      guard.checkModulePath(NodePath.join(mobileProj, "node_modules/mit-runtime-ui/index.js")),
    ).not.toThrow();
    expect(() =>
      guard.checkModulePath(NodePath.join(mobileProj, "node_modules/lightningcss/index.js")),
    ).toThrow(/Disallowed copyleft.*lightningcss/i);
    expect(() =>
      guard.checkModulePath(NodePath.join(mobileProj, "node_modules/lightningcss/index.js")),
    ).toThrow(/Disallowed copyleft.*lightningcss/i);

    // 1:1 bundle-to-map matching: an iOS bundle missing its own .map alongside an Android .map
    // with 0 sources must FAIL (never pass because another .map exists).
    const mismatchExport = NodePath.join(mobileFixture, "mismatch-dist");
    const iosMismatchDir = NodePath.join(mismatchExport, "_expo/static/js/ios");
    const androidMismatchDir = NodePath.join(mismatchExport, "_expo/static/js/android");
    await NodeFSP.mkdir(iosMismatchDir, { recursive: true });
    await NodeFSP.mkdir(androidMismatchDir, { recursive: true });
    await NodeFSP.writeFile(NodePath.join(iosMismatchDir, "entry-ios.hbc"), "bytecode", "utf8");
    await writeJson(NodePath.join(androidMismatchDir, "entry-android.hbc.map"), {
      version: 3,
      sources: [],
      names: [],
      mappings: "",
    });
    await expect(
      auditShippedArtifactDir({
        artifactDir: mismatchExport,
        bundle: "mobile",
        repoRoot,
        mobileProjectDir: mobileProj,
      }),
    ).rejects.toThrow(/missing its companion source map/i);

    // Empty `sources: []` on a bundle's companion map must also FAIL closed.
    await writeJson(NodePath.join(iosMismatchDir, "entry-ios.hbc.map"), {
      version: 3,
      sources: [],
      names: [],
      mappings: "",
    });
    await expect(
      auditShippedArtifactDir({
        artifactDir: mismatchExport,
        bundle: "mobile",
        repoRoot,
        mobileProjectDir: mobileProj,
      }),
    ).rejects.toThrow(/has no source entries/i);

    // Transitive native-only MPL module (not in JS source map, pulled transitively via a MIT dep)
    // must FAIL the mobile audit (verifies native module scanning is enforced transitively).
    const nativeFixtureProj = NodePath.join(mobileFixture, "native-trans-proj");
    const nativeExportDir = NodePath.join(mobileFixture, "native-trans-dist");
    await writeJson(NodePath.join(nativeFixtureProj, "package.json"), {
      name: "native-trans-mobile",
      dependencies: { "mit-js-wrapper": "1.0.0" },
    });
    await writeJson(NodePath.join(nativeFixtureProj, "node_modules/mit-js-wrapper/package.json"), {
      name: "mit-js-wrapper",
      version: "1.0.0",
      license: "MIT",
      dependencies: { "mpl-transitive-native": "1.0.0" },
    });
    await NodeFSP.writeFile(
      NodePath.join(nativeFixtureProj, "node_modules/mit-js-wrapper/index.js"),
      "export const ok = true;\n",
      "utf8",
    );
    await writeJson(
      NodePath.join(nativeFixtureProj, "node_modules/mpl-transitive-native/package.json"),
      {
        name: "mpl-transitive-native",
        version: "1.0.0",
        license: "MPL-2.0",
      },
    );
    await writeJson(
      NodePath.join(
        nativeFixtureProj,
        "node_modules/mpl-transitive-native/expo-module.config.json",
      ),
      { platforms: ["ios", "android"] },
    );
    const nativeJsDir = NodePath.join(nativeExportDir, "_expo/static/js/ios");
    await NodeFSP.mkdir(nativeJsDir, { recursive: true });
    await NodeFSP.writeFile(NodePath.join(nativeJsDir, "entry.hbc"), "bytecode", "utf8");
    await writeJson(NodePath.join(nativeJsDir, "entry.hbc.map"), {
      version: 3,
      sources: [NodePath.join(nativeFixtureProj, "node_modules/mit-js-wrapper/index.js")],
      names: [],
      mappings: "AAAA",
    });
    await expect(
      auditShippedArtifactDir({
        artifactDir: nativeExportDir,
        bundle: "mobile",
        repoRoot,
        mobileProjectDir: nativeFixtureProj,
      }),
    ).rejects.toThrow(/Disallowed copyleft.*mpl-transitive-native/i);

    // Behavioural CLI check: apps/mobile/scripts/audit-mobile-export.mts fails on the bad export.
    const cliAuditRes = NodeChildProcess.spawnSync(
      process.execPath,
      [NodePath.join(repoRoot, "apps/mobile/scripts/audit-mobile-export.mts"), exportDir],
      { cwd: NodePath.join(repoRoot, "apps/mobile"), encoding: "utf8" },
    );
    expect(cliAuditRes.status).not.toBe(0);
    expect(`${cliAuditRes.stdout}\n${cliAuditRes.stderr}`).toMatch(
      /Disallowed copyleft.*lightningcss/i,
    );
  });

  it("resolves real in-worktree pnpm /node_modules/.pnpm/ source maps and audits real apps/mobile Expo autolinked modules (HIGH 1 & HIGH 2)", async () => {
    const repoRoot = NodePath.resolve(import.meta.dirname, "../..");
    const mobileFixture = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-mobile-pnpm-"));
    tempDirectories.push(mobileFixture);

    const pnpmEntries = await NodeFSP.readdir(NodePath.join(repoRoot, "node_modules/.pnpm"));
    const schedulerPnpmDir = pnpmEntries.find((entry) => entry.startsWith("scheduler@"));
    const manifestsPnpmDir = pnpmEntries.find((entry) => entry.startsWith("expo-manifests@"));
    expect(schedulerPnpmDir).toBeDefined();
    expect(manifestsPnpmDir).toBeDefined();
    const realPnpmExport = NodePath.join(mobileFixture, "pnpm-dist");
    const realPnpmJsDir = NodePath.join(realPnpmExport, "_expo/static/js/ios");
    await NodeFSP.mkdir(realPnpmJsDir, { recursive: true });
    await NodeFSP.writeFile(NodePath.join(realPnpmJsDir, "entry-real.hbc"), "bytecode", "utf8");
    await writeJson(NodePath.join(realPnpmJsDir, "entry-real.hbc.map"), {
      version: 3,
      sources: [
        `/node_modules/.pnpm/${schedulerPnpmDir}/node_modules/scheduler/index.js`,
        `/node_modules/.pnpm/${manifestsPnpmDir}/node_modules/expo-manifests/build/index.js`,
      ],
      names: [],
      mappings: "AAAA",
    });
    await expect(
      auditShippedArtifactDir({
        artifactDir: realPnpmExport,
        bundle: "mobile",
        repoRoot,
        mobileProjectDir: NodePath.join(repoRoot, "apps/mobile"),
        platform: "ios",
      }),
    ).resolves.toBeDefined();
  });

  it("pins @breezystack/lamejs notice to an upstream commit matching pnpm-lock.yaml and verifies dist/lamejs.js hash and LGPL notices (HIGH 6 & MEDIUM 8)", async () => {
    const repoRoot = NodePath.resolve(import.meta.dirname, "../..");
    const lockfile = await NodeFSP.readFile(NodePath.join(repoRoot, "pnpm-lock.yaml"), "utf8");
    const lockMatch = /'@breezystack\/lamejs@([^']+)':/.exec(lockfile);
    expect(lockMatch).not.toBeNull();
    const lockVersion = lockMatch![1]!;

    const licenseText = await NodeFSP.readFile(
      NodePath.join(repoRoot, "scripts/licenses/lamejs.LICENSE"),
      "utf8",
    );
    const sourceLine = /^Source:\s*(\S+)/m.exec(licenseText);
    expect(sourceLine).not.toBeNull();
    const sourceUrl = sourceLine![1]!;
    expect(isPinnedLgplSourceUrl(sourceUrl, lockVersion, { allowNpmTarball: false })).toBe(true);
    expect(sourceUrl).not.toContain("registry.npmjs.org");
    expect(licenseText).toContain(`@breezystack/lamejs ${lockVersion}`);

    // Verify source-less npm tarball and bare branch/homepage URLs are rejected for lamejs.
    expect(
      isPinnedLgplSourceUrl(
        `https://registry.npmjs.org/@breezystack/lamejs/-/lamejs-${lockVersion}.tgz`,
        lockVersion,
        { allowNpmTarball: false },
      ),
    ).toBe(false);
    expect(
      isPinnedLgplSourceUrl("https://github.com/shijinyu/lamejs/tree/main/src/js", lockVersion, {
        allowNpmTarball: false,
      }),
    ).toBe(false);
    expect(
      isPinnedLgplSourceUrl("https://github.com/shijinyu/lamejs#readme", lockVersion, {
        allowNpmTarball: false,
      }),
    ).toBe(false);

    // Staged @breezystack/lamejs must match the pinned upstream readable SHA-256 AND carry LGPL notices.
    const realLameRoot = await NodeFSP.realpath(
      NodePath.join(repoRoot, "apps/server/node_modules/@breezystack/lamejs"),
    );
    const realHeicRoot = await NodeFSP.realpath(
      NodePath.join(repoRoot, "apps/web/node_modules/heic-to"),
    );
    const realHeicLicense = await NodeFSP.readFile(NodePath.join(realHeicRoot, "LICENSE"), "utf8");
    const lameStage = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-lame-read-"));
    tempDirectories.push(lameStage);
    await NodeFSP.mkdir(NodePath.join(lameStage, "client/assets"), { recursive: true });
    const baseClientEntries = [
      {
        bundles: ["web"],
        kind: "package",
        license: "LGPL-3.0",
        name: "heic-to",
        noticeText: realHeicLicense,
        sourceUrl: "https://registry.npmjs.org/heic-to/-/heic-to-1.5.2.tgz",
        version: "1.5.2",
      },
    ];
    await writeJson(NodePath.join(lameStage, "client/third-party-licenses.json"), {
      schemaVersion: 1,
      entries: baseClientEntries,
    });
    await NodeFSP.copyFile(
      NodePath.join(realHeicRoot, "dist/csp/heic-to.js"),
      NodePath.join(lameStage, "client/assets/heic-to-1.5.2.js"),
    );
    await NodeFSP.writeFile(NodePath.join(lameStage, "t3"), "#!/bin/sh\n", "utf8");
    const lameDir = NodePath.join(lameStage, "node_modules/@breezystack/lamejs");
    await writeJson(NodePath.join(lameDir, "package.json"), {
      name: "@breezystack/lamejs",
      version: lockVersion,
      license: "LGPL-3.0",
      module: "dist/lamejs.js",
    });
    await NodeFSP.mkdir(NodePath.join(lameDir, "dist"), { recursive: true });

    // 1. A 1-line bundle padded with 1,200 blank newlines must FAIL integrity check.
    await NodeFSP.writeFile(
      NodePath.join(lameDir, "dist/lamejs.js"),
      `/* minified */\n${"\n".repeat(1200)}`,
      "utf8",
    );
    await expect(
      auditShippedArtifactDir({ artifactDir: lameStage, bundle: "cli-archive", repoRoot }),
    ).rejects.toThrow(/failed integrity check|SHA-256/i);

    // 2. Real dist/lamejs.js without package LICENSE notice must FAIL.
    await NodeFSP.copyFile(
      NodePath.join(realLameRoot, "dist/lamejs.js"),
      NodePath.join(lameDir, "dist/lamejs.js"),
    );
    await expect(
      auditShippedArtifactDir({ artifactDir: lameStage, bundle: "cli-archive", repoRoot }),
    ).rejects.toThrow(/missing its LGPL LICENSE notice/i);

    // 3. Real dist/lamejs.js + package LICENSE without shipped LGPL-3.0 notice in third-party-licenses.json must FAIL.
    await NodeFSP.copyFile(
      NodePath.join(realLameRoot, "LICENSE"),
      NodePath.join(lameDir, "LICENSE"),
    );
    await expect(
      auditShippedArtifactDir({ artifactDir: lameStage, bundle: "cli-archive", repoRoot }),
    ).rejects.toThrow(/without an LGPL-3\.0 notice entry/i);

    // 4. Adding the LGPL-3.0 notice entry for @breezystack/lamejs in third-party-licenses.json PASSES.
    await writeJson(NodePath.join(lameStage, "client/third-party-licenses.json"), {
      schemaVersion: 1,
      entries: [
        ...baseClientEntries,
        {
          bundles: ["server"],
          kind: "package",
          license: "LGPL-3.0",
          name: "@breezystack/lamejs",
          noticeText: licenseText,
          sourceUrl,
          version: lockVersion,
        },
      ],
    });
    await expect(
      auditShippedArtifactDir({ artifactDir: lameStage, bundle: "cli-archive", repoRoot }),
    ).resolves.toBeDefined();
  });

  it("enforces verbatim LGPL dist integrity, exact upstream notices, and zero duplicate or inlined copies for heic-to and lamejs (HIGH 2)", async () => {
    const repoRoot = NodePath.resolve(import.meta.dirname, "../..");
    const realHeicRoot = await NodeFSP.realpath(
      NodePath.join(repoRoot, "apps/web/node_modules/heic-to"),
    );
    const realHeicLicense = await NodeFSP.readFile(NodePath.join(realHeicRoot, "LICENSE"), "utf8");
    const webDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-heic-integrity-"));
    tempDirectories.push(webDir);
    await NodeFSP.mkdir(NodePath.join(webDir, "assets"), { recursive: true });

    const writeWebManifest = async (noticeText: string) => {
      await writeJson(NodePath.join(webDir, "third-party-licenses.json"), {
        schemaVersion: 1,
        entries: [
          {
            bundles: ["web"],
            kind: "package",
            license: "LGPL-3.0",
            name: "heic-to",
            noticeText,
            sourceUrl: "https://registry.npmjs.org/heic-to/-/heic-to-1.5.2.tgz",
            version: "1.5.2",
          },
        ],
      });
    };

    // 1. Replacing heic-to with two stub functions MUST FAIL verbatim SHA-256 check.
    await writeWebManifest(realHeicLicense);
    await NodeFSP.writeFile(
      NodePath.join(webDir, "assets/heic-to-1.5.2.js"),
      `${"export const isHeic = async () => false;\nexport const heicTo = async () => null;\n"}${"// stub\n".repeat(60)}`,
      "utf8",
    );
    await expect(
      auditShippedArtifactDir({ artifactDir: webDir, bundle: "web", repoRoot }),
    ).rejects.toThrow(/failed verbatim integrity check|SHA-256/i);

    // 2. Emptying or truncating heic-to noticeText MUST FAIL even when the JS file is verbatim.
    await NodeFSP.copyFile(
      NodePath.join(realHeicRoot, "dist/csp/heic-to.js"),
      NodePath.join(webDir, "assets/heic-to-1.5.2.js"),
    );
    await writeWebManifest("");
    await expect(
      auditShippedArtifactDir({ artifactDir: webDir, bundle: "web", repoRoot }),
    ).rejects.toThrow(/empty LGPL noticeText/i);

    await writeWebManifest("GNU LESSER GENERAL PUBLIC LICENSE Version 3");
    await expect(
      auditShippedArtifactDir({ artifactDir: webDir, bundle: "web", repoRoot }),
    ).rejects.toThrow(/does not match the upstream heic-to LICENSE/i);

    // 3. Verbatim dist/csp/heic-to.js + exact upstream LICENSE text PASSES.
    await writeWebManifest(realHeicLicense);
    await expect(
      auditShippedArtifactDir({ artifactDir: webDir, bundle: "web", repoRoot }),
    ).resolves.toBeDefined();

    // 4. Duplicate heic-to copy in web output MUST FAIL.
    await NodeFSP.writeFile(
      NodePath.join(webDir, "assets/heic-to-deadbeef.js"),
      "/* second copy */\n",
      "utf8",
    );
    await expect(
      auditShippedArtifactDir({ artifactDir: webDir, bundle: "web", repoRoot }),
    ).rejects.toThrow(/Duplicate heic-to asset/);

    // 5. Server/SEA output that bundles @breezystack/lamejs inline MUST FAIL.
    const serverDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-lame-inline-"));
    tempDirectories.push(serverDir);
    for (const wasm of ["pdfium.wasm", "synctex.wasm"]) {
      await NodeFSP.writeFile(
        NodePath.join(serverDir, wasm),
        Uint8Array.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]),
      );
      await NodeFSP.writeFile(
        NodePath.join(serverDir, `${wasm}.LICENSE`),
        "SPDX-License-Identifier: MIT\nMIT License\n",
        "utf8",
      );
    }
    await NodeFSP.writeFile(
      NodePath.join(serverDir, "bin.mjs"),
      "function LameInternalFlags() {}\nfunction BitStream() {}\nfunction Mp3Encoder() {}\n",
      "utf8",
    );
    await expect(
      auditShippedArtifactDir({ artifactDir: serverDir, bundle: "server", repoRoot }),
    ).rejects.toThrow(/bundles LGPL package "@breezystack\/lamejs" inline/i);

    // 6. CLI archive with stub/emptied @breezystack/lamejs noticeText MUST FAIL.
    const realLameRoot = await NodeFSP.realpath(
      NodePath.join(repoRoot, "apps/server/node_modules/@breezystack/lamejs"),
    );
    const lameNoticeStage = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-lame-not-"));
    tempDirectories.push(lameNoticeStage);
    await NodeFSP.mkdir(NodePath.join(lameNoticeStage, "client/assets"), { recursive: true });
    await NodeFSP.copyFile(
      NodePath.join(realHeicRoot, "dist/csp/heic-to.js"),
      NodePath.join(lameNoticeStage, "client/assets/heic-to-1.5.2.js"),
    );
    await NodeFSP.writeFile(NodePath.join(lameNoticeStage, "t3"), "#!/bin/sh\n", "utf8");
    const lamePkgDir = NodePath.join(lameNoticeStage, "node_modules/@breezystack/lamejs");
    await NodeFSP.mkdir(NodePath.join(lamePkgDir, "dist"), { recursive: true });
    await writeJson(NodePath.join(lamePkgDir, "package.json"), {
      name: "@breezystack/lamejs",
      version: "1.2.7",
      license: "LGPL-3.0",
      module: "dist/lamejs.js",
    });
    await NodeFSP.copyFile(
      NodePath.join(realLameRoot, "dist/lamejs.js"),
      NodePath.join(lamePkgDir, "dist/lamejs.js"),
    );
    await NodeFSP.copyFile(
      NodePath.join(realLameRoot, "LICENSE"),
      NodePath.join(lamePkgDir, "LICENSE"),
    );
    await writeJson(NodePath.join(lameNoticeStage, "client/third-party-licenses.json"), {
      schemaVersion: 1,
      entries: [
        {
          bundles: ["web"],
          kind: "package",
          license: "LGPL-3.0",
          name: "heic-to",
          noticeText: realHeicLicense,
          sourceUrl: "https://registry.npmjs.org/heic-to/-/heic-to-1.5.2.tgz",
          version: "1.5.2",
        },
        {
          bundles: ["server"],
          kind: "package",
          license: "LGPL-3.0",
          name: "@breezystack/lamejs",
          noticeText: "LGPL-3.0 short stub",
          sourceUrl:
            "https://github.com/shijinyu/lamejs/tree/1fb0ef5fa177413107e2e107d054a9b994e3f79c/src/js",
          version: "1.2.7",
        },
      ],
    });
    await expect(
      auditShippedArtifactDir({ artifactDir: lameNoticeStage, bundle: "cli-archive", repoRoot }),
    ).rejects.toThrow(/matching scripts\/licenses\/lamejs\.LICENSE/i);

    // Verify apps/web/vite.config.ts wires unminifiedHeicToAssetPlugin into both main and worker graphs.
    const webViteConfig = await NodeFSP.readFile(
      NodePath.join(repoRoot, "apps/web/vite.config.ts"),
      "utf8",
    );
    expect(webViteConfig).toMatch(/worker:\s*\{[\s\S]*unminifiedHeicToAssetPlugin/);
  });

  it("blocks mobile source-map spoofing (cross-platform debugId, null sources, empty mappings) and verifies export manifests (HIGH 1)", async () => {
    const repoRoot = NodePath.resolve(import.meta.dirname, "../..");
    const fixture = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-mobile-spoof-"));
    tempDirectories.push(fixture);

    const mobileProj = NodePath.join(fixture, "mobile-proj");
    await writeJson(NodePath.join(mobileProj, "package.json"), {
      name: "fixture-mobile-spoof",
      dependencies: { "mit-runtime-ui": "1.0.0" },
    });
    await writeJson(NodePath.join(mobileProj, "node_modules/mit-runtime-ui/package.json"), {
      name: "mit-runtime-ui",
      version: "1.0.0",
      license: "MIT",
    });
    const mitSource = NodePath.join(mobileProj, "node_modules/mit-runtime-ui/index.js");
    await NodeFSP.writeFile(mitSource, "export const ui = 1;\n", "utf8");

    const exportDir = NodePath.join(fixture, "dist");
    const iosDir = NodePath.join(exportDir, "_expo/static/js/ios");
    await NodeFSP.mkdir(iosDir, { recursive: true });
    const iosStem = "entry-0123456789abcdef0123456789abcdef";
    const androidStem = "entry-fedcba9876543210fedcba9876543210";
    const iosDebugId = expoStringToUuid(iosStem);
    const androidDebugId = expoStringToUuid(androidStem);
    const hermesHeader = Uint8Array.from([
      0xc6, 0x1f, 0xbc, 0x03, 0xc1, 0x03, 0x19, 0x1f, 0x60, 0x00, 0x00, 0x00,
    ]);
    const bundlePath = NodePath.join(iosDir, `${iosStem}.hbc`);
    const mapPath = `${bundlePath}.map`;
    await NodeFSP.writeFile(bundlePath, hermesHeader);

    // 1. Pairing an iOS bundle with an Android map (different debugId) MUST FAIL.
    await writeJson(mapPath, {
      version: 3,
      debugId: androidDebugId,
      sources: [mitSource],
      names: [],
      mappings: "AAAA",
    });
    await expect(
      auditShippedArtifactDir({
        artifactDir: exportDir,
        bundle: "mobile",
        repoRoot,
        mobileProjectDir: mobileProj,
      }),
    ).rejects.toThrow(/debugId.*does not match/i);

    // 2. Null source entry in sources array MUST FAIL.
    await writeJson(mapPath, {
      version: 3,
      debugId: iosDebugId,
      sources: [null],
      names: [],
      mappings: "AAAA",
    });
    await expect(
      auditShippedArtifactDir({
        artifactDir: exportDir,
        bundle: "mobile",
        repoRoot,
        mobileProjectDir: mobileProj,
      }),
    ).rejects.toThrow(/invalid non-string or empty source entry/i);

    // 3. Empty mappings ("" or ";;;") MUST FAIL.
    for (const emptyMappings of ["", ";;;"]) {
      await writeJson(mapPath, {
        version: 3,
        debugId: iosDebugId,
        sources: [mitSource],
        names: [],
        mappings: emptyMappings,
      });
      await expect(
        auditShippedArtifactDir({
          artifactDir: exportDir,
          bundle: "mobile",
          repoRoot,
          mobileProjectDir: mobileProj,
        }),
      ).rejects.toThrow(/empty or missing VLQ mappings|no VLQ mapping segments/i);
    }

    // 4. Matching debugId + real source + non-empty mappings PASSES and produces verifiable manifest.
    await writeJson(mapPath, {
      version: 3,
      debugId: iosDebugId,
      sources: [mitSource],
      names: [],
      mappings: "AAAA",
    });
    const auditResult = await auditShippedArtifactDir({
      artifactDir: exportDir,
      bundle: "mobile",
      repoRoot,
      mobileProjectDir: mobileProj,
    });
    expect(auditResult.bundlePairs).toHaveLength(1);
    expect(auditResult.bundlePairs![0]!.debugId).toBe(iosDebugId);

    const manifestPath = NodePath.join(fixture, "audit-manifest.json");
    await writeMobileBundleAuditManifest(manifestPath, {
      schemaVersion: 1,
      platform: "ios",
      bundles: auditResult.bundlePairs!,
    });
    await expect(
      verifyMobileBundleAuditManifest({ manifestPath, exportDir }),
    ).resolves.toBeDefined();

    // 5. Swapping the bundle bytes after audit MUST FAIL pre-upload manifest verification.
    await NodeFSP.writeFile(bundlePath, Uint8Array.from([...hermesHeader, 0xde, 0xad, 0xbe, 0xef]));
    await expect(verifyMobileBundleAuditManifest({ manifestPath, exportDir })).rejects.toThrow(
      /digest changed since audit/i,
    );
  });

  it("handles relative POSIX/Windows .pnpm source-map paths and resolves autolinker JS entrypoint without .cmd shims (MEDIUM 6)", async () => {
    const repoRoot = NodePath.resolve(import.meta.dirname, "../..");

    // 1. Relative pnpm paths with BOTH slash styles extract the package after the LAST node_modules.
    expect(
      parseNodeModulesSourceMapPath(
        "node_modules/.pnpm/scheduler@0.27.0/node_modules/scheduler/index.js",
      )?.pkgName,
    ).toBe("scheduler");
    expect(
      parseNodeModulesSourceMapPath(
        "node_modules\\.pnpm\\scheduler@0.27.0\\node_modules\\scheduler\\index.js",
      )?.pkgName,
    ).toBe("scheduler");
    expect(
      parseNodeModulesSourceMapPath(
        "node_modules\\.pnpm\\@expo+dom-webview@1.0.0\\node_modules\\@expo\\dom-webview\\index.js",
      )?.pkgName,
    ).toBe("@expo/dom-webview");

    // End-to-end audit with relative POSIX and Windows pnpm paths in a source map.
    const pnpmEntries = await NodeFSP.readdir(NodePath.join(repoRoot, "node_modules/.pnpm"));
    const schedulerPnpmDir = pnpmEntries.find((entry) => entry.startsWith("scheduler@"));
    expect(schedulerPnpmDir).toBeDefined();
    const relFixture = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-rel-pnpm-"));
    tempDirectories.push(relFixture);
    const relJsDir = NodePath.join(relFixture, "_expo/static/js/ios");
    await NodeFSP.mkdir(relJsDir, { recursive: true });
    await NodeFSP.writeFile(NodePath.join(relJsDir, "entry-rel.hbc"), "bytecode", "utf8");
    await writeJson(NodePath.join(relJsDir, "entry-rel.hbc.map"), {
      version: 3,
      sources: [
        `node_modules/.pnpm/${schedulerPnpmDir}/node_modules/scheduler/index.js`,
        `node_modules\\.pnpm\\${schedulerPnpmDir}\\node_modules\\scheduler\\index.js`,
      ],
      names: [],
      mappings: "AAAA",
    });
    await expect(
      auditShippedArtifactDir({
        artifactDir: relFixture,
        bundle: "mobile",
        repoRoot,
        mobileProjectDir: NodePath.join(repoRoot, "apps/mobile"),
        platform: "ios",
      }),
    ).resolves.toBeDefined();

    // 2. Real apps/mobile autolinker resolves to a JS script, NEVER a .cmd/.bat shim.
    const realAutoEntry = resolveExpoAutolinkingEntry(NodePath.join(repoRoot, "apps/mobile"));
    expect(realAutoEntry).not.toBeNull();
    expect(realAutoEntry).toMatch(/\.m?js$/i);
    expect(realAutoEntry).not.toMatch(/\.cmd$|\.bat$/i);

    // 3. Windows path.win32 unit test: resolves JS bin with Windows drive/backslash paths and rejects .cmd shims.
    const winFiles = new Map<string, string>([
      ["C:\\repo\\apps\\mobile\\node_modules\\.bin\\expo-modules-autolinking.cmd", "@echo off\r\n"],
      [
        "C:\\repo\\apps\\mobile\\node_modules\\expo-modules-autolinking\\package.json",
        JSON.stringify({
          name: "expo-modules-autolinking",
          version: "1.0.0",
          bin: { "expo-modules-autolinking": "./bin/expo-modules-autolinking.js" },
        }),
      ],
      [
        "C:\\repo\\apps\\mobile\\node_modules\\expo-modules-autolinking\\bin\\expo-modules-autolinking.js",
        "#!/usr/bin/env node\n",
      ],
      [
        "C:\\repo\\apps\\mobile\\node_modules\\expo-modules-autolinking\\bin\\shim.cmd",
        "@echo off\r\n",
      ],
    ]);
    const winFs = {
      existsSync: (p: string) => winFiles.has(p),
      readFileSync: (p: string) => {
        const val = winFiles.get(p);
        if (val === undefined) throw new Error(`ENOENT: ${p}`);
        return val;
      },
    };
    const resolvedWin = resolveExpoAutolinkingEntry(
      "C:\\repo\\apps\\mobile",
      NodePath.win32,
      winFs,
    );
    expect(resolvedWin).toBe(
      "C:\\repo\\apps\\mobile\\node_modules\\expo-modules-autolinking\\bin\\expo-modules-autolinking.js",
    );

    // If a package.json points bin at a .cmd shim, resolveExpoAutolinkingEntry MUST reject it.
    winFiles.set(
      "C:\\repo\\apps\\mobile\\node_modules\\expo-modules-autolinking\\package.json",
      JSON.stringify({
        name: "expo-modules-autolinking",
        version: "1.0.0",
        bin: { "expo-modules-autolinking": "./bin/shim.cmd" },
      }),
    );
    expect(resolveExpoAutolinkingEntry("C:\\repo\\apps\\mobile", NodePath.win32, winFs)).toBeNull();
  });

  it("fails when an MPL native module appears ONLY in Expo autolinking resolver output (MEDIUM 7)", async () => {
    const repoRoot = NodePath.resolve(import.meta.dirname, "../..");
    const fixture = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-resolver-only-"));
    tempDirectories.push(fixture);

    // Place the MPL native package COMPLETELY OUTSIDE mobileProj/package.json and mobileProj/node_modules
    // so the fallback dependency-graph walker CANNOT see it; only the Expo native resolver reports it.
    const externalMplDir = NodePath.join(fixture, "external-native-store/mpl-resolver-only");
    await NodeFSP.mkdir(NodePath.join(externalMplDir, "ios"), { recursive: true });
    await writeJson(NodePath.join(externalMplDir, "package.json"), {
      name: "mpl-resolver-only",
      version: "1.0.0",
      license: "MPL-2.0",
    });

    const mobileProj = NodePath.join(fixture, "mobile-proj");
    await writeJson(NodePath.join(mobileProj, "package.json"), {
      name: "resolver-only-mobile",
      dependencies: { "mit-js-only": "1.0.0" },
    });
    await writeJson(NodePath.join(mobileProj, "node_modules/mit-js-only/package.json"), {
      name: "mit-js-only",
      version: "1.0.0",
      license: "MIT",
    });
    const mitFile = NodePath.join(mobileProj, "node_modules/mit-js-only/index.js");
    await NodeFSP.writeFile(mitFile, "export const ok = true;\n", "utf8");

    // Provide a stub expo-modules-autolinking JS entrypoint whose resolve output includes externalMplDir.
    const autoPkgDir = NodePath.join(mobileProj, "node_modules/expo-modules-autolinking");
    await NodeFSP.mkdir(NodePath.join(autoPkgDir, "bin"), { recursive: true });
    await writeJson(NodePath.join(autoPkgDir, "package.json"), {
      name: "expo-modules-autolinking",
      version: "1.0.0",
      bin: { "expo-modules-autolinking": "bin/expo-modules-autolinking.js" },
    });
    await NodeFSP.writeFile(
      NodePath.join(autoPkgDir, "bin/expo-modules-autolinking.js"),
      `const args = process.argv.slice(2);
if (args[0] === "resolve") {
  process.stdout.write(JSON.stringify({
    modules: [{ packageName: "mpl-resolver-only", pods: [{ podspecDir: ${JSON.stringify(NodePath.join(externalMplDir, "ios"))} }] }]
  }));
} else {
  process.stdout.write(JSON.stringify({ dependencies: {} }));
}\n`,
      "utf8",
    );

    const exportDir = NodePath.join(fixture, "dist");
    const jsDir = NodePath.join(exportDir, "_expo/static/js/ios");
    await NodeFSP.mkdir(jsDir, { recursive: true });
    await NodeFSP.writeFile(NodePath.join(jsDir, "entry.hbc"), "bytecode", "utf8");
    await writeJson(NodePath.join(jsDir, "entry.hbc.map"), {
      version: 3,
      sources: [mitFile],
      names: [],
      mappings: "AAAA",
    });

    await expect(
      auditShippedArtifactDir({
        artifactDir: exportDir,
        bundle: "mobile",
        repoRoot,
        mobileProjectDir: mobileProj,
        platform: "ios",
      }),
    ).rejects.toThrow(/Disallowed copyleft.*mpl-resolver-only/i);

    await expect(
      auditMobileNativeModulesOnly({
        repoRoot,
        mobileProjectDir: mobileProj,
        platform: "ios",
      }),
    ).rejects.toThrow(/Disallowed copyleft.*mpl-resolver-only/i);
  });
});
