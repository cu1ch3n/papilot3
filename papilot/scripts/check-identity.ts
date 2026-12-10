// @effect-diagnostics nodeBuiltinImport:off globalConsole:off -- Standalone Node CLI identity guard script.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { BUILD_BRANDED_AREAS, BUILD_BRANDED_AREAS_EXCEPT } from "../branding/rewrite/areas.ts";
import { BRAND_TABLE, createVocabularyPattern } from "../branding/rewrite/replace.ts";
import { PAPILOT_BRANDING } from "../branding/src/index.ts";
import { renderInstallPs1, renderInstallSh } from "./generate-install-scripts.ts";
import { readReleaseEntries, type ReleaseEntry } from "./release-outputs.ts";

export type IdentityTokenId =
  | "t3code"
  | "T3Code"
  | "T3 Code"
  | "T3Tools"
  | "pingdotgg"
  | "t3.codes"
  | ".t3-home"
  | "run-t3"
  | "t3-scheme"
  | "upstream-asset"
  | "security-url-drift"
  | "vocabulary"
  | "t3-env"
  | "t3-session-cookie"
  | "t3-escaped-domain"
  | "t3-relay-db"
  | "t3-thread-scheme"
  | "t3-filename";

export interface IdentityTokenRule {
  readonly id: IdentityTokenId;
  readonly pattern: RegExp;
  readonly description: string;
}

export const IDENTITY_TOKEN_RULES: ReadonlyArray<IdentityTokenRule> = [
  {
    id: "t3code",
    pattern: new RegExp(`\\b${["t3", "code"].join("")}\\b`, "gu"),
    description: "lowercase upstream product/service token",
  },
  {
    id: "T3Code",
    pattern: new RegExp(`\\b${["T3", "Code"].join("")}\\b`, "gu"),
    description: "PascalCase upstream product/app identifier",
  },
  {
    id: "T3 Code",
    pattern: new RegExp(`\\b${["T3", "Code"].join(" ")}\\b`, "gu"),
    description: "upstream product display name",
  },
  {
    id: "T3Tools",
    pattern: new RegExp(`\\b${["T3", "Tools"].join("")}\\b`, "gu"),
    description: "upstream organization/vendor identifier",
  },
  {
    id: "pingdotgg",
    pattern: new RegExp(`\\b${["ping", "dotgg"].join("")}\\b`, "gu"),
    description: "upstream GitHub organization",
  },
  {
    id: "t3.codes",
    pattern: new RegExp(`\\b${["t3", "codes"].join("\\.")}\\b`, "gu"),
    description: "upstream domain",
  },
  {
    id: ".t3-home",
    pattern: new RegExp(
      `(?:~/${["\\.t3"].join("")}(?:/|(?![A-Za-z0-9_.-]))|(?<![A-Za-z0-9_.-])${["\\.t3"].join("")}/)`,
      "gu",
    ),
    description: "upstream home directory (~/.t3 or .t3/)",
  },
  {
    id: "run-t3",
    pattern: new RegExp(`\\b${["run", "t3"].join("-")}\\b`, "gu"),
    description: "upstream remote runner script filename",
  },
  {
    id: "t3-scheme",
    pattern: new RegExp(
      `\\b(?:${["t3", "t3-dev", "t3code", "t3code-dev", "t3code-preview", "t3nitro"].join("|")}):\\/\\/`,
      "gu",
    ),
    description: "upstream custom URL scheme",
  },
];

/** Release outputs only: names a Papilot build replaces that the source rules above do not cover. */
export const RELEASE_TOKEN_RULES: ReadonlyArray<IdentityTokenRule> = [
  {
    id: "t3-env",
    pattern: /(?<![A-Za-z0-9_])(?:VITE_|EXPO_PUBLIC_|__)?T3CODE_[A-Z0-9_]*/gu,
    description: "upstream env key or build define",
  },
  {
    id: "t3-session-cookie",
    pattern: /(?<![A-Za-z0-9_])t3_session(?![A-Za-z0-9])/gu,
    description: "upstream session cookie name",
  },
  {
    id: "t3-escaped-domain",
    pattern: new RegExp(`${["t3", "codes"].join("(?:\\\\)+\\.")}`, "gu"),
    description: "upstream domain in an escaped spelling (regex or JSON)",
  },
  {
    id: "t3-relay-db",
    pattern: new RegExp(`\\b${["t3", "code", "relay"].join("")}\\b`, "gu"),
    description: "upstream relay database name",
  },
  {
    id: "t3-thread-scheme",
    pattern: new RegExp(`(?<![A-Za-z0-9_-])${["t3", "thread"].join("-")}(?=:)`, "gu"),
    description: "upstream thread link scheme",
  },
];

