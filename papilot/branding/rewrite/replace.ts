import tableJson from "./table.json" with { type: "json" };

export interface BrandTable {
  /** Exact tokens replaced in every upstream module of a Papilot build. */
  readonly replace: Readonly<Record<string, string>>;
  /** Exact literals replaced only in the named repo file, for names built from a prefix. */
  readonly scoped: Readonly<Record<string, Readonly<Record<string, string>>>>;
  /** Vocabulary tokens that intentionally stay (internal identifiers, release gates). */
  readonly keep: ReadonlyArray<string>;
}

export const BRAND_TABLE: BrandTable = tableJson;

// A token matches only as a whole: not inside a longer identifier, except after an escaped
// newline/tab in a string literal ("\nT3CODE_HOME=").
const LEFT = "(?:(?<![A-Za-z0-9_])|(?<=\\\\[nrt]))";
const RIGHT = "(?![A-Za-z0-9_])";
const QUICK_FILTER = /T3|t3|pingdotgg|PingDotGG/u;

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function compile(entries: Readonly<Record<string, string>>): RegExp | undefined {
  const keys = Object.keys(entries).toSorted((a, b) => b.length - a.length || a.localeCompare(b));
  if (keys.length === 0) return undefined;
  return new RegExp(`${LEFT}(?:${keys.map(escapeRegExp).join("|")})${RIGHT}`, "gu");
}

/**
 * Finds the upstream tokens a Papilot build replaces everywhere, with the replacer's boundaries.
 * Kept tokens are matched too, so a caller can tell a kept identifier from a leak.
 */
export function createVocabularyPattern(table: BrandTable = BRAND_TABLE): RegExp {
  const pattern = compile({
    ...Object.fromEntries(table.keep.map((token) => [token, token])),
    ...table.replace,
  });
  if (!pattern) throw new Error("The brand table has no entries.");
  return pattern;
}

export interface Replacer {
  /** Replaces every table token in `code`; `repoPath` selects the scoped entries. */
  readonly replace: (code: string, repoPath: string) => string;
}

export function createReplacer(table: BrandTable = BRAND_TABLE): Replacer {
  // Kept tokens join the pattern as themselves, so a longer kept token such as a lint rule name
  // wins over a shorter replaced token at the same position.
  const globalEntries: Record<string, string> = {
    ...Object.fromEntries(table.keep.map((token) => [token, token])),
    ...table.replace,
  };
  const global = compile(globalEntries);
  const scoped = new Map(
    Object.entries(table.scoped).map(([file, entries]) => [file, compile(entries)] as const),
  );
  return {
    replace(code, repoPath) {
      if (!QUICK_FILTER.test(code)) return code;
      let out = code;
      const fileEntries = table.scoped[repoPath];
      const filePattern = scoped.get(repoPath);
      if (fileEntries && filePattern) {
        out = out.replace(filePattern, (match) => fileEntries[match] ?? match);
      }
      if (global) out = out.replace(global, (match) => globalEntries[match] ?? match);
      return out;
    },
  };
}
