import {
  getServerRuntimeAssets,
  resetServerWorkerSubcommandsForTests,
  runRegisteredServerWorkerSubcommand,
} from "@t3tools/shared/serverWorkerSubcommands";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { registerPapilotServerBuildAssets } from "./buildAssets.ts";
import { PAPILOT_PDF_PROBE_SUBCOMMAND, registerPapilotServerWorkers } from "./workers.ts";

describe("@papilot/server worker and build-asset entry points", () => {
  afterEach(() => {
    resetServerWorkerSubcommandsForTests();
  });

  it("registers the probe subcommand lazily and ignores unknown __* commands", async () => {
    resetServerWorkerSubcommandsForTests();
    const unregister = registerPapilotServerWorkers();
    try {
      expect(PAPILOT_PDF_PROBE_SUBCOMMAND).toBe("__papilot-pdf-probe");
      expect(await runRegisteredServerWorkerSubcommand("__unknown-worker-cmd", [])).toBe(false);
    } finally {
      unregister();
    }
    expect(await runRegisteredServerWorkerSubcommand(PAPILOT_PDF_PROBE_SUBCOMMAND, [])).toBe(false);
  });

  it("registers engine WASM and license runtime assets for server builds", () => {
    resetServerWorkerSubcommandsForTests();
    const unregister = registerPapilotServerBuildAssets();
    try {
      expect(getServerRuntimeAssets().map((asset) => asset.fileName)).toEqual([
        "pdfium.wasm",
        "pdfium.wasm.LICENSE",
        "synctex.wasm",
        "synctex.wasm.LICENSE",
      ]);
    } finally {
      unregister();
    }
    expect(getServerRuntimeAssets()).toEqual([]);
  });
});
