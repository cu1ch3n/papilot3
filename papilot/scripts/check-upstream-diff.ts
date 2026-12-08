// @effect-diagnostics nodeBuiltinImport:off globalConsole:off -- Standalone Node CLI guard script.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const PAPILOT_OWNED_PREFIXES = ["papilot/", "docs/papilot/"] as const;
const PAPILOT_OWNED_PATTERNS = [".github/workflows/papilot-*.yml"] as const;

export function normalizeRepoPath(filePath: string): string {
  return filePath.trim().replaceAll("\\", "/").replace(/^\.\//u, "");
}

export function isPapilotOwnedPath(filePath: string): boolean {
  const normalized = normalizeRepoPath(filePath);
  return (
    PAPILOT_OWNED_PREFIXES.some((prefix) => normalized.startsWith(prefix)) ||
    PAPILOT_OWNED_PATTERNS.some((pattern) => matchesLedgerEntry(normalized, pattern))
  );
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

export function matchesLedgerEntry(filePath: string, entry: string): boolean {
  const normalizedFile = normalizeRepoPath(filePath);
  const normalizedEntry = normalizeRepoPath(entry);
  if (normalizedEntry.length === 0) return false;
  if (normalizedEntry.includes("*") || normalizedEntry.includes("?")) {
    return globToRegExp(normalizedEntry).test(normalizedFile);
  }
  return normalizedFile === normalizedEntry;
}

/**
 * Extracts file path entries from the first column of Markdown tables in UPSTREAM_PATCHES.md.
 * Strips surrounding backticks and ignores header and alignment separator rows.
 */
export function parseUpstreamPatchesLedger(markdown: string): ReadonlySet<string> {
  const entries = new Set<string>();
  const lines = markdown.split(/\r?\n/u);
  let sawTableHeader = false;
  let inTableBody = false;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line.startsWith("|")) {
      sawTableHeader = false;
      inTableBody = false;
      continue;
    }

    const cells = line
      .replace(/^\|/u, "")
      .replace(/\|$/u, "")
      .split("|")
      .map((cell) => cell.trim());

    if (cells.length === 0) continue;

    const isSeparatorRow = cells.every((cell) => /^:?-{3,}:?$/u.test(cell));
    if (isSeparatorRow) {
      if (sawTableHeader) inTableBody = true;
      continue;
    }

    if (!inTableBody) {
      sawTableHeader = true;
      continue;
    }

    const firstCell = cells[0] ?? "";
    const stripped = firstCell.replace(/^`+/, "").replace(/`+$/, "").trim();
    const normalized = normalizeRepoPath(stripped);
    if (normalized.length > 0) {
      entries.add(normalized);
    }
  }

  return entries;
}

export function findUnrecordedUpstreamChanges(
  changedFiles: ReadonlyArray<string>,
  ledgerEntries: ReadonlySet<string>,
): ReadonlyArray<string> {
  const entryList = Array.from(ledgerEntries);
  const unrecorded = new Set<string>();
  for (const rawFile of changedFiles) {
    const file = normalizeRepoPath(rawFile);
    if (file.length === 0 || isPapilotOwnedPath(file)) continue;
    if (!entryList.some((entry) => matchesLedgerEntry(file, entry))) {
      unrecorded.add(file);
    }
  }
  return Array.from(unrecorded).toSorted((left, right) => left.localeCompare(right));
}

