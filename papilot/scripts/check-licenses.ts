// @effect-diagnostics nodeBuiltinImport:off globalConsole:off -- Standalone Node CLI guard script.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import spdxExpressionParse from "spdx-expression-parse";
import spdxLicenseIds from "spdx-license-ids" with { type: "json" };
import spdxDeprecatedLicenseIds from "spdx-license-ids/deprecated.json" with { type: "json" };

export type LicenseClass = "permissive" | "weak-copyleft" | "unknown" | "strong-copyleft";

export interface LicenseException {
  readonly name: string;
  readonly version: string;
  readonly license: string;
  readonly reason: string;
}

export interface ProductionPackage {
  readonly name: string;
  readonly version: string;
  readonly license: string;
  readonly installed: boolean;
}

export interface LicenseViolation extends ProductionPackage {
  readonly problem: LicenseClass | "not installed";
}

export const LICENSE_CHECK_TARGETS = [
  { name: "app", filters: ["./apps/desktop...", "./apps/server...", "./apps/web..."] },
  { name: "mobile", filters: ["./apps/mobile...", "./apps/mobile-nitro..."] },
] as const;

export const EXCEPTIONS_PATH = "papilot/license-exceptions.json";

const FIRST_PARTY_PREFIXES = ["@t3tools/", "@papilot/"];

const PERMISSIVE = new Set([
  "0BSD",
  "APACHE-2.0",
  "BLUEOAK-1.0.0",
  "BSD-2-CLAUSE",
  "BSD-3-CLAUSE",
  "BSL-1.0",
  "CC-BY-3.0",
  "CC-BY-4.0",
  "CC0-1.0",
  "ISC",
  "MIT",
  "MIT-0",
  "OFL-1.1",
  "PYTHON-2.0",
  "UNLICENSE",
  "ZLIB",
]);
const WEAK_COPYLEFT = /^(LGPL|MPL)-/u;
const STRONG_COPYLEFT = /^(A?GPL|SSPL)-/u;

// Ordered from most to least acceptable: OR keeps the best branch, AND the worst.
const RANKED_CLASSES: ReadonlyArray<LicenseClass> = [
  "permissive",
  "weak-copyleft",
  "unknown",
  "strong-copyleft",
];

type SpdxExpression =
  | { readonly license: string; readonly plus?: true; readonly exception?: string }
  | {
      readonly left: SpdxExpression;
      readonly conjunction: "and" | "or";
      readonly right: SpdxExpression;
    };

const parseSpdx: (expression: string) => SpdxExpression = spdxExpressionParse;

// The parser takes identifiers only in their canonical case; package metadata often lowercases them.
const CANONICAL_IDS = new Map(
  [...spdxLicenseIds, ...spdxDeprecatedLicenseIds].map((id) => [id.toUpperCase(), id]),
);

function classifyId(id: string): number {
  const upper = id.toUpperCase();
  if (STRONG_COPYLEFT.test(upper)) return 3;
  if (WEAK_COPYLEFT.test(upper)) return 1;
  return PERMISSIVE.has(upper) ? 0 : 2;
}

function rank(expression: SpdxExpression): number {
  if ("license" in expression) return classifyId(expression.license);
  const left = rank(expression.left);
  const right = rank(expression.right);
  return expression.conjunction === "or" ? Math.min(left, right) : Math.max(left, right);
}

/** Classifies an SPDX expression; one that does not parse, or names an unknown id, is `unknown`. */
export function classifyLicense(expression: string): LicenseClass {
  const canonical = expression.replace(
    /[A-Za-z0-9.-]+/gu,
    (token) => CANONICAL_IDS.get(token.toUpperCase()) ?? token,
  );
  try {
    return RANKED_CLASSES[rank(parseSpdx(canonical))]!;
  } catch {
    return "unknown";
  }
}

export interface InstalledManifest {
  readonly name?: unknown;
  readonly version?: unknown;
}

function readInstalledManifest(path: string): InstalledManifest | undefined {
  try {
    return JSON.parse(NodeFS.readFileSync(NodePath.join(path, "package.json"), "utf8"));
  } catch {
    return undefined;
  }
}

