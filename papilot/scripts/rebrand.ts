// @effect-diagnostics nodeBuiltinImport:off globalConsole:off -- Standalone Node CLI rebrand codemod.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { BUILD_BRANDED_AREAS, BUILD_BRANDED_AREAS_EXCEPT } from "../branding/rewrite/areas.ts";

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

const UPSTREAM_LOWER_TOKEN = ["t3", "code"].join("");
const UPSTREAM_PASCAL_TOKEN = ["T3", "Code"].join("");
const UPSTREAM_DISPLAY_TOKEN = ["T3", "Code"].join(" ");
const UPSTREAM_ORG_TOKEN = ["T3", "Tools"].join("");
const UPSTREAM_GH_ORG = ["ping", "dotgg"].join("");
const UPSTREAM_DOMAIN = ["t3", "codes"].join(".");

const UPSTREAM_HOME_DOT = [".", "t3"].join("");
const UPSTREAM_RUN_SCRIPT = ["run", "t3"].join("-");
const UPSTREAM_SCHEME_T3 = ["t3", "://"].join("");
const UPSTREAM_SCHEME_T3_DEV = ["t3", "-dev://"].join("");
const UPSTREAM_SCHEME_T3_NITRO = ["t3", "nitro://"].join("");
const UPSTREAM_SCHEME_T3_NITRO_DEV = ["t3", "nitro-dev://"].join("");

const CANDIDATE_FIXED_STRINGS: ReadonlyArray<string> = [
  UPSTREAM_ENV_PREFIX,
  UPSTREAM_SHORT_ENV_PREFIX,
  UPSTREAM_EXPO_SHORT_ENV_PREFIX,
  UPSTREAM_LOWER_TOKEN,
  UPSTREAM_PASCAL_TOKEN,
  UPSTREAM_DISPLAY_TOKEN,
  UPSTREAM_ORG_TOKEN,
  UPSTREAM_GH_ORG,
  UPSTREAM_DOMAIN,
  UPSTREAM_HOME_DOT,
  UPSTREAM_RUN_SCRIPT,
  UPSTREAM_SCHEME_T3,
  UPSTREAM_SCHEME_T3_DEV,
  UPSTREAM_SCHEME_T3_NITRO,
];

const SHORT_ENV_TOKEN = `${UPSTREAM_SHORT_ENV_PREFIX}[A-Z0-9_]+`;
const ENV_OBJECT_NAMES =
  "(?:env|environment|hostEnv|baseEnv|inheritedEnv|inheritedEnvironment|remoteEnv|metroEnv|childEnv|repoEnv)";
const ENV_ACCESS_ROOT = `(?:\\b(?:process|NodeProcess|import\\.meta)\\.env|\\b${ENV_OBJECT_NAMES}|HostProcess\\.Environment\\s*\\))`;