const VALID_TOKEN_IDS = new Set<string>([
  ...IDENTITY_TOKEN_RULES.map((rule) => rule.id),
  ...RELEASE_TOKEN_RULES.map((rule) => rule.id),
  "upstream-asset",
  "security-url-drift",
  "vocabulary",
  "t3-filename",
]);

const BANNED_GENERIC_REASONS = new Set<string>([
  "upstream source comment, internal identifier, or runtime-branded i18n source literal",
]);

const CANDIDATE_FIXED_STRINGS: ReadonlyArray<string> = [
  ["t3", "code"].join(""),
  ["T3", "Code"].join(""),
  ["T3", "Code"].join(" "),
  ["T3", "Tools"].join(""),
  ["ping", "dotgg"].join(""),
  ["t3", "codes"].join("."),
  ".t3",
  ["run", "t3"].join("-"),
  "t3://",
  "t3-dev://",
  "t3nitro://",
];

/** SHA-256 hashes of upstream T3 binary/SVG brand icons that must never ship in published surfaces. */
export const UPSTREAM_BINARY_ASSET_SHA256: Readonly<Record<string, string>> = {
  "3fb92cb9fba9f29d0d9c008850fba011520301da67285d35156c9498005cf6d6": "upstream favicon-16x16.png",
  "018496bdb0909955181e735e42689ae9b9b0c7500d6ca453d423880947437f8f": "upstream favicon-32x32.png",
  efe32d57042144f4a7e02f2551b7e50ef6f5be5a5c8c7419d343f5f51de1730d: "upstream favicon.ico",
  d3f2bd6ffd7d255e7254136da1a3b4d52f76ed2395da60c6c5a71cd4d0ca020d: "upstream apple-touch-icon.png",
  "02aa5341d28f0dc1f5cb90390a0f142962f9089d31b3cf6c1c3acd614228f7d8": "upstream docs logo.svg",
};

const UPSTREAM_VECTOR_MARK_SIGNATURE = "M33.4509 93V47.56H15.5309V37H64.3309";
const UPSTREAM_TWITTER_HANDLE = "@t3dotgg";

const PUBLISHED_ICON_DIRECTORIES: ReadonlyArray<string> = [
  "apps/marketing/public",
  "apps/docs/public",
  "apps/mobile-nitro/ios/ReactNitro/Assets.xcassets",
  "apps/mobile-nitro/ios/ReactNitroWidgets/Assets.xcassets",
  "apps/mobile-nitro/ios/ReactNitro/AppIcon.icon/Assets",
  "apps/mobile-nitro/android/app/src/main/res",
];

const PUBLISHED_MARKETING_MARKUP_PATHS: ReadonlyArray<string> = [
  "apps/marketing/src/layouts/Layout.astro",
  "apps/docs/public/logo.svg",
];

const PUBLISHED_ASSET_EXTENSIONS = new Set([".ico", ".png", ".svg", ".webp", ".icns"]);

interface ScanExcludeRule {
  readonly pattern: string;
  readonly except?: string;
  readonly reason: string;
}

const SCAN_EXCLUDE_RULES: ReadonlyArray<ScanExcludeRule> = [
  { pattern: ".repos/**", reason: "vendored read-only reference repositories" },
  { pattern: "**/Vendor/**", reason: "vendored third-party native dependencies" },
  { pattern: "**/_generated/**", reason: "generated protocol/schema code" },
  { pattern: "pnpm-lock.yaml", reason: "generated workspace lockfile" },
  { pattern: "patches/**", reason: "dependency patches pinned by sha256 in pnpm-lock.yaml" },
  {
    pattern: ".github/workflows/*.yml",
    except: ".github/workflows/papilot-*.yml",
    reason: "disabled upstream GitHub Actions workflows kept untouched for clean upstream sync",
  },
  {
    pattern: "apps/*/src/i18n/translations/*.json",
    reason: "hash-keyed upstream i18n catalogs rewritten at runtime by the branding seam",
  },
  {
    pattern: "papilot/identity-allowlist.json",
    reason: "explicit allowlist enumerating upstream token names by design",
  },
  {
    pattern: "papilot/branding/rewrite/**",
    reason: "build-time brand table and vocabulary naming the upstream tokens they replace",
  },
  // Upstream source restored to main's bytes; the release-output scan reads what it builds into.
  ...BUILD_BRANDED_AREAS.map((pattern) => ({
    pattern,
    except: BUILD_BRANDED_AREAS_EXCEPT,
    reason: "upstream source branded at build time; scanned as release output",
  })),
];

const BINARY_EXTENSIONS = new Set([
  ".a",
  ".db",
  ".dll",
  ".dylib",
  ".exe",
  ".gif",
  ".gz",
  ".icns",
  ".ico",
  ".jpeg",
  ".jpg",
  ".mp3",
  ".mp4",
  ".ogg",
  ".otf",
  ".pdf",
  ".png",
  ".so",
  ".sqlite",
  ".tar",
  ".ttf",
  ".wasm",
  ".webm",
  ".webp",
  ".woff",
  ".woff2",
  ".zip",
]);

