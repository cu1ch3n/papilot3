// @effect-diagnostics nodeBuiltinImport:off -- Release build scripts call this outside any Effect runtime.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { isBrandBuild } from "./paths.ts";
import { createReplacer, type Replacer } from "./replace.ts";

// Brands what a release stage ships without passing through a bundler: upstream build resources
// and dependencies that upstream patches extend with upstream names.

const TEXT_FILE = /\.(?:[cm]?[jt]sx?|json|md|txt|xml|nsh|html|css)$/u;
// Papilot stages its own PNG DMG backgrounds; the upstream SVGs draw the upstream mark.
const UPSTREAM_DMG_BACKGROUND = /^dmg-background-[^/]*\.svg$/u;

function listDirectory(dir: string): ReadonlyArray<NodeFS.Dirent> {
  return NodeFS.existsSync(dir) ? NodeFS.readdirSync(dir, { withFileTypes: true }) : [];
}

// A replaced file gets a new inode, so a dependency hardlinked from a pnpm store leaves the store intact.
function brandFile(replacer: Replacer, file: string, repoPath: string): void {
  const text = NodeFS.readFileSync(file, "utf8");
  const branded = replacer.replace(text, repoPath);
  if (branded === text) return;
  const { mode } = NodeFS.statSync(file);
  NodeFS.rmSync(file);
  NodeFS.writeFileSync(file, branded, { mode });
}

function brandTree(
  replacer: Replacer,
  dir: string,
  options: { readonly repoDir?: string; readonly renameFiles: boolean },
): void {
  for (const entry of listDirectory(dir)) {
    const path = NodePath.join(dir, entry.name);
    const repoPath = options.repoDir === undefined ? "" : `${options.repoDir}/${entry.name}`;
    if (entry.isDirectory() && entry.name !== "node_modules") {
      brandTree(replacer, path, {
        renameFiles: options.renameFiles,
        ...(options.repoDir === undefined ? {} : { repoDir: repoPath }),
      });
    } else if (entry.isFile() && TEXT_FILE.test(entry.name)) {
      brandFile(replacer, path, repoPath);
    }
    const renamed = options.renameFiles ? replacer.replace(entry.name, "") : entry.name;
    if (renamed !== entry.name) NodeFS.renameSync(path, NodePath.join(dir, renamed));
  }
}

/** Brands the desktop build resources staged from `apps/desktop/resources`. */
export function brandDesktopStageResources(resourcesDir: string): void {
  if (!isBrandBuild()) return;
  const dmgDir = NodePath.join(resourcesDir, "dmg");
  for (const entry of listDirectory(dmgDir)) {
    if (UPSTREAM_DMG_BACKGROUND.test(entry.name)) NodeFS.rmSync(NodePath.join(dmgDir, entry.name));
  }
  brandTree(createReplacer(), resourcesDir, {
    repoDir: "apps/desktop/resources",
    renameFiles: true,
  });
}

function packageName(spec: string): string {
  const versionAt = spec.lastIndexOf("@");
  return versionAt > 0 ? spec.slice(0, versionAt) : spec;
}

/**
 * Brands the patched dependencies a stage installed and drops the patch files, which are install
 * inputs only. Handles both hoisted and isolated (`.pnpm`) layouts.
 */
export function brandInstalledStage(
  stageDir: string,
  patchedDependencies: Readonly<Record<string, string>>,
): void {
  if (!isBrandBuild()) return;
  NodeFS.rmSync(NodePath.join(stageDir, "patches"), { recursive: true, force: true });
  const nodeModules = NodePath.join(stageDir, "node_modules");
  const names = Object.keys(patchedDependencies).map(packageName);
  const packageDirs = new Set<string>();
  const add = (dir: string) => {
    if (NodeFS.existsSync(dir)) packageDirs.add(NodeFS.realpathSync(dir));
  };
  for (const name of names) add(NodePath.join(nodeModules, name));
  const virtualStore = NodePath.join(nodeModules, ".pnpm");
  for (const entry of listDirectory(virtualStore)) {
    if (!entry.name.includes("_patch_hash=")) continue;
    for (const name of names) {
      if (entry.name.startsWith(`${name.replace("/", "+")}@`)) {
        add(NodePath.join(virtualStore, entry.name, "node_modules", name));
      }
    }
  }
  const replacer = createReplacer();
  for (const dir of packageDirs) brandTree(replacer, dir, { renameFiles: false });
}
