// @effect-diagnostics nodeBuiltinImport:off -- Build configs read this before any Effect runtime.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

/** SEA assets for every module, companion WASM, and license notice of the embedded CLI, keyed by file name. */
export function cliAssets(cliAssetDir: string): Record<string, string> {
  return Object.fromEntries(
    NodeFS.readdirSync(cliAssetDir)
      .filter(
        (name) => name.endsWith(".mjs") || name.endsWith(".wasm") || name.endsWith(".wasm.LICENSE"),
      )
      .map((name) => [name, NodePath.join(cliAssetDir, name)]),
  );
}