export interface IdentityAllowlistEntry {
  readonly path: string;
  readonly token: IdentityTokenId;
  readonly reason: string;
  readonly maxMatches?: number;
  readonly matchPattern?: string;
}

export interface IdentityHit {
  readonly path: string;
  readonly line: number;
  readonly token: IdentityTokenId;
  readonly match: string;
  readonly lineText: string;
  readonly snippet: string;
}

export interface IdentityCheckResult {
  readonly checkedFiles: number;
  readonly builtArtifactsChecked: ReadonlyArray<string>;
  readonly missingArtifacts: ReadonlyArray<string>;
  readonly hits: ReadonlyArray<IdentityHit>;
  readonly allowlistedHitCount: number;
  readonly staleAllowlistEntries: ReadonlyArray<string>;
}

export function normalizeRepoPath(filePath: string): string {
  return filePath.trim().replaceAll("\\", "/").replace(/^\.\//u, "");
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function globToRegExp(pattern: string): RegExp {
  return new RegExp(`^${globToRegExpSource(pattern)}$`, "u");
}

function globToRegExpSource(pattern: string): string {
  let regex = "";
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index]!;
    if (char === "{") {
      const end = pattern.indexOf("}", index);
      const alternatives = pattern.slice(index + 1, end).split(",");
      regex += `(?:${alternatives.map(globToRegExpSource).join("|")})`;
      index = end;
      continue;
    }
    if (char === "*" && pattern[index + 1] === "*") {
      if (pattern[index + 2] === "/") {
        regex += "(?:.*/)?";
        index += 2;
      } else {
        regex += ".*";
        index += 1;
      }
      continue;
    }
    if (char === "*") {
      regex += "[^/]*";
      continue;
    }
    if (char === "?") {
      regex += "[^/]";
      continue;
    }
    regex += escapeRegExp(char);
  }
  return regex;
}

const COMPILED_EXCLUDE_RULES = SCAN_EXCLUDE_RULES.map((rule) => ({
  pattern: globToRegExp(normalizeRepoPath(rule.pattern)),
  except: rule.except === undefined ? undefined : globToRegExp(normalizeRepoPath(rule.except)),
}));

export function isIdentityScanTargetPath(filePath: string): boolean {
  const normalized = normalizeRepoPath(filePath);
  if (normalized.length === 0) return false;
  const extension = NodePath.extname(normalized).toLowerCase();
  if (BINARY_EXTENSIONS.has(extension)) return false;

  for (const rule of COMPILED_EXCLUDE_RULES) {
    if (rule.pattern.test(normalized)) {
      if (rule.except !== undefined && rule.except.test(normalized)) {
        continue;
      }
      return false;
    }
  }
  return true;
}

