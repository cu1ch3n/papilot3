// @effect-diagnostics nodeBuiltinImport:off globalConsole:off -- Standalone Node CLI inventory script.
//
// Machine-derived inventory of upstream (T3) and Papilot identity surfaces.
//
//   node papilot/scripts/identity-inventory.ts                     # print summary
//   node papilot/scripts/identity-inventory.ts --write <file.md>    # write the generated inventory
//   node papilot/scripts/identity-inventory.ts --artifacts <dir>... # also scan built output dirs
//   node papilot/scripts/identity-inventory.ts --json <file.json>   # full occurrence dump
//
// Every occurrence of the broad upstream vocabulary (any token starting with `t3`/`T3` that is
// not followed by a digit, plus the upstream org/opaque identifiers) in every tracked text file
// is assigned to exactly one surface class. Occurrences no class claims are reported as residue,
// so the class list is complete only when residue is zero. Roles (producer/consumer/...) are
// line heuristics; occurrence counts are exact.
//
// Deliberately dependency-free (no workspace imports) so it runs before `pnpm install`.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

type Role =
  | "producer"
  | "consumer"
  | "test"
  | "doc"
  | "ci"
  | "catalog"
  | "patch"
  | "vendored"
  | "reference";

interface SurfaceClass {
  readonly id: string;
  readonly title: string;
  /** The single branding constant this surface must come from (target design). */
  readonly constant: string;
  /** Upstream spellings. Global regex. */
  readonly upstream: RegExp;
  /** Papilot spellings currently in the tree. Global regex. */
  readonly papilot?: RegExp;
  /** Only lines whose text matches this are claimed by the class. */
  readonly lineFilter?: RegExp;
  /** Only paths matching this are claimed by the class. */
  readonly pathFilter?: RegExp;
  readonly producer?: RegExp;
  readonly consumer?: RegExp;
}

// Upstream tokens are written split so this file never matches its own needles verbatim.
const T = "t3";
const UT = "T3";
const ORG = ["ping", "dotgg"].join("");
const DOMAIN = `${T}\\.codes`;

