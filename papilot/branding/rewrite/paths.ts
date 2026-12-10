// @effect-diagnostics nodeBuiltinImport:off -- Build-time code runs in the bundler, outside any Effect runtime.
import * as NodePath from "node:path";

export const REPO_ROOT = NodePath.resolve(import.meta.dirname, "../../..");

export function isBrandBuild(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.PAPILOT_BRAND === "1";
}

const SOURCE_EXTENSIONS = /\.(?:[cm]?[jt]sx?|css|json|html|svg|webmanifest)$/u;

/** Repo-relative path of a module the brand plugins may brand, or `undefined` for anything else. */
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
