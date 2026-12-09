import type { ProjectId } from "@t3tools/contracts";
import { notifyThreadLayoutsChanged, type ThreadLayoutContext } from "~/extensions/threadLayout";
import type { ThreadRouteTarget } from "~/threadRoutes";

export const PAPER_WORKSPACE_STORAGE_KEY = "papilot:paper-workspace";
export const PAPER_WORKSPACE_QUERY_PARAM = "papilot-paper";

const RETRY_DETECTION_MS = 5_000;

export type PaperProjectDetector = (
  target: ThreadRouteTarget,
  projectId: ProjectId,
) => Promise<boolean>;

// The RPC client loads on first use, so the app's entry stays light.
const detectOnServer: PaperProjectDetector = (target, projectId) =>
  import("./rpcManuscriptClient").then((module) => module.detectPaperProject(target, projectId));

let paperWorkspaceOverride: boolean | null = null;
let detector = detectOnServer;
/** Whether each project's checkout has a root LaTeX document; null while the server is asked. */
const paperProjects = new Map<ProjectId, boolean | null>();

function readUrlOverride(): boolean | null {
  if (typeof window === "undefined") return null;
  try {
    const value = new URLSearchParams(window.location.search).get(PAPER_WORKSPACE_QUERY_PARAM);
    if (value === "1" || value === "true") return true;
    if (value === "0" || value === "false") return false;
  } catch {
    return null;
  }
  return null;
}

function readStorageOverride(): boolean | null {
  if (typeof window === "undefined") return null;
  try {
    const value = window.localStorage.getItem(PAPER_WORKSPACE_STORAGE_KEY);
    if (value === "1" || value === "true") return true;
    if (value === "0" || value === "false") return false;
  } catch {
    return null;
  }
  return null;
}

export function setPaperWorkspaceOverride(enabled: boolean | null): void {
  paperWorkspaceOverride = enabled;
  notifyThreadLayoutsChanged();
}

export function setPaperProjectDetector(next: PaperProjectDetector | null): void {
  detector = next ?? detectOnServer;
  paperProjects.clear();
  notifyThreadLayoutsChanged();
}

export function resetPaperThreadModeForTests(): void {
  paperWorkspaceOverride = null;
  setPaperProjectDetector(null);
}

function isPaperProject(target: ThreadRouteTarget, projectId: ProjectId): boolean {
  const known = paperProjects.get(projectId);
  if (known !== undefined) return known === true;
  paperProjects.set(projectId, null);
  const asked = detector;
  asked(target, projectId).then(
    (paper) => {
      if (detector !== asked) return;
      paperProjects.set(projectId, paper);
      if (paper) notifyThreadLayoutsChanged();
    },
    () => {
      // Most likely the connection isn't up yet; ask again shortly.
      setTimeout(() => {
        if (detector !== asked || paperProjects.get(projectId) !== null) return;
        paperProjects.delete(projectId);
        notifyThreadLayoutsChanged();
      }, RETRY_DETECTION_MS);
    },
  );
  return false;
}

/** A project whose checkout has a root LaTeX document opens in the paper workspace. */
export function isPaperThread(context: ThreadLayoutContext): boolean {
  if (paperWorkspaceOverride !== null) {
    return paperWorkspaceOverride;
  }
  const urlOverride = readUrlOverride();
  if (urlOverride !== null) {
    return urlOverride;
  }
  const storageOverride = readStorageOverride();
  if (storageOverride !== null) {
    return storageOverride;
  }
  return context.projectId !== null && isPaperProject(context.target, context.projectId);
}
