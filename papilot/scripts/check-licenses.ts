// @effect-diagnostics nodeBuiltinImport:off globalConsole:off -- Standalone Node CLI guard script.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export type LicenseClass = "permissive" | "weak-copyleft" | "unknown" | "strong-copyleft";

export interface ProductionPackage {
  readonly name: string;
  readonly version: string;
  readonly license: string;
}

export interface LicenseException extends ProductionPackage {
  readonly reason: string;
}

export interface LicenseViolation extends ProductionPackage {
  readonly licenseClass: LicenseClass;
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

function classifyId(id: string): number {
  const upper = id.toUpperCase();
  if (STRONG_COPYLEFT.test(upper)) return 3;
  if (WEAK_COPYLEFT.test(upper)) return 1;
  return PERMISSIVE.has(upper) ? 0 : 2;
}

/** Classifies an SPDX expression; anything that does not parse is `unknown`. */
export function classifyLicense(expression: string): LicenseClass {
  const tokens = expression.match(/[()]|[^\s()]+/gu) ?? [];
  let position = 0;
  const peek = () => tokens[position]?.toUpperCase();
  const isOperator = (token: string | undefined) =>
    token === "AND" || token === "OR" || token === "WITH";

  const primary = (): number => {
    const token = tokens[position++];
    if (token === "(") {
      const rank = anyOf();
      if (tokens[position++] !== ")") throw new Error("unbalanced");
      return rank;
    }
    if (token === undefined || token === ")" || isOperator(token.toUpperCase())) {
      throw new Error("expected license id");
    }
    if (peek() === "WITH") {
      const exception = tokens[position + 1];
      if (exception === undefined || exception === "(" || exception === ")") {
        throw new Error("expected exception id");
      }
      position += 2;
    }
    return classifyId(token);
  };
  const allOf = (): number => {
    let rank = primary();
    while (peek() === "AND") {
      position += 1;
      rank = Math.max(rank, primary());
    }
    return rank;
  };
  const anyOf = (): number => {
    let rank = allOf();
    while (peek() === "OR") {
      position += 1;
      rank = Math.min(rank, allOf());
    }
    return rank;
  };

  try {
    const rank = anyOf();
    return position === tokens.length ? RANKED_CLASSES[rank]! : "unknown";
  } catch {
    return "unknown";
  }
}

/** Flattens `pnpm licenses list --json` output, skipping first-party packages. */
export function parsePnpmLicenses(json: string): ProductionPackage[] {
  const byLicense = JSON.parse(json) as Record<
    string,
    ReadonlyArray<{ readonly name: string; readonly versions: ReadonlyArray<string> }>
  >;
  return Object.entries(byLicense).flatMap(([license, entries]) =>
    entries
      .filter((entry) => !FIRST_PARTY_PREFIXES.some((prefix) => entry.name.startsWith(prefix)))
      .flatMap((entry) =>
        entry.versions.map((version) => ({ name: entry.name, version, license })),
      ),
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
  return packages.flatMap((pkg) => {
    const licenseClass = classifyLicense(pkg.license);
    if (licenseClass === "permissive" || licenseClass === "weak-copyleft") return [];
    if (excepted.has(`${pkg.name}@${pkg.version}`)) return [];
    return [{ ...pkg, licenseClass }];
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
        `  - ${violation.name}@${violation.version}: ${violation.license} (${violation.licenseClass})`,
      );
    }
  }
  if (failed) {
    console.error(
      `Strong copyleft and unknown licenses cannot ship. If the metadata is wrong or the license is acceptable after review, add an exact name and version entry to ${EXCEPTIONS_PATH}.`,
    );
    process.exitCode = 1;
  }
}