const SHORT_ENV_USAGE_PATTERNS: ReadonlyArray<RegExp> = [
  // Direct JS/TS env object access (including optional chaining `?.`).
  new RegExp(`${ENV_ACCESS_ROOT}\\??\\.(${SHORT_ENV_TOKEN})\\b`, "gu"),
  new RegExp(`${ENV_ACCESS_ROOT}(?:\\?\\.)?\\[\\s*["'](${SHORT_ENV_TOKEN})["']\\s*\\]`, "gu"),
  new RegExp(
    `["'](${SHORT_ENV_TOKEN})["']\\s+in\\s+(?:process\\.env|NodeProcess\\.env|${ENV_OBJECT_NAMES})\\b`,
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
  // PowerShell, systemd, shell export/unset, Cursor/VS Code `${env:...}`.
  new RegExp(`\\$env:(${SHORT_ENV_TOKEN})\\b`, "gu"),
  new RegExp(`\\bEnvironment=["']?(${SHORT_ENV_TOKEN})=`, "gu"),
  new RegExp(`--setenv=(${SHORT_ENV_TOKEN})=`, "gu"),
  new RegExp(`\\$\\{env:(${SHORT_ENV_TOKEN})\\}`, "gu"),
  new RegExp(`\\bunset\\s+(?:[A-Z0-9_]+\\s+){0,10}(${SHORT_ENV_TOKEN})\\b`, "gu"),
  new RegExp(`\\bexport\\s+(${SHORT_ENV_TOKEN})=`, "gu"),
  // Windows .NET [Environment]::Get/SetEnvironmentVariable and reg.exe Environment queries.
  new RegExp(
    `\\[(?:System\\.)?Environment\\]::(?:Get|Set)EnvironmentVariable\\(\\s*["'](${SHORT_ENV_TOKEN})["']`,
    "giu",
  ),
  new RegExp(
    `\\breg(?:\\.exe)?\\s+(?:query|add|delete)\\s+[^\\r\\n]{1,240}\\\\Environment\\b[^\\r\\n]{0,120}/v\\s+["']?(${SHORT_ENV_TOKEN})["']?`,
    "giu",
  ),
  // Env-prefix checks such as `name.startsWith("T3_ACP_MCP_")`.
  new RegExp(`\\.startsWith\\(\\s*["'](${UPSTREAM_SHORT_ENV_PREFIX}[A-Z0-9_]+_)["']\\s*\\)`, "gu"),
];

const REGISTRY_ENV_KEY_BINDING_PATTERN =
  /(?:\$|(?:\b(?:const|let|var)\s+))([A-Za-z_][A-Za-z0-9_]*)\s*=\s*[^\r\n]{0,240}OpenSubKey\(\s*["'](?:[^"'\r\n]*[\\/])?Environment["']/giu;
const REGISTRY_DIRECT_ENV_VALUE_PATTERNS: ReadonlyArray<RegExp> = [
  new RegExp(
    `OpenSubKey\\(\\s*["'](?:[^"'\\r\\n]*[\\\\/])?Environment["'][^\\r\\n]{0,80}\\)(?:\\?\\.)?\\.(?:Get|Set|Delete)Value\\(\\s*["'](${SHORT_ENV_TOKEN})["']`,
    "giu",
  ),
  new RegExp(
    `\\b(?:Get|Set|Remove)-ItemProperty(?:Value)?[^\\r\\n]{0,200}(?:[\\\\/]|\\b)Environment\\b[^\\r\\n]{0,200}-Name\\s+["']?(${SHORT_ENV_TOKEN})["']?`,
    "giu",
  ),
  new RegExp(
    `\\bGet-ItemProperty[^\\r\\n]{0,200}(?:[\\\\/]|\\b)Environment\\b[^\\r\\n]{0,80}\\)\\??\\.(${SHORT_ENV_TOKEN})\\b`,
    "giu",
  ),
];
const REGISTRY_RECEIVER_VALUE_CALL_PATTERN = new RegExp(
  `(?:\\$|\\b)([A-Za-z_][A-Za-z0-9_]*)\\s*\\.\\s*(?:Get|Set|Delete)Value\\(\\s*["'](${SHORT_ENV_TOKEN})["']`,
  "giu",
);
const REGISTRY_NON_ENV_VALUE_PREFIX_PATTERN =
  /(?:\$|\b)([A-Za-z_][A-Za-z0-9_]*)\s*\.\s*(?:Get|Set|Delete)Value\(\s*["']$/iu;

function scanRegistryEnvKeyVars(content: string): ReadonlySet<string> {
  const vars = new Set<string>();
  for (const match of content.matchAll(REGISTRY_ENV_KEY_BINDING_PATTERN)) {
    if (match[1]) vars.add(match[1].toLowerCase());
  }
  return vars;
}

const CONST_STRING_BINDING_PATTERN = new RegExp(
  `\\bconst\\s+([A-Za-z_$][A-Za-z0-9_$]*)\\s*(?::\\s*[\\w.<>| ]{1,60})?=\\s*["'](${SHORT_ENV_TOKEN})["']`,
  "gu",
);
const COMPUTED_ENV_INDEX_PATTERN = new RegExp(
  `${ENV_ACCESS_ROOT}(?:\\?\\.)?\\[\\s*([A-Za-z_$][A-Za-z0-9_$]*)\\s*\\]`,
  "gu",
);
const COMPUTED_ENV_IN_PATTERN = new RegExp(
  `\\b([A-Za-z_$][A-Za-z0-9_$]*)\\s+in\\s+(?:process\\.env|NodeProcess\\.env|${ENV_OBJECT_NAMES})\\b`,
  "gu",
);

const SHELL_ENV_EXPANSION_PATTERNS: ReadonlyArray<RegExp> = [
  // `${T3_X}`, `${T3_X:-default}`, `${T3_X:=default}`, `${T3_X:+alt}`, `${T3_X:?err}`, etc.
  new RegExp(`\\$\\{(${SHORT_ENV_TOKEN})(?:(?:[:?+=-]|##?|%%?|\\/)[^}\\r\\n]*)?\\}`, "gu"),
  // `$T3_X` (not preceded by `\` or `$` or identifier char).
  new RegExp(`(?<![A-Za-z0-9_\\\\$])\\$(${SHORT_ENV_TOKEN})(?![A-Za-z0-9_])`, "gu"),
];
const SHELL_LOCAL_ASSIGN_PATTERN = new RegExp(
  `(?:(?:^|["'\`;\\s])(?:local\\s+)?(${SHORT_ENV_TOKEN})=|\\bfor\\s+(${SHORT_ENV_TOKEN})\\s+in\\b|\\bset\\(\\s*(${SHORT_ENV_TOKEN})\\b|\\b(?:const|let|var)\\s+(${SHORT_ENV_TOKEN})\\b)`,
  "gu",
);

const BATCH_ENV_USAGE_PATTERNS: ReadonlyArray<RegExp> = [
  new RegExp(`%(${SHORT_ENV_TOKEN})%`, "gu"),
  new RegExp(`\\bif\\s+(?:not\\s+)?defined\\s+(${SHORT_ENV_TOKEN})\\b`, "giu"),
];
const BATCH_LOCAL_SET_PATTERN = new RegExp(`\\bset\\s+"?(${SHORT_ENV_TOKEN})=`, "giu");

const INLINE_ENV_BLOCK_PATTERN = /\b(?:env|environment|remoteEnv)\s*:\s*\{/u;
const INLINE_ENV_KEY_PATTERN = new RegExp(`["']?(${SHORT_ENV_TOKEN})["']?\\s*:`, "gu");

const MULTILINE_ENV_DESTRUCTURE_PATTERN = new RegExp(
  `\\{([^{}]{1,2000})\\}\\s*=\\s*(?:(?:await\\s+)?(?:process|NodeProcess|import\\.meta)\\.env\\b|${ENV_OBJECT_NAMES}\\b|\\(\\s*yield\\*\\s*HostProcess\\.Environment\\s*\\))`,
  "gu",
);

const ENV_MEMBER_PREFIX_PATTERN = new RegExp(`${ENV_ACCESS_ROOT}\\??\\.$`, "u");
const SHELL_OR_CLI_PREFIX_PATTERN =
  /(?:\$\{(?:env:)?|\$env:|(?<![A-Za-z0-9_\\$])\$|\bEnvironment=["']?|--setenv=|\bexport\s+|\bunset\s+(?:[A-Z0-9_]+\s+){0,10}|\bif\s+(?:not\s+)?defined\s+|\/v\s+["']?|-Name\s+["']?)$/iu;

const PLIST_TAG_PATTERN = /<key>([^<\r\n]{1,128})<\/key>|<dict\b[^>]*>|<\/dict>/gu;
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
  // Dependency patches stay upstream bytes so the lockfile's patch hashes match (D1).
  { pattern: "patches/**", reason: "dependency patches pinned by sha256 in pnpm-lock.yaml" },
  // Restored to main's bytes: papilot/branding/rewrite brands these areas' build output instead.
  ...BUILD_BRANDED_AREAS.map((pattern) => ({
    pattern,
    except: BUILD_BRANDED_AREAS_EXCEPT,
    reason: "upstream source branded at build time by papilot/branding/rewrite",
  })),
  {
    pattern: "papilot/branding/rewrite/**",
    reason: "build-time brand table and vocabulary naming the upstream tokens they replace",
  },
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
  // Generated gt-react / gt-i18n translation catalogs are synced via `gt generate` + locale key remap.
  {
    pattern: "apps/*/src/i18n/translations/*.json",
    reason: "hash-keyed i18n catalogs synchronized via gt generate",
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
    pattern: "papilot/scripts/identity-inventory.ts",
    reason: "identity inventory spelling the upstream vocabulary it measures",
  },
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
  {
    pattern: "docs/papilot/rebrand-design.md",
    reason: "rebrand design quoting upstream identifiers it inventories",
  },
  {
    pattern: "docs/papilot/rebrand-inventory.md",
    reason: "generated identity inventory quoting upstream identifiers",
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

interface TextRange {
  readonly start: number;
  readonly end: number;
}

interface PlistKeySpan extends TextRange {
  readonly name: string;
  readonly isEnvVar: boolean;
}

function scanPlistKeySpans(content: string): ReadonlyArray<PlistKeySpan> {
  if (!content.includes("<key>")) return [];
  const spans: Array<PlistKeySpan> = [];
  let pendingEnvDict = false;
  let envDictDepth = 0;

  for (const match of content.matchAll(PLIST_TAG_PATTERN)) {
    const token = match[0];
    const index = match.index ?? 0;
    if (token.startsWith("<key>")) {
      const name = match[1] ?? "";
      const nameStart = index + "<key>".length;
      const nameEnd = nameStart + name.length;
      const isEnvVar = envDictDepth === 1;
      spans.push({ start: nameStart, end: nameEnd, name, isEnvVar });
      pendingEnvDict = envDictDepth === 0 && name === "EnvironmentVariables";
    } else if (token.startsWith("<dict")) {
      if (pendingEnvDict) {
        envDictDepth = 1;
        pendingEnvDict = false;
      } else if (envDictDepth > 0) {
        envDictDepth += 1;
      }
    } else if (token === "</dict>") {
      if (envDictDepth > 0) {
        envDictDepth -= 1;
      }
      pendingEnvDict = false;
    }
  }
  return spans;
}

/**
 * Splits a destructuring block's top-level comma-separated items while respecting
 * nested parentheses, brackets, braces, and string quotes.
 */
function splitDestructureItems(body: string): ReadonlyArray<{
  readonly text: string;
  readonly start: number;
}> {
  const items: Array<{ text: string; start: number }> = [];
  let start = 0;
  let depthParen = 0;
  let depthBracket = 0;
  let depthBrace = 0;
  let quote: string | null = null;

  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i]!;
    if (quote !== null) {
      if (ch === "\\" && i + 1 < body.length) {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
    } else if (ch === "(") {
      depthParen += 1;
    } else if (ch === ")") {
      depthParen = Math.max(0, depthParen - 1);
    } else if (ch === "[") {
      depthBracket += 1;
    } else if (ch === "]") {
      depthBracket = Math.max(0, depthBracket - 1);
    } else if (ch === "{") {
      depthBrace += 1;
    } else if (ch === "}") {
      depthBrace = Math.max(0, depthBrace - 1);
    } else if (ch === "," && depthParen === 0 && depthBracket === 0 && depthBrace === 0) {
      items.push({ text: body.slice(start, i), start });
      start = i + 1;
    }
  }
  items.push({ text: body.slice(start), start });
  return items;
}

const DESTRUCTURE_SHORTHAND_PATTERN = new RegExp(
  `^([\\s]*(?://[^\\n]*\\n[\\s]*|/\\*[\\s\\S]*?\\*/[\\s]*)*)(${SHORT_ENV_TOKEN})([\\s]*(?:=[\\s\\S]*)?)$`,
  "u",
);
const DESTRUCTURE_ALIASED_PATTERN = new RegExp(
  `^([\\s]*(?://[^\\n]*\\n[\\s]*|/\\*[\\s\\S]*?\\*/[\\s]*)*)(${SHORT_ENV_TOKEN})([\\s]*:[\\s\\S]*)$`,
  "u",
);
const DESTRUCTURE_QUOTED_PATTERN = new RegExp(
  `^([\\s]*(?://[^\\n]*\\n[\\s]*|/\\*[\\s\\S]*?\\*/[\\s]*)*)(["'])(${SHORT_ENV_TOKEN})\\2([\\s]*:[\\s\\S]*)$`,
  "u",
);

function parseDestructureBinding(
  itemText: string,
):
  | { readonly envVar: string; readonly rewrite: (toPapilot: (token: string) => string) => string }
  | undefined {
  const quoted = DESTRUCTURE_QUOTED_PATTERN.exec(itemText);
  if (quoted?.[3]) {
    return {
      envVar: quoted[3],
      rewrite: (toPapilot) =>
        `${quoted[1]}${quoted[2]}${toPapilot(quoted[3]!)}${quoted[2]}${quoted[4]}`,
    };
  }
  const aliased = DESTRUCTURE_ALIASED_PATTERN.exec(itemText);
  if (aliased?.[2]) {
    return {
      envVar: aliased[2],
      rewrite: (toPapilot) => `${aliased[1]}${toPapilot(aliased[2]!)}${aliased[3]}`,
    };
  }
  const shorthand = DESTRUCTURE_SHORTHAND_PATTERN.exec(itemText);
  if (shorthand?.[2]) {
    return {
      envVar: shorthand[2],
      rewrite: (toPapilot) =>
        `${shorthand[1]}${toPapilot(shorthand[2]!)}: ${shorthand[2]}${shorthand[3]}`,
    };
  }
  return undefined;
}

function scanLocalVars(content: string): {
  readonly localBatchVars: ReadonlySet<string>;
  readonly localShellVars: ReadonlySet<string>;
} {
  const localBatchVars = new Set<string>();
  const localShellVars = new Set<string>();
  for (const line of content.split(/\r?\n/u)) {
    if (!line.includes(UPSTREAM_SHORT_ENV_PREFIX) || line.length > 8192) continue;
    for (const match of line.matchAll(BATCH_LOCAL_SET_PATTERN)) {
      if (match[1]) localBatchVars.add(match[1].toUpperCase());
    }
    for (const match of line.matchAll(SHELL_LOCAL_ASSIGN_PATTERN)) {
      const token = match[1] ?? match[2] ?? match[3] ?? match[4];
      if (!token) continue;
      const beforeMatch = line.slice(0, match.index ?? 0);
      if (match[1] && /\bexport\s+$/u.test(beforeMatch)) continue;
      localShellVars.add(token);
    }
  }
  return { localBatchVars, localShellVars };
}

/**
 * Extracts `T3_*` tokens used in environment-variable contexts while ignoring
 * internal constants, unrelated plist keys, and local batch/shell variables.
 */
export function extractUsedT3EnvVars(content: string): ReadonlySet<string> {
  if (!content.includes(UPSTREAM_SHORT_ENV_PREFIX)) return new Set();

  const { localBatchVars, localShellVars } = scanLocalVars(content);
  const discovered = new Set<string>();
  const batchCandidates = new Set<string>();
  const shellCandidates = new Set<string>();
  const registryEnvKeyVars = scanRegistryEnvKeyVars(content);

  // 1. Plist keys strictly inside `<key>EnvironmentVariables</key><dict>...</dict>`.
  const shortEnvExact = new RegExp(`^${SHORT_ENV_TOKEN}$`, "u");
  for (const span of scanPlistKeySpans(content)) {
    if (span.isEnvVar && shortEnvExact.test(span.name)) {
      discovered.add(span.name);
    }
  }

  // 2. Single-line and multi-line destructuring from env objects.
  for (const match of content.matchAll(MULTILINE_ENV_DESTRUCTURE_PATTERN)) {
    const body = match[1] ?? "";
    for (const item of splitDestructureItems(body)) {
      const parsed = parseDestructureBinding(item.text);
      if (parsed) discovered.add(parsed.envVar);
    }
  }

  // 3. Computed key lookup through a `const` binding (`const K = "T3_X"; process.env[K]`).
  const constStringBindings = new Map<string, string>();
  for (const match of content.matchAll(CONST_STRING_BINDING_PATTERN)) {
    if (match[1] && match[2]) {
      constStringBindings.set(match[1], match[2]);
    }
  }
  if (constStringBindings.size > 0) {
    for (const pattern of [COMPUTED_ENV_INDEX_PATTERN, COMPUTED_ENV_IN_PATTERN]) {
      for (const match of content.matchAll(pattern)) {
        const bound = match[1] ? constStringBindings.get(match[1]) : undefined;
        if (bound) discovered.add(bound);
      }
    }
  }

  // 4. Line-by-line scan for direct accesses, inline env blocks, shell/batch/registry reads.
  const { templateExprRanges } = scanQuotedTextRanges(content);
  let envBlockDepth = 0;
  let lineOffset = 0;
  for (const line of content.split(/\n/u)) {
    const cleanLine = line.endsWith("\r") ? line.slice(0, -1) : line;
    const startsEnvBlock = envBlockDepth === 0 && INLINE_ENV_BLOCK_PATTERN.test(cleanLine);
    if (startsEnvBlock) {
      envBlockDepth = 1;
    }

    if (cleanLine.includes(UPSTREAM_SHORT_ENV_PREFIX) && cleanLine.length <= 8192) {
      for (const pattern of SHORT_ENV_USAGE_PATTERNS) {
        for (const match of cleanLine.matchAll(pattern)) {
          if (match[1]) discovered.add(match[1]);
        }
      }
      for (const pattern of REGISTRY_DIRECT_ENV_VALUE_PATTERNS) {
        for (const match of cleanLine.matchAll(pattern)) {
          if (match[1]) discovered.add(match[1]);
        }
      }
      if (registryEnvKeyVars.size > 0) {
        for (const match of cleanLine.matchAll(REGISTRY_RECEIVER_VALUE_CALL_PATTERN)) {
          const receiver = match[1]?.toLowerCase();
          if (receiver && registryEnvKeyVars.has(receiver) && match[2]) {
            discovered.add(match[2]);
          }
        }
      }
      for (const pattern of SHELL_ENV_EXPANSION_PATTERNS) {
        for (const match of cleanLine.matchAll(pattern)) {
          if (!match[1]) continue;
          const absStart = lineOffset + (match.index ?? 0) + match[0].indexOf(match[1]);
          const absEnd = absStart + match[1].length;
          if (isInsideRange(absStart, absEnd, templateExprRanges)) continue;
          shellCandidates.add(match[1]);
        }
      }
      for (const pattern of BATCH_ENV_USAGE_PATTERNS) {
        for (const match of cleanLine.matchAll(pattern)) {
          if (match[1]) batchCandidates.add(match[1]);
        }
      }
      if (envBlockDepth === 1) {
        for (const match of cleanLine.matchAll(INLINE_ENV_KEY_PATTERN)) {
          if (match[1]) discovered.add(match[1]);
        }
      }
    }

    if (envBlockDepth > 0) {
      const scanFrom = startsEnvBlock
        ? cleanLine.indexOf("{", cleanLine.search(INLINE_ENV_BLOCK_PATTERN)) + 1
        : 0;
      for (let i = scanFrom; i < cleanLine.length; i += 1) {
        const ch = cleanLine[i];
        if (ch === "{") envBlockDepth += 1;
        else if (ch === "}") {
          envBlockDepth -= 1;
          if (envBlockDepth === 0) break;
        }
      }
    }
    lineOffset += line.length + 1;
  }

  for (const candidate of batchCandidates) {
    if (!localBatchVars.has(candidate.toUpperCase())) {
      discovered.add(candidate);
    }
  }
  for (const candidate of shellCandidates) {
    if (!localShellVars.has(candidate)) {
      discovered.add(candidate);
    }
  }

  return discovered;
}

/**
 * Computes character ranges inside quoted string literals (`"..."`, `'...'`) and template literal
 * text segments, plus JS template-interpolation expression ranges (`${...}`), in linear time.
 */
function scanQuotedTextRanges(content: string): {
  readonly quotedRanges: ReadonlyArray<TextRange>;
  readonly templateExprRanges: ReadonlyArray<TextRange>;
} {
  const ranges: Array<TextRange> = [];
  const templateExprRanges: Array<TextRange> = [];
  type Frame = { readonly kind: "template"; readonly exprStart: number; braceDepth: number };
  const templateStack: Array<Frame> = [];

  let i = 0;
  while (i < content.length) {
    const ch = content[i]!;
    const next = content[i + 1];

    // Skip single-line comments so apostrophes in comments don't open strings.
    if (ch === "/" && next === "/") {
      const nl = content.indexOf("\n", i + 2);
      i = nl === -1 ? content.length : nl + 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      const end = content.indexOf("*/", i + 2);
      i = end === -1 ? content.length : end + 2;
      continue;
    }

    if (ch === '"' || ch === "'") {
      const quote = ch;
      const start = i + 1;
      i += 1;
      while (i < content.length) {
        const cur = content[i]!;
        if (cur === "\\" && i + 1 < content.length) {
          i += 2;
          continue;
        }
        if (cur === quote || cur === "\n") {
          break;
        }
        i += 1;
      }
      if (i < content.length && content[i] === quote) {
        ranges.push({ start, end: i });
        i += 1;
      }
      continue;
    }

    if (ch === "`") {
      const start = i + 1;
      i += 1;
      while (i < content.length) {
        const cur = content[i]!;
        if (cur === "\\" && i + 1 < content.length) {
          i += 2;
          continue;
        }
        if (cur === "`") {
          ranges.push({ start, end: i });
          i += 1;
          break;
        }
        if (cur === "$" && content[i + 1] === "{") {
          ranges.push({ start, end: i });
          templateStack.push({ kind: "template", exprStart: i + 2, braceDepth: 1 });
          i += 2;
          break;
        }
        i += 1;
      }
      continue;
    }

    if (templateStack.length > 0) {
      const top = templateStack[templateStack.length - 1]!;
      if (ch === "{") {
        top.braceDepth += 1;
        i += 1;
        continue;
      }
      if (ch === "}") {
        top.braceDepth -= 1;
        if (top.braceDepth === 0) {
          templateExprRanges.push({ start: top.exprStart, end: i });
          templateStack.pop();
          const start = i + 1;
          i += 1;
          while (i < content.length) {
            const cur = content[i]!;
            if (cur === "\\" && i + 1 < content.length) {
              i += 2;
              continue;
            }
            if (cur === "`") {
              ranges.push({ start, end: i });
              i += 1;
              break;
            }
            if (cur === "$" && content[i + 1] === "{") {
              ranges.push({ start, end: i });
              templateStack.push({ kind: "template", exprStart: i + 2, braceDepth: 1 });
              i += 2;
              break;
            }
            i += 1;
          }
          continue;
        }
      }
    }

    i += 1;
  }

  return { quotedRanges: ranges, templateExprRanges };
}

function scanInlineEnvBlockRanges(content: string): ReadonlyArray<TextRange> {
  const ranges: Array<TextRange> = [];
  const pattern = /\b(?:env|environment|remoteEnv)\s*:\s*\{/gu;
  for (const match of content.matchAll(pattern)) {
    const openBrace = (match.index ?? 0) + match[0].length - 1;
    let depth = 1;
    let i = openBrace + 1;
    while (i < content.length && depth > 0) {
      const ch = content[i]!;
      if (ch === "{") depth += 1;
      else if (ch === "}") depth -= 1;
      i += 1;
    }
    ranges.push({ start: openBrace + 1, end: Math.max(openBrace + 1, i - 1) });
  }
  return ranges;
}

function isInsideRange(offset: number, end: number, ranges: ReadonlyArray<TextRange>): boolean {
  for (const range of ranges) {
    if (offset >= range.start && end <= range.end) return true;
  }
  return false;
}

function toPapilotShortEnv(matched: string): string | undefined {
  const prefix = matched.slice(0, UPSTREAM_SHORT_ENV_PREFIX.length);
  const suffix = matched.slice(UPSTREAM_SHORT_ENV_PREFIX.length);
  if (prefix !== UPSTREAM_SHORT_ENV_PREFIX && prefix !== UPSTREAM_SHORT_ENV_PREFIX.toLowerCase()) {
    return undefined;
  }
  const nextPrefix =
    prefix === UPSTREAM_SHORT_ENV_PREFIX ? PAPILOT_ENV_PREFIX : PAPILOT_ENV_PREFIX.toLowerCase();
  return `${nextPrefix}${suffix}`;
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

  // Phase 1: Rewrite single-line and multi-line env destructuring so shorthand bindings
  // become `PAPILOT_X: T3_X` and never leave local identifier references undefined.
  const rewrittenDestructureRanges: Array<TextRange> = [];
  let output = "";
  let lastIndex = 0;
  for (const match of content.matchAll(MULTILINE_ENV_DESTRUCTURE_PATTERN)) {
    const fullMatch = match[0];
    const body = match[1] ?? "";
    const matchStart = match.index ?? 0;
    const items = splitDestructureItems(body);
    let blockChanged = false;
    const nextItems = items.map((item) => {
      const parsed = parseDestructureBinding(item.text);
      if (!parsed || !envVars.has(parsed.envVar)) return item.text;
      const renamed = toPapilotShortEnv(parsed.envVar);
      if (!renamed) return item.text;
      blockChanged = true;
      replacements += 1;
      return parsed.rewrite(() => renamed);
    });
    if (!blockChanged) continue;
    output += content.slice(lastIndex, matchStart);
    const updatedBlock = `{${nextItems.join(",")}}${fullMatch.slice(body.length + 2)}`;
    const rangeStart = output.length;
    output += updatedBlock;
    rewrittenDestructureRanges.push({ start: rangeStart, end: output.length });
    lastIndex = matchStart + fullMatch.length;
  }
  const afterDestructure = lastIndex === 0 ? content : output + content.slice(lastIndex);

  // Phase 2: Context-aware rewrite for remaining env sites (never bare JS/TS identifiers,
  // and never plist `<key>` entries outside `<key>EnvironmentVariables</key><dict>`).
  const plistSpans = scanPlistKeySpans(afterDestructure);
  const { quotedRanges, templateExprRanges } = scanQuotedTextRanges(afterDestructure);
  const inlineEnvRanges = scanInlineEnvBlockRanges(afterDestructure);
  const { localBatchVars, localShellVars } = scanLocalVars(afterDestructure);
  const registryEnvKeyVars = scanRegistryEnvKeyVars(afterDestructure);

  const rewritten = afterDestructure.replace(
    pattern,
    (matched, _group, offset: number, source: string) => {
      const end = offset + matched.length;
      if (isInsideRange(offset, end, rewrittenDestructureRanges)) {
        return matched;
      }

      // If this token sits inside any plist `<key>...</key>`, rewrite ONLY when inside
      // `<key>EnvironmentVariables</key><dict>...</dict>`.
      for (const span of plistSpans) {
        if (offset >= span.start && end <= span.end) {
          if (!span.isEnvVar) return matched;
          const renamed = toPapilotShortEnv(matched);
          if (!renamed) return matched;
          replacements += 1;
          return renamed;
        }
      }

      const lineStart = source.lastIndexOf("\n", offset) + 1;
      const lineEndIdx = source.indexOf("\n", end);
      const lineEnd = lineEndIdx === -1 ? source.length : lineEndIdx;
      const before = source.slice(lineStart, offset);
      const after = source.slice(end, lineEnd);

      if (DECLARATION_PREFIX_PATTERN.test(before)) {
        return matched;
      }

      const renamed = toPapilotShortEnv(matched);
      if (!renamed) return matched;

      // 1. Direct env member access (`process.env.T3_X`, `process.env?.T3_X`, `env?.T3_X`, etc.).
      if (ENV_MEMBER_PREFIX_PATTERN.test(before)) {
        replacements += 1;
        return renamed;
      }

      // 2. Inside quoted strings or template literal text (not `${...}` expressions).
      if (isInsideRange(offset, end, quotedRanges)) {
        // Respect shell-local variables inside template literals (`T3_LOCAL=1; echo "$T3_LOCAL"`).
        if (
          /(?:\$\{|\$)$/u.test(before) &&
          !before.endsWith("$env:") &&
          localShellVars.has(matched)
        ) {
          return matched;
        }
        // Never rewrite GetValue/SetValue/DeleteValue on a registry key variable not bound to Environment.
        const registryCall = REGISTRY_NON_ENV_VALUE_PREFIX_PATTERN.exec(before);
        if (registryCall?.[1] && !registryEnvKeyVars.has(registryCall[1].toLowerCase())) {
          return matched;
        }
        replacements += 1;
        return renamed;
      }

      // 3. Inline `env: { T3_X: ... }` / `env: { T3_X }` object literal keys, plus standalone
      // single-line or multi-line env record keys (`{ T3_X: value }`, `, T3_X: value`).
      if (isInsideRange(offset, end, inlineEnvRanges)) {
        if (/^\s*:/u.test(after)) {
          replacements += 1;
          return renamed;
        }
        if (/^\s*(?:,|\}|$)/u.test(after) && /(?:^|[{,])\s*$/u.test(before)) {
          replacements += 1;
          return `${renamed}: ${matched}`;
        }
      }
      if (
        /(?:^|[{,])\s*$/u.test(before) &&
        /^\s*:(?!\s*(?:for|while|do|switch|if)\b)/u.test(after)
      ) {
        replacements += 1;
        return renamed;
      }

      // 4. Batch `%T3_X%` (skip batch-local `set T3_X=`).
      if (before.endsWith("%") && after.startsWith("%")) {
        if (localBatchVars.has(matched.toUpperCase())) return matched;
        replacements += 1;
        return renamed;
      }

      // 5. Shell / PowerShell / systemd / Windows reg / CLI env contexts.
      // Never treat a JS template literal `${T3_VAR}` expression as a shell `${T3_VAR}` expansion.
      if (
        !isInsideRange(offset, end, templateExprRanges) &&
        SHELL_OR_CLI_PREFIX_PATTERN.test(before)
      ) {
        if (
          /(?:\$\{|\$)$/u.test(before) &&
          !before.endsWith("$env:") &&
          localShellVars.has(matched)
        ) {
          return matched;
        }
        if (
          /\bif\s+(?:not\s+)?defined\s+$/iu.test(before) &&
          localBatchVars.has(matched.toUpperCase())
        ) {
          return matched;
        }
        replacements += 1;
        return renamed;
      }

      // 6. `.env` / shell assignment at start of line (`T3_X=...`) or YAML env key (`  T3_X: ...`).
      if (/^\s*$/u.test(before) && /^=/u.test(after) && !localShellVars.has(matched)) {
        replacements += 1;
        return renamed;
      }
      if (/^\s+$/u.test(before) && /^:/u.test(after)) {
        replacements += 1;
        return renamed;
      }

      // Bare identifier in code (e.g. `console.log(T3_COLLIDE)`): never rewrite.
      return matched;
    },
  );
  return { rewritten, replacements };
}

/**
 * Files whose intentional upstream tokens (upstream-sync tooling, fork attribution, deliberate
 * legacy-service/storage detection, third-party audio.cpp repo, `papilot/relay-staging`
 * boundary, or individually pinned default-brand tests) must NOT be rewritten by Phase 3.
 * Env-var rebranding (Phases 1–2) still runs on files not in `REBRAND_EXCLUDE_RULES`.
 */
const IDENTITY_REWRITE_SKIP_PATHS = new Set<string>([
  "README.md",
  "TRADEMARK.md",
  "LICENSE",
  ".github/workflows/papilot-ci.yml",
  ".github/workflows/papilot-upstream-sync-check.yml",
  ".github/workflows/papilot-relay-deploy.yml",
  ".github/actions/setup-ci-deps/action.yml",
  "papilot/branding/src/index.ts",
  "papilot/scripts/rebrand.ts",
  "papilot/scripts/rebrand.test.ts",
  "papilot/scripts/check-identity.ts",
  "papilot/scripts/check-identity.test.ts",
  "papilot/scripts/check-upstream-diff.ts",
  "papilot/scripts/check-upstream-diff.test.ts",
  "papilot/scripts/identity-inventory.ts",
  "papilot/scripts/generate-install-scripts.test.ts",
  "papilot/UPSTREAM_PATCHES.md",
  "papilot/identity-allowlist.json",
  "packages/shared/src/branding.ts",
  "packages/shared/src/branding.test.ts",
  "packages/shared/src/threadLinks.test.ts",
  "packages/audio-cpp/src/runtime.ts",
  "apps/server/src/speech/LocalSpeechSynthesis.ts",
  "apps/server/src/cloud/bootService.ts",
  "apps/server/src/cloud/bootService.test.ts",
  "apps/server/src/cli/uninstall.test.ts",
  "apps/server/src/project/AgentSessionScanner.ts",
  "apps/server/src/project/AgentSessionScanner.test.ts",
  "apps/server/src/extensions/branding.test.ts",
  "apps/server/src/extensions/brandingSourceOfTruth.test.ts",
  "apps/server/src/policy/policyTemplates.test.ts",
  "apps/server/src/triage/triagePrompt.test.ts",
  "apps/server/src/triage/TriageService.test.ts",
  "apps/desktop/src/app/DesktopLegacyLocalStorage.ts",
  "apps/desktop/src/app/DesktopPreReadyPlatform.test.ts",
  "apps/desktop/src/app/DesktopLinuxUrlHandler.test.ts",
  "apps/desktop/src/snapShot/DesktopSnapShot.test.ts",
  "apps/mobile/app.config.test.ts",
  "apps/mobile/src/widgets/agentActivityWidgetTimeline.test.ts",
  "infra/relay/src/accounts/AccountEmails.test.ts",
  "apps/mobile-nitro/src/navigation/appLinks.test.ts",
  "apps/mobile-nitro/src/cloud/config.test.ts",
  "scripts/build-desktop-artifact.test.ts",
  // Points at the tracked upstream AUR template directories; it publishes Papilot package names.
  "packaging/aur/scripts/release.sh",
  // Owned by the parallel `papilot/relay-staging` branch to avoid merge conflicts.
  "infra/relay/package.json",
  "infra/relay/alchemy.run.ts",
  "infra/relay/src/monitoring.ts",
  "infra/relay/src/mobileTelemetry/monitoring.ts",
  "infra/relay/src/observability.ts",
  "infra/relay/src/worker.ts",
  // Internal dev-only oxlint plugin registration name ("t3code").
  "oxlint-plugin-t3code/index.ts",
  "oxlint-plugin-t3code/test/utils.ts",
  "oxlint-plugin-t3code/rules/no-unreasoned-state-sync.test.ts",
]);

const IDENTITY_REWRITE_SKIP_PREFIXES: ReadonlyArray<string> = [
  "papilot/web/src/i18n/translations/",
  "docs/papilot/",
];

export function shouldRebrandIdentityForPath(filePath: string | undefined): boolean {
  if (filePath === undefined) return false;
  const normalized = normalizeRepoPath(filePath);
  if (IDENTITY_REWRITE_SKIP_PATHS.has(normalized)) return false;
  for (const prefix of IDENTITY_REWRITE_SKIP_PREFIXES) {
    if (normalized.startsWith(prefix)) return false;
  }
  return true;
}

const IDENTITY_REPLACEMENT_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  // Custom URL schemes.
  [new RegExp(`\\b${UPSTREAM_LOWER_TOKEN}-preview:\\/\\/`, "gu"), "papilot-preview://"],
  [new RegExp(`\\b${UPSTREAM_LOWER_TOKEN}-dev:\\/\\/`, "gu"), "papilot-dev://"],
  [new RegExp(`\\b${UPSTREAM_LOWER_TOKEN}:\\/\\/`, "gu"), "papilot://"],
  [new RegExp(`\\b${escapeRegExp(UPSTREAM_SCHEME_T3_NITRO_DEV)}`, "gu"), "papilot-nitro-dev://"],
  [new RegExp(`\\b${escapeRegExp(UPSTREAM_SCHEME_T3_NITRO)}`, "gu"), "papilot-nitro://"],
  [new RegExp(`\\b${escapeRegExp(UPSTREAM_SCHEME_T3_DEV)}`, "gu"), "papilot-dev://"],
  [new RegExp(`\\b${escapeRegExp(UPSTREAM_SCHEME_T3)}`, "gu"), "papilot://"],
  // Upstream GitHub repositories & org/repo tokens (never touch audio.cpp).
  [
    new RegExp(`(?<![A-Za-z0-9_-])${UPSTREAM_GH_ORG}\\/${UPSTREAM_LOWER_TOKEN}\\b`, "gu"),
    "cu1ch3n/papilot3",
  ],
  [
    new RegExp(`(?<![A-Za-z0-9_-])PingDotGG\\/${UPSTREAM_PASCAL_TOKEN}\\b`, "gu"),
    "Cu1ch3n/Papilot3",
  ],
  [new RegExp(`(?<![A-Za-z0-9_-])${UPSTREAM_GH_ORG}\\b(?!\\/audio\\.cpp)`, "gu"), "cu1ch3n"],
  [
    new RegExp(
      `(?<![A-Za-z0-9_-])${UPSTREAM_ORG_TOKEN}\\/Platform\\/${UPSTREAM_PASCAL_TOKEN}\\b`,
      "gu",
    ),
    "PapilotOrg/Platform/PapilotApp",
  ],
  [
    new RegExp(`(?<![A-Za-z0-9_-])t3tools\\/platform\\/${UPSTREAM_LOWER_TOKEN}\\b`, "gu"),
    "papilotorg/platform/papilotapp",
  ],
  [
    new RegExp(`(?<![A-Za-z0-9_-])${UPSTREAM_ORG_TOKEN}\\/${UPSTREAM_PASCAL_TOKEN}\\b`, "gu"),
    "PapilotOrg/PapilotApp",
  ],
  [
    new RegExp(`(?<![A-Za-z0-9_@-])t3tools\\/${UPSTREAM_LOWER_TOKEN}\\b`, "gu"),
    "papilotorg/papilotapp",
  ],
  [new RegExp(`\\b${UPSTREAM_ORG_TOKEN}\\b`, "gu"), "Papilot"],
  // Bundle / reverse-DNS identifiers.
  [new RegExp(`com\\.t3tools\\.${UPSTREAM_LOWER_TOKEN}\\b`, "gu"), "ai.papilot.desktop"],
  [new RegExp(`com\\.t3tools\\.${UPSTREAM_PASCAL_TOKEN}\\b`, "gu"), "ai.papilot.desktop"],
  // Domains.
  [
    new RegExp(`https:\\/\\/nightly\\.app\\.${escapeRegExp(UPSTREAM_DOMAIN)}\\b`, "gu"),
    "https://nightly.app.papilot.ai",
  ],
  [
    new RegExp(`https:\\/\\/app\\.${escapeRegExp(UPSTREAM_DOMAIN)}\\b`, "gu"),
    "https://app.papilot.ai",
  ],
  [
    new RegExp(`https:\\/\\/relay\\.${escapeRegExp(UPSTREAM_DOMAIN)}\\b`, "gu"),
    "https://relay.papilot.ai",
  ],
  [new RegExp(`https:\\/\\/${escapeRegExp(UPSTREAM_DOMAIN)}\\b`, "gu"), "https://papilot.ai"],
  [new RegExp(`\\bapp\\.${escapeRegExp(UPSTREAM_DOMAIN)}\\b`, "gu"), "app.papilot.ai"],
  [new RegExp(`\\b${escapeRegExp(UPSTREAM_DOMAIN)}\\b`, "gu"), "papilot.ai"],
  // Upstream home dir and remote runner script.
  [
    new RegExp(`~\\/${escapeRegExp(UPSTREAM_HOME_DOT)}(?=\\/|(?![A-Za-z0-9_.-]))`, "gu"),
    "~/.papilot3",
  ],
  [new RegExp(`(?<![A-Za-z0-9_.-])${escapeRegExp(UPSTREAM_HOME_DOT)}\\/`, "gu"), ".papilot3/"],
  [new RegExp(`\\b${escapeRegExp(UPSTREAM_RUN_SCRIPT)}\\b`, "gu"), "run-papilot"],
  // Product display names and PascalCase identifiers.
  [new RegExp(`\\b${UPSTREAM_DISPLAY_TOKEN}\\b`, "gu"), "Papilot"],
  [new RegExp(`\\b${UPSTREAM_PASCAL_TOKEN}\\b`, "gu"), "Papilot"],
  // Lowercase upstream compatibility keys, DOM attributes, CSS vars, storage keys, Effect tags,
  // and internal identifiers — while preserving oxlint plugin and rule names.
  [
    new RegExp(
      `(?<!oxlint-plugin-)\\b${UPSTREAM_LOWER_TOKEN}\\b(?!\\/(?:no-|require-|prefer-|max-|namespace-))`,
      "gu",
    ),
    "papilot",
  ],
];

function rebrandIdentityLine(line: string): {
  readonly rewritten: string;
  readonly replacements: number;
} {
  const disableIndex = line.indexOf("oxlint-disable");
  const head = disableIndex === -1 ? line : line.slice(0, disableIndex);
  const tail = disableIndex === -1 ? "" : line.slice(disableIndex);

  let next = head;
  let replacements = 0;
  for (const [pattern, replacement] of IDENTITY_REPLACEMENT_RULES) {
    pattern.lastIndex = 0;
    next = next.replace(pattern, () => {
      replacements += 1;
      return replacement;
    });
  }
  return { rewritten: next + tail, replacements };
}

function rebrandIdentityTokens(content: string): {
  readonly rewritten: string;
  readonly replacements: number;
} {
  let replacements = 0;
  const lines = content.split("\n");
  let changed = false;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (line.length === 0) continue;
    const res = rebrandIdentityLine(line);
    if (res.replacements > 0) {
      lines[i] = res.rewritten;
      replacements += res.replacements;
      changed = true;
    }
  }
  return { rewritten: changed ? lines.join("\n") : content, replacements };
}

function hasAnyRebrandCandidate(content: string, includeIdentity: boolean): boolean {
  if (hasCandidatePrefix(content)) return true;
  if (!includeIdentity) return false;
  return (
    content.includes(UPSTREAM_LOWER_TOKEN) ||
    content.includes(UPSTREAM_PASCAL_TOKEN) ||
    content.includes(UPSTREAM_DISPLAY_TOKEN) ||
    content.includes(UPSTREAM_ORG_TOKEN) ||
    content.includes(UPSTREAM_GH_ORG) ||
    content.includes(UPSTREAM_DOMAIN) ||
    content.includes(UPSTREAM_HOME_DOT) ||
    content.includes(UPSTREAM_RUN_SCRIPT) ||
    content.includes(UPSTREAM_SCHEME_T3) ||
    content.includes(UPSTREAM_SCHEME_T3_DEV) ||
    content.includes(UPSTREAM_SCHEME_T3_NITRO)
  );
}

function rewriteContentWithCounts(
  content: string,
  extraEnvVars?: ReadonlySet<string>,
  excludedEnvVars?: ReadonlySet<string>,
  filePath?: string,
): { readonly rewritten: string; readonly replacements: number } {
  const includeIdentity = shouldRebrandIdentityForPath(filePath);
  if (!hasAnyRebrandCandidate(content, includeIdentity)) {
    return { rewritten: content, replacements: 0 };
  }

  let replacements = 0;
  let next = content;

  if (hasCandidatePrefix(content)) {
    const usedEnvVars = new Set<string>(extractUsedT3EnvVars(content));
    if (extraEnvVars !== undefined) {
      for (const token of extraEnvVars) {
        usedEnvVars.add(token);
      }
    }
    if (excludedEnvVars !== undefined) {
      for (const token of excludedEnvVars) {
        usedEnvVars.delete(token);
      }
    }

    next = next
      .replace(REBRAND_TOKEN_PATTERN, (_match, prefix = "") => {
        replacements += 1;
        return `${prefix}${PAPILOT_ENV_PREFIX}`;
      })
      .replace(REBRAND_EXPO_SHORT_ENV_PATTERN, () => {
        replacements += 1;
        return PAPILOT_EXPO_ENV_PREFIX;
      });

    if (usedEnvVars.size > 0) {
      const shortResult = replaceUsedShortEnvVars(next, usedEnvVars);
      next = shortResult.rewritten;
      replacements += shortResult.replacements;
    }
  }

  if (includeIdentity) {
    const identityResult = rebrandIdentityTokens(next);
    next = identityResult.rewritten;
    replacements += identityResult.replacements;
  }

  return { rewritten: next, replacements };
}

/**
 * Rewrites upstream env tokens to `PAPILOT_` and (when `filePath` is provided outside skip paths)
 * rebrands upstream product/key/identifier tokens, domains, home dirs, and URL schemes.
 */
export function rebrandContent(
  content: string,
  extraEnvVars?: ReadonlySet<string>,
  excludedEnvVars?: ReadonlySet<string>,
  filePath?: string,
): string {
  return rewriteContentWithCounts(content, extraEnvVars, excludedEnvVars, filePath).rewritten;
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
  const repoLocalShellVars = new Set<string>();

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
    const includeIdentity = shouldRebrandIdentityForPath(file);
    if (!hasAnyRebrandCandidate(current, includeIdentity)) continue;

    loadedCandidates.push({ file, absolutePath, current });
    if (hasCandidatePrefix(current)) {
      const { localShellVars } = scanLocalVars(current);
      for (const token of localShellVars) {
        repoLocalShellVars.add(token);
      }
      for (const token of extractUsedT3EnvVars(current)) {
        repoUsedEnvVars.add(token);
      }
    }
  }
  for (const localVar of repoLocalShellVars) {
    repoUsedEnvVars.delete(localVar);
  }

  for (const { file, absolutePath, current } of loadedCandidates) {
    const { rewritten, replacements } = rewriteContentWithCounts(
      current,
      repoUsedEnvVars,
      repoLocalShellVars,
      file,
    );
    if (rewritten === current) continue;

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
