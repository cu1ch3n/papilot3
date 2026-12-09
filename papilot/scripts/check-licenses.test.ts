// @effect-diagnostics nodeBuiltinImport:off -- Test reads the checked-in exceptions file.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

import {
  EXCEPTIONS_PATH,
  classifyLicense,
  findLicenseViolations,
  parseExceptions,
  parsePnpmLicenses,
  type LicenseException,
} from "./check-licenses.ts";

const installPath = (id: string) => `/repo/node_modules/.pnpm/${id}/node_modules/pkg`;

// Stands in for reading `<path>/package.json`; an unlisted path has nothing installed.
const manifestsAt =
  (manifests: Record<string, { name: string; version: string }>) => (path: string) =>
    manifests[path];

const pnpmOutput = (byLicense: Record<string, ReadonlyArray<[string, ...string[]]>>) =>
  JSON.stringify(
    Object.fromEntries(
      Object.entries(byLicense).map(([license, packages]) => [
        license,
        packages.map(([name, ...versions]) => ({
          name,
          versions,
          license,
          paths: versions.map((version) => installPath(`${name}@${version}`)),
        })),
      ]),
    ),
  );

const violationsFor = (
  byLicense: Record<string, ReadonlyArray<[string, ...string[]]>>,
  exceptions: ReadonlyArray<LicenseException> = [],
  notInstalled: ReadonlyArray<string> = [],
) => {
  const installed = Object.values(byLicense)
    .flat()
    .flatMap(([name, ...versions]) => versions.map((version) => ({ name, version })))
    .filter(({ name, version }) => !notInstalled.includes(`${name}@${version}`));
  const packages = parsePnpmLicenses(
    pnpmOutput(byLicense),
    manifestsAt(
      Object.fromEntries(installed.map((pkg) => [installPath(`${pkg.name}@${pkg.version}`), pkg])),
    ),
  );
  return findLicenseViolations(packages, exceptions).map(
    (violation) => `${violation.name}@${violation.version}:${violation.problem}`,
  );
};