export function parseIdentityAllowlist(rawJson: string): ReadonlyArray<IdentityAllowlistEntry> {
  const parsed: unknown = JSON.parse(rawJson);
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    !Array.isArray((parsed as { entries?: unknown }).entries)
  ) {
    throw new Error('Invalid identity allowlist: expected an object with an "entries" array.');
  }
  const entries: Array<IdentityAllowlistEntry> = [];
  for (const [index, entry] of (parsed as { entries: Array<unknown> }).entries.entries()) {
    if (typeof entry !== "object" || entry === null) {
      throw new Error(`Invalid identity allowlist entry at index ${index}: expected an object.`);
    }
    const candidate = entry as Record<string, unknown>;
    const path = typeof candidate.path === "string" ? normalizeRepoPath(candidate.path) : "";
    const token = typeof candidate.token === "string" ? candidate.token : "";
    const reason = typeof candidate.reason === "string" ? candidate.reason.trim() : "";
    const maxMatches = candidate.maxMatches;
    const matchPattern = candidate.matchPattern;

    if (path.length === 0) {
      throw new Error(`Invalid identity allowlist entry at index ${index}: missing "path".`);
    }
    if (path.includes("*") || path.includes("?")) {
      throw new Error(
        `Invalid identity allowlist entry at index ${index} (${path}): wildcard paths are disallowed; pin each file explicitly.`,
      );
    }
    if (!VALID_TOKEN_IDS.has(token)) {
      throw new Error(
        `Invalid identity allowlist entry at index ${index}: unknown token "${token}".`,
      );
    }
    if (reason.length === 0) {
      throw new Error(`Invalid identity allowlist entry at index ${index}: missing "reason".`);
    }
    if (BANNED_GENERIC_REASONS.has(reason)) {
      throw new Error(
        `Invalid identity allowlist entry at index ${index}: generic catch-all reason is disallowed; provide a specific rationale.`,
      );
    }
    if (
      maxMatches !== undefined &&
      (typeof maxMatches !== "number" || !Number.isInteger(maxMatches) || maxMatches < 0)
    ) {
      throw new Error(
        `Invalid identity allowlist entry at index ${index}: "maxMatches" must be a non-negative integer.`,
      );
    }
    if (matchPattern !== undefined) {
      if (typeof matchPattern !== "string" || matchPattern.trim().length === 0) {
        throw new Error(
          `Invalid identity allowlist entry at index ${index}: "matchPattern" must be a non-empty regex string.`,
        );
      }
      try {
        RegExp(matchPattern, "u");
      } catch (error) {
        throw new Error(
          `Invalid identity allowlist entry at index ${index}: invalid "matchPattern" regex: ${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        );
      }
    }
    if (maxMatches === undefined && matchPattern === undefined) {
      throw new Error(
        `Invalid identity allowlist entry at index ${index} (${path} [${token}]): entry must pin "maxMatches" and/or "matchPattern".`,
      );
    }
    entries.push({
      path,
      token: token as IdentityTokenId,
      reason,
      ...(maxMatches !== undefined ? { maxMatches } : {}),
      ...(matchPattern !== undefined ? { matchPattern } : {}),
    });
  }
  return entries;
}

export function scanContentForIdentityTokens(
  filePath: string,
  content: string,
): ReadonlyArray<IdentityHit> {
  const normalizedPath = normalizeRepoPath(filePath);
  const hits: Array<IdentityHit> = [];
  const lines = content.split(/\r?\n/u);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (line.length === 0) continue;
    for (const rule of IDENTITY_TOKEN_RULES) {
      const scanLine =
        rule.id === "t3code"
          ? line
              .replace(/oxlint-plugin-t3code/gu, "")
              .replace(/\bt3code\/(?:no-|require-|prefer-|max-|namespace-)[a-z-]+/gu, "")
              .replace(/oxlint-disable[^\n]*/gu, "")
          : line;
      rule.pattern.lastIndex = 0;
      let match = rule.pattern.exec(scanLine);
      while (match !== null) {
        hits.push({
          path: normalizedPath,
          line: index + 1,
          token: rule.id,
          match: match[0],
          lineText: line,
          snippet: line.trim().slice(0, 140),
        });
        if (match[0].length === 0) {
          rule.pattern.lastIndex += 1;
        }
        match = rule.pattern.exec(scanLine);
      }
    }
  }
  return hits;
}

interface CompiledAllowlistEntry {
  readonly path: string;
  readonly pattern: RegExp;
  readonly token: IdentityTokenId;
  readonly maxMatches?: number;
  readonly matchPattern?: RegExp;
  matchedCount: number;
}

function compileAllowlist(
  entries: ReadonlyArray<IdentityAllowlistEntry>,
): ReadonlyArray<CompiledAllowlistEntry> {
  return entries.map((entry) => ({
    path: entry.path,
    pattern: globToRegExp(entry.path),
    token: entry.token,
    ...(entry.maxMatches !== undefined ? { maxMatches: entry.maxMatches } : {}),
    ...(entry.matchPattern !== undefined
      ? { matchPattern: new RegExp(entry.matchPattern, "u") }
      : {}),
    matchedCount: 0,
  }));
}

function tryAllowlistHit(
  hit: IdentityHit,
  compiledAllowlist: ReadonlyArray<CompiledAllowlistEntry>,
): boolean {
  for (const entry of compiledAllowlist) {
    if (entry.token !== hit.token || !entry.pattern.test(hit.path)) continue;
    if (entry.matchPattern !== undefined && !entry.matchPattern.test(hit.lineText)) continue;
    if (entry.maxMatches !== undefined && entry.matchedCount >= entry.maxMatches) continue;
    entry.matchedCount += 1;
    return true;
  }
  return false;
}

function listTrackedCandidateFiles(cwd: string): ReadonlyArray<string> {
  const grepArgs = [
    "grep",
    "-l",
    "-z",
    "-I",
    "--fixed-strings",
    ...CANDIDATE_FIXED_STRINGS.flatMap((needle) => ["-e", needle]),
    "--",
    ".",
    ":!.repos",
  ];
  const result = NodeChildProcess.spawnSync("git", grepArgs, {
    cwd,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.status === 1) return [];
  if (result.status !== 0) {
    throw new Error(
      `Failed to scan tracked files with git grep: ${result.stderr?.trim() || "unknown git error"}`,
    );
  }
  return (result.stdout ?? "")
    .split("\0")
    .map(normalizeRepoPath)
    .filter((entry) => entry.length > 0);
}

export function collectGeneratedArtifacts(
  cwd: string = process.cwd(),
  options?: { readonly includeCliRuntime?: boolean },
): ReadonlyArray<readonly [name: string, content: string]> {
  const artifacts: Array<readonly [string, string]> = [];

  // Upstream source (the GNOME extension, boot service templates) reaches users only through
  // the branded release outputs, which `--release` scans; only Papilot-rendered files are here.
  // 1. Generated install scripts from branding.
  artifacts.push(["generated:install-scripts/install.sh", renderInstallSh(PAPILOT_BRANDING)]);
  artifacts.push(["generated:install-scripts/install.ps1", renderInstallPs1(PAPILOT_BRANDING)]);

  // 2. Evaluated Expo mobile app.config.ts for development, preview, and production variants.
  const mobileConfigPath = NodePath.join(cwd, "apps/mobile/app.config.ts");
  if (NodeFS.existsSync(mobileConfigPath)) {
    for (const variant of ["development", "preview", "production"] as const) {
      const evaluated = NodeChildProcess.spawnSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `const mod = await import(${JSON.stringify(mobileConfigPath)}); const cfg = typeof mod.default === "function" ? mod.default({ config: {} }) : mod.default; console.log(JSON.stringify(cfg, null, 2));`,
        ],
        {
          cwd: NodePath.join(cwd, "apps/mobile"),
          encoding: "utf8",
          env: {
            ...process.env,
            APP_VARIANT: variant,
          },
          maxBuffer: 16 * 1024 * 1024,
        },
      );
      if (evaluated.status !== 0) {
        throw new Error(
          `Failed to evaluate apps/mobile/app.config.ts for APP_VARIANT=${variant}: ${evaluated.stderr?.trim() || "unknown error"}`,
        );
      }
      artifacts.push([`generated:mobile-app-config/${variant}.json`, evaluated.stdout]);
    }
  }

  // 3. Built CLI runtime help and version output when apps/server/dist/bin.mjs exists.
  const cliBinPath = NodePath.join(cwd, "apps/server/dist/bin.mjs");
  if (options?.includeCliRuntime !== false && NodeFS.existsSync(cliBinPath)) {
    for (const cliArgs of [
      ["--version"],
      ["--help"],
      ["service", "--help"],
      ["update", "--help"],
      ["uninstall", "--help"],
    ] as const) {
      const invoked = NodeChildProcess.spawnSync(process.execPath, [cliBinPath, ...cliArgs], {
        cwd,
        encoding: "utf8",
        maxBuffer: 4 * 1024 * 1024,
      });
      if (invoked.status !== 0) {
        throw new Error(
          `Built CLI invocation failed (${cliArgs.join(" ")}): ${invoked.stderr?.trim() || "unknown error"}`,
        );
      }
      artifacts.push([
        `built:cli:${cliArgs.join(" ")}`,
        `${invoked.stdout ?? ""}\n${invoked.stderr ?? ""}`,
      ]);
    }
  }

  return artifacts;
}

export function checkPublishedBrandAssets(cwd: string): ReadonlyArray<IdentityHit> {
  const hits: Array<IdentityHit> = [];

  const walkAssets = (absDir: string, relPrefix: string): void => {
    if (!NodeFS.existsSync(absDir)) return;
    for (const entry of NodeFS.readdirSync(absDir, { withFileTypes: true })) {
      if (entry.name === "node_modules") continue;
      const childRel = normalizeRepoPath(`${relPrefix}/${entry.name}`);
      const childAbs = NodePath.join(absDir, entry.name);
      if (entry.isDirectory()) {
        walkAssets(childAbs, childRel);
      } else if (entry.isFile()) {
        const ext = NodePath.extname(entry.name).toLowerCase();
        if (!PUBLISHED_ASSET_EXTENSIONS.has(ext)) continue;
        const bytes = NodeFS.readFileSync(childAbs);
        const sha = NodeCrypto.createHash("sha256").update(bytes).digest("hex");
        const matchedUpstream = UPSTREAM_BINARY_ASSET_SHA256[sha];
        if (matchedUpstream !== undefined) {
          hits.push({
            path: childRel,
            line: 1,
            token: "upstream-asset",
            match: sha,
            lineText: `SHA-256 ${sha} matches ${matchedUpstream}`,
            snippet: `Binary/SVG asset matches ${matchedUpstream} (${sha.slice(0, 12)})`,
          });
        }
      }
    }
  };

  for (const relDir of PUBLISHED_ICON_DIRECTORIES) {
    walkAssets(NodePath.join(cwd, relDir), relDir);
  }

  for (const relPath of PUBLISHED_MARKETING_MARKUP_PATHS) {
    const absPath = NodePath.join(cwd, relPath);
    if (!NodeFS.existsSync(absPath)) continue;
    const text = NodeFS.readFileSync(absPath, "utf8");
    const lines = text.split(/\r?\n/u);
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index]!;
      if (line.includes(UPSTREAM_VECTOR_MARK_SIGNATURE)) {
        hits.push({
          path: normalizeRepoPath(relPath),
          line: index + 1,
          token: "upstream-asset",
          match: UPSTREAM_VECTOR_MARK_SIGNATURE,
          lineText: line,
          snippet: line.trim().slice(0, 140),
        });
      }
      if (line.includes(UPSTREAM_TWITTER_HANDLE)) {
        hits.push({
          path: normalizeRepoPath(relPath),
          line: index + 1,
          token: "upstream-asset",
          match: UPSTREAM_TWITTER_HANDLE,
          lineText: line,
          snippet: line.trim().slice(0, 140),
        });
      }
    }
  }

  return hits;
}

export function checkSecurityDocs(
  cwd: string,
  expectedUrl: string = PAPILOT_BRANDING.urls.securityReportUrl,
): ReadonlyArray<IdentityHit> {
  const hits: Array<IdentityHit> = [];
  for (const relPath of ["SECURITY.md", ".github/SECURITY.md"] as const) {
    const absPath = NodePath.join(cwd, relPath);
    if (!NodeFS.existsSync(absPath)) continue;
    const text = NodeFS.readFileSync(absPath, "utf8");
    if (!text.includes(expectedUrl)) {
      hits.push({
        path: relPath,
        line: 1,
        token: "security-url-drift",
        match: expectedUrl,
        lineText: `Missing PAPILOT_BRANDING.urls.securityReportUrl (${expectedUrl})`,
        snippet: `Expected security reporting URL ${expectedUrl} in ${relPath}`,
      });
    }
  }
  return hits;
}

/** Upstream brand images live under these upstream paths; their git blob ids must never ship. */
const UPSTREAM_BRAND_ASSET_ROOTS: ReadonlyArray<string> = [
  "assets",
  "apps/web/public",
  "apps/desktop/resources",
];

const RELEASE_IMAGE_EXTENSIONS = new Set([
  ".ico",
  ".icns",
  ".png",
  ".svg",
  ".webp",
  ".jpg",
  ".jpeg",
]);

/** Archives are scanned through their expanded members, not as one blob. */
const RELEASE_ARCHIVE_PATTERN = /\.(?:asar|tar\.gz|tgz|zip|dmg|deb|rpm|AppImage)$/u;

/** Native binaries above this size are runtimes (Electron, Node); the JS they embed is scanned as built. */
const RELEASE_BINARY_SCAN_LIMIT = 32 * 1024 * 1024;

const RELEASE_FILENAME_SEGMENT = new RegExp(
  `^(?:${[
    "t3",
    "t3\\.exe",
    "t3-resource-monitor(?:\\.exe)?",
    "t3-\\d[^/]*",
    ["T3", "[ -]Code.*"].join(""),
  ].join("|")})$`,
  "u",
);

const RELEASE_QUICK_FILTER = /T3|t3|ping/u;

function gitBlobId(bytes: Buffer): string {
  return NodeCrypto.createHash("sha1")
    .update(`blob ${bytes.byteLength}\0`)
    .update(bytes)
    .digest("hex");
}

/** Git blob id → upstream path, for every image under the upstream brand roots. */
export function loadUpstreamBrandAssetBlobs(cwd: string): ReadonlyMap<string, string> {
  const result = NodeChildProcess.spawnSync(
    "git",
    ["ls-files", "--stage", "-z", "--", ...UPSTREAM_BRAND_ASSET_ROOTS],
    { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  if (result.status !== 0) {
    throw new Error(`git ls-files failed: ${result.stderr?.trim() || "unknown git error"}`);
  }
  const blobs = new Map<string, string>();
  for (const record of (result.stdout ?? "").split("\0")) {
    const match = /^\d+ ([0-9a-f]{40}) \d+\t(.+)$/u.exec(record);
    if (match && RELEASE_IMAGE_EXTENSIONS.has(NodePath.extname(match[2]!).toLowerCase())) {
      blobs.set(match[1]!, match[2]!);
    }
  }
  return blobs;
}

function releaseHit(
  path: string,
  token: IdentityTokenId,
  match: string,
  context: string,
): IdentityHit {
  return { path, line: 1, token, match, lineText: context, snippet: context.slice(0, 140) };
}

function contextAround(text: string, index: number, length: number): string {
  return text
    .slice(Math.max(0, index - 60), index + length + 60)
    .replace(/\s+/gu, " ")
    .trim();
}

const RELEASE_VOCABULARY_PATTERN = createVocabularyPattern();
const KEPT_TOKENS = new Set(BRAND_TABLE.keep);

/** Every upstream name in one shipped text: the source rules, the release rules and the table's vocabulary. */
export function scanReleaseText(path: string, text: string): ReadonlyArray<IdentityHit> {
  if (!RELEASE_QUICK_FILTER.test(text)) return [];
  const hits: Array<IdentityHit> = [];
  // A kept table token (a release gate such as an upstream-hosted service) is a reviewed exception.
  const keptSpans: Array<readonly [number, number]> = [];
  for (const match of text.matchAll(RELEASE_VOCABULARY_PATTERN)) {
    if (KEPT_TOKENS.has(match[0])) {
      keptSpans.push([match.index, match.index + match[0].length]);
      continue;
    }
    hits.push(
      releaseHit(path, "vocabulary", match[0], contextAround(text, match.index, match[0].length)),
    );
  }
  const isKept = (start: number, end: number) =>
    keptSpans.some(([keptStart, keptEnd]) => start >= keptStart && end <= keptEnd);
  for (const rule of [...IDENTITY_TOKEN_RULES, ...RELEASE_TOKEN_RULES]) {
    for (const match of text.matchAll(rule.pattern)) {
      if (isKept(match.index, match.index + match[0].length)) continue;
      hits.push(
        releaseHit(path, rule.id, match[0], contextAround(text, match.index, match[0].length)),
      );
    }
  }
  return hits;
}

/** Hits for one staged file or archive member: its name, its image bytes and its content. */
export function scanReleaseEntry(
  entry: ReleaseEntry,
  upstreamBrandBlobs: ReadonlyMap<string, string>,
): ReadonlyArray<IdentityHit> {
  const hits: Array<IdentityHit> = [];
  const relative = entry.name.slice(entry.name.indexOf("/") + 1);
  for (const segment of relative.split(/!?\//u)) {
    if (RELEASE_FILENAME_SEGMENT.test(segment)) {
      hits.push(releaseHit(entry.name, "t3-filename", segment, relative));
    }
  }
  for (const hit of scanReleaseText(entry.name, relative)) {
    hits.push({ ...hit, lineText: `file name: ${hit.lineText}` });
  }
  const bytes = entry.bytes;
  if (bytes === undefined || RELEASE_ARCHIVE_PATTERN.test(entry.name)) return hits;
  if (RELEASE_IMAGE_EXTENSIONS.has(NodePath.extname(entry.name).toLowerCase())) {
    const upstreamPath = upstreamBrandBlobs.get(gitBlobId(bytes));
    if (upstreamPath !== undefined) {
      hits.push(
        releaseHit(entry.name, "upstream-asset", upstreamPath, `same bytes as ${upstreamPath}`),
      );
    }
  }
  const binary = bytes.includes(0);
  if (binary && bytes.byteLength > RELEASE_BINARY_SCAN_LIMIT) return hits;
  hits.push(...scanReleaseText(entry.name, bytes.toString(binary ? "latin1" : "utf8")));
  return hits;
}

export interface ReleaseInput {
  readonly label: string;
  readonly path: string;
}

export function runIdentityCheck(options?: {
  readonly cwd?: string;
  readonly allowlistPath?: string;
  readonly allowlistEntries?: ReadonlyArray<IdentityAllowlistEntry>;
  readonly includeGeneratedArtifacts?: boolean;
  readonly releaseInputs?: ReadonlyArray<ReleaseInput>;
  readonly extraArtifacts?: ReadonlyArray<readonly [name: string, content: string]>;
}): IdentityCheckResult {
  const cwd = options?.cwd ?? process.cwd();
  const allowlistEntries =
    options?.allowlistEntries ??
    parseIdentityAllowlist(
      NodeFS.readFileSync(
        NodePath.resolve(cwd, options?.allowlistPath ?? "papilot/identity-allowlist.json"),
        "utf8",
      ),
    );
  const compiledAllowlist = compileAllowlist(allowlistEntries);
  const unallowlistedHits: Array<IdentityHit> = [];
  let allowlistedHitCount = 0;
  const record = (hit: IdentityHit): void => {
    if (tryAllowlistHit(hit, compiledAllowlist)) {
      allowlistedHitCount += 1;
    } else {
      unallowlistedHits.push(hit);
    }
  };

  const candidateFiles = listTrackedCandidateFiles(cwd).filter(isIdentityScanTargetPath);
  for (const file of candidateFiles.toSorted((left, right) => left.localeCompare(right))) {
    const absolutePath = NodePath.join(cwd, file);
    let stat: NodeFS.Stats;
    try {
      stat = NodeFS.lstatSync(absolutePath);
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;
    const bytes = NodeFS.readFileSync(absolutePath);
    if (bytes.includes(0)) continue;
    for (const hit of scanContentForIdentityTokens(file, bytes.toString("utf8"))) record(hit);
  }

  for (const assetHit of checkPublishedBrandAssets(cwd)) unallowlistedHits.push(assetHit);
  for (const securityHit of checkSecurityDocs(cwd)) unallowlistedHits.push(securityHit);

  const extraArtifacts: Array<readonly [string, string]> = [
    ...(options?.includeGeneratedArtifacts === true ? collectGeneratedArtifacts(cwd) : []),
    ...(options?.extraArtifacts ?? []),
  ];
  for (const [artifactName, content] of extraArtifacts) {
    for (const hit of scanReleaseText(normalizeRepoPath(artifactName), content)) record(hit);
  }

  const missingArtifacts: Array<string> = [];
  const releaseEntriesChecked: Array<string> = [];
  const releaseInputs = options?.releaseInputs ?? [];
  const upstreamBrandBlobs =
    releaseInputs.length > 0 ? loadUpstreamBrandAssetBlobs(cwd) : new Map<string, string>();
  for (const input of releaseInputs) {
    const absolute = NodePath.resolve(cwd, input.path);
    if (!NodeFS.existsSync(absolute)) {
      missingArtifacts.push(`${input.label}=${input.path}`);
      continue;
    }
    let entryCount = 0;
    for (const entry of readReleaseEntries(input.label, absolute)) {
      entryCount += 1;
      for (const hit of scanReleaseEntry(entry, upstreamBrandBlobs)) record(hit);
    }
    if (entryCount === 0) missingArtifacts.push(`${input.label}=${input.path} (empty)`);
    releaseEntriesChecked.push(`${input.label}: ${entryCount} file(s)`);
  }

  // Counts are exact: an entry matching fewer hits than it pins is stale. Release-only tokens
  // are skipped because their outputs are not always among the scanned release inputs.
  const releaseOnlyTokens = new Set<string>(RELEASE_TOKEN_RULES.map((rule) => rule.id));
  const staleAllowlistEntries = compiledAllowlist
    .filter(
      (entry) =>
        entry.maxMatches !== undefined &&
        entry.matchedCount < entry.maxMatches &&
        !releaseOnlyTokens.has(entry.token),
    )
    .map(
      (entry) =>
        `${entry.path} [${entry.token}]: pins ${entry.maxMatches}, matched ${entry.matchedCount}`,
    );

  return {
    checkedFiles: candidateFiles.length + extraArtifacts.length,
    builtArtifactsChecked: releaseEntriesChecked,
    missingArtifacts,
    hits: unallowlistedHits,
    allowlistedHitCount,
    staleAllowlistEntries,
  };
}

if (import.meta.main) {
  const usage =
    "Usage: node papilot/scripts/check-identity.ts [--verify-generated] [--release <label>=<path>]...";
  const args = process.argv.slice(2);
  let verifyGenerated = false;
  const releaseInputs: Array<ReleaseInput> = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    const value = args[index + 1];
    if (arg === "--verify-generated") {
      verifyGenerated = true;
    } else if (arg === "--release" && value !== undefined && /^[a-z0-9-]+=./u.test(value)) {
      const separator = value.indexOf("=");
      releaseInputs.push({ label: value.slice(0, separator), path: value.slice(separator + 1) });
      index += 1;
    } else {
      console.error(`Unknown argument: ${arg}. ${usage}`);
      process.exitCode = 2;
      break;
    }
  }

  if (process.exitCode !== 2) {
    try {
      const result = runIdentityCheck({
        includeGeneratedArtifacts: verifyGenerated,
        releaseInputs,
      });
      if (result.missingArtifacts.length > 0) {
        console.error(
          `Identity check failed: ${result.missingArtifacts.length} release input(s) are missing (build and stage them before scanning):`,
        );
        for (const missing of result.missingArtifacts) console.error(`  - ${missing}`);
        process.exitCode = 1;
      }
      if (result.staleAllowlistEntries.length > 0) {
        console.error(
          `Identity check failed: ${result.staleAllowlistEntries.length} allowlist entr(ies) pin more hits than the scan found (lower maxMatches or remove the entry):`,
        );
        for (const stale of result.staleAllowlistEntries) console.error(`  - ${stale}`);
        process.exitCode = 1;
      }
      if (result.hits.length > 0) {
        const byFile = new Map<string, Array<IdentityHit>>();
        for (const hit of result.hits) {
          byFile.set(hit.path, [...(byFile.get(hit.path) ?? []), hit]);
        }
        console.error(
          `Identity check failed: ${result.hits.length} unallowlisted upstream identity hit(s) across ${byFile.size} file(s).`,
        );
        for (const [file, hits] of byFile) {
          const tokens = Array.from(new Set(hits.map((hit) => hit.match))).join(", ");
          console.error(`  - ${file} [${tokens}] (${hits.length})`);
          for (const hit of hits.slice(0, 3)) {
            console.error(`      ${hit.token}: ${hit.snippet}`);
          }
        }
        console.error(
          "Fix the upstream identity leak (usually a papilot/branding/rewrite/table.json entry) or add an exact { path, token, maxMatches, reason } entry to papilot/identity-allowlist.json.",
        );
        process.exitCode = 1;
      } else if (
        result.missingArtifacts.length === 0 &&
        result.staleAllowlistEntries.length === 0
      ) {
        console.log(
          `Identity check passed: 0 unallowlisted hits (${result.checkedFiles} source/generated files, ${result.allowlistedHitCount} allowlisted hit(s)).`,
        );
        for (const line of result.builtArtifactsChecked) console.log(`  release ${line}`);
      }
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
  }
}
