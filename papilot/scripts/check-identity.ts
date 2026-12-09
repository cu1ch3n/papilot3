// @effect-diagnostics nodeBuiltinImport:off globalConsole:off -- Standalone Node CLI identity guard script.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import {
  renderGnomeCaptureFeedback,
  renderGnomeCaptureService,
} from "../../packages/shared/src/branding.ts";
import { PAPILOT_BRANDING } from "../branding/src/index.ts";
import { renderInstallPs1, renderInstallSh } from "./generate-install-scripts.ts";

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
  | "security-url-drift";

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

/** Built artifact directories scanned recursively when present on disk. */
export const BUILT_ARTIFACT_DIRS: ReadonlyArray<string> = ["apps/server/dist", "apps/web/dist"];

/** Built artifacts scanned automatically when present on disk. */
export const BUILT_ARTIFACT_PATHS: ReadonlyArray<string> = [
  "apps/server/dist/bin.mjs",
  "apps/server/dist/client/index.html",
  "apps/server/dist/client/manifest.webmanifest",
  "apps/web/dist/index.html",
  "apps/web/dist/manifest.webmanifest",
];

/** Default artifacts required to exist when `--require-artifacts` is enabled (CI). */
export const REQUIRED_BUILT_ARTIFACT_PATHS: ReadonlyArray<string> = [
  "apps/server/dist/bin.mjs",
  "apps/web/dist/index.html",
  "apps/web/dist/manifest.webmanifest",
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
  "apps/web/dist",
  "apps/server/dist/client",
  "apps/mobile-nitro/ios/ReactNitro/Assets.xcassets",
  "apps/mobile-nitro/ios/ReactNitroWidgets/Assets.xcassets",
  "apps/mobile-nitro/ios/ReactNitro/AppIcon.icon/Assets",
  "apps/mobile-nitro/android/app/src/main/res",
];

const PUBLISHED_MARKETING_MARKUP_PATHS: ReadonlyArray<string> = [
  "apps/marketing/src/layouts/Layout.astro",
  "apps/docs/public/logo.svg",
];

