import { createMemoryHistory } from "@tanstack/react-router";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { ThreadId } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { createFixtureManuscriptClient } from "@papilot/web/client";
import { PaperWorkspaceLayout, type PaperWorkspaceLayoutProps } from "@papilot/web/manuscript";
import type * as Context from "effect/Context";
import { useEffect, useRef } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
// Keep ChatView's first React Compiler transform out of individual test timeouts.
import "~/components/ChatView";
import { DraftId, readComposerDraftPrompt, useComposerDraftStore } from "~/composerDraftStore";
import { registerThreadLayout } from "~/extensions/threadLayout";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { isMacPlatform } from "~/lib/utils";
import { getRouter } from "~/router";
import {
  ENVIRONMENT_ID,
  PROJECT_ID,
  addFakeThread,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { act, render } from "../../test/render";

vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

function TrackedPaperWorkspaceLayout(
  props: PaperWorkspaceLayoutProps & {
    readonly onMount: () => void;
    readonly onUnmount: () => void;
  },
) {
  const { onMount, onUnmount, ...layoutProps } = props;
  const callbacksRef = useRef({ onMount, onUnmount });
  useEffect(() => {
    callbacksRef.current.onMount();
    return () => {
      callbacksRef.current.onUnmount();
    };
  }, []);
  return <PaperWorkspaceLayout {...layoutProps} />;
}

describe("ThreadRouteView + PaperWorkspaceLayout production integration", () => {
  it("routes body-focused PDF keys and Mod+F through the real ChatView and composer guards", async () => {
    await page.viewport(1280, 800);
    const threadId = ThreadId.make("thread-paper-live-shortcuts");
    const storageKey = "papilot:test:panels:real-chatview-shortcuts";
    window.localStorage.removeItem(storageKey);
    const manuscriptClient = createFixtureManuscriptClient({ compileDelayMs: 0 });
    using _environment = installFakeEnvironment([threadWithHistory(threadId, 2)], {
      threadFind: true,
    });
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });

    const unregisterLayout = registerThreadLayout("test-paper-shortcuts", (context) =>
      context.projectId === PROJECT_ID
        ? (layoutProps) => (
            <PaperWorkspaceLayout
              {...layoutProps}
              client={manuscriptClient}
              storageKey={storageKey}
            />
          )
        : null,
    );

    try {
      const router = getRouter(
        createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${threadId}`] }),
      );
      await router.load();
      await using _app = await render(<AppRoot router={router} />, { router: false });

      await expect.element(page.getByTestId("composer-editor")).toBeVisible();
      await expect
        .poll(() => document.querySelector("[data-papilot-manuscript-workspace]"))
        .not.toBeNull();

      // Clear focus so document.activeElement === document.body: 'q' must select Magic pen
      // without leaking into the real ChatComposer.
      if (document.activeElement instanceof HTMLElement) {
        document.activeElement.blur();
      }
      expect(document.activeElement).toBe(document.body);

      await userEvent.keyboard("q");
      await expect
        .element(page.getByRole("button", { name: "Magic pen" }))
        .toHaveAttribute("aria-pressed", "true");
      expect(readComposerDraftPrompt(scopeThreadRef(ENVIRONMENT_ID, threadId))).toBe("");

      // Mod+F with focus on document.body opens PDF find, NOT real ChatView ThreadFindBar.
      const mod = isMacPlatform(navigator.platform)
        ? { metaKey: true, ctrlKey: false }
        : { metaKey: false, ctrlKey: true };
      document.body.dispatchEvent(
        new KeyboardEvent("keydown", { key: "f", code: "KeyF", ...mod, bubbles: true }),
      );
      await expect.poll(() => document.querySelector("[data-pdf-find-bar]")).not.toBeNull();
      expect(document.querySelector("[data-thread-find-bar]")).toBeNull();

      // Close PDF find and verify Mod+F with focus inside the PDF pane still opens PDF find.
      await userEvent.click(page.getByRole("button", { name: "Close search" }));
      await expect.poll(() => document.querySelector("[data-pdf-find-bar]")).toBeNull();
      const scrollHost = document.querySelector("[data-pdf-scroll-host]") as HTMLElement;
      scrollHost.focus();
      scrollHost.dispatchEvent(
        new KeyboardEvent("keydown", { key: "f", code: "KeyF", ...mod, bubbles: true }),
      );
      await expect.poll(() => document.querySelector("[data-pdf-find-bar]")).not.toBeNull();
      expect(document.querySelector("[data-thread-find-bar]")).toBeNull();
      await userEvent.click(page.getByRole("button", { name: "Close search" }));
      await expect.poll(() => document.querySelector("[data-pdf-find-bar]")).toBeNull();

      // Reset PDF tool to Select, then focus inside the real docked ChatView:
      // Mod+F must open real ThreadFindBar and keep PDF find closed.
      await userEvent.keyboard("{Escape}");
      await expect
        .element(page.getByRole("button", { name: "Select" }))
        .toHaveAttribute("aria-pressed", "true");

      const composer = document.querySelector('[data-testid="composer-editor"]') as HTMLElement;
      composer.focus();
      composer.dispatchEvent(
        new KeyboardEvent("keydown", { key: "f", code: "KeyF", ...mod, bubbles: true }),
      );
      await expect.poll(() => document.querySelector("[data-thread-find-bar]")).not.toBeNull();
      expect(document.querySelector("[data-pdf-find-bar]")).toBeNull();

      // Close ThreadFindBar; typing 'q' while focused inside docked ChatView goes to the composer.
      await userEvent.keyboard("{Escape}");
      await expect.poll(() => document.querySelector("[data-thread-find-bar]")).toBeNull();
      composer.focus();
      await userEvent.keyboard("q");
      await expect
        .poll(() => readComposerDraftPrompt(scopeThreadRef(ENVIRONMENT_ID, threadId)))
        .toContain("q");
      await expect
        .element(page.getByRole("button", { name: "Select" }))
        .toHaveAttribute("aria-pressed", "true");
    } finally {
      unregisterLayout();
    }
  });

  it("keeps a project-only layout claimed through the empty-redirect intermediate state without unwrapping or remounting", async () => {
    await page.viewport(1280, 800);
    const draftId = DraftId.make("draft-paper-promote-intermediate");
    const threadId = ThreadId.make("thread-paper-promote-intermediate");
    const storageKey = "papilot:test:panels:real-draft-promotion-intermediate";
    window.localStorage.removeItem(storageKey);
    const manuscriptClient = createFixtureManuscriptClient({ compileDelayMs: 0 });
    using _environment = installFakeEnvironment([]);
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });

    const seenClaims: Array<{
      readonly targetKind: "draft" | "server";
      readonly projectId: string | null;
      readonly claimed: boolean;
    }> = [];
    const seenInstanceKeys: string[] = [];
    let layoutMountCount = 0;
    let layoutUnmountCount = 0;

    const unregisterLayout = registerThreadLayout(
      "test-project-only-paper-intermediate",
      (context) => {
        const claimed = context.projectId === PROJECT_ID;
        seenClaims.push({
          targetKind: context.target.kind,
          projectId: context.projectId,
          claimed,
        });
        if (!claimed) return null;
        return (layoutProps) => {
          seenInstanceKeys.push(layoutProps.chatInstanceKey);
          return (
            <TrackedPaperWorkspaceLayout
              {...layoutProps}
              client={manuscriptClient}
              storageKey={storageKey}
              onMount={() => {
                layoutMountCount += 1;
              }}
              onUnmount={() => {
                layoutUnmountCount += 1;
              }}
            />
          );
        };
      },
    );

    try {
      useComposerDraftStore
        .getState()
        .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
          threadId,
        });

      const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
      await router.load();
      await using _app = await render(<AppRoot router={router} />, { router: false });

      await expect.element(page.getByTestId("composer-editor")).toBeVisible();
      const paneBefore = document.querySelector(`[data-pane="chat:${draftId}"]`) as HTMLElement;
      expect(paneBefore).not.toBeNull();
      expect(layoutMountCount).toBe(1);
      expect(layoutUnmountCount).toBe(0);

      // Clear draftSession BEFORE the server shell row arrives (draftSession === null,
      // draftRedirect !== null, draftRedirectShell === null).
      const promotedRef = scopeThreadRef(ENVIRONMENT_ID, threadId);
      await act(async () => {
        const store = useComposerDraftStore.getState();
        store.markDraftThreadPromoting(draftId, promotedRef);
        store.finalizePromotedDraftThread(draftId);
      });

      // The project-only claim and workspace layout must stay intact through the empty-redirect
      // intermediate state (never unwrapping/rewrapping).
      expect(seenClaims.every((entry) => entry.claimed)).toBe(true);
      expect(layoutMountCount).toBe(1);
      expect(layoutUnmountCount).toBe(0);
      expect(document.querySelector(`[data-pane="chat:${draftId}"]`)).toBe(paneBefore);

      // Publish the server thread shell and confirm the route lands with the same layout and host.
      await act(async () => {
        addFakeThread(threadWithHistory(threadId, 1));
      });

      await expect
        .poll(() => router.state.location.pathname)
        .toBe(`/${ENVIRONMENT_ID}/${threadId}`);
      await expect.element(page.getByTestId("composer-editor")).toBeVisible();

      expect(seenClaims.every((entry) => entry.claimed)).toBe(true);
      expect(layoutMountCount).toBe(1);
      expect(layoutUnmountCount).toBe(0);
      expect(document.querySelector(`[data-pane="chat:${draftId}"]`)).toBe(paneBefore);
      expect(new Set(seenInstanceKeys)).toEqual(new Set([draftId]));
    } finally {
      unregisterLayout();
    }
  });

  it("preserves the exact live ChatView DOM instance across draft-to-server promotion through ThreadRouteView", async () => {
    await page.viewport(1280, 800);
    const draftId = DraftId.make("draft-paper-promote-live");
    const threadId = ThreadId.make("thread-paper-promote-live");
    const storageKey = "papilot:test:panels:real-draft-promotion-live";
    window.localStorage.removeItem(storageKey);
    const manuscriptClient = createFixtureManuscriptClient({ compileDelayMs: 0 });
    using _environment = installFakeEnvironment([]);
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });

    const seenInstanceKeys: string[] = [];
    let layoutMountCount = 0;
    let layoutUnmountCount = 0;

    const unregisterLayout = registerThreadLayout("test-project-only-paper-live", (context) => {
      if (context.projectId !== PROJECT_ID) return null;
      return (layoutProps) => {
        seenInstanceKeys.push(layoutProps.chatInstanceKey);
        return (
          <TrackedPaperWorkspaceLayout
            {...layoutProps}
            client={manuscriptClient}
            storageKey={storageKey}
            onMount={() => {
              layoutMountCount += 1;
            }}
            onUnmount={() => {
              layoutUnmountCount += 1;
            }}
          />
        );
      };
    });

    try {
      useComposerDraftStore
        .getState()
        .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId, {
          threadId,
        });

      const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
      await router.load();
      await using _app = await render(<AppRoot router={router} />, { router: false });

      await expect.element(page.getByTestId("composer-editor")).toBeVisible();
      const dockedChatBefore = document.querySelector("[data-chat-docked='true']") as HTMLElement;
      expect(dockedChatBefore).not.toBeNull();
      expect(layoutMountCount).toBe(1);

      const promotedRef = scopeThreadRef(ENVIRONMENT_ID, threadId);
      await act(async () => {
        const store = useComposerDraftStore.getState();
        store.markDraftThreadPromoting(draftId, promotedRef);
        addFakeThread(threadWithHistory(threadId, 1));
      });
      await expect.poll(() => document.body.textContent?.includes(threadId) ?? false).toBe(true);
      await act(async () => {
        useComposerDraftStore.getState().finalizePromotedDraftThread(draftId);
      });

      await expect
        .poll(() => router.state.location.pathname)
        .toBe(`/${ENVIRONMENT_ID}/${threadId}`);
      await expect.element(page.getByTestId("composer-editor")).toBeVisible();

      expect(document.querySelector("[data-chat-docked='true']")).toBe(dockedChatBefore);
      expect(layoutMountCount).toBe(1);
      expect(layoutUnmountCount).toBe(0);
      expect(new Set(seenInstanceKeys)).toEqual(new Set([draftId]));
    } finally {
      unregisterLayout();
    }
  });
});