function runGit(
  cwd: string,
  args: ReadonlyArray<string>,
): {
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr: string;
} {
  const result = NodeChildProcess.spawnSync("git", args, {
    cwd,
    encoding: "utf8",
  });
  return {
    ok: result.status === 0,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

export interface UpstreamDiffCheckResult {
  readonly mergeBase: string;
  readonly changedUpstreamFiles: ReadonlyArray<string>;
  readonly unrecordedFiles: ReadonlyArray<string>;
}

export function runUpstreamDiffCheck(options?: {
  readonly cwd?: string;
  readonly upstreamRemote?: string;
  readonly upstreamBranch?: string;
  readonly ledgerRelativePath?: string;
}): UpstreamDiffCheckResult {
  const cwd = options?.cwd ?? process.cwd();
  const remote = options?.upstreamRemote ?? "upstream";
  const branch = options?.upstreamBranch ?? "main";
  const ledgerRelativePath = options?.ledgerRelativePath ?? "papilot/UPSTREAM_PATCHES.md";
  const remoteRef = `${remote}/${branch}`;

  const refCheck = runGit(cwd, ["rev-parse", "--verify", "--quiet", `refs/remotes/${remoteRef}`]);
  if (!refCheck.ok) {
    const remoteCheck = runGit(cwd, ["remote", "get-url", remote]);
    if (!remoteCheck.ok) {
      throw new Error(
        `Missing git remote "${remote}". Add it first, e.g.: git remote add ${remote} https://github.com/pingdotgg/t3code.git`,
      );
    }

    const fetched = runGit(cwd, ["fetch", remote, branch]);
    if (!fetched.ok) {
      throw new Error(
        `Failed to fetch "${remoteRef}" from remote "${remote}": ${fetched.stderr.trim() || "unknown git error"}`,
      );
    }
  }

  const mergeBaseResult = runGit(cwd, ["merge-base", "HEAD", remoteRef]);
  if (!mergeBaseResult.ok) {
    throw new Error(
      `Could not determine merge base between HEAD and "${remoteRef}": ${mergeBaseResult.stderr.trim() || "unknown git error"}`,
    );
  }
  const mergeBase = mergeBaseResult.stdout.trim();

  const diffResult = runGit(cwd, ["diff", "--name-only", mergeBase]);
  if (!diffResult.ok) {
    throw new Error(
      `Failed to list changed files against merge base ${mergeBase}: ${diffResult.stderr.trim()}`,
    );
  }

  const untrackedResult = runGit(cwd, ["ls-files", "--others", "--exclude-standard"]);
  if (!untrackedResult.ok) {
    throw new Error(`Failed to list untracked files: ${untrackedResult.stderr.trim()}`);
  }

  const allChanged = new Set<string>();
  for (const line of diffResult.stdout.split(/\r?\n/u)) {
    const normalized = normalizeRepoPath(line);
    if (normalized.length > 0) allChanged.add(normalized);
  }
  for (const line of untrackedResult.stdout.split(/\r?\n/u)) {
    const normalized = normalizeRepoPath(line);
    if (normalized.length > 0 && !normalized.startsWith(".artifacts/")) {
      allChanged.add(normalized);
    }
  }

  const ledgerPath = NodePath.resolve(cwd, ledgerRelativePath);
  if (!NodeFS.existsSync(ledgerPath)) {
    throw new Error(`Upstream patch ledger not found at ${ledgerRelativePath}.`);
  }
  const ledgerEntries = parseUpstreamPatchesLedger(NodeFS.readFileSync(ledgerPath, "utf8"));
  const changedList = Array.from(allChanged).toSorted((left, right) => left.localeCompare(right));
  const changedUpstreamFiles = changedList.filter((file) => !isPapilotOwnedPath(file));
  const unrecordedFiles = findUnrecordedUpstreamChanges(changedList, ledgerEntries);

  return {
    mergeBase,
    changedUpstreamFiles,
    unrecordedFiles,
  };
}

if (import.meta.main) {
  try {
    const result = runUpstreamDiffCheck();
    if (result.unrecordedFiles.length > 0) {
      console.error(
        `Upstream diff guard failed: ${result.unrecordedFiles.length} changed file(s) outside Papilot-owned paths (papilot/, docs/papilot/, .github/workflows/papilot-*.yml) are not recorded in papilot/UPSTREAM_PATCHES.md (merge base ${result.mergeBase.slice(0, 10)}):`,
      );
      for (const file of result.unrecordedFiles) {
        console.error(`  - ${file}`);
      }
      process.exitCode = 1;
    } else {
      console.log(
        `Upstream diff guard passed: ${result.changedUpstreamFiles.length} upstream file(s) match papilot/UPSTREAM_PATCHES.md (merge base ${result.mergeBase.slice(0, 10)}).`,
      );
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
