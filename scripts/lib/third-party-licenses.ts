// @effect-diagnostics nodeBuiltinImport:off globalFetch:off - Vite's build plugin runs before an Effect runtime exists.

import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";
import * as NodeModule from "node:module";

import type { Plugin } from "vite-plus";

const execFileAsync = NodeUtil.promisify(NodeChildProcess.execFile);

const PINNED_LAMEJS_DIST_SHA256: Readonly<Record<string, string>> = {
  "1.2.7": "1c5f944911ccf2f6e29ab36c2e568363210ab16f50c0d76077060f40ecf91d28",
};

const THIRD_PARTY_LICENSES_FILE_NAME = "third-party-licenses.json";
const SPDX_LICENSE_LIST_VERSION = "v3.28.0";
const SPDX_LICENSE_LIST_REVISION = "c4a7237ec8f4654e867546f9f409749300f1bf4c";
const SPDX_TEMPLATE_DIRECTORY = "third-party-licenses/spdx";

export interface ThirdPartyLicenseEntry {
  readonly bundles: ReadonlyArray<string>;
  readonly kind: "custom" | "package";
  readonly license: string;
  readonly name: string;
  readonly noticeText: string;
  readonly sourceUrl: string | null;
  readonly version: string | null;
}

export interface ThirdPartyLicenseManifest {
  readonly schemaVersion: 1;
  readonly entries: ReadonlyArray<ThirdPartyLicenseEntry>;
}

export interface ThirdPartyLicensePackageManifest {
  readonly bundle: string;
  readonly path: string | URL;
}

export interface CopyleftAllowlistEntry {
  readonly id: string;
  readonly kind: "custom" | "package";
  readonly version: string;
  readonly license: string;
  readonly bundles: ReadonlyArray<string>;
  readonly sourceUrl: string;
  readonly reason: string;
}

export interface CopyleftAllowlist {
  readonly schemaVersion: 1;
  readonly entries: ReadonlyArray<CopyleftAllowlistEntry>;
}

export interface SpdxLicenseClassification {
  readonly status: "permissive" | "copyleft" | "invalid";
  readonly reason?: string;
}

export interface ThirdPartyLicensesPluginOptions {
  readonly configFile?: string | URL;
  readonly copyleftAllowlistFile?: string | URL;
  readonly copyleftAllowlist?: ReadonlyArray<CopyleftAllowlistEntry>;
  readonly lockfilePath?: string | URL;
  readonly packageManifests: ReadonlyArray<ThirdPartyLicensePackageManifest>;
  readonly bundleName: string;
  readonly disallowedPackagesByBundle?: Readonly<Record<string, ReadonlyArray<string>>>;
  readonly disallowCopyleftLicenses?: boolean;
  readonly allowedCopyleftPackages?: ReadonlyArray<string>;
}

interface GeneratedNoticeConfigEntry {
  readonly copyrights?: ReadonlyArray<string>;
  readonly licenseId: string;
  readonly preamble?: ReadonlyArray<string>;
}

interface PackageJson {
  readonly bin?: unknown;
  readonly browser?: unknown;
  readonly dependencies?: Readonly<Record<string, string>>;
  readonly exports?: unknown;
  readonly homepage?: unknown;
  readonly license?: unknown;
  readonly licenses?: unknown;
  readonly main?: unknown;
  readonly module?: unknown;
  readonly name?: unknown;
  readonly optionalDependencies?: Readonly<Record<string, string>>;
  readonly "react-native"?: unknown;
  readonly repository?: unknown;
  readonly sass?: unknown;
  readonly style?: unknown;
  readonly types?: unknown;
  readonly typings?: unknown;
  readonly version?: unknown;
}

interface CustomNoticeConfigEntry {
  readonly bundles?: ReadonlyArray<string>;
  readonly includeInBundles?: ReadonlyArray<string>;
  readonly license: string;
  readonly name: string;
  readonly generatedNotices?: ReadonlyArray<GeneratedNoticeConfigEntry>;
  readonly noticeFiles?: ReadonlyArray<string>;
  readonly sourceUrl?: string;
  readonly version?: string;
}

interface PackageNoticeOverrideConfigEntry {
  readonly generatedNotices?: ReadonlyArray<GeneratedNoticeConfigEntry>;
  readonly license?: string;
  readonly name?: string;
  readonly noticeFile?: string;
  readonly repositoryUrl?: string;
  readonly sourceUrl?: string;
  readonly version?: string;
}

interface ThirdPartyLicensesConfig {
  readonly customNotices: ReadonlyArray<CustomNoticeConfigEntry>;
  readonly packageOverrides: ReadonlyArray<PackageNoticeOverrideConfigEntry>;
}

interface SpdxLicenseDetails {
  readonly licenseId: string;
  readonly licenseText: string;
}

interface CollectedPackage {
  readonly bundles: Set<string>;
  readonly packageJson: PackageJson;
  readonly packageRoot: string;
}

interface UnresolvedDependency {
  readonly bundle: string;
  readonly dependencyName: string;
  readonly fromLicense: string | null;
  readonly fromName: string;
  readonly fromVersion: string | null;
  readonly optional: boolean;
  readonly specifier: string;
}

interface PackageCollection {
  readonly byIdentity: Map<string, CollectedPackage>;
  readonly unresolved: UnresolvedDependency[];
}

const EMPTY_CONFIG: ThirdPartyLicensesConfig = {
  customNotices: [],
  packageOverrides: [],
};

const NOTICE_FILE_PATTERN = /^(?:licen[cs]e|copying|notice)(?:[._-].*)?$/i;
const NOTICE_TEXT_EXTENSIONS = new Set([
  "",
  ".0bsd",
  ".agpl",
  ".apache2",
  ".bsd",
  ".gpl",
  ".isc",
  ".lgpl",
  ".markdown",
  ".md",
  ".mit",
  ".mpl",
  ".mpl2",
  ".rst",
  ".txt",
  ".unlicense",
]);
const FIRST_PARTY_PACKAGE_PREFIX = "@t3tools/";

function isNoticeTextFile(fileName: string): boolean {
  return (
    NOTICE_FILE_PATTERN.test(fileName) &&
    NOTICE_TEXT_EXTENSIONS.has(NodePath.extname(fileName).toLowerCase())
  );
}

function asPath(value: string | URL): string {
  return value instanceof URL ? NodeURL.fileURLToPath(value) : NodePath.resolve(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readRequiredString(value: Record<string, unknown>, key: string, context: string): string {
  const field = value[key];
  if (typeof field !== "string" || field.trim().length === 0) {
    throw new Error(`${context} must define a non-empty "${key}" string.`);
  }
  return field.trim();
}

function readOptionalString(
  value: Record<string, unknown>,
  key: string,
  context: string,
): string | undefined {
  const field = value[key];
  if (field === undefined) return undefined;
  if (typeof field !== "string" || field.trim().length === 0) {
    throw new Error(`${context} must define "${key}" as a non-empty string when present.`);
  }
  return field.trim();
}

function readOptionalStringArray(
  value: Record<string, unknown>,
  key: string,
  context: string,
): ReadonlyArray<string> | undefined {
  const field = value[key];
  if (field === undefined) return undefined;
  if (
    !Array.isArray(field) ||
    field.length === 0 ||
    field.some((entry) => typeof entry !== "string" || entry.trim().length === 0)
  ) {
    throw new Error(`${context} must define "${key}" as a non-empty string array.`);
  }
  return field.map((entry) => (entry as string).trim());
}

function decodeGeneratedNotice(value: unknown, context: string): GeneratedNoticeConfigEntry {
  if (!isRecord(value)) throw new Error(`${context} must be an object.`);
  const copyrights = readOptionalStringArray(value, "copyrights", context);
  const preamble = readOptionalStringArray(value, "preamble", context);
  return {
    licenseId: readRequiredString(value, "licenseId", context),
    ...(copyrights !== undefined ? { copyrights } : {}),
    ...(preamble !== undefined ? { preamble } : {}),
  };
}

function decodeGeneratedNotices(
  value: unknown,
  context: string,
): ReadonlyArray<GeneratedNoticeConfigEntry> | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(`${context} must define "generatedNotices" as a non-empty array.`);
  }
  return value.map((entry, index) =>
    decodeGeneratedNotice(entry, `${context} generated notice at index ${String(index)}`),
  );
}

function decodeCustomNotices(value: unknown): ReadonlyArray<CustomNoticeConfigEntry> {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    throw new Error('Third-party license config field "customNotices" must be an array.');
  }
  return value.map((entry, index) => {
    const context = `Third-party custom notice at index ${String(index)}`;
    if (!isRecord(entry)) throw new Error(`${context} must be an object.`);
    const version = readOptionalString(entry, "version", context);
    const sourceUrl = readOptionalString(entry, "sourceUrl", context);
    const bundles = readOptionalStringArray(entry, "bundles", context);
    const includeInBundles = readOptionalStringArray(entry, "includeInBundles", context);
    const noticeFile = readOptionalString(entry, "noticeFile", context);
    const noticeFiles = readOptionalStringArray(entry, "noticeFiles", context);
    const generatedNotices = decodeGeneratedNotices(entry.generatedNotices, context);
    const noticeSourceCount =
      Number(noticeFile !== undefined) +
      Number(noticeFiles !== undefined) +
      Number(generatedNotices !== undefined);
    if (noticeSourceCount !== 1) {
      throw new Error(
        `${context} must define exactly one of "noticeFile", "noticeFiles", or "generatedNotices".`,
      );
    }
    return {
      name: readRequiredString(entry, "name", context),
      license: readRequiredString(entry, "license", context),
      ...(noticeFile !== undefined ? { noticeFiles: [noticeFile] } : {}),
      ...(noticeFiles !== undefined ? { noticeFiles } : {}),
      ...(generatedNotices !== undefined ? { generatedNotices } : {}),
      ...(version !== undefined ? { version } : {}),
      ...(sourceUrl !== undefined ? { sourceUrl } : {}),
      ...(bundles !== undefined ? { bundles } : {}),
      ...(includeInBundles !== undefined ? { includeInBundles } : {}),
    };
  });
}

function decodePackageOverrides(value: unknown): ReadonlyArray<PackageNoticeOverrideConfigEntry> {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    throw new Error('Third-party license config field "packageOverrides" must be an array.');
  }
  return value.map((entry, index) => {
    const context = `Third-party package override at index ${String(index)}`;
    if (!isRecord(entry)) throw new Error(`${context} must be an object.`);
    const name = readOptionalString(entry, "name", context);
    const repositoryUrl = readOptionalString(entry, "repositoryUrl", context);
    if ((name === undefined) === (repositoryUrl === undefined)) {
      throw new Error(`${context} must define exactly one of "name" or "repositoryUrl".`);
    }
    const version = readOptionalString(entry, "version", context);
    const license = readOptionalString(entry, "license", context);
    const noticeFile = readOptionalString(entry, "noticeFile", context);
    const generatedNotice =
      entry.generatedNotice === undefined
        ? undefined
        : decodeGeneratedNotice(entry.generatedNotice, `${context} generated notice`);
    const generatedNotices = decodeGeneratedNotices(entry.generatedNotices, context);
    if (
      Number(noticeFile !== undefined) +
        Number(generatedNotice !== undefined) +
        Number(generatedNotices !== undefined) >
      1
    ) {
      throw new Error(
        `${context} can define only one of "noticeFile", "generatedNotice", or "generatedNotices".`,
      );
    }
    const sourceUrl = readOptionalString(entry, "sourceUrl", context);
    return {
      ...(name !== undefined ? { name } : {}),
      ...(repositoryUrl !== undefined ? { repositoryUrl } : {}),
      ...(version !== undefined ? { version } : {}),
      ...(license !== undefined ? { license } : {}),
      ...(noticeFile !== undefined ? { noticeFile } : {}),
      ...(generatedNotice !== undefined ? { generatedNotices: [generatedNotice] } : {}),
      ...(generatedNotices !== undefined ? { generatedNotices } : {}),
      ...(sourceUrl !== undefined ? { sourceUrl } : {}),
    };
  });
}

async function readConfig(configFile: string | URL | undefined): Promise<{
  readonly config: ThirdPartyLicensesConfig;
  readonly directory: string;
}> {
  if (configFile === undefined) {
    return { config: EMPTY_CONFIG, directory: NodePath.resolve(".") };
  }
  const configPath = asPath(configFile);
  const source = await NodeFSP.readFile(configPath, "utf8");
  const decoded = JSON.parse(source) as unknown;
  if (!isRecord(decoded)) throw new Error("Third-party license config must contain an object.");
  return {
    config: {
      customNotices: decodeCustomNotices(decoded.customNotices),
      packageOverrides: decodePackageOverrides(decoded.packageOverrides),
    },
    directory: NodePath.dirname(configPath),
  };
}

function spdxTemplatePath(configDirectory: string, licenseId: string): string {
  return NodePath.join(
    configDirectory,
    SPDX_TEMPLATE_DIRECTORY,
    SPDX_LICENSE_LIST_VERSION,
    `${licenseId}.json`,
  );
}

function decodeSpdxLicenseDetails(value: unknown, expectedLicenseId: string): SpdxLicenseDetails {
  if (
    !isRecord(value) ||
    value.licenseId !== expectedLicenseId ||
    typeof value.licenseText !== "string" ||
    value.licenseText.trim().length === 0
  ) {
    throw new Error(`SPDX returned invalid license details for ${expectedLicenseId}.`);
  }
  return { licenseId: expectedLicenseId, licenseText: value.licenseText.trim() };
}

async function readSpdxLicense(
  configDirectory: string,
  licenseId: string,
): Promise<SpdxLicenseDetails | null> {
  try {
    const source = await NodeFSP.readFile(spdxTemplatePath(configDirectory, licenseId), "utf8");
    return decodeSpdxLicenseDetails(JSON.parse(source) as unknown, licenseId);
  } catch (error) {
    const code = isRecord(error) && typeof error.code === "string" ? error.code : null;
    if (code === "ENOENT") return null;
    throw error;
  }
}

async function downloadSpdxLicense(configDirectory: string, licenseId: string): Promise<void> {
  const url = `https://raw.githubusercontent.com/spdx/license-list-data/${SPDX_LICENSE_LIST_REVISION}/json/details/${encodeURIComponent(licenseId)}.json`;
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(
      `Could not download SPDX license ${licenseId}: HTTP ${String(response.status)}.`,
    );
  }
  const details = decodeSpdxLicenseDetails((await response.json()) as unknown, licenseId);
  const templatePath = spdxTemplatePath(configDirectory, licenseId);
  await NodeFSP.mkdir(NodePath.dirname(templatePath), { recursive: true });
  await NodeFSP.writeFile(templatePath, `${JSON.stringify(details, null, 2)}\n`, "utf8");
}

function renderGeneratedNotice(config: GeneratedNoticeConfigEntry, licenseText: string): string {
  const copyrights = config.copyrights ?? [];
  let renderedLicense = licenseText;
  if (copyrights.length > 0) {
    const placeholderPattern = /^Copyright[^\n]*(?:<year>|<copyright holders>|<owner>)[^\n]*$/m;
    if (placeholderPattern.test(renderedLicense)) {
      renderedLicense = renderedLicense.replace(placeholderPattern, copyrights.join("\n"));
    } else if (config.licenseId === "ISC") {
      renderedLicense = renderedLicense.replace(
        /^(?:Copyright[^\n]*\n)+/m,
        `${copyrights.join("\n")}\n`,
      );
    } else {
      renderedLicense = `${copyrights.join("\n")}\n\n${renderedLicense}`;
    }
  }
  return [...(config.preamble ?? []), renderedLicense].join("\n\n").trim();
}

async function generatedNoticeText(
  configs: ReadonlyArray<GeneratedNoticeConfigEntry>,
  configDirectory: string,
): Promise<string> {
  const sections = await Promise.all(
    configs.map(async (config) => {
      const details = await readSpdxLicense(configDirectory, config.licenseId);
      if (!details) {
        throw new Error(
          `SPDX license template ${config.licenseId} is missing. Run \`vp run licenses:sync\` and commit ${SPDX_TEMPLATE_DIRECTORY}.`,
        );
      }
      return renderGeneratedNotice(config, details.licenseText);
    }),
  );
  return sections.join("\n\n---\n\n");
}

function configuredGeneratedNotices(
  config: ThirdPartyLicensesConfig,
): ReadonlyArray<GeneratedNoticeConfigEntry> {
  return [
    ...config.customNotices.flatMap((notice) => notice.generatedNotices ?? []),
    ...config.packageOverrides.flatMap((override) => override.generatedNotices ?? []),
  ];
}

async function syncConfiguredGeneratedNotices(
  config: ThirdPartyLicensesConfig,
  directory: string,
): Promise<void> {
  const licenseIds = [
    ...new Set(configuredGeneratedNotices(config).map((notice) => notice.licenseId)),
  ].sort((left, right) => left.localeCompare(right));
  await Promise.all(
    licenseIds.map(async (licenseId) => {
      if (!(await readSpdxLicense(directory, licenseId))) {
        await downloadSpdxLicense(directory, licenseId);
      }
    }),
  );
}

