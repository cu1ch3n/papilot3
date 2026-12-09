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
import { brandableRepoPath, isBrandBuild, REPO_ROOT } from "./paths.ts";
import { createReplacer, type Replacer } from "./replace.ts";

export { brandableRepoPath, isBrandBuild, REPO_ROOT } from "./paths.ts";

export interface PapilotBrandViteOptions {
  /** Public files to replace in the output: output path → Papilot-owned source file. */
  readonly publicOverrides?: Readonly<Record<string, string>>;
  /** Imported upstream assets to swap: upstream repo path → Papilot-owned repo path. */
  readonly assetSwaps?: Readonly<Record<string, string>>;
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
    /** The config's own defines carry upstream keys; branded modules read the Papilot ones. */
    defineKeys<Value>(define: Readonly<Record<string, Value>>): Record<string, Value> {
      return Object.fromEntries(
        Object.entries(define).map(([key, value]) => [replacer.replace(key, "define"), value]),
      );
    },
    /** Sourcemaps embed the original upstream source, so their `sourcesContent` is branded too. */
    sourceMaps(dir: string | undefined, bundle: Readonly<Record<string, { fileName: string }>>) {
      if (dir === undefined) return;
      const candidates = new Set<string>();
      for (const file of Object.values(bundle)) {
        candidates.add(file.fileName.endsWith(".map") ? file.fileName : `${file.fileName}.map`);
      }
      for (const fileName of candidates) {
        const mapPath = NodePath.join(dir, fileName);
        if (!NodeFS.existsSync(mapPath)) continue;
        const map = JSON.parse(NodeFS.readFileSync(mapPath, "utf8")) as {
          names?: Array<string>;
          sourcesContent?: Array<string | null>;
        };
        // `names` can hold whole source spans, comments included, not just identifiers.
        const brand = <T>(value: T) =>
          typeof value === "string" ? replacer.replace(value, "") : value;
        if (Array.isArray(map.names)) map.names = map.names.map(brand);
        if (Array.isArray(map.sourcesContent)) map.sourcesContent = map.sourcesContent.map(brand);
        NodeFS.writeFileSync(mapPath, JSON.stringify(map));
      }
    },
  };
}

/** Plugins for a Vite build. Empty outside Papilot brand builds. */
export function papilotBrandVite(options: PapilotBrandViteOptions = {}): Array<Plugin> {
  if (!isBrandBuild()) return [];
  const handlers = createHandlers();
  const assetSwaps = options.assetSwaps ?? {};
  return [
    {
      // Catalogs must be re-keyed while still JSON, before the JSON plugin turns them into code.
      name: "papilot:brand-catalogs",
      enforce: "pre",
      apply: "build",
      transform: { order: "pre", handler: handlers.catalog },
      async resolveId(source, importer, resolveOptions) {
        if (Object.keys(assetSwaps).length === 0) return null;
        const resolved = await this.resolve(source, importer, {
          ...resolveOptions,
          skipSelf: true,
        });
        const swap = resolved && assetSwaps[NodePath.relative(REPO_ROOT, resolved.id)];
        return swap ? NodePath.join(REPO_ROOT, swap) : null;
      },
    },
    {
      // Late, so compile-time message hashes are already computed from the original text.
      name: "papilot:brand-sources",
      enforce: "post",
      apply: "build",
      config(config) {
        if (config.define) config.define = handlers.defineKeys(config.define);
      },
      transform: { order: "post", handler: handlers.source },
      transformIndexHtml: {
        order: "post",
        handler: (html) => handlers.replacer.replace(html, "index.html"),
      },
      generateBundle(_options, bundle) {
        // Vite extracts CSS before post transforms run, so brand the emitted stylesheets here.
        for (const file of Object.values(bundle)) {
          if (file.type === "asset" && file.fileName.endsWith(".css")) {
            const css =
              typeof file.source === "string"
                ? file.source
                : Buffer.from(file.source).toString("utf8");
            file.source = handlers.replacer.replace(css, file.fileName);
          }
        }
        // Vite copies public/ before it writes the bundle, so an emitted asset replaces it.
        for (const [fileName, source] of Object.entries(options.publicOverrides ?? {})) {
          this.emitFile({
            type: "asset",
            fileName,
            source: NodeFS.readFileSync(NodePath.join(REPO_ROOT, source)),
          });
        }
      },
      writeBundle(outputOptions, bundle) {
        handlers.sourceMaps(outputOptions.dir, bundle);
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
    {
      name: "papilot:brand-sources",
      options(inputOptions) {
        const define = inputOptions.transform?.define;
        if (!define) return null;
        return {
          ...inputOptions,
          transform: { ...inputOptions.transform, define: handlers.defineKeys(define) },
        };
      },
      transform: { order: "post", handler: handlers.source },
      writeBundle(outputOptions, bundle) {
        handlers.sourceMaps(outputOptions.dir, bundle);
      },
    },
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
    assetSwaps: {
      "assets/prod/t3-black-web-apple-touch-180.png":
        "papilot/branding/assets/web/apple-touch-icon.png",
    },
  });
}
