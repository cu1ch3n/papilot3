import type { ProjectId } from "@t3tools/contracts";
import { notifyThreadLayoutsChanged, type ThreadLayoutContext } from "~/extensions/threadLayout";
import type { ThreadRouteTarget } from "~/threadRoutes";

export const PAPER_WORKSPACE_STORAGE_KEY = "papilot:paper-workspace";
export const PAPER_WORKSPACE_QUERY_PARAM = "papilot-paper";

const RETRY_DETECTION_MS = 5_000;

/** How the layout learns whether a project is a paper. */
export interface PaperDetection {
  /**
   * Whether the project's checkout has a root LaTeX document now, or null when this connection
   * can't tell. Rejects only when asking again may work, such as before the connection is up.
   */
  readonly detect: (target: ThreadRouteTarget, projectId: ProjectId) => Promise<boolean | null>;
  /** Calls `onFinished` whenever an agent run in the thread finishes; it may add or remove a paper. */
  readonly watchRuns: (target: ThreadRouteTarget, onFinished: () => void) => () => void;
}

interface ProjectAnswer {
  paper: boolean;
  asking: boolean;
  /** Threads and drafts asked for since; opening any other one asks again. */
  readonly seen: Set<string>;
}

let paperWorkspaceOverride: boolean | null = null;
let chosenDetection: PaperDetection | null = null;
// The RPC client loads on first use, so the app's entry stays light.
let serverDetection: Promise<PaperDetection> | null = null;
let answers = new Map<ProjectId, ProjectAnswer>();
let watchedRuns: { readonly key: string; readonly stop: () => void } | null = null;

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
  watchedRuns?.stop();
  watchedRuns = null;
  answers = new Map();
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

function targetKey(target: ThreadRouteTarget): string {
  return target.kind === "server"
    ? `${target.threadRef.environmentId}\u0000${target.threadRef.threadId}`
    : target.draftId;
}

function ask(target: ThreadRouteTarget, projectId: ProjectId, answer: ProjectAnswer): void {
  if (answer.asking) return;
  answer.asking = true;
  const key = targetKey(target);
  const current = answers;
  const settle = (paper: boolean) => {
    answer.asking = false;
    if (answers !== current || paper === answer.paper) return;
    answer.paper = paper;
    notifyThreadLayoutsChanged();
  };
  void loadDetection()
    .then((detection) => {
      if (answers !== current) return;
      if (watchedRuns?.key !== key) {
        watchedRuns?.stop();
        watchedRuns = {
          key,
          stop: detection.watchRuns(target, () => ask(target, projectId, answer)),
        };
      }
      return detection.detect(target, projectId).then((paper) => settle(paper ?? false));
    })
    .catch(() => {
      answer.asking = false;
      setTimeout(() => {
        if (answers !== current) return;
        answer.seen.delete(key);
        notifyThreadLayoutsChanged();
      }, RETRY_DETECTION_MS);
    });
}

function isPaperProject(target: ThreadRouteTarget, projectId: ProjectId): boolean {
  let answer = answers.get(projectId);
  if (!answer) {
    answer = { paper: false, asking: false, seen: new Set() };
    answers.set(projectId, answer);
  }
  const key = targetKey(target);
  if (!answer.seen.has(key)) {
    answer.seen.add(key);
    ask(target, projectId, answer);
  }
  return answer.paper;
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
