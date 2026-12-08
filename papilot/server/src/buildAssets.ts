import { registerPapilotEngineRuntimeAssets } from "@papilot/engine/assets";

export function registerPapilotServerBuildAssets(): () => void {
  return registerPapilotEngineRuntimeAssets();
}

registerPapilotServerBuildAssets();
