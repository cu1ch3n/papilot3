import { useEffect, useRef } from "react";
import { useQuietThreadShell } from "~/state/entities";
import type { ThreadRouteTarget } from "~/threadRoutes";

import type { ManuscriptClient } from "./manuscriptClient";

/**
 * Compiles once each time an agent run in the thread completes, so the agent's .tex edits show in
 * the PDF. latexmk does nothing when no file changed.
 */
export function useRecompileAfterRuns(
  client: ManuscriptClient,
  projectId: string | null,
  target: ThreadRouteTarget,
): void {
  const shell = useQuietThreadShell(target.kind === "server" ? target.threadRef : null);
  const completedRunId = shell?.latestRun?.completedAt ? shell.latestRun.runId : null;
  const seenRunId = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    const seen = seenRunId.current;
    seenRunId.current = completedRunId;
    // The run already done when the workspace opened is covered by the compile on open.
    if (seen === undefined || completedRunId === null || completedRunId === seen) return;
    void client.compile(projectId).catch(() => undefined);
  }, [client, projectId, completedRunId]);
}
