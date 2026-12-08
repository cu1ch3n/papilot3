// @effect-diagnostics nodeBuiltinImport:off - Tests exercise the Node filesystem build boundary.

import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { it as effectIt } from "@effect/vitest";
import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  auditShippedArtifactDir,
  auditShippedLicenses,
  classifySpdxLicenseExpression,
  createMobileBundleLicenseGuard,
  generateThirdPartyLicenseManifest,
  isCopyleftLicenseExpression,
  isPinnedLgplSourceUrl,
  readCopyleftAllowlist,
  thirdPartyLicensesPlugin,
} from "./third-party-licenses.js";
import { isRuntimeExternalCliDependency } from "./cli-external-packages.js";
import { buildCliArchive } from "../build-cli-archive.ts";
import {
  installAndAuditDesktopStage,
  stageWindowsServerSidecar,
} from "../build-desktop-artifact.ts";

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
            noticeText: "GNU LESSER GENERAL PUBLIC LICENSE Version 3",
            sourceUrl: "https://registry.npmjs.org/heic-to/-/heic-to-1.5.2.tgz",
            version: "1.5.2",
          },
        ],
      });
      await NodeFSP.writeFile(
        NodePath.join(dir, "assets/heic-to-1.5.2.js"),
        `${"const isHeic = async () => false;\nconst heicTo = async () => null;\n"}${"// readable line\n".repeat(60)}`,
        "utf8",
      );
      await writeJson(NodePath.join(dir, "assets/heic-to-1.5.2.js.map"), {
        version: 3,
        file: "heic-to-1.5.2.js",
        sources: [
          "heic-to@1.5.2/src/index.js",
          "heic-to@1.5.2/src/lib/libheif-without-unsafe-eval.js",
          "heic-to@1.5.2/src/worker.js",
        ],
        sourcesContent: ["a", "b", "c"],
        names: [],
        mappings: "AAAA",
      });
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
  });

  effectIt.effect(
    "behaviourally enforces shipped license audits across web, server, SEA, CLI archive, and desktop build entry points (HIGH 1)",
    () =>
      Effect.gen(function* () {
        const repoRoot = NodePath.resolve(import.meta.dirname, "../..");

        const makeFakeSpawnerLayer = (
          handler: (
            cmd: string,
            args: ReadonlyArray<string>,
            cwd?: string,
            env?: Readonly<Record<string, unknown>>,
          ) => Promise<void> | void,
        ) => {
          const invokedCommands: Array<ReadonlyArray<string>> = [];
          const spawner = ChildProcessSpawner.make((command) => {
            const argv = ChildProcess.isStandardCommand(command)
              ? [command.command, ...command.args.map(String)]
              : [];
            const cwd = ChildProcess.isStandardCommand(command) ? command.options.cwd : undefined;
            const env = ChildProcess.isStandardCommand(command)
              ? (command.options.env as Readonly<Record<string, unknown>> | undefined)
              : undefined;
            invokedCommands.push(argv);
            return Effect.promise(async () => {
              await handler(argv[0] ?? "", argv.slice(1), cwd, env);
              return ChildProcessSpawner.makeHandle({
                pid: ChildProcessSpawner.ProcessId(1),
                exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
                exitStatus: Effect.succeed({
                  _tag: "Exited",
                  code: ChildProcessSpawner.ExitCode(0),
                }),
                isRunning: Effect.succeed(false),
                kill: () => Effect.void,
                unref: Effect.succeed(Effect.void),
                stdin: Sink.drain,
                stdout: Stream.empty,
                stderr: Stream.empty,
                all: Stream.empty,
                getInputFd: () => Sink.drain,
                getOutputFd: () => Stream.empty,
              });
            });
          });
          return {
            invokedCommands,
            layer: Layer.mergeAll(
              NodeServices.layer,
              Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner),
            ),
          };
        };

        const writeValidWeb = async (dir: string) => {
          await NodeFSP.mkdir(NodePath.join(dir, "assets"), { recursive: true });
          await NodeFSP.writeFile(NodePath.join(dir, "index.html"), "<html></html>", "utf8");
          await writeJson(NodePath.join(dir, "third-party-licenses.json"), {
            schemaVersion: 1,
            entries: [
              {
                bundles: ["web"],
                kind: "package",
                license: "LGPL-3.0",
                name: "heic-to",
                noticeText: "GNU LESSER GENERAL PUBLIC LICENSE Version 3",
                sourceUrl: "https://registry.npmjs.org/heic-to/-/heic-to-1.5.2.tgz",
                version: "1.5.2",
              },
            ],
          });
          await NodeFSP.writeFile(
            NodePath.join(dir, "assets/heic-to-1.5.2.js"),
            `${"const isHeic = async () => false;\nconst heicTo = async () => null;\n"}${"// line\n".repeat(60)}`,
            "utf8",
          );
        };

        const plantBadWasm = async (dir: string) => {
          await NodeFSP.mkdir(dir, { recursive: true });
          await NodeFSP.writeFile(
            NodePath.join(dir, "evil.wasm"),
            Uint8Array.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]),
          );
          await NodeFSP.writeFile(
            NodePath.join(dir, "evil.wasm.LICENSE"),
            "SPDX-License-Identifier: GPL-3.0-only\nGNU GENERAL PUBLIC LICENSE Version 3\n",
            "utf8",
          );
        };

        const plantNestedMplNodeModules = async (nmDir: string) => {
          await writeJson(NodePath.join(nmDir, "mit-parent/package.json"), {
            name: "mit-parent",
            version: "1.0.0",
            license: "MIT",
          });
          await writeJson(NodePath.join(nmDir, "mit-parent/node_modules/nested-mpl/package.json"), {
            name: "nested-mpl",
            version: "1.0.0",
            license: "MPL-2.0",
          });
        };

        const writeValidServerWasm = async (dir: string) => {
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

        // 1. Web plugin: real thirdPartyLicensesPlugin closeBundle rejects planted copyleft WASM.
        yield* Effect.promise(async () => {
          const webRoot = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-wire-web-"));
          tempDirectories.push(webRoot);
          await writeValidWeb(NodePath.join(webRoot, "dist"));
          await plantBadWasm(NodePath.join(webRoot, "dist/assets"));
          const webPlugin = thirdPartyLicensesPlugin({
            bundleName: "web",
            configFile: NodePath.join(repoRoot, "third-party-licenses.config.json"),
            copyleftAllowlistFile: NodePath.join(repoRoot, "third-party-copyleft-allowlist.json"),
            disallowCopyleftLicenses: true,
            packageManifests: [],
          });
          const configResolved =
            typeof webPlugin.configResolved === "function"
              ? webPlugin.configResolved
              : webPlugin.configResolved?.handler;
          const closeBundle =
            typeof webPlugin.closeBundle === "function"
              ? webPlugin.closeBundle
              : webPlugin.closeBundle?.handler;
          configResolved?.call(
            {} as never,
            { command: "build", root: webRoot, build: { outDir: "dist" } } as never,
          );
          await expect(closeBundle?.call({} as never)).rejects.toThrow(/copyleft|Unlisted WASM/i);

          // 2. Server Vite config: actually invokes apps/server/vite.config.ts's writeBundle hook.
          const viteSeaDir = await NodeFSP.mkdtemp(
            NodePath.join(NodeOS.tmpdir(), "t3-wire-vite-sea-"),
          );
          tempDirectories.push(viteSeaDir);
          await NodeFSP.writeFile(NodePath.join(viteSeaDir, "binMain.mjs"), "export {};\n", "utf8");
          await plantBadWasm(viteSeaDir);
          const viteRes = NodeChildProcess.spawnSync(
            process.execPath,
            [
              "--input-type=module",
              "-e",
              `const mod = await import(${JSON.stringify(NodePath.join(repoRoot, "apps/server/vite.config.ts"))});
const plugins = mod.default.pack?.plugins ?? [];
const stage = plugins.find((p) => p && p.name === "t3code:stage-runtime-assets");
if (!stage || typeof stage.writeBundle !== "function") throw new Error("missing stage-runtime-assets");
await stage.writeBundle();`,
            ],
            {
              cwd: repoRoot,
              env: {
                ...process.env,
                T3CODE_PACK_EXE: "bundle",
                T3CODE_CLI_ASSET_DIR: viteSeaDir,
              },
              encoding: "utf8",
            },
          );
          expect(viteRes.status, viteRes.stderr).not.toBe(0);
          expect(`${viteRes.stdout}\n${viteRes.stderr}`).toMatch(
            /copyleft|Unlisted WASM|evil\.wasm/i,
          );
        });

        // 3. Server CLI `build`: actually invokes runServerBuild against a planted bad server dist.
        const serverCliMod = (yield* Effect.promise(
          () =>
            import(
              NodeURL.pathToFileURL(NodePath.join(repoRoot, "apps/server/scripts/cli.ts")).href
            ),
        )) as {
          readonly runServerBuild: (config: {
            readonly verbose: boolean;
            readonly repoRootOverride?: string;
          }) => Effect.Effect<void, Error, never>;
          readonly runServerBuildExe: (config: {
            readonly verbose: boolean;
            readonly target: Option.Option<string>;
            readonly repoRootOverride?: string;
          }) => Effect.Effect<void, Error, never>;
        };
        const fakeServerRepo = yield* Effect.promise(async () => {
          const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-wire-srv-"));
          tempDirectories.push(dir);
          await NodeFSP.copyFile(
            NodePath.join(repoRoot, "third-party-licenses.config.json"),
            NodePath.join(dir, "third-party-licenses.config.json"),
          );
          await NodeFSP.copyFile(
            NodePath.join(repoRoot, "third-party-copyleft-allowlist.json"),
            NodePath.join(dir, "third-party-copyleft-allowlist.json"),
          );
          return dir;
        });
        const srvSpawner = makeFakeSpawnerLayer(async (_cmd, _args, cwd) => {
          if (!cwd) return;
          const distDir = NodePath.join(cwd, "dist");
          await writeValidServerWasm(distDir);
          await NodeFSP.writeFile(NodePath.join(distDir, "bin.mjs"), "export {};\n", "utf8");
          await plantBadWasm(distDir);
        });
        const srvExit = yield* Effect.exit(
          serverCliMod
            .runServerBuild({ verbose: false, repoRootOverride: fakeServerRepo })
            .pipe(Effect.scoped, Effect.provide(srvSpawner.layer)),
        );
        expect(srvExit._tag).toBe("Failure");
        expect(String(srvExit)).toMatch(/ServerCliLicenseAuditError|copyleft|evil\.wasm/i);

        // 4. Server SEA `build-exe`: actually invokes runServerBuildExe and fails BEFORE pack("1").
        const seaSpawner = makeFakeSpawnerLayer(async (_cmd, _args, _cwd, env) => {
          const assetDir = env?.T3CODE_CLI_ASSET_DIR;
          if (env?.T3CODE_PACK_EXE === "bundle" && typeof assetDir === "string") {
            await writeValidServerWasm(assetDir);
            await NodeFSP.writeFile(NodePath.join(assetDir, "binMain.mjs"), "export {};\n", "utf8");
            await plantBadWasm(assetDir);
          }
        });
        const seaExit = yield* Effect.exit(
          serverCliMod
            .runServerBuildExe({
              verbose: false,
              target: Option.none(),
              repoRootOverride: fakeServerRepo,
            })
            .pipe(Effect.scoped, Effect.provide(seaSpawner.layer)),
        );
        expect(seaExit._tag).toBe("Failure");
        expect(String(seaExit)).toMatch(/ServerCliLicenseAuditError|copyleft|evil\.wasm/i);
        // Must fail during audit after pack("bundle"), never reaching pack("1").
        expect(seaSpawner.invokedCommands).toHaveLength(1);

        // 5. CLI archive (`scripts/build-cli-archive.ts`): actually invokes buildCliArchive and fails
        //    on a nested MPL dependency BEFORE `tar` is ever invoked.
        const fakeCliRepo = yield* Effect.promise(async () => {
          const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-wire-cli-arch-"));
          tempDirectories.push(dir);
          await NodeFSP.copyFile(
            NodePath.join(repoRoot, "pnpm-workspace.yaml"),
            NodePath.join(dir, "pnpm-workspace.yaml"),
          );
          await NodeFSP.copyFile(
            NodePath.join(repoRoot, "third-party-licenses.config.json"),
            NodePath.join(dir, "third-party-licenses.config.json"),
          );
          await NodeFSP.copyFile(
            NodePath.join(repoRoot, "third-party-copyleft-allowlist.json"),
            NodePath.join(dir, "third-party-copyleft-allowlist.json"),
          );
          await NodeFSP.mkdir(NodePath.join(dir, "patches"), { recursive: true });
          await NodeFSP.mkdir(NodePath.join(dir, "apps/server/dist-exe"), { recursive: true });
          await NodeFSP.writeFile(
            NodePath.join(dir, "apps/server/dist-exe/t3-darwin-arm64"),
            "#!/bin/sh\n",
            "utf8",
          );
          await writeValidWeb(NodePath.join(dir, "apps/server/dist/client"));
          await NodeFSP.mkdir(NodePath.join(dir, "apps/server/dist/resource-monitor"), {
            recursive: true,
          });
          return dir;
        });
        const cliArchSpawner = makeFakeSpawnerLayer(async (cmd, args, cwd) => {
          if (cwd && (cmd.includes("vp") || args.includes("install"))) {
            await plantNestedMplNodeModules(NodePath.join(cwd, "node_modules"));
          }
        });
        const cliArchExit = yield* Effect.exit(
          buildCliArchive({
            platform: "mac",
            arch: "arm64",
            version: "0.0.1-test",
            outputDir: NodePath.join(fakeCliRepo, "out"),
            resourceMonitorDir: Option.none(),
            notarySubmissionFile: Option.none(),
            repoRootOverride: fakeCliRepo,
          }).pipe(Effect.scoped, Effect.provide(cliArchSpawner.layer)),
        );
        expect(cliArchExit._tag).toBe("Failure");
        expect(String(cliArchExit)).toMatch(/CliArchiveLicenseAuditError|nested-mpl|copyleft/i);
        expect(
          cliArchSpawner.invokedCommands.some((argv) => argv[0] === "tar" || argv[0] === "zip"),
        ).toBe(false);

        // 6. Desktop Windows server sidecar (`stageWindowsServerSidecar`): actually invokes it and
        //    fails on nested MPL dependency BEFORE packing server.asar.
        const { deskSidecarStage, fakeServerDist } = yield* Effect.promise(async () => {
          const stage = await NodeFSP.mkdtemp(
            NodePath.join(NodeOS.tmpdir(), "t3-wire-win-sidecar-"),
          );
          tempDirectories.push(stage);
          const srvDist = NodePath.join(stage, "src-server-dist");
          await writeValidServerWasm(srvDist);
          await NodeFSP.writeFile(NodePath.join(srvDist, "bin.mjs"), "export {};\n", "utf8");
          return { deskSidecarStage: stage, fakeServerDist: srvDist };
        });
        const sidecarSpawner = makeFakeSpawnerLayer(async (_cmd, _args, cwd) => {
          if (cwd) await plantNestedMplNodeModules(NodePath.join(cwd, "node_modules"));
        });
        const sidecarExit = yield* Effect.exit(
          stageWindowsServerSidecar({
            stageRoot: deskSidecarStage,
            repoRoot,
            serverDistDir: fakeServerDist,
            arch: "x64",
            appVersion: "0.0.1-test",
            runtimeExternalDependencies: { "mit-parent": "1.0.0" },
            fffNodeVersion: "1.0.0",
            allowBuilds: {},
            patchedDependencies: {},
            overrides: {},
            asarPath: NodePath.join(deskSidecarStage, "server.asar"),
            verbose: false,
          }).pipe(Effect.scoped, Effect.provide(sidecarSpawner.layer)),
        );
        expect(sidecarExit._tag).toBe("Failure");
        expect(String(sidecarExit)).toMatch(/DesktopBuildLicenseAuditError|nested-mpl|copyleft/i);

        // 7. Desktop app staging (`installAndAuditDesktopStage`): actually invokes the desktop stage
        //    install + audit step and fails on nested MPL dependency.
        const { deskStageRoot, deskAppDir, deskProdResDir } = yield* Effect.promise(async () => {
          const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-wire-desk-"));
          tempDirectories.push(root);
          const appDir = NodePath.join(root, "app");
          const prodRes = NodePath.join(appDir, "apps/desktop/prod-resources");
          await writeValidWeb(NodePath.join(appDir, "apps/web/dist"));
          await writeValidServerWasm(NodePath.join(appDir, "apps/server/dist"));
          await NodeFSP.writeFile(
            NodePath.join(appDir, "apps/server/dist/bin.mjs"),
            "export {};\n",
            "utf8",
          );
          await NodeFSP.mkdir(prodRes, { recursive: true });
          return { deskStageRoot: root, deskAppDir: appDir, deskProdResDir: prodRes };
        });
        const deskSpawner = makeFakeSpawnerLayer(async (_cmd, _args, cwd) => {
          if (!cwd) return;
          const nm = NodePath.join(cwd, "node_modules");
          await plantNestedMplNodeModules(nm);
          await writeJson(NodePath.join(nm, "@clerk/electron-passkeys/package.json"), {
            name: "@clerk/electron-passkeys",
            version: "1.0.0",
            license: "MIT",
            main: "index.js",
          });
          await NodeFSP.writeFile(
            NodePath.join(nm, "@clerk/electron-passkeys/index.js"),
            "module.exports = {};\n",
            "utf8",
          );
          await writeJson(NodePath.join(nm, "@napi-rs/keyring/package.json"), {
            name: "@napi-rs/keyring",
            version: "1.0.0",
            license: "MIT",
            main: "index.js",
          });
          await NodeFSP.writeFile(
            NodePath.join(nm, "@napi-rs/keyring/index.js"),
            "module.exports = {};\n",
            "utf8",
          );
          await writeJson(NodePath.join(nm, "@napi-rs/keyring-linux-x64-gnu/package.json"), {
            name: "@napi-rs/keyring-linux-x64-gnu",
            version: "1.0.0",
            license: "MIT",
          });
          await NodeFSP.writeFile(
            NodePath.join(nm, "@napi-rs/keyring-linux-x64-gnu/keyring.linux-x64-gnu.node"),
            "",
            "utf8",
          );
        });
        const deskExit = yield* Effect.exit(
          installAndAuditDesktopStage({
            repoRoot,
            stageAppDir: deskAppDir,
            stageRoot: deskStageRoot,
            stageProdResourcesDir: deskProdResDir,
            platform: "linux",
            arch: "x64",
            appVersion: "0.0.1-test",
            serverDistDir: fakeServerDist,
            resolvedServerRuntimeExternalDependencies: {},
            fffNodeVersion: "1.0.0",
            workspaceAllowBuilds: {},
            workspacePatchedDependencies: {},
            resolvedOverrides: {},
            windowsServerAsarPath: undefined,
            wslRuntime: undefined,
            verbose: false,
          }).pipe(Effect.scoped, Effect.provide(deskSpawner.layer)),
        );
        expect(deskExit._tag).toBe("Failure");
        expect(String(deskExit)).toMatch(/DesktopBuildLicenseAuditError|nested-mpl|copyleft/i);
      }),
  );

  it("audits shipped Expo mobile exports without allowlisting build-time lightningcss and guards Metro bundling (HIGH 5)", async () => {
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

    // Metro per-module guard allows permissive runtime modules and rejects bundled copyleft modules.
    const guard = await createMobileBundleLicenseGuard({ repoRoot });
    expect(() =>
      guard.checkModulePath(NodePath.join(mobileProj, "node_modules/mit-runtime-ui/index.js")),
    ).not.toThrow();
    expect(() =>
      guard.checkModulePath(NodePath.join(mobileProj, "node_modules/lightningcss/index.js")),
    ).toThrow(/Disallowed copyleft.*lightningcss/i);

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

  it("pins @breezystack/lamejs notice to an upstream commit matching pnpm-lock.yaml and enforces readable dist/lamejs.js (HIGH 6)", async () => {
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

    // Staged @breezystack/lamejs must ship readable unminified dist/lamejs.js (not minified 15-line IIFE).
    const lameStage = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-lame-read-"));
    tempDirectories.push(lameStage);
    await NodeFSP.mkdir(NodePath.join(lameStage, "client/assets"), { recursive: true });
    await writeJson(NodePath.join(lameStage, "client/third-party-licenses.json"), {
      schemaVersion: 1,
      entries: [
        {
          bundles: ["web"],
          kind: "package",
          license: "LGPL-3.0",
          name: "heic-to",
          noticeText: "GNU LESSER GENERAL PUBLIC LICENSE Version 3",
          sourceUrl: "https://registry.npmjs.org/heic-to/-/heic-to-1.5.2.tgz",
          version: "1.5.2",
        },
      ],
    });
    await NodeFSP.writeFile(
      NodePath.join(lameStage, "client/assets/heic-to-1.5.2.js"),
      `${"const isHeic = async () => false;\nconst heicTo = async () => null;\n"}${"// line\n".repeat(60)}`,
      "utf8",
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
    await NodeFSP.writeFile(
      NodePath.join(lameDir, "dist/lamejs.js"),
      "/* minified 15-line bundle */\n".repeat(15),
      "utf8",
    );
    await expect(
      auditShippedArtifactDir({ artifactDir: lameStage, bundle: "cli-archive", repoRoot }),
    ).rejects.toThrow(/unminified\/readable/i);

    await NodeFSP.writeFile(
      NodePath.join(lameDir, "dist/lamejs.js"),
      "// readable encoder line\n".repeat(1200),
      "utf8",
    );
    await expect(
      auditShippedArtifactDir({ artifactDir: lameStage, bundle: "cli-archive", repoRoot }),
    ).resolves.toBeDefined();
  });

  it("rejects duplicate minified heic-to worker copies and incomplete source maps (HIGH 5)", async () => {
    const repoRoot = NodePath.resolve(import.meta.dirname, "../..");
    const webDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-heic-dup-"));
    tempDirectories.push(webDir);
    await NodeFSP.mkdir(NodePath.join(webDir, "assets"), { recursive: true });
    await writeJson(NodePath.join(webDir, "third-party-licenses.json"), {
      schemaVersion: 1,
      entries: [
        {
          bundles: ["web"],
          kind: "package",
          license: "LGPL-3.0",
          name: "heic-to",
          noticeText: "GNU LESSER GENERAL PUBLIC LICENSE Version 3",
          sourceUrl: "https://registry.npmjs.org/heic-to/-/heic-to-1.5.2.tgz",
          version: "1.5.2",
        },
      ],
    });
    await NodeFSP.writeFile(
      NodePath.join(webDir, "assets/heic-to-1.5.2.js"),
      `${"const isHeic = async () => false;\nconst heicTo = async () => null;\n"}${"// line\n".repeat(60)}`,
      "utf8",
    );
    // Incomplete map containing only src/index.js (missing libheif glue & worker.js) must fail.
    await writeJson(NodePath.join(webDir, "assets/heic-to-1.5.2.js.map"), {
      version: 3,
      file: "heic-to-1.5.2.js",
      sources: ["heic-to@1.5.2/src/index.js"],
      sourcesContent: ["index"],
      names: [],
      mappings: "AAAA",
    });
    await expect(
      auditShippedArtifactDir({ artifactDir: webDir, bundle: "web", repoRoot }),
    ).rejects.toThrow(/libheif-without-unsafe-eval\.js/);

    // Fix the source map, then add a duplicate minified worker copy -> must fail!
    await writeJson(NodePath.join(webDir, "assets/heic-to-1.5.2.js.map"), {
      version: 3,
      file: "heic-to-1.5.2.js",
      sources: [
        "heic-to@1.5.2/src/index.js",
        "heic-to@1.5.2/src/lib/libheif-without-unsafe-eval.js",
        "heic-to@1.5.2/src/worker.js",
      ],
      sourcesContent: ["index", "libheif", "worker"],
      names: [],
      mappings: "AAAA",
    });
    await NodeFSP.writeFile(
      NodePath.join(webDir, "assets/heic-to-deadbeef.js"),
      "/* second minified copy */\n",
      "utf8",
    );
    await expect(
      auditShippedArtifactDir({ artifactDir: webDir, bundle: "web", repoRoot }),
    ).rejects.toThrow(/Duplicate heic-to asset/);

    // Verify apps/web/vite.config.ts includes unminifiedHeicToAssetPlugin in worker.plugins.
    const webViteConfig = await NodeFSP.readFile(
      NodePath.join(repoRoot, "apps/web/vite.config.ts"),
      "utf8",
    );
    expect(webViteConfig).toMatch(/worker:\s*\{[\s\S]*unminifiedHeicToAssetPlugin/);
  });
});
