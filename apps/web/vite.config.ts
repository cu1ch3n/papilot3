// @effect-diagnostics nodeBuiltinImport:off -- Vite build config reads brand assets synchronously from disk.
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";

import "@papilot/branding/register";
import { getAppBranding, isCustomBrandingRegistered } from "@t3tools/shared/branding";

import { vite as gtCompiler } from "@generaltranslation/compiler";
import react from "@vitejs/plugin-react";
import { tanstackRouter } from "@tanstack/router-plugin/vite";
import compression from "compression";
import { playwright } from "vite-plus/test/browser-playwright";
import { defineProject, type TestProjectInlineConfiguration } from "vite-plus/test/config";
import "vite-plus/test/config";
import { defineConfig, type Connect, type Plugin } from "vite-plus";
import * as Hash from "effect/Hash";
import pkg from "./package.json" with { type: "json" };
import pdfjsPkg from "pdfjs-dist/package.json" with { type: "json" };

import { DEV_PROXIED_PATH_PREFIXES } from "@t3tools/shared/devProxy";

import { cliTestFiles } from "../../scripts/lib/cli-test-files";
import { loadRepoEnv } from "../../scripts/lib/public-config";
import { resolveTaggedSourceVersion } from "../../scripts/lib/tagged-source-version";
import { thirdPartyLicensesPlugin } from "../../scripts/lib/third-party-licenses";
import { tailwindPlugins } from "./vite/tailwind";
import { warmBundledDevPlugin } from "./vite/warmBundledDev";
import { formatAppDisplayName, resolveWebAppStageLabel } from "./src/branding.logic";

const repoEnv = loadRepoEnv();
Object.assign(process.env, repoEnv);

// Signal single-origin dev explicitly; loadRepoEnv can restore deleted URL keys from .env.
const isSingleOriginDev = process.env.T3CODE_SINGLE_ORIGIN_DEV === "1";

const port = Number(process.env.PORT ?? 5733);
// The dev runner names the address its announced URL uses; a HOST from .env must not move the
// bind elsewhere, where another account could serve that URL.
const runnerHost = process.env.T3CODE_DEV_WEB_HOST?.trim();
const inheritedHost = process.env.HOST?.trim();
// Desktop dev pins HMR with HOST equal to the runner's host; any other HOST is ignored then.
const explicitHost = runnerHost && inheritedHost !== runnerHost ? undefined : inheritedHost;
// Numeric, so the dev server and the URL the runner announces name the same socket.
const host = runnerHost || explicitHost || "127.0.0.1";
const configuredWsUrl = isSingleOriginDev ? undefined : process.env.VITE_WS_URL?.trim();
const configuredHttpUrl = isSingleOriginDev ? undefined : process.env.VITE_HTTP_URL?.trim();
const configuredRelayUrl = repoEnv.VITE_T3CODE_RELAY_URL?.trim() || "";
const configuredClerkPublishableKey = repoEnv.VITE_CLERK_PUBLISHABLE_KEY?.trim() || "";
const configuredClerkJwtTemplate = repoEnv.VITE_CLERK_JWT_TEMPLATE?.trim() || "";
const configuredClerkCliOAuthClientId = repoEnv.VITE_CLERK_CLI_OAUTH_CLIENT_ID?.trim() || "";
const configuredRelayTracingUrl = repoEnv.VITE_RELAY_OTLP_TRACES_URL?.trim() || "";
const configuredRelayTracingDataset = repoEnv.VITE_RELAY_OTLP_TRACES_DATASET?.trim() || "";
const configuredRelayTracingToken = repoEnv.VITE_RELAY_OTLP_TRACES_TOKEN?.trim() || "";
const configuredHostedAppChannel = process.env.VITE_HOSTED_APP_CHANNEL?.trim() || "";
const configuredReleaseChannel =
  process.env.T3CODE_BUILT_DEV === "1" ? "dev" : process.env.VITE_RELEASE_CHANNEL?.trim() || "";
const configuredDesktopUpdateRepository =
  process.env.T3CODE_DESKTOP_UPDATE_REPOSITORY?.trim() ||
  process.env.GITHUB_REPOSITORY?.trim() ||
  "";
