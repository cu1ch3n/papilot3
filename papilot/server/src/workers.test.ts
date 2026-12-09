import {
  resetServerWorkerSubcommandsForTests,
  runRegisteredServerWorkerSubcommand,
} from "@t3tools/shared/serverWorkerSubcommands";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { PAPILOT_PDF_PROBE_SUBCOMMAND, registerPapilotServerWorkers } from "./workers.ts";

describe("@papilot/server worker entry points", () => {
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
});
