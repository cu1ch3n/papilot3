import { registerServerWorkerSubcommand } from "@t3tools/shared/serverWorkerSubcommands";

export const PAPILOT_PDF_PROBE_SUBCOMMAND = "__papilot-pdf-probe";

export function registerPapilotPdfProbe(): () => void {
  return registerServerWorkerSubcommand(PAPILOT_PDF_PROBE_SUBCOMMAND, async () => {
    const { runPdfProbeCli } = await import("./pdfProbeWorker.ts");
    return runPdfProbeCli;
  });
}

registerPapilotPdfProbe();
