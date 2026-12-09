// @effect-diagnostics nodeBuiltinImport:off -- Build-time plugin runs in the bundler, outside any Effect runtime.
/**
 * Build-time branding for Papilot builds of upstream source. Upstream files stay upstream bytes;
 * this plugin brands what the bundler emits. It is inert unless `PAPILOT_BRAND=1`, which the
 * Papilot workflows set, so upstream tests, dev servers and dev tooling keep upstream names.
 *
 * Works as a Vite plugin (web) and as a Rolldown plugin (`vp pack` for server and desktop).
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import type { Plugin } from "vite-plus";
import type { PackUserConfig, Rolldown } from "vite-plus/pack";

import { brandCatalog, CATALOG_PATH_PATTERN, englishCatalogPath } from "./catalog.ts";
import { createReplacer, type Replacer } from "./replace.ts";

export const REPO_ROOT = NodePath.resolve(import.meta.dirname, "../../..");

export function isBrandBuild(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.PAPILOT_BRAND === "1";
}

const SOURCE_EXTENSIONS = /\.(?:[cm]?[jt]sx?|css|json|html|svg|webmanifest)$/u;

/** Repo-relative path of a module the plugin may brand, or `undefined` for anything else. */
export function brandableRepoPath(id: string): string | undefined {
  if (id.startsWith("\0")) return undefined;
  const file = id.split("?")[0] ?? id;
  if (!SOURCE_EXTENSIONS.test(file)) return undefined;
  const relative = NodePath.relative(REPO_ROOT, file).split(NodePath.sep).join("/");
  if (relative.startsWith("..") || NodePath.isAbsolute(relative)) return undefined;
  // Dependencies are never rewritten, and Papilot-owned modules already carry Papilot values.
  if (relative.split("/").includes("node_modules")) return undefined;
  if (relative.startsWith("papilot/")) return undefined;
  return relative;
}

export interface PapilotBrandViteOptions {
  /** Public files to replace in the output: output path → Papilot-owned source file. */
  readonly publicOverrides?: Readonly<Record<string, string>>;
}

function createHandlers(replacer: Replacer = createReplacer()) {
  const englishCatalogs = new Map<string, Record<string, unknown>>();
  const readEnglish = (catalogFile: string) => {
    const englishPath = englishCatalogPath(catalogFile);
    let english = englishCatalogs.get(englishPath);
    if (!english) {
      english = JSON.parse(NodeFS.readFileSync(englishPath, "utf8")) as Record<string, unknown>;
      englishCatalogs.set(englishPath, english);
    }
    return english;
  };
  return {
    replacer,
    catalog(code: string, id: string) {
      const repoPath = brandableRepoPath(id);
      if (!repoPath || !CATALOG_PATH_PATTERN.test(repoPath)) return null;
      const catalog = JSON.parse(code) as Record<string, unknown>;
      const english = readEnglish(id.split("?")[0] ?? id);
      return { code: JSON.stringify(brandCatalog(catalog, english, replacer, repoPath).catalog) };
    },
    source(code: string, id: string) {
      const repoPath = brandableRepoPath(id);
      if (!repoPath || CATALOG_PATH_PATTERN.test(repoPath)) return null;
      const replaced = replacer.replace(code, repoPath);
      return replaced === code ? null : { code: replaced };
    },
  };
}

/** Plugins for a Vite build. Empty outside Papilot brand builds. */
export function papilotBrandVite(options: PapilotBrandViteOptions = {}): Array<Plugin> {
  if (!isBrandBuild()) return [];
  const handlers = createHandlers();
  return [
    {
      // Catalogs must be re-keyed while still JSON, before the JSON plugin turns them into code.
      name: "papilot:brand-catalogs",
      enforce: "pre",
      apply: "build",
      transform: { order: "pre", handler: handlers.catalog },
    },
    {
      // Late, so compile-time message hashes are already computed from the original text.
      name: "papilot:brand-sources",
      enforce: "post",
      apply: "build",
      transform: { order: "post", handler: handlers.source },
      transformIndexHtml: {
        order: "post",
        handler: (html) => handlers.replacer.replace(html, "index.html"),
      },
      generateBundle() {
        // Vite copies public/ before it writes the bundle, so an emitted asset replaces it.
        for (const [fileName, source] of Object.entries(options.publicOverrides ?? {})) {
          this.emitFile({
            type: "asset",
            fileName,
            source: NodeFS.readFileSync(NodePath.join(REPO_ROOT, source)),
          });
        }
      },
    },
  ];
}

/** Plugins for `vp pack` (Rolldown). Empty outside Papilot brand builds. */
export function papilotBrandPack(): Array<Rolldown.Plugin> {
  if (!isBrandBuild()) return [];
  const handlers = createHandlers();
  return [
    { name: "papilot:brand-catalogs", transform: { order: "pre", handler: handlers.catalog } },
    { name: "papilot:brand-sources", transform: { order: "post", handler: handlers.source } },
  ];
}

/** Adds the brand plugins to every `vp pack` entry. */
export function withPapilotBrand(entries: Array<PackUserConfig>): Array<PackUserConfig> {
  const plugins = papilotBrandPack();
  if (plugins.length === 0) return entries;
  return entries.map((entry) => ({ ...entry, plugins: [entry.plugins, plugins] }));
}

/** The web client's plugins, with Papilot's app-association files in place of upstream's. */
export function papilotBrandWeb(): Array<Plugin> {
  return papilotBrandVite({
    publicOverrides: {
      ".well-known/apple-app-site-association.json":
        "papilot/branding/assets/web/.well-known/apple-app-site-association.json",
      ".well-known/assetlinks.json": "papilot/branding/assets/web/.well-known/assetlinks.json",
    },
  });
}
