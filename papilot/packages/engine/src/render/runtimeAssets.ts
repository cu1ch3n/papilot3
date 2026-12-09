// @effect-diagnostics nodeBuiltinImport:off -- Build-time asset list resolves companion WASM files on disk.
import * as NodeModule from "node:module";
import * as NodePath from "node:path";

/** A file the server build stages next to its bundle and embeds in the SEA. */
export interface EngineRuntimeAsset {
  readonly fileName: string;
  readonly sourcePath: string;
}

function resolvePdfiumWasmPath(): string {
  const requireFromHere = NodeModule.createRequire(import.meta.url);
  return requireFromHere.resolve("@embedpdf/pdfium/pdfium.wasm");
}

export const PAPILOT_ENGINE_RUNTIME_ASSETS: ReadonlyArray<EngineRuntimeAsset> = [
  {
    fileName: "pdfium.wasm",
    sourcePath: resolvePdfiumWasmPath(),
  },
  {
    fileName: "synctex.wasm",
    sourcePath: NodePath.resolve(import.meta.dirname, "synctex.wasm"),
  },
];