const configuredHostedAppUrl = (() => {
  const explicitHostedAppUrl = process.env.VITE_HOSTED_APP_URL?.trim();
  if (explicitHostedAppUrl) {
    return explicitHostedAppUrl;
  }
  if (process.env.VERCEL_ENV === "production" && process.env.VERCEL_PROJECT_PRODUCTION_URL) {
    return `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`;
  }
  if (process.env.VERCEL_URL) {
    return `https://${process.env.VERCEL_URL}`;
  }
  return undefined;
})();
const sourcemapEnv = process.env.T3CODE_WEB_SOURCEMAP?.trim().toLowerCase();

// `vp run dev --share --built` rebuilds on every change. The license manifest
// is about 2 s of each build, and nothing in that mode reads it.
const builtDev = process.env.T3CODE_BUILT_DEV === "1";

const bundledDevEnv = process.env.T3CODE_BUNDLED_DEV?.trim().toLowerCase();
const bundledDev = bundledDevEnv === "1" || bundledDevEnv === "true";

// Bundled dev and `build --watch` pass Rolldown `exclude` but not Vite's default `ignored`, so
// they watch node_modules. Those files are pnpm-store hardlinks shared by every worktree, so each
// `vp i` or worktree removal elsewhere rebuilds every long-running server and leaks native memory.
const rolldownWatchExclude = [/[\\/]node_modules[\\/]/];

const buildSourcemap: boolean | "hidden" =
  sourcemapEnv === "0" || sourcemapEnv === "false"
    ? false
    : sourcemapEnv === "hidden"
      ? "hidden"
      : true;

const unitTestProject = {
  extends: true,
  test: {
    name: "unit",
    include: ["src/**/*.test.{ts,tsx}"],
    exclude: ["src/**/*.browser.test.{ts,tsx}"],
    hookTimeout: 15_000,
    testTimeout: 15_000,
    setupFiles: [
      "../../packages/shared/src/testing/longTempDir.ts",
      "../../packages/shared/src/testing/providerEnv.ts",
      "../../packages/shared/src/testing/gitEnv.ts",
    ],
  },
} satisfies TestProjectInlineConfiguration;

// Starting the browser project costs several seconds; skip whichever project
// a run of named test files does not need.
const namedTestFiles = await cliTestFiles();
const namesBrowserTest = namedTestFiles?.some((file) => /\.browser\.test\.tsx?$/.test(file));
const namesUnitTest = namedTestFiles?.some((file) => !/\.browser\.test\.tsx?$/.test(file));

// Hash checkout paths to ports 20000-23999; Vitest's fixed port collides under inherited strictPort.
// Stay below ephemeral ranges: Windows reserves Hyper-V/WSL blocks there and EACCES is not skipped.
const browserTestApiPort = 20_000 + ((Hash.string(import.meta.dirname) >>> 0) % 4_000);

const browserTestProject = {
  extends: true,
  // Pre-bundle lazy browser and worker dependencies to avoid mid-run reloads.
  optimizeDeps: {
    include: [
      "vite-plus/test/browser",
      "@base-ui/react/autocomplete",
      "@effect/vitest",
      "@pierre/diffs/ssr",
      "effect/testing",
      "saxes",
      "@noble/ciphers/aes.js",
      "@noble/hashes/hmac.js",
      "@noble/hashes/legacy.js",
      "@noble/hashes/pbkdf2.js",
      "@noble/hashes/sha2.js",
      "@noble/hashes/utils.js",
      "@betteroffice/docx/editor",
      "@betteroffice/docx/layout",
      "@betteroffice/docx/layout/render",
      "@betteroffice/docx/yrs",
      "@betteroffice/fonts",
      "@betteroffice/pptx",
      "@betteroffice/xlsx",
      "@betteroffice/xlsx/headless",
      "fast-xml-parser",
      "parse5",
      "entities",
      "dompurify",
      "jszip",
      "pdfjs-dist",
      "sql.js",
      "tiff",
    ],
  },
  test: {
    name: "browser",
    include: ["src/**/*.browser.test.{ts,tsx}"],
    hookTimeout: 15_000,
    testTimeout: 15_000,
    setupFiles: ["./test/browserSetup.ts"],
    api: { port: browserTestApiPort, strictPort: false },
    browser: {
      enabled: true,
      headless: true,
      provider: playwright(),
      instances: [{ browser: "chromium" }],
      screenshotFailures: false,
      commands: {
        // Playwright's mouse outlives each test, so whatever mounts under its last
        // position starts hovered. test/browserSetup.ts parks it off the page before each test.
        resetPointer: async ({ page }) => {
          await page.mouse.move(-1, -1);
        },
        // A press held across a render: userEvent only offers whole clicks.
        pointerDown: async ({ page }) => {
          await page.mouse.down();
        },
        pointerUp: async ({ page }) => {
          await page.mouse.up();
        },
      },
    },
  },
} satisfies TestProjectInlineConfiguration;

