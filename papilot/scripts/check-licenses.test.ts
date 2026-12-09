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

const pnpmOutput = (byLicense: Record<string, ReadonlyArray<[string, ...string[]]>>) =>
  JSON.stringify(
    Object.fromEntries(
      Object.entries(byLicense).map(([license, packages]) => [
        license,
        packages.map(([name, ...versions]) => ({ name, versions, license, paths: [] })),
      ]),
    ),
  );

const violationsFor = (
  byLicense: Record<string, ReadonlyArray<[string, ...string[]]>>,
  exceptions: ReadonlyArray<LicenseException> = [],
) =>
  findLicenseViolations(parsePnpmLicenses(pnpmOutput(byLicense)), exceptions).map(
    (violation) => `${violation.name}@${violation.version}:${violation.licenseClass}`,
  );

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
