// @effect-diagnostics nodeBuiltinImport:off -- Metro loads this in its config and transform workers, outside any Effect runtime.
// Expo's Babel transformer runs first, so GT hashes come from the upstream text the catalogs are
// keyed by; the brand table then rewrites the output. Inert unless `PAPILOT_BRAND=1`.
// Metro `require()`s its transformer, so nothing this file imports may use top-level await.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";

import { brandableRepoPath, isBrandBuild } from "./paths.ts";
import { createReplacer } from "./replace.ts";

const EXPO_BABEL_TRANSFORMER = "@expo/metro-config/babel-transformer";

interface BabelTransformArgs {
  readonly filename: string;
  readonly options: { readonly projectRoot: string };
}

interface BabelTransformResult {
  readonly ast: unknown;
}

interface CacheKeyOptions {
  readonly projectRoot: string;
}

interface BabelTransformer {
  transform(args: BabelTransformArgs): BabelTransformResult | Promise<BabelTransformResult>;
  getCacheKey?(options: CacheKeyOptions): string;
}

interface MetroConfigLike {
  readonly transformer?: { readonly babelTransformerPath?: string } | undefined;
}

// The app depends on `expo`, which brings the transformer that `expo/metro-config` configures.
function resolveExpoTransformer(projectRoot: string): string {
  const expo = NodeModule.createRequire(NodePath.join(projectRoot, "package.json")).resolve(
    "expo/package.json",
  );
  return NodeModule.createRequire(expo).resolve(EXPO_BABEL_TRANSFORMER);
}

/** Puts this transformer in front of Expo's. Returns the config unchanged outside brand builds. */
export function withPapilotBrandMetro<Config extends MetroConfigLike>(
  config: Config,
  projectRoot: string,
): Config {
  if (!isBrandBuild()) return config;
  const current = config.transformer?.babelTransformerPath;
  const expo = resolveExpoTransformer(projectRoot);
  if (current !== undefined && NodeFS.realpathSync(current) !== NodeFS.realpathSync(expo)) {
    throw new Error(`The Papilot Metro transformer wraps Expo's, but Metro is set to ${current}.`);
  }
  return {
    ...config,
    transformer: { ...config.transformer, babelTransformerPath: import.meta.filename },
  };
}

const upstreams = new Map<string, BabelTransformer>();

function upstream(projectRoot: string): BabelTransformer {
  let transformer = upstreams.get(projectRoot);
  if (!transformer) {
    transformer = NodeModule.createRequire(import.meta.url)(
      resolveExpoTransformer(projectRoot),
    ) as BabelTransformer;
    upstreams.set(projectRoot, transformer);
  }
  return transformer;
}

const NON_CHILD_KEYS = new Set([
  "loc",
  "start",
  "end",
  "range",
  "extra",
  "comments",
  "leadingComments",
  "trailingComments",
  "innerComments",
  "tokens",
]);

type AstNode = Record<string, unknown> & { readonly type?: unknown };

function isNode(value: unknown): value is AstNode {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function moduleSpecifier(node: AstNode): unknown {
  switch (node.type) {
    case "ImportDeclaration":
    case "ExportAllDeclaration":
    case "ExportNamedDeclaration":
      return node.source;
    case "CallExpression": {
      const callee = node.callee;
      const isRequire =
        isNode(callee) &&
        (callee.type === "Import" || (callee.type === "Identifier" && callee.name === "require"));
      return isRequire && Array.isArray(node.arguments) ? node.arguments[0] : undefined;
    }
    default:
      return undefined;
  }
}

/** Applies `replace` to the text a module ships: strings, templates, JSX text and identifiers. */
export function brandAst(root: unknown, replace: (text: string) => string): void {
  const visit = (value: unknown, skip: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item, skip);
      return;
    }
    if (!isNode(value) || value === skip) return;
    switch (value.type) {
      case "StringLiteral":
      case "JSXText":
        if (typeof value.value === "string") {
          const next = replace(value.value);
          if (next !== value.value) {
            value.value = next;
            // The generator prints `extra.raw` when present, which still holds the old text.
            delete value.extra;
          }
        }
        return;
      case "RegExpLiteral":
        if (typeof value.pattern === "string") {
          const next = replace(value.pattern);
          if (next !== value.pattern) {
            value.pattern = next;
            delete value.extra;
          }
        }
        return;
      case "TemplateElement": {
        const text = value.value as { raw: string; cooked?: string | null };
        text.raw = replace(text.raw);
        if (typeof text.cooked === "string") text.cooked = replace(text.cooked);
        return;
      }
      case "Identifier":
        if (typeof value.name === "string") value.name = replace(value.name);
        break;
    }
    // Module specifiers name files to resolve, not text the app shows.
    const specifier = moduleSpecifier(value);
    for (const [key, child] of Object.entries(value)) {
      if (!NON_CHILD_KEYS.has(key)) visit(child, specifier);
    }
  };
  visit(root, undefined);
}

const replacer = createReplacer();

export async function transform(args: BabelTransformArgs): Promise<BabelTransformResult> {
  const result = await upstream(args.options.projectRoot).transform(args);
  const repoPath = brandableRepoPath(NodePath.resolve(args.options.projectRoot, args.filename));
  if (repoPath && result.ast) brandAst(result.ast, (text) => replacer.replace(text, repoPath));
  return result;
}

const BRAND_INPUTS = ["./metro.ts", "./paths.ts", "./replace.ts", "./table.json"];

export function getCacheKey(options: CacheKeyOptions): string {
  const hash = NodeCrypto.createHash("sha256");
  for (const input of BRAND_INPUTS)
    hash.update(NodeFS.readFileSync(new URL(input, import.meta.url)));
  return `${upstream(options.projectRoot).getCacheKey?.(options) ?? ""}$${hash.digest("hex")}`;
}