const BUILT_TEXT_EXTENSIONS = new Set([
  ".js",
  ".mjs",
  ".cjs",
  ".html",
  ".css",
  ".json",
  ".webmanifest",
]);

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

  // 1. Packaged GNOME capture extension rendered from branding.
  const captureServicePath = NodePath.join(cwd, "apps/desktop/gnome-extension/captureService.js");
  if (NodeFS.existsSync(captureServicePath)) {
    artifacts.push([
      "generated:gnome-extension/captureService.js",
      renderGnomeCaptureService(NodeFS.readFileSync(captureServicePath, "utf8"), PAPILOT_BRANDING),
    ]);
  }
  const captureFeedbackPath = NodePath.join(cwd, "apps/desktop/gnome-extension/captureFeedback.js");
  if (NodeFS.existsSync(captureFeedbackPath)) {
    artifacts.push([
      "generated:gnome-extension/captureFeedback.js",
      renderGnomeCaptureFeedback(
        NodeFS.readFileSync(captureFeedbackPath, "utf8"),
        PAPILOT_BRANDING,
      ),
    ]);
  }
  const metadataPath = NodePath.join(cwd, "apps/desktop/gnome-extension/metadata.json");
  if (NodeFS.existsSync(metadataPath)) {
    const metadata = JSON.parse(NodeFS.readFileSync(metadataPath, "utf8")) as Record<
      string,
      unknown
    >;
    const renderedMetadata = {
      ...metadata,
      uuid: PAPILOT_BRANDING.desktop.gnomeExtensionUuid,
      name: `${PAPILOT_BRANDING.baseName} Capture`,
      description: `Captures the active window for ${PAPILOT_BRANDING.baseName} on GNOME Wayland.`,
    };
    artifacts.push([
      "generated:gnome-extension/metadata.json",
      JSON.stringify(renderedMetadata, null, 2),
    ]);
  }

  // 2. Generated install scripts from branding.
  artifacts.push(["generated:install-scripts/install.sh", renderInstallSh(PAPILOT_BRANDING)]);
  artifacts.push(["generated:install-scripts/install.ps1", renderInstallPs1(PAPILOT_BRANDING)]);

  // 3. Evaluated Expo mobile app.config.ts for development, preview, and production variants.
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

  // 4. Rendered background service definitions (systemd, launchd, Windows Task Scheduler).
  const bootServicePath = NodePath.join(cwd, "apps/server/src/cloud/bootService.ts");
  if (NodeFS.existsSync(bootServicePath)) {
    const rendered = NodeChildProcess.spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        [
          'import "../../papilot/branding/src/register.ts";',
          'import { getAppBranding } from "@t3tools/shared/branding";',
          'import { renderBootServicePlist, renderBootServiceTask, renderBootServiceUnit } from "./src/cloud/bootService.ts";',
          "const b = getAppBranding();",
          "const linuxHome = `/home/user/${b.defaultHomeDirName}`;",
          "const macHome = `/Users/user/${b.defaultHomeDirName}`;",
          "const winHome = `C:\\\\Users\\\\user\\\\${b.defaultHomeDirName}`;",
          'const linuxPlan = { program: [`/usr/local/bin/${b.cliCommand}`, "service", "run"], baseDir: linuxHome, logPath: `${linuxHome}/logs/service.log`, unitPath: `/home/user/.config/systemd/user/${b.serviceName}.service` };',
          'const macPlan = { program: [`/usr/local/bin/${b.cliCommand}`, "service", "run"], baseDir: macHome, logPath: `${macHome}/logs/service.log`, unitPath: `/Users/user/Library/LaunchAgents/${b.serviceName}.plist` };',
          'const winPlan = { program: [`C:\\\\Users\\\\user\\\\.local\\\\bin\\\\${b.cliCommand}.exe`, "service", "run"], baseDir: winHome, logPath: `${winHome}\\\\logs\\\\service.log`, unitPath: `${b.serviceName}.xml` };',
          "console.log(JSON.stringify({",
          "  systemd: renderBootServiceUnit(linuxPlan),",
          '  launchd: renderBootServicePlist(macPlan, { homeDir: "/Users/user", environmentPath: "/usr/local/bin:/usr/bin:/bin" }),',
          '  windowsTask: renderBootServiceTask(winPlan, { userId: "S-1-5-21-0", homeDir: "C:\\\\Users\\\\user", conhostPath: "C:\\\\Windows\\\\System32\\\\conhost.exe" }),',
          "}));",
        ].join("\n"),
      ],
      {
        cwd: NodePath.join(cwd, "apps/server"),
        encoding: "utf8",
        maxBuffer: 16 * 1024 * 1024,
      },
    );
    if (rendered.status !== 0) {
      throw new Error(
        `Failed to render boot service units: ${rendered.stderr?.trim() || "unknown error"}`,
      );
    }
    const units = JSON.parse(rendered.stdout) as {
      readonly systemd: string;
      readonly launchd: string;
      readonly windowsTask: string;
    };
    artifacts.push(["generated:boot-service/systemd.service", units.systemd]);
    artifacts.push(["generated:boot-service/launchd.plist", units.launchd]);
    artifacts.push(["generated:boot-service/windows-task.xml", units.windowsTask]);
  }

  // 5. Built CLI runtime help and version output when apps/server/dist/bin.mjs exists.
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

interface AsarNode {
  readonly files?: Readonly<Record<string, AsarNode>>;
  readonly offset?: string;
  readonly size?: number;
  readonly unpacked?: boolean;
}

const ASAR_SCAN_TARGET_PATTERNS: ReadonlyArray<RegExp> = [
  /^package\.json$/u,
  /^dist-electron\/.+\.(?:js|cjs|mjs|json)$/u,
  /^dist\/.+\.(?:js|cjs|mjs|json|html|css|webmanifest)$/u,
  /^gnome-extension\/.+\.(?:js|json)$/u,
  /^client\/.+\.(?:js|cjs|mjs|json|html|css|webmanifest)$/u,
];