/**
 * Flattens `pnpm licenses list --json` output, skipping first-party packages. pnpm also lists a
 * package it skipped installing (as `Unknown`, at a path that does not exist), and it dedupes
 * `versions` and `paths` separately, so they do not pair by index. A version counts as installed
 * only if one of the entry's paths holds that exact name and version.
 */
export function parsePnpmLicenses(
  json: string,
  readManifest: (path: string) => InstalledManifest | undefined = readInstalledManifest,
): ProductionPackage[] {
  const byLicense = JSON.parse(json) as Record<
    string,
    ReadonlyArray<{
      readonly name: string;
      readonly versions: ReadonlyArray<string>;
      readonly paths?: ReadonlyArray<string>;
    }>
  >;
  return Object.entries(byLicense).flatMap(([license, entries]) =>
    entries
      .filter((entry) => !FIRST_PARTY_PREFIXES.some((prefix) => entry.name.startsWith(prefix)))
      .flatMap((entry) => {
        const installedVersions = new Set(
          (entry.paths ?? [])
            .map(readManifest)
            .filter((manifest) => manifest?.name === entry.name)
            .map((manifest) => manifest?.version),
        );
        return entry.versions.map((version) => ({
          name: entry.name,
          version,
          license,
          installed: installedVersions.has(version),
        }));
      }),
  );
}

export function parseExceptions(json: string): LicenseException[] {
  const entries = JSON.parse(json) as unknown;
  if (!Array.isArray(entries)) throw new Error(`${EXCEPTIONS_PATH} must be a JSON array.`);
  return entries.map((entry: Record<string, unknown>, index) => {
    for (const field of ["name", "version", "license", "reason"]) {
      if (typeof entry[field] !== "string" || entry[field].trim() === "") {
        throw new Error(`${EXCEPTIONS_PATH}[${index}] needs a non-empty "${field}".`);
      }
    }
    return entry as unknown as LicenseException;
  });
}

export function findLicenseViolations(
  packages: ReadonlyArray<ProductionPackage>,
  exceptions: ReadonlyArray<LicenseException>,
): LicenseViolation[] {
  const excepted = new Set(exceptions.map((entry) => `${entry.name}@${entry.version}`));
  return packages.flatMap((pkg): LicenseViolation[] => {
    // An exception vouches for a package's files, so it never covers one that is not there.
    if (!pkg.installed) return [{ ...pkg, problem: "not installed" }];
    const licenseClass = classifyLicense(pkg.license);
    if (licenseClass === "permissive" || licenseClass === "weak-copyleft") return [];
    if (excepted.has(`${pkg.name}@${pkg.version}`)) return [];
    return [{ ...pkg, problem: licenseClass }];
  });
}

function listProductionPackages(cwd: string, filters: ReadonlyArray<string>): ProductionPackage[] {
  const output = NodeChildProcess.execFileSync(
    "vp",
    [
      "pm",
      "licenses",
      "list",
      "--json",
      "--",
      "--prod",
      ...filters.flatMap((f) => ["--filter", f]),
    ],
    { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "inherit"] },
  );
  return parsePnpmLicenses(output);
}

if (import.meta.main) {
  const repoRoot = NodePath.resolve(import.meta.dirname, "../..");
  const exceptions = parseExceptions(
    NodeFS.readFileSync(NodePath.join(repoRoot, EXCEPTIONS_PATH), "utf8"),
  );
  let failed = false;
  for (const target of LICENSE_CHECK_TARGETS) {
    const packages = listProductionPackages(repoRoot, target.filters);
    const violations = findLicenseViolations(packages, exceptions);
    if (violations.length === 0) {
      console.log(
        `License check passed for ${target.name}: ${packages.length} production packages.`,
      );
      continue;
    }
    failed = true;
    console.error(`License check failed for ${target.name}:`);
    for (const violation of violations) {
      console.error(
        `  - ${violation.name}@${violation.version}: ${violation.license} (${violation.problem})`,
      );
    }
  }
  if (failed) {
    console.error(
      `Strong copyleft and unknown licenses cannot ship. If the metadata is wrong or the license is acceptable after review, add an exact name and version entry to ${EXCEPTIONS_PATH}. A package that is not installed was skipped by the install, so fix the install; exceptions do not apply.`,
    );
    process.exitCode = 1;
  }
}