export async function syncThirdPartyLicenseNotices(configFile: string | URL): Promise<void> {
  const { config, directory } = await readConfig(configFile);
  await syncConfiguredGeneratedNotices(config, directory);
}

async function readPackageJson(packageJsonPath: string): Promise<PackageJson> {
  const source = await NodeFSP.readFile(packageJsonPath, "utf8");
  const value = JSON.parse(source) as unknown;
  if (!isRecord(value)) throw new Error(`Package manifest is not an object: ${packageJsonPath}`);
  return value as PackageJson;
}

function packageIdentity(packageJson: PackageJson, packageRoot: string): string {
  const name =
    typeof packageJson.name === "string" ? packageJson.name : NodePath.basename(packageRoot);
  const version = typeof packageJson.version === "string" ? packageJson.version : "unknown";
  return `${name}@${version}`;
}

async function findPackageRoot(
  resolvedPath: string,
  expectedName?: string,
): Promise<{ readonly packageJson: PackageJson; readonly packageRoot: string } | null> {
  let current = NodePath.dirname(resolvedPath);
  const root = NodePath.parse(current).root;

  while (current !== root) {
    const packageJsonPath = NodePath.join(current, "package.json");
    try {
      const packageJson = await readPackageJson(packageJsonPath);
      const matchesExpectedPackage =
        expectedName !== undefined
          ? packageJson.name === expectedName
          : typeof packageJson.name === "string" && typeof packageJson.version === "string";
      if (matchesExpectedPackage) {
        return { packageJson, packageRoot: await NodeFSP.realpath(current) };
      }
    } catch (error) {
      const code = isRecord(error) && typeof error.code === "string" ? error.code : null;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
    }
    current = NodePath.dirname(current);
  }
  return null;
}

async function resolveDependencyPackage(
  dependencyName: string,
  fromPackageJsonPath: string,
  requireFromPackage: NodeRequire = NodeModule.createRequire(fromPackageJsonPath),
): Promise<{ readonly packageJson: PackageJson; readonly packageRoot: string } | null> {
  const candidates = [`${dependencyName}/package.json`, dependencyName];
  for (const candidate of candidates) {
    try {
      const resolved = requireFromPackage.resolve(candidate);
      const found = await findPackageRoot(resolved, dependencyName);
      if (found) return found;
    } catch (error) {
      const code = isRecord(error) && typeof error.code === "string" ? error.code : null;
      if (code !== "MODULE_NOT_FOUND" && code !== "ERR_PACKAGE_PATH_NOT_EXPORTED") throw error;
    }
  }

  let current = NodePath.dirname(fromPackageJsonPath);
  const root = NodePath.parse(current).root;
  while (true) {
    const packageRoot = NodePath.join(current, "node_modules", dependencyName);
    try {
      const packageJson = await readPackageJson(NodePath.join(packageRoot, "package.json"));
      if (packageJson.name === dependencyName) {
        return { packageJson, packageRoot: await NodeFSP.realpath(packageRoot) };
      }
    } catch (error) {
      const code = isRecord(error) && typeof error.code === "string" ? error.code : null;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
    }
    if (current === root) break;
    current = NodePath.dirname(current);
  }
  return null;
}

function dependencyNames(packageJson: PackageJson): ReadonlyArray<string> {
  return [
    ...new Set([
      ...Object.keys(packageJson.dependencies ?? {}),
      ...Object.keys(packageJson.optionalDependencies ?? {}),
    ]),
  ].sort((left, right) => left.localeCompare(right));
}

interface ExportTarget {
  readonly path: string;
  readonly underTypesCondition: boolean;
}

function exportTargets(value: unknown, underTypesCondition = false): ReadonlyArray<ExportTarget> {
  if (typeof value === "string") return [{ path: value, underTypesCondition }];
  if (Array.isArray(value))
    return value.flatMap((item) => exportTargets(item, underTypesCondition));
  if (value === null || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, item]) =>
    exportTargets(item, underTypesCondition || key.startsWith("types") || key === "typings"),
  );
}

function isTypeDeclaration(target: ExportTarget): boolean {
  return (
    target.underTypesCondition ||
    /\.d\.[cm]?ts$/u.test(target.path) ||
    target.path === "./package.json"
  );
}

function isDeclared(value: unknown): boolean {
  if (typeof value === "string") return value.trim() !== "";
  return value !== null && typeof value === "object" && Object.keys(value).length > 0;
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await NodeFSP.access(path);
    return true;
  } catch {
    return false;
  }
}

/** Type declarations plus no JS entry mean nothing ships; a types name/condition alone does not prove that. */
async function isTypeOnlyPackage(packageJson: PackageJson, packageRoot: string): Promise<boolean> {
  const targets = exportTargets(packageJson.exports);
  const declaresTypes =
    isDeclared(packageJson.types) ||
    isDeclared(packageJson.typings) ||
    targets.some(isTypeDeclaration);
  if (!declaresTypes) return false;
  const entries = [
    packageJson.main,
    packageJson.module,
    packageJson.browser,
    packageJson["react-native"],
    packageJson.bin,
    packageJson.style,
    packageJson.sass,
  ];
  if (entries.some(isDeclared) || targets.some((target) => !isTypeDeclaration(target))) {
    return false;
  }
  // Without `exports`, Node still loads the package's index file, an empty `main` included.
  if (packageJson.exports !== undefined && packageJson.exports !== null) return true;
  for (const indexFile of ["index.js", "index.json", "index.node"]) {
    if (await fileExists(NodePath.join(packageRoot, indexFile))) return false;
  }
  return true;
}

async function collectProductionDependencyPackages(
  packageManifests: ReadonlyArray<ThirdPartyLicensePackageManifest>,
): Promise<PackageCollection> {
  const collection: PackageCollection = {
    byIdentity: new Map(),
    unresolved: [],
  };
  const visited = new Set<string>();
  const unresolvedKeys = new Set<string>();
  const pkgJsonCache = new Map<string, Promise<PackageJson>>();
  const typeOnlyCache = new Map<string, Promise<boolean>>();
  const resolvedDepCache = new Map<
    string,
    Promise<{ readonly packageJson: PackageJson; readonly packageRoot: string } | null>
  >();

  const readCachedPkgJson = (path: string): Promise<PackageJson> => {
    let cached = pkgJsonCache.get(path);
    if (!cached) {
      cached = readPackageJson(path);
      pkgJsonCache.set(path, cached);
    }
    return cached;
  };

  const isCachedTypeOnly = (pkgJson: PackageJson, pkgRoot: string): Promise<boolean> => {
    let cached = typeOnlyCache.get(pkgRoot);
    if (!cached) {
      cached = isTypeOnlyPackage(pkgJson, pkgRoot);
      typeOnlyCache.set(pkgRoot, cached);
    }
    return cached;
  };

  const visitManifest = async (packageJsonPath: string, bundle: string): Promise<void> => {
    const packageJson = await readCachedPkgJson(packageJsonPath);
    const optionalSet = new Set(Object.keys(packageJson.optionalDependencies ?? {}));
    const allSpecs: Record<string, string> = {
      ...packageJson.optionalDependencies,
      ...packageJson.dependencies,
    };
    const fromName =
      typeof packageJson.name === "string"
        ? packageJson.name
        : NodePath.basename(NodePath.dirname(packageJsonPath));
    const fromVersion = typeof packageJson.version === "string" ? packageJson.version : null;
    const fromLicense = normalizeLicense(packageJson);
    const requireFromPackage = NodeModule.createRequire(packageJsonPath);
    const deps = dependencyNames(packageJson);

    const resolvedList = await Promise.all(
      deps.map((dependencyName) => {
        const cacheKey = `${packageJsonPath}\0${dependencyName}`;
        let pending = resolvedDepCache.get(cacheKey);
        if (!pending) {
          pending = resolveDependencyPackage(dependencyName, packageJsonPath, requireFromPackage);
          resolvedDepCache.set(cacheKey, pending);
        }
        return pending.then((resolved) => ({ dependencyName, resolved }));
      }),
    );

    const nextVisits: Array<Promise<void>> = [];
    for (const { dependencyName, resolved } of resolvedList) {
      if (!resolved) {
        const key = `${bundle}:${fromName}:${dependencyName}`;
        if (!unresolvedKeys.has(key)) {
          unresolvedKeys.add(key);
          collection.unresolved.push({
            bundle,
            dependencyName,
            fromLicense,
            fromName,
            fromVersion,
            optional: optionalSet.has(dependencyName),
            specifier: allSpecs[dependencyName] ?? "",
          });
        }
        continue;
      }
      const visitKey = `${bundle}:${resolved.packageRoot}`;
      if (visited.has(visitKey)) continue;
      visited.add(visitKey);

      const dependencyPackageJsonPath = NodePath.join(resolved.packageRoot, "package.json");
      const name =
        typeof resolved.packageJson.name === "string" ? resolved.packageJson.name : dependencyName;
      // Type-only packages ship nothing, but what they depend on may, so the walk goes on below.
      if (
        !name.startsWith(FIRST_PARTY_PACKAGE_PREFIX) &&
        !(await isCachedTypeOnly(resolved.packageJson, resolved.packageRoot))
      ) {
        const identity = packageIdentity(resolved.packageJson, resolved.packageRoot);
        const existing = collection.byIdentity.get(identity);
        if (existing) {
          existing.bundles.add(bundle);
        } else {
          collection.byIdentity.set(identity, {
            bundles: new Set([bundle]),
            packageJson: resolved.packageJson,
            packageRoot: resolved.packageRoot,
          });
        }
      }

      nextVisits.push(visitManifest(dependencyPackageJsonPath, bundle));
    }
    await Promise.all(nextVisits);
  };

  await Promise.all(
    packageManifests.map((manifest) => visitManifest(asPath(manifest.path), manifest.bundle)),
  );
  return collection;
}

