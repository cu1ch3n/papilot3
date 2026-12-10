// @effect-diagnostics nodeBuiltinImport:off globalConsole:off -- Standalone Node CLI script.
// Keeps table.json complete for shipped upstream source: `--check` fails on unlisted tokens,
// `--write` adds proposals. New short T3_* names are never added: a person decides whether each is
// an env key ("replace") or an internal constant ("keep").
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { BRAND_TABLE, type BrandTable } from "./replace.ts";
import { findTokens, isEnvPrefix, proposeMapping, type FoundToken } from "./vocabulary.ts";

const REPO_ROOT = NodePath.resolve(import.meta.dirname, "../../..");
const TABLE_PATH = NodePath.join(import.meta.dirname, "table.json");

/** Upstream trees whose modules Papilot builds bundle. Tests, scripts and configs never ship. */
export const SHIPPED_SOURCE_ROOTS = ["apps/web", "apps/server", "apps/desktop", "packages"];

const NOT_SHIPPED = [
  /\.(?:test|spec)\.[cm]?[jt]sx?$/u,
  /(?:^|\/)(?:__tests__|test|tests|testUtils|test-utils|testkit|e2e)\//u,
  /^apps\/[^/]+\/scripts\//u,
  /^apps\/[^/]+\/[^/]+\.config\.[cm]?[jt]s$/u,
  /(?:^|\/)tsconfig[^/]*\.json$/u,
  /\.(?:md|mdx|snap)$/u,
  /(?:^|\/)(?:node_modules|dist|dist-electron)\//u,
];

export function isShippedSourcePath(repoPath: string): boolean {
  return (
    SHIPPED_SOURCE_ROOTS.some((root) => repoPath.startsWith(`${root}/`)) &&
    !NOT_SHIPPED.some((pattern) => pattern.test(repoPath))
  );
}

function git(args: ReadonlyArray<string>): string {
  return NodeChildProcess.execFileSync("git", args, {
    cwd: REPO_ROOT,
    encoding: "utf8",
    maxBuffer: 1 << 30,
  });
}

export function listShippedSources(): ReadonlyArray<{ path: string; content: string }> {
  const files = git(["ls-files", "-z", "--", ...SHIPPED_SOURCE_ROOTS])
    .split("\0")
    .filter((file) => file.length > 0 && isShippedSourcePath(file));
  const out: Array<{ path: string; content: string }> = [];
  for (const file of files) {
    const absolute = NodePath.join(REPO_ROOT, file);
    if (!NodeFS.existsSync(absolute)) continue;
    const buffer = NodeFS.readFileSync(absolute);
    if (buffer.includes(0)) continue;
    out.push({ path: file, content: buffer.toString("utf8") });
  }
  return out;
}

export interface Uncovered {
  readonly path: string;
  readonly found: FoundToken;
  readonly proposal: string | undefined;
}

export function findUncovered(
  sources: ReadonlyArray<{ path: string; content: string }>,
  table: BrandTable = BRAND_TABLE,
): ReadonlyArray<Uncovered> {
  const keep = new Set(table.keep);
  const uncovered: Array<Uncovered> = [];
  for (const { path, content } of sources) {
    for (const found of findTokens(content)) {
      if (found.token in table.replace || keep.has(found.token)) continue;
      if (found.token in (table.scoped[path] ?? {})) continue;
      uncovered.push({ path, found, proposal: proposeMapping(found) });
    }
  }
  return uncovered;
}

function sortRecord(record: Readonly<Record<string, string>>): Record<string, string> {
  return Object.fromEntries(Object.entries(record).toSorted(([a], [b]) => a.localeCompare(b)));
}

function main(): void {
  const args = new Set(process.argv.slice(2));
  const uncovered = findUncovered(listShippedSources());
  if (args.has("--write")) {
    const replace: Record<string, string> = { ...BRAND_TABLE.replace };
    const scoped: Record<string, Record<string, string>> = Object.fromEntries(
      Object.entries(BRAND_TABLE.scoped).map(([file, entries]) => [file, { ...entries }]),
    );
    const undecided = new Set<string>();
    for (const { path, found, proposal } of uncovered) {
      if (found.kind === "env" && /^(?:VITE_|__|EXPO_PUBLIC_)?T3_/u.test(found.token)) {
        undecided.add(found.token);
      } else if (proposal === undefined) {
        undecided.add(found.token);
      } else if (found.kind === "env" && isEnvPrefix(found.token)) {
        scoped[path] = { ...scoped[path], [found.token]: proposal };
      } else {
        replace[found.token] = proposal;
      }
    }
    const next: BrandTable = {
      replace: sortRecord(replace),
      scoped: Object.fromEntries(
        Object.entries(scoped)
          .toSorted(([a], [b]) => a.localeCompare(b))
          .map(([file, entries]) => [file, sortRecord(entries)]),
      ),
      keep: [...BRAND_TABLE.keep].toSorted(),
    };
    NodeFS.writeFileSync(TABLE_PATH, `${JSON.stringify(next, null, 2)}\n`);
    for (const token of [...undecided].toSorted()) {
      console.log(`undecided: ${token} (add it to "replace" or "keep")`);
    }
    return;
  }
  if (uncovered.length > 0) {
    const byToken = new Map<string, Array<string>>();
    for (const { path, found } of uncovered) {
      byToken.set(found.token, [...(byToken.get(found.token) ?? []), path]);
    }
    for (const [token, paths] of byToken) {
      console.error(`${token}: ${[...new Set(paths)].slice(0, 3).join(", ")}`);
    }
    console.error(
      `${byToken.size} upstream token(s) in shipped source are not in papilot/branding/rewrite/table.json. Run --write and review the result.`,
    );
    process.exitCode = 1;
    return;
  }
  console.log("Brand table covers every upstream token in shipped source.");
}

if (import.meta.main) main();
