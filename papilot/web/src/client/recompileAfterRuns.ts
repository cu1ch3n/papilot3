import { useEffect, useRef } from "react";
import { useQuietThreadShell } from "~/state/entities";
import type { ThreadRouteTarget } from "~/threadRoutes";

import type { ManuscriptClient } from "./manuscriptClient";

/**
 * Compiles whenever the paper view is shown (mounted, brought forward, or its tab refocused) and
 * after each agent run completes while it is shown, so the PDF matches the .tex on disk. latexmk
 * does nothing when no file changed, and the server folds overlapping requests into one build.
 */
export function useRecompileAfterRuns(
  client: ManuscriptClient,
  projectId: string | null,
  target: ThreadRouteTarget,
  shown: boolean,
): void {
  const shell = useQuietThreadShell(target.kind === "server" ? target.threadRef : null);
  const completedRunId = shell?.latestRun?.completedAt ? shell.latestRun.runId : null;
  const seenRunId = useRef<string | null>(completedRunId);

  useEffect(() => {
    if (!shown) return;
    const compile = () => void client.compile(projectId).catch(() => undefined);
    compile();
    const onVisibility = () => {
      if (document.visibilityState === "visible") compile();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [client, projectId, shown]);

  useEffect(() => {
    const seen = seenRunId.current;
    seenRunId.current = completedRunId;
    if (!shown || completedRunId === null || completedRunId === seen) return;
    void client.compile(projectId).catch(() => undefined);
  }, [client, projectId, shown, completedRunId]);
}
