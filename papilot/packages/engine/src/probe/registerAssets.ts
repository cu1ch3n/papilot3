// @effect-diagnostics nodeBuiltinImport:off -- Build-time asset registration resolves companion WASM on disk.
import * as NodePath from "node:path";
import { registerServerRuntimeAsset } from "@t3tools/shared/serverWorkerSubcommands";

export function registerPapilotEngineRuntimeAssets(): () => void {
  return registerServerRuntimeAsset({
    fileName: "synctex.wasm",
    sourcePath: NodePath.resolve(import.meta.dirname, "../render/synctex.wasm"),
  });
}

registerPapilotEngineRuntimeAssets();
