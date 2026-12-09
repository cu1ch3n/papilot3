import { resolveFeatureFlagEnabled } from "@t3tools/client-runtime/feature-flags";
import { notifyThreadLayoutsChanged, type ThreadLayoutContext } from "~/extensions/threadLayout";

export const PAPER_WORKSPACE_FLAG_ID = "papilot-paper-workspace";
export const PAPER_WORKSPACE_STORAGE_KEY = "papilot:paper-workspace";
export const PAPER_WORKSPACE_QUERY_PARAM = "papilot-paper";

let paperWorkspaceOverride: boolean | null = null;
const claimedProjectIds = new Set<string>();
let featureFlagReader: (id: string) => boolean = (id) => resolveFeatureFlagEnabled(id);

export function setPaperWorkspaceFeatureFlagReader(reader: (id: string) => boolean): void {
  featureFlagReader = reader;
}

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

export function claimPaperProject(projectId: string): () => void {
  claimedProjectIds.add(projectId);
  notifyThreadLayoutsChanged();
  return () => {
    if (claimedProjectIds.delete(projectId)) {
      notifyThreadLayoutsChanged();
    }
  };
}

export function resetPaperThreadModeForTests(): void {
  paperWorkspaceOverride = null;
  claimedProjectIds.clear();
  notifyThreadLayoutsChanged();
}

export function isPaperThread(context: ThreadLayoutContext): boolean {
  if (paperWorkspaceOverride !== null) {
    return paperWorkspaceOverride;
  }
  if (context.projectId !== null && claimedProjectIds.has(context.projectId)) {
    return true;
  }
  const urlOverride = readUrlOverride();
  if (urlOverride !== null) {
    return urlOverride;
  }
  const storageOverride = readStorageOverride();
  if (storageOverride !== null) {
    return storageOverride;
  }
  return featureFlagReader(PAPER_WORKSPACE_FLAG_ID);
}
