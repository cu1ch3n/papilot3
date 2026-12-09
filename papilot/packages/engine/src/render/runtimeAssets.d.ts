/** A file the server build stages next to its bundle and embeds in the SEA. */
export interface EngineRuntimeAsset {
  readonly fileName: string;
  readonly sourcePath: string;
}

export declare const PAPILOT_ENGINE_RUNTIME_ASSETS: ReadonlyArray<EngineRuntimeAsset>;
