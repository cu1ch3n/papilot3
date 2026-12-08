// @effect-diagnostics nodeBuiltinImport:off globalConsole:off -- Standalone Node CLI rebrand codemod.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

// Keep upstream prefixes split so running the codemod on this file (if ever invoked directly)
// cannot corrupt its own source literals.
const UPSTREAM_ENV_PREFIX = ["T3CODE", ""].join("_");
const UPSTREAM_SHORT_ENV_PREFIX = ["T3", ""].join("_");
const UPSTREAM_EXPO_SHORT_ENV_PREFIX = ["EXPO_PUBLIC_T3", ""].join("_");
const PAPILOT_ENV_PREFIX = "PAPILOT_";
const PAPILOT_EXPO_ENV_PREFIX = "EXPO_PUBLIC_PAPILOT_";

/**
 * Internal marker/prefix families that immediately precede `T3CODE_` without a word boundary
 * and must also be renamed (for example `VITE_T3CODE_RELAY_URL`, `__T3CODE_BUILD_CHANNEL__`,
 * `__T3CODE_TELEMETRY_CHANNEL__`, and `__T3CODE_ENV_PATH_START__`).
 * Arbitrary identifier prefixes such as `VENDOR_T3CODE_HOME` are never matched.
 */
export const REBRAND_MARKER_PREFIXES = ["VITE_", "__"] as const;

const TOKEN_BOUNDARY = "(?:(?<![A-Za-z0-9_])|(?<=\\\\[nrt]))";

// Matches:
// 1. Complete env tokens at a non-identifier boundary (`T3CODE_*`, `$T3CODE_*`, `"T3CODE_*"`),
// 2. Explicitly listed internal marker families (`VITE_T3CODE_*`, `__T3CODE_*`) at a non-identifier boundary,
// 3. Env tokens immediately after an escaped newline/tab in a source string literal (`"\nT3CODE_*"`).
const REBRAND_TOKEN_PATTERN = new RegExp(
  `${TOKEN_BOUNDARY}(${REBRAND_MARKER_PREFIXES.map(escapeRegExp).join("|")})?${UPSTREAM_ENV_PREFIX}`,
  "gu",
);

const REBRAND_EXPO_SHORT_ENV_PATTERN = new RegExp(
  `${TOKEN_BOUNDARY}${UPSTREAM_EXPO_SHORT_ENV_PREFIX}`,
  "gu",
);

const CANDIDATE_FIXED_STRINGS: ReadonlyArray<string> = [
  UPSTREAM_ENV_PREFIX,
  UPSTREAM_SHORT_ENV_PREFIX,
  UPSTREAM_EXPO_SHORT_ENV_PREFIX,
];

