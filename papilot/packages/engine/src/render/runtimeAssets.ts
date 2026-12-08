// @effect-diagnostics nodeBuiltinImport:off -- Build-time asset registration resolves companion WASM and notice files on disk.
import * as NodePath from "node:path";
import {
  registerServerRuntimeAsset,
  type ServerRuntimeAsset,
} from "@t3tools/shared/serverWorkerSubcommands";

export const PAPILOT_ENGINE_RUNTIME_ASSETS: ReadonlyArray<ServerRuntimeAsset> = [
  {
    fileName: "synctex.wasm",
    sourcePath: NodePath.resolve(import.meta.dirname, "synctex.wasm"),
  },
  {
    fileName: "synctex.wasm.LICENSE",
    sourcePath: NodePath.resolve(import.meta.dirname, "synctex.wasm.LICENSE"),
  },
];

export function registerPapilotEngineRuntimeAssets(): () => void {
  const unregisters = PAPILOT_ENGINE_RUNTIME_ASSETS.map((asset) =>
    registerServerRuntimeAsset(asset),
  );
  return () => {
    for (const unregister of unregisters) unregister();
  };
}