describe("check-licenses", () => {
  it("fails a planted GPL production dependency and passes LGPL and MPL ones", () => {
    expect(
      violationsFor({
        MIT: [["left-pad", "1.3.0"]],
        "GPL-3.0-only": [["planted-gpl", "1.0.0"]],
        "AGPL-3.0-or-later": [["planted-agpl", "2.0.0"]],
        "SSPL-1.0": [["planted-sspl", "3.0.0"]],
        "LGPL-3.0": [["heic-to", "1.5.2"]],
        "MPL-2.0": [["lightningcss", "1.33.0"]],
        "(MPL-2.0 OR Apache-2.0)": [["dompurify", "3.4.17"]],
      }),
    ).toEqual([
      "planted-gpl@1.0.0:strong-copyleft",
      "planted-agpl@2.0.0:strong-copyleft",
      "planted-sspl@3.0.0:strong-copyleft",
    ]);
  });

  it("fails unknown, unparseable and made-up license identifiers", () => {
    expect(
      violationsFor({
        Unknown: [["no-metadata", "0.1.0"]],
        "SEE LICENSE IN LICENSE.md": [["proprietary", "1.0.0"]],
        "MIT/X11": [["slashed", "0.0.8"]],
        "EUPL-1.2": [["unlisted", "1.0.0"]],
        "LGPL-nonsense": [["made-up", "1.0.0"]],
      }),
    ).toEqual([
      "no-metadata@0.1.0:unknown",
      "proprietary@1.0.0:unknown",
      "slashed@0.0.8:unknown",
      "unlisted@1.0.0:unknown",
      "made-up@1.0.0:unknown",
    ]);
  });

  it("evaluates SPDX OR, AND, WITH and case like the policy reads", () => {
    expect(classifyLicense("(MIT OR GPL-3.0-or-later)")).toBe("permissive");
    expect(classifyLicense("BSD-3-Clause OR GPL-2.0")).toBe("permissive");
    expect(classifyLicense("MIT AND LGPL-2.1-or-later")).toBe("weak-copyleft");
    expect(classifyLicense("MIT AND GPL-2.0-only")).toBe("strong-copyleft");
    expect(classifyLicense("GPL-2.0-only WITH Classpath-exception-2.0")).toBe("strong-copyleft");
    expect(classifyLicense("apache-2.0")).toBe("permissive");
    expect(classifyLicense("CC-BY-3.0")).toBe("permissive");
    expect(classifyLicense("CC-BY-SA-4.0")).toBe("unknown");
    expect(classifyLicense("CC-BY-NC-4.0")).toBe("unknown");
    expect(classifyLicense("(MIT")).toBe("unknown");
    expect(classifyLicense("MIT WITH")).toBe("unknown");
  });

  it("skips first-party workspace packages", () => {
    expect(violationsFor({ Unknown: [["@t3tools/mobile-terminal-native", "file:x"]] })).toEqual([]);
  });

  it("passes an exceptions entry only on its exact name and version", () => {
    const exceptions: LicenseException[] = [
      { name: "jsbi", version: "2.0.5", license: "Apache-2.0", reason: "LICENSE file" },
    ];
    expect(
      violationsFor(
        {
          Unknown: [
            ["jsbi", "2.0.5", "2.0.6"],
            ["jsbi-fork", "2.0.5"],
          ],
        },
        exceptions,
      ),
    ).toEqual(["jsbi@2.0.6:unknown", "jsbi-fork@2.0.5:unknown"]);
  });

  it("fails a listed package that is not installed, even with an exception", () => {
    const exceptions: LicenseException[] = [
      {
        name: "@cursor/sdk-win32-x64",
        version: "1.5.5",
        license: "LicenseRef-Cursor-SDK",
        reason: "x",
      },
      {
        name: "@cursor/sdk-linux-x64",
        version: "1.5.5",
        license: "LicenseRef-Cursor-SDK",
        reason: "x",
      },
    ];
    expect(
      violationsFor(
        {
          MIT: [["left-pad", "1.3.0"]],
          Unknown: [
            ["@cursor/sdk-win32-x64", "1.5.5"],
            ["@cursor/sdk-linux-x64", "1.5.5"],
          ],
        },
        exceptions,
        ["left-pad@1.3.0", "@cursor/sdk-win32-x64@1.5.5"],
      ),
    ).toEqual(["left-pad@1.3.0:not installed", "@cursor/sdk-win32-x64@1.5.5:not installed"]);
  });

  it("does not pair pnpm's separately deduped versions and paths by index", () => {
    // pnpm 12 output: pkg@1.0.0 has two peer-variant paths and pkg@2.0.0 was not installed.
    const listing = JSON.stringify({
      MIT: [
        {
          name: "pkg",
          versions: ["1.0.0", "2.0.0"],
          paths: [
            installPath("pkg@1.0.0_react@18.3.1"),
            installPath("pkg@1.0.0_react@19.2.0"),
            installPath("pkg@2.0.0"),
          ],
          license: "MIT",
        },
      ],
    });
    const packages = parsePnpmLicenses(
      listing,
      manifestsAt({
        [installPath("pkg@1.0.0_react@18.3.1")]: { name: "pkg", version: "1.0.0" },
        [installPath("pkg@1.0.0_react@19.2.0")]: { name: "pkg", version: "1.0.0" },
      }),
    );
    expect(
      findLicenseViolations(packages, []).map((v) => `${v.name}@${v.version}:${v.problem}`),
    ).toEqual(["pkg@2.0.0:not installed"]);
  });

  it("keeps the checked-in exceptions file well formed and pinned to exact versions", () => {
    const exceptions = parseExceptions(
      NodeFS.readFileSync(NodePath.resolve(import.meta.dirname, "../..", EXCEPTIONS_PATH), "utf8"),
    );
    expect(exceptions.length).toBeGreaterThan(0);
    for (const entry of exceptions) {
      expect(entry.version, entry.name).toMatch(/^[0-9][0-9A-Za-z.+-]*$/u);
    }
    expect(() => parseExceptions(JSON.stringify([{ name: "x", version: "1" }]))).toThrow(
      /needs a non-empty "license"/,
    );
  });
});
