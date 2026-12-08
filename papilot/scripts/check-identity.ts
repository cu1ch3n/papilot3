// @effect-diagnostics nodeBuiltinImport:off globalConsole:off -- Standalone Node CLI identity guard script.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

export type IdentityTokenId =
  | "t3code"
  | "T3Code"
  | "T3 Code"
  | "T3Tools"
  | "pingdotgg"
  | "t3.codes"
  | ".t3-home"
  | "run-t3"
  | "t3-scheme";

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

const VALID_TOKEN_IDS = new Set<string>(IDENTITY_TOKEN_RULES.map((rule) => rule.id));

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

/** Cheap generated/built artifacts checked automatically whenever present on disk. */
export const BUILT_ARTIFACT_PATHS: ReadonlyArray<string> = [
  "apps/server/dist/client/index.html",
  "apps/server/dist/client/manifest.webmanifest",
  "apps/web/dist/index.html",
  "apps/web/dist/manifest.webmanifest",
];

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
}

export interface IdentityHit {
  readonly path: string;
  readonly line: number;
  readonly token: IdentityTokenId;
  readonly match: string;
  readonly snippet: string;
}

export interface IdentityCheckResult {
  readonly checkedFiles: number;
  readonly builtArtifactsChecked: ReadonlyArray<string>;
  readonly hits: ReadonlyArray<IdentityHit>;
  readonly allowlistedHitCount: number;
}

export function normalizeRepoPath(filePath: string): string {
  return filePath.trim().replaceAll("\\", "/").replace(/^\.\//u, "");
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function globToRegExp(pattern: string): RegExp {
  let regex = "^";
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index]!;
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
  regex += "$";
  return new RegExp(regex, "u");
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
    if (path.length === 0) {
      throw new Error(`Invalid identity allowlist entry at index ${index}: missing "path".`);
    }
    if (!VALID_TOKEN_IDS.has(token)) {
      throw new Error(
        `Invalid identity allowlist entry at index ${index}: unknown token "${token}".`,
      );
    }
    if (reason.length === 0) {
      throw new Error(`Invalid identity allowlist entry at index ${index}: missing "reason".`);
    }
    entries.push({ path, token: token as IdentityTokenId, reason });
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
          ? line.replace(/oxlint-plugin-t3code/gu, "").replace(/oxlint-disable[^\n]*/gu, "")
          : line;
      rule.pattern.lastIndex = 0;
      const match = rule.pattern.exec(scanLine);
      if (match !== null) {
        hits.push({
          path: normalizedPath,
          line: index + 1,
          token: rule.id,
          match: match[0],
          snippet: line.trim().slice(0, 140),
        });
      }
    }
  }
  return hits;
}

function compileAllowlist(
  entries: ReadonlyArray<IdentityAllowlistEntry>,
): ReadonlyArray<{ readonly pattern: RegExp; readonly token: IdentityTokenId }> {
  return entries.map((entry) => ({
    pattern: globToRegExp(entry.path),
    token: entry.token,
  }));
}

function isHitAllowlisted(
  hit: IdentityHit,
  compiledAllowlist: ReadonlyArray<{ readonly pattern: RegExp; readonly token: IdentityTokenId }>,
): boolean {
  return compiledAllowlist.some(
    (entry) => entry.token === hit.token && entry.pattern.test(hit.path),
  );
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

export function runIdentityCheck(options?: {
  readonly cwd?: string;
  readonly allowlistPath?: string;
  readonly allowlistEntries?: ReadonlyArray<IdentityAllowlistEntry>;
  readonly includeBuiltArtifacts?: boolean;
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

  const candidateFiles = listTrackedCandidateFiles(cwd).filter(isIdentityScanTargetPath);
  const builtArtifactsChecked: Array<string> = [];
  const filesToScan = new Set<string>(candidateFiles);

  if (options?.includeBuiltArtifacts !== false) {
    for (const artifact of BUILT_ARTIFACT_PATHS) {
      const normalized = normalizeRepoPath(artifact);
      const absolute = NodePath.join(cwd, normalized);
      if (NodeFS.existsSync(absolute)) {
        builtArtifactsChecked.push(normalized);
        filesToScan.add(normalized);
      }
    }
  }

  const unallowlistedHits: Array<IdentityHit> = [];
  let allowlistedHitCount = 0;

  for (const file of Array.from(filesToScan).toSorted((left, right) => left.localeCompare(right))) {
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

    const fileHits = scanContentForIdentityTokens(file, bytes.toString("utf8"));
    for (const hit of fileHits) {
      if (isHitAllowlisted(hit, compiledAllowlist)) {
        allowlistedHitCount += 1;
      } else {
        unallowlistedHits.push(hit);
      }
    }
  }

  return {
    checkedFiles: filesToScan.size,
    builtArtifactsChecked,
    hits: unallowlistedHits,
    allowlistedHitCount,
  };
}

if (import.meta.main) {
  try {
    const result = runIdentityCheck();
    if (result.hits.length > 0) {
      const byFile = new Map<string, Array<IdentityHit>>();
      for (const hit of result.hits) {
        let list = byFile.get(hit.path);
        if (list === undefined) {
          list = [];
          byFile.set(hit.path, list);
        }
        list.push(hit);
      }
      console.error(
        `Identity check failed: ${result.hits.length} unallowlisted upstream identity hit(s) across ${byFile.size} file(s).`,
      );
      for (const [file, hits] of byFile) {
        const tokens = Array.from(new Set(hits.map((hit) => hit.token))).join(", ");
        console.error(`  - ${file} [${tokens}] (${hits.length} line(s))`);
        for (const hit of hits.slice(0, 3)) {
          console.error(`      L${hit.line} (${hit.token}): ${hit.snippet}`);
        }
      }
      console.error(
        "Fix the upstream identity leak or add an explicit { path, token, reason } entry to papilot/identity-allowlist.json.",
      );
      process.exitCode = 1;
    } else {
      console.log(
        `Identity check passed: 0 unallowlisted hits (${result.checkedFiles} candidate files scanned, ${result.allowlistedHitCount} allowlisted hit(s), ${result.builtArtifactsChecked.length} built artifact(s)).`,
      );
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
