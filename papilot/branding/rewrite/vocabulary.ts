/**
 * The upstream vocabulary: how to find upstream identity tokens in source and what Papilot value
 * each kind maps to. The build never applies these rules directly. `generate-table.ts` uses them to
 * propose exact entries for `table.json`, which is what the build applies.
 */

export type TokenKind = "phrase" | "env" | "compound";

export interface FoundToken {
  readonly kind: TokenKind;
  readonly token: string;
}

// Product display phrases. German compounds spell the name with a hyphen.
const PHRASE_PATTERN = /(?<![A-Za-z0-9_])(?:T3 Code|T3-Code|T3 Tools)(?![A-Za-z0-9_])/gu;

// Env names and build defines: T3CODE_*, short T3_*, VITE_/__/EXPO_PUBLIC_ variants.
const ENV_PATTERN =
  /(?:(?<![A-Za-z0-9_])|(?<=\\[nrt]))(?:VITE_|__|EXPO_PUBLIC_)?T3(?:CODE)?_[A-Z0-9_]*/gu;

// Names in config, owned URLs and hosts, home paths, schemes and lowercase product tokens.
const COMPOUND_CHARS = "A-Za-z0-9_.:/@~+-";
const COMPOUND_PATTERN = new RegExp(`[${COMPOUND_CHARS}]+`, "gu");
const COMPOUND_SIGNAL =
  /t3code|T3Code|t3\.codes|pingdotgg|PingDotGG|T3Tools|com\.t3tools|t3tools\/|(?:^|[^A-Za-z0-9_.-])\.t3(?:\/|$)|~\/\.t3\b|\brun-t3\b|\bt3(?:-dev|nitro|nitro-dev)?:\/\//u;

export function findTokens(content: string): ReadonlyArray<FoundToken> {
  const found: Array<FoundToken> = [];
  for (const match of content.matchAll(PHRASE_PATTERN)) {
    found.push({ kind: "phrase", token: match[0] });
  }
  for (const match of content.matchAll(ENV_PATTERN)) {
    found.push({ kind: "env", token: match[0] });
  }
  for (const match of content.matchAll(COMPOUND_PATTERN)) {
    const token = match[0].replace(/[.:]+$/u, "");
    if (!COMPOUND_SIGNAL.test(token)) continue;
    // `@t3tools/*` workspace ids and `.t3`-only matches inside env names are internal (Q0).
    if (/^@t3tools\//u.test(token)) continue;
    found.push({ kind: "compound", token });
  }
  return found;
}

/** True for tokens that are only a prefix of names built at runtime (`"T3CODE_"`, `T3_ACP_MCP_`). */
export function isEnvPrefix(token: string): boolean {
  return token.endsWith("_") && !/^__.*__$/u.test(token);
}

const COMPOUND_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/\bt3code-preview:\/\//gu, "papilot-preview://"],
  [/\bt3code-dev:\/\//gu, "papilot-dev://"],
  [/\bt3code:\/\//gu, "papilot://"],
  [/\bt3nitro-dev:\/\//gu, "papilot-nitro-dev://"],
  [/\bt3nitro:\/\//gu, "papilot-nitro://"],
  [/\bt3-dev:\/\//gu, "papilot-dev://"],
  [/\bt3:\/\//gu, "papilot://"],
  [/(?<![A-Za-z0-9_-])pingdotgg\/t3code\b/gu, "cu1ch3n/papilot3"],
  [/(?<![A-Za-z0-9_-])PingDotGG\/T3Code\b/gu, "Cu1ch3n/Papilot3"],
  [/(?<![A-Za-z0-9_-])pingdotgg\b(?!\/audio\.cpp)/gu, "cu1ch3n"],
  [/(?<![A-Za-z0-9_-])T3Tools\/Platform\/T3Code\b/gu, "PapilotOrg/Platform/PapilotApp"],
  [/(?<![A-Za-z0-9_-])t3tools\/platform\/t3code\b/gu, "papilotorg/platform/papilotapp"],
  [/(?<![A-Za-z0-9_-])T3Tools\/T3Code\b/gu, "PapilotOrg/PapilotApp"],
  [/(?<![A-Za-z0-9_@-])t3tools\/t3code\b/gu, "papilotorg/papilotapp"],
  [/\bT3Tools\b/gu, "Papilot"],
  [/com\.t3tools\.t3code\b/gu, "ai.papilot.desktop"],
  [/com\.t3tools\.T3Code\b/gu, "ai.papilot.desktop"],
  [/https:\/\/nightly\.app\.t3\.codes\b/gu, "https://nightly.app.papilot.ai"],
  [/https:\/\/app\.t3\.codes\b/gu, "https://app.papilot.ai"],
  [/https:\/\/relay\.t3\.codes\b/gu, "https://relay.papilot.ai"],
  [/https:\/\/t3\.codes\b/gu, "https://papilot.ai"],
  [/\bapp\.t3\.codes\b/gu, "app.papilot.ai"],
  [/\bt3\.codes\b/gu, "papilot.ai"],
  [/~\/\.t3(?=\/|(?![A-Za-z0-9_.-]))/gu, "~/.papilot3"],
  [/(?<![A-Za-z0-9_.-])\.t3\//gu, ".papilot3/"],
  [/\brun-t3\b/gu, "run-papilot"],
  [/\bT3Code\b/gu, "Papilot"],
  [/(?<!oxlint-plugin-)\bt3code\b(?!\/(?:no-|require-|prefer-|max-|namespace-))/gu, "papilot"],
];

/** Proposes the Papilot value for a token, or `undefined` when no rule applies. */
export function proposeMapping(found: FoundToken): string | undefined {
  if (found.kind === "phrase") return "Papilot";
  if (found.kind === "env") {
    return found.token.replace(/^(VITE_|__|EXPO_PUBLIC_)?T3(?:CODE)?_/u, "$1PAPILOT_");
  }
  let mapped = found.token;
  for (const [pattern, replacement] of COMPOUND_RULES) {
    mapped = mapped.replace(pattern, replacement);
  }
  return mapped === found.token ? undefined : mapped;
}