function moduleFilePath(moduleId: string): string | null {
  if (moduleId.startsWith("\0") || moduleId.includes("\0")) return null;
  const withoutQuery = moduleId.split(/[?#]/, 1)[0] ?? moduleId;
  const viteFilePath = withoutQuery.startsWith("/@fs/")
    ? withoutQuery.slice("/@fs/".length)
    : withoutQuery;
  const filePath = withoutQuery.startsWith("file:")
    ? NodeURL.fileURLToPath(withoutQuery)
    : /^[A-Za-z]:[\\/]/.test(viteFilePath)
      ? viteFilePath
      : NodePath.resolve("/", viteFilePath);
  const normalized = filePath.replaceAll("\\", "/");
  return normalized.includes("/node_modules/") ? filePath : null;
}

async function addBundledModulePackages(
  collection: PackageCollection,
  moduleIds: ReadonlyArray<string>,
  bundle: string,
): Promise<void> {
  for (const moduleId of moduleIds) {
    const filePath = moduleFilePath(moduleId);
    if (!filePath) continue;
    let found: Awaited<ReturnType<typeof findPackageRoot>>;
    try {
      found = await findPackageRoot(await NodeFSP.realpath(filePath));
    } catch (error) {
      const code = isRecord(error) && typeof error.code === "string" ? error.code : null;
      if (code === "ENOENT" || code === "ENOTDIR") continue;
      throw error;
    }
    if (!found || typeof found.packageJson.name !== "string") continue;
    if (found.packageJson.name.startsWith(FIRST_PARTY_PACKAGE_PREFIX)) continue;
    const identity = packageIdentity(found.packageJson, found.packageRoot);
    const existing = collection.byIdentity.get(identity);
    if (existing) {
      existing.bundles.add(bundle);
    } else {
      collection.byIdentity.set(identity, {
        bundles: new Set([bundle]),
        packageJson: found.packageJson,
        packageRoot: found.packageRoot,
      });
    }
  }
}

function normalizeLicense(packageJson: PackageJson): string | null {
  if (typeof packageJson.license === "string" && packageJson.license.trim().length > 0) {
    return packageJson.license.trim();
  }
  if (isRecord(packageJson.license) && typeof packageJson.license.type === "string") {
    return packageJson.license.type.trim() || null;
  }
  const declaredLicenses = Array.isArray(packageJson.license)
    ? packageJson.license
    : packageJson.licenses;
  if (Array.isArray(declaredLicenses)) {
    const licenses = declaredLicenses
      .map((entry) => {
        if (typeof entry === "string") return entry.trim();
        if (isRecord(entry) && typeof entry.type === "string") return entry.type.trim();
        return "";
      })
      .filter((entry) => entry.length > 0);
    if (licenses.length > 0) return licenses.join(" OR ");
  }
  return null;
}

function normalizeRepositoryUrl(value: unknown): string | null {
  const raw =
    typeof value === "string"
      ? value
      : isRecord(value) && typeof value.url === "string"
        ? value.url
        : null;
  if (!raw) return null;
  const trimmed = raw.trim();
  if (trimmed.startsWith("github:")) return `https://github.com/${trimmed.slice(7)}`;
  const normalized = trimmed
    .replace(/^git\+ssh:\/\/git@github\.com\//, "https://github.com/")
    .replace(/^git\+/, "")
    .replace(/^git@github\.com:/, "https://github.com/")
    .replace(/^ssh:\/\/(?:git@)?github\.com\//, "https://github.com/")
    .replace(/^git:\/\/github\.com\//, "https://github.com/")
    .replace(/#.*$/, "")
    .replace(/\.git$/, "");
  if (/^[\w.-]+\/[\w.-]+$/.test(normalized)) return `https://github.com/${normalized}`;
  return normalized;
}

function versionedNpmTarballUrl(name: string, version: string): string {
  const unscoped = name.includes("/") ? name.slice(name.lastIndexOf("/") + 1) : name;
  return `https://registry.npmjs.org/${name}/-/${unscoped}-${version}.tgz`;
}

function packageSourceUrl(packageJson: PackageJson, license?: string | null): string | null {
  if (
    license &&
    classifySpdxLicenseExpression(license).status === "copyleft" &&
    typeof packageJson.name === "string" &&
    typeof packageJson.version === "string" &&
    packageJson.version.trim().length > 0
  ) {
    return versionedNpmTarballUrl(packageJson.name.trim(), packageJson.version.trim());
  }
  if (typeof packageJson.homepage === "string" && packageJson.homepage.trim().length > 0) {
    return packageJson.homepage.trim();
  }
  return normalizeRepositoryUrl(packageJson.repository);
}

async function readPackageNoticeText(packageRoot: string): Promise<string | null> {
  const noticeFiles: string[] = [];
  const rootEntries = await NodeFSP.readdir(packageRoot, { withFileTypes: true });
  noticeFiles.push(
    ...rootEntries
      .filter((entry) => entry.isFile() && isNoticeTextFile(entry.name))
      .map((entry) => entry.name),
  );

  const collectNestedNoticeFiles = async (directory: string, depth: number): Promise<void> => {
    const directoryEntries = await NodeFSP.readdir(NodePath.join(packageRoot, directory), {
      withFileTypes: true,
    });
    const isLicenseDirectory = NodePath.basename(directory).toLowerCase() === "licenses";
    await Promise.all(
      directoryEntries.map(async (entry) => {
        const relativePath = NodePath.join(directory, entry.name);
        if (
          entry.isFile() &&
          (isNoticeTextFile(entry.name) ||
            (isLicenseDirectory &&
              NOTICE_TEXT_EXTENSIONS.has(NodePath.extname(entry.name).toLowerCase())))
        ) {
          noticeFiles.push(relativePath);
          return;
        }
        if (
          depth > 0 &&
          entry.isDirectory() &&
          entry.name !== "node_modules" &&
          entry.name !== ".git"
        ) {
          await collectNestedNoticeFiles(relativePath, depth - 1);
        }
      }),
    );
  };
  await Promise.all(
    rootEntries
      .filter(
        (entry) => entry.isDirectory() && entry.name !== "node_modules" && entry.name !== ".git",
      )
      .map((entry) => collectNestedNoticeFiles(entry.name, 2)),
  );
  noticeFiles.sort((left, right) => left.localeCompare(right));
  if (noticeFiles.length === 0) return null;

  const sections: string[] = [];
  for (const fileName of noticeFiles) {
    const contents = (await NodeFSP.readFile(NodePath.join(packageRoot, fileName), "utf8")).trim();
    if (contents.length === 0) continue;
    sections.push(noticeFiles.length === 1 ? contents : `${fileName}\n\n${contents}`);
  }
  return sections.length > 0 ? sections.join("\n\n---\n\n") : null;
}

function repositoryNoticeKey(packageJson: PackageJson, license: string): string | null {
  const repositoryUrl = normalizeRepositoryUrl(packageJson.repository);
  return repositoryUrl ? `${repositoryUrl.toLowerCase()}\n${license.toLowerCase()}` : null;
}

async function collectRepositoryNotices(
  collection: PackageCollection,
  config: ThirdPartyLicensesConfig,
  packageNotices: Map<string, Promise<string | null>>,
): Promise<ReadonlyMap<string, string>> {
  const notices = new Map<string, string>();
  const candidates = await Promise.all(
    [...collection.byIdentity.values()].map(async (collected) => {
      const name =
        typeof collected.packageJson.name === "string"
          ? collected.packageJson.name
          : NodePath.basename(collected.packageRoot);
      const version =
        typeof collected.packageJson.version === "string"
          ? collected.packageJson.version
          : "unknown";
      const override = findPackageOverride(
        config.packageOverrides,
        name,
        version,
        collected.packageJson,
      );
      const license = override?.license ?? normalizeLicense(collected.packageJson);
      if (!license) return null;
      const key = repositoryNoticeKey(collected.packageJson, license);
      if (!key) return null;
      const noticeText = await packageNoticeText(collected.packageRoot, packageNotices);
      return noticeText ? { key, noticeText } : null;
    }),
  );
  for (const candidate of candidates) {
    if (candidate && !notices.has(candidate.key)) notices.set(candidate.key, candidate.noticeText);
  }
  return notices;
}

function packageNoticeText(
  packageRoot: string,
  cache: Map<string, Promise<string | null>>,
): Promise<string | null> {
  const existing = cache.get(packageRoot);
  if (existing) return existing;
  const notice = readPackageNoticeText(packageRoot);
  cache.set(packageRoot, notice);
  return notice;
}

function findPackageOverride(
  overrides: ReadonlyArray<PackageNoticeOverrideConfigEntry>,
  name: string,
  version: string,
  packageJson: PackageJson,
): PackageNoticeOverrideConfigEntry | undefined {
  const repositoryUrl = normalizeRepositoryUrl(packageJson.repository)?.toLowerCase();
  const matchesRepository = (override: PackageNoticeOverrideConfigEntry) =>
    repositoryUrl !== undefined &&
    override.repositoryUrl !== undefined &&
    normalizeRepositoryUrl(override.repositoryUrl)?.toLowerCase() === repositoryUrl;
  return (
    overrides.find((override) => override.name === name && override.version === version) ??
    overrides.find((override) => override.name === name && override.version === undefined) ??
    overrides.find((override) => matchesRepository(override) && override.version === version) ??
    overrides.find((override) => matchesRepository(override) && override.version === undefined)
  );
}

async function packageEntry(
  collected: CollectedPackage,
  config: ThirdPartyLicensesConfig,
  configDirectory: string,
  packageNotices: Map<string, Promise<string | null>>,
  repositoryNotices: ReadonlyMap<string, string>,
): Promise<ThirdPartyLicenseEntry> {
  const name =
    typeof collected.packageJson.name === "string"
      ? collected.packageJson.name
      : NodePath.basename(collected.packageRoot);
  const version =
    typeof collected.packageJson.version === "string" ? collected.packageJson.version : "unknown";
  const override = findPackageOverride(
    config.packageOverrides,
    name,
    version,
    collected.packageJson,
  );
  const license = override?.license ?? normalizeLicense(collected.packageJson);
  if (!license || /^(?:unlicensed|proprietary)$/i.test(license)) {
    throw new Error(
      `${name}@${version} does not declare a distributable license. Add a package override in the third-party license config if the package publishes its notice elsewhere.`,
    );
  }

  const repositoryKey = repositoryNoticeKey(collected.packageJson, license);
  const noticeText = override?.generatedNotices
    ? await generatedNoticeText(override.generatedNotices, configDirectory)
    : override?.noticeFile
      ? (
          await NodeFSP.readFile(NodePath.resolve(configDirectory, override.noticeFile), "utf8")
        ).trim()
      : ((await packageNoticeText(collected.packageRoot, packageNotices)) ??
        (repositoryKey ? repositoryNotices.get(repositoryKey) : undefined));
  if (!noticeText) {
    throw new Error(
      `${name}@${version} does not include a license or notice file. Add a package override with "noticeFile" or "generatedNotice" in the third-party license config.`,
    );
  }

  return {
    bundles: [...collected.bundles].sort((left, right) => left.localeCompare(right)),
    kind: "package",
    license,
    name,
    noticeText,
    sourceUrl: override?.sourceUrl ?? packageSourceUrl(collected.packageJson, license),
    version,
  };
}

async function customEntries(
  config: ThirdPartyLicensesConfig,
  configDirectory: string,
  includedBundles: ReadonlySet<string>,
): Promise<ReadonlyArray<ThirdPartyLicenseEntry>> {
  const deviceToolVersions: unknown = JSON.parse(
    await NodeFSP.readFile(
      new URL("../../apps/server/src/device/deviceToolVersions.json", import.meta.url),
      "utf8",
    ),
  );
  if (!isRecord(deviceToolVersions)) throw new Error("Device tool versions must be an object.");
  const entries = await Promise.all(
    config.customNotices
      .filter(
        (notice) =>
          (notice.includeInBundles ?? notice.bundles) === undefined ||
          (notice.includeInBundles ?? notice.bundles)?.some((bundle) =>
            includedBundles.has(bundle),
          ),
      )
      .map(async (notice) => {
        const noticeText = notice.generatedNotices
          ? await generatedNoticeText(notice.generatedNotices, configDirectory)
          : (
              await Promise.all(
                notice.noticeFiles!.map(async (noticeFile) => {
                  const contents = (
                    await NodeFSP.readFile(NodePath.resolve(configDirectory, noticeFile), "utf8")
                  ).trim();
                  if (contents.length === 0) {
                    throw new Error(`Custom third-party notice "${notice.name}" is empty.`);
                  }
                  return contents;
                }),
              )
            ).join("\n\n---\n\n");
        if (noticeText.length === 0) {
          throw new Error(`Custom third-party notice "${notice.name}" is empty.`);
        }
        return {
          bundles: [...(notice.bundles ?? ["assets"])].sort((left, right) =>
            left.localeCompare(right),
          ),
          kind: "custom" as const,
          license: notice.license,
          name: notice.name,
          noticeText,
          sourceUrl: notice.sourceUrl ?? null,
          version:
            readOptionalString(deviceToolVersions, notice.name, "Device tool versions") ??
            notice.version ??
            null,
        };
      }),
  );
  return entries;
}

function entrySort(left: ThirdPartyLicenseEntry, right: ThirdPartyLicenseEntry): number {
  return (
    left.name.localeCompare(right.name) ||
    (left.version ?? "").localeCompare(right.version ?? "") ||
    left.kind.localeCompare(right.kind)
  );
}

function assertUniqueEntries(entries: ReadonlyArray<ThirdPartyLicenseEntry>): void {
  const identities = new Set<string>();
  for (const entry of entries) {
    const identity = JSON.stringify([entry.kind, entry.name, entry.version]);
    if (identities.has(identity)) {
      throw new Error(
        `Third-party license generation found a duplicate ${entry.kind} notice for ${entry.name}${entry.version ? `@${entry.version}` : ""}.`,
      );
    }
    identities.add(identity);
  }
}

function assertAllowedBundlePackages(
  collection: PackageCollection,
  bundledModuleIds: ReadonlyArray<string> | undefined,
  bundleName: string | undefined,
  disallowedPackagesByBundle: Readonly<Record<string, ReadonlyArray<string>>> | undefined,
): void {
  if (!disallowedPackagesByBundle) return;
  const violations: string[] = [];

  for (const collected of collection.byIdentity.values()) {
    const name =
      typeof collected.packageJson.name === "string"
        ? collected.packageJson.name
        : NodePath.basename(collected.packageRoot);
    for (const bundle of collected.bundles) {
      const disallowed = disallowedPackagesByBundle[bundle];
      if (!disallowed) continue;
      if (disallowed.some((pattern) => name === pattern || name.startsWith(`${pattern}/`))) {
        violations.push(`${name} in "${bundle}"`);
      }
    }
  }

  if (bundledModuleIds && bundleName) {
    const disallowed = disallowedPackagesByBundle[bundleName];
    if (disallowed && disallowed.length > 0) {
      for (const moduleId of bundledModuleIds) {
        const normalized = moduleId.replaceAll("\\", "/");
        for (const pattern of disallowed) {
          if (normalized.includes(`/node_modules/${pattern}/`) || normalized === pattern) {
            const label = `${pattern} in emitted "${bundleName}" module graph (${moduleId})`;
            if (!violations.includes(label)) violations.push(label);
          }
        }
      }
    }
  }

  if (violations.length > 0) {
    throw new Error(`Disallowed third-party package(s) detected: ${violations.sort().join(", ")}.`);
  }
}

const COPYLEFT_LICENSE_ID_PATTERN =
  /^(?:(?:A|L)?GPL(?:[-.][0-9]+(?:\.[0-9]+)?(?:-(?:only|or-later))?\+?)?|GFDL(?:-[0-9.]+(?:-(?:only|or-later|invariants-only|invariants-or-later|no-invariants-only|no-invariants-or-later))?)?|MPL(?:-[0-9.]+(?:-no-copyleft-exception)?)?|EPL(?:-[0-9.]+)?|CDDL(?:-[0-9.]+)?|EUPL(?:-[0-9.]+)?|CPL(?:-[0-9.]+)?|CECILL(?:-[0-9.BC]+)?|LPPL(?:-[0-9.a-z]+)?|CPAL(?:-[0-9.]+)?|APSL(?:-[0-9.]+)?|RPL(?:-[0-9.]+)?|QPL(?:-[0-9.]+)?|SSPL(?:-[0-9.]+)?|OSL(?:-[0-9.]+)?|CC-BY-SA(?:-[0-9.]+)?)$/i;

const PERMISSIVE_SPDX_LICENSE_IDS = new Set([
  "0bsd",
  "apache-2.0",
  "artistic-2.0",
  "blueoak-1.0.0",
  "bsd",
  "bsd-1-clause",
  "bsd-2-clause",
  "bsd-2-clause-patent",
  "bsd-2-clause-views",
  "bsd-3-clause",
  "bsd-3-clause-clear",
  "bsd-4-clause",
  "bsl-1.0",
  "bzip2-1.0.6",
  "cc-by-3.0",
  "cc-by-4.0",
  "cc0-1.0",
  "ftl",
  "hpnd",
  "icu",
  "ijg",
  "isc",
  "json",
  "khronos",
  "libpng",
  "libpng-2.0",
  "licenseref-anthropic-commercial",
  "licenseref-cursor-sdk",
  "mit",
  "mit-0",
  "mit-modern-variant",
  "ncsa",
  "ofl-1.1",
  "openssl",
  "postgresql",
  "psf-2.0",
  "python-2.0",
  "ruby",
  "ssleay",
  "unicode-3.0",
  "unicode-dfs-2016",
  "unlicense",
  "upl-1.0",
  "w3c",
  "wtfpl",
  "x11",
  "zlib",
]);

// Official SPDX License Exception IDs (SPDX License List 3.28.0).
const VALID_SPDX_EXCEPTION_IDS = new Set([
  "389-exception",
  "anonymous-agpl-exception",
  "asterix-exception",
  "autoconf-exception-2.0",
  "autoconf-exception-3.0",
  "autoconf-exception-generic",
  "autoconf-exception-generic-3.0",
  "autoconf-exception-macro",
  "bison-exception-1.24",
  "bison-exception-2.2",
  "bootloader-exception",
  "classpath-exception-2.0",
  "clisp-exception-2.0",
  "digirule-foss-exception",
  "ecos-exception-2.0",
  "epiphany-runtime-exception",
  "fawkes-runtime-exception",
  "fltk-exception",
  "fmt-exception",
  "font-exception-2.0",
  "freertos-exception-2.0",
  "gcc-exception-2.0",
  "gcc-exception-2.0-note",
  "gcc-exception-3.1",
  "gnat-exception",
  "gnome-examples-exception",
  "gnu-compiler-exception",
  "gnu-javamail-exception",
  "gpl-3.0-interface-exception",
  "gpl-3.0-linking-exception",
  "gpl-3.0-linking-source-exception",
  "gpl-cc-1.0",
  "gstreamer-exception-2005",
  "gstreamer-exception-2008",
  "harbour-exception",
  "i2p-gpl-java-exception",
  "independent-module-exception",
  "kicad-libraries-exception",
  "lgpl-3.0-linking-exception",
  "libpri-openid-exception",
  "libtool-exception",
  "linux-syscall-note",
  "llvm-exception",
  "lzma-exception",
  "mif-exception",
  "mpl-2.0-no-copyleft-exception",
  "mysql-floss-exception",
  "nokia-qt-exception-1.1",
  "ocaml-lgpl-linking-exception",
  "occt-exception-1.0",
  "openjdk-assembly-exception-1.0",
  "openssl-exception-gpl-3.0-plus",
  "openvpn-openssl-exception",
  "pcre2-exception",
  "ps-or-pdf-font-exception-20170817",
  "qt-gpl-exception-1.0",
  "qt-lgpl-exception-1.1",
  "qwt-exception-1.0",
  "rrdtool-floss-exception-2.0",
  "sane-exception",
  "shl-2.0",
  "shl-2.1",
  "stunnel-exception",
  "swift-exception",
  "tex-exception",
  "u-boot-exception-2.0",
  "universal-foss-exception-1.0",
  "wxwindows-exception-3.1",
  "x11vnc-openssl-exception",
  "zlib-acknowledgement",
]);

const STANDALONE_COPYLEFT_NOTICE_PATTERN =
  /GNU\s+(?:AFFERO\s+|LESSER\s+|LIBRARY\s+)?GENERAL\s+PUBLIC\s+LICENSE\s+Version\s+[0-9]|Mozilla\s+Public\s+License\s+Version\s+[0-9]|Eclipse\s+Public\s+License\s+(?:Version\s+)?[0-9]|Common\s+Development\s+and\s+Distribution\s+License|European\s+Union\s+Public\s+Licen[cs]e/i;
const SHORT_COPYLEFT_DECLARATION_PATTERN =
  /\b(?:(?:A|L)?GPL-[0-9.]+(?:-(?:only|or-later))?\+?|MPL-[0-9.]+|EPL-[0-9.]+|CDDL-[0-9.]+|EUPL-[0-9.]+|SSPL-[0-9.]+)\b/i;
const PERMISSIVE_NOTICE_INDICATOR_PATTERN =
  /MIT\s+License|Permission\s+is\s+hereby\s+granted|Apache\s+License|Redistribution\s+and\s+use\s+in\s+source|ISC\s+License|BSD\s+[23]-Clause|FreeType\s+License|zlib\s+License|Public\s+Domain|Creative\s+Commons\s+Zero|Unlicense|Boost\s+Software\s+License|Unicode\s+License/i;

function tokenizeSpdx(expression: string): string[] {
  const tokens: string[] = [];
  let index = 0;
  while (index < expression.length) {
    const ch = expression[index]!;
    if (/\s/.test(ch)) {
      index += 1;
    } else if (ch === "(" || ch === ")") {
      tokens.push(ch);
      index += 1;
    } else {
      let end = index;
      while (end < expression.length && !/[\s()]/.test(expression[end]!)) end += 1;
      tokens.push(expression.slice(index, end));
      index = end;
    }
  }
  return tokens;
}

/**
 * Strictly parses and classifies an SPDX license expression, failing closed on malformed
 * syntax (e.g. `GPL-3.0-only OR`, `MIT) AND GPL-3.0-only`, unmatched parentheses) or
 * unrecognized license identifiers.
 */
export function classifySpdxLicenseExpression(expression: string): SpdxLicenseClassification {
  const trimmed = expression.trim();
  if (trimmed.length === 0) {
    return { status: "invalid", reason: "Empty license expression" };
  }
  const tokens = tokenizeSpdx(trimmed);
  if (tokens.length === 0) {
    return { status: "invalid", reason: "Empty license expression" };
  }
  let pos = 0;

  const parseOr = (): SpdxLicenseClassification => {
    let result = parseAnd();
    if (result.status === "invalid") return result;
    while (pos < tokens.length && tokens[pos]!.toUpperCase() === "OR") {
      pos += 1;
      const right = parseAnd();
      if (right.status === "invalid") return right;
      result =
        result.status === "permissive" || right.status === "permissive"
          ? { status: "permissive" }
          : { status: "copyleft" };
    }
    return result;
  };

  const parseAnd = (): SpdxLicenseClassification => {
    let result = parsePrimary();
    if (result.status === "invalid") return result;
    while (pos < tokens.length && tokens[pos]!.toUpperCase() === "AND") {
      pos += 1;
      const right = parsePrimary();
      if (right.status === "invalid") return right;
      result =
        result.status === "copyleft" || right.status === "copyleft"
          ? { status: "copyleft" }
          : { status: "permissive" };
    }
    return result;
  };

  const parsePrimary = (): SpdxLicenseClassification => {
    if (pos >= tokens.length) {
      return { status: "invalid", reason: `Unexpected end of SPDX expression "${trimmed}"` };
    }
    const token = tokens[pos]!;
    if (token === "(") {
      pos += 1;
      const inner = parseOr();
      if (inner.status === "invalid") return inner;
      if (pos >= tokens.length || tokens[pos] !== ")") {
        return { status: "invalid", reason: `Unmatched "(" in SPDX expression "${trimmed}"` };
      }
      pos += 1;
      return inner;
    }
    if (token === ")" || /^(?:AND|OR|WITH)$/i.test(token)) {
      return {
        status: "invalid",
        reason: `Unexpected token "${token}" in SPDX expression "${trimmed}"`,
      };
    }

    pos += 1;
    // Consume optional `WITH <exception-id>` clause.
    if (pos < tokens.length && tokens[pos]!.toUpperCase() === "WITH") {
      pos += 1;
      if (pos >= tokens.length) {
        return {
          status: "invalid",
          reason: `Missing exception identifier after WITH in "${trimmed}"`,
        };
      }
      const exceptionToken = tokens[pos]!;
      if (
        exceptionToken === "(" ||
        exceptionToken === ")" ||
        /^(?:AND|OR|WITH)$/i.test(exceptionToken) ||
        !VALID_SPDX_EXCEPTION_IDS.has(exceptionToken.toLowerCase())
      ) {
        return {
          status: "invalid",
          reason: `Unknown or invalid SPDX license exception "${exceptionToken}" in "${trimmed}"`,
        };
      }
      pos += 1;
    }

    if (COPYLEFT_LICENSE_ID_PATTERN.test(token)) {
      return { status: "copyleft" };
    }
    if (PERMISSIVE_SPDX_LICENSE_IDS.has(token.toLowerCase())) {
      return { status: "permissive" };
    }
    return {
      status: "invalid",
      reason: `Unrecognized or non-SPDX license identifier "${token}" in "${trimmed}"`,
    };
  };

  const result = parseOr();
  if (result.status === "invalid") return result;
  if (pos < tokens.length) {
    return {
      status: "invalid",
      reason: `Unexpected trailing token "${tokens[pos]}" in SPDX expression "${trimmed}"`,
    };
  }
  return result;
}

/**
 * Returns true if the SPDX license expression requires copyleft (AGPL, GPL, LGPL, etc.)
 * OR is malformed/unrecognized (fail-closed). Dual-licensed `OR` expressions with at least
 * one valid permissive branch and no syntax errors are permitted.
 */
export function isCopyleftLicenseExpression(expression: string): boolean {
  return classifySpdxLicenseExpression(expression).status !== "permissive";
}

export async function readCopyleftAllowlist(
  allowlistFile: string | URL,
): Promise<CopyleftAllowlist> {
  const filePath = asPath(allowlistFile);
  const raw = JSON.parse(await NodeFSP.readFile(filePath, "utf8")) as unknown;
  if (!isRecord(raw) || raw.schemaVersion !== 1 || !Array.isArray(raw.entries)) {
    throw new Error(`Invalid copyleft allowlist format in ${filePath}.`);
  }
  const entries: CopyleftAllowlistEntry[] = raw.entries.map((item, index) => {
    const context = `Copyleft allowlist entry at index ${String(index)}`;
    if (!isRecord(item)) throw new Error(`${context} must be an object.`);
    const kind = readRequiredString(item, "kind", context);
    if (kind !== "package" && kind !== "custom") {
      throw new Error(`${context} must define "kind" as "package" or "custom".`);
    }
    if ("status" in item && String(item.status).toLowerCase() === "pending") {
      throw new Error(`${context} must not be marked "pending".`);
    }
    const reason = readRequiredString(item, "reason", context);
    if (/\bpending\b/i.test(reason)) {
      throw new Error(`${context} reason must be a final approval, not pending.`);
    }
    const bundles = readOptionalStringArray(item, "bundles", context);
    if (!bundles) throw new Error(`${context} must define a non-empty "bundles" array.`);
    return {
      id: readRequiredString(item, "id", context),
      kind,
      version: readRequiredString(item, "version", context),
      license: readRequiredString(item, "license", context),
      bundles,
      sourceUrl: readRequiredString(item, "sourceUrl", context),
      reason,
    };
  });
  return { schemaVersion: 1, entries };
}

function isAllowlistedCopyleftEntry(
  entry: ThirdPartyLicenseEntry,
  allowlistEntries: ReadonlyArray<CopyleftAllowlistEntry>,
  legacyAllowedPackages: ReadonlySet<string>,
): boolean {
  if (entry.kind === "package" && legacyAllowedPackages.has(entry.name)) {
    return true;
  }
  if (entry.bundles.length === 0) return false;
  return allowlistEntries.some((allowed) => {
    if (allowed.kind !== entry.kind || allowed.id !== entry.name) return false;
    if (allowed.license.toLowerCase() !== entry.license.toLowerCase()) return false;
    if (entry.kind === "package" && (!entry.version || allowed.version !== entry.version)) {
      return false;
    }
    const allowedBundles = new Set(allowed.bundles);
    if (!entry.bundles.every((bundle) => allowedBundles.has(bundle))) {
      return false;
    }
    return true;
  });
}

function assertNoCopyleftLicenses(
  entries: ReadonlyArray<ThirdPartyLicenseEntry>,
  disallowCopyleftLicenses: boolean | undefined,
  allowlistEntries: ReadonlyArray<CopyleftAllowlistEntry>,
  legacyAllowedPackages: ReadonlyArray<string> | undefined,
): void {
  if (!disallowCopyleftLicenses) return;
  const legacySet = new Set(legacyAllowedPackages ?? []);
  const invalidViolations: string[] = [];
  const copyleftViolations: string[] = [];

  for (const entry of entries) {
    const label = `${entry.name}${entry.version ? `@${entry.version}` : ""} (${entry.license}, ${entry.kind}, bundles: ${entry.bundles.join(",")})`;
    const classified = classifySpdxLicenseExpression(entry.license);
    if (classified.status === "invalid") {
      invalidViolations.push(`${label}: ${classified.reason ?? "invalid SPDX expression"}`);
      continue;
    }
    if (classified.status === "copyleft") {
      if (!isAllowlistedCopyleftEntry(entry, allowlistEntries, legacySet)) {
        copyleftViolations.push(label);
      }
      continue;
    }
    // Cross-check notice text so a package declaring a permissive license while shipping
    // an exclusively GPL/AGPL/LGPL license text cannot bypass the guard.
    if (
      STANDALONE_COPYLEFT_NOTICE_PATTERN.test(entry.noticeText) &&
      !PERMISSIVE_NOTICE_INDICATOR_PATTERN.test(entry.noticeText) &&
      !isAllowlistedCopyleftEntry(entry, allowlistEntries, legacySet)
    ) {
      copyleftViolations.push(`${label} [undeclared copyleft text in notice]`);
    }
  }

  if (invalidViolations.length > 0) {
    throw new Error(
      `Invalid or unrecognized third-party license expression(s) detected:\n${invalidViolations.map((v) => `- ${v}`).join("\n")}`,
    );
  }
  if (copyleftViolations.length > 0) {
    throw new Error(
      `Disallowed copyleft license(s) (AGPL/GPL/LGPL) detected:\n${copyleftViolations.map((v) => `- ${v}`).join("\n")}`,
    );
  }
}

const PLATFORM_BINARY_SUFFIX_PATTERN =
  /[/-](?:darwin|linux|win32|freebsd|openbsd|android|sunos|aix)-(?:x64|arm64|arm|ia32|ppc64|riscv64|s390x|loong64|mips|cpu|vulkan)/i;

function isPlatformSiblingOfParent(dep: UnresolvedDependency): boolean {
  if (!dep.optional) return false;
  if (PLATFORM_BINARY_SUFFIX_PATTERN.test(dep.dependencyName)) {
    const parentBase = dep.fromName.includes("/")
      ? dep.fromName.slice(dep.fromName.indexOf("/") + 1)
      : dep.fromName;
    const depBase = dep.dependencyName.includes("/")
      ? dep.dependencyName.slice(dep.dependencyName.indexOf("/") + 1)
      : dep.dependencyName;
    if (
      dep.dependencyName.startsWith(`${dep.fromName}-`) ||
      dep.dependencyName.startsWith(`@${parentBase}/`) ||
      depBase.startsWith(`${parentBase}-`) ||
      (dep.fromVersion !== null && dep.specifier.replace(/^[~^=]/, "") === dep.fromVersion)
    ) {
      return true;
    }
  }
  return false;
}

async function readLockfileOverrides(lockfilePath: string | null): Promise<{
  readonly excluded: ReadonlySet<string>;
  readonly aliases: ReadonlyMap<string, string>;
}> {
  const excluded = new Set<string>();
  const aliases = new Map<string, string>();
  if (!lockfilePath) return { excluded, aliases };
  try {
    const content = await NodeFSP.readFile(lockfilePath, "utf8");
    for (const match of content.matchAll(
      /['"]?([^'":\s]+>[^'":\s]+)['"]?\s*:\s*['"]?(-|npm:[^'"\s]+)['"]?/g,
    )) {
      const key = match[1];
      const value = match[2];
      if (!key || !value) continue;
      if (value === "-") {
        excluded.add(key);
      } else if (value.startsWith("npm:")) {
        const rest = value.slice(4);
        const atIdx = rest.lastIndexOf("@");
        const targetName = atIdx > 0 ? rest.slice(0, atIdx) : rest;
        aliases.set(key, targetName);
      }
    }
  } catch {
    // No lockfile present.
  }
  return { excluded, aliases };
}

async function assertUnresolvedDependenciesSafe(
  unresolved: ReadonlyArray<UnresolvedDependency>,
  config: ThirdPartyLicensesConfig,
  manifestEntries: ReadonlyArray<ThirdPartyLicenseEntry>,
  allowlistEntries: ReadonlyArray<CopyleftAllowlistEntry>,
  legacyAllowedPackages: ReadonlyArray<string> | undefined,
  lockfilePath: string | null,
): Promise<void> {
  if (unresolved.length === 0) return;
  const { excluded, aliases } = await readLockfileOverrides(lockfilePath);
  const legacySet = new Set(legacyAllowedPackages ?? []);
  const auditedNames = new Set(manifestEntries.map((entry) => entry.name));
  const permissiveCustomNoticeNames = new Set(
    config.customNotices
      .filter((notice) => classifySpdxLicenseExpression(notice.license).status === "permissive")
      .map((notice) => notice.name),
  );
  const violations: string[] = [];

  for (const dep of unresolved) {
    const edgeKey = `${dep.fromName}>${dep.dependencyName}`;
    if (excluded.has(edgeKey)) continue;
    const aliasedTo = aliases.get(edgeKey);
    if (aliasedTo && (auditedNames.has(aliasedTo) || permissiveCustomNoticeNames.has(aliasedTo))) {
      continue;
    }
    const override = config.packageOverrides.find(
      (o) =>
        o.name === dep.dependencyName &&
        (o.version === undefined || o.version === dep.specifier.replace(/^[~^=]/, "")),
    );
    if (override?.license) {
      const classified = classifySpdxLicenseExpression(override.license);
      if (classified.status === "permissive") continue;
      const synthetic: ThirdPartyLicenseEntry = {
        bundles: [dep.bundle],
        kind: "package",
        license: override.license,
        name: dep.dependencyName,
        noticeText: "",
        sourceUrl: override.sourceUrl ?? null,
        version: dep.specifier.replace(/^[~^=]/, "") || null,
      };
      if (
        classified.status === "copyleft" &&
        isAllowlistedCopyleftEntry(synthetic, allowlistEntries, legacySet)
      ) {
        continue;
      }
      violations.push(
        `${dep.dependencyName}@${dep.specifier} (from ${dep.fromName} in ${dep.bundle}): override license "${override.license}" is ${classified.status}`,
      );
      continue;
    }

    const parentOverride = config.packageOverrides.find(
      (o) => o.name === dep.fromName && (o.version === undefined || o.version === dep.fromVersion),
    );
    const effectiveParentLicense = parentOverride?.license ?? dep.fromLicense;
    if (
      isPlatformSiblingOfParent(dep) &&
      effectiveParentLicense !== null &&
      classifySpdxLicenseExpression(effectiveParentLicense).status === "permissive"
    ) {
      continue;
    }

    violations.push(
      `${dep.dependencyName}@${dep.specifier} (unresolved ${dep.optional ? "optional " : ""}dependency of ${dep.fromName} in "${dep.bundle}") has unverified license`,
    );
  }

  if (violations.length > 0) {
    throw new Error(
      `Unresolved dependency license check failed:\n${violations.map((v) => `- ${v}`).join("\n")}`,
    );
  }
}

export async function generateThirdPartyLicenseManifest(input: {
  readonly configFile?: string | URL;
  readonly copyleftAllowlistFile?: string | URL;
  readonly copyleftAllowlist?: ReadonlyArray<CopyleftAllowlistEntry>;
  readonly lockfilePath?: string | URL;
  readonly packageManifests: ReadonlyArray<ThirdPartyLicensePackageManifest>;
  readonly bundledModuleIds?: ReadonlyArray<string>;
  readonly bundleName?: string;
  readonly disallowedPackagesByBundle?: Readonly<Record<string, ReadonlyArray<string>>>;
  readonly disallowCopyleftLicenses?: boolean;
  readonly allowedCopyleftPackages?: ReadonlyArray<string>;
}): Promise<ThirdPartyLicenseManifest> {
  const [{ config, directory }, collection] = await Promise.all([
    readConfig(input.configFile),
    collectProductionDependencyPackages(input.packageManifests),
  ]);
  if (input.bundledModuleIds && input.bundleName) {
    await addBundledModulePackages(collection, input.bundledModuleIds, input.bundleName);
  }
  assertAllowedBundlePackages(
    collection,
    input.bundledModuleIds,
    input.bundleName,
    input.disallowedPackagesByBundle,
  );

  let allowlistEntries: ReadonlyArray<CopyleftAllowlistEntry> = [];
  if (input.copyleftAllowlist !== undefined) {
    allowlistEntries = input.copyleftAllowlist;
  } else if (input.copyleftAllowlistFile !== undefined) {
    allowlistEntries = (await readCopyleftAllowlist(input.copyleftAllowlistFile)).entries;
  } else if (input.allowedCopyleftPackages === undefined) {
    const defaultAllowlistPath = NodePath.join(directory, "third-party-copyleft-allowlist.json");
    if (await fileExists(defaultAllowlistPath)) {
      allowlistEntries = (await readCopyleftAllowlist(defaultAllowlistPath)).entries;
    }
  }

  const resolvedLockfilePath =
    input.lockfilePath !== undefined
      ? asPath(input.lockfilePath)
      : (await fileExists(NodePath.join(directory, "pnpm-lock.yaml")))
        ? NodePath.join(directory, "pnpm-lock.yaml")
        : null;

  const packageNotices = new Map<string, Promise<string | null>>();
  const repositoryNotices = await collectRepositoryNotices(collection, config, packageNotices);

  const packageEntryResults = await Promise.allSettled(
    [...collection.byIdentity.values()].map((collected) =>
      packageEntry(collected, config, directory, packageNotices, repositoryNotices),
    ),
  );
  const failures = packageEntryResults.flatMap((result) =>
    result.status === "rejected"
      ? [result.reason instanceof Error ? result.reason.message : String(result.reason)]
      : [],
  );
  if (failures.length > 0) {
    throw new Error(
      `Third-party license generation found ${String(failures.length)} invalid package notice${failures.length === 1 ? "" : "s"}:\n${failures.map((failure) => `- ${failure}`).join("\n")}`,
    );
  }
  const packageEntries = packageEntryResults.flatMap((result) =>
    result.status === "fulfilled" ? [result.value] : [],
  );
  const includedBundles = new Set(input.packageManifests.map((manifest) => manifest.bundle));
  if (input.bundleName) includedBundles.add(input.bundleName);
  const manualEntries = await customEntries(config, directory, includedBundles);
  const entries = [...packageEntries, ...manualEntries].sort(entrySort);
  assertUniqueEntries(entries);
  assertNoCopyleftLicenses(
    entries,
    input.disallowCopyleftLicenses,
    allowlistEntries,
    input.allowedCopyleftPackages,
  );
  if (input.disallowCopyleftLicenses) {
    await assertUnresolvedDependenciesSafe(
      collection.unresolved,
      config,
      entries,
      allowlistEntries,
      input.allowedCopyleftPackages,
      resolvedLockfilePath,
    );
  }
  return {
    schemaVersion: 1,
    entries,
  };
}

async function listFilesRecursive(dir: string): Promise<string[]> {
  const results: string[] = [];
  if (!(await fileExists(dir))) return results;
  const entries = await NodeFSP.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = NodePath.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...(await listFilesRecursive(full)));
    } else if (entry.isFile()) {
      results.push(full);
    }
  }
  return results;
}

async function dirExists(path: string): Promise<boolean> {
  try {
    return (await NodeFSP.stat(path)).isDirectory();
  } catch {
    return false;
  }
}

export type ShippedArtifactBundle = "web" | "server" | "sea" | "cli-archive" | "desktop" | "mobile";

export interface AuditShippedArtifactOptions {
  readonly artifactDir: string;
  readonly bundle: ShippedArtifactBundle;
  readonly repoRoot: string;
  readonly configFile?: string | URL;
  readonly copyleftAllowlistFile?: string | URL;
  readonly mobileProjectDir?: string;
  readonly platform?: "ios" | "android";
}

export function isPinnedLgplSourceUrl(
  sourceUrl: string | null | undefined,
  version: string | null | undefined,
  options?: { readonly allowNpmTarball?: boolean },
): boolean {
  if (!sourceUrl || !version) return false;
  let parsed: URL;
  try {
    parsed = new URL(sourceUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  const escapedVersion = version.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

  if (parsed.hostname === "registry.npmjs.org") {
    if (!options?.allowNpmTarball) return false;
    return new RegExp(`-${escapedVersion}\\.tgz$`).test(parsed.pathname);
  }

  // Reject bare homepages, README anchors, or floating default branch links.
  if (parsed.hash.toLowerCase() === "#readme") return false;
  if (/\/(?:tree|blob)\/(?:main|master|head)(?:\/|$)/i.test(parsed.pathname)) return false;

  // Require an immutable 40-char git commit SHA or versioned tag/release path.
  if (/\/(?:tree|blob|commit)\/[0-9a-fA-F]{40}(?:\/|$)/.test(parsed.pathname)) return true;
  if (
    new RegExp(
      `\\/(?:releases\\/tag|tree|blob|archive\\/refs\\/tags)\\/v?${escapedVersion}(?:\\/|\\.tar\\.gz|\\.zip|$)`,
    ).test(parsed.pathname)
  ) {
    return true;
  }
  return false;
}

const LICENSE_FILE_NAME_PATTERN =
  /(?:^|\/)(?:[^/]+\.(?:license|lic)|license(?:\.[^/]+)?|copying(?:\.[^/]+)?|notice(?:\.[^/]+)?)$/i;

function isCopyleftNoticeText(text: string): boolean {
  for (const match of text.matchAll(/SPDX-License-Identifier:\s*([^\r\n*]+)/gi)) {
    const expr = match[1]!.trim().replace(/\*\/$/, "").trim();
    if (expr.length > 0 && classifySpdxLicenseExpression(expr).status !== "permissive") {
      return true;
    }
  }
  if (
    STANDALONE_COPYLEFT_NOTICE_PATTERN.test(text) &&
    !PERMISSIVE_NOTICE_INDICATOR_PATTERN.test(text)
  ) {
    return true;
  }
  if (
    SHORT_COPYLEFT_DECLARATION_PATTERN.test(text) &&
    !PERMISSIVE_NOTICE_INDICATOR_PATTERN.test(text)
  ) {
    return true;
  }
  return false;
}

function isCustomNoticeAllowedForBundles(
  notice: CustomNoticeConfigEntry,
  allowlist: CopyleftAllowlist,
  allowedBundles: ReadonlySet<string>,
): boolean {
  const classified = classifySpdxLicenseExpression(notice.license);
  if (classified.status === "permissive") return true;
  if (classified.status === "invalid") return false;
  return allowlist.entries.some(
    (allowed) =>
      allowed.kind === "custom" &&
      allowed.id === notice.name &&
      allowed.license.toLowerCase() === notice.license.toLowerCase() &&
      allowed.bundles.some((b) => allowedBundles.has(b)),
  );
}

function isAllowlistedCustomNoticeFile(
  filePath: string,
  text: string,
  allowlist: CopyleftAllowlist,
  allowedBundles: ReadonlySet<string>,
): boolean {
  const lowerPath = filePath.replaceAll("\\", "/").toLowerCase();
  const lowerText = text.toLowerCase();
  return allowlist.entries.some((allowed) => {
    if (allowed.kind !== "custom") return false;
    if (!allowed.bundles.some((b) => allowedBundles.has(b))) return false;
    const token = allowed.id.toLowerCase();
    return lowerPath.includes(token) || lowerText.includes(token);
  });
}

const KNOWN_WEB_PACKAGE_WASM_OWNERS: Readonly<Record<string, string>> = {
  docx_edit_bg: "@betteroffice/docx",
  docx_parse_bg: "@betteroffice/docx",
  docx_query_bg: "@betteroffice/docx",
  ooxml_opc_bg: "@betteroffice/docx",
  fontpack: "@betteroffice/fonts",
  pptx_wasm_bg: "@betteroffice/pptx",
  xlsx_wasm_bg: "@betteroffice/xlsx",
  xlsx_wasm_lean_bg: "@betteroffice/xlsx",
  "sql-wasm": "sql.js",
};

function isKnownWebWasmAsset(
  relPathPosix: string,
  builtManifest: ThirdPartyLicenseManifest | null,
  config: ThirdPartyLicensesConfig,
  allowlist: CopyleftAllowlist,
): boolean {
  const webBundles = new Set(["web"]);
  const base = NodePath.posix.basename(relPathPosix);
  // Strip Vite's 8-character base64url content hash before `.wasm`.
  const stem = base.replace(/\.wasm$/i, "").replace(/-[A-Za-z0-9_-]{8}$/, "");

  // 1. PDF.js WASM decoders under `assets/pdfjs-<version>/` when pdfjs-dist is verified permissive.
  const pdfjsMatch = /^assets\/pdfjs-([^/]+)\/[^/]+\.wasm$/i.exec(relPathPosix);
  if (pdfjsMatch) {
    const pdfjsEntry = builtManifest?.entries.find(
      (e) => e.kind === "package" && e.name === "pdfjs-dist" && e.version === pdfjsMatch[1],
    );
    if (pdfjsEntry && classifySpdxLicenseExpression(pdfjsEntry.license).status === "permissive") {
      return true;
    }
  }

  // 2. Permissive npm packages whose WASM files are emitted into `assets/` by Vite.
  const ownerPackage = KNOWN_WEB_PACKAGE_WASM_OWNERS[stem];
  if (ownerPackage && relPathPosix.startsWith("assets/")) {
    const pkgEntry = builtManifest?.entries.find(
      (e) => e.kind === "package" && e.name === ownerPackage,
    );
    if (pkgEntry && classifySpdxLicenseExpression(pkgEntry.license).status === "permissive") {
      return true;
    }
  }

  // 3. First-party / vendored WASM covered by a permissive (or web-allowlisted) customNotice.
  if (stem === "ghostty-vt" || stem === "ghostty-write-pty") {
    const ghostty = config.customNotices.find((n) => n.name === "libghostty-vt");
    if (ghostty && isCustomNoticeAllowedForBundles(ghostty, allowlist, webBundles)) {
      return true;
    }
  }

  return config.customNotices.some((notice) => {
    if (!isCustomNoticeAllowedForBundles(notice, allowlist, webBundles)) return false;
    if (notice.name.includes(base) || notice.name.includes(stem)) return true;
    return (notice.noticeFiles ?? []).some((f) => f.includes(base) || f.includes(stem));
  });
}

async function auditWebArtifactDir(
  webDir: string,
  config: ThirdPartyLicensesConfig,
  allowlist: CopyleftAllowlist,
): Promise<{
  readonly wasmFiles: ReadonlyArray<string>;
  readonly manifest: ThirdPartyLicenseManifest;
}> {
  const builtManifestPath = NodePath.join(webDir, THIRD_PARTY_LICENSES_FILE_NAME);
  if (!(await fileExists(builtManifestPath))) {
    throw new Error(`Built web output "${webDir}" is missing ${THIRD_PARTY_LICENSES_FILE_NAME}.`);
  }
  const builtManifest = JSON.parse(
    await NodeFSP.readFile(builtManifestPath, "utf8"),
  ) as ThirdPartyLicenseManifest;
  assertNoCopyleftLicenses(builtManifest.entries, true, allowlist.entries, undefined);

  const heicEntry = builtManifest.entries.find((e) => e.kind === "package" && e.name === "heic-to");
  if (!heicEntry?.version || !heicEntry.sourceUrl?.includes(heicEntry.version)) {
    throw new Error(
      `Built web third-party-licenses.json must link heic-to to its exact versioned source URL.`,
    );
  }

  const expectedHeicRel = `assets/heic-to-${heicEntry.version}.js`;
  const expectedHeicMapRel = `${expectedHeicRel}.map`;
  const expectedHeicAsset = NodePath.join(webDir, expectedHeicRel);
  if (!(await fileExists(expectedHeicAsset))) {
    throw new Error(
      `Built web output is missing separate replaceable LGPL asset "${expectedHeicAsset}".`,
    );
  }
  const heicSource = await NodeFSP.readFile(expectedHeicAsset, "utf8");
  const lines = heicSource.split("\n").length;
  if (
    lines < 50 ||
    !heicSource.includes("const isHeic = async") ||
    !heicSource.includes("const heicTo = async")
  ) {
    throw new Error(
      `Built heic-to asset "${expectedHeicAsset}" must be unminified/readable for LGPL replaceability (found ${lines} lines).`,
    );
  }
  const expectedHeicMapPath = NodePath.join(webDir, expectedHeicMapRel);
  if (await fileExists(expectedHeicMapPath)) {
    const parsedMap = JSON.parse(await NodeFSP.readFile(expectedHeicMapPath, "utf8")) as {
      sources?: unknown;
      sourcesContent?: unknown;
    };
    const sources = Array.isArray(parsedMap.sources) ? parsedMap.sources.map(String) : [];
    const hasIndex = sources.some((s) => s.endsWith("/src/index.js"));
    const hasLibheif = sources.some((s) => s.endsWith("/src/lib/libheif-without-unsafe-eval.js"));
    const hasWorker = sources.some((s) => s.endsWith("/src/worker.js"));
    if (!hasIndex || !hasLibheif || !hasWorker) {
      throw new Error(
        `Built heic-to source map "${expectedHeicMapPath}" must map index.js, libheif-without-unsafe-eval.js, and worker.js (found: ${sources.join(", ")}).`,
      );
    }
  }

  const files = await listFilesRecursive(webDir);
  const wasmFiles: string[] = [];

  for (const file of files) {
    const rel = NodePath.relative(webDir, file).replaceAll("\\", "/");
    const lowerRel = rel.toLowerCase();

    // Ensure no duplicate/minified heic-to copy exists anywhere in web dist (including worker outputs).
    if (rel !== expectedHeicRel && rel !== expectedHeicMapRel) {
      if (lowerRel.includes("heic-to")) {
        throw new Error(
          `Duplicate heic-to asset "${rel}" found in web output; every import (including workers) must resolve to "${expectedHeicRel}".`,
        );
      }
      if (/\.(?:m?js|cjs)$/i.test(file)) {
        const stat = await NodeFSP.stat(file);
        if (stat.size >= 500_000) {
          const content = await NodeFSP.readFile(file, "utf8");
          if (
            content.includes("LIBDE265_VERSION") ||
            (content.includes("buildLibheif") && content.includes("HeifDecoder"))
          ) {
            throw new Error(
              `Duplicate bundled libheif/heic-to copy detected in "${rel}"; workers must resolve to "${expectedHeicRel}".`,
            );
          }
        }
      }
    }

    if (file.endsWith(".wasm")) {
      wasmFiles.push(file);
      for (const suffix of [".LICENSE", ".license"]) {
        const sibling = `${file}${suffix}`;
        if (await fileExists(sibling)) {
          const text = await NodeFSP.readFile(sibling, "utf8");
          if (isCopyleftNoticeText(text)) {
            throw new Error(
              `Shipped web WASM asset "${rel}" has disallowed copyleft sibling license "${NodePath.basename(sibling)}".`,
            );
          }
        }
      }
      if (!isKnownWebWasmAsset(rel, builtManifest, config, allowlist)) {
        throw new Error(
          `Unlisted WASM asset "${rel}" in web output has no verified permissive license entry.`,
        );
      }
    }

    if (LICENSE_FILE_NAME_PATTERN.test(rel)) {
      const text = await NodeFSP.readFile(file, "utf8");
      if (isCopyleftNoticeText(text)) {
        throw new Error(`Disallowed copyleft license notice "${rel}" found in shipped web output.`);
      }
    }
  }

  return { wasmFiles, manifest: builtManifest };
}

async function auditSingleStagedPackage(
  realRoot: string,
  sourceLabel: string,
  allowedBundles: ReadonlySet<string>,
  config: ThirdPartyLicensesConfig,
  allowlist: CopyleftAllowlist,
): Promise<string | null> {
  const pkgJson = await readPackageJson(NodePath.join(realRoot, "package.json"));
  const name = typeof pkgJson.name === "string" ? pkgJson.name.trim() : null;
  if (!name) {
    throw new Error(
      `Staged package at "${realRoot}" (${sourceLabel}) has no valid package name in package.json.`,
    );
  }
  if (name.startsWith("@t3tools/") || name.startsWith("@papilot/")) return null;
  const version =
    typeof pkgJson.version === "string" && pkgJson.version.trim().length > 0
      ? pkgJson.version.trim()
      : null;

  const override = findPackageOverride(
    config.packageOverrides,
    name,
    version ?? "unknown",
    pkgJson,
  );
  const license = override?.license ?? normalizeLicense(pkgJson);
  if (!license) {
    throw new Error(
      `Staged production dependency "${name}${version ? `@${version}` : ""}" in "${sourceLabel}" has no declared license.`,
    );
  }

  const classified = classifySpdxLicenseExpression(license);
  if (classified.status === "invalid") {
    throw new Error(
      `Staged production dependency "${name}${version ? `@${version}` : ""}" has invalid license "${license}": ${classified.reason ?? "invalid SPDX expression"}.`,
    );
  }
  if (classified.status === "copyleft") {
    const allowed = allowlist.entries.some(
      (entry) =>
        entry.kind === "package" &&
        entry.id === name &&
        entry.license.toLowerCase() === license.toLowerCase() &&
        version !== null &&
        entry.version === version &&
        entry.bundles.some((b) => allowedBundles.has(b)),
    );
    if (!allowed) {
      throw new Error(
        `Disallowed copyleft production dependency "${name}${version ? `@${version}` : ""}" (${license}) staged in "${sourceLabel}" for bundle(s) [${[...allowedBundles].join(", ")}].`,
      );
    }
  }

  // Enforce exact verified upstream readable module hash and package LGPL notice for @breezystack/lamejs.
  if (name === "@breezystack/lamejs") {
    const moduleRel = typeof pkgJson.module === "string" ? pkgJson.module.trim() : "";
    const modulePath = moduleRel ? NodePath.join(realRoot, moduleRel) : "";
    if (!modulePath || !(await fileExists(modulePath))) {
      throw new Error(
        `Staged LGPL package "@breezystack/lamejs" is missing readable ESM module "${moduleRel || "(unset)"}".`,
      );
    }
    const expectedHash = version ? PINNED_LAMEJS_DIST_SHA256[version] : undefined;
    if (!expectedHash) {
      throw new Error(
        `Staged LGPL package "@breezystack/lamejs@${version ?? "unknown"}" has no pinned readable module SHA-256.`,
      );
    }
    const moduleBytes = await NodeFSP.readFile(modulePath);
    const actualHash = NodeCrypto.createHash("sha256").update(moduleBytes).digest("hex");
    if (actualHash !== expectedHash) {
      throw new Error(
        `Staged LGPL package "@breezystack/lamejs@${version}" module "${moduleRel}" failed integrity check (expected SHA-256 ${expectedHash}, got ${actualHash}); dist/lamejs.js must match the verified unminified/readable upstream build.`,
      );
    }
    const pkgEntries = await NodeFSP.readdir(realRoot, { withFileTypes: true }).catch(() => []);
    let hasLgplPackageNotice = false;
    for (const entry of pkgEntries) {
      if (!entry.isFile() || !LICENSE_FILE_NAME_PATTERN.test(entry.name)) continue;
      const text = await NodeFSP.readFile(NodePath.join(realRoot, entry.name), "utf8");
      if (/\bLGPL\b|GNU LESSER GENERAL PUBLIC LICENSE/i.test(text)) {
        hasLgplPackageNotice = true;
        break;
      }
    }
    if (!hasLgplPackageNotice) {
      throw new Error(
        `Staged LGPL package "@breezystack/lamejs@${version}" is missing its LGPL LICENSE notice file.`,
      );
    }
  }

  return name;
}

async function auditStagedNodeModules(
  nodeModulesDir: string,
  allowedBundles: ReadonlySet<string>,
  config: ThirdPartyLicensesConfig,
  allowlist: CopyleftAllowlist,
): Promise<{ readonly auditedCount: number; readonly packageNames: ReadonlySet<string> }> {
  if (!(await dirExists(nodeModulesDir))) {
    return { auditedCount: 0, packageNames: new Set() };
  }
  const visitedContainers = new Set<string>();
  const visitedRoots = new Set<string>();
  const packageNames = new Set<string>();
  let auditedCount = 0;

  const auditStrayFile = async (filePath: string): Promise<void> => {
    const rel = NodePath.relative(nodeModulesDir, filePath).replaceAll("\\", "/");
    if (filePath.endsWith(".wasm")) {
      throw new Error(
        `Unmanifested WASM asset "${rel}" found under staged node_modules without a package.json.`,
      );
    }
    if (LICENSE_FILE_NAME_PATTERN.test(rel)) {
      const text = await NodeFSP.readFile(filePath, "utf8");
      if (isCopyleftNoticeText(text)) {
        throw new Error(
          `Disallowed copyleft license notice "${rel}" found under staged node_modules without a package.json.`,
        );
      }
    }
  };

  const scanDotDir = async (dir: string): Promise<void> => {
    const entries = await NodeFSP.readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const full = NodePath.join(dir, entry.name);
      if (entry.isDirectory()) {
        await scanDotDir(full);
      } else if (entry.isFile()) {
        await auditStrayFile(full);
      }
    }
  };

  const visitPackage = async (pkgDir: string): Promise<void> => {
    let realRoot: string;
    try {
      realRoot = await NodeFSP.realpath(pkgDir);
    } catch {
      throw new Error(`Broken symlink or unreadable staged package directory "${pkgDir}".`);
    }
    if (visitedRoots.has(realRoot)) return;
    visitedRoots.add(realRoot);

    const auditedName = await auditSingleStagedPackage(
      realRoot,
      nodeModulesDir,
      allowedBundles,
      config,
      allowlist,
    );
    if (auditedName) {
      auditedCount += 1;
      packageNames.add(auditedName);
    }

    // Walk inside the package to catch both nested `node_modules` trees and WASM + sibling notices.
    const scanPackageTree = async (dir: string): Promise<void> => {
      const entries = await NodeFSP.readdir(dir, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        const full = NodePath.join(dir, entry.name);
        if (entry.name === "node_modules") {
          if (await dirExists(full)) {
            await scanContainer(full);
          }
          continue;
        }
        if (entry.isDirectory()) {
          await scanPackageTree(full);
          continue;
        }
        if (entry.isFile() && entry.name.endsWith(".wasm")) {
          for (const suffix of [".LICENSE", ".license"]) {
            const sibling = `${full}${suffix}`;
            if (await fileExists(sibling)) {
              const text = await NodeFSP.readFile(sibling, "utf8");
              if (isCopyleftNoticeText(text)) {
                throw new Error(
                  `Staged package at "${realRoot}" ships WASM asset "${entry.name}" with disallowed copyleft sibling notice.`,
                );
              }
            }
          }
        }
      }
    };

    await scanPackageTree(realRoot);
  };

  const scanContainer = async (containerDir: string): Promise<void> => {
    let realContainer: string;
    try {
      realContainer = await NodeFSP.realpath(containerDir);
    } catch {
      return;
    }
    if (visitedContainers.has(realContainer)) return;
    visitedContainers.add(realContainer);

    const entries = await NodeFSP.readdir(realContainer, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (
        entry.name === ".bin" ||
        entry.name === ".cache" ||
        entry.name === ".modules.yaml" ||
        entry.name === ".pnpm-workspace-state-v1.json" ||
        entry.name === ".vite" ||
        entry.name === ".vite-temp"
      ) {
        continue;
      }
      const full = NodePath.join(realContainer, entry.name);
      if (entry.name === ".pnpm") {
        const pnpmEntries = await NodeFSP.readdir(full, { withFileTypes: true }).catch(() => []);
        for (const pEntry of pnpmEntries) {
          const pFull = NodePath.join(full, pEntry.name);
          if (pEntry.isFile()) {
            await auditStrayFile(pFull);
            continue;
          }
          if (!pEntry.isDirectory()) continue;
          const nestedNm = NodePath.join(pFull, "node_modules");
          if (await dirExists(nestedNm)) {
            await scanContainer(nestedNm);
          }
        }
        continue;
      }
      if (entry.name.startsWith(".")) {
        if (await dirExists(full)) {
          await scanDotDir(full);
        } else if (entry.isFile()) {
          await auditStrayFile(full);
        }
        continue;
      }
      if (entry.name.startsWith("@")) {
        const scoped = await NodeFSP.readdir(full, { withFileTypes: true }).catch(() => []);
        for (const sEntry of scoped) {
          if (sEntry.name === ".bin" || sEntry.name === ".cache") continue;
          const pkgDir = NodePath.join(full, sEntry.name);
          if (await dirExists(pkgDir)) {
            if (await fileExists(NodePath.join(pkgDir, "package.json"))) {
              await visitPackage(pkgDir);
            } else {
              throw new Error(
                `Staged package directory "${NodePath.relative(nodeModulesDir, pkgDir).replaceAll("\\", "/")}" under node_modules is missing package.json.`,
              );
            }
          } else if (sEntry.isFile()) {
            await auditStrayFile(pkgDir);
          }
        }
        continue;
      }
      if (await dirExists(full)) {
        if (await fileExists(NodePath.join(full, "package.json"))) {
          await visitPackage(full);
        } else {
          throw new Error(
            `Staged package directory "${NodePath.relative(nodeModulesDir, full).replaceAll("\\", "/")}" under node_modules is missing package.json.`,
          );
        }
      } else if (entry.isFile()) {
        await auditStrayFile(full);
      }
    }
  };

  await scanContainer(nodeModulesDir);
  return { auditedCount, packageNames };
}

async function resolvePackageRootFromSourceMapPath(
  sourcePath: string,
  mapDir: string,
  repoRoot: string,
  mobileProjectDir: string,
): Promise<string | null> {
  const normalized = sourcePath.replace(/^file:\/\//, "").replaceAll("\\", "/");
  const nmMarker = "/node_modules/";
  const lastIdx = normalized.lastIndexOf(nmMarker);
  const startsWithNm = normalized.startsWith("node_modules/");
  if (lastIdx === -1 && !startsWithNm) return null;

  const afterNm = startsWithNm
    ? normalized.slice("node_modules/".length)
    : normalized.slice(lastIdx + nmMarker.length);
  const segments = afterNm.split("/").filter(Boolean);
  if (segments.length === 0) return null;
  const pkgName =
    segments[0]!.startsWith("@") && segments.length >= 2
      ? `${segments[0]}/${segments[1]}`
      : segments[0]!;
  if (pkgName === ".pnpm" || pkgName === ".bin" || pkgName === ".cache") return null;

  const candidates: string[] = [];
  // Metro in pnpm workspaces emits project/workspace-root-relative paths like `/node_modules/.pnpm/...`.
  if (normalized.startsWith("/") && lastIdx !== -1) {
    const relPrefix = normalized.slice(1, lastIdx + nmMarker.length);
    candidates.push(NodePath.join(repoRoot, relPrefix, pkgName));
    candidates.push(NodePath.join(mobileProjectDir, relPrefix, pkgName));
    candidates.push(NodePath.join(normalized.slice(0, lastIdx + nmMarker.length), pkgName));
  } else if (NodePath.isAbsolute(normalized) && lastIdx !== -1) {
    candidates.push(NodePath.join(normalized.slice(0, lastIdx + nmMarker.length), pkgName));
  } else if (startsWithNm) {
    const relPrefix =
      lastIdx !== -1 ? normalized.slice(0, lastIdx + nmMarker.length) : "node_modules/";
    candidates.push(NodePath.join(repoRoot, relPrefix, pkgName));
    candidates.push(NodePath.join(mobileProjectDir, relPrefix, pkgName));
  }
  const relResolved = NodePath.resolve(mapDir, normalized);
  const relNorm = relResolved.replaceAll("\\", "/");
  const relLastIdx = relNorm.lastIndexOf(nmMarker);
  if (relLastIdx !== -1) {
    candidates.push(NodePath.join(relNorm.slice(0, relLastIdx + nmMarker.length), pkgName));
  }
  candidates.push(NodePath.join(mobileProjectDir, "node_modules", pkgName));
  candidates.push(NodePath.join(repoRoot, "node_modules", pkgName));

  for (const candidate of candidates) {
    if (await fileExists(NodePath.join(candidate, "package.json"))) {
      return NodeFSP.realpath(candidate).catch(() => candidate);
    }
  }
  return null;
}

async function isNativeMobilePackage(pkgRoot: string): Promise<boolean> {
  if (
    (await fileExists(NodePath.join(pkgRoot, "expo-module.config.json"))) ||
    (await fileExists(NodePath.join(pkgRoot, "react-native.config.js"))) ||
    (await fileExists(NodePath.join(pkgRoot, "android", "build.gradle"))) ||
    (await fileExists(NodePath.join(pkgRoot, "android", "build.gradle.kts")))
  ) {
    return true;
  }
  const entries = await NodeFSP.readdir(pkgRoot, { withFileTypes: true }).catch(() => []);
  return entries.some((entry) => entry.isFile() && entry.name.endsWith(".podspec"));
}

async function findEnclosingNamedPackageRoot(startDir: string): Promise<string | null> {
  let dir = NodePath.resolve(startDir);
  while (true) {
    const pkgPath = NodePath.join(dir, "package.json");
    if (await fileExists(pkgPath)) {
      try {
        const parsed = await readPackageJson(pkgPath);
        if (typeof parsed.name === "string" && parsed.name.trim().length > 0) {
          return NodeFSP.realpath(dir).catch(() => dir);
        }
      } catch {
        // Keep walking up when a subdirectory has a non-package manifest (e.g. {"type":"module"}).
      }
    }
    const parent = NodePath.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

async function resolveDependencyPackageRoot(
  depName: string,
  fromDir: string,
  stopDir: string,
  extraSearchRoots: ReadonlyArray<string>,
): Promise<string | null> {
  const checkedDirs: string[] = [];
  let dir = NodePath.resolve(fromDir);
  const resolvedStop = NodePath.resolve(stopDir);
  while (true) {
    checkedDirs.push(NodePath.join(dir, "node_modules", depName));
    if (dir === resolvedStop) break;
    const parent = NodePath.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  for (const extra of extraSearchRoots) {
    checkedDirs.push(NodePath.join(extra, "node_modules", depName));
  }
  for (const candidate of checkedDirs) {
    if (await fileExists(NodePath.join(candidate, "package.json"))) {
      return NodeFSP.realpath(candidate).catch(() => candidate);
    }
  }
  return null;
}

async function discoverMobileNativePackageRoots(
  mobileProjectDir: string,
  repoRoot: string,
  platforms: ReadonlyArray<"ios" | "android">,
): Promise<ReadonlySet<string>> {
  const nativeRoots = new Set<string>();

  // 1. Run Expo autolinking resolvers (Expo modules + React Native community modules) when available
  //    so all transitive native modules (including pods/Gradle projects) are audited.
  const autolinkingBin = NodePath.join(
    mobileProjectDir,
    "node_modules",
    ".bin",
    NodePath.sep === "\\" ? "expo-modules-autolinking.cmd" : "expo-modules-autolinking",
  );
  if (await fileExists(autolinkingBin)) {
    const queries = platforms.flatMap((platform) => [
      { kind: "expo" as const, platform, args: ["resolve", "--json", "--platform", platform] },
      {
        kind: "rn" as const,
        platform,
        args: ["react-native-config", "--json", "--platform", platform],
      },
    ]);
    const results = await Promise.all(
      queries.map(async (query) => {
        const { stdout } = await execFileAsync(autolinkingBin, query.args, {
          cwd: mobileProjectDir,
          encoding: "utf8",
          maxBuffer: 16 * 1024 * 1024,
        });
        const trimmed = stdout.trim();
        const jsonStart = trimmed.indexOf("{");
        if (jsonStart === -1) {
          throw new Error(
            `expo-modules-autolinking ${query.args.join(" ")} produced non-JSON output.`,
          );
        }
        return { query, parsed: JSON.parse(trimmed.slice(jsonStart)) as Record<string, unknown> };
      }),
    );

    for (const { query, parsed } of results) {
      if (query.kind === "expo") {
        const modules = Array.isArray(parsed.modules) ? parsed.modules : [];
        for (const mod of modules) {
          if (!mod || typeof mod !== "object") continue;
          const record = mod as {
            packageName?: unknown;
            pods?: ReadonlyArray<{ podspecDir?: unknown }>;
            projects?: ReadonlyArray<{ sourceDir?: unknown }>;
          };
          let foundForMod = false;
          for (const pod of record.pods ?? []) {
            if (typeof pod.podspecDir === "string" && pod.podspecDir.length > 0) {
              const root = await findEnclosingNamedPackageRoot(pod.podspecDir);
              if (root) {
                nativeRoots.add(root);
                foundForMod = true;
              }
            }
          }
          for (const proj of record.projects ?? []) {
            if (typeof proj.sourceDir === "string" && proj.sourceDir.length > 0) {
              const root = await findEnclosingNamedPackageRoot(proj.sourceDir);
              if (root) {
                nativeRoots.add(root);
                foundForMod = true;
              }
            }
          }
          if (!foundForMod && typeof record.packageName === "string") {
            const fallback = await resolveDependencyPackageRoot(
              record.packageName,
              mobileProjectDir,
              repoRoot,
              [mobileProjectDir, repoRoot],
            );
            if (fallback) nativeRoots.add(fallback);
          }
        }
      } else {
        const deps =
          parsed.dependencies && typeof parsed.dependencies === "object"
            ? (parsed.dependencies as Record<string, { root?: unknown }>)
            : {};
        for (const dep of Object.values(deps)) {
          if (dep && typeof dep.root === "string" && dep.root.length > 0) {
            const root = await findEnclosingNamedPackageRoot(dep.root);
            if (root) nativeRoots.add(root);
          }
        }
      }
    }
    return nativeRoots;
  }

  // 2. Fallback when expo-modules-autolinking is not installed (e.g. minimal fixtures):
  //    walk the transitive dependency graph from mobileProjectDir/package.json.
  const mobilePkgPath = NodePath.join(mobileProjectDir, "package.json");
  if (await fileExists(mobilePkgPath)) {
    const visitedPkgDirs = new Set<string>();
    const queue: string[] = [NodePath.resolve(mobileProjectDir)];
    while (queue.length > 0) {
      const currentDir = queue.shift()!;
      const realCurrent = await NodeFSP.realpath(currentDir).catch(() => currentDir);
      if (visitedPkgDirs.has(realCurrent)) continue;
      visitedPkgDirs.add(realCurrent);

      const pkgPath = NodePath.join(realCurrent, "package.json");
      if (!(await fileExists(pkgPath))) continue;
      const pkg = await readPackageJson(pkgPath);
      if (
        realCurrent !== (await NodeFSP.realpath(mobileProjectDir).catch(() => mobileProjectDir))
      ) {
        if (await isNativeMobilePackage(realCurrent)) {
          nativeRoots.add(realCurrent);
        }
      }

      const depNames = [
        ...Object.keys(pkg.dependencies ?? {}),
        ...Object.keys(pkg.optionalDependencies ?? {}),
      ];
      for (const depName of depNames) {
        const resolved = await resolveDependencyPackageRoot(depName, realCurrent, repoRoot, [
          mobileProjectDir,
          repoRoot,
        ]);
        if (resolved && !visitedPkgDirs.has(resolved)) {
          queue.push(resolved);
        }
      }
    }
  }

  return nativeRoots;
}

async function auditMobileSourceMapFile(
  mapFile: string,
  label: string,
  repoRoot: string,
  mobileProjectDir: string,
  mobileBundles: ReadonlySet<string>,
  auditedPkgRoots: Set<string>,
  config: ThirdPartyLicensesConfig,
  allowlist: CopyleftAllowlist,
): Promise<void> {
  const parsed = JSON.parse(await NodeFSP.readFile(mapFile, "utf8")) as {
    sources?: unknown;
  };
  if (!Array.isArray(parsed.sources) || parsed.sources.length === 0) {
    throw new Error(
      `Mobile bundle source map "${label}" has no source entries; cannot verify bundled modules.`,
    );
  }
  const sources = parsed.sources.map(String).filter((s) => s.trim().length > 0);
  if (sources.length === 0) {
    throw new Error(
      `Mobile bundle source map "${label}" has no valid source entries; cannot verify bundled modules.`,
    );
  }
  const mapDir = NodePath.dirname(mapFile);
  for (const sourcePath of sources) {
    if (!sourcePath.includes("node_modules")) continue;
    const pkgRoot = await resolvePackageRootFromSourceMapPath(
      sourcePath,
      mapDir,
      repoRoot,
      mobileProjectDir,
    );
    if (!pkgRoot) {
      throw new Error(
        `Mobile bundle source map "${label}" references unresolvable node_modules source "${sourcePath}".`,
      );
    }
    if (auditedPkgRoots.has(pkgRoot)) continue;
    await auditSingleStagedPackage(pkgRoot, mapFile, mobileBundles, config, allowlist);
    auditedPkgRoots.add(pkgRoot);
  }
}

async function auditMobileNativeAndLocalModules(
  mobileProjectDir: string,
  repoRoot: string,
  platforms: ReadonlyArray<"ios" | "android">,
  mobileBundles: ReadonlySet<string>,
  auditedPkgRoots: Set<string>,
  config: ThirdPartyLicensesConfig,
  allowlist: CopyleftAllowlist,
): Promise<void> {
  const mobilePkgPath = NodePath.join(mobileProjectDir, "package.json");
  const nativeRoots = await discoverMobileNativePackageRoots(mobileProjectDir, repoRoot, platforms);
  for (const realRoot of nativeRoots) {
    if (auditedPkgRoots.has(realRoot)) continue;
    await auditSingleStagedPackage(realRoot, mobilePkgPath, mobileBundles, config, allowlist);
    auditedPkgRoots.add(realRoot);
  }

  // Audit local native modules under apps/mobile/modules for copyleft notices/WASM.
  const localModulesDir = NodePath.join(mobileProjectDir, "modules");
  if (await dirExists(localModulesDir)) {
    for (const file of await listFilesRecursive(localModulesDir)) {
      const rel = NodePath.relative(mobileProjectDir, file).replaceAll("\\", "/");
      if (file.endsWith(".wasm")) {
        throw new Error(`Unexpected WASM asset "${rel}" in mobile native modules.`);
      }
      if (LICENSE_FILE_NAME_PATTERN.test(rel)) {
        const text = await NodeFSP.readFile(file, "utf8");
        if (
          isCopyleftNoticeText(text) &&
          !isAllowlistedCustomNoticeFile(rel, text, allowlist, mobileBundles)
        ) {
          throw new Error(
            `Disallowed copyleft license notice "${rel}" found in mobile native modules.`,
          );
        }
      }
    }
  }
}

async function auditMobileExportDir(
  exportDir: string,
  repoRoot: string,
  mobileProjectDir: string,
  config: ThirdPartyLicensesConfig,
  allowlist: CopyleftAllowlist,
  platform?: "ios" | "android",
): Promise<ReadonlyArray<string>> {
  const allFiles = await listFilesRecursive(exportDir);
  if (allFiles.length === 0) {
    throw new Error(`Mobile export artifact directory "${exportDir}" is empty.`);
  }

  const bundleFiles = allFiles.filter((f) => /\.(?:m?js|cjs|hbc)$/i.test(f));
  const mapFiles = allFiles.filter((f) => f.endsWith(".map"));
  if (bundleFiles.length === 0) {
    throw new Error(`Mobile export directory "${exportDir}" contains no JS/Hermes bundle files.`);
  }
  if (mapFiles.length === 0) {
    throw new Error(
      `Mobile export directory "${exportDir}" is missing bundle source maps (*.map); run expo export with --source-maps so shipped modules can be audited.`,
    );
  }

  const mobileBundles = new Set(["mobile"]);
  const auditedPkgRoots = new Set<string>();
  const auditedMaps = new Set<string>();

  // 1. Require a 1:1 companion `.map` for every emitted bundle file, and audit all source maps.
  for (const bundleFile of bundleFiles) {
    const companionMap = `${bundleFile}.map`;
    if (!(await fileExists(companionMap))) {
      throw new Error(
        `Mobile bundle "${NodePath.relative(exportDir, bundleFile)}" is missing its companion source map "${NodePath.basename(companionMap)}".`,
      );
    }
    await auditMobileSourceMapFile(
      companionMap,
      NodePath.relative(exportDir, companionMap),
      repoRoot,
      mobileProjectDir,
      mobileBundles,
      auditedPkgRoots,
      config,
      allowlist,
    );
    auditedMaps.add(NodePath.resolve(companionMap));
  }
  for (const mapFile of mapFiles) {
    if (auditedMaps.has(NodePath.resolve(mapFile))) continue;
    await auditMobileSourceMapFile(
      mapFile,
      NodePath.relative(exportDir, mapFile),
      repoRoot,
      mobileProjectDir,
      mobileBundles,
      auditedPkgRoots,
      config,
      allowlist,
    );
  }

  // 2. Audit all autolinked / transitive native modules and local mobile modules.
  const platforms: ReadonlyArray<"ios" | "android"> = platform ? [platform] : ["ios", "android"];
  await auditMobileNativeAndLocalModules(
    mobileProjectDir,
    repoRoot,
    platforms,
    mobileBundles,
    auditedPkgRoots,
    config,
    allowlist,
  );

  // 3. Audit every emitted file in exportDir (WASM, notices, disallowed chunks, native libs).
  const wasmFiles: string[] = [];
  for (const file of allFiles) {
    const rel = NodePath.relative(exportDir, file).replaceAll("\\", "/");
    const base = NodePath.basename(file);
    if (file.endsWith(".wasm")) {
      wasmFiles.push(file);
      const siblingNotice = `${file}.LICENSE`;
      if (!(await fileExists(siblingNotice))) {
        throw new Error(
          `Shipped mobile WASM asset "${rel}" is missing sibling license notice "${NodePath.basename(siblingNotice)}".`,
        );
      }
      const siblingText = await NodeFSP.readFile(siblingNotice, "utf8");
      if (
        isCopyleftNoticeText(siblingText) &&
        !isAllowlistedCustomNoticeFile(rel, siblingText, allowlist, mobileBundles)
      ) {
        throw new Error(
          `Shipped mobile WASM asset "${rel}" has disallowed copyleft sibling license "${NodePath.basename(siblingNotice)}".`,
        );
      }
      const matchingNotice = config.customNotices.find(
        (notice) =>
          notice.name.includes(base) ||
          (notice.noticeFiles ?? []).some((n) => n.endsWith(base) || n.endsWith(`${base}.LICENSE`)),
      );
      if (
        !matchingNotice ||
        !isCustomNoticeAllowedForBundles(matchingNotice, allowlist, mobileBundles)
      ) {
        throw new Error(
          `Shipped mobile WASM asset "${rel}" has no allowed license notice for mobile.`,
        );
      }
    }
    if (LICENSE_FILE_NAME_PATTERN.test(rel)) {
      const text = await NodeFSP.readFile(file, "utf8");
      if (
        isCopyleftNoticeText(text) &&
        !isAllowlistedCustomNoticeFile(rel, text, allowlist, mobileBundles)
      ) {
        throw new Error(`Disallowed copyleft license notice "${rel}" found in mobile export.`);
      }
    }
    if (/\.(?:m?js|cjs)$/i.test(file)) {
      const code = await NodeFSP.readFile(file, "utf8");
      if (/node_modules\/mupdf\/|from\s+["']mupdf["']|require\(["']mupdf["']\)/.test(code)) {
        throw new Error(`Built mobile bundle "${rel}" references disallowed AGPL package "mupdf".`);
      }
    }
    if (/libatomic\.so|libffmpeg|ffmpeg\.dll/i.test(base)) {
      throw new Error(`Disallowed copyleft native library "${rel}" found in mobile export.`);
    }
  }

  return wasmFiles;
}

/**
 * Audits a single EAS Build emitted source map plus all autolinked native modules and local
 * mobile modules. Used by `eas-build-on-success` before sourcemap/artifact upload.
 */
export async function auditMobileBuildSourceMap(options: {
  readonly mapPath: string;
  readonly repoRoot: string;
  readonly mobileProjectDir?: string;
  readonly platform?: "ios" | "android";
  readonly configFile?: string | URL;
  readonly copyleftAllowlistFile?: string | URL;
}): Promise<{ readonly auditedPackages: number }> {
  const configFile =
    options.configFile ?? NodePath.join(options.repoRoot, "third-party-licenses.config.json");
  const allowlistFile =
    options.copyleftAllowlistFile ??
    NodePath.join(options.repoRoot, "third-party-copyleft-allowlist.json");
  const { config } = await readConfig(configFile);
  const allowlist = await readCopyleftAllowlist(allowlistFile);
  const mobileProjectDir =
    options.mobileProjectDir ?? NodePath.join(options.repoRoot, "apps/mobile");
  if (!(await fileExists(options.mapPath))) {
    throw new Error(`Mobile build source map does not exist: ${options.mapPath}`);
  }

  const mobileBundles = new Set(["mobile"]);
  const auditedPkgRoots = new Set<string>();
  await auditMobileSourceMapFile(
    options.mapPath,
    options.mapPath,
    options.repoRoot,
    mobileProjectDir,
    mobileBundles,
    auditedPkgRoots,
    config,
    allowlist,
  );
  const platforms: ReadonlyArray<"ios" | "android"> = options.platform
    ? [options.platform]
    : ["ios", "android"];
  await auditMobileNativeAndLocalModules(
    mobileProjectDir,
    options.repoRoot,
    platforms,
    mobileBundles,
    auditedPkgRoots,
    config,
    allowlist,
  );
  return { auditedPackages: auditedPkgRoots.size };
}

/**
 * Synchronous per-module license guard for Metro's `serializer.processModuleFilter`.
 * Enforces the copyleft policy on every npm package actually bundled into mobile JS/Hermes
 * output without falsely flagging host-only build plugins (such as `lightningcss`).
 */
export async function createMobileBundleLicenseGuard(options: {
  readonly repoRoot: string;
  readonly configFile?: string | URL;
  readonly copyleftAllowlistFile?: string | URL;
}): Promise<{
  readonly checkModulePath: (modulePath: string) => void;
  readonly auditedPackages: ReadonlySet<string>;
}> {
  const configFile =
    options.configFile ?? NodePath.join(options.repoRoot, "third-party-licenses.config.json");
  const allowlistFile =
    options.copyleftAllowlistFile ??
    NodePath.join(options.repoRoot, "third-party-copyleft-allowlist.json");
  const { config } = await readConfig(configFile);
  const allowlist = await readCopyleftAllowlist(allowlistFile);
  const auditedRoots = new Set<string>();
  const auditedPackages = new Set<string>();

  const findEnclosingNodeModulesPackageRoot = (filePath: string): string | null => {
    let dir = NodePath.dirname(filePath);
    while (dir.includes("node_modules")) {
      const pkgPath = NodePath.join(dir, "package.json");
      if (NodeFS.existsSync(pkgPath)) {
        try {
          const parsed = JSON.parse(NodeFS.readFileSync(pkgPath, "utf8")) as { name?: unknown };
          if (typeof parsed.name === "string" && parsed.name.trim().length > 0) {
            return dir;
          }
        } catch {
          // Keep walking up if an inner package.json only declares {"type":"module"}.
        }
      }
      const parent = NodePath.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    return null;
  };

  const checkModulePath = (modulePath: string): void => {
    const normalized = modulePath.replaceAll("\\", "/");
    if (!normalized.includes("/node_modules/")) return;
    const pkgRoot = findEnclosingNodeModulesPackageRoot(modulePath);
    if (!pkgRoot) return;
    let realRoot = pkgRoot;
    try {
      realRoot = NodeFS.realpathSync(pkgRoot);
    } catch {
      // Keep original path if realpath fails.
    }
    if (auditedRoots.has(realRoot)) return;

    const pkgJson = JSON.parse(
      NodeFS.readFileSync(NodePath.join(realRoot, "package.json"), "utf8"),
    ) as PackageJson;
    const name = typeof pkgJson.name === "string" ? pkgJson.name.trim() : null;
    if (!name || name.startsWith("@t3tools/") || name.startsWith("@papilot/")) {
      auditedRoots.add(realRoot);
      return;
    }
    const version =
      typeof pkgJson.version === "string" && pkgJson.version.trim().length > 0
        ? pkgJson.version.trim()
        : null;

    const override = findPackageOverride(
      config.packageOverrides,
      name,
      version ?? "unknown",
      pkgJson,
    );
    const license = override?.license ?? normalizeLicense(pkgJson);
    if (!license) {
      throw new Error(
        `Mobile bundled package "${name}${version ? `@${version}` : ""}" (${modulePath}) has no declared license.`,
      );
    }
    const classified = classifySpdxLicenseExpression(license);
    if (classified.status === "invalid") {
      throw new Error(
        `Mobile bundled package "${name}${version ? `@${version}` : ""}" has invalid license "${license}": ${classified.reason ?? "invalid SPDX expression"}.`,
      );
    }
    if (classified.status === "copyleft") {
      const allowed = allowlist.entries.some(
        (entry) =>
          entry.kind === "package" &&
          entry.id === name &&
          entry.license.toLowerCase() === license.toLowerCase() &&
          version !== null &&
          entry.version === version &&
          entry.bundles.includes("mobile"),
      );
      if (!allowed) {
        throw new Error(
          `Disallowed copyleft package "${name}${version ? `@${version}` : ""}" (${license}) bundled into mobile runtime (${modulePath}).`,
        );
      }
    }

    // Cache only AFTER validation succeeds so rejected packages always fail on repeat calls.
    auditedRoots.add(realRoot);
    auditedPackages.add(version ? `${name}@${version}` : name);
  };

  return { checkModulePath, auditedPackages };
}

/**
 * Audits a built/staged artifact directory (web, server, SEA, CLI archive, desktop, or mobile)
 * and throws if empty, missing required outputs/manifests, or shipping disallowed copyleft assets.
 */
export async function auditShippedArtifactDir(options: AuditShippedArtifactOptions): Promise<{
  readonly wasmFiles: ReadonlyArray<string>;
}> {
  const configFile =
    options.configFile ?? NodePath.join(options.repoRoot, "third-party-licenses.config.json");
  const allowlistFile =
    options.copyleftAllowlistFile ??
    NodePath.join(options.repoRoot, "third-party-copyleft-allowlist.json");
  const { config } = await readConfig(configFile);
  const allowlist = await readCopyleftAllowlist(allowlistFile);

  if (!(await dirExists(options.artifactDir))) {
    throw new Error(`Artifact directory does not exist: ${options.artifactDir}`);
  }

  if (options.bundle === "web") {
    const { wasmFiles } = await auditWebArtifactDir(options.artifactDir, config, allowlist);
    return { wasmFiles };
  }

  if (options.bundle === "mobile") {
    const mobileProjectDir =
      options.mobileProjectDir ?? NodePath.join(options.repoRoot, "apps/mobile");
    const wasmFiles = await auditMobileExportDir(
      options.artifactDir,
      options.repoRoot,
      mobileProjectDir,
      config,
      allowlist,
      options.platform,
    );
    return { wasmFiles };
  }

  const allFiles = await listFilesRecursive(options.artifactDir);
  if (allFiles.length === 0) {
    throw new Error(
      `Artifact directory "${options.artifactDir}" for "${options.bundle}" is empty.`,
    );
  }

  const allowedBundles = new Set<string>(
    options.bundle === "desktop" ? ["desktop", "server"] : ["server"],
  );
  const wasmFiles: string[] = [];
  const skipPrefixes: string[] = [];
  const auditedWebManifests: ThirdPartyLicenseManifest[] = [];
  let auditedWebDirs = 0;

  // 1. Audit EVERY embedded web client directory that exists — never silently skip when
  //    `third-party-licenses.json` is missing.
  const webSubdirCandidates = [
    NodePath.join(options.artifactDir, "client"),
    NodePath.join(options.artifactDir, "apps/web/dist"),
    NodePath.join(options.artifactDir, "apps/server/dist/client"),
  ];
  for (const candidate of webSubdirCandidates) {
    if (await dirExists(candidate)) {
      const webAudit = await auditWebArtifactDir(candidate, config, allowlist);
      wasmFiles.push(...webAudit.wasmFiles);
      auditedWebManifests.push(webAudit.manifest);
      skipPrefixes.push(`${NodePath.resolve(candidate)}${NodePath.sep}`);
      auditedWebDirs += 1;
    }
  }

  // 2. Audit staged production node_modules recursively (including nested node_modules).
  let auditedNodeModulePackages = 0;
  const stagedPackageNames = new Set<string>();
  for (const nmCandidate of [
    NodePath.join(options.artifactDir, "node_modules"),
    NodePath.join(options.artifactDir, "apps/server/node_modules"),
  ]) {
    if (await dirExists(nmCandidate)) {
      const nmAudit = await auditStagedNodeModules(nmCandidate, allowedBundles, config, allowlist);
      auditedNodeModulePackages += nmAudit.auditedCount;
      for (const pkgName of nmAudit.packageNames) stagedPackageNames.add(pkgName);
      skipPrefixes.push(`${NodePath.resolve(nmCandidate)}${NodePath.sep}`);
    }
  }

  // Verify shipped LGPL notice accompanies staged @breezystack/lamejs in packaged outputs.
  if (
    stagedPackageNames.has("@breezystack/lamejs") &&
    (options.bundle === "cli-archive" ||
      options.bundle === "desktop" ||
      auditedWebManifests.length > 0)
  ) {
    const hasLameNotice = auditedWebManifests.some((manifest) =>
      manifest.entries.some(
        (entry) =>
          entry.kind === "package" &&
          entry.name === "@breezystack/lamejs" &&
          entry.license.toLowerCase() === "lgpl-3.0" &&
          /GNU LESSER GENERAL PUBLIC LICENSE/i.test(entry.noticeText),
      ),
    );
    if (!hasLameNotice) {
      throw new Error(
        `Shipped ${options.bundle} artifact stages "@breezystack/lamejs" without an LGPL-3.0 notice entry in third-party-licenses.json.`,
      );
    }
  }

  // 3. Verify required expected outputs/manifests exist for each bundle type.
  const relFiles = new Set(
    allFiles.map((file) => NodePath.relative(options.artifactDir, file).replaceAll("\\", "/")),
  );
  const hasAnyRel = (candidates: ReadonlyArray<string>): boolean =>
    candidates.some((c) => relFiles.has(c));

  if (options.bundle === "server") {
    if (!hasAnyRel(["bin.mjs", "apps/server/dist/bin.mjs"])) {
      throw new Error(
        `Server artifact "${options.artifactDir}" is missing required entry bundle (bin.mjs).`,
      );
    }
    if (
      !hasAnyRel(["pdfium.wasm", "apps/server/dist/pdfium.wasm"]) ||
      !hasAnyRel(["synctex.wasm", "apps/server/dist/synctex.wasm"])
    ) {
      throw new Error(
        `Server artifact "${options.artifactDir}" is missing required runtime WASM assets (pdfium.wasm, synctex.wasm).`,
      );
    }
  } else if (options.bundle === "sea") {
    if (!hasAnyRel(["binMain.mjs", "bin.mjs"])) {
      throw new Error(
        `SEA artifact "${options.artifactDir}" is missing required entry bundle (binMain.mjs).`,
      );
    }
    if (!hasAnyRel(["pdfium.wasm"]) || !hasAnyRel(["synctex.wasm"])) {
      throw new Error(
        `SEA artifact "${options.artifactDir}" is missing required runtime WASM assets (pdfium.wasm, synctex.wasm).`,
      );
    }
  } else if (options.bundle === "cli-archive") {
    if (!hasAnyRel(["t3", "t3.exe", "papilot", "papilot.exe"])) {
      throw new Error(
        `CLI archive artifact "${options.artifactDir}" is missing the packaged CLI executable.`,
      );
    }
    if (auditedWebDirs === 0) {
      throw new Error(
        `CLI archive artifact "${options.artifactDir}" is missing embedded web client directory (client/third-party-licenses.json).`,
      );
    }
    if (auditedNodeModulePackages === 0) {
      throw new Error(
        `CLI archive artifact "${options.artifactDir}" is missing staged production node_modules.`,
      );
    }
  } else if (options.bundle === "desktop") {
    if (auditedWebDirs === 0) {
      throw new Error(
        `Desktop artifact "${options.artifactDir}" is missing embedded web dist (apps/web/dist/third-party-licenses.json).`,
      );
    }
    if (
      !hasAnyRel(["apps/server/dist/bin.mjs", "server.asar", "prod-resources/server.asar"]) &&
      ![...relFiles].some((rel) => rel.endsWith("/server.asar"))
    ) {
      throw new Error(
        `Desktop artifact "${options.artifactDir}" is missing staged server runtime (apps/server/dist/bin.mjs or server.asar).`,
      );
    }
    if (auditedNodeModulePackages === 0) {
      throw new Error(
        `Desktop artifact "${options.artifactDir}" is missing staged production node_modules.`,
      );
    }
  }

  // 4. Audit all remaining shipped files (WASM assets, notices, bundles, native libs).
  for (const file of allFiles) {
    const resolved = NodePath.resolve(file);
    if (skipPrefixes.some((prefix) => resolved.startsWith(prefix))) continue;
    const rel = NodePath.relative(options.artifactDir, file).replaceAll("\\", "/");
    const base = NodePath.basename(file);

    if (file.endsWith(".wasm")) {
      wasmFiles.push(file);
      const siblingNotice = `${file}.LICENSE`;
      if (!(await fileExists(siblingNotice))) {
        throw new Error(
          `Shipped ${options.bundle} WASM asset "${rel}" is missing sibling license notice "${NodePath.basename(siblingNotice)}".`,
        );
      }
      const siblingText = await NodeFSP.readFile(siblingNotice, "utf8");
      if (
        isCopyleftNoticeText(siblingText) &&
        !isAllowlistedCustomNoticeFile(rel, siblingText, allowlist, allowedBundles)
      ) {
        throw new Error(
          `Shipped ${options.bundle} WASM asset "${rel}" has disallowed copyleft sibling license "${NodePath.basename(siblingNotice)}".`,
        );
      }
      const matchingNotice = config.customNotices.find(
        (notice) =>
          notice.name.includes(base) ||
          (notice.noticeFiles ?? []).some((n) => n.endsWith(base) || n.endsWith(`${base}.LICENSE`)),
      );
      if (!matchingNotice) {
        throw new Error(
          `Shipped ${options.bundle} WASM asset "${rel}" has no matching notice in third-party-licenses.config.json.`,
        );
      }
      if (!isCustomNoticeAllowedForBundles(matchingNotice, allowlist, allowedBundles)) {
        throw new Error(
          `Shipped ${options.bundle} WASM asset "${rel}" has disallowed license "${matchingNotice.license}".`,
        );
      }
    }

    if (LICENSE_FILE_NAME_PATTERN.test(rel)) {
      const text = await NodeFSP.readFile(file, "utf8");
      if (
        isCopyleftNoticeText(text) &&
        !isAllowlistedCustomNoticeFile(rel, text, allowlist, allowedBundles)
      ) {
        throw new Error(
          `Disallowed copyleft license notice "${rel}" found in shipped ${options.bundle} artifact.`,
        );
      }
    }

    if (/\.(?:m?js|cjs)$/i.test(file)) {
      const code = await NodeFSP.readFile(file, "utf8");
      if (/node_modules\/mupdf\/|from\s+["']mupdf["']|require\(["']mupdf["']\)/.test(code)) {
        throw new Error(
          `Built ${options.bundle} chunk "${rel}" references disallowed AGPL package "mupdf".`,
        );
      }
    }

    if (/libatomic\.so/i.test(base)) {
      const allowed = allowlist.entries.some(
        (e) =>
          e.kind === "custom" &&
          e.id === "libatomic" &&
          e.bundles.some((b) => allowedBundles.has(b)),
      );
      if (!allowed) {
        throw new Error(
          `Bundled native library "${rel}" is not allowlisted for ${options.bundle} artifact.`,
        );
      }
    }
    if (/libffmpeg|ffmpeg\.dll/i.test(base)) {
      const allowed = allowlist.entries.some(
        (e) =>
          e.kind === "custom" &&
          e.id === "libffmpeg" &&
          e.bundles.some((b) => allowedBundles.has(b)),
      );
      if (!allowed) {
        throw new Error(
          `Bundled native library "${rel}" is not allowlisted for ${options.bundle} artifact.`,
        );
      }
    }
  }

  return { wasmFiles };
}

/**
 * End-to-end inventory guard across shipped bundles, packaged build-script native binaries,
 * staged WASM assets, notices, and LGPL compliance (separate replaceable files + exact versioned source).
 */
export async function auditShippedLicenses(options: {
  readonly repoRoot: string;
  readonly allowlistFile?: string;
  readonly configFile?: string;
  readonly webDistDir?: string;
  readonly serverDistDir?: string;
}): Promise<{
  readonly manifest: ThirdPartyLicenseManifest;
  readonly allowlist: CopyleftAllowlist;
  readonly wasmFiles: ReadonlyArray<string>;
}> {
  const configFile =
    options.configFile ?? NodePath.join(options.repoRoot, "third-party-licenses.config.json");
  const allowlistFile =
    options.allowlistFile ?? NodePath.join(options.repoRoot, "third-party-copyleft-allowlist.json");

  const allowlist = await readCopyleftAllowlist(allowlistFile);
  const manifest = await generateThirdPartyLicenseManifest({
    configFile,
    copyleftAllowlistFile: allowlistFile,
    lockfilePath: NodePath.join(options.repoRoot, "pnpm-lock.yaml"),
    bundleName: "web",
    disallowCopyleftLicenses: true,
    packageManifests: [
      { bundle: "web", path: NodePath.join(options.repoRoot, "apps/web/package.json") },
      { bundle: "server", path: NodePath.join(options.repoRoot, "apps/server/package.json") },
      { bundle: "desktop", path: NodePath.join(options.repoRoot, "apps/desktop/package.json") },
    ],
  });

  // 1. Verify every shipped copyleft native library referenced by build scripts / Electron has both
  //    an allowlist entry and a shipped notice entry.
  const cliArchiveScript = await NodeFSP.readFile(
    NodePath.join(options.repoRoot, "scripts/build-cli-archive.ts"),
    "utf8",
  );
  const shippedNativeCopyleft: Array<{ readonly id: string; readonly bundle: string }> = [];
  if (cliArchiveScript.includes("libatomic.so.1")) {
    shippedNativeCopyleft.push({ id: "libatomic", bundle: "server" });
  }
  const desktopPkg = JSON.parse(
    await NodeFSP.readFile(NodePath.join(options.repoRoot, "apps/desktop/package.json"), "utf8"),
  ) as { dependencies?: Record<string, string> };
  if (desktopPkg.dependencies?.electron) {
    shippedNativeCopyleft.push({ id: "libffmpeg", bundle: "desktop" });
  }
  for (const nativeLib of shippedNativeCopyleft) {
    const allowed = allowlist.entries.find(
      (entry) => entry.kind === "custom" && entry.id === nativeLib.id,
    );
    if (!allowed) {
      throw new Error(
        `Shipped native copyleft component "${nativeLib.id}" is missing from ${allowlistFile}.`,
      );
    }
    const notice = manifest.entries.find(
      (entry) => entry.kind === "custom" && entry.name === nativeLib.id,
    );
    if (!notice || notice.noticeText.trim().length === 0) {
      throw new Error(
        `Shipped native copyleft component "${nativeLib.id}" is missing its notice in generated third-party licenses.`,
      );
    }
  }

  // 2. Verify every WASM asset in Papilot engine and built serverDistDir has a sibling .LICENSE
  //    and a custom notice in the manifest.
  const wasmDirs = [NodePath.join(options.repoRoot, "papilot/packages/engine/src/render")];
  if (options.serverDistDir) wasmDirs.push(options.serverDistDir);
  const wasmFiles: string[] = [];
  for (const dir of wasmDirs) {
    for (const file of await listFilesRecursive(dir)) {
      if (file.endsWith(".wasm")) wasmFiles.push(file);
    }
  }
  for (const wasmFile of wasmFiles) {
    const base = NodePath.basename(wasmFile);
    const siblingNotice = `${wasmFile}.LICENSE`;
    if (!(await fileExists(siblingNotice))) {
      throw new Error(
        `Shipped WASM asset "${wasmFile}" is missing sibling license notice "${siblingNotice}".`,
      );
    }
    const noticeEntry = manifest.entries.find(
      (entry) => entry.kind === "custom" && entry.name.includes(base),
    );
    if (!noticeEntry) {
      throw new Error(
        `Shipped WASM asset "${base}" has no matching notice in third-party-licenses.config.json.`,
      );
    }
  }

  // 3. Verify built server/CLI bundle chunks contain no disallowed copyleft packages (e.g. mupdf).
  if (options.serverDistDir) {
    for (const file of await listFilesRecursive(options.serverDistDir)) {
      if (!/\.(?:m?js|cjs)$/.test(file)) continue;
      const code = await NodeFSP.readFile(file, "utf8");
      if (/node_modules\/mupdf\/|from\s+["']mupdf["']|require\(["']mupdf["']\)/.test(code)) {
        throw new Error(`Built server chunk "${file}" references disallowed AGPL package "mupdf".`);
      }
    }
  }

  // 4. Verify LGPL compliance for @breezystack/lamejs and heic-to notices (pinned source URLs).
  for (const lgplSpec of [
    { name: "heic-to", allowNpmTarball: true },
    { name: "@breezystack/lamejs", allowNpmTarball: false },
  ]) {
    const entry = manifest.entries.find((e) => e.kind === "package" && e.name === lgplSpec.name);
    if (!entry) {
      throw new Error(
        `Expected allowlisted LGPL package "${lgplSpec.name}" in third-party manifest.`,
      );
    }
    if (
      !isPinnedLgplSourceUrl(entry.sourceUrl, entry.version, {
        allowNpmTarball: lgplSpec.allowNpmTarball,
      })
    ) {
      throw new Error(
        `LGPL package "${lgplSpec.name}@${entry.version ?? "unknown"}" must link to a pinned source commit/tag URL${lgplSpec.allowNpmTarball ? " or versioned tarball" : " (not a source-less npm tarball)"} (got "${entry.sourceUrl ?? "null"}").`,
      );
    }
    if (!/GNU LESSER GENERAL PUBLIC LICENSE/i.test(entry.noticeText)) {
      throw new Error(`LGPL package "${lgplSpec.name}" notice is missing the LGPL license text.`);
    }
  }

  // 5. When webDistDir is provided, run the full shipped web artifact audit.
  if (options.webDistDir) {
    const webAudit = await auditShippedArtifactDir({
      artifactDir: options.webDistDir,
      bundle: "web",
      repoRoot: options.repoRoot,
      configFile,
      copyleftAllowlistFile: allowlistFile,
    });
    wasmFiles.push(...webAudit.wasmFiles);
  }
  if (options.serverDistDir) {
    await auditShippedArtifactDir({
      artifactDir: options.serverDistDir,
      bundle: "server",
      repoRoot: options.repoRoot,
      configFile,
      copyleftAllowlistFile: allowlistFile,
    });
  }

  return { manifest, allowlist, wasmFiles };
}

function moduleIdsFromBundle(bundle: unknown): ReadonlyArray<string> {
  const ids = new Set<string>();
  if (!isRecord(bundle)) return [];
  for (const output of Object.values(bundle)) {
    if (!isRecord(output) || output.type !== "chunk" || !isRecord(output.modules)) continue;
    for (const id of Object.keys(output.modules)) ids.add(id);
  }
  return [...ids];
}

function serializeManifest(manifest: ThirdPartyLicenseManifest): string {
  return `${JSON.stringify(manifest)}\n`;
}

export function thirdPartyLicensesPlugin(options: ThirdPartyLicensesPluginOptions): Plugin {
  let resolvedOutDir = "";
  let isBuild = false;
  return {
    name: "t3code:third-party-licenses",
    configResolved(config) {
      isBuild = config.command === "build";
      resolvedOutDir = NodePath.resolve(config.root, config.build.outDir);
    },
    configureServer(server) {
      let manifestPromise: Promise<ThirdPartyLicenseManifest> | null = null;
      server.middlewares.use((request, response, next) => {
        if (request.url?.split("?", 1)[0] !== `/${THIRD_PARTY_LICENSES_FILE_NAME}`) {
          next();
          return;
        }
        manifestPromise ??= generateThirdPartyLicenseManifest({
          packageManifests: options.packageManifests,
          bundleName: options.bundleName,
          ...(options.configFile !== undefined ? { configFile: options.configFile } : {}),
          ...(options.copyleftAllowlistFile !== undefined
            ? { copyleftAllowlistFile: options.copyleftAllowlistFile }
            : {}),
          ...(options.copyleftAllowlist !== undefined
            ? { copyleftAllowlist: options.copyleftAllowlist }
            : {}),
          ...(options.lockfilePath !== undefined ? { lockfilePath: options.lockfilePath } : {}),
          ...(options.disallowedPackagesByBundle !== undefined
            ? { disallowedPackagesByBundle: options.disallowedPackagesByBundle }
            : {}),
          ...(options.disallowCopyleftLicenses !== undefined
            ? { disallowCopyleftLicenses: options.disallowCopyleftLicenses }
            : {}),
          ...(options.allowedCopyleftPackages !== undefined
            ? { allowedCopyleftPackages: options.allowedCopyleftPackages }
            : {}),
        }).catch((error: unknown) => {
          manifestPromise = null;
          throw error;
        });
        void manifestPromise.then(
          (manifest) => {
            response.statusCode = 200;
            response.setHeader("Content-Type", "application/json; charset=utf-8");
            response.setHeader("Cache-Control", "no-store");
            response.end(serializeManifest(manifest));
          },
          (error: unknown) => {
            next(error instanceof Error ? error : new Error(String(error)));
          },
        );
      });
    },
    async generateBundle(_outputOptions, bundle) {
      const manifest = await generateThirdPartyLicenseManifest({
        packageManifests: options.packageManifests,
        bundledModuleIds: moduleIdsFromBundle(bundle),
        bundleName: options.bundleName,
        ...(options.configFile !== undefined ? { configFile: options.configFile } : {}),
        ...(options.copyleftAllowlistFile !== undefined
          ? { copyleftAllowlistFile: options.copyleftAllowlistFile }
          : {}),
        ...(options.copyleftAllowlist !== undefined
          ? { copyleftAllowlist: options.copyleftAllowlist }
          : {}),
        ...(options.lockfilePath !== undefined ? { lockfilePath: options.lockfilePath } : {}),
        ...(options.disallowedPackagesByBundle !== undefined
          ? { disallowedPackagesByBundle: options.disallowedPackagesByBundle }
          : {}),
        ...(options.disallowCopyleftLicenses !== undefined
          ? { disallowCopyleftLicenses: options.disallowCopyleftLicenses }
          : {}),
        ...(options.allowedCopyleftPackages !== undefined
          ? { allowedCopyleftPackages: options.allowedCopyleftPackages }
          : {}),
      });
      this.emitFile({
        type: "asset",
        fileName: THIRD_PARTY_LICENSES_FILE_NAME,
        source: serializeManifest(manifest),
      });
    },
    async closeBundle() {
      if (!isBuild || !options.disallowCopyleftLicenses || !resolvedOutDir) return;
      if (!(await fileExists(resolvedOutDir))) return;
      const repoRoot = options.configFile
        ? NodePath.dirname(asPath(options.configFile))
        : NodePath.resolve(resolvedOutDir, "../..");
      await auditShippedArtifactDir({
        artifactDir: resolvedOutDir,
        bundle: "web",
        repoRoot,
        ...(options.configFile !== undefined ? { configFile: options.configFile } : {}),
        ...(options.copyleftAllowlistFile !== undefined
          ? { copyleftAllowlistFile: options.copyleftAllowlistFile }
          : {}),
      });
    },
  };
}