const SHORT_ENV_TOKEN = `${UPSTREAM_SHORT_ENV_PREFIX}[A-Z0-9_]+`;
const SHORT_ENV_USAGE_PATTERNS: ReadonlyArray<RegExp> = [
  // Direct JS/TS env object access (process.env, NodeProcess.env, import.meta.env, HostProcess.Environment, env/environment variables).
  new RegExp(
    `\\b(?:process|NodeProcess|import\\.meta)\\.env(?:\\?\\.)?\\.(${SHORT_ENV_TOKEN})\\b`,
    "gu",
  ),
  new RegExp(
    `\\b(?:process|NodeProcess|import\\.meta)\\.env\\[\\s*["'](${SHORT_ENV_TOKEN})["']\\s*\\]`,
    "gu",
  ),
  new RegExp(`HostProcess\\.Environment\\s*\\)\\s*(?:\\?\\.)?\\.(${SHORT_ENV_TOKEN})\\b`, "gu"),
  new RegExp(
    `HostProcess\\.Environment\\s*\\)\\s*\\[\\s*["'](${SHORT_ENV_TOKEN})["']\\s*\\]`,
    "gu",
  ),
  new RegExp(
    `\\b(?:env|environment|hostEnv|baseEnv|inheritedEnv|inheritedEnvironment|remoteEnv|metroEnv|childEnv|repoEnv)(?:\\?\\.)?\\.(${SHORT_ENV_TOKEN})\\b`,
    "gu",
  ),
  new RegExp(
    `\\b(?:env|environment|hostEnv|baseEnv|inheritedEnv|inheritedEnvironment|remoteEnv|metroEnv|childEnv|repoEnv)\\[\\s*["'](${SHORT_ENV_TOKEN})["']\\s*\\]`,
    "gu",
  ),
  new RegExp(
    `["'](${SHORT_ENV_TOKEN})["']\\s+in\\s+(?:process\\.env|NodeProcess\\.env|env|environment)\\b`,
    "gu",
  ),
  new RegExp(`\\bvi\\.stubEnv\\(\\s*["'](${SHORT_ENV_TOKEN})["']`, "gu"),
  new RegExp(`\\bConfig\\.\\w+\\(\\s*["'](${SHORT_ENV_TOKEN})["']`, "gu"),
  // Env-name constant declarations like `SERVICE_UNIT_ENV = "T3_BOOT_SERVICE_UNIT"`.
  new RegExp(
    `_ENV(?:_KEY|_NAME|_VAR)?\\s*(?::\\s*[\\w.<>| ]{1,60})?=\\s*["'](${SHORT_ENV_TOKEN})["']`,
    "gu",
  ),
  // Provider/process env entry objects: `{ name: "T3_...", value: ... }`.
  new RegExp(`\\{\\s*name:\\s*["'](${SHORT_ENV_TOKEN})["']\\s*,\\s*value:`, "gu"),
  // PowerShell, systemd, launchd, shell export/unset, Cursor/VS Code `${env:...}`.
  new RegExp(`\\$env:(${SHORT_ENV_TOKEN})\\b`, "gu"),
  new RegExp(`\\bEnvironment=["']?(${SHORT_ENV_TOKEN})=`, "gu"),
  new RegExp(`--setenv=(${SHORT_ENV_TOKEN})=`, "gu"),
  new RegExp(`<key>(${SHORT_ENV_TOKEN})</key>`, "gu"),
  new RegExp(`\\$\\{env:(${SHORT_ENV_TOKEN})\\}`, "gu"),
  new RegExp(`\\bunset\\s+(?:[A-Z0-9_]+\\s+){0,10}(${SHORT_ENV_TOKEN})\\b`, "gu"),
  new RegExp(`\\bexport\\s+(${SHORT_ENV_TOKEN})=`, "gu"),
  // Env-prefix checks such as `name.startsWith("T3_ACP_MCP_")`.
  new RegExp(`\\.startsWith\\(\\s*["'](${UPSTREAM_SHORT_ENV_PREFIX}[A-Z0-9_]+_)["']\\s*\\)`, "gu"),
];

const BATCH_ENV_USAGE_PATTERNS: ReadonlyArray<RegExp> = [
  new RegExp(`%(${SHORT_ENV_TOKEN})%`, "gu"),
  new RegExp(`\\bif\\s+(?:not\\s+)?defined\\s+(${SHORT_ENV_TOKEN})\\b`, "giu"),
];