function resolveDevProxyTarget(
  backendPort: string | undefined,
  backendHost: string | undefined,
  wsUrl: string | undefined,
): string | undefined {
  const port = Number(backendPort?.trim());
  if (Number.isInteger(port) && port > 0) {
    // Numeric: a `localhost` target can reach another account's listener on the other family.
    const normalized = backendHost?.trim().replace(/^\[|\]$/gu, "");
    // A `::` wildcard can be IPv6-only (bindv6only), but it always answers on ::1.
    const loopback = normalized === "::1" || normalized === "::" ? "[::1]" : "127.0.0.1";
    return `http://${loopback}:${port}/`;
  }

  // dev:desktop connects directly to the backend; derive its target from the explicit WebSocket URL.
  if (!wsUrl) {
    return undefined;
  }

  try {
    const url = new URL(wsUrl);
    if (url.protocol === "ws:") {
      url.protocol = "http:";
    } else if (url.protocol === "wss:") {
      url.protocol = "https:";
    }
    url.pathname = "";
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch {
    return undefined;
  }
}

const devProxyTarget = resolveDevProxyTarget(
  process.env.T3CODE_PORT,
  process.env.T3CODE_HOST,
  configuredWsUrl,
);

// Brotli quality 5 encodes in hundreds of ms; default quality 11 would replace transfer stalls with encode stalls.
function devCompressionPlugin(): Plugin {
  return {
    name: "t3code:dev-compression",
    apply: "serve",
    configureServer(server) {
      server.middlewares.use(
        compression({
          brotli: { params: { [NodeZlib.constants.BROTLI_PARAM_QUALITY]: 5 } },
        }) as unknown as Connect.NextHandleFunction,
      );
    },
  };
}

// A static import cycle between chunks can run a chunk before the values it imports exist,
// which blanks the app at boot. Fail the build instead of shipping it.
function chunkCycleGuardPlugin(): Plugin {
  return {
    name: "t3code:chunk-cycle-guard",
    apply: "build",
    generateBundle(_options, bundle) {
      const done = new Set<string>();
      const visit = (fileName: string, path: string[]) => {
        if (done.has(fileName)) return;
        const start = path.indexOf(fileName);
        if (start !== -1) {
          this.error(`Chunk import cycle: ${[...path.slice(start), fileName].join(" -> ")}`);
        }
        const chunk = bundle[fileName];
        if (chunk?.type !== "chunk") return;
        for (const imported of chunk.imports) visit(imported, [...path, fileName]);
        done.add(fileName);
      };
      for (const fileName of Object.keys(bundle)) visit(fileName, []);
    },
  };
}

// Vite emits every `new URL("x.wasm", import.meta.url)` it sees before tree-shaking, so engines we
// never call (Office "lean" and preflight WASM) still ship in every server archive. A hashed name can
// only be loaded by output that spells it; unhashed ones (PDF.js decoders) are looked up by name.
function dropUnreferencedAssetsPlugin(): Plugin {
  return {
    name: "t3code:drop-unreferenced-assets",
    apply: "build",
    enforce: "post",
    generateBundle(_options, bundle) {
      const files = Object.values(bundle);
      const candidates = files
        .filter(
          (file) =>
            file.type === "asset" &&
            /\.(?:wasm|m?js)$/.test(file.fileName) &&
            !file.names.some((name) => file.fileName.endsWith(`/${name}`)),
        )
        .map(({ fileName }) => ({
          fileName,
          name: fileName.slice(fileName.lastIndexOf("/") + 1),
          referencedBy: new Set<string>(),
        }));
      if (candidates.length === 0) return;

      // A suffix lookup lets us check each extension occurrence without rescanning the bundle per asset.
      const suffixLength = candidates.reduce(
        (length, { name }) => Math.min(length, name.length),
        12,
      );
      const candidatesBySuffix = new Map<string, typeof candidates>();
      for (const candidate of candidates) {
        const suffix = candidate.name.slice(-suffixLength);
        const matches = candidatesBySuffix.get(suffix);
        if (matches) matches.push(candidate);
        else candidatesBySuffix.set(suffix, [candidate]);
      }

      const decoder = new TextDecoder();
      for (const file of files) {
        const content = file.type === "chunk" ? file.code : file.source;
        if (
          typeof content !== "string" &&
          !/\.(?:m?js|css|html|json|webmanifest)$/.test(file.fileName)
        )
          continue;

        const source = typeof content === "string" ? content : decoder.decode(content);
        for (const match of source.matchAll(/\.(?:wasm|m?js)/g)) {
          const end = match.index + match[0].length;
          const matches = candidatesBySuffix.get(source.substring(end - suffixLength, end));
          for (const candidate of matches ?? []) {
            if (candidate.fileName !== file.fileName && source.endsWith(candidate.name, end)) {
              candidate.referencedBy.add(file.fileName);
            }
          }
        }
      }

      let removed = true;
      while (removed) {
        removed = false;
        for (const candidate of candidates) {
          const referenced = Array.from(candidate.referencedBy).some(
            (fileName) => fileName in bundle,
          );
          if (referenced || !(candidate.fileName in bundle)) continue;
          delete bundle[candidate.fileName];
          delete bundle[`${candidate.fileName}.map`];
          removed = true;
        }
      }
    },
  };
}

const VLQ_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function encodeVlqNumber(value: number): string {
  let vlq = value < 0 ? (-value << 1) + 1 : value << 1;
  let encoded = "";
  do {
    let digit = vlq & 31;
    vlq >>>= 5;
    if (vlq > 0) digit |= 32;
    encoded += VLQ_CHARS[digit]!;
  } while (vlq > 0);
  return encoded;
}

function escapeTemplateLiteral(text: string): string {
  return text.replace(/\\/g, "\\\\").replace(/`/g, "\\`").replace(/\$\{/g, "\\${");
}

// Emit LGPL-licensed heic-to/csp as a single, unminified, replaceable asset assembled directly
// from the unmodified upstream package's src/ files (for both main and worker graphs) with a
// faithful v3 source map covering index.js, libheif-without-unsafe-eval.js, and worker.js.
function unminifiedHeicToAssetPlugin(sourcemap: boolean | "hidden"): Plugin {
  const virtualId = "\0t3code:heic-to-csp-url";
  const requireFromWeb = NodeModule.createRequire(import.meta.url);
  let isServe = false;
  let cached:
    | {
        readonly fileName: string;
        readonly mapFileName: string;
        readonly source: string;
        readonly map: string;
      }
    | undefined;

  const buildAsset = () => {
    if (cached) return cached;
    const entryPath = requireFromWeb.resolve("heic-to");
    let pkgDir = NodePath.dirname(entryPath);
    while (pkgDir !== NodePath.parse(pkgDir).root) {
      if (NodeFS.existsSync(NodePath.join(pkgDir, "package.json"))) break;
      pkgDir = NodePath.dirname(pkgDir);
    }
    const heicPkg = JSON.parse(
      NodeFS.readFileSync(NodePath.join(pkgDir, "package.json"), "utf8"),
    ) as { version?: string };
    const version = typeof heicPkg.version === "string" ? heicPkg.version : "0.0.0";
    const fileName = `assets/heic-to-${version}.js`;
    const mapFileName = `${fileName}.map`;

    const indexSource = NodeFS.readFileSync(NodePath.join(pkgDir, "src/index.js"), "utf8");
    const workerSource = NodeFS.readFileSync(NodePath.join(pkgDir, "src/worker.js"), "utf8");
    const libheifSource = NodeFS.readFileSync(
      NodePath.join(pkgDir, "src/lib/libheif-without-unsafe-eval.js"),
      "utf8",
    );

    const indexLines = indexSource.split("\n");
    const libheifLines = libheifSource.split("\n");
    const workerLines = workerSource.split("\n");

    const outputLines: string[] = [];
    const lineMappings: Array<{ readonly src: number; readonly line: number }> = [];

    for (let i = 0; i < indexLines.length; i++) {
      const line = indexLines[i]!;
      const markerIdx = line.indexOf("WORKER_FILE_CONTENT");
      if (markerIdx === -1) {
        outputLines.push(line);
        lineMappings.push({ src: 0, line: i });
        continue;
      }
      const prefix = line.slice(0, markerIdx);
      const suffix = line.slice(markerIdx + "WORKER_FILE_CONTENT".length);
      outputLines.push(`${prefix}\``);
      lineMappings.push({ src: 0, line: i });

      for (let li = 0; li < libheifLines.length; li++) {
        const rawLine = libheifLines[li]!;
        if (/^\s*export\s+default\s+buildLibheif\s*;?\s*$/.test(rawLine)) continue;
        outputLines.push(escapeTemplateLiteral(rawLine));
        lineMappings.push({ src: 1, line: li });
      }
      for (let wi = 0; wi < workerLines.length; wi++) {
        const rawLine = workerLines[wi]!;
        if (/^\s*import\s+buildLibheif\s+from\s+LIB_HEIF_PATH;?\s*$/.test(rawLine)) continue;
        outputLines.push(escapeTemplateLiteral(rawLine));
        lineMappings.push({ src: 2, line: wi });
      }

      outputLines.push(`\`${suffix}`);
      lineMappings.push({ src: 0, line: i });
    }

    const assembled = outputLines.join("\n");
    const withMapComment =
      sourcemap === true
        ? `${assembled}\n//# sourceMappingURL=${NodePath.basename(mapFileName)}\n`
        : `${assembled}\n`;

    let prevSrc = 0;
    let prevLine = 0;
    const mappings = lineMappings
      .map((entry) => {
        const seg =
          encodeVlqNumber(0) +
          encodeVlqNumber(entry.src - prevSrc) +
          encodeVlqNumber(entry.line - prevLine) +
          encodeVlqNumber(0);
        prevSrc = entry.src;
        prevLine = entry.line;
        return seg;
      })
      .join(";");

    const map = JSON.stringify({
      version: 3,
      file: NodePath.basename(fileName),
      sources: [
        `heic-to@${version}/src/index.js`,
        `heic-to@${version}/src/lib/libheif-without-unsafe-eval.js`,
        `heic-to@${version}/src/worker.js`,
      ],
      sourcesContent: [indexSource, libheifSource, workerSource],
      names: [],
      mappings,
    });
    cached = { fileName, mapFileName, source: withMapComment, map };
    return cached;
  };

  return {
    name: "t3code:unminified-heic-to-asset",
    enforce: "pre",
    configResolved(config) {
      isServe = config.command === "serve";
    },
    configureServer(server) {
      const asset = buildAsset();
      server.middlewares.use((req, res, next) => {
        const pathname = req.url?.split("?")[0];
        if (pathname === `/${asset.fileName}`) {
          res.setHeader("Content-Type", "application/javascript; charset=utf-8");
          res.end(asset.source);
          return;
        }
        if (sourcemap !== false && pathname === `/${asset.mapFileName}`) {
          res.setHeader("Content-Type", "application/json; charset=utf-8");
          res.end(asset.map);
          return;
        }
        next();
      });
    },
    resolveId(source) {
      if (source === "heic-to/csp?url") return virtualId;
      return null;
    },
    load(id) {
      if (id !== virtualId) return null;
      const asset = buildAsset();
      if (isServe) {
        return `export default ${JSON.stringify(`/${asset.fileName}`)};`;
      }
      const refId = this.emitFile({
        type: "asset",
        fileName: asset.fileName,
        source: asset.source,
      });
      if (sourcemap !== false) {
        this.emitFile({
          type: "asset",
          fileName: asset.mapFileName,
          source: asset.map,
        });
      }
      return `export default import.meta.ROLLUP_FILE_URL_${refId};`;
    },
  };
}

// @betteroffice/fonts-cjk lists each CJK face twice: whole (`<Face>.otf.zst`) and as progressive
// slices (`<Face>/...`), 27 MB each. Our Office previews hand the engines whole faces through
// `loadBundledFontBytes` and never a sliced provider, so only the whole files are ever fetched.
const CJK_SLICE_ENTRY = /^[ \t]*"[^"\n/]+\/[^"\n]*": \(\) => new URL\([^\n]*\),?[ \t]*$/gm;
function wholeCjkFontsOnlyPlugin(): Plugin {
  return {
    name: "t3code:whole-cjk-fonts-only",
    transform(code, id) {
      if (!/[/\\]@betteroffice[/\\]fonts-cjk[/\\]dist[/\\]index\.js$/.test(id)) return;
      const stripped = code.replace(CJK_SLICE_ENTRY, "");
      if (stripped === code) this.warn("found no CJK font slice entries to drop");
      return { code: stripped, map: null };
    },
  };
}

// Bundled dev never evicts emitted files from memory (vitejs/vite#23781), so hashed names keep
// a copy of every changed chunk from every rebuild. Fixed names overwrite the previous copy.
function bundledDevStableNamesPlugin(): Plugin {
  return {
    name: "t3code:bundled-dev-stable-names",
    apply: "serve",
    outputOptions: (options) => ({
      ...options,
      chunkFileNames: "assets/[name].js",
      assetFileNames: "assets/[name][extname]",
    }),
  };
}

// Stamps index.html's title and splash copy with the registered branding, and serves/emits
// branded web icons and manifest.webmanifest when a branding extension is registered.
// Desktop swaps in its injected branding from an inline script in index.html.
function bootstrapTitlePlugin(): Plugin {
  let development = false;
  let resolvedOutDir = "";
  const repoRoot = NodePath.resolve(import.meta.dirname, "../..");

  const buildManifestJson = () => {
    const branding = getAppBranding();
    const manifestPath = NodePath.join(import.meta.dirname, "public/manifest.webmanifest");
    const manifest = JSON.parse(NodeFS.readFileSync(manifestPath, "utf8")) as Record<
      string,
      unknown
    >;
    manifest.name = branding.baseName;
    manifest.short_name = branding.shortName;
    return `${JSON.stringify(manifest, null, 2)}\n`;
  };

  const resolveBrandedWebIconMap = (): ReadonlyMap<
    string,
    { readonly filePath: string; readonly contentType: string }
  > => {
    const branding = getAppBranding();
    const webAssets = branding.assets?.web;
    if (!isCustomBrandingRegistered() || !webAssets) return new Map();
    return new Map([
      [
        "/favicon.ico",
        {
          filePath: NodePath.join(repoRoot, webAssets.faviconIco),
          contentType: "image/x-icon",
        },
      ],
      [
        "/favicon-16x16.png",
        {
          filePath: NodePath.join(repoRoot, webAssets.favicon16Png),
          contentType: "image/png",
        },
      ],
      [
        "/favicon-32x32.png",
        {
          filePath: NodePath.join(repoRoot, webAssets.favicon32Png),
          contentType: "image/png",
        },
      ],
      [
        "/apple-touch-icon.png",
        {
          filePath: NodePath.join(repoRoot, webAssets.appleTouchIconPng),
          contentType: "image/png",
        },
      ],
      [
        "/icon-192x192.png",
        {
          filePath: NodePath.join(repoRoot, webAssets.icon192Png),
          contentType: "image/png",
        },
      ],
      [
        "/icon-512x512.png",
        {
          filePath: NodePath.join(repoRoot, webAssets.icon512Png),
          contentType: "image/png",
        },
      ],
    ]);
  };

  return {
    name: "t3code:bootstrap-title",
    configResolved(config) {
      // The same flag Vite exposes to the app as import.meta.env.DEV.
      development = !config.isProduction;
      resolvedOutDir = NodePath.resolve(config.root, config.build.outDir);
    },
    configureServer(server) {
      if (!isCustomBrandingRegistered()) return;
      const iconMap = resolveBrandedWebIconMap();
      server.middlewares.use((req, res, next) => {
        const pathname = req.url?.split("?")[0];
        if (!pathname) {
          next();
          return;
        }
        if (pathname === "/manifest.webmanifest") {
          res.setHeader("Content-Type", "application/manifest+json; charset=utf-8");
          res.end(buildManifestJson());
          return;
        }
        const icon = iconMap.get(pathname);
        if (icon && NodeFS.existsSync(icon.filePath)) {
          res.setHeader("Content-Type", icon.contentType);
          res.end(NodeFS.readFileSync(icon.filePath));
          return;
        }
        next();
      });
    },
    transformIndexHtml(html) {
      const branding = getAppBranding();
      const stageLabel = resolveWebAppStageLabel({
        hostedAppChannel: configuredHostedAppChannel,
        development,
      });
      const title = formatAppDisplayName({ baseName: branding.baseName, stageLabel });
      const escapeAttribute = (value: string) =>
        value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");
      const bootBranding = [
        `data-app-name="${escapeAttribute(branding.baseName)}"`,
        `data-app-download-url="${escapeAttribute(branding.urls.desktopDownload)}"`,
        `data-app-issue-url="${escapeAttribute(branding.urls.issueTracker)}"`,
      ].join(" ");
      return html
        .replace(/<html\b/, `<html ${bootBranding}`)
        .replace(/<title>[^<]*<\/title>/, `<title>${title}</title>`)
        .replace(
          'aria-label="T3 Code splash screen"',
          `aria-label="${branding.baseName} splash screen"`,
        )
        .replace('alt="T3 Code"', `alt="${branding.baseName}"`);
    },
    closeBundle() {
      if (development || !isCustomBrandingRegistered() || !resolvedOutDir) return;
      if (!NodeFS.existsSync(resolvedOutDir)) return;
      NodeFS.writeFileSync(
        NodePath.join(resolvedOutDir, "manifest.webmanifest"),
        buildManifestJson(),
        "utf8",
      );
      for (const [pathname, icon] of resolveBrandedWebIconMap()) {
        if (!NodeFS.existsSync(icon.filePath)) continue;
        NodeFS.copyFileSync(icon.filePath, NodePath.join(resolvedOutDir, pathname.slice(1)));
      }
    },
    load(id) {
      if (!isCustomBrandingRegistered()) return null;
      const cleanId = id.split("?")[0] ?? id;
      const enCatalogPath = NodePath.resolve(import.meta.dirname, "src/i18n/translations/en.json");
      if (cleanId !== enCatalogPath) return null;
      const raw = JSON.parse(NodeFS.readFileSync(enCatalogPath, "utf8")) as Record<string, unknown>;
      const filtered: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(raw)) {
        if (JSON.stringify(value).includes("T3")) {
          filtered[key] = value;
        }
      }
      return JSON.stringify(filtered);
    },
  };
}

// Allow Tailnet hosts for sharing; Tailscale-controlled DNS prevents attacker rebinding.
const configuredAllowedHosts = (process.env.T3CODE_DEV_ALLOWED_HOSTS ?? "")
  .split(",")
  .map((entry) => entry.trim())
  .filter((entry) => entry.length > 0);
const allowedHosts = [".ts.net", ...configuredAllowedHosts];

export default defineConfig(({ command, mode }) => {
  // `vp dev` and `--built` dev pair this client with a server run from source, which reports the
  // manifest version. Only a production build is paired with a packed server.
  const configuredAppVersion =
    process.env.APP_VERSION?.trim() ||
    (command === "build" && !builtDev
      ? resolveTaggedSourceVersion(`${import.meta.dirname}/../..`, pkg.version)
      : pkg.version);
  return {
    run: {
      tasks: {
        // A local tsbuildinfo is leftover build state, not a typecheck input.
        typecheck: {
          command: "effect-tsgo tsrs --noEmit",
          cache: { input: [{ auto: true }, "!*.tsbuildinfo"] },
        },
      },
    },
    assetsInclude: ["**/*.wasm"],
    plugins: [
      bootstrapTitlePlugin(),
      devCompressionPlugin(),
      chunkCycleGuardPlugin(),
      dropUnreferencedAssetsPlugin(),
      unminifiedHeicToAssetPlugin(buildSourcemap),
      wholeCjkFontsOnlyPlugin(),
      builtDev
        ? undefined
        : thirdPartyLicensesPlugin({
            bundleName: "web",
            configFile: new URL("../../third-party-licenses.config.json", import.meta.url),
            copyleftAllowlistFile: new URL(
              "../../third-party-copyleft-allowlist.json",
              import.meta.url,
            ),
            disallowCopyleftLicenses: true,
            packageManifests: [
              { bundle: "web", path: new URL("./package.json", import.meta.url) },
              { bundle: "server", path: new URL("../server/package.json", import.meta.url) },
              { bundle: "desktop", path: new URL("../desktop/package.json", import.meta.url) },
            ],
          }),
      tanstackRouter({ autoCodeSplitting: true }),
      // Hashes each <T> and message template before React Compiler reads the file. Builds only until generaltranslation/gt#3093: it doubles dev start, and the runtime computes the same hashes.
      { ...gtCompiler(), apply: "build" },
      react({ compiler: true }),
      tailwindPlugins(bundledDev),
      warmBundledDevPlugin(),
      bundledDev ? bundledDevStableNamesPlugin() : undefined,
    ],
    optimizeDeps: {
      include: [
        "@clerk/clerk-js",
        "@clerk/react/internal",
        "@pierre/diffs",
        "@pierre/diffs/edit",
        "@pierre/diffs/react",
        "@pierre/diffs/worker/worker.js",
        "@t3tools/client-runtime > @zip.js/zip.js/index-native.cjs",
        "effect/Array",
        "effect/Order",
        "react-dom/client",
      ],
    },
    define: {
      "import.meta.env.VITE_WS_URL": JSON.stringify(configuredWsUrl ?? ""),
      // Override .env URLs with empty values in single-origin dev so clients use window.location.origin.
      "import.meta.env.VITE_HTTP_URL": JSON.stringify(configuredHttpUrl ?? ""),
      "import.meta.env.VITE_T3CODE_RELAY_URL": JSON.stringify(configuredRelayUrl),
      "import.meta.env.VITE_CLERK_PUBLISHABLE_KEY": JSON.stringify(configuredClerkPublishableKey),
      "import.meta.env.VITE_CLERK_JWT_TEMPLATE": JSON.stringify(configuredClerkJwtTemplate),
      "import.meta.env.VITE_CLERK_CLI_OAUTH_CLIENT_ID": JSON.stringify(
        configuredClerkCliOAuthClientId,
      ),
      "import.meta.env.VITE_RELAY_OTLP_TRACES_URL": JSON.stringify(configuredRelayTracingUrl),
      "import.meta.env.VITE_RELAY_OTLP_TRACES_DATASET": JSON.stringify(
        configuredRelayTracingDataset,
      ),
      "import.meta.env.VITE_RELAY_OTLP_TRACES_TOKEN": JSON.stringify(configuredRelayTracingToken),
      "import.meta.env.VITE_HOSTED_APP_URL": JSON.stringify(configuredHostedAppUrl ?? ""),
      "import.meta.env.VITE_HOSTED_APP_CHANNEL": JSON.stringify(configuredHostedAppChannel),
      "import.meta.env.T3CODE_DESKTOP_UPDATE_REPOSITORY": JSON.stringify(
        configuredDesktopUpdateRepository,
      ),
      "import.meta.env.VITE_RELEASE_CHANNEL": JSON.stringify(configuredReleaseChannel),
      "import.meta.env.APP_VERSION": JSON.stringify(configuredAppVersion),
    },
    resolve: {
      tsconfigPaths: true,
      dedupe: ["react", "react-dom"],
    },
    experimental: {
      bundledDev,
    },
    server: {
      host,
      port,
      strictPort: true,
      allowedHosts,
      // Warm the module graph before first request to avoid serial import transforms over tailnet.
      // Bundled dev ignores this; warmBundledDevPlugin handles it there.
      warmup: {
        clientFiles: ["./src/main.tsx"],
      },
      watch: { exclude: rolldownWatchExclude },
      // Tests render against an in-process fake environment; a session's T3CODE_PORT would route them to a live server.
      ...(devProxyTarget && mode !== "test"
        ? {
            // Share prefixes with the backend catch-all so the proxy and 404 lists cannot drift.
            proxy: Object.fromEntries(
              DEV_PROXIED_PATH_PREFIXES.map((prefix) => [
                prefix,
                {
                  target: devProxyTarget,
                  // Keep the client's Host: OAuth metadata, cookie Origin checks and DPoP proofs
                  // all compare against the URL the client used.
                  changeOrigin: false,
                  ...(prefix === "/ws" || prefix === "/api" ? { ws: true } : {}),
                },
              ]),
            ),
          }
        : {}),
      // Electron needs an explicit HMR host; elsewhere derive it from page origin for Tailscale/LAN.
      ...(explicitHost
        ? {
            hmr: {
              protocol: "ws",
              host: explicitHost,
              clientPort: port,
            },
          }
        : {}),
    },
    // Tailwind needs devSourcemap to avoid Rolldown SOURCEMAP_BROKEN on sourcemapped builds.
    css: {
      devSourcemap: buildSourcemap !== false,
    },
    build: {
      outDir: "dist",
      emptyOutDir: true,
      manifest: true,
      sourcemap: buildSourcemap,
      ...(builtDev ? { watch: { exclude: rolldownWatchExclude } } : {}),
      rolldownOptions: {
        input: ["index.html", "epub-preview.html"],
        output: {
          // PDF.js resolves decoder modules and ICC data relative to wasmUrl.
          assetFileNames: (asset) =>
            asset.originalFileNames.some((path) => /[/\\]pdfjs-dist[/\\]wasm[/\\]/.test(path))
              ? `assets/pdfjs-${pdfjsPkg.version}/[name][extname]`
              : "assets/[name]-[hash][extname]",
        },
      },
    },
    worker: {
      format: "es",
      plugins: () => [unminifiedHeicToAssetPlugin(buildSourcemap), wholeCjkFontsOnlyPlugin()],
    },
    test: {
      projects: [
        ...(namesUnitTest === false ? [] : [defineProject(unitTestProject)]),
        ...(namesBrowserTest === false ? [] : [defineProject(browserTestProject)]),
      ],
    },
  };
});
