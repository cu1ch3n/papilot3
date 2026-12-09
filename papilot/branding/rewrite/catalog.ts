// @effect-diagnostics nodeBuiltinImport:off -- Build-time plugin runs in the bundler, outside any Effect runtime.
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import type { hashContent as HashContent } from "gt-i18n/internal";

import type { Replacer } from "./replace.ts";

// The copy of gt-i18n the clients bundle; its hash is the one GT computes at runtime.
const gtI18nInternal = NodeModule.createRequire(import.meta.url).resolve("gt-i18n/internal");
const { hashContent } = (await import(
  NodeURL.pathToFileURL(gtI18nInternal.replace(/\.cjs$/u, ".mjs")).href
)) as { hashContent: typeof HashContent };

/** The key `m(msg(source))` looks up at runtime for a plain message. */
export function runtimeMessageKey(source: unknown): string {
  return hashContent(source as Parameters<typeof HashContent>[0], { $format: "MESSAGE_TREE" });
}

export const CATALOG_PATH_PATTERN = /[\\/]src[\\/]i18n[\\/]translations[\\/][^\\/]+\.json$/u;

function replaceDeep(value: unknown, replace: (text: string) => string): unknown {
  if (typeof value === "string") return replace(value);
  if (Array.isArray(value)) return value.map((item) => replaceDeep(item, replace));
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, replaceDeep(item, replace)]),
    );
  }
  return value;
}

export interface BrandedCatalog {
  readonly catalog: Record<string, unknown>;
  /** Branded-source keys added next to their original keys. */
  readonly added: number;
}

/**
 * Brands one hash-keyed catalog. Values are replaced in place, which serves compile-hashed call
 * sites (their hash was computed from the original text). A plain `msg()` is hashed at runtime from
 * its now-branded text, so each entry whose English source changes also gets the branded source's
 * key, but only when the original key provably is that source's runtime hash.
 */
export function brandCatalog(
  catalog: Readonly<Record<string, unknown>>,
  english: Readonly<Record<string, unknown>>,
  replacer: Replacer,
  repoPath: string,
): BrandedCatalog {
  const replace = (text: string) => replacer.replace(text, repoPath);
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(catalog)) out[key] = replaceDeep(value, replace);
  let added = 0;
  for (const [key, source] of Object.entries(english)) {
    if (!(key in catalog)) continue;
    const branded = replaceDeep(source, replace);
    if (JSON.stringify(branded) === JSON.stringify(source)) continue;
    if (runtimeMessageKey(source) !== key) continue;
    const brandedKey = runtimeMessageKey(branded);
    if (brandedKey in out) continue;
    out[brandedKey] = out[key];
    added += 1;
  }
  return { catalog: out, added };
}

export function englishCatalogPath(catalogPath: string): string {
  return NodePath.join(NodePath.dirname(catalogPath), "en.json");
}