const BATCH_LOCAL_SET_PATTERN = new RegExp(`\\bset\\s+"?(${SHORT_ENV_TOKEN})=`, "giu");
const INLINE_ENV_BLOCK_PATTERN = /\b(?:env|environment|remoteEnv)\s*:\s*\{/u;
const INLINE_ENV_KEY_PATTERN = new RegExp(`["']?(${SHORT_ENV_TOKEN})["']?\\s*:`, "gu");
const ENV_DESTRUCTURE_PATTERN =
  /\{([^{}]{1,200})\}\s*=\s*(?:process\.env|NodeProcess\.env|env|environment|\(yield\*\s*HostProcess\.Environment\))/gu;
const SHORT_ENV_WORD_PATTERN = new RegExp(`\\b(${SHORT_ENV_TOKEN})\\b`, "gu");
const DECLARATION_PREFIX_PATTERN = /\b(?:const|let|var|function|type|interface|class|enum)\s+$/u;

export interface RebrandExcludeRule {
  readonly pattern: string;
  readonly except?: string;
  readonly reason: string;
}

/**
 * Explicit exclusion list with reasons.
 * All tracked non-binary text files in the repository are scanned by default; any tracked file
 * matching an entry below (unless rescued by `except`) is skipped by the codemod.
 */
export const REBRAND_EXCLUDE_RULES: ReadonlyArray<RebrandExcludeRule> = [
  // Vendored read-only reference repositories (never edit).
  { pattern: ".repos/**", reason: "vendored read-only reference repositories" },
  // Vendored third-party native dependencies (e.g. libghostty-vt headers/libs).
  { pattern: "**/Vendor/**", reason: "vendored third-party native dependencies" },
  // Generated protocol/schema code.
  { pattern: "**/_generated/**", reason: "generated source files" },
  // Generated workspace lockfile.
  { pattern: "pnpm-lock.yaml", reason: "generated workspace lockfile" },
  // Disabled upstream GitHub Actions workflows stay untouched per docs/papilot/development.md so
  // weekly upstream syncs never conflict on unused T3 CI workflows. Papilot workflows, shared
  // actions, and .github/scripts remain in scope.
  {
    pattern: ".github/workflows/*.yml",
    except: ".github/workflows/papilot-*.yml",
    reason: "disabled upstream GitHub Actions workflows kept untouched for clean upstream sync",
  },
  // Tests the embedded bash snippet parsed directly from the excluded upstream release.yml workflow.
  {
    pattern: ".github/scripts/relay-state-output.test.cjs",
    reason: "asserts output of excluded upstream .github/workflows/release.yml",
  },
  // Generated gt-react / gt-i18n translation catalogs are keyed by a hash of the upstream English
  // source text. Env vars, product names, and CLI commands are rewritten at runtime through
  // @t3tools/shared/branding so non-English translations are never orphaned.
  {
    pattern: "apps/*/src/i18n/translations/*.json",
    reason: "hash-keyed upstream i18n catalogs rewritten at runtime by the branding seam",
  },
  // DesktopHomeOwner.ts contains 5 msg(...) source literals mentioning the home env var whose
  // hashes key all 11 upstream desktop translation catalogs; rewritten at runtime via branding.
  {
    pattern: "apps/desktop/src/backend/DesktopHomeOwner.ts",
    reason: "upstream i18n source strings rewritten at runtime to preserve locale hashes",
  },
  // The branding registry defines the upstream default envPrefix used by runtime catalog/message
  // rewriting and tests it against custom Papilot overrides.
  {
    pattern: "packages/shared/src/branding.ts",
    reason: "defines upstream default envPrefix for runtime branding rewrites",
  },
  {
    pattern: "packages/shared/src/branding.test.ts",
    reason: "tests runtime envPrefix branding rewrites",
  },
  // Tooling and Papilot docs that explicitly document or test the upstream-to-Papilot rewrite.
  { pattern: "papilot/scripts/rebrand.ts", reason: "rebrand codemod source" },
  { pattern: "papilot/scripts/rebrand.test.ts", reason: "rebrand codemod unit tests" },
  { pattern: "papilot/scripts/check-identity.ts", reason: "upstream identity scanner source" },
  { pattern: "papilot/scripts/check-identity.test.ts", reason: "upstream identity scanner tests" },
  { pattern: "papilot/identity-allowlist.json", reason: "explicit upstream identity allowlist" },
  { pattern: "papilot/scripts/check-upstream-diff.ts", reason: "codemod-aware diff guard" },
  {
    pattern: "papilot/scripts/check-upstream-diff.test.ts",
    reason: "codemod-aware diff guard unit tests",
  },
  {
    pattern: "papilot/scripts/generate-install-scripts.test.ts",
    reason: "tests upstream default branding output for generated install scripts",
  },
  {
    pattern: "papilot/UPSTREAM_PATCHES.md",
    reason: "upstream patch ledger documenting the codemod",
  },
  { pattern: "docs/papilot/README.md", reason: "fork separation policy documenting the codemod" },
  {
    pattern: "docs/papilot/development.md",
    reason: "development guide documenting the codemod and upstream sync procedure",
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

function normalizeRepoPath(filePath: string): string {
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

const COMPILED_EXCLUDE_RULES = REBRAND_EXCLUDE_RULES.map((rule) => ({
  pattern: globToRegExp(normalizeRepoPath(rule.pattern)),
  except: rule.except === undefined ? undefined : globToRegExp(normalizeRepoPath(rule.except)),
  reason: rule.reason,
}));

export function isRebrandTargetPath(filePath: string): boolean {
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

function hasCandidatePrefix(content: string): boolean {
  return CANDIDATE_FIXED_STRINGS.some((needle) => content.includes(needle));
}

/**
 * Extracts `T3_*` tokens used in environment-variable contexts (e.g. `process.env.T3_*`,
 * `environment.T3_*`, `HostProcess.Environment`, `Config.*`, `*_ENV = "T3_*"`, unit/plist/shell
 * env blocks) while ignoring internal constants such as `const T3_WORKTREE_LAYOUT_VERSION = 1`
 * or local batch/shell variables.
 */
export function extractUsedT3EnvVars(content: string): ReadonlySet<string> {
  if (!content.includes(UPSTREAM_SHORT_ENV_PREFIX)) return new Set();

  const localBatchVars = new Set<string>();
  const discovered = new Set<string>();
  const batchCandidates = new Set<string>();
  let envBlockDepth = 0;

  for (const line of content.split(/\r?\n/u)) {
    const startsEnvBlock = envBlockDepth === 0 && INLINE_ENV_BLOCK_PATTERN.test(line);
    if (startsEnvBlock) {
      envBlockDepth = 1;
    }

    if (line.includes(UPSTREAM_SHORT_ENV_PREFIX) && line.length <= 8192) {
      for (const match of line.matchAll(BATCH_LOCAL_SET_PATTERN)) {
        if (match[1]) localBatchVars.add(match[1].toUpperCase());
      }
      for (const pattern of SHORT_ENV_USAGE_PATTERNS) {
        for (const match of line.matchAll(pattern)) {
          if (match[1]) discovered.add(match[1]);
        }
      }
      for (const pattern of BATCH_ENV_USAGE_PATTERNS) {
        for (const match of line.matchAll(pattern)) {
          if (match[1]) batchCandidates.add(match[1]);
        }
      }
      if (envBlockDepth === 1) {
        for (const match of line.matchAll(INLINE_ENV_KEY_PATTERN)) {
          if (match[1]) discovered.add(match[1]);
        }
      }
      for (const match of line.matchAll(ENV_DESTRUCTURE_PATTERN)) {
        const bindings = match[1] ?? "";
        for (const word of bindings.matchAll(SHORT_ENV_WORD_PATTERN)) {
          if (word[1]) discovered.add(word[1]);
        }
      }
    }

    if (envBlockDepth > 0) {
      const scanFrom = startsEnvBlock
        ? line.indexOf("{", line.search(INLINE_ENV_BLOCK_PATTERN)) + 1
        : 0;
      for (let i = scanFrom; i < line.length; i += 1) {
        const ch = line[i];
        if (ch === "{") envBlockDepth += 1;
        else if (ch === "}") {
          envBlockDepth -= 1;
          if (envBlockDepth === 0) break;
        }
      }
    }
  }

  for (const candidate of batchCandidates) {
    if (!localBatchVars.has(candidate.toUpperCase())) {
      discovered.add(candidate);
    }
  }

  return discovered;
}

function buildShortEnvReplacePattern(envVars: ReadonlySet<string>): RegExp | undefined {
  if (envVars.size === 0) return undefined;
  const sorted = Array.from(envVars).toSorted((left, right) => right.length - left.length);
  const parts = sorted.map((token) =>
    token.endsWith("_") ? escapeRegExp(token) : `${escapeRegExp(token)}(?![A-Za-z0-9_])`,
  );
  return new RegExp(`${TOKEN_BOUNDARY}(${parts.join("|")})`, "giu");
}

function replaceUsedShortEnvVars(
  content: string,
  envVars: ReadonlySet<string>,
): { readonly rewritten: string; readonly replacements: number } {
  const pattern = buildShortEnvReplacePattern(envVars);
  if (pattern === undefined) return { rewritten: content, replacements: 0 };

  let replacements = 0;
  const rewritten = content.replace(pattern, (matched, _group, offset: number, source: string) => {
    const lineStart = source.lastIndexOf("\n", offset) + 1;
    const before = source.slice(lineStart, offset);
    if (DECLARATION_PREFIX_PATTERN.test(before)) {
      return matched;
    }
    // Only rewrite exact uppercase `T3_*` or mixed-case `t3_*` env-name variants of discovered vars.
    const prefix = matched.slice(0, UPSTREAM_SHORT_ENV_PREFIX.length);
    const suffix = matched.slice(UPSTREAM_SHORT_ENV_PREFIX.length);
    if (
      prefix !== UPSTREAM_SHORT_ENV_PREFIX &&
      prefix !== UPSTREAM_SHORT_ENV_PREFIX.toLowerCase()
    ) {
      return matched;
    }
    replacements += 1;
    const nextPrefix =
      prefix === UPSTREAM_SHORT_ENV_PREFIX ? PAPILOT_ENV_PREFIX : PAPILOT_ENV_PREFIX.toLowerCase();
    return `${nextPrefix}${suffix}`;
  });
  return { rewritten, replacements };
}

/**
 * Deterministically and idempotently rewrites complete upstream env tokens (`T3CODE_*`),
 * explicitly listed internal marker families (`VITE_T3CODE_*`, `__T3CODE_*`),
 * `EXPO_PUBLIC_T3_*`, and any `T3_*` token used as an environment variable to `PAPILOT_`.
 */
export function rebrandContent(content: string, extraEnvVars?: ReadonlySet<string>): string {
  if (!hasCandidatePrefix(content)) return content;

  const usedEnvVars = new Set<string>(extractUsedT3EnvVars(content));
  if (extraEnvVars !== undefined) {
    for (const token of extraEnvVars) {
      usedEnvVars.add(token);
    }
  }

  let next = content
    .replace(REBRAND_TOKEN_PATTERN, (_match, prefix = "") => `${prefix}${PAPILOT_ENV_PREFIX}`)
    .replace(REBRAND_EXPO_SHORT_ENV_PATTERN, PAPILOT_EXPO_ENV_PREFIX);

  if (usedEnvVars.size > 0) {
    next = replaceUsedShortEnvVars(next, usedEnvVars).rewritten;
  }

  return next;
}

function countPrefixOccurrences(content: string, extraEnvVars?: ReadonlySet<string>): number {
  let count = 0;
  for (const pattern of [REBRAND_TOKEN_PATTERN, REBRAND_EXPO_SHORT_ENV_PATTERN]) {
    for (const _match of content.matchAll(pattern)) {
      count += 1;
    }
  }
  const usedEnvVars = new Set<string>(extractUsedT3EnvVars(content));
  if (extraEnvVars !== undefined) {
    for (const token of extraEnvVars) {
      usedEnvVars.add(token);
    }
  }
  if (usedEnvVars.size > 0) {
    count += replaceUsedShortEnvVars(content, usedEnvVars).replacements;
  }
  return count;
}

export interface RebrandFileChange {
  readonly path: string;
  readonly replacements: number;
}

export interface RebrandResult {
  readonly checkedFiles: number;
  readonly changedFiles: ReadonlyArray<RebrandFileChange>;
  readonly totalReplacements: number;
}

function listTrackedFiles(cwd: string): ReadonlyArray<string> {
  const result = NodeChildProcess.spawnSync("git", ["ls-files", "-z"], {
    cwd,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.status !== 0) {
    throw new Error(
      `Failed to list tracked files with git ls-files: ${result.stderr?.trim() || "unknown git error"}`,
    );
  }
  return (result.stdout ?? "")
    .split("\0")
    .map(normalizeRepoPath)
    .filter((entry) => entry.length > 0);
}

export function resolveVpBinary(cwd: string): string | undefined {
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Standalone Node CLI script has no Effect runtime.
  const binaryName = process.platform === "win32" ? "vp.cmd" : "vp";
  const candidate = NodePath.join(cwd, "node_modules", ".bin", binaryName);
  return NodeFS.existsSync(candidate) ? candidate : undefined;
}

/**
 * Formats rewritten files with Vite+ so replacing `T3CODE_` with the 1-character-longer
 * `PAPILOT_` prefix never leaves wrapped lines or Markdown tables failing `vp fmt --check`.
 */
function formatRebrandedFiles(cwd: string, files: ReadonlyArray<string>): void {
  if (files.length === 0) return;
  const vpBin = resolveVpBinary(cwd);
  if (vpBin === undefined) return;
  const result = NodeChildProcess.spawnSync(
    vpBin,
    ["fmt", "--write", "--no-error-on-unmatched-pattern", ...files],
    {
      cwd,
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
    },
  );
  if (result.status !== 0) {
    throw new Error(
      `Failed to format rebranded files with vp fmt: ${result.stderr?.trim() || result.stdout?.trim() || "unknown error"}`,
    );
  }
}

function listCandidateFilesWithPrefix(cwd: string): ReadonlyArray<string> {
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
  // Exit code 1 means zero matches across all tracked text files.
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

export function runRebrand(options?: {
  readonly cwd?: string;
  readonly check?: boolean;
  readonly format?: boolean;
}): RebrandResult {
  const cwd = options?.cwd ?? process.cwd();
  const check = options?.check === true;
  const shouldFormat = options?.format !== false;
  const trackedFiles = listTrackedFiles(cwd);
  const checkedFiles = trackedFiles.filter(isRebrandTargetPath).length;
  const candidateFiles = listCandidateFilesWithPrefix(cwd);

  let totalReplacements = 0;
  const changedFiles: Array<RebrandFileChange> = [];
  const loadedCandidates: Array<{
    readonly file: string;
    readonly absolutePath: string;
    readonly current: string;
  }> = [];
  const repoUsedEnvVars = new Set<string>();

  for (const file of candidateFiles) {
    if (!isRebrandTargetPath(file)) continue;
    const absolutePath = NodePath.join(cwd, file);
    let stat: NodeFS.Stats;
    try {
      stat = NodeFS.lstatSync(absolutePath);
    } catch {
      // Sparse checkouts omit excluded trees; deleted working-tree files are skipped cleanly.
      continue;
    }
    if (!stat.isFile()) continue;

    const buffer = NodeFS.readFileSync(absolutePath);
    if (buffer.includes(0)) continue;

    const current = buffer.toString("utf8");
    if (!hasCandidatePrefix(current)) continue;

    loadedCandidates.push({ file, absolutePath, current });
    for (const token of extractUsedT3EnvVars(current)) {
      repoUsedEnvVars.add(token);
    }
  }

  for (const { file, absolutePath, current } of loadedCandidates) {
    const rewritten = rebrandContent(current, repoUsedEnvVars);
    if (rewritten === current) continue;

    const replacements = countPrefixOccurrences(current, repoUsedEnvVars);
    if (!check) {
      NodeFS.writeFileSync(absolutePath, rewritten, "utf8");
    }
    changedFiles.push({ path: file, replacements });
    totalReplacements += replacements;
  }

  changedFiles.sort((left, right) => left.path.localeCompare(right.path));
  if (!check && shouldFormat && changedFiles.length > 0) {
    formatRebrandedFiles(
      cwd,
      changedFiles.map((entry) => entry.path),
    );
  }
  return { checkedFiles, changedFiles, totalReplacements };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const unknownArgs = args.filter((arg) => arg !== "--check");
  if (unknownArgs.length > 0) {
    console.error(`Unknown argument(s): ${unknownArgs.join(", ")}. Usage: pnpm rebrand [--check]`);
    process.exitCode = 2;
  } else {
    const check = args.includes("--check");
    try {
      const result = runRebrand({ check });
      if (check) {
        if (result.changedFiles.length > 0) {
          console.error(
            `Rebrand check failed: ${result.changedFiles.length} tracked file(s) still contain upstream env prefixes (${result.totalReplacements} occurrence(s)). Run \`pnpm rebrand\` to update them:`,
          );
          for (const entry of result.changedFiles) {
            console.error(`  - ${entry.path} (${entry.replacements})`);
          }
          process.exitCode = 1;
        } else {
          console.log(
            `Rebrand check passed: 0 tracked files need rewriting (${result.checkedFiles} files checked).`,
          );
        }
      } else if (result.changedFiles.length === 0) {
        console.log(
          `Rebrand complete: already up to date (${result.checkedFiles} tracked files checked).`,
        );
      } else {
        console.log(
          `Rebrand complete: rewrote ${result.totalReplacements} occurrence(s) across ${result.changedFiles.length} file(s) (${result.checkedFiles} checked).`,
        );
      }
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
  }
}
