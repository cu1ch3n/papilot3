import { SYNCTEX_WASM_ASSET_NAME, SYNCTEX_WASM_PATH } from "@papilot/latex/synctex";
import { registerServerRuntimeAsset } from "@t3tools/shared/serverExtensions";

export function registerPapilotServerRuntimeAssets(): () => void {
  return registerServerRuntimeAsset({
    fileName: SYNCTEX_WASM_ASSET_NAME,
    sourcePath: SYNCTEX_WASM_PATH,
  });
}

registerPapilotServerRuntimeAssets();
