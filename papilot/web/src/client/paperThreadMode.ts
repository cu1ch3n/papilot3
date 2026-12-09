import type { ProjectId } from "@t3tools/contracts";
import { notifyThreadLayoutsChanged, type ThreadLayoutContext } from "~/extensions/threadLayout";
import type { ThreadRouteTarget } from "~/threadRoutes";

export const PAPER_WORKSPACE_STORAGE_KEY = "papilot:paper-workspace";
export const PAPER_WORKSPACE_QUERY_PARAM = "papilot-paper";

const RETRY_DETECTION_MS = 5_000;

/** How the layout learns whether a project is a paper. */
export interface PaperDetection {
  /**
   * Whether the project's checkout has a root LaTeX document now. Resolves null when this attempt
   * failed and asking again won't help; rejects when it may, such as before the connection is up.
   */
  readonly detect: (target: ThreadRouteTarget, projectId: ProjectId) => Promise<boolean | null>;
  /** Calls `onFinished` whenever an agent run in the thread finishes; it may add or remove a paper. */
  readonly watchRuns: (target: ThreadRouteTarget, onFinished: () => void) => () => void;
}

interface ProjectDetection {
  paper: boolean;
  asking: boolean;
  /** A trigger arrived while asking; the request out may have read the checkout before it. */
  stale: ThreadRouteTarget | null;
}

let paperWorkspaceOverride: boolean | null = null;
let chosenDetection: PaperDetection | null = null;
// The RPC client loads on first use, so the app's entry stays light.
let serverDetection: Promise<PaperDetection> | null = null;
let projects = new Map<ProjectId, ProjectDetection>();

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

export function setPaperDetection(next: PaperDetection | null): void {
  chosenDetection = next;
  projects = new Map();
  notifyThreadLayoutsChanged();
}

export function resetPaperThreadModeForTests(): void {
  paperWorkspaceOverride = null;
  setPaperDetection(null);
}

function loadDetection(): Promise<PaperDetection> {
  if (chosenDetection) return Promise.resolve(chosenDetection);
  serverDetection ??= import("./rpcManuscriptClient").then((module) => module.serverPaperDetection);
  return serverDetection;
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function askOnce(target: ThreadRouteTarget, projectId: ProjectId): Promise<boolean | null> {
  const detection = await loadDetection();
  try {
    return await detection.detect(target, projectId);
  } catch {
    await wait(RETRY_DETECTION_MS);
    return await detection.detect(target, projectId);
  }
}

/** Asks, or once a request already out settles asks one more time; a failure keeps the last answer. */
function detectPaper(target: ThreadRouteTarget, projectId: ProjectId): void {
  let project = projects.get(projectId);
  if (!project) {
    project = { paper: false, asking: false, stale: null };
    projects.set(projectId, project);
  }
  if (project.asking) {
    project.stale = target;
    return;
  }
  project.asking = true;
  const asked = project;
  const current = projects;
  void askOnce(target, projectId)
    .catch(() => null)
    .then((paper) => {
      asked.asking = false;
      if (projects !== current) return;
      if (paper !== null && paper !== asked.paper) {
        asked.paper = paper;
        notifyThreadLayoutsChanged();
      }
      const next = asked.stale;
      asked.stale = null;
      if (next) detectPaper(next, projectId);
    });
}

/** Detects when a thread of the project shows and again after each agent run in it finishes. */
export function watchPaperThread(
  target: ThreadRouteTarget,
  projectId: ProjectId | null,
): () => void {
  if (projectId === null) return () => undefined;
  detectPaper(target, projectId);
  let stopped = false;
  let stopRuns = () => {};
  void loadDetection().then(
    (detection) => {
      if (!stopped) stopRuns = detection.watchRuns(target, () => detectPaper(target, projectId));
    },
    () => undefined,
  );
  return () => {
    stopped = true;
    stopRuns();
  };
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
  return context.projectId !== null && (projects.get(context.projectId)?.paper ?? false);
}
