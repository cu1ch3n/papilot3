import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { DraftId } from "../composerDraftStore";
import {
  notifyThreadLayoutsChanged,
  registerThreadLayout,
  resetThreadLayoutsForTests,
  resolveThreadLayout,
  subscribeThreadLayouts,
  type ThreadLayoutContext,
  type ThreadLayoutRenderer,
} from "./threadLayout";

const serverContext: ThreadLayoutContext = {
  target: {
    kind: "server",
    threadRef: {
      environmentId: EnvironmentId.make("env-1"),
      threadId: ThreadId.make("thread-1"),
    },
  },
  projectId: ProjectId.make("proj-1"),
  threadTitle: "Test thread",
};

const draftContext: ThreadLayoutContext = {
  target: { kind: "draft", draftId: DraftId.make("draft-1") },
  projectId: null,
  threadTitle: null,
};

const LayoutA: ThreadLayoutRenderer = ({ chat }) => chat;
const LayoutB: ThreadLayoutRenderer = ({ chat }) => chat;

describe("threadLayout extension seam", () => {
  it("returns null by default and resolves the first claiming extension", () => {
    resetThreadLayoutsForTests();
    try {
      expect(resolveThreadLayout(serverContext)).toBeNull();

      const unregisterA = registerThreadLayout("ext-a", (ctx) =>
        ctx.projectId === serverContext.projectId ? LayoutA : null,
      );
      const unregisterB = registerThreadLayout("ext-b", () => LayoutB);

      expect(resolveThreadLayout(serverContext)).toBe(LayoutA);
      expect(resolveThreadLayout(draftContext)).toBe(LayoutB);

      unregisterA();
      expect(resolveThreadLayout(serverContext)).toBe(LayoutB);

      unregisterB();
      expect(resolveThreadLayout(serverContext)).toBeNull();
    } finally {
      resetThreadLayoutsForTests();
    }
  });

  it("notifies subscribers on register, manual notify, and unregister", () => {
    resetThreadLayoutsForTests();
    const listener = vi.fn();
    const unsubscribe = subscribeThreadLayouts(listener);
    try {
      const unregister = registerThreadLayout("ext-a", () => LayoutA);
      expect(listener).toHaveBeenCalledTimes(1);

      notifyThreadLayoutsChanged();
      expect(listener).toHaveBeenCalledTimes(2);

      unregister();
      expect(listener).toHaveBeenCalledTimes(3);
    } finally {
      unsubscribe();
      resetThreadLayoutsForTests();
    }
  });
});