const GENERIC_CONSUMER =
  /\b(?:startsWith|endsWith|includes|match(?:All)?|test|exec|parse\w*|indexOf|has|get|getItem|readFile\w*|resolve\w*|find|filter|lookup|switch|case)\b\s*\(?|===|!==|new RegExp|\.replace\(/u;
const GENERIC_PRODUCER =
  /(?:\bconst\s+\w+\s*=|\b(?:set\w*|setItem|writeFile\w*|register\w*|append\w*|push|emit\w*|render\w*|format\w*|build\w*)\s*\(|=\s*[`"']|:\s*[`"']|<string>|<key>|android:|CFBundle|PRODUCT_BUNDLE_IDENTIFIER|applicationId|bundleIdentifier|"name"\s*:|\breturn\b)/u;

/**
 * Ordered: the first class whose regex matches a span claims it. Specific classes come first.
 */
export const SURFACE_CLASSES: ReadonlyArray<SurfaceClass> = [
  {
    id: "lockfile-patches",
    title: "Dependency patches (content ships in bundles; lockfile pins sha256)",
    constant:
      "branding.identifier.* via codemod, then lockfile patchedDependencies sha256 regenerated",
    upstream: new RegExp(`(?<![A-Za-z0-9])[Tt]3(?![0-9])|${ORG}`, "gu"),
    pathFilter: /^patches\//u,
  },
  {
    id: "i18n-catalogs",
    title: "Generated translation catalogs (hash-keyed copy)",
    constant: "derived: regenerate from branded source strings (baseName/connectName/cliCommand)",
    upstream: new RegExp(`(?<![A-Za-z0-9])[Tt]3(?![0-9])`, "gu"),
    papilot: /\bPapilot\b/gu,
    pathFilter: /\/i18n\/translations\/[^/]+\.json$|\/src\/i18n\/[^/]+\.json$/u,
  },
  {
    id: "dependency-hosting",
    title: "Third-party binaries downloaded from the upstream GitHub org",
    constant: "branding.urls.audioRuntimeRepository (new) or a Papilot-owned mirror",
    upstream: new RegExp(`${ORG}/audio\\.cpp[\\w./-]*|${ORG}(?=["'\`]\\s*,\\s*["'\`]audio)`, "gu"),
  },
  {
    id: "mcp-namespace",
    title: "MCP server name, tool prefix and tool names",
    constant: "branding.mcp.serverName + branding.mcp.toolPrefix (new)",
    upstream: new RegExp(
      [
        `mcp__${T}[-_]code__(?:\\*|\\w+)?`,
        `\\b${T}[-_]code[-_](?:direct|acp[-_]cli)\\b`,
        `\\b${T}_(?!session\\b|context\\b|unknown\\b)[a-z][a-z0-9_]*\\b`,
        `\\b\\w*${UT}_MCP\\w*`,
        `\\b[Tt]3Mcp\\w*`,
        `\\b${UT}_MCP_SERVER_ALIASES\\b`,
        `(?<=["'\`/])${T}[-_]code(?=["'\`])`,
      ].join("|"),
      "gu",
    ),
    papilot: /mcp__papilot__\*?|\bpapilot_[a-z][a-z0-9_]*\b|\bPapilotToolkit\b/gu,
  },
  {
    id: "telemetry",
    title: "Telemetry attribute keys, span names and relay monitoring queries",
    constant: "branding.telemetry.namespace (new)",
    upstream: new RegExp(
      `\\b${T}\\.(?:client|relay|server|mobile|desktop|web|span|metric|event)\\.[\\w.]+`,
      "gu",
    ),
    papilot: /(?<![\w.])papilot\.(?:client|relay|server|mobile|desktop|web)\.[\w.]+/gu,
    producer: /resource|attributes|setAttribute|span/u,
    consumer: /where|summarize|isnotempty|tostring|filter|query/u,
  },
  {
    id: "thread-links",
    title: "Thread and context link schemes and hosted thread links",
    constant: "branding.links.threadScheme / contextScheme (new) + branding.urls.threadLinkOrigin",
    upstream: new RegExp(
      `\\b${T}-(?:thread|context)(?::\\/\\/|\\b)|THREAD_LINK_PROTOCOL|data-${T}-context-fragment`,
      "gu",
    ),
    papilot: /\bpapilot-(?:thread|context):\/\//gu,
    producer: /relabel|`\$\{|=\s*["'`]|PROTOCOL\s*=|format|build|href/u,
    consumer: /parse|match|RegExp|test\(|contains|startsWith|includes/u,
  },
  {
    id: "url-schemes",
    title: "Custom URL schemes (desktop, Expo, Nitro)",
    constant:
      "branding.urlScheme / devUrlScheme, branding.mobile.{scheme,devScheme,previewScheme}, branding.nitro.{scheme,devScheme} (new)",
    upstream: new RegExp(
      `\\b(?:${T}code(?:-dev|-preview)?|${T}nitro(?:-dev)?|${T}(?:-dev)?)(?=:\\/\\/)|(?<=scheme["']?\\s*[:=]\\s*["'])${T}(?:code|nitro)[\\w-]*|(?<=<string>)${T}(?:code|nitro)[\\w-]*(?=</string>)|(?<=android:scheme=")${T}[\\w-]*`,
      "gu",
    ),
    papilot:
      /\bpapilot(?:-dev|-preview|-nitro(?:-dev)?)?(?=:\/\/)|(?<=scheme["']?\s*[:=]\s*["'])papilot[\w-]*|(?<=<string>)papilot[\w-]*(?=<\/string>)|(?<=android:scheme=")papilot[\w-]*/gu,
    producer:
      /CFBundleURLSchemes|android:scheme|scheme\s*[:=]|setAsDefaultProtocolClient|x-scheme-handler|protocols|`\$\{|<string>/u,
    consumer: /parse|protocol\s*===|startsWith|match|RegExp|new URL|origin/u,
  },
  {
    id: "assoc-domains",
    title: "Associated domains, universal/app links (AASA, assetlinks, entitlements)",
    constant:
      "branding.urls.hostedAppHost + branding.urls.relyingPartyHost + branding.mobile.appleTeamId + branding.mobile.androidCertSha256 (new)",
    upstream: new RegExp(`(?:applinks|webcredentials|activitycontinuation):[\\w.]*${DOMAIN}`, "gu"),
    papilot:
      /(?:applinks|webcredentials|activitycontinuation):[\w.]*papilot\.ai|sha256_cert_fingerprints|apple-app-site-association|assetlinks/gu,
    producer: /applinks|webcredentials|appIDs|package_name|sha256_cert_fingerprints|autoVerify/u,
    consumer: /fetch|verify|test/u,
  },
  {
    id: "native-client-discovery",
    title: "Native-client discovery, device-test and store-upload bundle IDs",
    constant: "derived from evaluated Expo/Nitro release + variant configs (no literal)",
    upstream: new RegExp(
      `com\\.${T}tools\\.nitrotrial[\\w.]*|\\b${UT}CodeDev\\.app\\b|\\bnitrotrial\\b`,
      "gu",
    ),
    papilot: /ai\.papilot\.(?:app|mobile|desktop)[\w.]*/gu,
    lineFilter:
      /bundleId|packageName|artifactNames|ASC_BUNDLE_ID|DEFAULT_BUNDLE_ID|bundle\s*id|Bundle ID|nitrotrial/u,
    pathFilter:
      /^(?:scripts\/(?:mobile-native-client|e2e\.config|showcase)[^/]*|\.github\/scripts\/asc-|\.github\/workflows\/mobile|\.agents\/skills\/test-)/u,
  },
  {
    id: "gnome",
    title: "GNOME extension UUID, D-Bus client names and metadata",
    constant: "branding.desktop.gnomeExtensionUuid + branding.desktop.linuxDesktopEntryName",
    upstream: new RegExp(
      `snap-shot@${DOMAIN}|com\\.${T}tools\\.${UT}Code(?:\\.Development)?\\.SnapShot`,
      "gu",
    ),
    papilot: /snap-shot@papilot\.ai|ai\.papilot\.desktop(?:\.Development)?\.SnapShot/gu,
  },
  {
    id: "desktop-identity",
    title:
      "Desktop manifest fields, userData dirs, legacy profiles, Linux desktop entry, artifact names",
    constant: "branding.desktop.*",
    upstream: new RegExp(
      `\\b${T}code(?:CommitHash|WebAuthn)\\b|\\b${T}code-(?:v2|dev)\\b|${UT} Code \\((?:Alpha|Dev|Beta|Nightly)\\)|\\b${UT}-Code(?:-[\\w.-]+)?|com\\.${T}tools\\.${UT}Code(?:\\.Development)?(?:\\.desktop)?`,
      "gu",
    ),
    papilot:
      /\bpapilot(?:CommitHash|WebAuthn)\b|(?<![\w./-])papilot3(?:-dev)?(?![\w./-])|ai\.papilot\.desktop(?:\.Development)?\.desktop/gu,
  },
  {
    id: "policy-paths",
    title: "Managed policy locations (file, registry, macOS managed preferences)",
    constant: "branding.managedPolicy.*",
    upstream: new RegExp(
      `\\/etc\\/${T}code[\\w./-]*|${UT}Tools\\\\\\\\${UT}Code|Policies\\\\\\\\${UT}Tools[\\w\\\\]*|(?<=Application Support\\/)${UT}Code|(?<=Program Files\\\\\\\\)${UT}Code`,
      "gu",
    ),
    papilot: /\/etc\/papilot[\w./-]*|Policies\\\\Papilot[\w\\]*/gu,
    lineFilter:
      /polic|Polic|managed|Managed|\/etc\/|Registry|registry|Program Files|Application Support/u,
  },
  {
    id: "service-names",
    title: "Background service units, process names, sidecars and remote runner scripts",
    constant: "branding.serviceName + branding.cliCommand",
    upstream: new RegExp(
      `\\b${T}code\\.service\\b|com\\.${T}tools\\.${T}code\\.service[\\w.]*|\\b${T}-resource-monitor\\b|\\b${T}code-server\\b|\\brun-${T}\\b(?:\\.sh)?|\\b${T}code(?=\\.(?:plist|xml)\\b)`,
      "gu",
    ),
    papilot:
      /\bpapilot\.service\b|ai\.papilot\.[\w.]*\.service\b|\bpapilot-resource-monitor\b|\bpapilot-server\b|\brun-papilot\b/gu,
  },
  {
    id: "task-cache",
    title: "Upstream shared task-cache installer and CI cache",
    constant:
      "none (no default endpoint): delete, or require an explicit env endpoint named from branding.envPrefix",
    upstream: new RegExp(
      `\\.task-cache\\.json|\\b${T}-task-cache\\b|\\b${UT}_TASK_CACHE\\w*|(?<=github\\.repository == ')${ORG}\\/${T}code`,
      "gu",
    ),
    papilot: /PAPILOT_(?:TASK_)?CACHE\w*/gu,
  },
  {
    id: "app-ids",
    title:
      "Bundle / application / package IDs, app groups, keychain groups, widget & share-extension IDs",
    constant:
      "branding.desktop.{appId,devAppId}, branding.mobile.{ios,android}{,Dev,Preview}*, branding.nitro.* (new); suffixes derived",
    upstream: new RegExp(
      `(?:group\\.)?com\\.${T}tools\\.[\\w.]+|\\b${UT}Nitro\\b|\\b${T}nitro\\b|\\bnitrotrial\\b|\\bReactNitro\\b(?=.*${T})`,
      "gu",
    ),
    papilot: /(?:group\.)?ai\.papilot\.[\w.]+/gu,
    producer:
      /PRODUCT_BUNDLE_IDENTIFIER|applicationId|bundleIdentifier|package\s*[:=]|appId|namespace|<string>|android:|"package"/u,
    consumer: /===|includes|startsWith|bundleId|getBundleId|match/u,
  },
  {
    id: "contacts",
    title: "Security/privacy contacts and git committer identity",
    constant: "branding.urls.{securityContact,securityReportUrl,privacyContact,noreplyEmail}",
    upstream: new RegExp(
      `\\b[\\w.+-]+@${T}\\.(?:codes|tools|chat)\\b|${DOMAIN}\\/security-policy`,
      "gu",
    ),
    papilot: /\b(?:security|privacy|noreply)@papilot\.ai\b|security\/advisories\/new/gu,
  },
  {
    id: "clerk",
    title: "Clerk instance, JWT template and passkey relying party",
    constant: "branding.urls.{clerkPublishableKey,clerkRelayJwtTemplate,relyingPartyHost}",
    upstream: new RegExp(`\\b${T}-relay\\b|clerk\\.${DOMAIN}`, "gu"),
    papilot: /\bpapilot-relay\b(?=["'`])|pk_(?:test|live)_[A-Za-z0-9]+/gu,
  },
  {
    id: "expo-store",
    title: "Expo/EAS/App Store/Play identity (owner, project, team, store IDs)",
    constant:
      "branding.mobile.{expoOwner,easProjectId,updatesUrl,appleTeamId} + urls.{iosAppStore,androidPlayStore}",
    upstream:
      /\bARK85ZXQ4Z\b|d763fcb8-d37c-41ea-a773-b54a0ab4a454|\bid6787819824\b|t3-code-remote-claude-more/gu,
  },
  {
    id: "hosts-urls",
    title: "Hosts and URLs (website, hosted app, relay, ingest, repo, releases, model manifest)",
    constant: "branding.urls.*",
    upstream: new RegExp(
      `[\\w.-]*${DOMAIN}\\b[\\w./?=&#-]*|\\b${T}\\.(?:chat|tools)\\b[\\w./-]*|(?:https?:\\/\\/)?(?:raw\\.githubusercontent\\.com|github\\.com|api\\.github\\.com\\/repos)\\/${ORG}[\\w./-]*|\\b${ORG}\\/${T}code\\b|\\b${ORG}\\b|@?${T}dotgg\\b|\\bPingDotGG\\b`,
      "giu",
    ),
    papilot: /[\w.-]*papilot\.ai\b|cu1ch3n\/papilot3\b|PapilotAI\/papilot\b/gu,
  },
  {
    id: "relay-deploy",
    title: "Relay worker/package/resource names and observability copy",
    constant: "branding.relay.{workerName,resourcePrefix} (new)",
    upstream: new RegExp(`\\b${T}(?:-code|code)-relay\\b|\\b${T}code-relay\\b`, "gu"),
    papilot: /\bpapilot-relay\b/gu,
  },
  {
    id: "npm-package",
    title: "npm package name, CLI launcher tarball and npx invocations",
    constant: "branding.npm.packageName (new; replaces urls.npmPackageName)",
    upstream: new RegExp(
      `npm-packages\\/${T}\\.tgz|\\b${T}\\.tgz\\b|\\bnpx\\s+${T}\\b(?:@[\\w.-]+)?|\\b${T}@(?:latest|nightly|\\d[\\w.-]*)|(?<="name":\\s*")${T}(?=")|(?<=--filter\\s+['"]!?)${T}(?=['"])|(?<=\\|)${T}(?=\\|)`,
      "gu",
    ),
    papilot: /npmPackageName|NpmLauncherDisabled\w*/gu,
  },
  {
    id: "workspace-scope",
    title: "Workspace npm scope (@t3tools/*) in package names, imports and Effect keys",
    constant: "branding.identifier.npmScope (new; codemod map, decision Q1)",
    upstream: new RegExp(
      `@?${T}tools\\/[\\w./-]*|\\b${T}tools\\b(?=\\/)|\\b${T}tools(?=["'\`])`,
      "gu",
    ),
    papilot: /@papilot\/[\w-]+/gu,
  },
  {
    id: "project-file",
    title: "Per-repository project file and in-repo directories (t3.json, .t3/worktrees)",
    constant: "branding.projectFileName (new)",
    upstream: new RegExp(
      `\\b${T}\\.json\\b(?:\\.ts)?|\\b[Tt]3ProjectFile\\w*|\\b${UT}_PROJECT_FILE\\w*|\\bbuild${UT}ProjectFile\\w*|(?<![\\w.-])\\.${T}\\/worktrees\\b`,
      "gu",
    ),
    papilot: /\bpapilot\.json\b/gu,
  },
  {
    id: "env-vars",
    title: "Environment variables, build-time defines and env-named constants",
    constant: "branding.envPrefix",
    upstream: new RegExp(
      `\\b(?:VITE_|__|EXPO_PUBLIC_)?${UT}(?:CODE|CHAT)?_[A-Z0-9_]*[A-Z0-9]\\b(?:__)?|\\b${UT}CODE\\b`,
      "gu",
    ),
    papilot: /\b(?:VITE_|__|EXPO_PUBLIC_)?PAPILOT_[A-Z0-9_]*[A-Z0-9]\b/gu,
    consumer:
      /process\.env|import\.meta\.env|\benv\??\.|\$\{?[A-Z]|getenv|Config\.\w+\(|GetEnvironmentVariable|\$env:\w+(?!\s*=)/u,
    producer:
      /\bexport\s+\w+=|Environment=|--setenv|SetEnvironmentVariable|\bset\s+"?\w+=|^\s*-?\s*[A-Z0-9_]+\s*[:=]|env\s*:\s*\{/u,
  },
  {
    id: "home-dir",
    title: "Data home directory (~/.t3) and its consumers",
    constant: "branding.defaultHomeDirName",
    upstream: new RegExp(
      `~\\/\\.${T}(?![\\w.-])|~\\/\\.${T}\\/[\\w./-]*|(?<![\\w.-])\\.${T}\\/[\\w./-]*|(?<=["'\`])\\.${T}(?=["'\`])|\\b${T}Home\\b|%USERPROFILE%\\\\\\.${T}\\b`,
      "gu",
    ),
    papilot: /~\/\.papilot3\b[\w./-]*|(?<![\w.-])\.papilot3\b[\w./-]*/gu,
  },
  {
    id: "storage-keys",
    title:
      "Persisted client keys: localStorage/IndexedDB/electron-store/keychain/cookies/cache dirs",
    constant: "branding.storageNamespace (new)",
    upstream: new RegExp(
      `\\b${T}code:[\\w:.-]+|\\b${T}\\.(?:pullRequests|issues|preferences|settings|theme|drafts|composer|sidebar|threads|library)\\b[\\w.:-]*|\\b${T}_session\\b|\\b${T}-composer-attachments\\b|\\b${T}:(?:theme|paste|default|guest|chatgpt)\\b`,
      "gu",
    ),
    papilot:
      /\bpapilot:[\w:.-]+|\bpapilot\.(?:pullRequests|issues)\b[\w.:-]*|\bpapilot_session\b/gu,
    producer: /setItem|set\(|write|=\s*["'`]|KEY\s*=/u,
    consumer: /getItem|get\(|read|removeItem/u,
  },
  {
    id: "protocol-ids",
    title:
      "Wire/persisted protocol identifiers (JWT iss, JSON-RPC prefix, git refs, envelope tags, Effect keys, workflow global, client info)",
    constant: "branding.protocolNamespace (new; derived from serviceName)",
    upstream: new RegExp(
      [
        `\\b${T}-env:`,
        `\\$${T}:\\w*`,
        `\\brefs\\/${T}\\/[\\w./-]*`,
        `\\b${T}_(?:context|unknown)\\b`,
        `\\b_${T}_\\w+`,
        `\\b${T}code_desktop\\b`,
        `\\bx-${T}-[\\w-]+`,
        `(?<=["'\`])${T}\\/[\\w./-]+`,
        `\\b${UT}\\.workflow\\b`,
        `\\b${T}-preview-page\\b`,
        `\\b${T}-opencode-\\w+`,
        `\\b${T}-orchestrator[\\w-]*`,
        `\\b${T}-merge-base[\\w-]*`,
        `\\b${T}:[a-z]+\\b`,
      ].join("|"),
      "gu",
    ),
  },
  {
    id: "css-dom-names",
    title: "CSS utilities/variables, DOM data attributes and font family names",
    constant: "branding.identifier.kebab (new; codemod map)",
    upstream: new RegExp(
      `\\bfont-${T}-[\\w-]+|\\b${T}-(?:bold|medium|semibold|regular|light|primary|secondary|mono|sans|heading)\\b|--${T}-[\\w-]+|\\bdata-${T}-[\\w-]+`,
      "gu",
    ),
  },
  {
    id: "native-modules",
    title:
      "Native module, class, package and directory identifiers (Expo modules, Nitro, Swift/Kotlin)",
    constant: "branding.identifier.pascal / kebab / camel (new; codemod map + path map)",
    upstream: new RegExp(
      `\\b${UT}[A-Z][A-Za-z0-9]*\\b|\\bexpo\\.modules\\.${T}\\w+|\\b${T}-(?:terminal|highlights|composer-editor|native-controls|agent-notifications|agent-activity|uikit|markdown|review-diff|voice[\\w-]*|workspace[\\w-]*|tunnel[\\w-]*|share[\\w-]*|widgets?)\\b|\\b${T}(?:uikit|reviewdiff|highlights|terminal|voicetranscription|composereditor|nativecontrols|agentnotifications|markdown\\w*)\\b|\\b${T}[A-Z]\\w*`,
      "gu",
    ),
  },
  {
    id: "lint-namespace",
    title: "Lint plugin package and rule namespace",
    constant: "branding.identifier.kebab (new; codemod map; dev-only, must not reach artifacts)",
    upstream: new RegExp(`\\boxlint-plugin-${T}code\\b|\\b${T}code\\/[a-z][a-z-]+`, "gu"),
  },
  {
    id: "agent-skills",
    title: "Agent skill names and shipped skills",
    constant: "branding.cliCommand (codemod map)",
    upstream: new RegExp(
      `\\btest-${T}-(?:app|mobile)\\b|\\b${T}-workflows\\b|\\b${T}-mobile\\.ts\\b|(?<=\\.\\/)${T}\\.ts\\b`,
      "gu",
    ),
  },
  {
    id: "test-harness",
    title: "Scenario/e2e harness names (t3.open, T3_HOME, ./t3.ts)",
    constant: "branding.identifier.camel / envPrefix (codemod map; dev-only)",
    upstream: new RegExp(
      `\\b${T}\\.(?:open|project|thread|seed|app|env|home|server)\\b|\\b(?:MOBILE_)?${UT}_HOME\\b`,
      "gu",
    ),
    pathFilter: /^scripts\/|^docs\/internals\/15_testing\.md$|^\.agents\//u,
  },
  {
    id: "cli-command",
    title: "CLI executable name in commands, launchers and help text",
    constant: "branding.cliCommand",
    upstream: new RegExp(
      `(?<=\`)${T}(?=[\\s\`])|\\b${T}\\.(?:cmd|exe|ps1)\\b|(?<=bin[\\\\/])${T}\\b|\\b${T}(?= (?:serve|service|update|uninstall|triage|browser|pair|auth|connect|start|dev|doctor|login|logout|status|version|help|--[a-z]))`,
      "gu",
    ),
    papilot: /\bpapilot\.(?:cmd|exe)\b|(?<=bin[\\/])papilot\b/gu,
  },
  {
    id: "product-name",
    title:
      "Product, connect and account names in copy (incl. upstream lowercase/Pascal product tokens)",
    constant:
      "branding.baseName / connectName / accountName (attribution text is the only exception)",
    upstream: new RegExp(
      `\\b${UT}[ -](?:Code|Connect|Account|account|Chat|Tools|home)\\b|\\b${UT}Code\\b|\\b${T}code\\b|\\b${T}code(?=[A-Z_-])|\\b${UT}Chat\\w*|\\b${T}[Cc]hat\\w*|\\b${UT}Tools\\b|\\b${T}tools\\b`,
      "gu",
    ),
    papilot: /\bPapilot(?: Connect| Account)?\b/gu,
  },
  {
    id: "bare-t3",
    title: "Bare T3/t3 tokens (prose, identifiers, variables) not claimed above",
    constant: "branding.baseName (copy) / cliCommand (commands) / identifier.* (code), via codemod",
    upstream: new RegExp(`(?<![A-Za-z0-9])[Tt]3(?![0-9])[\\w-]*`, "gu"),
  },
];

/** Completeness net: any span here not claimed by a class is residue. */
const BROAD_UPSTREAM = new RegExp(
  `(?<![A-Za-z0-9])[Tt]3(?![0-9])|${ORG}|${T}dotgg|\\bnitrotrial\\b|\\bARK85ZXQ4Z\\b|d763fcb8-d37c-41ea-a773-b54a0ab4a454|\\bid6787819824\\b`,
  "gu",
);
const GREP_UPSTREAM = `(?i)(?<![A-Za-z0-9])t3(?![0-9])|${ORG}|${T}dotgg|nitrotrial|ARK85ZXQ4Z|d763fcb8-d37c-41ea-a773-b54a0ab4a454|id6787819824`;
const GREP_PAPILOT = "(?i)papilot|cu1ch3n";

const ROLE_BY_PATH: ReadonlyArray<readonly [RegExp, Role]> = [
  [/^patches\//u, "patch"],
  [/(?:^|\/)(?:Vendor|_generated|vendor)\//u, "vendored"],
  [/\/i18n\/translations\/|\/src\/i18n\/[^/]+\.json$/u, "catalog"],
  [
    /(?:\.test\.|\.spec\.|\.e2e\.|\/__tests__\/|\/test\/|\/tests\/|\/testkit\/|\/fixtures?\/|^scripts\/scenarios\/|\.integration\.ts$|Test\.kt$|Tests\.swift$)/u,
    "test",
  ],
  [/^\.github\//u, "ci"],
  [/\.mdx?$|^docs\/|(?:^|\/)README|CHANGELOG|\.agents\/.*\.md$/u, "doc"],
];

interface Occurrence {
  readonly path: string;
  readonly line: number;
  readonly classId: string;
  readonly side: "upstream" | "papilot";
  readonly token: string;
  readonly role: Role;
}

function git(cwd: string, args: ReadonlyArray<string>): string {
  const result = NodeChildProcess.spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 512 * 1024 * 1024,
  });
  if (result.status !== 0 && result.status !== 1) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  }
  return result.stdout ?? "";
}

function roleFor(cls: SurfaceClass, path: string, lineText: string): Role {
  for (const [pattern, role] of ROLE_BY_PATH) {
    if (pattern.test(path)) return role;
  }
  if ((cls.consumer ?? GENERIC_CONSUMER).test(lineText)) return "consumer";
  if ((cls.producer ?? GENERIC_PRODUCER).test(lineText)) return "producer";
  return "reference";
}

interface Span {
  readonly start: number;
  readonly end: number;
}

function overlaps(spans: ReadonlyArray<Span>, start: number, end: number): boolean {
  return spans.some((span) => start < span.end && end > span.start);
}

export function classifyLine(
  path: string,
  lineNumber: number,
  lineText: string,
  sides: ReadonlyArray<"upstream" | "papilot">,
): { readonly occurrences: ReadonlyArray<Occurrence>; readonly residue: ReadonlyArray<string> } {
  const occurrences: Array<Occurrence> = [];
  const claimed: Array<Span> = [];
  for (const side of sides) {
    for (const cls of SURFACE_CLASSES) {
      if (cls.pathFilter !== undefined && !cls.pathFilter.test(path)) continue;
      if (cls.lineFilter !== undefined && !cls.lineFilter.test(lineText)) continue;
      const pattern = side === "upstream" ? cls.upstream : cls.papilot;
      if (pattern === undefined) continue;
      pattern.lastIndex = 0;
      for (const match of lineText.matchAll(pattern)) {
        const start = match.index;
        const end = start + match[0].length;
        if (match[0].length === 0 || overlaps(claimed, start, end)) continue;
        claimed.push({ start, end });
        occurrences.push({
          path,
          line: lineNumber,
          classId: cls.id,
          side,
          token: match[0],
          role: roleFor(cls, path, lineText),
        });
      }
    }
  }
  const residue: Array<string> = [];
  if (sides.includes("upstream")) {
    BROAD_UPSTREAM.lastIndex = 0;
    for (const match of lineText.matchAll(BROAD_UPSTREAM)) {
      const start = match.index;
      if (!overlaps(claimed, start, start + Math.max(1, match[0].length))) {
        residue.push(lineText.slice(start, start + 40));
      }
    }
  }
  return { occurrences, residue };
}

interface GrepLine {
  readonly path: string;
  readonly line: number;
  readonly text: string;
}

// The inventory's own source and outputs quote the vocabulary, so scanning them would never
// converge. The allowlist only indexes tokens; classifyAllowlist audits it separately.
const SELF_PATHS = [
  "papilot/scripts/identity-inventory.ts",
  "docs/papilot/rebrand-inventory.md",
  "docs/papilot/rebrand-design.md",
  "papilot/identity-allowlist.json",
];

function grepLines(cwd: string, pattern: string, treeish?: string): ReadonlyArray<GrepLine> {
  const args = ["grep", "-n", "-I", "-P", "-e", pattern];
  if (treeish !== undefined) args.push(treeish);
  args.push("--", ".", ":!.repos", ":!pnpm-lock.yaml", ...SELF_PATHS.map((path) => `:!${path}`));
  const out = git(cwd, args);
  const prefix = treeish === undefined ? "" : `${treeish}:`;
  const lines: Array<GrepLine> = [];
  for (const raw of out.split("\n")) {
    if (raw.length === 0) continue;
    const body = prefix.length > 0 && raw.startsWith(prefix) ? raw.slice(prefix.length) : raw;
    const first = body.indexOf(":");
    const second = body.indexOf(":", first + 1);
    if (first < 0 || second < 0) continue;
    lines.push({
      path: body.slice(0, first),
      line: Number(body.slice(first + 1, second)),
      text: body.slice(second + 1),
    });
  }
  return lines;
}

export interface InventoryResult {
  readonly occurrences: ReadonlyArray<Occurrence>;
  readonly residue: ReadonlyMap<string, number>;
  readonly residueExamples: ReadonlyArray<string>;
  readonly baselineCounts: ReadonlyMap<string, number>;
  readonly baselineRef: string | undefined;
  readonly trackedFiles: number;
}

export function runInventory(
  cwd: string,
  options?: { readonly baseline?: boolean },
): InventoryResult {
  const trackedFiles = git(cwd, ["ls-files", "-z"]).split("\0").filter(Boolean).length;
  const occurrences: Array<Occurrence> = [];
  const residue = new Map<string, number>();
  const residueExamples: Array<string> = [];
  const byKey = new Map<
    string,
    { path: string; line: number; text: string; sides: Set<"upstream" | "papilot"> }
  >();
  for (const [pattern, side] of [
    [GREP_UPSTREAM, "upstream"],
    [GREP_PAPILOT, "papilot"],
  ] as const) {
    for (const entry of grepLines(cwd, pattern)) {
      const key = `${entry.path}:${entry.line}`;
      const existing = byKey.get(key);
      if (existing === undefined) {
        byKey.set(key, { ...entry, sides: new Set([side]) });
      } else {
        existing.sides.add(side);
      }
    }
  }
  for (const entry of byKey.values()) {
    const sides = (["upstream", "papilot"] as const).filter((side) => entry.sides.has(side));
    const result = classifyLine(entry.path, entry.line, entry.text, sides);
    occurrences.push(...result.occurrences);
    for (const sample of result.residue) {
      const family = sample.match(/^[\w.-]{1,24}/u)?.[0] ?? sample.slice(0, 8);
      residue.set(family, (residue.get(family) ?? 0) + 1);
      if (residueExamples.length < 60)
        residueExamples.push(`${entry.path}:${entry.line}: ${sample}`);
    }
  }

  const baselineCounts = new Map<string, number>();
  let baselineRef: string | undefined;
  if (options?.baseline !== false) {
    const base = git(cwd, ["merge-base", "HEAD", "upstream/main"]).trim();
    if (base.length > 0) {
      baselineRef = base;
      for (const entry of grepLines(cwd, GREP_UPSTREAM, base)) {
        for (const occurrence of classifyLine(entry.path, entry.line, entry.text, ["upstream"])
          .occurrences) {
          baselineCounts.set(occurrence.classId, (baselineCounts.get(occurrence.classId) ?? 0) + 1);
        }
      }
    }
  }
  return { occurrences, residue, residueExamples, baselineCounts, baselineRef, trackedFiles };
}

const ARTIFACT_TEXT_EXTENSIONS = new Set([
  ".js",
  ".mjs",
  ".cjs",
  ".map",
  ".html",
  ".css",
  ".json",
  ".webmanifest",
  ".txt",
  ".svg",
  ".plist",
  ".xml",
  ".desktop",
  ".service",
  ".sh",
  ".ps1",
  ".md",
  ".yml",
  ".yaml",
]);

export function scanArtifactDir(root: string): Map<string, Map<string, number>> {
  const perClass = new Map<string, Map<string, number>>();
  const walk = (dir: string): void => {
    for (const entry of NodeFS.readdirSync(dir, { withFileTypes: true })) {
      const abs = NodePath.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(abs);
        continue;
      }
      if (!entry.isFile() || !ARTIFACT_TEXT_EXTENSIONS.has(NodePath.extname(entry.name))) continue;
      const text = NodeFS.readFileSync(abs, "utf8");
      if (!BROAD_UPSTREAM.test(text)) {
        BROAD_UPSTREAM.lastIndex = 0;
        continue;
      }
      BROAD_UPSTREAM.lastIndex = 0;
      const rel = NodePath.relative(root, abs);
      // Minified chunks are one giant line; classify in 400-char windows around each hit.
      for (const match of text.matchAll(BROAD_UPSTREAM)) {
        const windowStart = Math.max(0, match.index - 200);
        const window = text.slice(windowStart, match.index + 200);
        const local = match.index - windowStart;
        const { occurrences } = classifyLine(rel, 0, window, ["upstream"]);
        const hit = occurrences.find((occ) => {
          const at = window.indexOf(occ.token, Math.max(0, local - occ.token.length));
          return at >= 0 && at <= local;
        });
        const classId = hit?.classId ?? "residue";
        const files = perClass.get(classId) ?? new Map<string, number>();
        files.set(rel, (files.get(rel) ?? 0) + 1);
        perClass.set(classId, files);
      }
    }
  };
  walk(root);
  return perClass;
}

interface AllowlistEntry {
  readonly path: string;
  readonly token: string;
  readonly reason: string;
  readonly maxMatches?: number;
}

interface AllowlistVerdict {
  readonly category: string;
  readonly verdict: "keep" | "go";
  readonly why: string;
}

const ALLOWLIST_RULES: ReadonlyArray<readonly [RegExp, RegExp | undefined, AllowlistVerdict]> = [
  [
    /^papilot\/UPSTREAM_PATCHES\.md$/u,
    undefined,
    {
      category: "patch ledger",
      verdict: "keep",
      why: "Ledger names upstream paths/tokens it patches; pin exact count.",
    },
  ],
  [
    /^(?:TRADEMARK|README)\.md$/u,
    /pingdotgg|T3 Code|t3code|t3\.codes/u,
    {
      category: "attribution",
      verdict: "keep",
      why: "Fork attribution/trademark notice; pin exact count.",
    },
  ],
  [
    /^docs\/papilot\/README\.md$/u,
    /pingdotgg/u,
    {
      category: "attribution",
      verdict: "keep",
      why: "Fork attribution/trademark notice; pin exact count.",
    },
  ],
  [
    /^papilot\/branding\/src\/index\.ts$|^papilot\/web\/src\/i18n\/translations\//u,
    /T3 Code/u,
    {
      category: "attribution",
      verdict: "keep",
      why: "Shipped attribution string (all locales); move to one attribution constant + catalog keys, pin exact count.",
    },
  ],
  [
    /^\.github\/workflows\/papilot-upstream-sync-check\.yml$/u,
    undefined,
    {
      category: "upstream-sync tooling",
      verdict: "keep",
      why: "Fetches upstream remote; pin exact count.",
    },
  ],
  [
    /^\.github\/workflows\/papilot-ci\.yml$/u,
    /pingdotgg/u,
    {
      category: "upstream-sync tooling",
      verdict: "keep",
      why: "CI fetch of upstream/main for the diff guard; pin exact count.",
    },
  ],
  [
    /^\.github\/workflows\/papilot-ci\.yml$/u,
    /t3code/u,
    {
      category: "outside allowed",
      verdict: "go",
      why: "Second hit is a relay test-job comment, not sync tooling; ceiling 2 hides it. Rename comment; keep 1 pinned fetch hit.",
    },
  ],
  [
    /^papilot\/scripts\/(?:check-identity|check-upstream-diff|rebrand)\.ts$/u,
    undefined,
    {
      category: "upstream-sync tooling",
      verdict: "keep",
      why: "Move all upstream needles into one vocabulary module (papilot/identity/upstream-vocabulary.ts); scanner/codemod import it, so these entries collapse into that one file's pinned counts.",
    },
  ],
  [
    /^papilot\/scripts\/identity-inventory\.ts$|^docs\/papilot\/rebrand-(?:design|inventory)\.md$/u,
    undefined,
    {
      category: "upstream-sync tooling",
      verdict: "keep",
      why: "Added by the Phase 1 audit itself. The script's needles move into the vocabulary module; the design record and generated inventory are deleted once Phase 2 lands.",
    },
  ],
  [
    /^apps\/server\/src\/cloud\/bootService\.ts$/u,
    undefined,
    {
      category: "legacy-service detection",
      verdict: "keep",
      why: "Deliberate detection of pre-rename units; pin exact count and source names from the vocabulary module.",
    },
  ],
  [
    /^docs\/papilot\/development\.md$/u,
    /pingdotgg/u,
    {
      category: "upstream-sync tooling",
      verdict: "keep",
      why: "Documents the upstream remote used by sync; pin exact count.",
    },
  ],
  [
    /^oxlint-plugin-t3code\//u,
    undefined,
    {
      category: "outside allowed",
      verdict: "go",
      why: "Lint namespace; rename plugin and rule ids by codemod.",
    },
  ],
  [
    /(?:\.test\.ts|\/test\/utils\.ts)$/u,
    undefined,
    {
      category: "test fixture",
      verdict: "go",
      why: "Pooled file-wide ceiling. Replace literals with imports from the vocabulary module (negative tests) or delete tests of the removed DEFAULT_APP_BRANDING; zero entries.",
    },
  ],
  [
    /^\.github\/actions\/setup-ci-deps\/action\.yml$/u,
    undefined,
    {
      category: "outside allowed",
      verdict: "go",
      why: "Upstream shared task-cache gate; delete the step (task-cache class).",
    },
  ],
  [
    /^\.github\/workflows\/papilot-relay-deploy\.yml$|^infra\/relay\//u,
    undefined,
    {
      category: "outside allowed",
      verdict: "go",
      why: "Relay package/resource/dashboard identity ships in deployed worker and alerts; rename (relay-deploy, telemetry classes).",
    },
  ],
  [
    /^apps\/desktop\/src\/app\/DesktopLegacyLocalStorage\.ts$/u,
    undefined,
    {
      category: "outside allowed",
      verdict: "go",
      why: "Imports upstream V1 Chromium profile: backward compatibility and cross-app data access; delete.",
    },
  ],
  [
    /^apps\/server\/src\/project\/AgentSessionScanner\.ts$/u,
    undefined,
    {
      category: "outside allowed",
      verdict: "go",
      why: "Legacy upstream worktree detection (~/.t3/worktrees) is compatibility, not service detection; delete.",
    },
  ],
  [
    /^apps\/server\/src\/speech\/LocalSpeechSynthesis\.ts$|^packages\/audio-cpp\/src\/runtime\.ts$/u,
    undefined,
    {
      category: "outside allowed",
      verdict: "go",
      why: "Downloads binaries from the upstream org; host rule forbids it. Mirror and source from a branding constant (Q3).",
    },
  ],
  [
    /^packages\/shared\/src\/branding\.ts$/u,
    undefined,
    {
      category: "outside allowed",
      verdict: "go",
      why: "DEFAULT_APP_BRANDING ships every upstream value in every bundle; delete upstream defaults (root cause of masked app.t3.codes).",
    },
  ],
  [
    /^docs\/papilot\//u,
    undefined,
    {
      category: "outside allowed",
      verdict: "go",
      why: "Fork notes; refer to 'upstream' and keep the name only in README/TRADEMARK attribution.",
    },
  ],
];

export function classifyAllowlist(
  entries: ReadonlyArray<AllowlistEntry>,
): ReadonlyArray<AllowlistEntry & AllowlistVerdict> {
  return entries.map((entry) => {
    for (const [pathPattern, tokenPattern, verdict] of ALLOWLIST_RULES) {
      if (!pathPattern.test(entry.path)) continue;
      if (tokenPattern !== undefined && !tokenPattern.test(entry.token)) continue;
      return { ...entry, ...verdict };
    }
    return {
      ...entry,
      category: "unclassified",
      verdict: "go",
      why: "No allowed category applies.",
    };
  });
}

/** Image blobs whose Git object id equals an upstream blob anywhere in upstream/main. */
export function findUpstreamBinaryReuse(cwd: string, baseRef: string): ReadonlyArray<string> {
  const imageExt = /\.(?:png|ico|icns|webp|jpg|jpeg|gif|svg)$/u;
  const parse = (out: string): Map<string, string> => {
    const map = new Map<string, string>();
    for (const record of out.split("\0")) {
      const tab = record.indexOf("\t");
      if (tab < 0) continue;
      const path = record.slice(tab + 1);
      if (!imageExt.test(path)) continue;
      map.set(path, record.slice(0, tab).split(" ")[2]!);
    }
    return map;
  };
  const upstreamBlobs = new Set(parse(git(cwd, ["ls-tree", "-r", "-z", baseRef])).values());
  const ours = parse(git(cwd, ["ls-tree", "-r", "-z", "HEAD"]));
  return [...ours]
    .filter(([path, oid]) => upstreamBlobs.has(oid) && !path.startsWith(".repos/"))
    .map(([path]) => path)
    .sort();
}

function countBy<T>(items: ReadonlyArray<T>, key: (item: T) => string): Map<string, number> {
  const map = new Map<string, number>();
  for (const item of items) map.set(key(item), (map.get(key(item)) ?? 0) + 1);
  return map;
}

function topFiles(items: ReadonlyArray<Occurrence>, limit: number): string {
  const files = [...countBy(items, (item) => item.path)].sort(
    (a, b) => b[1] - a[1] || a[0].localeCompare(b[0]),
  );
  const shown = files.slice(0, limit).map(([path, count]) => `\`${path}\` (${count})`);
  if (files.length > limit) shown.push(`+${files.length - limit} more`);
  return shown.join("<br>");
}

export function renderMarkdown(
  result: InventoryResult,
  extras: {
    readonly allowlist: ReadonlyArray<AllowlistEntry & AllowlistVerdict>;
    readonly binaryReuse: ReadonlyArray<string>;
    readonly artifacts: ReadonlyArray<readonly [string, Map<string, Map<string, number>>]>;
    readonly headSha: string;
  },
): string {
  const out: Array<string> = [];
  const upstreamOcc = result.occurrences.filter((occ) => occ.side === "upstream");
  const papilotOcc = result.occurrences.filter((occ) => occ.side === "papilot");
  const residueTotal = [...result.residue.values()].reduce((sum, value) => sum + value, 0);
  out.push("# Papilot identity inventory (generated)");
  out.push("");
  out.push(
    `Generated by \`node papilot/scripts/identity-inventory.ts --write docs/papilot/rebrand-inventory.md\` and \`vp fmt\` at \`${extras.headSha.slice(0, 10)}\`. Do not edit by hand.`,
  );
  out.push("");
  out.push(
    `- Tracked files: ${result.trackedFiles}. Upstream-vocabulary occurrences: ${upstreamOcc.length} in ${new Set(upstreamOcc.map((o) => o.path)).size} files. Papilot-value occurrences: ${papilotOcc.length}.`,
  );
  out.push(
    `- Upstream baseline: merge-base \`${result.baselineRef?.slice(0, 10) ?? "n/a"}\` with \`upstream/main\`.`,
  );
  out.push(`- Residue (vocabulary hits no class claims): **${residueTotal}**.`);
  out.push(
    "- Roles are line heuristics (producer = defines/registers/emits, consumer = parses/reads/matches); counts are exact.",
  );
  out.push("");
  out.push("## Surface classes");
  out.push("");
  out.push(
    "| # | Class | Must come from | Upstream tokens now (merge-base) | Papilot values | Producers | Consumers | Tests | Docs/CI/catalog/patch | Other refs |",
  );
  out.push("|---:|---|---|---:|---:|---:|---:|---:|---:|---:|");
  SURFACE_CLASSES.forEach((cls, index) => {
    const mine = result.occurrences.filter((occ) => occ.classId === cls.id);
    const up = mine.filter((occ) => occ.side === "upstream").length;
    const pap = mine.filter((occ) => occ.side === "papilot").length;
    const roles = countBy(mine, (occ) => occ.role);
    const docish =
      (roles.get("doc") ?? 0) +
      (roles.get("ci") ?? 0) +
      (roles.get("catalog") ?? 0) +
      (roles.get("patch") ?? 0) +
      (roles.get("vendored") ?? 0);
    out.push(
      `| ${index + 1} | **${cls.id}**: ${cls.title} | ${cls.constant} | ${up} (${result.baselineCounts.get(cls.id) ?? 0}) | ${pap} | ${roles.get("producer") ?? 0} | ${roles.get("consumer") ?? 0} | ${roles.get("test") ?? 0} | ${docish} | ${roles.get("reference") ?? 0} |`,
    );
  });
  out.push("");
  out.push("## Producers and consumers by class");
  out.push("");
  out.push(
    "Top files per role (upstream and Papilot spellings together). `+N more` files are in the `--json` dump.",
  );
  out.push("");
  for (const cls of SURFACE_CLASSES) {
    const mine = result.occurrences.filter((occ) => occ.classId === cls.id);
    if (mine.length === 0) continue;
    const tokens = [
      ...countBy(
        mine.filter((occ) => occ.side === "upstream"),
        (occ) => occ.token,
      ),
    ]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 12);
    out.push(`### ${cls.id}`);
    out.push("");
    out.push(`Must come from: ${cls.constant}.`);
    if (tokens.length > 0) {
      out.push(
        `Top upstream tokens: ${tokens.map(([token, count]) => `\`${token.replaceAll("|", "\\|").replaceAll("`", "'")}\`×${count}`).join(", ")}.`,
      );
    }
    out.push("");
    out.push("| Role | Files |");
    out.push("|---|---|");
    for (const role of [
      "producer",
      "consumer",
      "test",
      "doc",
      "ci",
      "catalog",
      "patch",
      "vendored",
      "reference",
    ] as const) {
      const roleOcc = mine.filter((occ) => occ.role === role);
      if (roleOcc.length > 0)
        out.push(
          `| ${role} (${roleOcc.length}) | ${topFiles(roleOcc, role === "producer" || role === "consumer" ? 12 : 6)} |`,
        );
    }
    out.push("");
  }
  out.push("## Residue");
  out.push("");
  if (residueTotal === 0) {
    out.push("None: every upstream-vocabulary occurrence belongs to a class.");
  } else {
    out.push("| Family | Count |");
    out.push("|---|---:|");
    for (const [family, count] of [...result.residue].sort((a, b) => b[1] - a[1]).slice(0, 40)) {
      out.push(`| \`${family}\` | ${count} |`);
    }
    out.push("");
    out.push("Examples:");
    out.push("");
    for (const example of result.residueExamples.slice(0, 20))
      out.push(`- \`${example.replaceAll("`", "'")}\``);
  }
  out.push("");
  out.push("## Image blobs byte-identical to upstream");
  out.push("");
  out.push(
    `${extras.binaryReuse.length} image files in HEAD share a Git blob id with some file in the upstream merge-base.`,
  );
  out.push("");
  for (const path of extras.binaryReuse.slice(0, 200)) out.push(`- \`${path}\``);
  if (extras.binaryReuse.length > 200) out.push(`- +${extras.binaryReuse.length - 200} more`);
  out.push("");
  if (extras.artifacts.length > 0) {
    out.push("## Built artifacts");
    out.push("");
    for (const [root, perClass] of extras.artifacts) {
      out.push(`### \`${root}\``);
      out.push("");
      out.push("| Class | Hits | Files | Example files |");
      out.push("|---|---:|---:|---|");
      for (const [classId, files] of [...perClass].sort(
        (a, b) =>
          [...b[1].values()].reduce((s, v) => s + v, 0) -
          [...a[1].values()].reduce((s, v) => s + v, 0),
      )) {
        const hits = [...files.values()].reduce((sum, value) => sum + value, 0);
        const examples = [...files]
          .sort((a, b) => b[1] - a[1])
          .slice(0, 3)
          .map(([file, count]) => `\`${file}\` (${count})`)
          .join("<br>");
        out.push(`| ${classId} | ${hits} | ${files.size} | ${examples} |`);
      }
      out.push("");
    }
  }
  out.push("## Allowlist audit (papilot/identity-allowlist.json)");
  out.push("");
  const verdicts = countBy(extras.allowlist, (entry) => `${entry.verdict}: ${entry.category}`);
  out.push(
    [...verdicts]
      .sort()
      .map(([key, count]) => `${key} = ${count}`)
      .join(" · "),
  );
  out.push("");
  out.push("| # | Path | Token | Ceiling | Category | Verdict | Why |");
  out.push("|---:|---|---|---:|---|---|---|");
  extras.allowlist.forEach((entry, index) => {
    out.push(
      `| ${index + 1} | \`${entry.path}\` | \`${entry.token}\` | ${entry.maxMatches ?? "-"} | ${entry.category} | **${entry.verdict}** | ${entry.why} |`,
    );
  });
  out.push("");
  return out.join("\n");
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const cwd = process.cwd();
  const artifactDirs: Array<string> = [];
  let writePath: string | undefined;
  let jsonPath: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--write") writePath = args[++index];
    else if (arg === "--json") jsonPath = args[++index];
    else if (arg === "--artifacts") {
      while (args[index + 1] !== undefined && !args[index + 1]!.startsWith("--"))
        artifactDirs.push(args[++index]!);
    } else {
      console.error(`Unknown argument ${arg}`);
      process.exit(2);
    }
  }
  const result = runInventory(cwd);
  const allowlistPath = NodePath.join(cwd, "papilot/identity-allowlist.json");
  const allowlist = NodeFS.existsSync(allowlistPath)
    ? classifyAllowlist(
        (
          JSON.parse(NodeFS.readFileSync(allowlistPath, "utf8")) as {
            entries: Array<AllowlistEntry>;
          }
        ).entries,
      )
    : [];
  const binaryReuse =
    result.baselineRef !== undefined ? findUpstreamBinaryReuse(cwd, result.baselineRef) : [];
  const artifacts = artifactDirs.map(
    (dir) => [dir, scanArtifactDir(NodePath.resolve(cwd, dir))] as const,
  );
  const headSha = git(cwd, ["rev-parse", "HEAD"]).trim();
  const markdown = renderMarkdown(result, { allowlist, binaryReuse, artifacts, headSha });
  if (writePath !== undefined) NodeFS.writeFileSync(NodePath.resolve(cwd, writePath), markdown);
  else console.log(markdown);
  if (jsonPath !== undefined) {
    NodeFS.writeFileSync(
      NodePath.resolve(cwd, jsonPath),
      JSON.stringify(
        { occurrences: result.occurrences, residue: [...result.residue], binaryReuse },
        null,
        1,
      ),
    );
  }
  const digest = NodeCrypto.createHash("sha256").update(markdown).digest("hex").slice(0, 12);
  console.error(
    `inventory: ${result.occurrences.length} occurrences, residue ${[...result.residue.values()].reduce((s, v) => s + v, 0)}, digest ${digest}`,
  );
}
