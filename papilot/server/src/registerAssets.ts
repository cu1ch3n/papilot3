import {
  SYNCTEX_WASM_ASSET_NAME,
  SYNCTEX_WASM_LICENSE_ASSET_NAME,
  SYNCTEX_WASM_LICENSE_PATH,
  SYNCTEX_WASM_PATH,
} from "@papilot/latex/synctex";
import { registerServerRuntimeAsset } from "@t3tools/shared/serverExtensions";

export function registerPapilotServerRuntimeAssets(): () => void {
  const unregisterWasm = registerServerRuntimeAsset({
    fileName: SYNCTEX_WASM_ASSET_NAME,
    sourcePath: SYNCTEX_WASM_PATH,
  });
  const unregisterLicense = registerServerRuntimeAsset({
    fileName: SYNCTEX_WASM_LICENSE_ASSET_NAME,
    sourcePath: SYNCTEX_WASM_LICENSE_PATH,
  });
  return () => {
    unregisterLicense();
    unregisterWasm();
  };
}

registerPapilotServerRuntimeAssets();