function isAsarScanTarget(prefix: string): boolean {
  if (prefix.startsWith("node_modules/") || prefix.includes("/node_modules/")) return false;
  return ASAR_SCAN_TARGET_PATTERNS.some((pattern) => pattern.test(prefix));
}

function maskSpan(text: string, start: number, end: number): string {
  return text.slice(0, start) + text.slice(start, end).replace(/[^\r\n]/gu, " ") + text.slice(end);
}

function stripBenignBuiltBundleSpans(content: string): string {
  // Fast linear-time short-circuit: 99% of built chunks contain none of these benign anchors.
  const hasT3CodeDisplay = content.includes(["T3", "Code"].join(" "));
  const hasLowerToken = content.includes(["t3", "code"].join(""));
  const hasAudioRepo = content.includes(["ping", "dotgg/audio.cpp"].join(""));
  const hasLegacyWorktree = content.includes("/.t3/worktrees/");
  if (!hasT3CodeDisplay && !hasLowerToken && !hasAudioRepo && !hasLegacyWorktree) {
    return content;
  }

  let next = content;

  // 1. Third-party open-source audio.cpp binary repository.
  if (hasAudioRepo) {
    next = next.replaceAll(["ping", "dotgg/audio.cpp"].join(""), "                 ");
  }

  // 2. Deliberate legacy worktree detection in AgentSessionScanner.
  if (hasLegacyWorktree) {
    next = next.replaceAll("/.t3/worktrees/", "               ");
  }

  // 3. Explicit fork attribution notice (English + localized translations mentioning T3 Tools, Inc.).
  if (hasT3CodeDisplay && next.includes("T3 Tools, Inc.")) {
    let searchFrom = 0;
    while (true) {
      const incIdx = next.indexOf("T3 Tools, Inc.", searchFrom);
      if (incIdx === -1) break;
      const windowStart = Math.max(0, incIdx - 260);
      const quoteStart = Math.max(
        next.lastIndexOf('"', incIdx),
        next.lastIndexOf("'", incIdx),
        next.lastIndexOf("`", incIdx),
      );
      const spanStart = quoteStart >= windowStart ? quoteStart : windowStart;
      const spanEnd = incIdx + "T3 Tools, Inc.".length;
      if (next.slice(spanStart, spanEnd).includes(["T3", "Code"].join(" "))) {
        next = maskSpan(next, spanStart, spanEnd);
      }
      searchFrom = spanEnd;
    }
  }

  // 4. Compiled DEFAULT_APP_BRANDING fallback object and applyBrandProductNames helper from branding.ts.
  if (hasT3CodeDisplay && next.includes("windowsRegistrySubkey")) {
    let searchFrom = 0;
    while (true) {
      const endMarker = next.indexOf("windowsRegistrySubkey", searchFrom);
      if (endMarker === -1) break;
      const endBrace = next.indexOf("}", endMarker);
      if (endBrace === -1 || endBrace - endMarker > 120) {
        searchFrom = endMarker + 21;
        continue;
      }
      const lookbackStart = Math.max(0, endMarker - 6000);
      const baseNameIdx = next.lastIndexOf("baseName:", endMarker);
      if (baseNameIdx >= lookbackStart) {
        next = maskSpan(next, baseNameIdx, endBrace + 1);
      }
      searchFrom = endBrace + 1;
    }
  }
  if (hasT3CodeDisplay && next.includes("T3 Connect")) {
    next = next.replace(
      /\.replaceAll\(\s*["'`]T3 Connect["'`][\s\S]{0,600}\.replaceAll\(\s*["'`]T3 Code["'`]/gu,
      (matched) => matched.replace(/[^\r\n]/gu, " "),
    );
    next = next.replace(
      /Rewrites upstream product names \(`T3 Connect`, `T3 Account`, `T3 Code`, `T3 home`[^\n]*/gu,
      (matched) => matched.replace(/[^\r\n]/gu, " "),
    );
    next = next.replaceAll(
      "Preserves attribution text mentioning T3 Code or T3 Tools, Inc.",
      "                                                               ",
    );
  }

  // 5. Deliberate legacy desktop v1 profile & pre-rename boot service detection.
  if (hasLowerToken) {
    next = next
      .replace(
        /V1_PROFILE_NAMES\s*=\s*\[\s*["'`]T3 Code \(Alpha\)["'`]\s*,\s*["'`]t3code["'`]\s*\]/gu,
        (matched) => matched.replace(/[^\r\n]/gu, " "),
      )
      .replace(
        /(?:const|let|var|,)\s*[A-Za-z_$][A-Za-z0-9_$]*\s*=\s*["'`]t3code["'`]\s*,\s*[A-Za-z_$][A-Za-z0-9_$]*\s*=\s*`\$\{[A-Za-z_$][A-Za-z0-9_$]*\}\.service`\s*,\s*[A-Za-z_$][A-Za-z0-9_$]*\s*=\s*["'`]com\.t3tools\.t3code\.service["'`]/gu,
        (matched) => matched.replace(/[^\r\n]/gu, " "),
      )
      .replace(/getBootServiceUnitFile\(\)\s*!==\s*["'`]t3code\.service["'`]/gu, (matched) =>
        matched.replace(/[^\r\n]/gu, " "),
      )
      .replace(
        /getBootServicePlistFile\(\)\s*!==\s*["'`]com\.t3tools\.t3code\.service\.plist["'`]/gu,
        (matched) => matched.replace(/[^\r\n]/gu, " "),
      )
      .replace(
        /BOOT_SERVICE_NAME\s*=\s*["'`]t3code["'`][\s\S]{0,400}BOOT_SERVICE_LAUNCHD_LABEL\s*=\s*["'`]com\.t3tools\.t3code\.service["'`]/gu,
        (matched) => matched.replace(/[^\r\n]/gu, " "),
      );
  }

  return next;
}

function isBuiltArtifactPath(normalizedPath: string): boolean {
  return (
    normalizedPath.startsWith("apps/web/dist/") ||
    normalizedPath.startsWith("apps/server/dist/") ||
    normalizedPath.startsWith("asar:")
  );
}

function collectBuiltArtifactFiles(cwd: string, relDir: string): ReadonlyArray<string> {
  const rootDir = NodePath.join(cwd, relDir);
  if (!NodeFS.existsSync(rootDir)) return [];
  const results: Array<string> = [];
  const walk = (absDir: string, relPrefix: string): void => {
    for (const entry of NodeFS.readdirSync(absDir, { withFileTypes: true })) {
      if (entry.name === "node_modules") continue;
      const childRel = `${relPrefix}/${entry.name}`;
      const childAbs = NodePath.join(absDir, entry.name);
      if (entry.isDirectory()) {
        walk(childAbs, childRel);
      } else if (entry.isFile()) {
        const ext = NodePath.extname(entry.name).toLowerCase();
        if (BUILT_TEXT_EXTENSIONS.has(ext)) {
          results.push(normalizeRepoPath(childRel));
        }
      }
    }
  };
  walk(rootDir, normalizeRepoPath(relDir));
  results.sort((left, right) => left.localeCompare(right));
  return results;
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

export function readDesktopAsarArtifacts(
  asarPath: string,
): ReadonlyArray<readonly [name: string, content: string]> {
  const bytes = NodeFS.readFileSync(asarPath);
  if (bytes.byteLength < 16) {
    throw new Error(`Invalid ASAR archive (too small): ${asarPath}`);
  }
  const headerPickleSize = bytes.readUInt32LE(4);
  const headerStringLength = bytes.readUInt32LE(12);
  const dataOffset = 8 + headerPickleSize;
  if (16 + headerStringLength > bytes.byteLength || dataOffset > bytes.byteLength) {
    throw new Error(`Invalid ASAR archive header bounds: ${asarPath}`);
  }
  const header = JSON.parse(
    bytes.subarray(16, 16 + headerStringLength).toString("utf8"),
  ) as AsarNode;
  const results: Array<readonly [string, string]> = [];

  const walk = (node: AsarNode, prefix: string): void => {
    if (node.files !== undefined) {
      for (const [name, child] of Object.entries(node.files)) {
        walk(child, prefix.length > 0 ? `${prefix}/${name}` : name);
      }
      return;
    }
    if (node.unpacked === true || node.offset === undefined || node.size === undefined) return;
    if (!isAsarScanTarget(prefix)) return;
    const start = dataOffset + Number(node.offset);
    const slice = bytes.subarray(start, start + node.size);
    if (slice.includes(0)) return;
    results.push([`asar:${prefix}`, slice.toString("utf8")]);
  };

  walk(header, "");
  return results;
}

export function runIdentityCheck(options?: {
  readonly cwd?: string;
  readonly allowlistPath?: string;
  readonly allowlistEntries?: ReadonlyArray<IdentityAllowlistEntry>;
  readonly includeBuiltArtifacts?: boolean;
  readonly includeGeneratedArtifacts?: boolean;
  readonly requireArtifacts?: boolean;
  readonly requiredArtifactPaths?: ReadonlyArray<string>;
  readonly desktopAsarPath?: string;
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

  const candidateFiles = listTrackedCandidateFiles(cwd).filter(isIdentityScanTargetPath);
  const builtArtifactsChecked: Array<string> = [];
  const missingArtifacts: Array<string> = [];
  const filesToScan = new Set<string>(candidateFiles);

  const requiredSet = new Set(
    (options?.requiredArtifactPaths ?? REQUIRED_BUILT_ARTIFACT_PATHS).map(normalizeRepoPath),
  );
  const artifactsToCheck = Array.from(
    new Set([...BUILT_ARTIFACT_PATHS.map(normalizeRepoPath), ...requiredSet]),
  );

  if (options?.includeBuiltArtifacts !== false) {
    for (const normalized of artifactsToCheck) {
      const absolute = NodePath.join(cwd, normalized);
      if (NodeFS.existsSync(absolute)) {
        builtArtifactsChecked.push(normalized);
        filesToScan.add(normalized);
      } else if (options?.requireArtifacts === true && requiredSet.has(normalized)) {
        missingArtifacts.push(normalized);
      }
    }
    for (const relDir of BUILT_ARTIFACT_DIRS) {
      const emittedFiles = collectBuiltArtifactFiles(cwd, relDir);
      if (emittedFiles.length > 0) {
        for (const emittedFile of emittedFiles) {
          if (!filesToScan.has(emittedFile)) {
            builtArtifactsChecked.push(emittedFile);
            filesToScan.add(emittedFile);
          }
        }
      } else if (options?.requireArtifacts === true) {
        missingArtifacts.push(`${relDir} (no emitted modules found)`);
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

    const rawText = bytes.toString("utf8");
    const scanText = isBuiltArtifactPath(file) ? stripBenignBuiltBundleSpans(rawText) : rawText;
    const fileHits = scanContentForIdentityTokens(file, scanText);
    for (const hit of fileHits) {
      if (tryAllowlistHit(hit, compiledAllowlist)) {
        allowlistedHitCount += 1;
      } else {
        unallowlistedHits.push(hit);
      }
    }
  }

  const asarArtifacts: Array<readonly [string, string]> = [];
  if (options?.desktopAsarPath !== undefined) {
    const resolvedAsar = NodePath.resolve(cwd, options.desktopAsarPath);
    if (NodeFS.existsSync(resolvedAsar)) {
      const entries = readDesktopAsarArtifacts(resolvedAsar);
      const hasExecutableEntry = entries.some(([name]) =>
        /^asar:(?:dist-electron|dist|client)\/.+\.(?:js|cjs|mjs)$/u.test(name),
      );
      if (entries.length === 0 || !hasExecutableEntry) {
        missingArtifacts.push(
          `${normalizeRepoPath(options.desktopAsarPath)} (expected executable JS/MJS/CJS entries inside app.asar)`,
        );
      }
      asarArtifacts.push(...entries);
    } else {
      missingArtifacts.push(normalizeRepoPath(options.desktopAsarPath));
    }
  }

  for (const assetHit of checkPublishedBrandAssets(cwd)) {
    unallowlistedHits.push(assetHit);
  }
  for (const securityHit of checkSecurityDocs(cwd)) {
    unallowlistedHits.push(securityHit);
  }

  const allExtraArtifacts: Array<readonly [string, string]> = [
    ...(options?.includeGeneratedArtifacts === true ? collectGeneratedArtifacts(cwd) : []),
    ...asarArtifacts,
    ...(options?.extraArtifacts ?? []),
  ];

  for (const [artifactName, content] of allExtraArtifacts) {
    const normalized = normalizeRepoPath(artifactName);
    builtArtifactsChecked.push(normalized);
    const scanText = isBuiltArtifactPath(normalized)
      ? stripBenignBuiltBundleSpans(content)
      : content;
    const fileHits = scanContentForIdentityTokens(normalized, scanText);
    for (const hit of fileHits) {
      if (tryAllowlistHit(hit, compiledAllowlist)) {
        allowlistedHitCount += 1;
      } else {
        unallowlistedHits.push(hit);
      }
    }
  }

  return {
    checkedFiles: filesToScan.size + allExtraArtifacts.length,
    builtArtifactsChecked,
    missingArtifacts,
    hits: unallowlistedHits,
    allowlistedHitCount,
  };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  let requireArtifacts = false;
  let verifyGenerated = false;
  let desktopAsarPath: string | undefined;
  const extraRequiredArtifacts: Array<string> = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--require-artifacts") {
      requireArtifacts = true;
      verifyGenerated = true;
    } else if (arg === "--verify-generated") {
      verifyGenerated = true;
    } else if (arg === "--require-artifact" && args[index + 1]) {
      requireArtifacts = true;
      extraRequiredArtifacts.push(args[index + 1]!);
      index += 1;
    } else if (arg === "--desktop-asar" && args[index + 1]) {
      desktopAsarPath = args[index + 1]!;
      index += 1;
    } else {
      console.error(
        `Unknown argument: ${arg}. Usage: node papilot/scripts/check-identity.ts [--require-artifacts] [--verify-generated] [--require-artifact <path>] [--desktop-asar <path>]`,
      );
      process.exitCode = 2;
      break;
    }
  }

  if (process.exitCode !== 2) {
    try {
      const result = runIdentityCheck({
        requireArtifacts,
        includeGeneratedArtifacts: verifyGenerated,
        ...(desktopAsarPath !== undefined ? { desktopAsarPath } : {}),
        ...(extraRequiredArtifacts.length > 0
          ? {
              requiredArtifactPaths: [...REQUIRED_BUILT_ARTIFACT_PATHS, ...extraRequiredArtifacts],
            }
          : {}),
      });
      if (result.missingArtifacts.length > 0) {
        console.error(
          `Identity check failed: ${result.missingArtifacts.length} required build artifact(s) are missing (build them before scanning):`,
        );
        for (const missing of result.missingArtifacts) {
          console.error(`  - ${missing}`);
        }
        process.exitCode = 1;
      }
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
          "Fix the upstream identity leak or add a pinned { path, token, reason, maxMatches / matchPattern } entry to papilot/identity-allowlist.json.",
        );
        process.exitCode = 1;
      } else if (result.missingArtifacts.length === 0) {
        console.log(
          `Identity check passed: 0 unallowlisted hits (${result.checkedFiles} candidate files scanned, ${result.allowlistedHitCount} allowlisted hit(s), ${result.builtArtifactsChecked.length} built artifact(s)).`,
        );
      }
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
  }
}
